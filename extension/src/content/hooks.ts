/**
 * MAIN-world hooks (dynamically registered only when Extensive detection is enabled):
 * - Closed Shadow DOM capture (`Element.prototype.attachShadow`) so custom players never hide `<video>`/`<audio>`.
 * - Live player inspection (`jwplayer`, `videojs`, `hls.js`, `dashjs`, `__INITIAL_STATE__`) for pre-play discovery.
 * - Fetch / XHR media + JSON API payload inspection (bounded, zero-overhead fast pre-checks).
 * - SPA `history.pushState` / `replaceState` notification.
 * - Real opt-in MSE `SourceBuffer.appendBuffer` stream recorder (automatically caches init segments so
 *   recordings started mid-playback always produce playable `.mp4`/`.webm`/`.m4a` files!).
 */
import type { MseCaptureStatus } from '../shared/messages';
import type { PageEvent } from '../shared/moss';
import {
  captureVideoFrameThumbnail,
  extractMediaUrlsFromText,
  walkShadowElements,
} from './dom-scan';

const CHANNEL = 'prism-hooks-v1';
const MSE_REPLY_CHANNEL = 'prism-mse-reply-v1';
const reported = new Set<string>();
const closedShadows = new WeakMap<Element, ShadowRoot>();
let installed = false;
let networkHooksInstalled = false;
let jsonInspectBudget = 120;

declare global {
  interface Window {
    __prismExtensive?: boolean;
    __prismHooksInstalled?: boolean;
  }
}

function post(event: PageEvent): void {
  try {
    window.postMessage({ __prism: CHANNEL, event: { ...event, frameUrl: location.href } }, '*');
  } catch {
    /* ignore */
  }
}

function seen(key: string, ttlMs = 30_000): boolean {
  if (reported.size > 600) reported.clear();
  const bucket = Math.floor(Date.now() / ttlMs);
  const full = `${key}|${bucket}`;
  if (reported.has(full)) return true;
  reported.add(full);
  return false;
}

const MANIFEST_HINT_RE = /(?:^|[/.?&=_:-])(m3u8|mpd|hls|dash|master|playlist|manifest|chunklist|index\.txt)(?:$|[/.?&=_:-])/i;

function looksInteresting(url: string, contentType?: string): boolean {
  if (!url || !/^https?:/i.test(url)) return false;
  if (/\.(js|mjs|css|json|png|jpe?g|gif|webp|svg|ico|woff2?|ttf)(\?|$)/i.test(url) && !contentType) {
    return false;
  }
  if (contentType && /mpegurl|dash\+xml|^(video|audio)\//i.test(contentType)) return true;
  if (/\.(m3u8|mpd|mp4|m4v|webm|mkv|mov|mp3|m4a|aac|ogg|opus|wav|flac|vtt|srt)(\?|$)/i.test(url)) return true;
  if (
    (!contentType || /^(?:text\/(?:plain|xml)|application\/(?:octet-stream|xml)|binary\/octet-stream)/i.test(contentType)) &&
    MANIFEST_HINT_RE.test(url)
  ) {
    return true;
  }
  return false;
}

function absolute(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url, location.href).href;
  } catch {
    return undefined;
  }
}

function reportNetwork(kind: 'fetch' | 'xhr', url: string, contentType?: string): void {
  if (window.__prismExtensive !== true) return;
  if (!url || !/^https?:/i.test(url)) return;
  if (!looksInteresting(url, contentType)) return;
  if (seen(`${kind}:${url}`)) return;
  post({ kind, url, contentType });
}

