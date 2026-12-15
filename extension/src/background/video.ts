/** Floating video button + popup media/group actions. */
import { api } from '../shared/api';
import type { NativeError } from '../shared/correlator';
import { t } from '../shared/i18n';
import { type ElementSource, type MediaItem, elementMedia, humanSize, mediaDetail, mediaKey, mediaLabel, visibleMedia } from '../shared/media';
import type { VideoOption, VideoOptionsResult } from '../shared/messages';
import {
  type DetectedMedia,
  type MediaGroup,
  type MediaOption,
  type ProbedVideoFormat,
  canonicalYouTubeUrl,
  extensionOf,
  hostOf,
  looseUrlKey,
  youtubeQualityLadder,
  youtubeVideoId,
} from '../shared/moss';
import type { DownloadRequest, VideoFormat, VideoRequest, VideoStream } from '../shared/protocol';
import { isExcluded, isVideoSite, locksAccount } from '../shared/rules';
import { DEFAULT_FILENAME_TEMPLATE, applyFilenameTemplate } from '../shared/settings';
import { variantOptions } from '../shared/variants';
import { actionTimeout, cookieHeaderFor, tabInfo, userAgent } from './context';
import { native } from './native';
import {
  getTabDetected,
  getTabEmbedUrls,
  getTabMedia,
  refreshTabYouTube,
  setTabYouTubeProbedFormats,
  upsertProbedSiteDetection,
} from './sniffer';
import { getConnection, getState } from './state';

export function streamOf(m: MediaItem): VideoStream {
  return {
    url: m.url,
    kind: m.streamKind,
    ...(m.mime ? { mime: m.mime } : {}),
    ...(m.size ? { size: m.size } : {}),
    ...(m.quality ? { quality: m.quality } : {}),
    ...(m.headers ? { headers: m.headers } : {}),
  };
}

const rank = (m: MediaItem) => (m.kind === 'hls' || m.kind === 'dash' ? 0 : m.kind === 'video' ? 1 : 2);

const option = (m: MediaItem, group: VideoOption['group']): VideoOption => ({
  id: `s:${m.key}`,
  label: mediaLabel(m),
  detail: mediaDetail(m),
  group,
  stream: streamOf(m),
});

/** At most this many manifests are read for their qualities per menu, each for at most this long:
 *  the menu waits for them, and a slow or failing one keeps its single entry. */
const EXPAND_MAX = 4;
const EXPAND_TIMEOUT_MS = 3000;
const YT_PROBE_TTL_MS = 10 * 60_000;
const YT_PROBE_MAX_ENTRIES = 16;

interface CachedYouTubeProbe {
  at: number;
  title?: string;
  thumbnail?: string;
  duration?: number;
  formats: ProbedVideoFormat[];
  options: VideoOption[];
}

const ytProbeCache = new Map<string, CachedYouTubeProbe>();
const ytProbeInFlight = new Map<string, Promise<CachedYouTubeProbe | null>>();

/** Returns true if a native `probeVideo` request is currently in flight for `tabUrl` or any embedded frame on `tabId`. */
export function isTabProbing(tabId: number, tabUrl?: string): boolean {
  if (tabUrl && /^https?:/i.test(tabUrl)) {
    const ytId = youtubeVideoId(tabUrl);
    const canonical = ytId ? (canonicalYouTubeUrl(tabUrl) ?? tabUrl) : tabUrl.split('#')[0]!;
    if (ytProbeInFlight.has(canonical)) return true;
  }
  if (tabId >= 0) {
    for (const embedUrl of getTabEmbedUrls(tabId)) {
      const ytId = youtubeVideoId(embedUrl);
      const canonical = ytId ? (canonicalYouTubeUrl(embedUrl) ?? embedUrl) : embedUrl.split('#')[0]!;
      if (ytProbeInFlight.has(canonical)) return true;
    }
  }
  return false;
}

function parseHumanBytes(text?: string): number | undefined {
  if (!text) return undefined;
  const m = /~?\s*(\d+(?:\.\d+)?)\s*(B|KB|KiB|MB|MiB|GB|GiB|TB)\b/i.exec(text);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return undefined;
  const unit = m[2]!.toUpperCase();
  const mult =
    unit === 'B'
      ? 1
      : unit === 'KB' || unit === 'KIB'
        ? 1024
        : unit === 'MB' || unit === 'MIB'
          ? 1024 ** 2
          : unit === 'GB' || unit === 'GIB'
            ? 1024 ** 3
            : 1024 ** 4;
  return Math.round(val * mult);
}

function toProbedFormat(f: VideoFormat): ProbedVideoFormat {
  const heightMatch = /(\d{3,4})p(?:(\d+))?/i.exec(f.label);
  const height = heightMatch ? Number(heightMatch[1]) : undefined;
  const fps = heightMatch?.[2] ? Number(heightMatch[2]) : undefined;
  const hdr = /\bHDR\b/i.test(f.label);
  const codecMatch = /\b(H\.264|AV1|VP9|HEVC|H\.265|AAC|Opus|MP3|FLAC|WAV)\b/i.exec(f.label);
  const size = parseHumanBytes(f.note);
  return {
    id: f.id,
    label: f.label,
    ...(f.note ? { note: f.note } : {}),
    kind: f.kind === 'audio' ? 'audio' : 'video',
    ...(height ? { height } : {}),
    ...(fps ? { fps } : {}),
    ...(hdr ? { hdr: true } : {}),
    ...(codecMatch ? { codecs: codecMatch[1] } : {}),
    ...(size ? { size, estimatedSize: f.note?.includes('~') ?? true } : {}),
  };
}

function getFreshYouTubeProbe(canonical: string): CachedYouTubeProbe | undefined {
  const hit = ytProbeCache.get(canonical);
  if (!hit) return undefined;
  if (Date.now() - hit.at >= YT_PROBE_TTL_MS) {
    ytProbeCache.delete(canonical);
    return undefined;
  }
  return hit;
}

