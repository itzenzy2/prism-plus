/**
 * Pure URL/Content-Type classification, deduplication, multi-variant grouping,
 * noise scoring, filtering, and presentation formatters.
 */

import type {
  DetectedMedia,
  FilterState,
  FilterType,
  GroupBucket,
  MediaGroup,
  MediaKind,
  MediaOption,
} from './types';
import { YOUTUBE_UNKNOWN_HEIGHT_CEILING, isYouTubeUrl, sameMediaPage, youtubeQualityLadder } from './youtube';

/* ---------------------------- Classification ---------------------------- */

export interface UrlClassification {
  kind?: MediaKind;
  isManifest?: 'hls' | 'dash';
  isSegment: boolean;
  ext: string;
}

const DIRECT_VIDEO_EXT = new Set([
  'mp4',
  'm4v',
  'webm',
  'mkv',
  'mov',
  'avi',
  'flv',
  'wmv',
  'ogv',
  '3gp',
  'mpg',
  'mpeg',
  'm2ts',
]);
const AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'oga', 'ogg', 'opus', 'wav', 'flac', 'weba', 'wma']);
const SUBTITLE_EXT = new Set(['vtt', 'srt', 'ass', 'ssa', 'ttml', 'dfxp']);
const SEGMENT_EXT = new Set(['ts', 'm4s', 'cmfv', 'cmfa', 'cmft']);
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'ico', 'avif', 'bmp']);

export function extensionOf(url: string): string {
  try {
    const path = new URL(url, 'https://example.invalid').pathname;
    const last = path.split('/').pop() ?? '';
    const dot = last.lastIndexOf('.');
    if (dot < 0 || dot === last.length - 1) return '';
    return last.slice(dot + 1).toLowerCase();
  } catch {
    return '';
  }
}

export function isHttpsUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function classifyContentType(contentType?: string | null): MediaKind | undefined {
  if (!contentType) return undefined;
  const ct = (contentType.split(';')[0] ?? '').trim().toLowerCase();
  if (!ct) return undefined;
  if (
    ct.includes('mpegurl') ||
    ct === 'application/vnd.apple.mpegurl' ||
    ct === 'audio/mpegurl' ||
    ct === 'audio/x-mpegurl'
  ) {
    return 'hls';
  }
  if (ct === 'application/dash+xml' || ct === 'video/vnd.mpeg.dash.mpd') return 'dash';
  if (ct === 'video/mp2t' || ct === 'video/iso.segment') return undefined; // segment, not a file
  if (ct.startsWith('video/')) return 'direct';
  if (ct.startsWith('audio/')) return 'audio';
  if (ct === 'text/vtt' || ct === 'application/x-subrip' || ct === 'text/srt') return 'subtitles';
  return undefined;
}

const NON_MEDIA_CT_RE = /^(?:text\/(?:html|css|javascript|ecmascript)|application\/(?:xhtml\+xml|json|javascript|ecmascript|pdf|zip|octet-stream)|image\/|font\/)/i;

export function classifyUrl(url: string, contentType?: string | null): UrlClassification {
  const ext = extensionOf(url);
  const fromCt = classifyContentType(contentType);
  const rawCt = (contentType?.split(';')[0] ?? '').trim().toLowerCase();
  const nonMediaHtml = Boolean(rawCt && NON_MEDIA_CT_RE.test(rawCt) && rawCt !== 'application/octet-stream');

  if (ext === 'm3u8' || fromCt === 'hls') {
    if (rawCt === 'text/html' || rawCt === 'application/xhtml+xml') return { isSegment: false, ext };
    return { kind: 'hls', isManifest: 'hls', isSegment: false, ext };
  }
  if (ext === 'mpd' || fromCt === 'dash') {
    if (rawCt === 'text/html' || rawCt === 'application/xhtml+xml') return { isSegment: false, ext };
    return { kind: 'dash', isManifest: 'dash', isSegment: false, ext };
  }
  if (SUBTITLE_EXT.has(ext)) {
    if (nonMediaHtml) return { isSegment: false, ext };
    // Subtitle segments inside a subtitles playlist are handled by the parser.
    return { kind: 'subtitles', isSegment: false, ext };
  }
  if (fromCt === 'subtitles') {
    return { kind: 'subtitles', isSegment: false, ext };
  }
  if (SEGMENT_EXT.has(ext) || rawCt.startsWith('video/mp2t')) {
    if (nonMediaHtml) return { isSegment: false, ext };
    return { isSegment: true, ext };
  }
  if (fromCt === 'direct' || (!nonMediaHtml && DIRECT_VIDEO_EXT.has(ext))) {
    return { kind: 'direct', isSegment: false, ext };
  }
  if (fromCt === 'audio' || (!nonMediaHtml && AUDIO_EXT.has(ext))) {
    return { kind: 'audio', isSegment: false, ext };
  }
  if (/^data:video\//i.test(url) || /^blob:/i.test(url)) {
    return { isSegment: false, ext };
  }
  return { isSegment: false, ext };
}

export function isImageUrl(url: string): boolean {
  return IMAGE_EXT.has(extensionOf(url));
}

/** True when a request is likely worth a manifest/probe fetch. */
export function isInterestingRequest(url: string, contentType?: string | null): boolean {
  if (!isHttpsUrl(url)) return false;
  const c = classifyUrl(url, contentType);
  return Boolean(c.kind) || c.isSegment;
}