function reportDiscoveredUrl(url: string): void {
  const abs = absolute(url);
  if (!abs || !/^https?:/i.test(abs)) return;
  if (seen(`disc:${abs}`, 60_000)) return;
  const isManifest = /\.(?:m3u8|mpd)(?:$|[?#])/i.test(abs);
  post({
    kind: isManifest ? 'manifest' : 'media',
    url: abs,
    mediaTag: /\.(?:mp3|m4a|ogg|opus)(?:$|[?#])/i.test(abs) ? 'audio' : 'video',
  });
}

function inspectJsonPayload(sourceUrl: string, text: string): void {
  if (window.__prismExtensive !== true || jsonInspectBudget <= 0) return;
  if (!text || text.length > 524_288) return;
  jsonInspectBudget--;
  for (const url of extractMediaUrlsFromText(text, sourceUrl || location.href, 10)) {
    reportDiscoveredUrl(url);
  }
}

// ---- Closed Shadow DOM & History SPA Hooks --------------------------------------

function installShadowHook(): void {
  const proto = Element.prototype;
  if (!proto?.attachShadow) return;
  const orig = proto.attachShadow;
  try {
    proto.attachShadow = function prismAttachShadow(this: Element, init: ShadowRootInit): ShadowRoot {
      const root = orig.call(this, init);
      try {
        if (init?.mode === 'closed') closedShadows.set(this, root);
      } catch {
        /* ignore */
      }
      return root;
    };
  } catch {
    /* frozen prototype */
  }
}

function installHistoryHook(): void {
  const origPush = history.pushState;
  const origReplace = history.replaceState;
  let lastPath = location.href.split('#')[0]!;
  let lastPathname = location.pathname;
  const notifyIfChanged = (isReplace: boolean) => {
    const nextPath = location.href.split('#')[0]!;
    const nextPathname = location.pathname;
    if (isReplace && nextPathname === lastPathname) {
      // Ignore in-place timestamp/referrer query tweaks (e.g. Twitch `?t=00h01m` or `?referrer=raid`).
      lastPath = nextPath;
      return;
    }
    if (nextPath !== lastPath) {
      lastPath = nextPath;
      lastPathname = nextPathname;
      jsonInspectBudget = 120;
      try {
        window.dispatchEvent(new CustomEvent('prism:spa-nav'));
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        scanMedia(false);
        scanLivePlayers();
      }, 600);
    }
  };
  try {
    history.pushState = function prismPushState(this: History, ...args: Parameters<History['pushState']>) {
      const ret = origPush.apply(this, args);
      notifyIfChanged(false);
      return ret;
    };
    history.replaceState = function prismReplaceState(this: History, ...args: Parameters<History['replaceState']>) {
      const ret = origReplace.apply(this, args);
      notifyIfChanged(true);
      return ret;
    };
  } catch {
    /* ignore */
  }
}

// ---- Fetch & XHR Hooks (with JSON/API payload extraction) -----------------------

function installFetchHook(): void {
  const original = window.fetch;
  if (typeof original !== 'function') return;
  try {
    window.fetch = function prismFetch(this: WindowOrWorkerGlobalScope, ...args: Parameters<typeof fetch>) {
      const result = original.apply(window, args);
      if (window.__prismExtensive !== true) return result;
      try {
        const input = args[0];
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input && typeof input === 'object' && 'url' in input
                ? String((input as Request).url)
                : undefined;
        if (url) {
          void Promise.resolve(result)
            .then((response) => {
              try {
                const resolved = absolute(response.url || url) ?? url;
                const contentType = response.headers.get('content-type') ?? undefined;
                reportNetwork('fetch', resolved, contentType);
                if (
                  response.ok &&
                  jsonInspectBudget > 0 &&
                  contentType &&
                  /application\/json|text\/plain/i.test(contentType) &&
                  !(Number(response.headers.get('content-length')) > 524_288) &&
                  !seen(`json:${resolved}`, 60_000)
                ) {
                  void response
                    .clone()
                    .text()
                    .then((text) => inspectJsonPayload(resolved, text))
                    .catch(() => undefined);
                }
              } catch {
                /* ignore */
              }
            })
            .catch(() => undefined);
        }
      } catch {
        /* never let observation break the page */
      }
      return result;
    } as typeof fetch;
  } catch {
    /* frozen fetch */
  }
}

function installXhrHook(): void {
  const proto = XMLHttpRequest.prototype;
  const originalOpen = proto.open;
  const originalSend = proto.send;
  try {
    proto.open = function prismOpen(this: XMLHttpRequest, ...args: unknown[]) {
      if (window.__prismExtensive === true) {
        try {
          const url = typeof args[1] === 'string' ? args[1] : String(args[1] ?? '');
          (this as unknown as { __prismUrl?: string }).__prismUrl = url;
        } catch {
          /* ignore */
        }
      }
      return (originalOpen as (...a: unknown[]) => void).apply(this, args);
    } as typeof proto.open;

    proto.send = function prismSend(this: XMLHttpRequest, ...args: unknown[]) {
      if (window.__prismExtensive === true) {
        try {
          this.addEventListener(
            'load',
            () => {
              try {
                const url = this.responseURL || (this as unknown as { __prismUrl?: string }).__prismUrl;
                if (!url) return;
                const contentType = this.getResponseHeader('content-type') ?? undefined;
                reportNetwork('xhr', url, contentType);
                if (
                  this.status >= 200 &&
                  this.status < 300 &&
                  jsonInspectBudget > 0 &&
                  contentType &&
                  /application\/json|text\/plain/i.test(contentType) &&
                  (this.responseType === '' || this.responseType === 'text') &&
                  typeof this.responseText === 'string' &&
                  this.responseText.length <= 524_288 &&
                  !seen(`json:${url}`, 60_000)
                ) {
                  inspectJsonPayload(url, this.responseText);
                }
              } catch {
                /* ignore */
              }
            },
            { once: true },
          );
        } catch {
          /* ignore */
        }
      }
      return (originalSend as (...a: unknown[]) => void).apply(this, args);
    } as typeof proto.send;
  } catch {
    /* ignore */
  }
}

// ---- Opt-In MSE SourceBuffer Stream Recorder ------------------------------------

const MAX_MSE_TOTAL_BYTES = 512 * 1024 * 1024;
const MAX_INIT_BYTES = 256 * 1024;

interface MseTrack {
  id: number;
  mime: string;
  role: 'video' | 'audio';
  initSegment: Uint8Array | null;
  chunks: Uint8Array[];
  bytes: number;
}

const mseTracksBySb = new WeakMap<SourceBuffer, MseTrack>();
const mseTracks: MseTrack[] = [];
let nextMseTrackId = 1;
let mseRecording = false;
let mseTotalBytes = 0;
let mseStatusTimer: ReturnType<typeof setTimeout> | null = null;

function toUint8Copy(data: BufferSource): Uint8Array | null {
  try {
    if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    }
  } catch {
    /* ignore detached buffers */
  }
  return null;
}

function isLikelyInitSegment(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false;
  // MP4 / fMP4 `ftyp` or `moov`
  const box = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
  if (box === 'ftyp' || box === 'moov') return true;
  // WebM / Matroska EBML header
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return true;
  return false;
}

function currentMseStatus(): MseCaptureStatus {
  let videoBytes = 0;
  let audioBytes = 0;
  let chunks = 0;
  let hasInit = false;
  const mimes: string[] = [];
  for (const track of mseTracks) {
    if (!mimes.includes(track.mime)) mimes.push(track.mime);
    if (track.initSegment) hasInit = true;
    chunks += track.chunks.length;
    if (track.role === 'audio') audioBytes += track.bytes;
    else videoBytes += track.bytes;
  }
  return {
    available: mseTracks.length > 0,
    recording: mseRecording,
    bytes: videoBytes + audioBytes,
    videoBytes,
    audioBytes,
    chunks,
    mimes: mimes.slice(0, 6),
    hasInit,
  };
}

function emitMseStatusSoon(): void {
  if (mseStatusTimer) return;
  mseStatusTimer = setTimeout(() => {
    mseStatusTimer = null;
    const status = currentMseStatus();
    post({
      kind: 'mse',
      url: location.href,
      mime: status.mimes[0] || 'video/mp4',
      isBlob: true,
      mseStatus: status,
    });
  }, 450);
}

function sanitizeSaveStem(raw: string): string {
  return (
    raw
      .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 110) || 'prism-recording'
  );
}

function extForMseMime(mime: string, role: 'video' | 'audio'): string {
  const m = mime.toLowerCase();
  if (m.includes('webm')) return 'webm';
  if (role === 'audio') {
    if (m.includes('mpeg')) return 'mp3';
    if (m.includes('ogg')) return 'ogg';
    return 'm4a';
  }
  return 'mp4';
}

function saveMseRecordings(rawTitle?: string): void {
  const stem = sanitizeSaveStem(rawTitle || document.title || location.hostname);
  const nonEmpty = mseTracks.filter((t) => t.bytes > 0);
  const hasMultiple = nonEmpty.length > 1;
  nonEmpty.forEach((track, idx) => {
    const parts: BlobPart[] = [];
    // Prepend cached init segment if recording began mid-playback and chunk[0] isn't already an init box.
    if (track.initSegment && (!track.chunks[0] || !isLikelyInitSegment(track.chunks[0]))) {
      parts.push(track.initSegment.slice().buffer);
    }
    for (const c of track.chunks) parts.push(c.slice().buffer);
    const mimeClean = track.mime.split(';')[0]?.trim() || (track.role === 'audio' ? 'audio/mp4' : 'video/mp4');
    const blob = new Blob(parts, { type: mimeClean });
    const ext = extForMseMime(track.mime, track.role);
    const suffix = hasMultiple ? ` (${track.role}${idx > 1 ? ` ${idx + 1}` : ''})` : '';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${stem}${suffix}.${ext}`;
    a.style.display = 'none';
    (document.body ?? document.documentElement).appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  });
}

function handleMseCommand(action: string, reqId?: string, title?: string): void {
  if (action === 'start') {
    mseRecording = true;
    emitMseStatusSoon();
  } else if (action === 'stop') {
    mseRecording = false;
    emitMseStatusSoon();
  } else if (action === 'save') {
    saveMseRecordings(title);
  } else if (action === 'clear') {
    mseRecording = false;
    mseTotalBytes = 0;
    for (const track of mseTracks) {
      track.chunks = [];
      track.bytes = 0;
    }
    emitMseStatusSoon();
  }
  const status = currentMseStatus();
  if (reqId) {
    try {
      window.postMessage({ __prism: MSE_REPLY_CHANNEL, reqId, status }, '*');
    } catch {
      /* ignore */
    }
  }
}

function installMseHooks(): void {
  const MediaSourceCtor = (window as unknown as { MediaSource?: typeof MediaSource }).MediaSource;
  if (MediaSourceCtor?.prototype?.addSourceBuffer) {
    const originalAdd = MediaSourceCtor.prototype.addSourceBuffer;
    try {
      MediaSourceCtor.prototype.addSourceBuffer = function prismAdd(
        this: MediaSource,
        mime: string,
      ): SourceBuffer {
        const sb = originalAdd.call(this, mime);
        if (window.__prismExtensive === true) {
          try {
            const role: 'video' | 'audio' = /^audio\//i.test(mime) ? 'audio' : 'video';
            const track: MseTrack = {
              id: nextMseTrackId++,
              mime: String(mime || 'video/mp4').slice(0, 120),
              role,
              initSegment: null,
              chunks: [],
              bytes: 0,
            };
            mseTracksBySb.set(sb, track);
            if (mseTracks.length >= 8) mseTracks.shift();
            mseTracks.push(track);
            if (!seen(`mime:${mime}`)) {
              post({ kind: 'mse', mime, url: location.href, isBlob: true, mseStatus: currentMseStatus() });
            }
          } catch {
            /* ignore */
          }
        }
        return sb;
      } as typeof MediaSourceCtor.prototype.addSourceBuffer;
    } catch {
      /* ignore */
    }
  }

  const SourceBufferCtor = (window as unknown as { SourceBuffer?: typeof SourceBuffer }).SourceBuffer;
  if (SourceBufferCtor?.prototype?.appendBuffer) {
    const originalAppend = SourceBufferCtor.prototype.appendBuffer;
    try {
      SourceBufferCtor.prototype.appendBuffer = function prismAppend(
        this: SourceBuffer & { __prismSeen?: boolean },
        data: BufferSource,
      ): void {
        if (window.__prismExtensive === true && data) {
          try {
            const track = mseTracksBySb.get(this);
            const byteLen = 'byteLength' in data ? Number(data.byteLength) : 0;
            if (track && byteLen > 0) {
              // Always passively retain the tiny init segment (<= 256 KiB) so mid-stream recordings stay playable.
              if (!track.initSegment && byteLen <= MAX_INIT_BYTES) {
                const copy = toUint8Copy(data);
                if (copy && (isLikelyInitSegment(copy) || !this.__prismSeen)) {
                  track.initSegment = copy;
                }
              }
              if (mseRecording && mseTotalBytes + byteLen <= MAX_MSE_TOTAL_BYTES) {
                const copy = toUint8Copy(data);
                if (copy) {
                  track.chunks.push(copy);
                  track.bytes += copy.byteLength;
                  mseTotalBytes += copy.byteLength;
                  emitMseStatusSoon();
                }
              }
            }
            if (!this.__prismSeen) {
              this.__prismSeen = true;
              post({
                kind: 'mse',
                url: location.href,
                mime: track?.mime || 'video/mp4',
                isBlob: true,
                mseStatus: currentMseStatus(),
              });
            }
          } catch {
            /* ignore */
          }
        }
        return originalAppend.call(this, data);
      } as typeof SourceBufferCtor.prototype.appendBuffer;
    } catch {
      /* ignore */
    }
  }
}

// ---- Live Player Instance Inspection (Pre-Play Discovery) -----------------------

function scanLivePlayers(): void {
  try {
    const w = window as unknown as Record<string, unknown>;
    // 1) JW Player
    const jw = w.jwplayer;
    if (typeof jw === 'function') {
      try {
        const inst = (jw as () => { getPlaylist?: () => Array<{ file?: string; sources?: Array<{ file?: string }> }> })();
        const playlist = inst?.getPlaylist?.();
        if (Array.isArray(playlist)) {
          for (const item of playlist) {
            if (typeof item?.file === 'string') reportDiscoveredUrl(item.file);
            for (const s of item?.sources ?? []) {
              if (typeof s?.file === 'string') reportDiscoveredUrl(s.file);
            }
          }
        }
      } catch {
        /* ignore */
      }
    }
    // 2) Video.js
    const vjs = w.videojs as { getAllPlayers?: () => Array<{ currentSrc?: () => string; currentSources?: () => Array<{ src?: string }> }> } | undefined;
    if (typeof vjs?.getAllPlayers === 'function') {
      try {
        for (const p of vjs.getAllPlayers()) {
          const cur = p?.currentSrc?.();
          if (typeof cur === 'string') reportDiscoveredUrl(cur);
          for (const s of p?.currentSources?.() ?? []) {
            if (typeof s?.src === 'string') reportDiscoveredUrl(s.src);
          }
        }
      } catch {
        /* ignore */
      }
    }
    // 3) Attached hls.js / dashjs / Plyr / Clappr instances on `<video>` elements
    const lookupClosed = (el: Element) => closedShadows.get(el);
    walkShadowElements<HTMLMediaElement>(document, 'video, audio', 80, lookupClosed).forEach((el) => {
      const anyEl = el as unknown as Record<string, unknown>;
      for (const prop of ['hls', '_hls', 'hlsPlayer', 'dashPlayer', 'player', 'plyr']) {
        const inst = anyEl[prop] as Record<string, unknown> | undefined;
        if (!inst || typeof inst !== 'object') continue;
        if (typeof inst.url === 'string') reportDiscoveredUrl(inst.url);
        if (typeof inst.getSource === 'function') {
          try {
            const src = (inst.getSource as () => unknown)();
            if (typeof src === 'string') reportDiscoveredUrl(src);
          } catch {
            /* ignore */
          }
        }
        if (typeof inst.currentSrc === 'function') {
          try {
            const src = (inst.currentSrc as () => unknown)();
            if (typeof src === 'string') reportDiscoveredUrl(src);
          } catch {
            /* ignore */
          }
        }
      }
    });
    // 4) Bounded walk of common SSR globals (`__INITIAL_STATE__`, `__NUXT__`, `__APOLLO_STATE__`)
    const visited = new WeakSet<object>();
    let nodeBudget = 350;
    const walkState = (node: unknown, depth: number): void => {
      if (nodeBudget <= 0 || depth > 5 || !node) return;
      if (typeof node === 'string') {
        if (node.length >= 16 && node.length <= 2048 && /\.(?:m3u8|mpd|mp4|webm)(?:$|[?#])/i.test(node)) {
          reportDiscoveredUrl(node);
        }
        return;
      }
      if (typeof node !== 'object') return;
      if (visited.has(node)) return;
      visited.add(node);
      nodeBudget--;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && i < 40 && nodeBudget > 0; i++) walkState(node[i], depth + 1);
      } else {
        const keys = Object.keys(node as Record<string, unknown>);
        for (let i = 0; i < keys.length && i < 40 && nodeBudget > 0; i++) {
          walkState((node as Record<string, unknown>)[keys[i]!], depth + 1);
        }
      }
    };
    for (const key of ['__INITIAL_STATE__', '__NUXT__', '__APOLLO_STATE__']) {
      if (w[key]) walkState(w[key], 0);
    }
  } catch {
    /* ignore */
  }
}

function ensureNetworkHooks(): void {
  if (networkHooksInstalled || window.__prismExtensive !== true) return;
  networkHooksInstalled = true;
  installShadowHook();
  installHistoryHook();
  installFetchHook();
  installXhrHook();
  installMseHooks();
}

function reportMedia(element: HTMLMediaElement, force = false): void {
  try {
    const source =
      element.currentSrc ||
      element.src ||
      element.querySelector('source')?.getAttribute('src') ||
      undefined;
    const url = source ? (source.startsWith('blob:') ? source : absolute(source)) : undefined;
    if (!url) return;
    const video = element as HTMLVideoElement;
    const signature = `${url}|${video.videoWidth}|${video.videoHeight}|${Math.round(element.duration || 0)}|${video.poster}`;
    if (!force && seen(`media:${signature}`, 60_000)) return;
    const poster = video.poster
      ? absolute(video.poster)
      : element.tagName === 'VIDEO'
        ? captureVideoFrameThumbnail(video)
        : undefined;
    post({
      kind: 'media',
      url,
      mediaTag: element.tagName === 'AUDIO' ? 'audio' : 'video',
      width: video.videoWidth || undefined,
      height: video.videoHeight || undefined,
      duration: Number.isFinite(element.duration) && element.duration > 0 ? element.duration : undefined,
      poster,
      isBlob: url.startsWith('blob:'),
      muted: element.muted || element.defaultMuted || element.volume === 0,
      loop: element.loop,
      autoplay: element.autoplay,
    });
  } catch {
    /* ignore */
  }
}

function scanMedia(force = false): void {
  try {
    const lookupClosed = (el: Element) => closedShadows.get(el);
    walkShadowElements<HTMLMediaElement>(document, 'video, audio', 80, lookupClosed).forEach((element) => {
      if (element instanceof HTMLMediaElement) reportMedia(element, force);
    });
  } catch {
    /* ignore */
  }
}

function installMediaHooks(): void {
  const handler = (event: Event): void => {
    if (event.target instanceof HTMLMediaElement) reportMedia(event.target);
  };
  document.addEventListener('loadedmetadata', handler, true);
  document.addEventListener('loadeddata', handler, true);
  document.addEventListener('canplay', handler, true);
  document.addEventListener('durationchange', handler, true);
  document.addEventListener('play', handler, true);

  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        scanMedia();
        scanLivePlayers();
      },
      { once: true },
    );
  } else {
    scanMedia();
    scanLivePlayers();
  }
  setTimeout(() => {
    scanMedia();
    scanLivePlayers();
  }, 1500);
}

function parseJsonDetail<T>(detail: unknown): T {
  if (typeof detail === 'string') {
    try {
      return JSON.parse(detail) as T;
    } catch {
      return {} as T;
    }
  }
  return (detail && typeof detail === 'object' ? detail : {}) as T;
}

function install(): void {
  if (installed || window.__prismHooksInstalled) return;
  installed = true;
  window.__prismHooksInstalled = true;
  try {
    if (window.__prismExtensive === undefined) window.__prismExtensive = true;
    window.addEventListener('prism:rescan', () => {
      scanMedia(true);
      scanLivePlayers();
    });
    window.addEventListener('prism:config', (e) => {
      const cfg = parseJsonDetail<{ extensive?: boolean }>((e as CustomEvent).detail);
      const extensive = Boolean(cfg.extensive);
      window.__prismExtensive = extensive;
      if (extensive) ensureNetworkHooks();
    });
    window.addEventListener('prism:mse', (e) => {
      const cmd = parseJsonDetail<{ action?: string; reqId?: string; title?: string }>((e as CustomEvent).detail);
      if (cmd.action) handleMseCommand(cmd.action, cmd.reqId, cmd.title);
    });
    if (window.__prismExtensive === true) ensureNetworkHooks();
    installMediaHooks();
  } catch {
    /* page hooks are best-effort and must never throw into the page */
  }
}

install();