function setCachedYouTubeProbe(canonical: string, entry: CachedYouTubeProbe): void {
  ytProbeCache.set(canonical, entry);
  if (ytProbeCache.size > YT_PROBE_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestAt = Infinity;
    for (const [k, v] of ytProbeCache) {
      if (v.at < oldestAt) {
        oldestAt = v.at;
        oldestKey = k;
      }
    }
    if (oldestKey) ytProbeCache.delete(oldestKey);
  }
}

/**
 * Warms Prism Plus's `state.video_probes` cache in the background for ANY supported `videoSites` page
 * (YouTube, Vimeo, TikTok, Twitch, X/Twitter, Reddit, Dailymotion, Bilibili, Rumble, Kick, SoundCloud, etc.),
 * deduplicated per canonical URL with a 10-minute TTL, and shares exact formats with BOTH the popup and floating button.
 */
export async function warmSiteVideoProbe(
  pageUrl: string,
  tab: chrome.tabs.Tab | undefined,
): Promise<CachedYouTubeProbe | null> {
  if (!pageUrl || !/^https?:/i.test(pageUrl)) return null;
  const ytId = youtubeVideoId(pageUrl);
  const canonical = ytId ? (canonicalYouTubeUrl(pageUrl) ?? pageUrl) : pageUrl.split('#')[0]!;

  const st = await getState();
  if (isExcluded([pageUrl, canonical, tab?.url], st.settings.excludedSites)) return null;
  if (!ytId && !isVideoSite(canonical, st.settings.videoSites)) return null;
  // Never probe account-locking sites (Instagram/Hotstar) automatically in the background.
  if (!ytId && locksAccount(canonical, tab?.url)) return null;

  const conn = getConnection();
  if (conn.state === 'host_missing' || conn.state === 'app_down') return null;

  const hit = getFreshYouTubeProbe(canonical);
  if (hit) {
    if (tab?.id !== undefined && tab.id >= 0) {
      if (ytId) {
        void setTabYouTubeProbedFormats(tab.id, ytId, hit.formats, hit.title);
      } else if (typeof upsertProbedSiteDetection === 'function') {
        void upsertProbedSiteDetection(tab.id, canonical, hit.formats, {
          title: hit.title,
          thumbnail: hit.thumbnail,
          duration: hit.duration,
        });
      }
    }
    return hit;
  }

  let inFlight = ytProbeInFlight.get(canonical);
  if (!inFlight) {
    inFlight = (async (): Promise<CachedYouTubeProbe | null> => {
      try {
        const reply = await native.request(
          {
            type: 'probeVideo',
            pageUrl: canonical,
            cookies: await cookieHeaderFor(canonical, !!tab?.incognito),
            userAgent: userAgent(),
          },
          { noLaunch: true, timeoutMs: 60_000 },
        );
        const rawFormats = reply.formats ?? [];
        if (!rawFormats.length) return null;
        const formats = rawFormats.map(toProbedFormat);
        const options: VideoOption[] = rawFormats.map((f) => ({
          id: `fmt:${f.id}`,
          label: f.label,
          group: f.kind === 'audio' ? 'audio' : 'video',
          formatId: f.id,
          ...(f.note ? { detail: f.note } : {}),
        }));
        const entry: CachedYouTubeProbe = {
          at: Date.now(),
          ...(reply.title ? { title: reply.title } : {}),
          ...(reply.thumbnail ? { thumbnail: reply.thumbnail } : {}),
          ...(reply.duration ? { duration: reply.duration } : {}),
          formats,
          options,
        };
        setCachedYouTubeProbe(canonical, entry);
        if (tab?.id !== undefined && tab.id >= 0) {
          if (ytId) {
            await setTabYouTubeProbedFormats(tab.id, ytId, formats, reply.title);
          } else if (typeof upsertProbedSiteDetection === 'function') {
            await upsertProbedSiteDetection(tab.id, canonical, formats, {
              title: reply.title,
              thumbnail: reply.thumbnail,
              duration: reply.duration,
            });
          }
          api.tabs.sendMessage(tab.id, { kind: 'videoOptionsReady', pageUrl: canonical }).catch(() => {});
        }
        return entry;
      } catch {
        return null;
      } finally {
        ytProbeInFlight.delete(canonical);
        if (tab?.id !== undefined && tab.id >= 0) {
          api.runtime?.sendMessage?.({ kind: 'mediaChanged', tabId: tab.id })?.catch?.(() => {});
        }
      }
    })();
    ytProbeInFlight.set(canonical, inFlight);
  }
  return inFlight;
}

export async function warmYouTubeProbe(
  pageUrl: string,
  tab: chrome.tabs.Tab | undefined,
): Promise<CachedYouTubeProbe | null> {
  if (!youtubeVideoId(pageUrl)) return null;
  return warmSiteVideoProbe(pageUrl, tab);
}

/** Clears cached video probe results (used by tests or tab clears). */
export function clearYouTubeProbeCache(pageUrl?: string): void {
  if (!pageUrl) {
    ytProbeCache.clear();
    return;
  }
  const canonical = canonicalYouTubeUrl(pageUrl);
  if (canonical) ytProbeCache.delete(canonical);
  ytProbeCache.delete(pageUrl.split('#')[0]!);
}

function isOfflineError(err: unknown): boolean {
  const code = (err as { code?: string } | undefined)?.code;
  return (
    code === 'app_not_running' ||
    code === 'app_unreachable' ||
    code === 'host_missing' ||
    code === 'host_forbidden' ||
    code === 'timeout' ||
    code === 'disconnected'
  );
}

