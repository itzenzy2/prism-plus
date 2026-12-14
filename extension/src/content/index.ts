/** Content script (all frames, document_start): bypass modifier, video button, and page-hooks bridge. */
import { api } from '../shared/api';
import type { PageEvent, PageMeta } from '../shared/moss';
import { isExcluded } from '../shared/rules';
import { STATE_KEY, type StoredState, normalizeState } from '../shared/settings';
import { initBypass, setBypassKey } from './bypass';
import { VideoButton } from './video-button';

declare global {
  interface Window {
    __prismContentLoaded?: boolean;
  }
}

const HOOK_CHANNEL = 'prism-hooks-v1';
const HOOK_KINDS = new Set(['media', 'manifest', 'fetch', 'xhr', 'mse']);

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

function sanitizeEvent(raw: unknown): PageEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const event = raw as Record<string, unknown>;
  if (typeof event.kind !== 'string' || !HOOK_KINDS.has(event.kind)) return null;
  const url = typeof event.url === 'string' ? event.url.slice(0, 30_000) : undefined;
  if (url && !/^(https?:|blob:)/i.test(url)) return null;
  return {
    kind: event.kind as PageEvent['kind'],
    url,
    contentType: typeof event.contentType === 'string' ? event.contentType.slice(0, 200) : undefined,
    width: asNumber(event.width),
    height: asNumber(event.height),
    duration: asNumber(event.duration),
    poster: typeof event.poster === 'string' ? event.poster.slice(0, 30_000) : undefined,
    mime: typeof event.mime === 'string' ? event.mime.slice(0, 200) : undefined,
    isBlob: Boolean(event.isBlob),
    muted: Boolean(event.muted),
    loop: Boolean(event.loop),
    autoplay: Boolean(event.autoplay),
    frameUrl: typeof event.frameUrl === 'string' ? event.frameUrl.slice(0, 30_000) : undefined,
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
    // JSON string avoids Firefox Xray wrapper restrictions across ISOLATED -> MAIN world boundaries.
    window.dispatchEvent(new CustomEvent('prism:config', { detail: JSON.stringify({ extensive }) }));
  } catch {
    /* ignore */
  }
}

function reportMediaElement(el: HTMLMediaElement): void {
  try {
    const src = el.currentSrc || el.src || el.querySelector('source')?.src || '';
    if (!src) return;
    const isVideo = el.tagName === 'VIDEO';
    const video = isVideo ? (el as HTMLVideoElement) : null;
    sendBg({
      kind: 'pageEvent',
      event: {
        kind: 'media',
        url: src.slice(0, 30_000),
        width: video?.videoWidth || undefined,
        height: video?.videoHeight || undefined,
        duration: Number.isFinite(el.duration) && el.duration > 0 ? el.duration : undefined,
        poster: video?.poster ? video.poster.slice(0, 30_000) : undefined,
        isBlob: src.startsWith('blob:'),
        muted: el.muted,
        loop: el.loop,
        autoplay: el.autoplay,
        frameUrl: location.href,
      },
      pageUrl: location.href,
    });
  } catch {
    /* ignore */
  }
}

function scanPassiveMedia(): void {
  try {
    document.querySelectorAll('video, audio').forEach((el) => {
      if (el instanceof HTMLMediaElement) reportMediaElement(el);
    });
  } catch {
    /* ignore */
  }
}

function installBridge(): void {
  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data as { __prism?: unknown; event?: unknown } | null;
    if (!data || data.__prism !== HOOK_CHANNEL) return;
    const sanitized = sanitizeEvent(data.event);
    if (!sanitized) return;
    sendBg({ kind: 'pageEvent', event: sanitized, pageUrl: location.href });
  });

  // Zero-overhead passive capture listeners for `<video>`/`<audio>` dimensions, duration & ambient loops
  // (works even when Extensive detection / MAIN-world `hooks.js` is disabled).
  const onMediaEvent = (event: Event): void => {
    if (event.target instanceof HTMLMediaElement) reportMediaElement(event.target);
  };
  document.addEventListener('loadedmetadata', onMediaEvent, true);
  document.addEventListener('play', onMediaEvent, true);

  window.addEventListener('popstate', scheduleMeta);
  document.addEventListener('yt-navigate-finish', scheduleMeta);
  const nav = (window as unknown as { navigation?: EventTarget }).navigation;
  nav?.addEventListener('navigatesuccess', scheduleMeta);

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', sendMeta, { once: true });
  } else {
    sendMeta();
  }
  setTimeout(sendMeta, 1500);
  setTimeout(sendMeta, 4000);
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
  api.runtime.onMessage.addListener((msg: { kind?: string; extensive?: boolean; pageUrl?: string } | undefined, _sender, sendResponse) => {
    if (msg?.kind === 'setExtensive') {
      const excluded = isExcluded([location.href], lastState.settings.excludedSites);
      broadcastHookConfig(Boolean(msg.extensive) && !excluded);
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.kind === 'rescanMedia') {
      scanPassiveMedia();
      sendMeta();
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.kind === 'videoOptionsReady' && msg.pageUrl) {
      button.onOptionsReady(msg.pageUrl);
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.kind !== 'showVideoMenu') return false;
    sendResponse({ ok: button.openForContextMenu() });
    return false;
  });
}
