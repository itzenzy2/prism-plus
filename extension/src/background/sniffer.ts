/**
 * Media sniffing & Moss detection engine:
 * - Preserves Prism's `MediaItem[]` list per tab (`media:${tabId}`) for full backwards compatibility.
 * - Adds Moss's `DetectedMedia[]` pipeline (`detected:${tabId}`) with `originOwners` worker attribution,
 *   segment collapsing, HLS/DASH manifest parsing, MP4/WebM Range probing, YouTube quality-ladder
 *   inspection, and page-hook event/metadata merging.
 */
import { api } from '../shared/api';
import {
  type MediaItem,
  addMedia,
  classifyMedia,
  isIgnoredMediaUrl,
  mediaKey,
  mediaName,
  qualityFromUrl,
  streamRowCount,
  totalSize,
  visibleMedia,
} from '../shared/media';
import {
  type DetectedMedia,
  type HlsInfo,
  type MediaGroup,
  type PageEvent,
  type PageMeta,
  type ProbedVideoFormat,
  type YouTubeQualityReadResult,
  classifyUrl,
  detectionId,
  extensionOf,
  filenameFromContentDisposition,
  groupDetections,
  heightFromUrl,
  hlsSegmentFormat,
  hostOf,
  isFilenameTitle,
  isHttpsUrl,
  isYouTubeMediaUrl,
  isYouTubeUrl,
  looksLikeAudioOnlyUrl,
  looksLikeManifestUrl,
  looksLikeMediaMagic,
  looseUrlKey,
  mergeDetection,
  parseDashManifest,
  parseHlsMediaPlaylist,
  parseHlsPlaylist,
  parseMp4Metadata,
  parseMp4Tail,
  parseWebmDuration,
  readYouTubeQualities,
  sameMediaPage,
  sameYouTubePage,
  youtubeThumbnail,
  youtubeTitle,
  youtubeVideoId,
} from '../shared/moss';
import type { MseCaptureStatus } from '../shared/messages';
import { isExcluded, isVideoSite, locksAccount } from '../shared/rules';
import { setTabCount } from './badge';
import { cookieHeaderFor, tabInfo, userAgent } from './context';
import { native } from './native';
import { fetchRangeResource, fetchTextResource, looksSignedSingleUseUrl } from './probe-net';
import { requestById } from './requests';
import { getConnection, getState } from './state';

export { visibleMedia };

const SNIFF_TYPES = ['media', 'xmlhttprequest', 'other', 'object', 'main_frame', 'sub_frame'] as chrome.webRequest.ResourceType[];
const WORKER_SNIFF_TYPES = ['media', 'xmlhttprequest', 'other', 'object'] as chrome.webRequest.ResourceType[];
const MAX_DETECTED_ITEMS = 80;
const ORIGIN_TTL_MS = 10 * 60_000;
const MAX_ORIGIN_OWNERS = 150;
const MAX_MANIFEST_TEXT_BYTES = 2 * 1024 * 1024;
const MIN_AMBIGUOUS_RANGE_BYTES = 256 * 1024;

const tabs = new Map<number, MediaItem[]>();
const loaded = new Map<number, Promise<MediaItem[]>>();
const persistTimers = new Map<number, ReturnType<typeof setTimeout>>();

const detectedTabs = new Map<number, DetectedMedia[]>();
const detectedLoaded = new Map<number, Promise<DetectedMedia[]>>();
const detectedPersistTimers = new Map<number, ReturnType<typeof setTimeout>>();
const detectedLocks = new Map<number, Promise<unknown>>();

export interface TabPageMeta {
  url: string;
  title: string;
  poster?: string;
  favicon?: string;
}

const tabMeta = new Map<number, TabPageMeta>();
const tabFrameOrigins = new Map<number, Set<string>>();
const originOwners = new Map<string, { tabId: number; at: number }>();
const recent = new Map<string, number>();
const manifestPrefixes = new Map<number, Array<{ prefix: string; id: string }>>();
const segCounts = new Map<string, { tabId: number; id: string; count: number }>();
const tabMseStatus = new Map<number, MseCaptureStatus>();
let segFlushTimer: ReturnType<typeof setTimeout> | null = null;
const youtubeReadAt = new Map<number, number>();
const youtubeRetries = new Map<number, number>();

const session = (api.storage as typeof api.storage & { session?: chrome.storage.StorageArea }).session;
const SW_META_KEY = 'sw_meta_v1';
let swMetaHydrated = false;
let swMetaHydratePromise: Promise<void> | null = null;
let swMetaPersistTimer: ReturnType<typeof setTimeout> | null = null;

interface SwMetaSnapshot {
  originOwners?: Array<[string, { tabId: number; at: number }]>;
  tabFrameOrigins?: Array<[number, string[]]>;
  pages?: Array<[number, string]>;
  manifestPrefixes?: Array<[number, Array<{ prefix: string; id: string }>]>;
  tabMeta?: Array<[number, TabPageMeta]>;
  tabEmbedUrls?: Array<[number, string[]]>;
}

function scheduleSwMetaPersist(): void {
  if (!session) return;
  if (swMetaPersistTimer) clearTimeout(swMetaPersistTimer);
  swMetaPersistTimer = setTimeout(() => {
    swMetaPersistTimer = null;
    const now = Date.now();
    const snap: SwMetaSnapshot = {
      originOwners: [...originOwners.entries()].filter(([, v]) => now - v.at <= ORIGIN_TTL_MS).slice(-MAX_ORIGIN_OWNERS),
      tabFrameOrigins: [...tabFrameOrigins.entries()].map(([id, set]) => [id, [...set].slice(0, 24)]),
      pages: [...pages.entries()].slice(-80),
      manifestPrefixes: [...manifestPrefixes.entries()].map(([id, arr]) => [id, arr.slice(-40)]),
      tabMeta: [...tabMeta.entries()].slice(-80),
      tabEmbedUrls: [...tabEmbedUrls.entries()].map(([id, set]) => [id, [...set].slice(0, 8)]),
    };
    session.set({ [SW_META_KEY]: snap }).catch(() => {});
  }, 400);
}

function ensureSwMetaLoaded(): Promise<void> {
  if (swMetaHydrated || !session) {
    swMetaHydrated = true;
    return Promise.resolve();
  }
  if (!swMetaHydratePromise) {
    swMetaHydratePromise = session
      .get(SW_META_KEY)
      .then((r) => {
        const snap = r?.[SW_META_KEY] as SwMetaSnapshot | undefined;
        if (!snap || typeof snap !== 'object') return;
        const now = Date.now();
        for (const [k, v] of snap.originOwners ?? []) {
          if (!originOwners.has(k) && v && now - v.at <= ORIGIN_TTL_MS) originOwners.set(k, v);
        }
        for (const [id, list] of snap.tabFrameOrigins ?? []) {
          if (!tabFrameOrigins.has(id) && Array.isArray(list)) tabFrameOrigins.set(id, new Set(list));
        }
        for (const [id, url] of snap.pages ?? []) {
          if (!pages.has(id) && typeof url === 'string') pages.set(id, url);
        }
        for (const [id, list] of snap.manifestPrefixes ?? []) {
          if (!manifestPrefixes.has(id) && Array.isArray(list)) manifestPrefixes.set(id, list);
        }
        for (const [id, meta] of snap.tabMeta ?? []) {
          if (!tabMeta.has(id) && meta && typeof meta.url === 'string') tabMeta.set(id, meta);
        }
        for (const [id, list] of snap.tabEmbedUrls ?? []) {
          if (!tabEmbedUrls.has(id) && Array.isArray(list)) tabEmbedUrls.set(id, new Set(list));
        }
      })
      .catch(() => undefined)
      .finally(() => {
        swMetaHydrated = true;
      });
  }
  return swMetaHydratePromise;
}

export function getTabMseStatus(tabId: number): MseCaptureStatus | undefined {
  return tabMseStatus.get(tabId);
}

let hiddenIdsProvider: (tabId: number) => readonly string[] = () => [];
export function setHiddenIdsProvider(fn: (tabId: number) => readonly string[]): void {
  hiddenIdsProvider = fn;
}

const keyFor = (tabId: number) => `media:${tabId}`;
const detectedKeyFor = (tabId: number) => `detected:${tabId}`;

/** The page each tab shows (without its #fragment), to tell a single-page app's new view from a scroll. */
const pages = new Map<number, string>();
const pageOf = (url: string) => url.split('#')[0]!;

type TabMediaListener = (tabId: number) => void;
const listeners = new Set<TabMediaListener>();

/** Called when a tab's list changes (a stream arrives, a navigation clears it): an open popup follows the page. */
export function onTabMediaChanged(cb: TabMediaListener): void {
  listeners.add(cb);
}

function notify(tabId: number): void {
  for (const cb of listeners) {
    try {
      cb(tabId);
    } catch {
      // The badge and the other listeners still run.
    }
  }
}

/** Visible downloadable item count shown on the toolbar badge (matches popup main list). */
export function visibleBadgeCount(groups: MediaGroup[], hiddenIds: readonly string[] = []): number {
  const hidden = new Set(hiddenIds);
  return groups.filter((g) => g.supported && !g.noisy && !hidden.has(g.id)).length;
}

function updateBadge(tabId: number): void {
  const detected = detectedTabs.get(tabId) ?? [];
  const groups = groupDetections(detected);
  if (groups.length) {
    setTabCount(tabId, visibleBadgeCount(groups, hiddenIdsProvider(tabId)));
    return;
  }
  setTabCount(tabId, streamRowCount(tabs.get(tabId) ?? []));
}

