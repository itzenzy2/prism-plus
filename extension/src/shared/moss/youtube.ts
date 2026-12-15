/**
 * YouTube helpers (pure + self-contained MAIN-world page reader).
 *
 * YouTube exposes no download-friendly URL: the player streams through MSE
 * blobs and signed googlevideo chunk requests, neither of which is a usable
 * file. These helpers extract the stable pieces (video id, canonical URL,
 * title, thumbnail, quality ladder, portrait-aware native format selector) so
 * the detector and grouping code stay deterministic and testable.
 */

import type { YouTubeAudioInfo, YouTubeFormatInfo } from './types';

/** Heights offered in the quality dropdown, highest first. yt-dlp resolves the
 *  nearest available format for the requested ceiling. */
export const YOUTUBE_QUALITY_HEIGHTS = [4320, 2160, 1440, 1080, 720, 480, 360, 240, 144];

/** Ceiling used until the player reports its rendered height. Must never
 *  offer a rung above the real video, so an unknown height is treated as HD
 *  rather than 8K; the exact cap replaces this as soon as playback starts. */
export const YOUTUBE_UNKNOWN_HEIGHT_CEILING = 1080;

export interface YouTubeQualityReadResult {
  heights?: number[];
  formats?: YouTubeFormatInfo[];
  audio?: YouTubeAudioInfo;
  duration?: number;
  title?: string;
  height?: number;
  portrait?: boolean;
}

function parseVideoId(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  return /^[A-Za-z0-9_-]{11}$/.test(trimmed) ? trimmed : undefined;
}

/** Video id from watch, shorts, embed, live and youtu.be URLs. */
export function youtubeVideoId(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'youtube.com' && !host.endsWith('.youtube.com') && host !== 'youtu.be') {
      return undefined;
    }
    if (host === 'youtu.be') {
      return parseVideoId(parsed.pathname.split('/').filter(Boolean)[0]);
    }
    const fromQuery = parseVideoId(parsed.searchParams.get('v'));
    if (fromQuery) return fromQuery;
    return parseVideoId(parsed.pathname.match(/^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/)?.[1]);
  } catch {
    return undefined;
  }
}

/** Canonical watch URL for a YouTube video URL, or undefined if not a video URL. */
export function canonicalYouTubeUrl(url: string | undefined): string | undefined {
  const id = youtubeVideoId(url);
  return id ? `https://www.youtube.com/watch?v=${id}` : undefined;
}

/** "Blender - Logo & Symbol - YouTube" -> "Blender - Logo & Symbol". */
export function youtubeTitle(title: string | undefined): string | undefined {
  if (!title) return undefined;
  const cleaned = title.replace(/\s*[-–—]\s*YouTube\s*$/i, '').trim();
  return cleaned || undefined;
}

