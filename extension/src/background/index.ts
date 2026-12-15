/**
 * Background entry (Chromium service worker / Firefox event page).
 * All listeners are registered synchronously at top level.
 */
import { IS_FIREFOX, api } from '../shared/api';
import type { NativeError } from '../shared/correlator';
import { streamRowCount, visibleMedia } from '../shared/media';
import type { ActionResult, InternalMessage, MseCaptureStatus, PopupGroupsState, PopupState } from '../shared/messages';
import { type PageEvent, type PageMeta, isYouTubeUrl, youtubeVideoId } from '../shared/moss';
import { PROTOCOL_VERSION } from '../shared/protocol';
import { isExcluded, isVideoSite } from '../shared/rules';
import { normalizeSettings } from '../shared/settings';
import { reflectConnection, setTabCount } from './badge';
import { bypass, initChromiumCapture, initFirefoxCapture, lastCapture } from './capture';
import { collectAndSend } from './collect';
import { EXTENSION_VERSION, actionTimeout, detectBrowser, tabInfo, userAgent } from './context';
import { clearStaleRules } from './dnr';
import { createMenus, handleMenuClick, initMenus, sendSingleLink } from './menus';
import { native } from './native';
import { initRequestTracking } from './requests';
import { isAllowedSender } from './sender';
import {
  clearTab,
  getTabDetected,
  getTabEmbedUrls,
  getTabGroups,
  getTabMedia,
  getTabMseStatus,
  getTabPageMeta,
  handlePageEvent,
  handlePageMeta,
  initSniffer,
  onTabMediaChanged,
  refreshTabYouTube,
  setHiddenIdsProvider,
  visibleBadgeCount,
} from './sniffer';
import { applyAppSettings, getConnection, getState, markConnected, markFailure, onConnectionChange, updateState } from './state';
import {
  downloadGroupOption,
  downloadGroupsBulk,
  downloadMedia,
  downloadPageWithPrism,
  isTabProbing,
  sendVideo,
  videoOptions,
  warmSiteVideoProbe,
  warmYouTubeProbe,
} from './video';

export { isAllowedSender };

const session = (api.storage as typeof api.storage & { session?: chrome.storage.StorageArea }).session;
const hiddenTabs = new Map<number, string[]>();
const hiddenKey = (tabId: number) => `hidden:${tabId}`;

async function getHiddenGroups(tabId: number): Promise<string[]> {
  if (tabId < 0) return [];
  const mem = hiddenTabs.get(tabId);
  if (mem) return mem;
  try {
    const r = session ? await session.get(hiddenKey(tabId)) : {};
    const list = Array.isArray(r[hiddenKey(tabId)]) ? (r[hiddenKey(tabId)] as string[]) : [];
    hiddenTabs.set(tabId, list);
    return list;
  } catch {
    return [];
  }
}

async function setHiddenGroups(tabId: number, ids: string[]): Promise<void> {
  if (tabId < 0) return;
  hiddenTabs.set(tabId, ids);
  if (!session) return;
  try {
    if (ids.length) await session.set({ [hiddenKey(tabId)]: ids });
    else await session.remove(hiddenKey(tabId));
  } catch {
    /* ignore */
  }
}

const HOOK_KINDS = new Set(['media', 'manifest', 'fetch', 'xhr', 'mse', 'embed']);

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

function sanitizePageEvent(raw: unknown): PageEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  if (typeof e.kind !== 'string' || !HOOK_KINDS.has(e.kind)) return null;
  const url = typeof e.url === 'string' ? e.url.slice(0, 30_000) : undefined;
  if (url && !/^(https?:|blob:)/i.test(url)) return null;
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  const mseStatus = sanitizeMseStatus(e.mseStatus);
  return {
    kind: e.kind as PageEvent['kind'],
    url,
    contentType: typeof e.contentType === 'string' ? e.contentType.slice(0, 200) : undefined,
    mediaTag: e.mediaTag === 'video' || e.mediaTag === 'audio' ? e.mediaTag : undefined,
    title: typeof e.title === 'string' ? e.title.slice(0, 500) : undefined,
    width: num(e.width),
    height: num(e.height),
    duration: num(e.duration),
    poster: sanitizePoster(e.poster),
    mime: typeof e.mime === 'string' ? e.mime.slice(0, 200) : undefined,
    isBlob: Boolean(e.isBlob),
    muted: Boolean(e.muted),
    loop: Boolean(e.loop),
    autoplay: Boolean(e.autoplay),
    frameUrl: typeof e.frameUrl === 'string' ? e.frameUrl.slice(0, 30_000) : undefined,
    ...(mseStatus ? { mseStatus } : {}),
  };
}