function withDetectedLock<T>(tabId: number, fn: () => Promise<T>): Promise<T> {
  const prev = detectedLocks.get(tabId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  detectedLocks.set(tabId, next.catch(() => undefined));
  return next;
}

function seen(key: string, ttlMs = 30_000): boolean {
  const now = Date.now();
  if (recent.size > 900) {
    for (const [k, t] of recent) {
      if (now - t > 180_000) recent.delete(k);
    }
  }
  const previous = recent.get(key);
  if (previous && now - previous < ttlMs) return true;
  recent.set(key, now);
  return false;
}

function originOf(value: string | undefined | null): string | undefined {
  if (!value) return undefined;
  try {
    return new URL(value).origin;
  } catch {
    return undefined;
  }
}

function noteRequestOrigin(origin: string | undefined, tabId: number): void {
  if (!origin || !/^https?:\/\//i.test(origin)) return;
  if (originOwners.size >= MAX_ORIGIN_OWNERS) {
    const now = Date.now();
    for (const [key, entry] of originOwners) {
      if (now - entry.at > ORIGIN_TTL_MS) originOwners.delete(key);
    }
    if (originOwners.size >= MAX_ORIGIN_OWNERS && !originOwners.has(origin)) {
      let oldestKey: string | undefined;
      let oldestAt = Infinity;
      for (const [key, entry] of originOwners) {
        if (entry.at < oldestAt) {
          oldestAt = entry.at;
          oldestKey = key;
        }
      }
      if (oldestKey) originOwners.delete(oldestKey);
    }
  }
  const entry = originOwners.get(origin);
  if (entry && entry.tabId === tabId) {
    entry.at = Date.now();
    return;
  }
  originOwners.set(origin, { tabId, at: Date.now() });
}

/**
 * Resolve the tab that owns a request. Requests from page workers (dedicated,
 * shared, or service) arrive with `tabId === -1`; attaching them via `originOwners`
 * (verified against the live tab's origin) keeps manifest detection working on
 * sites like Twitch whose player fetches inside a worker.
 */
async function resolveRequestTabId(
  details: {
    tabId: number;
    url: string;
    initiator?: string;
    documentUrl?: string;
  },
  opts?: { allowTabFallback?: boolean },
): Promise<number | null> {
  if (!swMetaHydrated) await ensureSwMetaLoaded();
  if (details.tabId >= 0) {
    const reqOrigin = originOf(details.documentUrl ?? details.initiator) ?? originOf(details.url);
    noteRequestOrigin(reqOrigin, details.tabId);
    if (reqOrigin) {
      let set = tabFrameOrigins.get(details.tabId);
      if (!set) {
        set = new Set();
        tabFrameOrigins.set(details.tabId, set);
      }
      if (set.size < 24 && !set.has(reqOrigin)) {
        set.add(reqOrigin);
        scheduleSwMetaPersist();
      }
    }
    return details.tabId;
  }
  const initiatorOrigin = originOf(details.initiator) ?? originOf(details.documentUrl);
  const origin = initiatorOrigin ?? originOf(details.url);
  if (origin) {
    const mapped = originOwners.get(origin);
    if (mapped && Date.now() - mapped.at <= ORIGIN_TTL_MS) {
      // Fast in-memory check first (handles cross-origin iframes and avoids `tabs.get` on every segment).
      const knownFrameOrigins = tabFrameOrigins.get(mapped.tabId);
      if (knownFrameOrigins?.has(origin)) return mapped.tabId;
      const cachedOrigin = originOf(tabMeta.get(mapped.tabId)?.url);
      if (cachedOrigin === origin) return mapped.tabId;
      const liveTab = await tabInfo(mapped.tabId);
      const liveOrigin = originOf(liveTab?.url);
      if (liveOrigin && liveOrigin === origin) return mapped.tabId;
    }
    // Fallback: check if any open tab has seen this cross-origin iframe origin directly.
    for (const [candidateTabId, origins] of tabFrameOrigins) {
      if (origins.has(origin)) return candidateTabId;
    }
  }

  // Fallback for manifest responses from Blob/Web Workers (e.g. Twitch 2K relay workers) when
  // `originOwners` hasn't observed a main-frame request yet (e.g. right after extension reload)
  // or when Chromium reports an opaque/missing initiator on a Blob Worker.
  if (opts?.allowTabFallback && api.tabs?.query) {
    try {
      const pickBest = (list: chrome.tabs.Tab[] | undefined): chrome.tabs.Tab | undefined =>
        list?.find((t) => t.active && t.id !== undefined && t.id >= 0) ??
        list?.find((t) => t.id !== undefined && t.id >= 0);

      if (initiatorOrigin && /^https?:\/\//i.test(initiatorOrigin)) {
        const byOrigin = pickBest(await api.tabs.query({ url: `${initiatorOrigin}/*` }));
        if (byOrigin?.id !== undefined) {
          noteRequestOrigin(initiatorOrigin, byOrigin.id);
          return byOrigin.id;
        }
      }
      if (/(?:usher\.ttvnw\.net|ttvnw\.net)/i.test(decodeURIComponentSafe(details.url))) {
        const twitchTab = pickBest(await api.tabs.query({ url: ['https://*.twitch.tv/*', 'https://twitch.tv/*'] }));
        if (twitchTab?.id !== undefined) {
          noteRequestOrigin(originOf(twitchTab.url), twitchTab.id);
          return twitchTab.id;
        }
      }
      const activeTab = pickBest(await api.tabs.query({ active: true, lastFocusedWindow: true }));
      if (activeTab?.id !== undefined && activeTab.url && /^https?:\/\//i.test(activeTab.url)) {
        return activeTab.id;
      }
    } catch {
      /* ignore tab query failures */
    }
  }
  return null;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

// ---- Prism MediaItem[] store ----------------------------------------------------

/** The tab's media list (loads from session storage after a worker restart). */
export function getTabMedia(tabId: number): Promise<MediaItem[]> {
  const mem = tabs.get(tabId);
  if (mem) return Promise.resolve(mem);
  let p = loaded.get(tabId);
  if (!p) {
    p = (session ? session.get(keyFor(tabId)) : Promise.resolve({} as Record<string, unknown>))
      .then((r) => {
        const list = (r[keyFor(tabId)] as MediaItem[] | undefined) ?? [];
        const cur = tabs.get(tabId);
        const merged = cur ? cur.reduce((acc, m) => addMedia(acc, m).list, list) : list;
        tabs.set(tabId, merged);
        return merged;
      })
      .catch(() => tabs.get(tabId) ?? [])
      .finally(() => loaded.delete(tabId));
    loaded.set(tabId, p);
  }
  return p;
}

function persist(tabId: number): void {
  clearTimeout(persistTimers.get(tabId));
  persistTimers.set(
    tabId,
    setTimeout(() => {
      persistTimers.delete(tabId);
      const list = tabs.get(tabId) ?? [];
      if (!session) return;
      (list.length ? session.set({ [keyFor(tabId)]: list }) : session.remove(keyFor(tabId))).catch(() => {});
    }, 250),
  );
}

async function record(tabId: number, item: MediaItem): Promise<void> {
  const cur = await getTabMedia(tabId);
  const { list, changed } = addMedia(cur, item);
  if (!changed) return;
  tabs.set(tabId, list);
  persist(tabId);
  updateBadge(tabId);
  // HLS segments never show in the popup: only what does is worth a refresh.
  if (item.kind !== 'segment') notify(tabId);
}

// ---- Moss DetectedMedia[] store -------------------------------------------------

/** Loads the tab's Moss `DetectedMedia[]` list (hydrating from `storage.session` on SW restart). */
export function getTabDetected(tabId: number): Promise<DetectedMedia[]> {
  if (tabId < 0) return Promise.resolve([]);
  const mem = detectedTabs.get(tabId);
  if (mem) return Promise.resolve(mem);
  let p = detectedLoaded.get(tabId);
  if (!p) {
    p = (session ? session.get(detectedKeyFor(tabId)) : Promise.resolve({} as Record<string, unknown>))
      .then((r) => {
        const stored = (r[detectedKeyFor(tabId)] as DetectedMedia[] | undefined) ?? [];
        const cur = detectedTabs.get(tabId);
        if (!cur?.length) {
          detectedTabs.set(tabId, stored);
          return stored;
        }
        const merged = stored.slice();
        for (const item of cur) {
          const idx = merged.findIndex((x) => x.id === item.id);
          if (idx >= 0) merged[idx] = mergeDetection(merged[idx]!, item);
          else merged.unshift(item);
        }
        detectedTabs.set(tabId, merged);
        return merged;
      })
      .catch(() => detectedTabs.get(tabId) ?? [])
      .finally(() => detectedLoaded.delete(tabId));
    detectedLoaded.set(tabId, p);
  }
  return p;
}

/** Returns grouped detections (`MediaGroup[]`) for the given tab. */
export async function getTabGroups(tabId: number): Promise<MediaGroup[]> {
  return groupDetections(await getTabDetected(tabId));
}

export function getTabPageMeta(tabId: number): TabPageMeta | undefined {
  return tabMeta.get(tabId);
}

function persistDetected(tabId: number): void {
  clearTimeout(detectedPersistTimers.get(tabId));
  detectedPersistTimers.set(
    tabId,
    setTimeout(() => {
      detectedPersistTimers.delete(tabId);
      const list = detectedTabs.get(tabId) ?? [];
      if (!session) return;
      (list.length ? session.set({ [detectedKeyFor(tabId)]: list }) : session.remove(detectedKeyFor(tabId))).catch(() => {});
    }, 250),
  );
}

function sortDetected(items: DetectedMedia[]): void {
  items.sort((a, b) => {
    const am = a.kind === 'hls' || a.kind === 'dash' ? 1 : 0;
    const bm = b.kind === 'hls' || b.kind === 'dash' ? 1 : 0;
    if (am !== bm) return bm - am;
    return b.lastSeenAt - a.lastSeenAt;
  });
}

async function updateDetected(
  tabId: number,
  mutator: (items: DetectedMedia[]) => boolean | void,
  opts: { notifyChange?: boolean } = {},
): Promise<DetectedMedia[]> {
  return withDetectedLock(tabId, async () => {
    const cur = (await getTabDetected(tabId)).slice();
    const changed = mutator(cur);
    if (cur.length > MAX_DETECTED_ITEMS) cur.length = MAX_DETECTED_ITEMS;
    detectedTabs.set(tabId, cur);
    persistDetected(tabId);
    if (changed !== false) {
      updateBadge(tabId);
      if (opts.notifyChange) notify(tabId);
    }
    return cur;
  });
}

async function addOrMergeDetected(tabId: number, incoming: DetectedMedia): Promise<DetectedMedia> {
  let result = incoming;
  let meaningful = false;
  await updateDetected(
    tabId,
    (items) => {
      const idx = items.findIndex((item) => item.id === incoming.id);
      if (idx >= 0) {
        const prev = items[idx]!;
        result = mergeDetection(prev, incoming);
        items[idx] = result;
        meaningful =
          prev.size !== result.size ||
          prev.duration !== result.duration ||
          prev.height !== result.height ||
          prev.width !== result.width ||
          prev.hls !== result.hls ||
          prev.dash !== result.dash ||
          prev.probeState !== result.probeState;
      } else {
        items.unshift(incoming);
        result = incoming;
        meaningful = true;
      }
      sortDetected(items);
      return meaningful;
    },
    { notifyChange: meaningful },
  );
  return result;
}

function resetTabDetectionState(tabId: number): void {
  manifestPrefixes.delete(tabId);
  tabEmbedUrls.delete(tabId);
  tabMseStatus.delete(tabId);
  youtubeReadAt.delete(tabId);
  youtubeRetries.delete(tabId);
  for (const [key, entry] of segCounts) {
    if (entry.tabId === tabId) segCounts.delete(key);
  }
  for (const [key] of recent) {
    if (key.includes(`:${tabId}:`)) recent.delete(key);
  }
  scheduleSwMetaPersist();
}

export function clearTabDetected(tabId: number, keepUrl?: string): void {
  const cur = detectedTabs.get(tabId) ?? [];
  const kept = keepUrl ? cur.filter((m) => m.url === keepUrl) : [];
  detectedTabs.set(tabId, kept);
  persistDetected(tabId);
  resetTabDetectionState(tabId);
  updateBadge(tabId);
  if (cur.length !== kept.length) notify(tabId);
}

export function clearTab(tabId: number, keepUrl?: string): void {
  const cur = tabs.get(tabId) ?? [];
  const kept = keepUrl ? cur.filter((m) => m.url === keepUrl) : [];
  tabs.set(tabId, kept);
  persist(tabId);
  clearTabDetected(tabId, keepUrl);
  updateBadge(tabId);
  if (cur.length !== kept.length) notify(tabId);
}

export const clearTabMedia = clearTab;

// ---- Segment collapsing ---------------------------------------------------------

function registerManifestPrefix(tabId: number, manifestUrl: string, extraUrls: string[], id: string): void {
  const list = manifestPrefixes.get(tabId) ?? [];
  for (const url of [manifestUrl, ...extraUrls]) {
    if (!url) continue;
    try {
      const parsed = new URL(url);
      const prefix = `${parsed.origin}${parsed.pathname.slice(0, parsed.pathname.lastIndexOf('/') + 1)}`;
      const existing = list.findIndex((entry) => entry.prefix === prefix);
      if (existing >= 0) list.splice(existing, 1);
      list.push({ prefix, id });
    } catch {
      /* ignore invalid */
    }
  }
  manifestPrefixes.set(tabId, list.slice(-60));
  scheduleSwMetaPersist();
}

function hasMatchingManifestPrefix(tabId: number, url: string): boolean {
  const list = manifestPrefixes.get(tabId);
  if (!list?.length) return false;
  return list.some((entry) => url.startsWith(entry.prefix));
}

function noteSegment(tabId: number, url: string): void {
  const list = manifestPrefixes.get(tabId);
  if (!list?.length) return;
  let match: { prefix: string; id: string } | undefined;
  for (const entry of list) {
    if (url.startsWith(entry.prefix) && (!match || entry.prefix.length >= match.prefix.length)) match = entry;
  }
  if (!match) return;
  const key = `${tabId}:${match.id}`;
  const current = segCounts.get(key);
  if (current) current.count++;
  else segCounts.set(key, { tabId, id: match.id, count: 1 });
  scheduleSegFlush();
}

function scheduleSegFlush(): void {
  if (segFlushTimer) return;
  segFlushTimer = setTimeout(() => {
    segFlushTimer = null;
    void flushSegments();
  }, 2000);
}

async function flushSegments(): Promise<void> {
  const entries = [...segCounts.values()];
  segCounts.clear();
  if (!entries.length) return;
  await Promise.all(
    entries.map((entry) =>
      updateDetected(
        entry.tabId,
        (items) => {
          const item = items.find((i) => i.id === entry.id);
          if (!item) return false;
          item.requestCount = (item.requestCount ?? 0) + entry.count;
          return true;
        },
        { notifyChange: false },
      ).catch(() => undefined),
    ),
  );
}

// ---- Tab context & base detection -----------------------------------------------

async function ensureTabMeta(tabId: number, fallbackUrl?: string): Promise<TabPageMeta> {
  if (!swMetaHydrated) await ensureSwMetaLoaded();
  let meta = tabMeta.get(tabId);
  if (!meta || (!meta.url && fallbackUrl)) {
    const tab = await tabInfo(tabId);
    const url = tab?.url || fallbackUrl || meta?.url || '';
    meta = {
      url,
      title: tab?.title || meta?.title || '',
      poster: meta?.poster,
      favicon: tab?.favIconUrl || meta?.favicon,
    };
    tabMeta.set(tabId, meta);
    scheduleSwMetaPersist();
  }
  return meta;
}

function baseDetection(
  tabId: number,
  meta: TabPageMeta,
  kind: DetectedMedia['kind'],
  url: string,
  origin: DetectedMedia['origin'],
  headers?: Record<string, string>,
): DetectedMedia {
  const now = Date.now();
  return {
    id: detectionId(kind, url),
    tabId,
    url,
    kind,
    origin,
    pageUrl: meta.url,
    pageTitle: meta.title,
    host: hostOf(meta.url) || hostOf(url),
    title: meta.title || hostOf(meta.url) || 'Media',
    thumbnail: meta.poster,
    discoveredAt: now,
    lastSeenAt: now,
    probeState: kind === 'direct' || kind === 'audio' ? 'pending' : undefined,
    supported: true,
    ...(headers && Object.keys(headers).length ? { headers } : {}),
  };
}

// ---- Manifest & Direct Probing --------------------------------------------------

function hlsInfoFromMedia(url: string, media: ReturnType<typeof parseHlsMediaPlaylist>): HlsInfo {
  return {
    masterUrl: url,
    variants: [],
    audio: [],
    subtitles: [],
    media,
    isLive: media.isLive,
    duration: media.duration,
    segmentFormat: hlsSegmentFormat(media),
    drm: media.encryption === 'unsupported',
    drmReason: media.drmReason,
  };
}

async function addSkeletalManifest(
  tabId: number,
  manifestUrl: string,
  contentTypeHint: string | undefined,
  meta: TabPageMeta,
  headers?: Record<string, string>,
  fetchError?: string,
): Promise<void> {
  const guessed = classifyUrl(manifestUrl, contentTypeHint);
  const kind = guessed.isManifest ?? (guessed.kind === 'hls' ? 'hls' : undefined);
  if (kind === 'dash') {
    const detection = baseDetection(tabId, meta, 'dash', manifestUrl, 'network', headers);
    detection.dash = { mpdUrl: manifestUrl, video: [], audio: [], text: [], isLive: false };
    detection.probeState = 'failed';
    if (fetchError) detection.error = fetchError;
    detection.title = meta.title || 'DASH stream';
    const saved = await addOrMergeDetected(tabId, detection);
    registerManifestPrefix(tabId, manifestUrl, [], saved.id);
    return;
  }
  if (kind !== 'hls') return;
  const detection = baseDetection(tabId, meta, 'hls', manifestUrl, 'network', headers);
  detection.hls = { masterUrl: manifestUrl, variants: [], audio: [], subtitles: [] };
  detection.probeState = 'failed';
  detection.error = 'Playlist could not be read from this context' + (fetchError ? ` (${fetchError})` : '');
  detection.title = meta.title || 'HLS stream';
  const saved = await addOrMergeDetected(tabId, detection);
  registerManifestPrefix(tabId, manifestUrl, [], saved.id);
}

async function processDash(
  tabId: number,
  manifestUrl: string,
  text: string,
  meta: TabPageMeta,
  headers?: Record<string, string>,
): Promise<void> {
  let dash;
  try {
    dash = parseDashManifest(text, manifestUrl);
  } catch {
    return;
  }
  const top = dash.video[0];
  const detection = baseDetection(tabId, meta, 'dash', manifestUrl, 'network', headers);
  detection.dash = dash;
  detection.duration = dash.duration;
  detection.isLive = dash.isLive;
  detection.width = top?.width;
  detection.height = top?.height;
  detection.drm = dash.drm;
  detection.drmReason = dash.drmReason;
  detection.unsupportedReason = dash.unsupported;
  detection.supported = !dash.drm && !dash.unsupported;
  detection.error = dash.unsupported;
  detection.probeState = 'done';
  detection.title = meta.title || 'DASH stream';
  const saved = await addOrMergeDetected(tabId, detection);
  registerManifestPrefix(
    tabId,
    manifestUrl,
    [...dash.video, ...dash.audio, ...dash.text].map((r) => r.baseUrl),
    saved.id,
  );
}

async function processHls(
  tabId: number,
  manifestUrl: string,
  text: string,
  meta: TabPageMeta,
  headers?: Record<string, string>,
): Promise<void> {
  let parsed;
  try {
    parsed = parseHlsPlaylist(text, manifestUrl);
  } catch {
    return;
  }
  let info: HlsInfo;
  if (parsed.type === 'master') {
    info = parsed.info;
    const best = info.variants[0];
    if (best) {
      const mediaFetch = await fetchTextResource(best.url, { referer: meta.url || undefined, headers });
      if (mediaFetch.ok) {
        try {
          const media = parseHlsMediaPlaylist(mediaFetch.text, best.url);
          info.media = media;
          info.isLive = media.isLive;
          info.duration = media.duration;
          info.segmentFormat = hlsSegmentFormat(media);
          if (media.encryption === 'unsupported' && !info.drmReason) {
            info.drm = true;
            info.drmReason = media.drmReason;
          }
        } catch {
          /* keep master metadata */
        }
      }
    }
  } else {
    info = hlsInfoFromMedia(manifestUrl, parsed.playlist);
  }

  const best = info.variants[0];
  const detection = baseDetection(tabId, meta, 'hls', manifestUrl, 'network', headers);
  detection.hls = info;
  detection.duration = info.duration;
  detection.isLive = info.isLive;
  detection.width = best?.width;
  detection.height = best?.height;
  detection.fps = best?.fps;
  detection.drm = Boolean(info.drm);
  detection.drmReason = info.drmReason;
  detection.segmentCount = info.media?.segments.length;
  detection.codecs = best?.codecs;
  detection.probeState = 'done';
  detection.supported = !info.drm;
  detection.unsupportedReason = info.drm ? info.drmReason : undefined;
  detection.title = meta.title || 'HLS stream';
  const saved = await addOrMergeDetected(tabId, detection);
  registerManifestPrefix(
    tabId,
    manifestUrl,
    [
      ...info.variants.map((v) => v.url),
      ...info.audio.map((a) => a.url ?? ''),
      ...info.subtitles.map((s) => s.url ?? ''),
    ],
    saved.id,
  );
}

async function tryNativeProbeStream(
  tabId: number,
  manifestUrl: string,
  kind: 'hls' | 'dash',
  meta: TabPageMeta,
  headers?: Record<string, string>,
): Promise<boolean> {
  if (getConnection().state !== 'connected') return false;
  if (seen(`nativeStream:${tabId}:${manifestUrl}`, 60_000)) return false;
  try {
    const tab = await tabInfo(tabId);
    const cookies = await cookieHeaderFor(manifestUrl, !!tab?.incognito);
    const reply = await native.request(
      {
        type: 'probeStream',
        url: manifestUrl,
        kind,
        pageUrl: meta.url || undefined,
        ...(headers ? { headers } : {}),
        cookies,
        userAgent: userAgent(),
      },
      { noLaunch: true, timeoutMs: 8000 },
    );
    const variants = reply.variants ?? [];
    if (!variants.length) return false;
    const videoVariants = variants.filter((v) => !v.isAudioOnly);
    const audioOnlyVariants = variants.filter((v) => v.isAudioOnly);
    const sorted = [...(videoVariants.length ? videoVariants : variants)].sort(
      (a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0),
    );
    const top = sorted[0];
    const duration = variants.find((v) => v.duration && v.duration > 0)?.duration;
    const isLive = variants.some((v) => Boolean(v.isLive));
    const hasAudio = variants.some((v) => v.hasAudio !== false) || audioOnlyVariants.length > 0;
    const seenAudio = new Set<string>();
    const collectedAudio: Array<{
      url?: string;
      name?: string;
      lang?: string;
      bandwidth?: number;
      codecs?: string;
      isDefault?: boolean;
      id?: string;
    }> = [];
    for (const v of variants) {
      for (const a of v.audioTracks ?? []) {
        const key = a.url || `${a.id}:${a.lang ?? ''}:${a.name ?? ''}`;
        if (seenAudio.has(key)) continue;
        seenAudio.add(key);
        collectedAudio.push({
          url: a.url,
          name: a.name,
          lang: a.lang,
          bandwidth: a.bandwidth,
          codecs: a.codecs,
          isDefault: a.default,
          id: a.id,
        });
      }
    }
    for (const a of audioOnlyVariants) {
      const key = a.url || `idx:${a.index}`;
      if (seenAudio.has(key)) continue;
      seenAudio.add(key);
      collectedAudio.push({
        url: a.url || manifestUrl,
        bandwidth: a.bandwidth,
        codecs: a.codecs,
        id: `a${a.index}`,
      });
    }

    const detection = baseDetection(tabId, meta, kind, manifestUrl, 'native', headers);
    detection.width = top?.width;
    detection.height = top?.height;
    detection.fps = top?.fps;
    detection.codecs = top?.codecs;
    detection.duration = duration;
    detection.isLive = isLive;
    detection.hasAudio = hasAudio;
    detection.supported = true;
    detection.probeState = 'done';
    if (kind === 'hls') {
      detection.hls = {
        masterUrl: manifestUrl,
        variants: (videoVariants.length ? sorted : []).map((v) => ({
          url: v.url || manifestUrl,
          rawIndex: v.index,
          bandwidth: v.bandwidth,
          width: v.width,
          height: v.height,
          fps: v.fps,
          codecs: v.codecs,
        })),
        audio: collectedAudio.map((a) => ({
          url: a.url,
          name: a.name,
          lang: a.lang,
          type: 'audio' as const,
          isDefault: a.isDefault,
        })),
        subtitles: [],
        duration,
        isLive,
      };
      detection.title = meta.title || 'HLS stream';
    } else {
      detection.dash = {
        mpdUrl: manifestUrl,
        video: (videoVariants.length ? sorted : []).map((v) => ({
          id: `v${v.index}`,
          rawIndex: v.index,
          type: 'video' as const,
          bandwidth: v.bandwidth,
          width: v.width,
          height: v.height,
          fps: v.fps,
          codecs: v.codecs,
          baseUrl: v.url || manifestUrl,
        })),
        audio: collectedAudio.map((a, idx) => ({
          id: a.id || `a${idx}`,
          type: 'audio' as const,
          bandwidth: a.bandwidth,
          codecs: a.codecs,
          lang: a.lang,
          baseUrl: a.url || manifestUrl,
        })),
        text: [],
        duration,
        isLive,
      };
      detection.title = meta.title || 'DASH stream';
    }
    const saved = await addOrMergeDetected(tabId, detection);
    registerManifestPrefix(
      tabId,
      manifestUrl,
      sorted.map((v) => v.url).filter(Boolean),
      saved.id,
    );
    return true;
  } catch {
    return false;
  }
}

async function processManifest(
  tabId: number,
  manifestUrl: string,
  contentTypeHint?: string,
  headers?: Record<string, string>,
  opts?: { strictSignatureOnly?: boolean },
): Promise<void> {
  const st = await getState();
  const meta = await ensureTabMeta(tabId);
  if (isExcluded([manifestUrl, meta.url, headers?.Referer], st.settings.excludedSites)) return;
  if (isYouTubeUrl(meta.url) && isYouTubeMediaUrl(manifestUrl)) return;

  if (locksAccount(manifestUrl, meta.url, headers?.Referer)) {
    if (opts?.strictSignatureOnly) return;
    if (seen(`manifest:${tabId}:${manifestUrl}`, 20_000)) return;
    await addSkeletalManifest(tabId, manifestUrl, contentTypeHint, meta, headers, 'Account-protected site');
    return;
  }

  if (seen(`manifest:${tabId}:${manifestUrl}`, 20_000)) return;

  const referer = headers?.Referer || meta.url || undefined;
  const fetched = await fetchTextResource(manifestUrl, { referer, headers });
  if (!fetched.ok || !fetched.text.trim()) {
    if (opts?.strictSignatureOnly) return;
    const guessed = classifyUrl(manifestUrl, contentTypeHint);
    const kind = guessed.isManifest ?? (guessed.kind === 'hls' ? 'hls' : undefined);
    if (kind && (await tryNativeProbeStream(tabId, manifestUrl, kind, meta, headers))) {
      return;
    }
    await addSkeletalManifest(tabId, manifestUrl, contentTypeHint, meta, headers, fetched.error);
    return;
  }
  const text = fetched.text;
  const resolvedManifestUrl = fetched.finalUrl || manifestUrl;
  const looksDash = /<MPD[\s>]/i.test(text) || (!opts?.strictSignatureOnly && /dash\+xml/i.test(contentTypeHint ?? ''));
  const looksHls = /#EXTM3U/i.test(text) || (!opts?.strictSignatureOnly && /mpegurl/i.test(contentTypeHint ?? ''));
  if (!looksHls && !looksDash) {
    if (opts?.strictSignatureOnly) return;
    const guessed = classifyUrl(resolvedManifestUrl, contentTypeHint);
    if (guessed.isManifest === 'dash') return processDash(tabId, resolvedManifestUrl, text, meta, headers);
    if (guessed.isManifest === 'hls') return processHls(tabId, resolvedManifestUrl, text, meta, headers);
    return;
  }
  if (looksDash && !looksHls) {
    await processDash(tabId, resolvedManifestUrl, text, meta, headers);
    return;
  }
  await processHls(tabId, resolvedManifestUrl, text, meta, headers);
}

async function processDirect(
  tabId: number,
  url: string,
  contentTypeHint?: string,
  sizeHint?: number,
  headers?: Record<string, string>,
  opts?: { forceKind?: DetectedMedia['kind']; verifyMagic?: boolean; filenameHint?: string },
): Promise<void> {
  const st = await getState();
  const meta = await ensureTabMeta(tabId);
  if (isExcluded([url, meta.url, headers?.Referer], st.settings.excludedSites)) return;
  if (isYouTubeUrl(meta.url) && isYouTubeMediaUrl(url)) return;

  if (locksAccount(url, meta.url, headers?.Referer)) {
    if (opts?.verifyMagic) return;
    if (seen(`direct:${tabId}:${url}`, 30_000)) return;
    const cls = classifyUrl(url, contentTypeHint);
    const kind = opts?.forceKind ?? cls.kind ?? 'direct';
    const detection = baseDetection(tabId, meta, kind, url, 'network', headers);
    detection.contentType = contentTypeHint;
    detection.size = sizeHint;
    detection.height = heightFromUrl(url);
    detection.probeState = 'done';
    await addOrMergeDetected(tabId, detection);
    return;
  }

  if (seen(`direct:${tabId}:${url}`, 30_000)) return;

  const classification = classifyUrl(url, contentTypeHint);
  const kind = opts?.forceKind ?? classification.kind ?? 'direct';
  const ext = extensionOf(opts?.filenameHint || url);
  const isMp4 = ext === 'mp4' || ext === 'm4v' || ext === 'mov' || /mp4|quicktime/i.test(contentTypeHint ?? '');
  const isWebm = ext === 'webm' || /webm/i.test(contentTypeHint ?? '');

  // Skip Range probes for subtitles, audio, and non-MP4/WebM files when size is already known from headers.
  if (!opts?.verifyMagic && (kind === 'subtitles' || kind === 'audio' || (!isMp4 && !isWebm && sizeHint !== undefined))) {
    const detection = baseDetection(tabId, meta, kind, url, 'network', headers);
    detection.contentType = contentTypeHint;
    detection.size = sizeHint;
    detection.height = heightFromUrl(url);
    detection.hasAudio = kind === 'audio' ? true : undefined;
    detection.supported = true;
    detection.probeState = 'done';
    detection.title = meta.title || opts?.filenameHint || decodeURIComponent(ext ? `${url.split('/').pop() ?? ''}` : 'Media');
    await addOrMergeDetected(tabId, detection);
    return;
  }

  const referer = headers?.Referer || meta.url || undefined;
  const headBytes = 128 * 1024;
  const fetched = await fetchRangeResource(url, { referer, maxBytes: headBytes, headers });
  const contentType = fetched.contentType ?? contentTypeHint;
  const magic = fetched.bytes.length > 0 ? looksLikeMediaMagic(fetched.bytes) : null;

  // Ambiguous extensionless `application/octet-stream` 206 streams MUST prove real media magic or media Content-Type.
  if (opts?.verifyMagic) {
    const confirmedCt = /^(?:video|audio)\//i.test(contentType ?? '');
    if (!confirmedCt && !magic) return;
  }

  let contentKind = opts?.forceKind ?? classification.kind;
  if (!contentKind) contentKind = classifyUrl(url, contentType).kind;
  if (!contentKind && magic === 'mp3') contentKind = 'audio';

  const isMp4Fetched = isMp4 || magic === 'mp4' || /mp4|quicktime/i.test(contentType ?? '');
  let mp4Meta = fetched.bytes.length > 0 && isMp4Fetched ? parseMp4Metadata(fetched.bytes) : null;
  const webmDuration =
    fetched.bytes.length > 0 && (isWebm || magic === 'webm' || /webm/i.test(contentType ?? ''))
      ? parseWebmDuration(fetched.bytes)
      : undefined;

  if (fetched.bytes.length > 0 && isMp4Fetched && !mp4Meta?.width) {
    const wholeFileKnown = fetched.totalSize !== undefined && fetched.totalSize <= headBytes;
    const avoidExtraSignedHit = looksSignedSingleUseUrl(url) && sizeHint !== undefined && !opts?.verifyMagic;
    if (fetched.ok && !wholeFileKnown && !avoidExtraSignedHit) {
      const tail = await fetchRangeResource(url, { referer, tailBytes: 256 * 1024, headers });
      if (tail.bytes.length > 0) mp4Meta = parseMp4Tail(tail.bytes) ?? mp4Meta;
    }
  }

  let finalKind = contentKind ?? 'direct';
  if (
    finalKind === 'direct' &&
    ((mp4Meta?.hasVideo === false && mp4Meta?.hasAudio === true) ||
      (!mp4Meta?.width && looksLikeAudioOnlyUrl(url)))
  ) {
    finalKind = 'audio';
  }
  const detection = baseDetection(tabId, meta, finalKind, url, 'network', headers);
  detection.contentType = contentType;
  detection.size = fetched.totalSize ?? sizeHint;
  detection.probeState = fetched.ok ? 'done' : 'failed';
  detection.width = mp4Meta?.width;
  detection.height = mp4Meta?.height ?? (finalKind === 'audio' ? undefined : heightFromUrl(url));
  detection.duration = mp4Meta?.durationSec ?? webmDuration;
  detection.hasAudio = mp4Meta?.hasAudio ?? (finalKind === 'audio' ? true : undefined);
  detection.codecs = mp4Meta?.videoCodec ?? mp4Meta?.audioCodec;
  // Don't slap a scary error notice on a positively identified direct media file when a CDN blocks
  // background Range probes (403/405/CORS) — Prism Plus can still download it with full tab cookies.
  detection.supported = true;
  detection.title = meta.title || opts?.filenameHint || decodeURIComponent(ext ? `${url.split('/').pop() ?? ''}` : 'Media');
  if (finalKind === 'subtitles') {
    detection.supported = true;
    detection.probeState = 'done';
  }
  await addOrMergeDetected(tabId, detection);
}

async function processMse(tabId: number, mime: string, status?: MseCaptureStatus): Promise<void> {
  const meta = await ensureTabMeta(tabId);
  if (isYouTubeUrl(meta.url)) return;
  if (status) {
    tabMseStatus.set(tabId, status);
    notify(tabId);
  }
  const items = await getTabDetected(tabId);
  const existing = items.find((item) => item.kind === 'blob');
  const label = mime.replace(/^video\//, '').replace(/^audio\//, '') || 'MediaSource';
  const detection = baseDetection(tabId, meta, 'blob', `blob:prism-mse:${tabId}`, 'page');
  detection.title = meta.title || 'MediaSource stream';
  detection.codecs = mime;
  detection.contentType = mime;
  detection.supported = false;
  detection.probeState = 'done';
  detection.unsupportedReason =
    'MediaSource/blob stream. Use the MSE Stream Recorder above or Download page with Prism Plus.';
  detection.error = existing ? undefined : `MSE stream (${label}) — record directly or use detected manifest`;
  await addOrMergeDetected(tabId, detection);
}

async function enrichExistingDetected(
  tabId: number,
  url: string,
  patch: Partial<DetectedMedia>,
): Promise<void> {
  await updateDetected(
    tabId,
    (items) => {
      const item = items.find((i) => looseUrlKey(i.url) === looseUrlKey(url));
      if (!item) return false;
      let changed = false;
      if (patch.width && !item.width) {
        item.width = patch.width;
        changed = true;
      }
      if (patch.height && !item.height) {
        item.height = patch.height;
        changed = true;
      }
      if (patch.duration && !item.duration) {
        item.duration = patch.duration;
        changed = true;
      }
      if (patch.poster && !item.thumbnail) {
        item.thumbnail = patch.poster;
        changed = true;
      }
      if (patch.contentType && !item.contentType) {
        item.contentType = patch.contentType;
        changed = true;
      }
      if (patch.title && !item.title) {
        item.title = patch.title;
        changed = true;
      }
      if (patch.ambientLoop && !item.ambientLoop) {
        item.ambientLoop = true;
        changed = true;
      }
      item.lastSeenAt = Date.now();
      return changed;
    },
    { notifyChange: true },
  );
}

async function markAmbientBlob(tabId: number): Promise<void> {
  await updateDetected(
    tabId,
    (items) => {
      const blob = items.find((item) => item.kind === 'blob');
      if (!blob || blob.ambientLoop) return false;
      blob.ambientLoop = true;
      blob.lastSeenAt = Date.now();
      return true;
    },
    { notifyChange: false },
  );
}

// ---- YouTube instant detection & quality reader ---------------------------------

async function upsertYouTubeDetection(
  tabId: number,
  pageUrl: string,
  event: Partial<PageEvent>,
): Promise<void> {
  const videoId = youtubeVideoId(pageUrl);
  if (!videoId) return;
  const meta = await ensureTabMeta(tabId, pageUrl);
  await updateDetected(
    tabId,
    (items) => {
      for (let i = items.length - 1; i >= 0; i--) {
        if (items[i]!.youtube && youtubeVideoId(items[i]!.url) !== videoId) {
          items.splice(i, 1);
        }
      }
      const existing =
        items.find((item) => item.youtube && youtubeVideoId(item.url) === videoId) ??
        items.find((item) => looseUrlKey(item.url) === looseUrlKey(pageUrl));
      const now = Date.now();
      const measured = event.width && event.height ? Math.min(event.width, event.height) : event.height;
      const portrait = event.width && event.height ? event.width < event.height : undefined;
      const title = youtubeTitle(meta.title) ?? (meta.title || 'YouTube video');
      // Always prefer deterministic per-videoId thumbnail on YouTube: `<meta og:image>` stays stale on SPA nav.
      const thumbnail = youtubeThumbnail(pageUrl) ?? meta.poster;

      if (existing) {
        let changed = !existing.youtube;
        existing.youtube = true;
        if (title && existing.title !== title) {
          existing.title = title;
          changed = true;
        }
        if (thumbnail && existing.thumbnail !== thumbnail) {
          existing.thumbnail = thumbnail;
          changed = true;
        }
        if (event.duration && !existing.duration) {
          existing.duration = event.duration;
          changed = true;
        }
        if (event.width && (!existing.width || event.width > existing.width)) {
          existing.width = event.width;
          changed = true;
        }
        if (measured && (!existing.height || measured > existing.height)) {
          existing.height = measured;
          changed = true;
        }
        if (typeof portrait === 'boolean' && existing.portrait !== portrait) {
          existing.portrait = portrait;
          changed = true;
        }
        existing.hasAudio = true;
        existing.probeState = 'done';
        existing.supported = true;
        existing.lastSeenAt = now;
        return changed;
      }

      const isEmbed = Boolean(meta.url && !isYouTubeUrl(meta.url));
      const seed = baseDetection(tabId, { ...meta, url: meta.url || pageUrl }, 'direct', pageUrl, 'page');
      Object.assign(seed, {
        youtube: true,
        ...(isEmbed ? { embedded: true } : {}),
        title,
        thumbnail,
        duration: event.duration,
        width: event.width,
        height: measured,
        ...(typeof portrait === 'boolean' ? { portrait } : {}),
        hasAudio: true,
        probeState: 'done',
        supported: true,
      } satisfies Partial<DetectedMedia>);
      items.unshift(seed);
      return true;
    },
    { notifyChange: true },
  );
}

/**
 * Inspects YouTube's MAIN-world `movie_player` for its full format/quality list
 * (union of `getPlayerResponse()` short-side heights and `getAvailableQualityLevels()`).
 * Throttled at 1.5s when forced (popup/menu open) or 5s normally.
 */
export async function refreshTabYouTube(
  tabId: number,
  pageUrl: string,
  force = false,
): Promise<void> {
  const videoId = youtubeVideoId(pageUrl);
  if (!videoId) return;

  const items = await getTabDetected(tabId);
  let card = items.find((item) => item.youtube && youtubeVideoId(item.url) === videoId);
  if (!card) {
    await upsertYouTubeDetection(tabId, pageUrl, { kind: 'media' });
    card = (await getTabDetected(tabId)).find((item) => item.youtube && youtubeVideoId(item.url) === videoId);
  }
  if (!card) return;

  const now = Date.now();
  if (now - (youtubeReadAt.get(tabId) ?? 0) < (force ? 1_500 : 5_000)) return;
  youtubeReadAt.set(tabId, now);

  let result: YouTubeQualityReadResult | undefined;
  try {
    if (api.scripting?.executeScript) {
      const injectedList = await api.scripting.executeScript({
        target: { tabId, allFrames: true },
        world: 'MAIN' as chrome.scripting.ExecutionWorld,
        func: readYouTubeQualities,
        args: [videoId],
      });
      const results = injectedList
        .map((entry) => entry?.result as YouTubeQualityReadResult | undefined)
        .filter((r): r is YouTubeQualityReadResult => Boolean(r));
      result =
        results.find((r) => Boolean(r.formats?.length)) ??
        results.find((r) => Boolean(r.heights?.length)) ??
        results.find((r) => Boolean(r.height)) ??
        results[0];
    }
  } catch {
    /* tab gone or scripting blocked */
  }

  const heights = result?.heights;
  const formats = result?.formats;
  const audio = result?.audio;
  const rendered = result?.height;
  if (!heights?.length && !formats?.length) {
    const attempt = (youtubeRetries.get(tabId) ?? 0) + 1;
    youtubeRetries.set(tabId, attempt);
    if (attempt <= 3) {
      setTimeout(() => {
        void refreshTabYouTube(tabId, pageUrl, true);
      }, 1_500 * attempt);
    }
    if (!rendered) {
      try {
        if (api.scripting?.executeScript) {
          await api.scripting.executeScript({
            target: { tabId },
            world: 'MAIN' as chrome.scripting.ExecutionWorld,
            func: () => window.dispatchEvent(new Event('prism:rescan')),
          });
        }
      } catch {
        /* ignore */
      }
      return;
    }
  } else {
    youtubeRetries.delete(tabId);
  }

  const cardId = card.id;
  await updateDetected(
    tabId,
    (list) => {
      const item = list.find((entry) => entry.id === cardId);
      if (!item) return false;
      let changed = false;
      if (heights?.length) {
        const merged = [...new Set([...(item.qualityHeights ?? []), ...heights])].sort((a, b) => b - a).slice(0, 32);
        if (JSON.stringify(merged) !== JSON.stringify(item.qualityHeights ?? [])) {
          item.qualityHeights = merged;
          changed = true;
        }
      }
      if (formats?.length && JSON.stringify(formats) !== JSON.stringify(item.youtubeFormats ?? [])) {
        item.youtubeFormats = formats;
        changed = true;
      }
      if (audio && JSON.stringify(audio) !== JSON.stringify(item.youtubeAudio ?? null)) {
        item.youtubeAudio = audio;
        changed = true;
      }
      if (result?.duration && item.duration !== result.duration) {
        item.duration = result.duration;
        changed = true;
      }
      if (result?.title && item.title !== result.title) {
        item.title = result.title;
        changed = true;
      }
      if (rendered && (!item.height || rendered > item.height)) {
        item.height = rendered;
        changed = true;
      }
      if (typeof result?.portrait === 'boolean' && item.portrait !== result.portrait) {
        item.portrait = result.portrait;
        changed = true;
      }
      item.lastSeenAt = Date.now();
      return changed;
    },
    { notifyChange: true },
  );
}

/** Upgrades a tab's YouTube card with exact formats returned by Prism Plus `probeVideo` (`yt-dlp -J`). */
export async function setTabYouTubeProbedFormats(
  tabId: number,
  videoId: string,
  formats: ProbedVideoFormat[],
  title?: string,
): Promise<void> {
  if (tabId < 0 || !formats.length) return;
  await updateDetected(
    tabId,
    (list) => {
      const item = list.find((entry) => entry.youtube && youtubeVideoId(entry.url) === videoId);
      if (!item) return false;
      item.probedFormats = formats;
      if (title && title.trim()) item.title = title.trim();
      item.lastSeenAt = Date.now();
      return true;
    },
    { notifyChange: true },
  );
}

/**
 * Upserts or upgrades a tab card with exact `probeVideo` formats from Prism Plus on ANY supported video site
 * (Vimeo, TikTok, Twitch, X/Twitter, Reddit, Dailymotion, Bilibili, embedded players, etc.), keeping the popup
 * and floating video button 100% in sync.
 */
export async function upsertProbedSiteDetection(
  tabId: number,
  pageUrl: string,
  formats: ProbedVideoFormat[],
  opts?: { title?: string; thumbnail?: string; duration?: number },
): Promise<void> {
  if (tabId < 0 || !formats.length || !isHttpsUrl(pageUrl)) return;
  const ytId = youtubeVideoId(pageUrl);
  if (ytId) {
    await upsertYouTubeDetection(tabId, pageUrl, { kind: 'media', duration: opts?.duration, title: opts?.title });
    await setTabYouTubeProbedFormats(tabId, ytId, formats, opts?.title);
    return;
  }
  const meta = await ensureTabMeta(tabId, pageUrl);
  const topVideo = formats.find((f) => f.kind === 'video');
  const key = looseUrlKey(pageUrl);
  await updateDetected(
    tabId,
    (list) => {
      const existing = list.find((entry) => entry.probedFormats?.length && looseUrlKey(entry.url) === key);
      const now = Date.now();
      if (existing) {
        existing.probedFormats = formats;
        if (opts?.title?.trim()) existing.title = opts.title.trim();
        if (opts?.thumbnail) existing.thumbnail = opts.thumbnail;
        if (opts?.duration && opts.duration > 0) existing.duration = opts.duration;
        if (topVideo?.height) existing.height = topVideo.height;
        if (topVideo?.fps) existing.fps = topVideo.fps;
        existing.supported = true;
        existing.probeState = 'done';
        existing.lastSeenAt = now;
        return true;
      }
      const seed = baseDetection(tabId, { ...meta, url: meta.url || pageUrl }, 'direct', pageUrl, 'native');
      Object.assign(seed, {
        title: opts?.title?.trim() || meta.title || hostOf(pageUrl) || 'Video',
        thumbnail: opts?.thumbnail || meta.poster,
        duration: opts?.duration,
        height: topVideo?.height,
        fps: topVideo?.fps,
        codecs: topVideo?.codecs,
        hasAudio: formats.some((f) => f.kind === 'audio') || Boolean(topVideo),
        probedFormats: formats,
        supported: true,
        probeState: 'done',
      } satisfies Partial<DetectedMedia>);
      list.unshift(seed);
      return true;
    },
    { notifyChange: true },
  );
}

/** Track embedded video-site iframe URLs observed on a tab so the popup can probe them lazily too. */
const tabEmbedUrls = new Map<number, Set<string>>();

export function getTabEmbedUrls(tabId: number): string[] {
  return [...(tabEmbedUrls.get(tabId) ?? [])];
}

// ---- Page hook ingestion (from content/index.ts) --------------------------------

export async function handlePageEvent(tabId: number, event: PageEvent, pageUrl?: string): Promise<void> {
  const st = await getState();
  const meta = await ensureTabMeta(tabId, pageUrl ?? event.frameUrl);
  const curPageUrl = meta.url || pageUrl || event.frameUrl || '';
  if (isExcluded([curPageUrl, event.url, event.frameUrl], st.settings.excludedSites)) return;

  // Embedded video player iframe (YouTube / Vimeo / Dailymotion / Streamable / etc.).
  if (event.kind === 'embed' && event.url && isHttpsUrl(event.url)) {
    const ytId = youtubeVideoId(event.url);
    if (ytId) {
      await upsertYouTubeDetection(tabId, event.url, event);
      void refreshTabYouTube(tabId, event.url);
      return;
    }
    if (isVideoSite(event.url, st.settings.videoSites)) {
      let set = tabEmbedUrls.get(tabId);
      if (!set) {
        set = new Set();
        tabEmbedUrls.set(tabId, set);
      }
      if (set.size < 8) set.add(event.url);
    }
    return;
  }

  // Handle both top-level YouTube pages AND embedded YouTube iframes (`event.frameUrl`).
  const ytSourceUrl =
    event.frameUrl && isYouTubeUrl(event.frameUrl) && youtubeVideoId(event.frameUrl)
      ? event.frameUrl
      : isYouTubeUrl(curPageUrl) && youtubeVideoId(curPageUrl)
        ? curPageUrl
        : undefined;
  if (event.kind === 'media' && ytSourceUrl) {
    await upsertYouTubeDetection(tabId, ytSourceUrl, event);
    if (event.width && event.height) {
      void refreshTabYouTube(tabId, ytSourceUrl);
    }
    return;
  }

  if (event.kind === 'mse') {
    if (!st.extensiveDetection) return;
    if (event.mseStatus) {
      tabMseStatus.set(tabId, event.mseStatus);
      notify(tabId);
    }
    await processMse(tabId, event.mime || event.mseStatus?.mimes[0] || 'video/mp4', event.mseStatus);
    return;
  }

  if ((event.kind === 'fetch' || event.kind === 'xhr') && !st.extensiveDetection) return;

  const url = event.url;
  if (!url) return;
  const ambient = event.kind === 'media' && Boolean(event.muted && (event.loop || event.autoplay));

  if (url.startsWith('blob:')) {
    if (ambient) await markAmbientBlob(tabId);
    if (!st.extensiveDetection) return;
    await processMse(tabId, event.contentType || event.mime || 'video/mp4');
    return;
  }
  if (!isHttpsUrl(url)) return;

  const classification = classifyUrl(url, event.contentType);
  if (classification.isManifest) {
    await processManifest(tabId, url, event.contentType, curPageUrl ? { Referer: curPageUrl } : undefined);
    return;
  }

  // Allow extensionless manifest-like fetch/xhr URLs from hooks.js when strict signature confirms #EXTM3U / <MPD.
  if ((event.kind === 'fetch' || event.kind === 'xhr') && !classification.kind && looksLikeManifestUrl(url)) {
    await processManifest(tabId, url, event.contentType, curPageUrl ? { Referer: curPageUrl } : undefined, {
      strictSignatureOnly: true,
    });
    return;
  }

  if (event.kind === 'media') {
    const existing = (await getTabDetected(tabId)).find((item) => looseUrlKey(item.url) === looseUrlKey(url));
    if (existing) {
      await enrichExistingDetected(tabId, url, {
        width: event.width,
        height: event.height,
        duration: event.duration,
        poster: event.poster,
        contentType: event.contentType,
        ambientLoop: ambient || undefined,
        ...(event.title && isFilenameTitle(existing) ? { title: event.title } : {}),
      });
      return;
    }
  }

  // Never drop extensionless `<video src="...">` / `<audio src="...">` elements from the DOM!
  const forcedKind: DetectedMedia['kind'] | undefined =
    !classification.kind && event.kind === 'media' && event.mediaTag
      ? event.mediaTag === 'audio'
        ? 'audio'
        : 'direct'
      : undefined;

  if (classification.kind || forcedKind) {
    await processDirect(
      tabId,
      url,
      event.contentType,
      undefined,
      curPageUrl ? { Referer: curPageUrl } : undefined,
      forcedKind ? { forceKind: forcedKind } : undefined,
    );
    if (event.kind === 'media' && (event.width || event.duration || ambient || event.poster || event.title)) {
      await enrichExistingDetected(tabId, url, {
        width: event.width,
        height: event.height,
        duration: event.duration,
        poster: event.poster,
        ambientLoop: ambient || undefined,
        ...(event.title ? { title: event.title } : {}),
      });
    }
  }
}

export async function handlePageMeta(
  tabId: number,
  meta: PageMeta,
  isTopFrame = true,
  senderUrl?: string,
): Promise<void> {
  const st = await getState();
  const prev = await ensureTabMeta(tabId, senderUrl);
  const pageUrl = meta.url || senderUrl || prev.url;
  if (!pageUrl || !isHttpsUrl(pageUrl)) return;
  if (isExcluded([pageUrl], st.settings.excludedSites)) return;

  const navigated = Boolean(
    isTopFrame &&
      prev.url &&
      pageOf(prev.url) !== pageOf(pageUrl) &&
      !sameMediaPage(prev.url, pageUrl),
  );
  if (navigated) {
    clearTab(tabId, pageUrl);
  }

  const nextMeta: TabPageMeta = {
    url: isTopFrame || !prev.url ? pageUrl : prev.url,
    title: meta.title || (navigated ? '' : prev.title),
    poster: meta.poster || (navigated ? undefined : prev.poster),
    favicon: meta.favicon || (navigated ? undefined : prev.favicon),
  };
  tabMeta.set(tabId, nextMeta);
  scheduleSwMetaPersist();

  if (meta.title || meta.poster) {
    await updateDetected(
      tabId,
      (items) => {
        let changed = false;
        for (const item of items) {
          if (meta.title && !item.youtube && item.kind !== 'subtitles' && isFilenameTitle(item)) {
            item.title = meta.title;
            changed = true;
          }
          if (meta.poster && !item.thumbnail && !item.poster) {
            item.thumbnail = meta.poster;
            changed = true;
          }
        }
        return changed;
      },
      { notifyChange: false },
    );
  }

  if (isTopFrame && isYouTubeUrl(pageUrl) && youtubeVideoId(pageUrl)) {
    await upsertYouTubeDetection(tabId, pageUrl, { kind: 'media' });
    await refreshTabYouTube(tabId, pageUrl);
  }
}

// ---- webRequest & navigation listeners ------------------------------------------

function header(headers: chrome.webRequest.HttpHeader[] | undefined, name: string): string | undefined {
  return headers?.find((h) => h.name.toLowerCase() === name)?.value;
}

function buildRequestHeaders(requestId: string): Record<string, string> | undefined {
  const req = requestById(requestId);
  if (!req) return undefined;
  const headers: Record<string, string> = {};
  if (req.referer) headers.Referer = req.referer;
  if (req.origin) headers.Origin = req.origin;
  if (req.authorization) headers.Authorization = req.authorization;
  for (const [k, v] of Object.entries(req.headers ?? {})) {
    const lower = k.toLowerCase();
    if (lower.startsWith('sec-fetch-') || lower.startsWith('sec-ch-') || lower === 'upgrade-insecure-requests') {
      continue;
    }
    headers[k] = v;
  }
  return Object.keys(headers).length ? headers : undefined;
}

async function onBeforeRequestMoss(d: chrome.webRequest.OnBeforeRequestDetails): Promise<void> {
  if (d.type === 'main_frame' || d.type === 'sub_frame') return;
  if (!isHttpsUrl(d.url) || isIgnoredMediaUrl(d.url)) return;
  const tabId = await resolveRequestTabId(d as chrome.webRequest.OnBeforeRequestDetails & { documentUrl?: string });
  if (tabId === null) return;
  const cls = classifyUrl(d.url);
  if (cls.isSegment) {
    noteSegment(tabId, d.url);
  }
  // Manifest probing is intentionally deferred to `onHeadersReceivedAsync` / `onCompleted(fromCache)`
  // so `onSendHeaders` has already recorded full Referer/Origin/Authorization/X-* headers and our
  // `cache: 'force-cache'` read reuses the browser's cached copy without burning single-use tokens!
}

async function onHeadersReceivedAsync(
  d: Pick<
    chrome.webRequest.OnHeadersReceivedDetails,
    'tabId' | 'url' | 'type' | 'statusCode' | 'responseHeaders' | 'requestId' | 'initiator'
  > & { documentUrl?: string },
): Promise<void> {
  if (d.statusCode < 200 || d.statusCode >= 300) return;
  if (!isHttpsUrl(d.url) || isIgnoredMediaUrl(d.url)) return;
  const contentType = header(d.responseHeaders, 'content-type');
  const prelimCls = classifyUrl(d.url, contentType);
  const allowTabFallback = Boolean(prelimCls.isManifest) || looksLikeManifestUrl(d.url);
  const tabId = await resolveRequestTabId(d, { allowTabFallback });
  if (tabId === null) return;

  const rawCt = (contentType?.split(';')[0] ?? '').trim().toLowerCase();
  const contentLengthStr = header(d.responseHeaders, 'content-length');
  const contentRange = header(d.responseHeaders, 'content-range');
  const contentDisp = header(d.responseHeaders, 'content-disposition');
  const dispFilename = filenameFromContentDisposition(contentDisp);
  const size = totalSize(d.statusCode, contentLengthStr, contentRange);
  const headers = buildRequestHeaders(d.requestId);
  const st = await getState();
  const meta = await ensureTabMeta(tabId);
  if (isExcluded([d.url, meta.url, headers?.Referer], st.settings.excludedSites)) return;

  // 1) Prism MediaItem[] pipeline
  const cls = classifyMedia({ url: d.url, contentType, resourceType: d.type });
  if (cls) {
    const item: MediaItem = {
      key: mediaKey(d.url),
      url: d.url,
      kind: cls.kind,
      streamKind: cls.streamKind,
      name: dispFilename || mediaName(d.url, cls.kind),
      ts: Date.now(),
      ...(contentType ? { mime: contentType.split(';')[0]!.trim() } : {}),
      ...(size !== undefined && cls.kind !== 'hls' && cls.kind !== 'dash' ? { size } : {}),
      ...(qualityFromUrl(d.url) ? { quality: qualityFromUrl(d.url)! } : {}),
      ...(headers ? { headers } : {}),
      ...(d.documentUrl || d.initiator ? { frameUrl: d.documentUrl ?? d.initiator! } : {}),
    };
    void record(tabId, item);
  }

  // 2) Moss DetectedMedia[] pipeline
  if (rawCt.startsWith('video/mp2t')) {
    noteSegment(tabId, d.url);
    return;
  }

  let mossCls = classifyUrl(d.url, contentType);
  // Fall back to Content-Disposition filename extension when the URL itself is extensionless.
  if (!mossCls.kind && !mossCls.isManifest && dispFilename) {
    const fromDisp = classifyUrl(`https://disp.invalid/${encodeURIComponent(dispFilename)}`, contentType);
    if (fromDisp.kind || fromDisp.isManifest) mossCls = fromDisp;
  }

  if (mossCls.isSegment) {
    if (hasMatchingManifestPrefix(tabId, d.url)) {
      noteSegment(tabId, d.url);
      return;
    }
    // Standalone progressive `.m4s`/`.cmfv`/`.cmfa` media tracks (e.g. split video+audio streams
    // served without a visible manifest) should be captured rather than silently discarded!
    const segExt = extensionOf(d.url);
    const isStandaloneFmp4 =
      (segExt === 'm4s' || segExt === 'cmfv' || segExt === 'cmfa') &&
      (size === undefined || size >= 128 * 1024);
    if (!isStandaloneFmp4) {
      noteSegment(tabId, d.url);
      return;
    }
    mossCls = {
      kind: segExt === 'cmfa' || looksLikeAudioOnlyUrl(d.url) ? 'audio' : 'direct',
      ext: segExt,
      isSegment: false,
    };
  }
  if (mossCls.isManifest) {
    await processManifest(tabId, d.url, contentType, headers);
    return;
  }

  // Extensionless HLS/DASH manifests served as text/plain, application/octet-stream, or XML.
  const isTextOrOctet =
    !rawCt ||
    rawCt === 'text/plain' ||
    rawCt === 'application/octet-stream' ||
    rawCt === 'binary/octet-stream' ||
    rawCt === 'application/xml' ||
    rawCt === 'text/xml';
  if (
    !mossCls.kind &&
    isTextOrOctet &&
    d.type !== 'main_frame' &&
    d.type !== 'sub_frame' &&
    looksLikeManifestUrl(d.url) &&
    (size === undefined || size <= MAX_MANIFEST_TEXT_BYTES)
  ) {
    await processManifest(tabId, d.url, contentType, headers, { strictSignatureOnly: true });
    return;
  }

  // Extensionless `<video>`/`<audio>` media requests (`d.type === 'media'`) or `206`/`200` binary streams.
  let forceKind: DetectedMedia['kind'] | undefined;
  let verifyMagic = false;
  if (!mossCls.kind) {
    const isNonMediaDoc = /^(?:text\/(?:html|css|javascript|ecmascript)|application\/(?:xhtml\+xml|json|javascript|ecmascript|pdf|zip)|image\/|font\/)/i.test(
      rawCt,
    );
    const isBinaryOctet = !rawCt || rawCt === 'application/octet-stream' || rawCt === 'binary/octet-stream';
    if (d.type === 'media' && !isNonMediaDoc) {
      forceKind = 'direct';
    } else if (
      d.type !== 'main_frame' &&
      d.type !== 'sub_frame' &&
      isBinaryOctet &&
      ((d.statusCode === 206 && Boolean(contentRange) && (size === undefined || size >= MIN_AMBIGUOUS_RANGE_BYTES)) ||
        (d.statusCode === 200 && size !== undefined && size >= 256 * 1024))
    ) {
      forceKind = 'direct';
      verifyMagic = true;
    } else {
      return;
    }
  }

  const existing = (await getTabDetected(tabId)).find((item) => looseUrlKey(item.url) === looseUrlKey(d.url));
  if (existing && ((size && !existing.size) || (headers && !existing.headers))) {
    await updateDetected(
      tabId,
      (items) => {
        const item = items.find((i) => i.id === existing.id);
        if (!item) return false;
        let changed = false;
        if (size && !item.size) {
          item.size = size;
          changed = true;
        }
        if (headers && !item.headers) {
          item.headers = headers;
          changed = true;
        }
        return changed;
      },
      { notifyChange: true },
    );
  }
  await processDirect(tabId, d.url, contentType, size, headers, {
    ...(forceKind ? { forceKind } : {}),
    ...(verifyMagic ? { verifyMagic } : {}),
    ...(dispFilename ? { filenameHint: dispFilename } : {}),
  });
}

export function initSniffer(): void {
  void ensureSwMetaLoaded();
  api.webRequest.onBeforeRequest.addListener(
    (d) => {
      void onBeforeRequestMoss(d).catch(() => undefined);
      return undefined;
    },
    { urls: ['<all_urls>'], types: WORKER_SNIFF_TYPES },
  );

  api.webRequest.onHeadersReceived.addListener(
    (d) => {
      void onHeadersReceivedAsync(d).catch(() => undefined);
      return undefined;
    },
    { urls: ['<all_urls>'], types: SNIFF_TYPES },
    ['responseHeaders'],
  );

  // Catch cached media/manifests (`fromCache: true`) where Chromium can skip `onHeadersReceived`.
  api.webRequest.onCompleted?.addListener(
    (d) => {
      if (!d.fromCache) return;
      void onHeadersReceivedAsync(d).catch(() => undefined);
    },
    { urls: ['<all_urls>'], types: WORKER_SNIFF_TYPES },
    ['responseHeaders'],
  );

  // New document in the tab → forget the previous page's media.
  api.webNavigation?.onCommitted.addListener((d) => {
    if (d.frameId !== 0) return;
    pages.set(d.tabId, pageOf(d.url));
    tabMeta.set(d.tabId, { url: d.url, title: '' });
    clearTab(d.tabId, d.url);
    scheduleSwMetaPersist();
  });

  // A single-page app shows another view without loading a page (#230).
  // Use `sameYouTubePage` so YouTube `?t=` / `&list=` URL updates do NOT wipe the active YouTube card.
  api.webNavigation?.onHistoryStateUpdated?.addListener((d) => {
    if (d.frameId !== 0) return;
    void (async () => {
      if (!swMetaHydrated) await ensureSwMetaLoaded();
      const page = pageOf(d.url);
      const before = pages.get(d.tabId);
      pages.set(d.tabId, page);
      if (before !== undefined && before !== page && !sameMediaPage(before, d.url)) {
        tabMeta.set(d.tabId, { url: d.url, title: '' });
        tabFrameOrigins.delete(d.tabId);
        clearTab(d.tabId, d.url);
      } else {
        const curMeta = tabMeta.get(d.tabId);
        if (curMeta) curMeta.url = d.url;
      }
      scheduleSwMetaPersist();
    })();
  });

  api.tabs.onUpdated?.addListener((tabId, changeInfo) => {
    if (changeInfo.title) {
      const meta = tabMeta.get(tabId);
      if (meta) meta.title = changeInfo.title;
      else tabMeta.set(tabId, { url: '', title: changeInfo.title });
    }
  });

  api.tabs.onRemoved.addListener((tabId) => {
    tabs.delete(tabId);
    detectedTabs.delete(tabId);
    tabEmbedUrls.delete(tabId);
    tabMseStatus.delete(tabId);
    tabMeta.delete(tabId);
    tabFrameOrigins.delete(tabId);
    pages.delete(tabId);
    resetTabDetectionState(tabId);
    for (const [origin, entry] of originOwners) {
      if (entry.tabId === tabId) originOwners.delete(origin);
    }
    scheduleSwMetaPersist();
    session?.remove([keyFor(tabId), detectedKeyFor(tabId)]).catch(() => {});
  });
}