/** Deterministic poster for a YouTube video page when og:image is missing. */
export function youtubeThumbnail(url: string | undefined): string | undefined {
  const id = youtubeVideoId(url);
  return id ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg` : undefined;
}

/**
 * Quality ladder for the card dropdown: the standard rungs at or below the
 * video's real quality, so a 2160p video never offers 4320p. The cap is snapped
 * down to a standard rung — real format lists carry non-standard sizes (portrait
 * videos report the long side, e.g. 1920 for 1080x1920), and the menu must show
 * the familiar ladder rather than rows like `1920p` or `540p`. When the quality
 * is unknown (nothing collected yet) the ladder is capped at
 * `YOUTUBE_UNKNOWN_HEIGHT_CEILING`.
 */
export function youtubeQualityLadder(watchedHeight?: number): number[] {
  const capped =
    watchedHeight && Number.isFinite(watchedHeight) && watchedHeight > 0
      ? Math.round(watchedHeight)
      : YOUTUBE_UNKNOWN_HEIGHT_CEILING;
  const heights = YOUTUBE_QUALITY_HEIGHTS.filter((height) => height <= capped);
  // Below the smallest rung (e.g. a 72p-only source) offer just that rung.
  const lowest = YOUTUBE_QUALITY_HEIGHTS[YOUTUBE_QUALITY_HEIGHTS.length - 1] ?? 144;
  return heights.length ? heights : [lowest];
}

/**
 * yt-dlp format string for a YouTube quality ceiling. yt-dlp keeps a vertical
 * video's `height` as the long side (a 1080x1920 upload reports height 1920), so
 * a `height<=1080` filter would skip the very stream the user picked and fall
 * back to ~540p. Portrait videos must therefore be capped on `width`, their
 * short side.
 */
export function youtubeNativeFormat(quality: string | undefined, portrait = false): string {
  const match = quality?.match(/(\d{3,4})/);
  const ceiling = match ? Number(match[1]) : 0;
  if (!Number.isFinite(ceiling) || ceiling <= 0) return 'bv*+ba/b';
  const axis = portrait ? 'width' : 'height';
  return `bv*[${axis}<=${ceiling}]+ba/b[${axis}<=${ceiling}]`;
}

/**
 * True for YouTube's own media/asset hosts — chunk requests and thumbnails
 * that must never become download cards.
 */
export function isYouTubeMediaUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'googlevideo.com' ||
      host.endsWith('.googlevideo.com') ||
      host === 'ytimg.com' ||
      host.endsWith('.ytimg.com')
    ) {
      return true;
    }
    if (
      (host === 'youtube.com' || host.endsWith('.youtube.com')) &&
      parsed.pathname.startsWith('/api/timedtext')
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** True when the URL is a YouTube watch/shorts/mobile/music host. */
export function isYouTubeUrl(url: string | undefined): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase();
    return (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'youtu.be' ||
      host === 'music.youtube.com'
    );
  } catch {
    return false;
  }
}

/**
 * Whether two URLs point to the same YouTube video. YouTube rewrites its watch
 * URL through `replaceState` (t=, list=, index=, pp=) while the same video
 * keeps playing; treating that as navigation would drop the card and its
 * measured height.
 */
export function sameYouTubePage(prev: string | undefined, next: string | undefined): boolean {
  const prevId = youtubeVideoId(prev);
  return prevId !== undefined && prevId === youtubeVideoId(next);
}

const IDENTITY_QUERY_KEYS = new Set([
  'v',
  'id',
  'vid',
  'video',
  'videoid',
  'watch',
  'p',
  'clip',
  'channel',
  'stream',
  'media',
  'episode',
  'ep',
  'item',
  'post',
]);

/**
 * Whether two URLs represent the same media page (so SPA `replaceState` timestamp/referrer
 * query updates like Twitch `?t=00h01m` or `?referrer=raid` never wipe detected streams).
 */
export function sameMediaPage(prev: string | undefined, next: string | undefined): boolean {
  if (!prev || !next) return false;
  if (sameYouTubePage(prev, next)) return true;
  try {
    const a = new URL(prev);
    const b = new URL(next);
    if (a.origin !== b.origin) return false;
    const pa = a.pathname.replace(/\/+$/, '') || '/';
    const pb = b.pathname.replace(/\/+$/, '') || '/';
    if (pa !== pb) return false;
    for (const key of IDENTITY_QUERY_KEYS) {
      if ((a.searchParams.get(key) ?? '') !== (b.searchParams.get(key) ?? '')) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs in the YouTube page (MAIN world). Returns the qualities the player can
 * actually serve plus the currently rendered quality.
 *
 * Unions `getPlayerResponse()` format dimensions (with short-side portrait
 * normalization) and `getAvailableQualityLevels()`. Polls briefly (~3 s)
 * because the player populates both asynchronously after SPA navigation.
 * `expectedVideoId` rejects a stale response from the previous SPA video.
 *
 * Must stay completely self-contained: `chrome.scripting.executeScript` serializes it.
 */
export async function readYouTubeQualities(
  expectedVideoId?: string,
): Promise<YouTubeQualityReadResult> {
  const levels: Record<string, number> = {
    highres: 4320,
    hd2880: 2880,
    hd2160: 2160,
    hd1440: 1440,
    hd1080: 1080,
    hd720: 720,
    large: 480,
    medium: 360,
    small: 240,
    tiny: 144,
  };

  type RawYtFormat = {
    itag?: number;
    width?: number;
    height?: number;
    fps?: number;
    mimeType?: string;
    qualityLabel?: string;
    contentLength?: string | number;
    bitrate?: number;
    averageBitrate?: number;
    approxDurationMs?: string | number;
    audioQuality?: string;
    colorInfo?: { transferCharacteristics?: string };
  };

  const codecFamily = (mime?: string): string | undefined => {
    if (!mime) return undefined;
    const lower = mime.toLowerCase();
    if (lower.includes('avc1') || lower.includes('h264')) return 'H.264';
    if (lower.includes('vp9') || lower.includes('vp09')) return 'VP9';
    if (lower.includes('av01')) return 'AV1';
    if (lower.includes('hev1') || lower.includes('hvc1')) return 'HEVC';
    if (lower.includes('mp4a')) return 'AAC';
    if (lower.includes('opus')) return 'Opus';
    return undefined;
  };

  const codecRank = (codec?: string): number => {
    // Match Prism's default MP4 preference: H.264 first, then VP9, then AV1.
    if (codec === 'H.264') return 3;
    if (codec === 'VP9') return 2;
    if (codec === 'AV1') return 1;
    return 0;
  };

  const formatBytes = (f: RawYtFormat, durationSec?: number): { bytes?: number; approx: boolean } => {
    const cl = Number(f.contentLength);
    if (Number.isFinite(cl) && cl > 0) return { bytes: Math.round(cl), approx: false };
    const br = Number(f.averageBitrate ?? f.bitrate);
    const ms = Number(f.approxDurationMs);
    const dur = Number.isFinite(ms) && ms > 0 ? ms / 1000 : durationSec;
    if (Number.isFinite(br) && br > 0 && dur && Number.isFinite(dur) && dur > 0) {
      return { bytes: Math.round((br * dur) / 8), approx: true };
    }
    return { approx: true };
  };

  const read = (): YouTubeQualityReadResult => {
    try {
      const player = document.getElementById('movie_player') as
        | (HTMLElement & {
            getAvailableQualityLevels?: () => string[];
            getPlayerResponse?: () => unknown;
          })
        | null;
      const found = new Set<number>();
      const response = player?.getPlayerResponse?.() as
        | {
            videoDetails?: { videoId?: string; lengthSeconds?: string | number; title?: string };
            streamingData?: {
              formats?: RawYtFormat[];
              adaptiveFormats?: RawYtFormat[];
            };
          }
        | undefined;
      const responseId = response?.videoDetails?.videoId;
      const current = !expectedVideoId || !responseId || responseId === expectedVideoId;
      let portrait: boolean | undefined;
      let duration: number | undefined;
      let title: string | undefined;
      let formatsOut: YouTubeFormatInfo[] | undefined;
      let audioOut: YouTubeAudioInfo | undefined;

      if (current && response) {
        const len = Number(response.videoDetails?.lengthSeconds);
        if (Number.isFinite(len) && len > 0) duration = Math.round(len);
        if (typeof response.videoDetails?.title === 'string' && response.videoDetails.title.trim()) {
          title = response.videoDetails.title.trim();
        }

        const muxed = response.streamingData?.formats ?? [];
        const adaptive = response.streamingData?.adaptiveFormats ?? [];

        // Best M4A (AAC) and Opus audio track sizes for accurate combined totals.
        let bestM4aBytes: number | undefined;
        let bestM4aApprox = true;
        let bestOpusBytes: number | undefined;
        let bestOpusApprox = true;
        for (const f of adaptive) {
          const mime = (f.mimeType ?? '').toLowerCase();
          if (!mime.startsWith('audio/')) continue;
          const sz = formatBytes(f, duration);
          if (!sz.bytes) continue;
          if (mime.includes('mp4') || mime.includes('mp4a')) {
            if (!bestM4aBytes || sz.bytes > bestM4aBytes) {
              bestM4aBytes = sz.bytes;
              bestM4aApprox = sz.approx;
            }
          } else if (mime.includes('opus') || mime.includes('webm')) {
            if (!bestOpusBytes || sz.bytes > bestOpusBytes) {
              bestOpusBytes = sz.bytes;
              bestOpusApprox = sz.approx;
            }
          }
        }
        const bestAudioBytes = bestM4aBytes ?? bestOpusBytes;
        const bestAudioApprox = bestM4aBytes ? bestM4aApprox : bestOpusApprox;
        if (bestM4aBytes || bestOpusBytes || duration) {
          audioOut = {
            ...(bestM4aBytes ? { m4aSize: bestM4aBytes } : {}),
            ...(bestOpusBytes ? { opusSize: bestOpusBytes } : {}),
            ...(duration ? { mp3EstSize: Math.round((192_000 * duration) / 8) } : {}),
            estimatedSize: bestAudioApprox,
          };
        }

        // Deduplicate video formats per (shortSide, highFps, hdr), preferring H.264 > VP9 > AV1,
        // matching Prism's quality picker rows.
        const bestByKey = new Map<string, { info: YouTubeFormatInfo; rank: number; br: number }>();
        const allFormats: Array<{ f: RawYtFormat; isMuxed: boolean }> = [
          ...adaptive.map((f) => ({ f, isMuxed: false })),
          ...muxed.map((f) => ({ f, isMuxed: true })),
        ];
        for (const { f, isMuxed } of allFormats) {
          const mime = (f.mimeType ?? '').toLowerCase();
          if (mime && !mime.startsWith('video/')) continue;
          const width = Number(f.width);
          const height = Number(f.height);
          const sized =
            Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0;
          if (sized) portrait = width < height;
          const quality = sized ? Math.min(width, height) : height;
          if (!Number.isFinite(quality) || quality <= 0) continue;
          const shortSide = Math.round(quality);
          found.add(shortSide);

          const fpsRaw = Number(f.fps);
          const fps = Number.isFinite(fpsRaw) && fpsRaw > 0 ? Math.round(fpsRaw) : undefined;
          const transfer = f.colorInfo?.transferCharacteristics ?? '';
          const hdr =
            /hdr/i.test(f.qualityLabel ?? '') ||
            transfer.includes('SMPTE_2084') ||
            transfer.includes('ARIB_STD_B67');
          const vcodec = codecFamily(f.mimeType);
          const sz = formatBytes(f, duration);
          const totalBytes = sz.bytes
            ? isMuxed
              ? sz.bytes
              : sz.bytes + (bestAudioBytes ?? 0)
            : undefined;
          const approx = sz.approx || (!isMuxed && bestAudioApprox);
          const fpsBucket = fps && fps >= 48 ? Math.round(fps) : 30;
          const key = `${shortSide}:${fpsBucket}:${hdr ? 'hdr' : 'sdr'}`;
          const rank = codecRank(vcodec);
          const br = Number(f.averageBitrate ?? f.bitrate) || 0;
          const existing = bestByKey.get(key);
          const replace =
            !existing ||
            rank > existing.rank ||
            (rank === existing.rank && Boolean(totalBytes) && !existing.info.size) ||
            (rank === existing.rank && br > existing.br);
          if (replace) {
            bestByKey.set(key, {
              rank,
              br,
              info: {
                height: shortSide,
                ...(sized ? { width: Math.round(width), rawHeight: Math.round(height) } : {}),
                ...(fps ? { fps } : {}),
                ...(hdr ? { hdr: true } : {}),
                ...(vcodec ? { vcodec } : {}),
                container: mime.includes('webm') && vcodec !== 'H.264' ? 'WEBM' : 'MP4',
                ...(totalBytes ? { size: totalBytes, estimatedSize: approx } : {}),
                ...(f.qualityLabel ? { qualityLabel: f.qualityLabel } : {}),
              },
            });
          }
        }
        if (bestByKey.size) {
          formatsOut = [...bestByKey.values()]
            .map((entry) => entry.info)
            .sort(
              (a, b) =>
                b.height - a.height ||
                Number(Boolean(b.hdr)) - Number(Boolean(a.hdr)) ||
                (b.fps ?? 0) - (a.fps ?? 0),
            );
        }
      }

      // Always union the player's own level list — never only as a fallback.
      for (const level of player?.getAvailableQualityLevels?.() ?? []) {
        const height = levels[level];
        if (height) found.add(height);
      }
      const video = document.querySelector('video') as HTMLVideoElement | null;
      const renderedWidth = video?.videoWidth ?? 0;
      const renderedHeight = video?.videoHeight ?? 0;
      const rendered =
        renderedWidth > 0 && renderedHeight > 0
          ? Math.min(renderedWidth, renderedHeight)
          : renderedHeight > 0
            ? renderedHeight
            : undefined;
      return {
        heights: found.size ? [...found].sort((a, b) => b - a) : undefined,
        ...(formatsOut?.length ? { formats: formatsOut } : {}),
        ...(audioOut ? { audio: audioOut } : {}),
        ...(duration ? { duration } : {}),
        ...(title ? { title } : {}),
        height: rendered,
        portrait:
          renderedWidth > 0 && renderedHeight > 0
            ? renderedWidth < renderedHeight
            : portrait,
      };
    } catch {
      return {};
    }
  };

  let result = read();
  // Up to ~3 s: the player builds its stream list shortly after navigation.
  for (let attempt = 0; attempt < 12 && !result.heights?.length && !result.formats?.length; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 250));
    result = read();
  }
  return result;
}