function sanitizePageMeta(raw: unknown, fallbackUrl?: string): PageMeta | null {
  const m = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const url = typeof m.url === 'string' && m.url ? m.url.slice(0, 30_000) : (fallbackUrl ?? '');
  if (!url || !/^https?:/i.test(url)) return null;
  return {
    url,
    title: typeof m.title === 'string' ? m.title.slice(0, 500) : undefined,
    poster: typeof m.poster === 'string' ? m.poster.slice(0, 30_000) : undefined,
    favicon: typeof m.favicon === 'string' ? m.favicon.slice(0, 30_000) : undefined,
  };
}

// ---- wiring -------------------------------------------------------------------

native.onResult((ok, err, reply) => {
  if (ok) {
    const app = reply?.app as { version?: string } | undefined;
    markConnected(app?.version);
  } else if (err) {
    markFailure(err);
  }
});
onConnectionChange(reflectConnection);

initRequestTracking();
initSniffer();
setHiddenIdsProvider((id) => hiddenTabs.get(id) ?? []);
// An open popup follows the page: streams arriving while it's open, a navigation clearing the list.
onTabMediaChanged((tabId) => {
  api.runtime.sendMessage({ kind: 'mediaChanged', tabId }).catch(() => {});
});
api.tabs.onRemoved.addListener((tabId) => {
  hiddenTabs.delete(tabId);
  session?.remove(hiddenKey(tabId)).catch(() => {});
});
if (IS_FIREFOX) initFirefoxCapture();
else initChromiumCapture();
initMenus();

// ---- hello / watchdog -----------------------------------------------------------

let installTypeOnce: Promise<string | undefined> | undefined;
/** `management.getSelf()` needs no permission (Chromium and Firefox). */
function installType(): Promise<string | undefined> {
  installTypeOnce ??= Promise.resolve()
    .then(() => api.management?.getSelf?.())
    .then((self) => self?.installType, () => undefined);
  return installTypeOnce;
}

async function hello(noLaunch = true, forceSettings = false): Promise<void> {
  const kind = await installType();
  const reply = await native.request(
    { type: 'hello', protocol: PROTOCOL_VERSION, version: EXTENSION_VERSION, browser: detectBrowser(), userAgent: userAgent(), ...(kind ? { installType: kind } : {}) },
    { noLaunch, timeoutMs: noLaunch ? 4000 : 12000 },
  );
  await applyAppSettings(reply.settings, reply.app?.version, forceSettings);
}

function helloQuietly(): void {
  hello().catch((e: NativeError) => console.debug('[prism] hello failed:', e.code, e.message));
}

const EXTENSIVE_HOOK_ID = 'prism-extensive-hooks';

/**
 * Registers or unregisters the MAIN-world `hooks.js` content script dynamically.
 * When Extensive detection is OFF (default), zero MAIN-world code runs on any page.
 * When ON, `hooks.js` runs synchronously at `document_start` with zero startup race.
 */