const MANIFEST_HINT_RE = /(?:^|[/.?&=_:%-])(m3u8|mpd|hls|dash|master|playlist|manifest|chunklist|index\.txt)(?:$|[/.?&=_:%-])/i;
const PROXY_MANIFEST_PARAM_RE = /(?:^|[?&])(?:usher|manifest|playlist|m3u8|mpd)=/i;
const NON_MANIFEST_EXT_RE = /\.(?:js|mjs|css|html?|json|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|wasm|pdf|zip|rar|7z|gz|tar|exe|msi|dmg)(?:$|[?#])/i;

/**
 * Heuristic for extensionless URLs that often serve HLS/DASH playlists as
 * `text/plain`, `application/octet-stream`, or `application/xml` (e.g.
 * `/api/hls/master?sig=...`, `/stream/playlist`, or relay URLs like `/api/relay?usher=https%3A%2F%2F...m3u8`).
 * Caller must still verify `#EXTM3U` or `<MPD` magic in the response body before creating a card.
 */
export function looksLikeManifestUrl(url: string): boolean {
  if (!isHttpsUrl(url)) return false;
  if (NON_MANIFEST_EXT_RE.test(url)) return false;
  try {
    const u = new URL(url);
    if (PROXY_MANIFEST_PARAM_RE.test(u.search)) return true;
    let decodedSearch = u.search;
    try {
      decodedSearch = decodeURIComponent(u.search);
    } catch {
      /* keep raw search */
    }
    return MANIFEST_HINT_RE.test(`${u.pathname}${decodedSearch}`);
  } catch {
    return false;
  }
}

/** Extract a filename from an HTTP `Content-Disposition` header, if present. */
export function filenameFromContentDisposition(headerValue?: string | null): string | undefined {
  if (!headerValue) return undefined;
  const extMatch = /filename\*\s*=\s*(?:UTF-8''|utf-8'')?([^;\r\n]+)/i.exec(headerValue);
  if (extMatch?.[1]) {
    const raw = extMatch[1].trim().replace(/^["']|["']$/g, '');
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  const plainMatch = /filename\s*=\s*(?:"([^"]+)"|'([^']+)'|([^;\r\n]+))/i.exec(headerValue);
  const name = plainMatch?.[1] ?? plainMatch?.[2] ?? plainMatch?.[3];
  return name ? name.trim() : undefined;
}

/**
 * Inspect the leading bytes of an ambiguous `application/octet-stream` response
 * (e.g. an extensionless `206 Partial Content` media stream) to confirm a real
 * video/audio container before listing it as downloadable media.
 */
export function looksLikeMediaMagic(bytes: Uint8Array): 'mp4' | 'webm' | 'ogg' | 'flv' | 'avi' | 'mp3' | 'ts' | null {
  if (bytes.length < 12) return null;
  // ISO BMFF / MP4 / M4V / M4A / MOV: `ftyp`, `moov`, `mdat`, `styp`, `wide`, `free` at bytes 4..8
  const box = String.fromCharCode(bytes[4]!, bytes[5]!, bytes[6]!, bytes[7]!);
  if (box === 'ftyp' || box === 'moov' || box === 'mdat' || box === 'styp' || box === 'wide') return 'mp4';
  // EBML / WebM / Matroska: 1A 45 DF A3
  if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return 'webm';
  // Ogg: `OggS`
  if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) return 'ogg';
  // FLV: `FLV\x01`
  if (bytes[0] === 0x46 && bytes[1] === 0x4c && bytes[2] === 0x56 && bytes[3] === 0x01) return 'flv';
  // RIFF AVI / WAVE (exclude WEBP)
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46) {
    const form = String.fromCharCode(bytes[8]!, bytes[9]!, bytes[10]!, bytes[11]!);
    if (form === 'AVI ' || form === 'WAVE') return 'avi';
  }
  // ID3 MP3 or ADTS AAC sync
  if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) return 'mp3';
  if (bytes[0] === 0xff && (bytes[1]! & 0xf6) === 0xf0) return 'mp3';
  // MPEG-TS sync byte 0x47 every 188 bytes (at offset 0 or after a disguised image prefix)
  const limit = Math.min(bytes.length, 1024);
  for (let i = 0; i + 376 < bytes.length && i < limit; i++) {
    if (bytes[i] === 0x47 && bytes[i + 188] === 0x47 && bytes[i + 376] === 0x47) return 'ts';
  }
  return null;
}

const URL_QUALITY_RE = /(?:^|[._\-/])(2160|1440|1080|720|480|360|240)(?:p|[._\-/]|$)/;
const URL_QUALITY_QUERY_RE = /^(quality|q|res|resolution|height|p)$/i;

/**
 * Seed the video height from the URL when the media probe could not read it
 * (sites that name renditions `clip_480.mp4` or serve them under `/720p/…`).
 * Direct-file quality menus depend on this label.
 */
export function heightFromUrl(url: string): number | undefined {
  try {
    const parsed = new URL(url, 'https://example.invalid');
    const match = URL_QUALITY_RE.exec(parsed.pathname.toLowerCase());
    const token = match ? Number(match[1]) : undefined;
    if (token && token >= 240 && token <= 2160) return token;
    for (const [key, value] of parsed.searchParams) {
      if (!URL_QUALITY_QUERY_RE.test(key)) continue;
      const height = Number.parseInt(value, 10);
      if (Number.isFinite(height) && height >= 240 && height <= 2160) return height;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

/** Strip fragments and normalise a URL for dedupe keys. */
export function canonicalUrl(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    return u.toString();
  } catch {
    return url;
  }
}

/** Remove volatile query params only for the purpose of matching duplicates. */
export function looseUrlKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = '';
    const keep: string[] = [];
    u.searchParams.forEach((value, key) => {
      if (/^(token|sig|signature|expires|exp|hdnts|auth|key-pair-id|policy)$/i.test(key)) return;
      keep.push(`${key}=${value}`);
    });
    u.search = keep.length ? `?${keep.join('&')}` : '';
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * True when a title can only have come from the URL itself — missing, the
 * placeholder, or the decoded basename with/without extension ("website-v2").
 * Lets page metadata replace stale filename-derived titles without ever
 * overwriting a real one.
 */
const PLACEHOLDER_TITLES = new Set([
  'media',
  'hls stream',
  'dash stream',
  'mediasource stream',
  'video',
  'audio',
  'untitled media',
]);

export function isFilenameTitle(item: Pick<DetectedMedia, 'url'> & { title?: string; host?: string }): boolean {
  if (!item.title) return true;
  const trimmed = item.title.trim();
  const lower = trimmed.toLowerCase();
  if (!trimmed || PLACEHOLDER_TITLES.has(lower)) return true;
  if (item.host && lower === item.host.toLowerCase()) return true;
  try {
    const u = new URL(item.url);
    if (lower === u.hostname.toLowerCase()) return true;
    const base = decodeURIComponent(u.pathname.split('/').pop() ?? '');
    return trimmed === base || trimmed === base.replace(/\.[a-z0-9]{1,5}$/i, '');
  } catch {
    return false;
  }
}

/* ----------------------------- Deduplication ---------------------------- */

/** Stable, short FNV-1a hash for detection/job IDs. */
export function fnv1a(input: string): string {
  let value = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    value ^= input.charCodeAt(i);
    value = Math.imul(value, 0x01000193) >>> 0;
  }
  return value.toString(16).padStart(8, '0');
}

/**
 * Stable ID for a detection. Volatile signature parameters are ignored so the
 * same media request observed twice (or after a URL refresh) collapses.
 */
export function detectionId(kind: string, url: string): string {
  return `d_${fnv1a(`${kind}|${looseUrlKey(url)}`)}`;
}

/**
 * Fold a newer observation into the existing detection. Identity, discovery
 * time and the richest metadata win; a completed probe is never downgraded.
 */
export function mergeDetection(existing: DetectedMedia, next: DetectedMedia): DetectedMedia {
  return {
    ...existing,
    ...next,
    id: existing.id,
    url: existing.url,
    discoveredAt: existing.discoveredAt,
    lastSeenAt: Date.now(),
    origin: existing.origin === 'network' ? (next.origin ?? existing.origin) : existing.origin,
    pageUrl: next.pageUrl || existing.pageUrl,
    pageTitle: next.pageTitle || existing.pageTitle,
    host: next.host || existing.host,
    title: next.title && next.title !== next.host ? next.title : existing.title,
    hls: next.hls ?? existing.hls,
    dash: next.dash ?? existing.dash,
    size: next.size ?? existing.size,
    duration: next.duration ?? existing.duration,
    width: next.width ?? existing.width,
    height: next.height ?? existing.height,
    fps: next.fps ?? existing.fps,
    qualityHeights: next.qualityHeights ?? existing.qualityHeights,
    youtubeFormats: next.youtubeFormats ?? existing.youtubeFormats,
    youtubeAudio: next.youtubeAudio ?? existing.youtubeAudio,
    probedFormats: next.probedFormats ?? existing.probedFormats,
    portrait: next.portrait ?? existing.portrait,
    contentType: next.contentType ?? existing.contentType,
    hasAudio: next.hasAudio ?? existing.hasAudio,
    ambientLoop: next.ambientLoop ?? existing.ambientLoop,
    thumbnail: next.thumbnail ?? existing.thumbnail,
    drm: next.drm ?? existing.drm,
    drmReason: next.drmReason ?? existing.drmReason,
    segmentCount: next.segmentCount ?? existing.segmentCount,
    requestCount: Math.max(existing.requestCount ?? 0, next.requestCount ?? 0) || existing.requestCount,
    supported: next.supported ?? existing.supported,
    unsupportedReason: next.unsupportedReason ?? existing.unsupportedReason,
    probeState: next.probeState === 'done' ? 'done' : (existing.probeState ?? next.probeState),
    headers: next.headers ?? existing.headers,
  };
}

/* ------------------------------- Grouping ------------------------------- */

const AUDIO_CODEC_RE = /(mp4a|aac|opus|ac-3|ec-3|flac|vorbis|mp3)/i;
const QUALITY_TOKEN_RE =
  /(^|[._\-/])((?:2160|1440|1080|720|480|360|240)p?|4k|8k|uhd|hd|sd)(?=[._\-/]|$)/gi;
const QUALITY_QUERY_RE = /^(quality|q|res|resolution|height|width)$/i;

function normalizeTitle(title: string | undefined): string {
  return (title ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[|–—]+.*$/, '')
    .trim();
}

function pageKey(detection: DetectedMedia): string {
  return looseUrlKey(detection.pageUrl || detection.pageTitle || '');
}

/** Strip quality/resolution tokens so `/clip-1080.mp4` and `/720p/clip.mp4` match. */
function directBaseKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = '';
    parsed.searchParams.forEach((_value, key) => {
      if (QUALITY_QUERY_RE.test(key)) parsed.searchParams.delete(key);
    });
    parsed.pathname = parsed.pathname.replace(QUALITY_TOKEN_RE, '$1');
    parsed.pathname = parsed.pathname.replace(/[._\-/]{2,}/g, '-');
    return `${parsed.host}${parsed.pathname}${parsed.search}`.toLowerCase();
  } catch {
    return '';
  }
}

