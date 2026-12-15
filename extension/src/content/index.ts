/** Content script (all frames, document_start): bypass modifier, video/audio button, and page-hooks bridge. */
import { api } from '../shared/api';
import type { MseCaptureStatus } from '../shared/messages';
import type { PageEvent, PageMeta } from '../shared/moss';
import { isExcluded } from '../shared/rules';
import { STATE_KEY, type StoredState, normalizeState } from '../shared/settings';
import { initBypass, setBypassKey } from './bypass';
import {
  captureVideoFrameThumbnail,
  extractMediaSources,
  extractStructuredPageMedia,
  walkShadowElements,
} from './dom-scan';
import { VideoButton } from './video-button';

declare global {
  interface Window {
    __prismContentLoaded?: boolean;
  }
}

const HOOK_CHANNEL = 'prism-hooks-v1';
const MSE_REPLY_CHANNEL = 'prism-mse-reply-v1';
const HOOK_KINDS = new Set(['media', 'manifest', 'fetch', 'xhr', 'mse', 'embed']);
const sentEventKeys = new Set<string>();
const pendingMseReplies = new Map<string, (status: MseCaptureStatus | undefined) => void>();
let mseReqCounter = 1;

function resolveUrl(url: string | null | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url, location.href).href;
  } catch {
    return undefined;
  }
}

function sendBg(message: unknown): void {
  try {
    const maybe = api.runtime.sendMessage(message);
    if (maybe && typeof maybe.catch === 'function') void maybe.catch(() => undefined);
  } catch {
    /* extension context invalidated */
  }
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function sanitizePoster(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  if (/^https?:/i.test(raw)) return raw.slice(0, 30_000);
  if (/^data:image\/(?:jpeg|webp|png);base64,/i.test(raw) && raw.length <= 65_536) return raw;
  return undefined;
}

function sanitizeMseStatus(raw: unknown): MseCaptureStatus | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const s = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const mimes = Array.isArray(s.mimes)
    ? s.mimes.filter((x): x is string => typeof x === 'string').map((x) => x.slice(0, 120)).slice(0, 6)
    : [];
  return {
    available: Boolean(s.available),
    recording: Boolean(s.recording),
    bytes: num(s.bytes),
    videoBytes: num(s.videoBytes),
    audioBytes: num(s.audioBytes),
    chunks: num(s.chunks),
    mimes,
    hasInit: Boolean(s.hasInit),
  };
}

function sanitizeEvent(raw: unknown): PageEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const event = raw as Record<string, unknown>;
  if (typeof event.kind !== 'string' || !HOOK_KINDS.has(event.kind)) return null;
  const url = typeof event.url === 'string' ? event.url.slice(0, 30_000) : undefined;
  if (url && !/^(https?:|blob:)/i.test(url)) return null;
  const mseStatus = sanitizeMseStatus(event.mseStatus);
  return {
    kind: event.kind as PageEvent['kind'],
    url,
    contentType: typeof event.contentType === 'string' ? event.contentType.slice(0, 200) : undefined,
    mediaTag: event.mediaTag === 'video' || event.mediaTag === 'audio' ? event.mediaTag : undefined,
    title: typeof event.title === 'string' ? event.title.slice(0, 500) : undefined,
    width: asNumber(event.width),
    height: asNumber(event.height),
    duration: asNumber(event.duration),
    poster: sanitizePoster(event.poster),
    mime: typeof event.mime === 'string' ? event.mime.slice(0, 200) : undefined,
    isBlob: Boolean(event.isBlob),
    muted: Boolean(event.muted),
    loop: Boolean(event.loop),
    autoplay: Boolean(event.autoplay),
    frameUrl: typeof event.frameUrl === 'string' ? event.frameUrl.slice(0, 30_000) : undefined,
    ...(mseStatus ? { mseStatus } : {}),
  };
}

function metaContent(selector: string): string | undefined {
  try {
    return document.querySelector(selector)?.getAttribute('content') ?? undefined;
  } catch {
    return undefined;
  }
}

function collectMeta(): PageMeta {
  const video = document.querySelector('video[poster]')?.getAttribute('poster');
  const icon = document.querySelector('link[rel="icon"], link[rel="shortcut icon"]')?.getAttribute('href');
  return {
    url: location.href,
    title: document.title,
    poster:
      resolveUrl(metaContent('meta[property="og:image"]')) ??
      resolveUrl(metaContent('meta[name="twitter:image"]')) ??
      resolveUrl(video),
    favicon: resolveUrl(icon),
  };
}

function sendMeta(): void {
  try {
    sendBg({ kind: 'pageMeta', meta: collectMeta() });
  } catch {
    /* ignore */
  }
}

