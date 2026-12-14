/**
 * MAIN-world, read-only hooks.
 * - Always observes `<video>` / `<audio>` metadata and `ambientLoop` state (lightweight, debounced 400ms).
 * - Deep `fetch` / `XHR` / `MediaSource` interception is strictly gated on `window.__prismExtensive === true`
 *   (toggled by `'prism:config'` from the isolated content script) — zero prototype patching when off.
 */
import type { PageEvent } from '../shared/moss';
import { walkShadowElements } from './dom-scan';

const CHANNEL = 'prism-hooks-v1';
const reported = new Set<string>();
let installed = false;
let networkHooksInstalled = false;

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
  // Catch extensionless HLS/DASH playlists served as text/plain, octet-stream, or XML.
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
                const contentType = response.headers.get('content-type') ?? undefined;
                reportNetwork('fetch', absolute(url) ?? url, contentType);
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
                if (url) reportNetwork('xhr', url, this.getResponseHeader('content-type') ?? undefined);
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

function installMseHooks(): void {
  const MediaSourceCtor = (window as unknown as { MediaSource?: typeof MediaSource }).MediaSource;
  if (MediaSourceCtor?.prototype?.addSourceBuffer) {
    const originalAdd = MediaSourceCtor.prototype.addSourceBuffer;
    try {
      MediaSourceCtor.prototype.addSourceBuffer = function prismAdd(
        this: MediaSource,
        mime: string,
      ): SourceBuffer {
        if (window.__prismExtensive === true) {
          try {
            if (!seen(`mime:${mime}`)) post({ kind: 'mse', mime, url: location.href });
          } catch {
            /* ignore */
          }
        }
        return originalAdd.call(this, mime);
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
        if (window.__prismExtensive === true) {
          try {
            if (!this.__prismSeen) {
              this.__prismSeen = true;
              const length = data && 'byteLength' in data ? Number(data.byteLength) : undefined;
              post({
                kind: 'mse',
                url: location.href,
                isBlob: true,
                duration: length,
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

function ensureNetworkHooks(): void {
  if (networkHooksInstalled || window.__prismExtensive !== true) return;
  networkHooksInstalled = true;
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
    const signature = `${url}|${video.videoWidth}|${video.videoHeight}|${element.duration}|${video.poster}`;
    if (!force && seen(`media:${signature}`, 60_000)) return;
    post({
      kind: 'media',
      url,
      mediaTag: element.tagName === 'AUDIO' ? 'audio' : 'video',
      width: video.videoWidth || undefined,
      height: video.videoHeight || undefined,
      duration: Number.isFinite(element.duration) && element.duration > 0 ? element.duration : undefined,
      poster: video.poster ? absolute(video.poster) : undefined,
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
    walkShadowElements<HTMLMediaElement>(document, 'video, audio').forEach((element) => {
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

  // One-shot initial scans (no subtree MutationObserver to keep CPU near zero).
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => scanMedia(), { once: true });
  } else {
    scanMedia();
  }
  setTimeout(scanMedia, 1500);
}

function parseConfigDetail(detail: unknown): { extensive?: boolean } {
  if (typeof detail === 'string') {
    try {
      return JSON.parse(detail) as { extensive?: boolean };
    } catch {
      return {};
    }
  }
  return detail && typeof detail === 'object' ? (detail as { extensive?: boolean }) : {};
}

function install(): void {
  if (installed || window.__prismHooksInstalled) return;
  installed = true;
  window.__prismHooksInstalled = true;
  try {
    // Dynamically registered only when Extensive detection is enabled — enable network hooks immediately
    // at document_start with zero startup race.
    if (window.__prismExtensive === undefined) window.__prismExtensive = true;
    window.addEventListener('prism:rescan', () => scanMedia(true));
    window.addEventListener('prism:config', (e) => {
      const cfg = parseConfigDetail((e as CustomEvent).detail);
      const extensive = Boolean(cfg.extensive);
      window.__prismExtensive = extensive;
      if (extensive) ensureNetworkHooks();
    });
    if (window.__prismExtensive === true) ensureNetworkHooks();
    installMediaHooks();
  } catch {
    /* page hooks are best-effort and must never throw into the page */
  }
}

install();