function durationBucket(duration: number | undefined): string | null {
  if (duration == null || !Number.isFinite(duration) || duration <= 0) return null;
  return String(Math.round(duration));
}

function directGroupKey(detection: DetectedMedia): string {
  if (detection.probedFormats?.length) return `probed:${looseUrlKey(detection.url)}`;
  const title = normalizeTitle(detection.title);
  const base = directBaseKey(detection.url);
  if (!title || !base) return `solo:${detection.id}`;
  const duration = durationBucket(detection.duration);
  return `${pageKey(detection)}|${title}|${duration ?? 'nodur'}|${base}`;
}

function kindBucket(kind: MediaKind): GroupBucket {
  if (kind === 'hls' || kind === 'dash' || kind === 'audio' || kind === 'subtitles') return kind;
  return 'direct';
}

function codecsHaveAudio(codecs?: string): boolean {
  return Boolean(codecs && AUDIO_CODEC_RE.test(codecs));
}

const VIDEO_CODEC_RE = /(avc|hvc|hev|vp0?[89]|av01|dvh|mp4v|h\.?26[45]|hevc)/i;
const AUDIO_URL_HINT_RE = /(?:^|[/_.-])(?:dash_audio|audio[_-]?only|audio[_-]?\d+|faudio|cmfa|a\d{2,3}k)(?:[/_.-]|$)/i;

export function looksLikeAudioOnlyUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return AUDIO_URL_HINT_RE.test(u.pathname);
  } catch {
    return false;
  }
}

function directHasVideo(detection: DetectedMedia): boolean {
  if (detection.kind === 'audio' || detection.kind === 'subtitles') return false;
  if (detection.contentType?.toLowerCase().startsWith('audio/')) return false;
  if (
    detection.hasAudio === true &&
    !detection.width &&
    !detection.height &&
    detection.codecs &&
    !VIDEO_CODEC_RE.test(detection.codecs)
  ) {
    return false;
  }
  if (!detection.width && !detection.height && looksLikeAudioOnlyUrl(detection.url)) return false;
  return true;
}

const NOISE_MAX_BYTES = 1_500_000;
const NOISE_MAX_SECONDS = 5;
const NOISE_SILENT_MAX_SECONDS = 12;

/**
 * Ambient asset clips (hero loops, banners, muted short loops) are scored as
 * noise so they sort below the page's main video. Manifest streams and media
 * without size/duration signals are never marked noise.
 */
export function groupIsNoise(detections: DetectedMedia[]): boolean {
  const scorable = detections.filter(
    (detection) =>
      detection.kind === 'direct' || detection.kind === 'audio' || detection.kind === 'blob',
  );
  if (!scorable.length) return false;
  if (scorable.some((detection) => detection.ambientLoop)) return true;
  const direct = scorable.filter((detection) => detection.kind !== 'blob');
  if (!direct.length) return false;
  if (direct.some((detection) => detection.youtube || detection.probedFormats?.length)) return false;
  if (direct.every((detection) => detection.isLive)) return false;
  const size = direct.reduce((max, item) => Math.max(max, item.size ?? 0), 0);
  const duration = direct.reduce((max, item) => Math.max(max, item.duration ?? 0), 0);
  const hasSize = direct.some((item) => item.size != null);
  const hasDuration = direct.some((item) => item.duration != null);
  const allSilent = direct.every((item) => item.hasAudio === false);
  if (hasSize && size > 0 && size < NOISE_MAX_BYTES) return true;
  if (hasDuration && duration > 0 && duration < NOISE_MAX_SECONDS) return true;
  if (hasDuration && allSilent && duration > 0 && duration < NOISE_SILENT_MAX_SECONDS) return true;
  return false;
}

/** Best available thumbnail in a group; the primary detection wins. */
function groupThumbnail(detections: DetectedMedia[]): string | undefined {
  for (const detection of detections) {
    if (detection.thumbnail) return detection.thumbnail;
    if (detection.poster) return detection.poster;
  }
  return undefined;
}

function groupTracks(detection: DetectedMedia): MediaOption[] {
  const options: MediaOption[] = [];
  detection.hls?.audio.forEach((track, index) => {
    if (!track.url) return;
    options.push({
      id: `a:${detection.id}:${index}:${track.url}`,
      role: 'audio',
      detectionId: detection.id,
      label: track.name || track.lang || 'Audio',
      lang: track.lang,
      url: track.url,
      isDefault: track.isDefault,
    });
  });
  detection.hls?.subtitles.forEach((track, index) => {
    if (!track.url) return;
    options.push({
      id: `s:${detection.id}:${index}:${track.url}`,
      role: 'subtitles',
      detectionId: detection.id,
      label: track.name || track.lang || 'Subtitles',
      lang: track.lang,
      url: track.url,
      isDefault: track.isDefault,
    });
  });
  return options;
}

function hlsOptions(detection: DetectedMedia): MediaOption[] {
  const duration = detection.duration ?? detection.hls?.duration;
  const variants = detection.hls?.variants ?? [];
  const audioBitrate = detection.hls?.audio.length ? 128_000 : 0;
  const video: MediaOption[] = variants.map((variant, index) => {
    const bandwidth = variant.bandwidth;
    return {
      id: `v:${detection.id}:${index}:${variant.url}`,
      role: 'video',
      detectionId: detection.id,
      height: variant.height,
      fps: variant.fps,
      bandwidth,
      size:
        bandwidth && duration
          ? Math.round(((bandwidth + audioBitrate) * duration) / 8)
          : undefined,
      estimatedSize: Boolean(bandwidth && duration),
      url: variant.url,
      variantIndex: variant.rawIndex ?? index,
      codecs: variant.codecs,
    };
  });
  if (!video.length) {
    video.push({
      id: `v:${detection.id}:source`,
      role: 'video',
      detectionId: detection.id,
      height: detection.height,
      bandwidth: undefined,
      size: detection.size,
      estimatedSize: false,
      url: detection.url,
      codecs: detection.codecs,
    });
  }
  video.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
  return [...video, ...groupTracks(detection)];
}

function dashOptions(detection: DetectedMedia): MediaOption[] {
  const duration = detection.duration ?? detection.dash?.duration;
  const audioBitrate = detection.dash?.audio[0]?.bandwidth ?? (detection.dash?.audio.length ? 128_000 : 0);
  const video: MediaOption[] = (detection.dash?.video ?? []).map((rep, index) => ({
    id: `v:${detection.id}:${index}:${rep.id}`,
    role: 'video',
    detectionId: detection.id,
    height: rep.height,
    fps: rep.fps,
    bandwidth: rep.bandwidth,
    size: rep.bandwidth && duration ? Math.round(((rep.bandwidth + audioBitrate) * duration) / 8) : undefined,
    estimatedSize: Boolean(rep.bandwidth && duration),
    repId: rep.id,
    variantIndex: rep.rawIndex ?? index,
    codecs: rep.codecs,
  }));
  video.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
  const audio: MediaOption[] = (detection.dash?.audio ?? []).map((rep, index) => ({
    id: `a:${detection.id}:${index}:${rep.id}`,
    role: 'audio',
    detectionId: detection.id,
    label: rep.lang || 'Audio',
    lang: rep.lang,
    bandwidth: rep.bandwidth,
    size: rep.bandwidth && duration ? Math.round((rep.bandwidth * duration) / 8) : undefined,
    estimatedSize: Boolean(rep.bandwidth && duration),
    repId: rep.id,
    codecs: rep.codecs,
    isDefault: index === 0,
  }));
  const subtitles: MediaOption[] = (detection.dash?.text ?? []).map((rep, index) => ({
    id: `s:${detection.id}:${index}:${rep.id}`,
    role: 'subtitles',
    detectionId: detection.id,
    label: rep.lang || 'Subtitles',
    lang: rep.lang,
    repId: rep.id,
    codecs: rep.codecs,
    isDefault: index === 0,
  }));
  return [...video, ...audio, ...subtitles];
}