async function syncExtensiveHooksScript(enabled?: boolean): Promise<void> {
  const scripting = api.scripting;
  if (!scripting?.registerContentScripts || !scripting?.unregisterContentScripts) return;
  const want = typeof enabled === 'boolean' ? enabled : Boolean((await getState()).extensiveDetection);
  try {
    const existing = scripting.getRegisteredContentScripts
      ? await scripting.getRegisteredContentScripts({ ids: [EXTENSIVE_HOOK_ID] })
      : [];
    if (want) {
      if (!existing.length) {
        await scripting.registerContentScripts([
          {
            id: EXTENSIVE_HOOK_ID,
            matches: ['<all_urls>'],
            js: ['hooks.js'],
            runAt: 'document_start',
            allFrames: true,
            world: 'MAIN' as chrome.scripting.ExecutionWorld,
            persistAcrossSessions: true,
          },
        ]);
      }
    } else if (existing.length) {
      await scripting.unregisterContentScripts({ ids: [EXTENSIVE_HOOK_ID] });
    }
  } catch {
    /* older browser or restricted scripting API */
  }
}

async function syncTabBadge(tabId: number): Promise<void> {
  if (tabId < 0) return;
  const [groups, hiddenIds] = await Promise.all([getTabGroups(tabId), getHiddenGroups(tabId)]);
  if (groups.length) {
    setTabCount(tabId, visibleBadgeCount(groups, hiddenIds));
    return;
  }
  setTabCount(tabId, streamRowCount(await getTabMedia(tabId)));
}

api.runtime.onInstalled.addListener(() => {
  void clearStaleRules();
  void syncExtensiveHooksScript();
  void createMenus();
  helloQuietly();
});
api.runtime.onStartup.addListener(() => {
  void clearStaleRules();
  void syncExtensiveHooksScript();
  void createMenus();
  helloQuietly();
});
api.alarms?.create('prism-watchdog', { periodInMinutes: 1 });
api.alarms?.onAlarm.addListener((a) => {
  if (a.name === 'prism-watchdog') helloQuietly();
});
// Worker (re)start: clear stale DNR session rules, align hooks script, and open the native port.
void clearStaleRules();
void syncExtensiveHooksScript();
helloQuietly();

// ---- internal messages ------------------------------------------------------------

async function resolveTargetTabId(tabId?: number): Promise<number> {
  if (typeof tabId === 'number' && tabId >= 0) return tabId;
  try {
    const [active] = await api.tabs.query({ active: true, lastFocusedWindow: true });
    if (active?.id !== undefined && active.id >= 0) return active.id;
  } catch {
    /* ignore */
  }
  return -1;
}