function enrichFromDetected(opt: VideoOption, match: DetectedMedia | undefined, item?: MediaItem): VideoOption {
  if (!match) return opt;
  const enriched: VideoOption = { ...opt };
  if (match.duration && !enriched.duration) enriched.duration = match.duration;
  if (match.drm) {
    enriched.drm = true;
    if (match.drmReason) enriched.drmReason = match.drmReason;
  }
  if (item && match.kind === 'direct') {
    const quality = item.quality ?? (match.height ? `${match.height}p` : undefined);
    const size = item.size ?? match.size;
    if ((quality && !item.quality) || (size && !item.size)) {
      enriched.label = mediaLabel({ ...item, ...(quality ? { quality } : {}), ...(size ? { size } : {}) });
      if (enriched.stream) {
        enriched.stream = { ...enriched.stream, ...(quality ? { quality } : {}), ...(size ? { size } : {}) };
      }
    }
  }
  return enriched;
}

function mossFallbackOptions(m: MediaItem, group: VideoOption['group'], match: DetectedMedia): VideoOption[] | null {
  const base = option(m, group);
  const stream = base.stream;
  if (!stream) return null;

  if (m.kind === 'hls' && match.hls?.variants.length) {
    const duration = match.duration ?? match.hls.duration;
    const audioBitrate = match.hls.audio.length ? 128_000 : 0;
    const videoOpts: VideoOption[] = match.hls.variants.map((v, idx) => {
      const q = v.height ? `${v.height}p` : v.bandwidth ? `${Math.round(v.bandwidth / 1000)} kbps` : 'Stream';
      const estBytes = v.bandwidth && duration ? Math.round(((v.bandwidth + audioBitrate) * duration) / 8) : undefined;
      const parts = ['HLS', v.bandwidth ? `${Math.round(v.bandwidth / 1000)} kbps` : '', estBytes ? `~${humanSize(estBytes)}` : ''].filter(Boolean);
      return {
        id: `${base.id}:m${idx}`,
        label: v.fps && v.fps > 30 && v.height ? `${q}${Math.round(v.fps)}` : q,
        detail: parts.join(' · '),
        group,
        stream: {
          ...stream,
          url: match.hls?.audio.length ? stream.url : v.url,
          quality: q,
          ...(match.hls?.audio.length ? { variantIndex: v.rawIndex ?? idx } : {}),
          ...(estBytes ? { size: estBytes } : {}),
        },
        ...(v.height ? { maxHeight: v.height } : {}),
        ...(estBytes ? { estimatedSize: true } : {}),
        ...(duration ? { duration } : {}),
        ...(match.drm ? { drm: true, drmReason: match.drmReason } : {}),
      };
    });
    for (const sub of match.hls.subtitles) {
      if (!sub.url) continue;
      videoOpts.push({
        id: `${base.id}:sub:${sub.url}`,
        label: `Subtitles · ${sub.name || sub.lang || 'Track'}`,
        detail: 'HLS Subtitles',
        group,
        subtitleUrl: sub.url,
      });
    }
    return videoOpts;
  }

  if (m.kind === 'dash' && match.dash?.video.length) {
    const duration = match.duration ?? match.dash.duration;
    const audioBitrate = match.dash.audio[0]?.bandwidth ?? (match.dash.audio.length ? 128_000 : 0);
    return match.dash.video.map((rep, idx) => {
      const q = rep.height ? `${rep.height}p` : rep.bandwidth ? `${Math.round(rep.bandwidth / 1000)} kbps` : 'Stream';
      const estBytes = rep.bandwidth && duration ? Math.round(((rep.bandwidth + audioBitrate) * duration) / 8) : undefined;
      const parts = ['DASH', rep.bandwidth ? `${Math.round(rep.bandwidth / 1000)} kbps` : '', estBytes ? `~${humanSize(estBytes)}` : ''].filter(Boolean);
      return {
        id: `${base.id}:d${idx}`,
        label: q,
        detail: parts.join(' · '),
        group,
        stream: {
          ...stream,
          quality: q,
          variantIndex: rep.rawIndex ?? idx,
          ...(estBytes ? { size: estBytes } : {}),
        },
        ...(rep.height ? { maxHeight: rep.height } : {}),
        ...(estBytes ? { estimatedSize: true } : {}),
        ...(duration ? { duration } : {}),
        ...(match.drm ? { drm: true, drmReason: match.drmReason } : {}),
      };
    });
  }

  return null;
}

/**
 * When a browser extension (e.g. Twitch 2K Quality Unlocker) unlocks higher resolutions in the
 * browser's HLS/DASH manifest than local `yt-dlp` `probeVideo` sees, merge those unlocked higher
 * quality stream options right at the top of the floating video button menu.
 */
async function mergeHigherResSniffedOptions(
  tabId: number | undefined,
  pageUrl: string,
  probedOptions: VideoOption[],
): Promise<VideoOption[]> {
  if (tabId === undefined || tabId < 0 || typeof getTabDetected !== 'function') return probedOptions;
  const detected = await getTabDetected(tabId);
  if (!detected.length) return probedOptions;
  const probedMaxH = probedOptions.reduce((max, o) => {
    const h = o.maxHeight ?? Number(/(\d{3,4})p/i.exec(o.label)?.[1] ?? 0);
    return Math.max(max, Number.isFinite(h) ? h : 0);
  }, 0);
  const unlocked = detected
    .filter(
      (d) =>
        (d.kind === 'hls' || d.kind === 'dash') &&
        d.supported !== false &&
        !d.drm &&
        ((d.hls?.variants.length ?? 0) > 0 || (d.dash?.video.length ?? 0) > 0),
    )
    .map((d) => {
      const maxH =
        d.kind === 'hls'
          ? Math.max(0, ...(d.hls?.variants.map((v) => v.height ?? 0) ?? []))
          : Math.max(0, ...(d.dash?.video.map((v) => v.height ?? 0) ?? []));
      return { d, maxH };
    })
    .filter((x) => x.maxH > probedMaxH)
    .sort((a, b) => b.maxH - a.maxH)[0];
  if (!unlocked) return probedOptions;
  const syntheticItem: MediaItem = {
    key: mediaKey(unlocked.d.url),
    url: unlocked.d.url,
    kind: unlocked.d.kind === 'dash' ? 'dash' : 'hls',
    streamKind: unlocked.d.kind === 'dash' ? 'dash' : 'hls',
    name: unlocked.d.title || 'Stream',
    ts: unlocked.d.lastSeenAt,
    frameUrl: pageUrl,
    ...(unlocked.d.headers ? { headers: unlocked.d.headers } : {}),
  };
  const sniffedOpts = mossFallbackOptions(syntheticItem, 'video', unlocked.d) ?? [];
  const higherOnly = sniffedOpts.filter((o) => o.group === 'video' && (o.maxHeight ?? 0) > probedMaxH);
  return higherOnly.length ? [...higherOnly, ...probedOptions] : probedOptions;
}