function directOptions(detection: DetectedMedia): MediaOption[] {
  const isAudio = detection.kind === 'audio';
  const isSubtitles = detection.kind === 'subtitles';
  return [
    {
      id: `d:${detection.id}`,
      role: isAudio ? 'audio' : isSubtitles ? 'subtitles' : 'video',
      detectionId: detection.id,
      height: detection.height,
      fps: detection.fps,
      size: detection.size,
      estimatedSize: false,
      url: detection.url,
      codecs: detection.codecs,
    },
  ];
}

function probedFormatOptions(detection: DetectedMedia): MediaOption[] {
  const probed = detection.probedFormats ?? [];
  if (!probed.length) return [];
  const rendered = detection.height && detection.height > 0 ? detection.height : undefined;
  const videos = probed.filter((f) => f.kind === 'video');
  const targetH = rendered ?? YOUTUBE_UNKNOWN_HEIGHT_CEILING;
  const defaultVideo =
    videos.find((f) => f.height && f.height <= targetH && !f.hdr) ?? videos[0];
  return probed.map((f) => ({
    id: `ytp:${detection.id}:${f.id}`,
    role: f.kind === 'audio' ? 'audio' : 'video',
    detectionId: detection.id,
    label: f.label,
    detail: f.note,
    formatId: f.id,
    height: f.height,
    fps: f.fps,
    hdr: f.hdr,
    codecs: f.codecs,
    size: f.size,
    estimatedSize: f.estimatedSize ?? true,
    url: detection.url,
    isDefault: defaultVideo ? f.id === defaultVideo.id : false,
  }));
}

function youtubeOptions(detection: DetectedMedia): MediaOption[] {
  const rendered = detection.height && detection.height > 0 ? detection.height : undefined;

  // 1) Exact Prism `probeVideo` formats (warm from `yt-dlp -J`): exact IDs, labels, codecs & sizes.
  if (detection.probedFormats?.length) {
    return probedFormatOptions(detection);
  }

  // 2) Instant 0 ms formats from `#movie_player.getPlayerResponse()` (real sizes, codecs, fps, HDR).
  const ytFormats = detection.youtubeFormats ?? [];
  if (ytFormats.length) {
    const targetH = rendered ?? YOUTUBE_UNKNOWN_HEIGHT_CEILING;
    const defaultFmt =
      ytFormats.find((f) => f.height <= targetH && !f.hdr) ?? ytFormats[0];
    const videoOpts: MediaOption[] = ytFormats.map((f, idx) => {
      const fpsTag = f.fps && f.fps >= 48 ? `${f.fps}` : '';
      const hdrTag = f.hdr ? '-hdr' : '';
      const formatId = `v${f.height}p${fpsTag}${hdrTag}`;
      return {
        id: `y:${detection.id}:${formatId}:${idx}`,
        role: 'video',
        detectionId: detection.id,
        height: f.height,
        fps: f.fps,
        hdr: f.hdr,
        codecs: f.vcodec,
        size: f.size,
        estimatedSize: f.estimatedSize ?? true,
        formatId,
        url: detection.url,
        isDefault: f === defaultFmt,
      };
    });
    const audio = detection.youtubeAudio;
    const audioOpts: MediaOption[] = [
      {
        id: `ya:${detection.id}:a-m4a`,
        role: 'audio',
        detectionId: detection.id,
        label: 'Audio · M4A',
        formatId: 'a-m4a',
        codecs: 'AAC',
        size: audio?.m4aSize,
        estimatedSize: audio?.estimatedSize ?? true,
        url: detection.url,
      },
      {
        id: `ya:${detection.id}:a-mp3`,
        role: 'audio',
        detectionId: detection.id,
        label: 'Audio · MP3',
        formatId: 'a-mp3',
        codecs: 'MP3',
        size: audio?.mp3EstSize,
        estimatedSize: true,
        url: detection.url,
      },
    ];
    return [...videoOpts, ...audioOpts];
  }

  // 3) Fallback synthetic ladder before `#movie_player` populates `streamingData`.
  const advertised = (detection.qualityHeights ?? []).filter(
    (height) => Number.isFinite(height) && height > 0,
  );
  const ceiling = advertised.length ? Math.max(...advertised) : detection.height;
  const ladder = youtubeQualityLadder(ceiling);
  const selected = rendered
    ? (ladder.find((height) => height <= rendered) ?? ladder[0])
    : ladder.includes(YOUTUBE_UNKNOWN_HEIGHT_CEILING)
      ? YOUTUBE_UNKNOWN_HEIGHT_CEILING
      : ladder[0];
  const videoOpts: MediaOption[] = ladder.map((height) => ({
    id: `y:${detection.id}:${height}`,
    role: 'video' as const,
    detectionId: detection.id,
    height,
    formatId: `v${height}p`,
    url: detection.url,
    isDefault: height === selected,
  }));
  return [
    ...videoOpts,
    {
      id: `ya:${detection.id}:a-m4a`,
      role: 'audio',
      detectionId: detection.id,
      label: 'Audio · M4A',
      formatId: 'a-m4a',
      url: detection.url,
    },
    {
      id: `ya:${detection.id}:a-mp3`,
      role: 'audio',
      detectionId: detection.id,
      label: 'Audio · MP3',
      formatId: 'a-mp3',
      url: detection.url,
    },
  ];
}