let metaTimer = 0;
function scheduleMeta(): void {
  if (metaTimer) return;
  metaTimer = window.setTimeout(() => {
    metaTimer = 0;
    sendMeta();
  }, 250);
}

function broadcastHookConfig(extensive: boolean): void {
  try {
    window.dispatchEvent(new CustomEvent('prism:config', { detail: JSON.stringify({ extensive }) }));
  } catch {
    /* ignore */
  }
}

function relayMseCommand(action: string, title?: string): Promise<MseCaptureStatus | undefined> {
  return new Promise((resolve) => {
    const reqId = `m${mseReqCounter++}:${Date.now()}`;
    const timer = window.setTimeout(() => {
      pendingMseReplies.delete(reqId);
      resolve(undefined);
    }, 500);
    pendingMseReplies.set(reqId, (status) => {
      clearTimeout(timer);
      pendingMseReplies.delete(reqId);
      resolve(status);
    });
    try {
      window.dispatchEvent(new CustomEvent('prism:mse', { detail: JSON.stringify({ action, reqId, title }) }));
    } catch {
      clearTimeout(timer);
      pendingMseReplies.delete(reqId);
      resolve(undefined);
    }
  });
}

function buildMediaEvents(el: HTMLMediaElement): PageEvent[] {
  const sources = extractMediaSources(el, location.href);
  if (!sources.length) return [];
  const isVideo = el.tagName === 'VIDEO';
  const video = isVideo ? (el as HTMLVideoElement) : null;
  const width = video?.videoWidth || undefined;
  const height = video?.videoHeight || undefined;
  const duration = Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined;
  const poster = video?.poster
    ? resolveUrl(video.poster)?.slice(0, 30_000)
    : video
      ? captureVideoFrameThumbnail(video)
      : undefined;
  return sources.map((s) => ({
    kind: 'media' as const,
    url: s.url,
    ...(s.contentType ? { contentType: s.contentType } : {}),
    mediaTag: isVideo ? ('video' as const) : ('audio' as const),
    width,
    height,
    duration,
    poster,
    isBlob: s.url.startsWith('blob:'),
    muted: el.muted,
    loop: el.loop,
    autoplay: el.autoplay,
    frameUrl: location.href,
  }));
}

function emitEventOnce(ev: PageEvent, force = false): void {
  const key = `${ev.kind}|${ev.url ?? ''}|${ev.width ?? 0}x${ev.height ?? 0}|${Math.round(ev.duration ?? 0)}|${ev.poster ? 1 : 0}`;
  if (!force && sentEventKeys.has(key)) return;
  if (sentEventKeys.size > 400) sentEventKeys.clear();
  sentEventKeys.add(key);
  sendBg({ kind: 'pageEvent', event: ev, pageUrl: location.href });
}

function reportMediaElement(el: HTMLMediaElement, force = false, noEmit = false): PageEvent[] {
  try {
    const events = buildMediaEvents(el);
    if (!noEmit) {
      for (const ev of events) emitEventOnce(ev, force);
    }
    return events;
  } catch {
    return [];
  }
}

function scanPassiveMedia(force = false, noEmit = false): PageEvent[] {
  const collected: PageEvent[] = [];
  try {
    for (const el of walkShadowElements<HTMLMediaElement>(document, 'video, audio')) {
      if (el instanceof HTMLMediaElement) {
        collected.push(...reportMediaElement(el, force, noEmit));
      }
    }
    for (const ev of extractStructuredPageMedia(document, location.href)) {
      if (!noEmit) emitEventOnce(ev, force);
      collected.push(ev);
    }
  } catch {
    /* ignore */
  }
  return collected;
}

let domScanTimer = 0;
function scheduleDomScan(): void {
  if (domScanTimer) return;
  domScanTimer = window.setTimeout(() => {
    domScanTimer = 0;
    scanPassiveMedia(false);
  }, 400);
}

function nodeHasMediaOrFrame(node: Node): boolean {
  if (node.nodeType !== 1) return false;
  const el = node as Element;
  const tag = el.tagName;
  if (tag === 'VIDEO' || tag === 'AUDIO' || tag === 'IFRAME' || tag === 'SOURCE') return true;
  if (!el.firstElementChild) return false;
  try {
    return Boolean(el.querySelector('video, audio, iframe'));
  } catch {
    return false;
  }
}