/**
 * A sniffed HLS/DASH manifest is one request, but it can declare several qualities, of which the
 * player fetches one. The app reads the manifest and the menu lists them all; on failure we fall
 * back to Moss's parsed variants if available, else the single stream entry.
 */
async function expandStream(
  m: MediaItem,
  group: VideoOption['group'],
  pageUrl: string,
  incognito: boolean,
  match: DetectedMedia | undefined,
): Promise<VideoOption[]> {
  const base = enrichFromDetected(option(m, group), match, m);
  if (m.kind !== 'hls' && m.kind !== 'dash') return [base];
  // Use already-parsed manifest variants immediately when available (avoids redundant 3s probeStream RPC and preserves subtitles).
  const preParsed = match && mossFallbackOptions(m, group, match);
  if (preParsed?.length) return preParsed;
  try {
    const reply = await native.request(
      {
        type: 'probeStream',
        url: m.url,
        kind: m.kind,
        ...(m.headers ? { headers: m.headers } : {}),
        // Opening the menu is not picking this stream: as for a captured download, no SameSite=Strict
        // cookie unless the page that loaded the manifest is on the manifest's own host.
        cookies: await cookieHeaderFor(m.url, incognito, undefined, { initiator: m.frameUrl ?? m.headers?.Referer }),
        pageUrl,
        userAgent: userAgent(),
      },
      { timeoutMs: EXPAND_TIMEOUT_MS },
    );
    const expanded = variantOptions(base, m.kind, reply.variants ?? []);
    if (expanded) {
      const duration = match?.duration ?? match?.hls?.duration ?? match?.dash?.duration;
      const audioBitrate =
        m.kind === 'hls' && match?.hls?.audio.length
          ? 128_000
          : m.kind === 'dash'
            ? (match?.dash?.audio[0]?.bandwidth ?? (match?.dash?.audio.length ? 128_000 : 0))
            : 0;
      const out: VideoOption[] = expanded.map((opt) => {
        const v = reply.variants?.find((x) => x.index === opt.stream?.variantIndex);
        const estSize = v?.bandwidth && duration ? Math.round(((v.bandwidth + audioBitrate) * duration) / 8) : undefined;
        return {
          ...opt,
          ...(duration ? { duration } : {}),
          ...(estSize ? { estimatedSize: true, stream: opt.stream ? { ...opt.stream, size: estSize } : undefined, detail: `${opt.detail ?? ''} · ~${humanSize(estSize)}` } : {}),
          ...(match?.drm ? { drm: true, drmReason: match.drmReason } : {}),
        };
      });
      for (const sub of match?.hls?.subtitles ?? []) {
        if (!sub.url) continue;
        out.push({
          id: `${base.id}:sub:${sub.url}`,
          label: `Subtitles · ${sub.name || sub.lang || 'Track'}`,
          detail: 'HLS Subtitles',
          group,
          subtitleUrl: sub.url,
        });
      }
      return out;
    }
  } catch {
    // Timeout, an older app without probeStream, or a manifest the app declined (live, DRM).
  }
  return [base];
}

function noticeFor(err: NativeError): string {
  switch (err.code) {
    case 'host_missing':
    case 'host_forbidden':
      return t('videoIntegrationMissing');
    case 'app_not_running':
    case 'app_unreachable':
      return t('videoPrismNotRunning');
    case 'timeout':
      return t('videoProbeTimeout');
    case 'not_a_video_page':
      return err.message;
    default:
      // yt-dlp's own text is long and technical ("please report this issue…"): console only.
      console.debug('[prism] probeVideo failed:', err.message);
      if (/couldn't read the cookies/i.test(err.message)) {
        return t('videoCookiesFailed');
      }
      if (/sign in|log in|logged-in|login required|private/i.test(err.message)) {
        return t('videoLoginRequired');
      }
      // Prism 1.0.6+ already answers in plain words; older apps pass yt-dlp's text through.
      if (err.code === 'app_error' && !/yt-dlp/i.test(err.message) && err.message.length < 200) return err.message;
      return t('videoFormatsFailed');
  }
}