function buildGroup(
  key: string,
  bucket: GroupBucket,
  detections: DetectedMedia[],
  options: MediaOption[],
): MediaGroup {
  const primary = detections[0];
  if (!primary) {
    throw new Error('buildGroup requires at least one detection');
  }
  const title =
    primary.title ||
    primary.pageTitle ||
    (() => {
      try {
        return decodeURIComponent(new URL(primary.url).pathname.split('/').filter(Boolean).pop() ?? '');
      } catch {
        return '';
      }
    })() ||
    'Untitled media';
  const hls = primary.hls;
  const dash = primary.dash;
  const hasVideo =
    bucket === 'hls'
      ? Boolean(hls?.variants.length) || !hls?.audio.length
      : bucket === 'dash'
        ? Boolean(dash?.video.length) || !dash?.audio.length
        : detections.some(directHasVideo);
  const hasAudio =
    bucket === 'hls'
      ? Boolean(hls?.audio.length) ||
        detections.some((item) => item.hasAudio === true) ||
        Boolean(hls?.variants.some((variant) => codecsHaveAudio(variant.codecs))) ||
        detections.every((item) => item.hasAudio === undefined)
      : bucket === 'dash'
        ? Boolean(dash?.audio.length) || detections.some((item) => item.hasAudio !== false)
        : detections.some((item) => item.kind === 'audio' || item.hasAudio !== false);
  const supported =
    primary.kind !== 'blob' &&
    detections.some((item) => item.supported !== false);
  const unsupportedReason = detections.find((item) => item.unsupportedReason)?.unsupportedReason;
  const error = detections.find((item) => item.error)?.error;
  return {
    id: key,
    bucket,
    detections,
    primary,
    title,
    pageUrl: primary.pageUrl,
    host: primary.host,
    thumbnail: groupThumbnail(detections),
    duration: primary.duration ?? hls?.duration ?? dash?.duration,
    isLive: detections.some((item) => item.isLive || item.hls?.isLive),
    drm: detections.some((item) => item.drm),
    supported,
    ...(unsupportedReason ? { unsupportedReason } : {}),
    ...(error ? { error } : {}),
    hasVideo,
    hasAudio,
    noisy: groupIsNoise(detections),
    options,
  };
}