function installBridge(): void {
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data as { __prism?: unknown; event?: unknown; reqId?: unknown; status?: unknown } | null;
    if (!data) return;
    if (data.__prism === MSE_REPLY_CHANNEL && typeof data.reqId === 'string') {
      const cb = pendingMseReplies.get(data.reqId);
      if (cb) cb(sanitizeMseStatus(data.status));
      return;
    }
    if (data.__prism !== HOOK_CHANNEL) return;
    const sanitized = sanitizeEvent(data.event);
    if (!sanitized) return;
    sendBg({ kind: 'pageEvent', event: sanitized, pageUrl: location.href });
  });

  // Zero-overhead passive capture listeners for `<video>`/`<audio>` dimensions, duration, thumbnails & ambient loops.
  const onMediaEvent = (event: Event): void => {
    if (event.target instanceof HTMLMediaElement) reportMediaElement(event.target);
  };
  document.addEventListener('loadedmetadata', onMediaEvent, true);
  document.addEventListener('loadeddata', onMediaEvent, true);
  document.addEventListener('play', onMediaEvent, true);
  document.addEventListener('canplay', onMediaEvent, true);

  const onNav = () => {
    sentEventKeys.clear();
    scheduleMeta();
    setTimeout(() => scanPassiveMedia(), 800);
  };
  window.addEventListener('popstate', onNav);
  window.addEventListener('prism:spa-nav', onNav);
  document.addEventListener('yt-navigate-finish', onNav);
  const nav = (window as unknown as { navigation?: EventTarget }).navigation;
  nav?.addEventListener('navigatesuccess', onNav);

  // Debounced MutationObserver strictly filtered to dynamically added `<video>`, `<audio>`, or `<iframe>` nodes.
  const startObserver = () => {
    if (!document.documentElement) return;
    try {
      const mo = new MutationObserver((records) => {
        for (const r of records) {
          for (const n of r.addedNodes) {
            if (nodeHasMediaOrFrame(n)) {
              scheduleDomScan();
              return;
            }
          }
        }
      });
      mo.observe(document.documentElement, { childList: true, subtree: true });
    } catch {
      /* ignore */
    }
  };

  const onReady = () => {
    sendMeta();
    scanPassiveMedia();
  };
  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        onReady();
        startObserver();
      },
      { once: true },
    );
  } else {
    onReady();
    startObserver();
  }
  setTimeout(onReady, 1200);
  setTimeout(onReady, 3500);
}

if (!window.__prismContentLoaded) {
  window.__prismContentLoaded = true;
  initBypass();
  installBridge();
  const button = new VideoButton();
  let lastState: StoredState = normalizeState(undefined);

  const apply = (raw: unknown) => {
    const st = normalizeState(raw);
    lastState = st;
    const excluded = isExcluded([location.href], st.settings.excludedSites);
    setBypassKey(st.settings.bypassKey);
    button.setExcluded(excluded);
    button.setVideoSites(st.settings.videoSites);
    button.setStyle(st.settings.videoButtonStyle);
    button.setMinDuration(st.settings.videoMinDurationSecs ?? 0);
    broadcastHookConfig(Boolean(st.extensiveDetection) && !excluded);
    const enable = () => button.setEnabled(st.settings.showVideoButton && !excluded);
    if (document.documentElement) enable();
    else document.addEventListener('DOMContentLoaded', enable, { once: true });
  };

  api.storage.local
    .get(STATE_KEY)
    .then((r) => apply(r[STATE_KEY]))
    .catch(() => apply(undefined));
  api.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[STATE_KEY]) apply(changes[STATE_KEY].newValue);
  });
  api.runtime.onMessage.addListener(
    (
      msg: { kind?: string; extensive?: boolean; pageUrl?: string; noEmit?: boolean; action?: string; title?: string } | undefined,
      _sender,
      sendResponse,
    ) => {
      if (msg?.kind === 'setExtensive') {
        const excluded = isExcluded([location.href], lastState.settings.excludedSites);
        broadcastHookConfig(Boolean(msg.extensive) && !excluded);
        sendResponse({ ok: true });
        return false;
      }
      if (msg?.kind === 'rescanMedia') {
        const events = scanPassiveMedia(true, Boolean(msg.noEmit));
        sendMeta();
        sendResponse({ ok: true, events });
        return false;
      }
      if (msg?.kind === 'mseControl' && msg.action) {
        void relayMseCommand(msg.action, msg.title).then((status) => sendResponse({ ok: true, status }));
        return true;
      }
      if (msg?.kind === 'videoOptionsReady' && msg.pageUrl) {
        button.onOptionsReady(msg.pageUrl);
        sendResponse({ ok: true });
        return false;
      }
      if (msg?.kind !== 'showVideoMenu') return false;
      sendResponse({ ok: button.openForContextMenu() });
      return false;
    },
  );
}