export async function videoOptions(
  msg: { pageUrl: string; title: string; sources?: ElementSource[]; postUrl?: string },
  tab: chrome.tabs.Tab | undefined,
): Promise<VideoOptionsResult> {
  const st = await getState();
  // "Never capture on these sites" covers the video button too: no yt-dlp, no manifests, no cookies.
  if (isExcluded([msg.pageUrl, msg.postUrl, tab?.url], st.settings.excludedSites)) {
    return { source: 'sniffed', options: [], notice: t('videoSiteExcluded') };
  }

  let notice: string | undefined;
  if (isVideoSite(msg.pageUrl, st.settings.videoSites) || isVideoSite(tab?.url, st.settings.videoSites)) {
    // On a feed / profile / listing the hovered post, not the page (which yt-dlp can't read or
    // reads as some other video).
    const pageUrl =
      msg.postUrl && isVideoSite(msg.postUrl, st.settings.videoSites)
        ? msg.postUrl
        : isVideoSite(msg.pageUrl, st.settings.videoSites)
          ? msg.pageUrl
          : tab!.url!;

    const ytId = youtubeVideoId(pageUrl);
    if (ytId) {
      const canonical = canonicalYouTubeUrl(pageUrl) ?? pageUrl;
      // 1) If Prism `probeVideo` is already warm, return its exact formats & sizes at 0 ms!
      const warm = getFreshYouTubeProbe(canonical);
      if (warm?.options.length) {
        return {
          source: 'probe',
          pageUrl: canonical,
          ...(warm.title || msg.title ? { title: warm.title || msg.title } : {}),
          options: warm.options,
          probing: false,
        };
      }

      // 2) Start warming `state.video_probes` in Prism Plus immediately so `VideoWindow` opens
      //    instantly (or joins the single in-flight probe via `probe_locks`).
      void warmYouTubeProbe(canonical, tab);

      // 3) Return instant 0 ms formats from `#movie_player.getPlayerResponse()` WITH real sizes,
      //    codecs, fps, HDR, and audio sizes (forcing refresh if rich formats aren't populated yet).
      let detected = tab?.id !== undefined && typeof getTabDetected === 'function' ? await getTabDetected(tab.id) : [];
      let card = detected.find((d) => d.youtube && youtubeVideoId(d.url) === ytId);
      if (tab?.id !== undefined && !card?.youtubeFormats?.length && typeof refreshTabYouTube === 'function') {
        await refreshTabYouTube(tab.id, canonical, true);
        detected = await getTabDetected(tab.id);
        card = detected.find((d) => d.youtube && youtubeVideoId(d.url) === ytId);
      }

      // Check again in case `warmYouTubeProbe` already resolved during refresh.
      const warmAfter = getFreshYouTubeProbe(canonical);
      if (warmAfter?.options.length) {
        return {
          source: 'probe',
          pageUrl: canonical,
          ...(warmAfter.title || card?.title || msg.title ? { title: warmAfter.title || card?.title || msg.title } : {}),
          options: warmAfter.options,
          probing: false,
        };
      }

      const ytFormats = card?.youtubeFormats ?? [];
      const videoOpts: VideoOption[] = ytFormats.length
        ? ytFormats.map((f, idx) => {
            const fpsTag = f.fps && f.fps >= 48 ? `${f.fps}` : '';
            const hdrTag = f.hdr ? '-hdr' : '';
            const formatId = `v${f.height}p${fpsTag}${hdrTag}`;
            const labelParts = [
              `${f.height}p${fpsTag}`,
              f.hdr ? 'HDR' : '',
              f.vcodec ?? '',
            ].filter(Boolean);
            const detailParts = [
              card?.portrait ? `${f.container ?? 'MP4'} · Portrait` : (f.container ?? 'MP4'),
              f.size ? `${f.estimatedSize ? '~' : ''}${humanSize(f.size)}` : '',
            ].filter(Boolean);
            return {
              id: `yt:${formatId}:${idx}`,
              label: labelParts.join(' · '),
              detail: detailParts.join(' · '),
              group: 'video',
              formatId,
              maxHeight: f.height,
              ...(typeof card?.portrait === 'boolean' ? { portrait: card.portrait } : {}),
              ...(f.size ? { estimatedSize: f.estimatedSize ?? true } : {}),
              ...(card?.duration ? { duration: card.duration } : {}),
            };
          })
        : youtubeQualityLadder(card?.qualityHeights?.length ? Math.max(...card.qualityHeights) : card?.height).map((h) => ({
            id: `yt:v${h}p`,
            label: `${h}p`,
            detail: card?.portrait ? 'MP4 · Portrait' : 'MP4',
            group: 'video',
            formatId: `v${h}p`,
            maxHeight: h,
            ...(typeof card?.portrait === 'boolean' ? { portrait: card.portrait } : {}),
            ...(card?.duration ? { duration: card.duration } : {}),
          }));

      const audio = card?.youtubeAudio;
      const m4aDetail = ['M4A', audio?.m4aSize ? `${audio.estimatedSize ? '~' : ''}${humanSize(audio.m4aSize)}` : ''].filter(Boolean).join(' · ');
      const mp3Detail = ['MP3', audio?.mp3EstSize ? `~${humanSize(audio.mp3EstSize)}` : ''].filter(Boolean).join(' · ');
      const audioOpts: VideoOption[] = [
        {
          id: 'yt:a-m4a',
          label: 'Audio · M4A',
          detail: m4aDetail,
          group: 'audio',
          formatId: 'a-m4a',
          audioOnly: true,
          ...(card?.duration ? { duration: card.duration } : {}),
        },
        {
          id: 'yt:a-mp3',
          label: 'Audio · MP3',
          detail: mp3Detail,
          group: 'audio',
          formatId: 'a-mp3',
          audioOnly: true,
          ...(card?.duration ? { duration: card.duration } : {}),
        },
      ];
      const title = card?.title || msg.title;
      return {
        source: 'probe',
        pageUrl: canonical,
        ...(title ? { title } : {}),
        options: [...videoOpts, ...audioOpts],
        probing: ytProbeInFlight.has(canonical),
      };
    }

    // Feeds and profiles of sites that read single posts only (LinkedIn, Instagram) are refused by
    // the app at once (`not_a_video_page`), without running yt-dlp.
    const cacheKey = pageUrl.split('#')[0]!;
    const warmSite = getFreshYouTubeProbe(cacheKey);
    if (warmSite?.options.length) {
      if (tab?.id !== undefined && tab.id >= 0 && typeof upsertProbedSiteDetection === 'function') {
        void upsertProbedSiteDetection(tab.id, cacheKey, warmSite.formats, {
          title: warmSite.title,
          thumbnail: warmSite.thumbnail,
          duration: warmSite.duration,
        });
      }
      const mergedOptions = await mergeHigherResSniffedOptions(tab?.id, pageUrl, warmSite.options);
      return { source: 'probe', pageUrl, ...(warmSite.title ? { title: warmSite.title } : {}), options: mergedOptions };
    }
    try {
      const reply = await native.request(
        { type: 'probeVideo', pageUrl, cookies: await cookieHeaderFor(pageUrl, !!tab?.incognito), userAgent: userAgent() },
        { timeoutMs: 60_000 },
      );
      const rawFormats = reply.formats ?? [];
      const options: VideoOption[] = rawFormats.map((f) => ({
        id: `fmt:${f.id}`,
        label: f.label,
        group: f.kind === 'audio' ? 'audio' : 'video',
        formatId: f.id,
        ...(f.note ? { detail: f.note } : {}),
      }));
      if (options.length) {
        const formats = rawFormats.map(toProbedFormat);
        setCachedYouTubeProbe(cacheKey, {
          at: Date.now(),
          ...(reply.title ? { title: reply.title } : {}),
          ...(reply.thumbnail ? { thumbnail: reply.thumbnail } : {}),
          ...(reply.duration ? { duration: reply.duration } : {}),
          formats,
          options,
        });
        if (tab?.id !== undefined && tab.id >= 0 && typeof upsertProbedSiteDetection === 'function') {
          void upsertProbedSiteDetection(tab.id, cacheKey, formats, {
            title: reply.title,
            thumbnail: reply.thumbnail,
            duration: reply.duration,
          });
        }
        const mergedOptions = await mergeHigherResSniffedOptions(tab?.id, pageUrl, options);
        return { source: 'probe', pageUrl, ...(reply.title ? { title: reply.title } : {}), options: mergedOptions };
      }
      notice = t('videoNoFormats');
    } catch (e) {
      notice = noticeFor(e as NativeError);
    }
  }

  const media = tab?.id !== undefined ? visibleMedia(await getTabMedia(tab.id)) : [];
  const detected = tab?.id !== undefined && typeof getTabDetected === 'function' ? await getTabDetected(tab.id) : [];
  const findDetected = (url: string) =>
    detected.find((d) => looseUrlKey(d.url) === looseUrlKey(url) || mediaKey(d.url) === mediaKey(url));

  // The hovered video first: on a feed the tab also holds other posts' and autoplaying ads'
  // streams, and the largest of those is rarely the one the user pointed at.
  const own = elementMedia(msg.sources ?? [], media, msg.pageUrl);
  const ownKeys = new Set(own.map((m) => m.key));
  const rest = media.filter((m) => !ownKeys.has(m.key)).sort((a, b) => rank(a) - rank(b) || (b.size ?? 0) - (a.size ?? 0));
  const incognito = !!tab?.incognito;
  let budget = EXPAND_MAX;
  const entries = (m: MediaItem, group: VideoOption['group']) => {
    const match = findDetected(m.url);
    return (m.kind === 'hls' || m.kind === 'dash') && !locksAccount(m.url, m.frameUrl, msg.pageUrl, tab?.url) && budget-- > 0
      ? expandStream(m, group, msg.pageUrl, incognito, match)
      : Promise.resolve([enrichFromDetected(option(m, group), match, m)]);
  };
  const expanded = await Promise.all([...own.map((m) => entries(m, 'element')), ...rest.map((m) => entries(m, 'stream'))]);
  const options = expanded.flat();
  return { source: 'sniffed', options, ...(notice ? { notice } : {}) };
}