/** Return one card per distinct video/manifest. */
export function groupDetections(detections: DetectedMedia[]): MediaGroup[] {
  const manifestGroups = new Map<string, DetectedMedia[]>();
  const directGroups = new Map<string, DetectedMedia[]>();
  const singles: DetectedMedia[] = [];

  // Collect all child variant/track URLs referenced by multi-variant HLS master playlists so a
  // separately-sniffed media playlist (`chunklist.m3u8` / Twitch variant) doesn't appear as a
  // redundant second "HLS · Best" card right next to its own master playlist.
  const hlsMasterChildUrls = new Set<string>();
  for (const detection of detections) {
    if (detection.kind === 'hls' && detection.hls?.variants.length) {
      for (const v of detection.hls.variants) hlsMasterChildUrls.add(looseUrlKey(v.url));
      for (const a of detection.hls.audio) {
        if (a.url) hlsMasterChildUrls.add(looseUrlKey(a.url));
      }
    }
  }

  for (const detection of detections) {
    const bucket = kindBucket(detection.kind);
    if (bucket === 'hls' || bucket === 'dash') {
      if (
        bucket === 'hls' &&
        !detection.hls?.variants.length &&
        hlsMasterChildUrls.has(looseUrlKey(detection.url))
      ) {
        continue;
      }
      const manifestKey =
        bucket === 'hls'
          ? detection.hls?.masterUrl || looseUrlKey(detection.url)
          : detection.dash?.mpdUrl || looseUrlKey(detection.url);
      const key = `manifest:${bucket}:${manifestKey}`;
      const current = manifestGroups.get(key);
      if (current) current.push(detection);
      else manifestGroups.set(key, [detection]);
    } else if (bucket === 'direct' && detection.kind !== 'blob') {
      const key = `direct:${directGroupKey(detection)}`;
      const current = directGroups.get(key);
      if (current) current.push(detection);
      else directGroups.set(key, [detection]);
    } else {
      singles.push(detection);
    }
  }

  const groups: MediaGroup[] = [];
  for (const [key, items] of manifestGroups) {
    const primary = items[0];
    if (!primary) continue;
    const bucket = primary.kind === 'dash' ? 'dash' : 'hls';
    const options = bucket === 'hls' ? hlsOptions(primary) : dashOptions(primary);
    groups.push(buildGroup(key, bucket, items, options));
  }
  for (const [key, items] of directGroups) {
    items.sort((a, b) => (b.probedFormats?.length ?? 0) - (a.probedFormats?.length ?? 0) || (b.height ?? 0) - (a.height ?? 0) || b.lastSeenAt - a.lastSeenAt);
    const primaryDetection = items[0];
    if (!primaryDetection) continue;
    const options = primaryDetection.youtube
      ? youtubeOptions(primaryDetection)
      : primaryDetection.probedFormats?.length
        ? probedFormatOptions(primaryDetection)
        : items.flatMap(directOptions);
    if (!primaryDetection.youtube && !primaryDetection.probedFormats?.length) {
      options.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.size ?? 0) - (a.size ?? 0));
    }
    const group = buildGroup(key, 'direct', items, options);
    group.detections = items;
    group.primary = primaryDetection;
    groups.push(group);
  }
  // Pair standalone video-only progressive/M4S groups with matching audio-only detections
  // (e.g. Reddit `DASH_1080.mp4` + `DASH_AUDIO_128.mp4`, Vimeo/Bilibili split tracks).
  const consumedAudioIds = new Set<string>();
  const videoOnlyDirectGroups = groups.filter(
    (g) =>
      g.bucket === 'direct' &&
      g.supported &&
      g.hasVideo &&
      !g.hasAudio &&
      !g.primary.youtube &&
      !g.primary.probedFormats?.length,
  );
  const standaloneAudios = singles.filter((d) => d.kind === 'audio' && d.supported !== false);
  if (videoOnlyDirectGroups.length > 0 && standaloneAudios.length > 0) {
    for (const vg of videoOnlyDirectGroups) {
      const vDir = (() => {
        try {
          const u = new URL(vg.primary.url);
          return `${u.origin}${u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1)}`;
        } catch {
          return '';
        }
      })();
      const match =
        standaloneAudios.find((a) => vDir && a.url.startsWith(vDir)) ??
        standaloneAudios.find((a) => a.host === vg.primary.host && (!vg.duration || !a.duration || Math.abs(vg.duration - a.duration) <= 3)) ??
        (videoOnlyDirectGroups.length === 1 && standaloneAudios.length === 1 ? standaloneAudios[0] : undefined);
      if (!match) continue;
      consumedAudioIds.add(match.id);
      vg.hasAudio = true;
      vg.detections = [...vg.detections, match];
      vg.options = [
        ...vg.options.map((opt) =>
          opt.role === 'video'
            ? {
                ...opt,
                audioUrl: match.url,
                size: opt.size && match.size ? opt.size + match.size : opt.size,
              }
            : opt,
        ),
        {
          id: `a:${match.id}`,
          role: 'audio',
          detectionId: match.id,
          label: 'Audio track',
          size: match.size,
          estimatedSize: false,
          url: match.url,
          codecs: match.codecs,
        },
      ];
    }
  }

  const hasRealVideo = groups.some((g) => g.supported && g.hasVideo);
  for (const detection of singles) {
    if (consumedAudioIds.has(detection.id)) continue;
    if (detection.kind === 'blob') {
      // Suppress informational MSE placeholders once real manifests/videos exist on the tab.
      if (hasRealVideo) continue;
      groups.push(buildGroup(`blob:${detection.id}`, 'direct', [detection], []));
      continue;
    }
    const bucket = kindBucket(detection.kind);
    groups.push(
      buildGroup(
        `${bucket}:${detection.id}`,
        bucket,
        [detection],
        bucket === 'subtitles' || bucket === 'audio' ? directOptions(detection) : hlsOptions(detection),
      ),
    );
  }

  // YouTube watch pages show exactly one card for the video being watched.
  // Keep non-YouTube detections visible when a third-party article merely embeds a YouTube iframe.
  const youtubeCards = groups.filter((group) => group.detections.some((d) => d.youtube));
  if (youtubeCards.length > 0 && youtubeCards.some((g) => !g.primary.embedded)) {
    return youtubeCards.sort((a, b) => b.primary.lastSeenAt - a.primary.lastSeenAt);
  }

  // Deduplicate non-YouTube `probeVideo` cards against sniffed cards on the same media page:
  // - NEVER drop a sniffed manifest/stream with higher unlocked resolution than `probeVideo`
  //   (e.g. Twitch 1440p60 unlocked via a browser relay extension while local yt-dlp caps at 1080p60).
  // - Prefer the highest-resolution multi-variant HLS/DASH card (copying probed title/thumb/duration onto it).
  const probedNonYt = groups.filter((g) => !g.primary.youtube && Boolean(g.primary.probedFormats?.length));
  if (probedNonYt.length > 0) {
    const dropIds = new Set<string>();
    for (const pg of probedNonYt) {
      const pKey = pageKey(pg.primary);
      const pgMaxH = maxGroupHeight(pg);
      const siblings = groups
        .filter(
          (g) =>
            g.id !== pg.id &&
            !g.primary.youtube &&
            !g.primary.probedFormats?.length &&
            !g.noisy &&
            g.bucket !== 'subtitles' &&
            (pageKey(g.primary) === pKey || sameMediaPage(g.primary.pageUrl, pg.primary.pageUrl)),
        )
        .sort(
          (a, b) =>
            maxGroupHeight(b) - maxGroupHeight(a) ||
            b.options.filter((o) => o.role === 'video').length - a.options.filter((o) => o.role === 'video').length,
        );
      if (!siblings.length) continue;
      const bestManifest = siblings.find((g) => {
        if (g.bucket !== 'hls' && g.bucket !== 'dash') return false;
        const h = maxGroupHeight(g);
        const videoCount = g.options.filter((o) => o.role === 'video').length;
        return h > pgMaxH || (videoCount >= 2 && h >= pgMaxH);
      });
      if (bestManifest) {
        if (!bestManifest.thumbnail && pg.thumbnail) bestManifest.thumbnail = pg.thumbnail;
        if (!bestManifest.duration && pg.duration) bestManifest.duration = pg.duration;
        if (isFilenameTitle(bestManifest.primary) && pg.title) bestManifest.title = pg.title;
        dropIds.add(pg.id);
      } else {
        for (const s of siblings) {
          if (maxGroupHeight(s) > pgMaxH) continue;
          if (s.bucket === 'hls' || s.bucket === 'dash' || s.bucket === 'direct') {
            if (!pg.thumbnail && s.thumbnail) pg.thumbnail = s.thumbnail;
            if (!pg.duration && s.duration) pg.duration = s.duration;
            dropIds.add(s.id);
          }
        }
      }
    }
    if (dropIds.size > 0) {
      const deduped = groups.filter((g) => !dropIds.has(g.id));
      groups.length = 0;
      groups.push(...deduped);
    }
  }

  return groups.sort((a, b) => {
    const order: Record<GroupBucket, number> = { hls: 0, dash: 1, direct: 2, audio: 3, subtitles: 4 };
    const byBucket = order[a.bucket] - order[b.bucket];
    if (byBucket !== 0) return byBucket;
    return b.primary.lastSeenAt - a.primary.lastSeenAt;
  });
}