async function handle(msg: InternalMessage, sender: chrome.runtime.MessageSender): Promise<unknown> {
  switch (msg.kind) {
    case 'bypass':
      bypass.record(msg.url, Date.now());
      return { ok: true };
    case 'pageEvent': {
      const tabId = sender.tab?.id;
      if (tabId === undefined || tabId < 0) return { ok: true };
      const event = sanitizePageEvent(msg.event);
      if (event) await handlePageEvent(tabId, event, msg.pageUrl ?? sender.url ?? sender.tab?.url);
      return { ok: true };
    }
    case 'pageMeta': {
      const tabId = sender.tab?.id;
      if (tabId === undefined || tabId < 0) return { ok: true };
      const meta = sanitizePageMeta(msg.meta, sender.url);
      if (meta) await handlePageMeta(tabId, meta, sender.frameId === 0, sender.url);
      return { ok: true };
    }
    case 'warmYouTubeProbe':
      void warmYouTubeProbe(msg.pageUrl, sender.tab);
      return { ok: true };
    case 'videoOptions':
      return videoOptions(msg, sender.tab);
    case 'videoDownload':
      await sendVideo(msg.pageUrl, msg.title, msg.option, sender.tab);
      return { ok: true } satisfies ActionResult;
    case 'downloadPageWithPrism': {
      const tabId = await resolveTargetTabId(msg.tabId ?? sender.tab?.id);
      await downloadPageWithPrism(tabId, msg.pageUrl, msg.title);
      return { ok: true } satisfies ActionResult;
    }
    case 'popupState': {
      const [state, media, tab] = await Promise.all([getState(), getTabMedia(msg.tabId), tabInfo(msg.tabId)]);
      const visible = visibleMedia(media);
      setTabCount(msg.tabId, streamRowCount(media));
      return { connection: getConnection(), media: visible, state, ...(tab?.url ? { tabUrl: tab.url } : {}) } satisfies PopupState;
    }
    case 'popupGroups': {
      const tabId = await resolveTargetTabId(msg.tabId);
      const [state, tab, hiddenIds] = await Promise.all([getState(), tabInfo(tabId), getHiddenGroups(tabId)]);
      if (tabId >= 0 && tab?.url) {
        if (isYouTubeUrl(tab.url) && youtubeVideoId(tab.url)) {
          // Warm Prism's `state.video_probes` in the background so clicking any quality opens VideoWindow instantly.
          void warmYouTubeProbe(tab.url, tab);
          // Non-blocking: give MAIN-world movie_player read a crisp 220ms budget so popup opens instantly
          // and live-updates via `mediaChanged` if the player is still booting.
          await Promise.race([
            refreshTabYouTube(tabId, tab.url, true),
            new Promise<void>((r) => setTimeout(r, 220)),
          ]);
        } else if (isVideoSite(tab.url, state.settings.videoSites)) {
          // Lazily warm `probeVideo` on ANY configured video site (Vimeo, TikTok, Twitch, X, Reddit, etc.)
          // so the popup catches every site & format the floating video button catches.
          void warmSiteVideoProbe(tab.url, tab);
        }
        // Also warm any embedded video-site iframes (e.g. YouTube/Vimeo embeds on third-party articles).
        for (const embedUrl of getTabEmbedUrls(tabId)) {
          void warmSiteVideoProbe(embedUrl, tab);
        }
      }
      const groups = tabId >= 0 ? await getTabGroups(tabId) : [];
      const pageMeta = tabId >= 0 ? getTabPageMeta(tabId) : undefined;
      const tabUrl = tab?.url || pageMeta?.url || '';
      const pageTitle = pageMeta?.title || tab?.title || '';
      const siteExcluded = isExcluded([tabUrl], state.settings.excludedSites);
      const connection = getConnection();
      const probing = tabId >= 0 ? isTabProbing(tabId, tabUrl) : false;
      const mseCapture = tabId >= 0 ? getTabMseStatus(tabId) : undefined;
      if (tabId >= 0) {
        setTabCount(tabId, groups.length ? visibleBadgeCount(groups, hiddenIds) : streamRowCount(await getTabMedia(tabId)));
      }
      return {
        groups,
        hiddenIds,
        tabId,
        tabUrl,
        pageTitle,
        siteExcluded,
        extensiveDetection: Boolean(state.extensiveDetection),
        compactPopup: Boolean(state.compactPopup),
        probing,
        ...(mseCapture ? { mseCapture } : {}),
        state,
        connection,
        ...(connection.appVersion ?? state.appVersion ? { appVersion: connection.appVersion ?? state.appVersion } : {}),
      } satisfies PopupGroupsState;
    }
    case 'downloadGroupOption': {
      const overrides =
        msg.overrides ??
        (msg.audioOnly !== undefined || msg.directFallback !== undefined
          ? { audioOnly: msg.audioOnly, directFallback: msg.directFallback }
          : undefined);
      await downloadGroupOption(msg.tabId, msg.tabUrl, msg.option, msg.group, overrides);
      return { ok: true } satisfies ActionResult;
    }
    case 'downloadGroupsBulk': {
      return downloadGroupsBulk(msg.tabId, msg.tabUrl, msg.items);
    }
    case 'mseControl': {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (tabId < 0) return { ok: false, error: 'no active tab' } satisfies ActionResult;
      const frames = await api.webNavigation?.getAllFrames?.({ tabId }).catch(() => undefined);
      const frameIds = frames?.length ? frames.map((f) => f.frameId) : [undefined];
      const replies = await Promise.allSettled(
        frameIds.map((frameId) =>
          (frameId !== undefined
            ? api.tabs.sendMessage(tabId, { kind: 'mseControl', action: msg.action, title: msg.title }, { frameId })
            : api.tabs.sendMessage(tabId, { kind: 'mseControl', action: msg.action, title: msg.title })
          ).catch(() => undefined),
        ),
      );
      let best: MseCaptureStatus | undefined;
      for (const r of replies) {
        if (r.status !== 'fulfilled') continue;
        const status = sanitizeMseStatus((r.value as { status?: unknown } | undefined)?.status);
        if (!status) continue;
        if (
          !best ||
          (status.available && !best.available) ||
          status.bytes > best.bytes ||
          (status.recording && !best.recording)
        ) {
          best = status;
        }
      }
      if (best) {
        await handlePageEvent(tabId, { kind: 'mse', mime: best.mimes[0] || 'video/mp4', mseStatus: best });
      }
      return { ok: true, ...(best ? { mseCapture: best } : {}) };
    }
    case 'toggleSiteExcluded': {
      const host = msg.host.trim().toLowerCase().replace(/^\*\./, '');
      if (!host) return { ok: false, error: 'missing host' } satisfies ActionResult;
      const cur = await getState();
      const set = new Set(cur.settings.excludedSites);
      const exclude = typeof msg.excluded === 'boolean' ? msg.excluded : !set.has(host);
      if (exclude) set.add(host);
      else set.delete(host);
      const next = await updateState({
        settings: { ...cur.settings, excludedSites: [...set] },
        settingsSource: 'local',
      });
      if (exclude && msg.tabId !== undefined && msg.tabId >= 0) clearTab(msg.tabId);
      return { ok: true, excluded: exclude, state: next };
    }
    case 'setExtensiveDetection': {
      const enabled = Boolean(msg.enabled);
      await updateState({ extensiveDetection: enabled });
      await syncExtensiveHooksScript(enabled);
      const targetTabId = await resolveTargetTabId(msg.tabId);
      if (targetTabId >= 0) {
        if (enabled && api.scripting?.executeScript) {
          await api.scripting
            .executeScript({
              target: { tabId: targetTabId, allFrames: true },
              world: 'MAIN' as chrome.scripting.ExecutionWorld,
              files: ['hooks.js'],
            })
            .catch(() => {});
        }
        api.tabs.sendMessage(targetTabId, { kind: 'setExtensive', extensive: enabled }).catch(() => {});
      }
      return { ok: true, extensiveDetection: enabled };
    }
    case 'setCompactPopup': {
      const compact = Boolean(msg.compact);
      await updateState({ compactPopup: compact });
      return { ok: true, compactPopup: compact };
    }
    case 'rescanTab': {
      const tabId = await resolveTargetTabId(msg.tabId);
      if (tabId < 0) return { ok: false, error: 'no active tab' } satisfies ActionResult;
      const [state, tab] = await Promise.all([getState(), tabInfo(tabId)]);
      // Query ALL frames in parallel (avoids multi-frame `tabs.sendMessage` race where only the first frame wins).
      const frames = await api.webNavigation?.getAllFrames?.({ tabId }).catch(() => undefined);
      const frameIds = frames?.length ? frames.map((f) => f.frameId) : [undefined];
      const replies = await Promise.allSettled(
        frameIds.map((frameId) =>
          (frameId !== undefined
            ? api.tabs.sendMessage(tabId, { kind: 'rescanMedia', noEmit: true }, { frameId })
            : api.tabs.sendMessage(tabId, { kind: 'rescanMedia', noEmit: true })
          ).catch(() => undefined),
        ),
      );
      const collected: PageEvent[] = [];
      for (const r of replies) {
        if (r.status !== 'fulfilled') continue;
        const rawEvents = (r.value as { events?: unknown[] } | undefined)?.events;
        if (!Array.isArray(rawEvents)) continue;
        for (const raw of rawEvents) {
          const ev = sanitizePageEvent(raw);
          if (ev) collected.push(ev);
        }
      }
      if (collected.length) {
        await Promise.all(collected.map((ev) => handlePageEvent(tabId, ev, tab?.url)));
      }
      if (api.scripting?.executeScript) {
        await api.scripting
          .executeScript({
            target: { tabId, allFrames: true },
            world: 'MAIN' as chrome.scripting.ExecutionWorld,
            func: () => window.dispatchEvent(new Event('prism:rescan')),
          })
          .catch(() => {});
      }
      if (tab?.url) {
        if (isYouTubeUrl(tab.url) && youtubeVideoId(tab.url)) {
          void warmYouTubeProbe(tab.url, tab);
          await refreshTabYouTube(tabId, tab.url, true);
        } else if (isVideoSite(tab.url, state.settings.videoSites)) {
          void warmSiteVideoProbe(tab.url, tab);
        }
        for (const embedUrl of getTabEmbedUrls(tabId)) {
          void warmSiteVideoProbe(embedUrl, tab);
        }
      }
      return { ok: true } satisfies ActionResult;
    }
    case 'hideGroup': {
      const cur = await getHiddenGroups(msg.tabId);
      const next = cur.includes(msg.groupId) ? cur : [...cur, msg.groupId];
      await setHiddenGroups(msg.tabId, next);
      await syncTabBadge(msg.tabId);
      return { ok: true, hiddenIds: next };
    }
    case 'unhideGroup': {
      const cur = await getHiddenGroups(msg.tabId);
      const next = cur.filter((id) => id !== msg.groupId);
      await setHiddenGroups(msg.tabId, next);
      await syncTabBadge(msg.tabId);
      return { ok: true, hiddenIds: next };
    }
    case 'unhideAllGroups':
      await setHiddenGroups(msg.tabId, []);
      await syncTabBadge(msg.tabId);
      return { ok: true, hiddenIds: [] };
    case 'refreshStatus':
      try {
        const r = await native.request({ type: 'status' }, { noLaunch: true, timeoutMs: 2500 });
        markConnected(r.app?.version);
        // Also refresh settings in the background.
        helloQuietly();
      } catch {
        /* state already updated by onResult */
      }
      return getConnection();
    case 'downloadMedia':
      await downloadMedia(msg.tabId, msg.key);
      return { ok: true } satisfies ActionResult;
    case 'clearMedia':
      clearTab(msg.tabId);
      await setHiddenGroups(msg.tabId, []);
      return { ok: true } satisfies ActionResult;
    case 'collect': {
      const count = await collectAndSend(msg.tabId, msg.mode, msg.frameId);
      return { ok: true, count } satisfies ActionResult;
    }
    case 'setPaused':
      await updateState({ paused: msg.paused });
      return { ok: true };
    case 'openApp':
      await native.request({ type: 'open', page: msg.page ?? 'main' }, { timeoutMs: 12000 });
      return { ok: true };
    case 'syncSettings':
      await hello(false, true);
      return { ok: true, state: await getState() };
    case 'saveSettings':
      await updateState({ settings: normalizeSettings(msg.settings), settingsSource: 'local' });
      return { ok: true, state: await getState() };
    default:
      return { ok: false, error: 'unknown message' };
  }
}

api.runtime.onMessage.addListener((msg: InternalMessage, sender, sendResponse) => {
  if (!msg || typeof msg !== 'object' || !('kind' in msg)) return false;
  // Our own broadcast to the popup (Firefox delivers it to the background page too).
  if ((msg as { kind?: string }).kind === 'mediaChanged') return false;
  if (!isAllowedSender(msg.kind, sender, api.runtime.id, api.runtime.getURL(''))) {
    sendResponse({ ok: false, error: 'unauthorized sender' } satisfies ActionResult);
    return false;
  }
  handle(msg, sender).then(
    (r) => sendResponse(r),
    (e: Error & { code?: string }) => sendResponse({ ok: false, error: e.message, code: e.code } satisfies ActionResult & { code?: string }),
  );
  return true;
});

// ---- debugging / e2e hooks (service worker global) ------------------------------------
Object.assign(globalThis, {
  __prism: {
    native,
    lastCapture,
    bypass,
    getConnection,
    getTabMedia,
    getTabDetected,
    getTabGroups,
    clearStaleRules,
    collectAndSend,
    sendSingleLink,
    handleMenuClick,
    hello,
    actionTimeout,
  },
});