export async function sendVideo(pageUrl: string, title: string, option: VideoOption, tab: chrome.tabs.Tab | undefined): Promise<void> {
  const incognito = !!tab?.incognito;
  if (option.subtitleUrl && !option.formatId && !option.stream) {
    const dlReq: DownloadRequest = {
      type: 'download',
      url: option.subtitleUrl,
      pageUrl,
      referrer: pageUrl,
      cookies: await cookieHeaderFor(option.subtitleUrl, incognito),
      userAgent: userAgent(),
      incognito,
      source: 'videoButton',
    };
    try {
      const reply = await native.request(dlReq, { timeoutMs: actionTimeout() });
      if (reply.accepted === false) throw new Error(t('videoDeclined'));
    } catch (err) {
      if (isOfflineError(err)) {
        await api.downloads.download({ url: option.subtitleUrl });
        return;
      }
      throw err;
    }
    return;
  }
  const msg: VideoRequest = option.formatId
    ? {
        type: 'video',
        pageUrl,
        title,
        formatId: option.formatId,
        formatLabel: option.label,
        streams: [],
        cookies: await cookieHeaderFor(pageUrl, incognito),
        userAgent: userAgent(),
        incognito,
        ...(option.maxHeight !== undefined ? { maxHeight: option.maxHeight } : {}),
        ...(option.portrait !== undefined ? { portrait: option.portrait } : {}),
        ...(option.audioOnly !== undefined ? { audioOnly: option.audioOnly } : {}),
        ...(option.subtitleUrl ? { subtitleUrl: option.subtitleUrl } : {}),
      }
    : {
        type: 'video',
        pageUrl,
        title,
        streams: option.stream ? [option.stream] : [],
        cookies: option.stream ? await cookieHeaderFor(option.stream.url, incognito) : '',
        userAgent: userAgent(),
        incognito,
        ...(!option.stream && option.maxHeight !== undefined ? { maxHeight: option.maxHeight } : {}),
        ...(!option.stream && option.portrait !== undefined ? { portrait: option.portrait } : {}),
        ...(!option.stream && option.audioOnly !== undefined ? { audioOnly: option.audioOnly } : {}),
        ...(option.subtitleUrl ? { subtitleUrl: option.subtitleUrl } : {}),
      };
  const reply = await native.request(msg, { timeoutMs: actionTimeout() });
  if (reply.accepted === false) throw new Error(t('videoDeclined'));
}