/**
 * The marked default option when the data carries one, else the first
 * (highest-quality) video option.
 */
export function defaultOptionId(group: MediaGroup): string | undefined {
  const video = group.options.filter((option) => option.role === 'video');
  const pool = video.length ? video : group.options;
  return pool.find((option) => option.isDefault)?.id ?? pool[0]?.id;
}

/** Format size for the quality row, preserving the estimate marker. */
export function optionSizeLabel(option: MediaOption): string {
  if (option.size == null || !Number.isFinite(option.size) || option.size <= 0) return '';
  const bytes = option.size;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  const shown = value >= 100 || index === 0 ? Math.round(value).toString() : value.toFixed(1);
  return `${option.estimatedSize ? '~' : ''}${shown} ${units[index]}`;
}

export function maxGroupHeight(group: MediaGroup): number {
  return Math.max(
    0,
    ...group.options.filter((option) => option.role === 'video').map((option) => option.height ?? 0),
  );
}

/* ------------------------------ Filtering ------------------------------- */

export const ALL_FILTER_TYPES: FilterType[] = ['hls', 'dash', 'direct', 'audio', 'subtitles'];

export const DEFAULT_FILTERS: FilterState = {
  types: [...ALL_FILTER_TYPES],
  minHeight: 0,
  sort: 'newest',
};

function groupSize(group: MediaGroup): number {
  return Math.max(
    ...group.options.map((option) => option.size ?? 0),
    ...group.detections.map((detection) => detection.size ?? 0),
    0,
  );
}

export function filterGroups(
  groups: MediaGroup[],
  query: string,
  filter: FilterState,
): MediaGroup[] {
  const needle = query.trim().toLowerCase();
  const types = new Set(filter.types);
  return groups
    .filter((group) => {
      if (types.has(group.bucket as FilterType)) return true;
      // YouTube and `probeVideo`-resolved site cards deliver adaptive video + audio rather than a plain MP4 file;
      // keep them visible whenever any video filter (`hls`/`dash`/`direct`) is active, or `audio` if they carry audio.
      if (group.primary.youtube || group.primary.probedFormats?.length) {
        if (types.has('hls') || types.has('dash') || types.has('direct')) return true;
        if (types.has('audio') && group.options.some((o) => o.role === 'audio')) return true;
      }
      return false;
    })
    .filter((group) => {
      if (!needle) return true;
      const haystack = [
        group.title,
        group.pageUrl,
        group.primary.pageTitle,
        ...group.detections.map((detection) => detection.url),
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(needle);
    })
    .filter((group) => {
      if (!filter.minHeight) return true;
      return group.options.some(
        (option) => option.role === 'video' && (option.height ?? 0) >= filter.minHeight,
      );
    })
    .sort((a, b) => {
      // Probable ambient clips always sit below the page's main media,
      // whatever sort mode is active.
      const noiseTier = Number(Boolean(a.noisy)) - Number(Boolean(b.noisy));
      if (noiseTier !== 0) return noiseTier;
      if (filter.sort === 'resolution') return maxGroupHeight(b) - maxGroupHeight(a);
      if (filter.sort === 'size') return groupSize(b) - groupSize(a);
      if (filter.sort === 'duration') return (b.duration ?? 0) - (a.duration ?? 0);
      return b.primary.lastSeenAt - a.primary.lastSeenAt;
    });
}

/* ------------------------------ Formatting ------------------------------ */

export function formatBytes(bytes?: number | null): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return '—';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[i]}`;
}

export function formatSpeed(bytesPerSecond?: number | null): string {
  if (!bytesPerSecond || bytesPerSecond <= 0) return '—';
  return `${formatBytes(bytesPerSecond)}/s`;
}

export function formatDuration(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}`;
  return `${m}:${String(sec).padStart(2, '0')}`;
}

export function formatEta(seconds?: number | null): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return '—';
  if (seconds < 60) return `${Math.ceil(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.floor(seconds / 3600)}h ${Math.round((seconds % 3600) / 60)}m`;
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestamp);
  const sec = Math.round(diff / 1000);
  if (sec < 45) return 'just now';
  const min = Math.round(sec / 60);
  if (min < 60) return `${min} min ago`;
  const hrs = Math.round(min / 60);
  if (hrs < 24) return `${hrs} hr ago`;
  const days = Math.round(hrs / 24);
  if (days < 7) return `${days} day${days === 1 ? '' : 's'} ago`;
  return new Date(timestamp).toLocaleDateString();
}

export function hostOf(url: string | undefined | null): string {
  if (!url) return '';
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function originOf(url: string | undefined | null): string {
  if (!url) return '';
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** Best-effort display name from a media URL. */
export function fileNameFromUrl(url: string): string {
  try {
    const path = new URL(url).pathname;
    const last = path.split('/').filter(Boolean).pop() ?? '';
    return decodeURIComponent(last);
  } catch {
    return '';
  }
}

export function resolutionLabel(width?: number | null, height?: number | null): string | null {
  if (!height || !Number.isFinite(height) || height <= 0) return null;
  const effective =
    width && Number.isFinite(width) && width > 0 ? Math.min(width, height) : height;
  if (effective >= 4320) return '8K';
  if (effective >= 2160) return '4K';
  return `${Math.round(effective)}p`;
}

export function formatResolution(width?: number | null, height?: number | null): string {
  return resolutionLabel(width, height) ?? '—';
}

export function shortKind(kind: string): string {
  switch (kind) {
    case 'hls':
      return 'HLS';
    case 'dash':
      return 'DASH';
    case 'audio':
      return 'Audio';
    case 'subtitles':
      return 'Subs';
    case 'blob':
      return 'Stream';
    default:
      return 'File';
  }
}

export function qualityHeight(quality: string): number | null {
  const n = Number.parseInt(quality, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}
