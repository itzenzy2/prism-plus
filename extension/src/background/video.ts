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
  looseUrlKey,
  youtubeQualityLadder,
  youtubeVideoId,
} from '../shared/moss';
import type { DownloadRequest, VideoRequest, VideoStream } from '../shared/protocol';
import { isExcluded, isVideoSite, locksAccount } from '../shared/rules';
import { variantOptions } from '../shared/variants';
import { actionTimeout, cookieHeaderFor, tabInfo, userAgent } from './context';
import { native } from './native';
import { getTabDetected, getTabMedia, refreshTabYouTube } from './sniffer';
import { getState } from './state';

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
    return match.dash.video.map((rep, idx) => {
      const q = rep.height ? `${rep.height}p` : rep.bandwidth ? `${Math.round(rep.bandwidth / 1000)} kbps` : 'Stream';
      const estBytes = rep.bandwidth && duration ? Math.round((rep.bandwidth * duration) / 8) : undefined;
      const parts = ['DASH', rep.bandwidth ? `${Math.round(rep.bandwidth / 1000)} kbps` : '', estBytes ? `~${humanSize(estBytes)}` : ''].filter(Boolean);
      return {
        id: `${base.id}:d${idx}`,
        label: q,
        detail: parts.join(' · '),
        group,
        stream: {
          ...stream,
          quality: q,
          variantIndex: idx,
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
      return expanded.map((opt) => {
        const v = reply.variants?.find((x) => x.index === opt.stream?.variantIndex);
        const estSize = v?.bandwidth && duration ? Math.round((v.bandwidth * duration) / 8) : undefined;
        return {
          ...opt,
          ...(duration ? { duration } : {}),
          ...(estSize ? { estimatedSize: true, stream: opt.stream ? { ...opt.stream, size: estSize } : undefined, detail: `${opt.detail ?? ''} · ~${humanSize(estSize)}` } : {}),
          ...(match?.drm ? { drm: true, drmReason: match.drmReason } : {}),
        };
      });
    }
  } catch {
    // Timeout, an older app without probeStream, or a manifest the app declined (live, DRM).
  }
  return (match && mossFallbackOptions(m, group, match)) ?? [base];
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
      let detected = tab?.id !== undefined && typeof getTabDetected === 'function' ? await getTabDetected(tab.id) : [];
      let card = detected.find((d) => d.youtube && youtubeVideoId(d.url) === ytId);
      if (tab?.id !== undefined && !card?.qualityHeights?.length && typeof refreshTabYouTube === 'function') {
        await refreshTabYouTube(tab.id, pageUrl, false);
        detected = await getTabDetected(tab.id);
        card = detected.find((d) => d.youtube && youtubeVideoId(d.url) === ytId);
      }
      const ceiling = card?.qualityHeights?.length ? Math.max(...card.qualityHeights) : card?.height;
      const ladder = youtubeQualityLadder(ceiling);
      const videoOpts: VideoOption[] = ladder.map((h) => ({
        id: `yt:v${h}p`,
        label: `${h}p`,
        detail: card?.portrait ? 'MP4 · Portrait' : 'MP4',
        group: 'video',
        formatId: `v${h}p`,
        maxHeight: h,
        ...(typeof card?.portrait === 'boolean' ? { portrait: card.portrait } : {}),
        ...(card?.duration ? { duration: card.duration } : {}),
      }));
      const audioOpts: VideoOption[] = [
        {
          id: 'yt:a-m4a',
          label: 'Audio · M4A',
          detail: 'M4A',
          group: 'audio',
          formatId: 'a-m4a',
          audioOnly: true,
          ...(card?.duration ? { duration: card.duration } : {}),
        },
        {
          id: 'yt:a-mp3',
          label: 'Audio · MP3',
          detail: 'MP3',
          group: 'audio',
          formatId: 'a-mp3',
          audioOnly: true,
          ...(card?.duration ? { duration: card.duration } : {}),
        },
      ];
      const title = card?.title || msg.title;
      return {
        source: 'probe',
        pageUrl,
        ...(title ? { title } : {}),
        options: [...videoOpts, ...audioOpts],
      };
    }

    // Feeds and profiles of sites that read single posts only (LinkedIn, Instagram) are refused by
    // the app at once (`not_a_video_page`), without running yt-dlp.
    try {
      const reply = await native.request(
        { type: 'probeVideo', pageUrl, cookies: await cookieHeaderFor(pageUrl, !!tab?.incognito), userAgent: userAgent() },
        { timeoutMs: 60_000 },
      );
      const options: VideoOption[] = (reply.formats ?? []).map((f) => ({
        id: `fmt:${f.id}`,
        label: f.label,
        group: f.kind === 'audio' ? 'audio' : 'video',
        formatId: f.id,
        ...(f.note ? { detail: f.note } : {}),
      }));
      if (options.length) return { source: 'probe', pageUrl, ...(reply.title ? { title: reply.title } : {}), options };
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
    const reply = await native.request(dlReq, { timeoutMs: actionTimeout() });
    if (reply.accepted === false) throw new Error(t('videoDeclined'));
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
        ...(option.maxHeight !== undefined ? { maxHeight: option.maxHeight } : {}),
        ...(option.portrait !== undefined ? { portrait: option.portrait } : {}),
        ...(option.audioOnly !== undefined ? { audioOnly: option.audioOnly } : {}),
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

  // 1) YouTube
  if (group.primary.youtube) {
    const audioOnly = overrides?.audioOnly ?? option.role === 'audio';
    const formatId = audioOnly ? 'a-m4a' : option.height ? `v${option.height}p` : 'best';
    const msg: VideoRequest = {
      type: 'video',
      pageUrl,
      title,
      formatId,
      formatLabel: audioOnly ? 'Audio · M4A' : option.height ? `${option.height}p` : 'Best',
      streams: [],
      cookies: await cookieHeaderFor(pageUrl, incognito),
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

  // 3) HLS / DASH / Direct / Audio
  const audioOnly = overrides?.audioOnly ?? option.role === 'audio';
  const kind: VideoStream['kind'] =
    group.bucket === 'hls' ? 'hls' : group.bucket === 'dash' ? 'dash' : 'direct';
  const hasSeparateHlsAudio = group.bucket === 'hls' && Boolean(group.primary.hls?.audio.length);
  const streamUrl =
    kind === 'dash'
      ? group.primary.url
      : hasSeparateHlsAudio && option.role === 'video'
        ? group.primary.url
        : option.url || group.primary.url;

  const quality = option.height ? `${option.height}p` : option.label;
  let variantIndex: number | undefined;
  if (kind === 'dash' && option.repId && group.primary.dash?.video.length) {
    const idx = group.primary.dash.video.findIndex((r) => r.id === option.repId);
    if (idx >= 0) variantIndex = idx;
  }

  const stream: VideoStream = {
    url: streamUrl,
    kind,
    ...(group.primary.contentType ? { mime: group.primary.contentType.split(';')[0]!.trim() } : {}),
    ...(option.size ? { size: option.size } : {}),
    ...(quality ? { quality } : {}),
    ...(group.primary.headers ? { headers: group.primary.headers } : {}),
    ...(variantIndex !== undefined ? { variantIndex } : {}),
  };

  if (overrides?.directFallback && kind === 'direct') {
    await api.downloads.download({ url: stream.url });
    return;
  }

  const msg: VideoRequest = {
    type: 'video',
    pageUrl,
    title,
    streams: [stream],
    cookies: await cookieHeaderFor(stream.url, incognito),
    userAgent: userAgent(),
    incognito,
    ...(option.height && !audioOnly ? { maxHeight: option.height } : {}),
    ...(audioOnly ? { audioOnly: true } : {}),
  };
  try {
    const reply = await native.request(msg, { timeoutMs: actionTimeout() });
    if (reply.accepted === false) throw new Error(t('videoDeclined'));
  } catch (err) {
    if (kind === 'direct' && isOfflineError(err)) {
      await api.downloads.download({ url: stream.url });
      return;
    }
    throw err;
  }
}