/** Popup "Download" on a sniffed media item. */
export async function downloadMedia(tabId: number, key: string): Promise<void> {
  const tab = await tabInfo(tabId);
  const m = (await getTabMedia(tabId)).find((x) => x.key === key);
  if (!m) throw new Error(t('mediaGone'));
  await sendVideo(tab?.url ?? m.frameUrl ?? '', tab?.title ?? m.name, { id: `s:${m.key}`, label: mediaLabel(m), group: 'stream', stream: streamOf(m) }, tab);
}

/**
 * Dispatches a Moss `MediaGroup` / `MediaOption` selection from the popup:
 * - YouTube: sends `VideoRequest` with `formatId`, `maxHeight`, `portrait`, `audioOnly`.
 * - Subtitles: sends `DownloadRequest` to Prism Plus, falling back to `chrome.downloads.download` if offline.
 * - HLS/DASH/direct media: sends `VideoRequest` with `streams` + cookies, falling back to `chrome.downloads.download`
 *   for direct files when Prism Plus is offline or `directFallback` is requested.
 */
export async function downloadGroupOption(
  tabId: number,
  tabUrl: string | undefined,
  option: MediaOption,
  group: MediaGroup,
  overrides?: { audioOnly?: boolean; directFallback?: boolean },
): Promise<void> {
  const st = await getState();
  const tab = await tabInfo(tabId);
  const incognito = !!tab?.incognito;
  const pageUrl = group.pageUrl || tabUrl || tab?.url || option.url || group.primary.url;
  const title = group.title || tab?.title || 'Video';

  if (isExcluded([pageUrl, option.url, group.primary.url], st.settings.excludedSites)) {
    throw new Error(t('videoSiteExcluded'));
  }

  const template = (st.settings.filenameTemplate ?? DEFAULT_FILENAME_TEMPLATE).trim();
  const resolveCustomFilename = (qualityStr: string | undefined, extStr: string): string | undefined => {
    if (!template || template === DEFAULT_FILENAME_TEMPLATE) return undefined;
    const rendered = applyFilenameTemplate(template, {
      title,
      quality: qualityStr,
      host: group.host || hostOf(pageUrl),
      ext: extStr,
    });
    return rendered || undefined;
  };

  // 1) YouTube & any Prism `probeVideo`-resolved site formats (Vimeo, TikTok, X, Reddit, Dailymotion, etc.)
  if (group.primary.youtube || (group.primary.probedFormats?.length && option.formatId)) {
    const rawTarget = group.primary.youtube
      ? (canonicalYouTubeUrl(group.primary.url) ?? canonicalYouTubeUrl(pageUrl) ?? pageUrl)
      : (group.primary.url || pageUrl);
    const audioOnly = overrides?.audioOnly ?? option.role === 'audio';
    const formatId = audioOnly
      ? (option.formatId && option.formatId.startsWith('a-') ? option.formatId : 'a-m4a')
      : (option.formatId ?? (option.height ? `v${option.height}p` : 'best'));
    const formatLabel = audioOnly
      ? (option.label ?? (formatId === 'a-mp3' ? 'Audio · MP3' : 'Audio · M4A'))
      : (option.label ?? (option.height ? `${option.height}p` : 'Best'));
    const qualityStr = audioOnly ? 'audio' : (option.height ? `${option.height}p` : option.label);
    const extStr = audioOnly ? (formatId === 'a-mp3' ? 'mp3' : 'm4a') : 'mp4';
    const filename = resolveCustomFilename(qualityStr, extStr);
    const msg: VideoRequest = {
      type: 'video',
      pageUrl: rawTarget,
      title,
      ...(filename ? { filename } : {}),
      formatId,
      formatLabel,
      streams: [],
      cookies: await cookieHeaderFor(rawTarget, incognito),
      userAgent: userAgent(),
      incognito,
      ...(option.height && !audioOnly ? { maxHeight: option.height } : {}),
      ...(typeof group.primary.portrait === 'boolean' ? { portrait: group.primary.portrait } : {}),
      ...(audioOnly ? { audioOnly: true } : {}),
    };
    const reply = await native.request(msg, { timeoutMs: actionTimeout() });
    if (reply.accepted === false) throw new Error(t('videoDeclined'));
    return;
  }

  // Reject unsupported placeholders (e.g. `blob:prism-mse:...`).
  if (!group.supported || group.primary.kind === 'blob' || (option.url ?? '').startsWith('blob:')) {
    throw new Error(group.unsupportedReason || 'This stream cannot be downloaded directly; use MSE Recorder or Download page with Prism Plus.');
  }

  // 2) Subtitles
  if (option.role === 'subtitles') {
    const subUrl = option.url || (group.primary.kind === 'subtitles' ? group.primary.url : undefined);
    if (!subUrl) throw new Error(t('mediaGone'));
    if (overrides?.directFallback) {
      await api.downloads.download({ url: subUrl });
      return;
    }
    const req: DownloadRequest = {
      type: 'download',
      url: subUrl,
      pageUrl,
      referrer: pageUrl,
      ...(group.primary.headers ? { headers: group.primary.headers } : {}),
      cookies: await cookieHeaderFor(subUrl, incognito),
      userAgent: userAgent(),
      incognito,
      source: 'popup',
    };
    try {
      const reply = await native.request(req, { timeoutMs: actionTimeout() });
      if (reply.accepted === false) throw new Error(t('videoDeclined'));
    } catch (err) {
      if (isOfflineError(err)) {
        await api.downloads.download({ url: subUrl });
        return;
      }
      throw err;
    }
    return;
  }

  // 3) HLS / DASH / Direct / Paired / Audio / Live
  const audioOnly = overrides?.audioOnly ?? option.role === 'audio';
  const kind: VideoStream['kind'] =
    group.bucket === 'hls' ? 'hls' : group.bucket === 'dash' ? 'dash' : 'direct';
  const hasSeparateHlsAudio = group.bucket === 'hls' && Boolean(group.primary.hls?.audio.length);
  const streamUrl =
    kind === 'dash'
      ? group.primary.url
      : kind === 'hls' && hasSeparateHlsAudio && option.role === 'video'
        ? group.primary.url
        : audioOnly && option.audioUrl && option.role !== 'audio'
          ? option.audioUrl
          : option.url || group.primary.url;

  const quality = option.height && !audioOnly ? `${option.height}p` : option.label;
  let variantIndex: number | undefined;
  if (!audioOnly) {
    if (kind === 'dash') {
      if (option.variantIndex !== undefined) {
        variantIndex = option.variantIndex;
      } else if (option.repId && group.primary.dash?.video.length) {
        const rep = group.primary.dash.video.find((r) => r.id === option.repId);
        if (rep?.rawIndex !== undefined) variantIndex = rep.rawIndex;
      }
    } else if (hasSeparateHlsAudio && option.role === 'video') {
      if (option.variantIndex !== undefined) {
        variantIndex = option.variantIndex;
      } else if (option.url && group.primary.hls?.variants.length) {
        const v = group.primary.hls.variants.find((x) => x.url === option.url);
        if (v?.rawIndex !== undefined) variantIndex = v.rawIndex;
      }
    }
  }

  const pairedAudioUrl =
    kind === 'direct' && !audioOnly && option.audioUrl && option.audioUrl !== streamUrl
      ? option.audioUrl
      : undefined;

  const stream: VideoStream = {
    url: streamUrl,
    kind,
    ...(group.primary.contentType ? { mime: group.primary.contentType.split(';')[0]!.trim() } : {}),
    ...(option.size ? { size: option.size } : {}),
    ...(quality ? { quality } : {}),
    ...(group.primary.headers ? { headers: group.primary.headers } : {}),
    ...(variantIndex !== undefined ? { variantIndex } : {}),
    ...(pairedAudioUrl ? { audioUrl: pairedAudioUrl } : {}),
    ...(audioOnly ? { role: 'audio' as const } : {}),
    ...(group.isLive ? { isLive: true } : {}),
  };

  const streams: VideoStream[] = [stream];
  if (pairedAudioUrl) {
    streams.push({
      url: pairedAudioUrl,
      kind: 'direct',
      role: 'audio',
      ...(group.primary.headers ? { headers: group.primary.headers } : {}),
    });
  }

  if (overrides?.directFallback && kind === 'direct') {
    await api.downloads.download({ url: stream.url });
    return;
  }

  const rawUrlExt = extensionOf(streamUrl);
  const containerExt = rawUrlExt && rawUrlExt !== 'm3u8' && rawUrlExt !== 'mpd' ? rawUrlExt : undefined;
  const guessedExt = audioOnly
    ? (containerExt === 'mp3' || containerExt === 'm4a' || containerExt === 'ogg' || containerExt === 'opus' || containerExt === 'webm'
        ? containerExt
        : 'm4a')
    : (containerExt || (group.primary.contentType?.includes('webm') ? 'webm' : 'mp4'));
  const filename = resolveCustomFilename(audioOnly ? 'audio' : quality, guessedExt);

  const msg: VideoRequest = {
    type: 'video',
    pageUrl,
    title,
    ...(filename ? { filename } : {}),
    streams,
    cookies: await cookieHeaderFor(stream.url, incognito),
    userAgent: userAgent(),
    incognito,
    ...(pageUrl && /^https?:/i.test(pageUrl) ? { referrer: pageUrl } : {}),
    ...(group.primary.headers ? { headers: group.primary.headers } : {}),
    ...(audioOnly ? { audioOnly: true } : {}),
    ...(!audioOnly && option.height && variantIndex === undefined ? { maxHeight: option.height } : {}),
    ...(group.isLive ? { isLive: true } : {}),
  };
  try {
    const reply = await native.request(msg, { timeoutMs: actionTimeout() });
    if (reply.accepted === false) throw new Error(t('videoDeclined'));
  } catch (err) {
    if (kind === 'direct' && !pairedAudioUrl && !audioOnly && isOfflineError(err)) {
      await api.downloads.download({ url: stream.url });
      return;
    }
    throw err;
  }
}

/** Dispatches multiple selected media groups to Prism Plus sequentially so none collide. */
export async function downloadGroupsBulk(
  tabId: number,
  tabUrl: string | undefined,
  items: Array<{ group: MediaGroup; option: MediaOption }>,
): Promise<{ ok: boolean; count: number; failed: number; error?: string }> {
  let count = 0;
  let failed = 0;
  let lastError: string | undefined;
  for (const item of items) {
    try {
      await downloadGroupOption(tabId, tabUrl, item.option, item.group);
      count++;
    } catch (err) {
      failed++;
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return { ok: count > 0, count, failed, ...(lastError && count === 0 ? { error: lastError } : {}) };
}

/** Sends any page URL directly to Prism Plus's yt-dlp VideoWindow (restores Moss nativePageDownload). */
export async function downloadPageWithPrism(
  tabId: number | undefined,
  pageUrl: string,
  title?: string,
): Promise<void> {
  const st = await getState();
  const tab = tabId !== undefined && tabId >= 0 ? await tabInfo(tabId) : undefined;
  const targetUrl = canonicalYouTubeUrl(pageUrl) ?? pageUrl;
  if (isExcluded([pageUrl, targetUrl, tab?.url], st.settings.excludedSites)) {
    throw new Error(t('videoSiteExcluded'));
  }
  const incognito = !!tab?.incognito;
  const msg: VideoRequest = {
    type: 'video',
    pageUrl: targetUrl,
    title: title || tab?.title || 'Video',
    streams: [],
    cookies: await cookieHeaderFor(targetUrl, incognito),
    userAgent: userAgent(),
    incognito,
  };
  const reply = await native.request(msg, { timeoutMs: actionTimeout() });
  if (reply.accepted === false) throw new Error(t('videoDeclined'));
}
