/** HLS (m3u8) parsing. Pure RFC 8216 functions used by detection and download engines. */

import type {
  HlsInfo,
  HlsKeyInfo,
  HlsMediaPlaylist,
  HlsParseResult,
  HlsSegment,
  HlsTrack,
  HlsVariant,
} from './types';

/** Parse an RFC 8216 attribute list, respecting quoted commas. */
export function parseHlsAttributes(input: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const s = input.trim();
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === ',')) i++;
    const eq = s.indexOf('=', i);
    if (eq === -1) break;
    const key = s.slice(i, eq).trim().toUpperCase();
    i = eq + 1;
    let value = '';
    if (s[i] === '"') {
      i++;
      const end = s.indexOf('"', i);
      if (end === -1) {
        value = s.slice(i);
        i = s.length;
      } else {
        value = s.slice(i, end);
        i = end + 1;
      }
    } else {
      const comma = s.indexOf(',', i);
      if (comma === -1) {
        value = s.slice(i);
        i = s.length;
      } else {
        value = s.slice(i, comma);
        i = comma;
      }
    }
    if (key) attrs[key] = value.trim();
  }
  return attrs;
}

function resolveUrl(ref: string | undefined, base: string): string | undefined {
  if (!ref) return undefined;
  try {
    return new URL(ref, base).toString();
  } catch {
    return undefined;
  }
}

function toNumber(value: string | undefined): number | undefined {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function parseResolution(value?: string): { width?: number; height?: number } {
  if (!value) return {};
  const match = value.match(/(\d+)\s*[xX]\s*(\d+)/);
  if (!match || !match[1] || !match[2]) return {};
  return { width: Number(match[1]), height: Number(match[2]) };
}

function tagValue(line: string): string {
  const idx = line.indexOf(':');
  return idx >= 0 ? line.slice(idx + 1) : '';
}

function parseMediaTag(line: string, baseUrl: string): HlsTrack | null {
  const a = parseHlsAttributes(tagValue(line));
  const type = (a.TYPE ?? '').toUpperCase();
  if (type !== 'AUDIO' && type !== 'SUBTITLES') return null;
  return {
    type: type === 'AUDIO' ? 'audio' : 'subtitles',
    groupId: a['GROUP-ID'],
    name: a.NAME,
    lang: a.LANGUAGE,
    isDefault: (a.DEFAULT ?? '').toUpperCase() === 'YES',
    url: resolveUrl(a.URI, baseUrl),
    channels: a.CHANNELS,
  };
}

function drmStatusFromKey(
  a: Record<string, string>,
): { encryption: 'none' | 'aes-128' | 'unsupported'; reason?: string; key?: HlsKeyInfo } {
  const method = (a.METHOD ?? 'NONE').toUpperCase();
  const keyFormat = a.KEYFORMAT;
  const supportedFormat = !keyFormat || keyFormat.toLowerCase() === 'identity';
  if (method === 'NONE') return { encryption: 'none' };
  if (method === 'AES-128' && supportedFormat) {
    return {
      encryption: 'aes-128',
      key: { method, uri: a.URI, iv: a.IV, keyFormat },
    };
  }
  const label =
    method.includes('SAMPLE-AES') || method.includes('SAMPLE-AES-CTR')
      ? 'Apple FairPlay/SAMPLE-AES'
      : method === 'AES-128'
        ? `AES-128 with non-standard key format "${keyFormat}"`
        : method;
  return {
    encryption: 'unsupported',
    reason: `This HLS stream is protected with ${label}. DRM-protected streams cannot be bypassed.`,
  };
}

export function parseHlsMaster(text: string, baseUrl: string): HlsInfo {
  const lines = text.split(/\r?\n/);
  const variants: HlsVariant[] = [];
  const audio: HlsTrack[] = [];
  const subtitles: HlsTrack[] = [];
  let drmReason: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (rawLine === undefined) continue;
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseHlsAttributes(tagValue(line));
      let j = i + 1;
      while (j < lines.length) {
        const candidate = lines[j]?.trim() ?? '';
        if (candidate && !candidate.startsWith('#')) break;
        j++;
      }
      if (j < lines.length) {
        const url = resolveUrl(lines[j]?.trim(), baseUrl);
        if (url) {
          const res = parseResolution(a.RESOLUTION);
          variants.push({
            url,
            rawIndex: variants.length,
            bandwidth: toNumber(a.BANDWIDTH) ?? toNumber(a['AVERAGE-BANDWIDTH']),
            width: res.width,
            height: res.height,
            fps: toNumber(a['FRAME-RATE']),
            codecs: a.CODECS,
            name: a.NAME,
            audioGroup: a.AUDIO,
            subtitleGroup: a.SUBTITLES,
          });
        }
        i = j;
      }
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const track = parseMediaTag(line, baseUrl);
      if (track) (track.type === 'audio' ? audio : subtitles).push(track);
    } else if (line.startsWith('#EXT-X-KEY:') || line.startsWith('#EXT-X-SESSION-KEY:')) {
      const status = drmStatusFromKey(parseHlsAttributes(tagValue(line)));
      if (status.encryption === 'unsupported') drmReason = status.reason;
    }
  }

  variants.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
  return {
    masterUrl: baseUrl,
    variants,
    audio,
    subtitles,
    drm: Boolean(drmReason),
    drmReason,
  };
}

export function parseHlsMediaPlaylist(text: string, url: string): HlsMediaPlaylist {
  const lines = text.split(/\r?\n/);
  const segments: HlsSegment[] = [];
  let targetDuration = 0;
  let mediaSequence = 0;
  let endList = false;
  let vod = false;
  let duration = 0;
  let pendingDuration: number | undefined;
  let pendingRange: { length: number; offset?: number } | undefined;
  let pendingDiscontinuity = false;
  let currentKey: HlsKeyInfo | undefined;
  let encryption: HlsMediaPlaylist['encryption'] = 'none';
  let drmReason: string | undefined;
  let map: HlsMediaPlaylist['map'];
  const lastRangeEndByUrl = new Map<string, number>();
  let sawAesInGroup = false;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;

    if (line.startsWith('#EXTINF:')) {
      pendingDuration = toNumber(tagValue(line).split(',')[0]);
      continue;
    }
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = toNumber(tagValue(line)) ?? targetDuration;
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = toNumber(tagValue(line)) ?? 0;
      continue;
    }
    if (line.startsWith('#EXT-X-ENDLIST')) {
      endList = true;
      continue;
    }
    if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      vod = tagValue(line).toUpperCase().includes('VOD');
      continue;
    }
    if (line.startsWith('#EXT-X-DISCONTINUITY')) {
      pendingDiscontinuity = true;
      continue;
    }
    if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const value = tagValue(line);
      const [len, off] = value.split('@');
      const length = toNumber(len);
      if (length) pendingRange = { length, offset: toNumber(off) };
      continue;
    }
    if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseHlsAttributes(tagValue(line));
      const uri = resolveUrl(a.URI, url);
      if (uri) map = { url: uri, range: a.BYTERANGE };
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      const status = drmStatusFromKey(parseHlsAttributes(tagValue(line)));
      if (status.encryption === 'none') {
        currentKey = undefined;
        sawAesInGroup = false;
      } else if (status.encryption === 'unsupported') {
        // Dual AES-128 + SAMPLE-AES playlists remain decryptable via AES-128.
        if (!sawAesInGroup) {
          encryption = 'unsupported';
          drmReason = status.reason;
        }
      } else if (status.key) {
        sawAesInGroup = true;
        encryption = 'aes-128';
        drmReason = undefined;
        currentKey = { ...status.key, uri: resolveUrl(status.key.uri, url) };
      }
      continue;
    }
    if (line.startsWith('#')) continue;

    const segmentUrl = resolveUrl(line, url);
    if (!segmentUrl) continue;
    let range: HlsSegment['range'];
    if (pendingRange) {
      const start = pendingRange.offset ?? lastRangeEndByUrl.get(segmentUrl) ?? 0;
      range = { start, end: start + pendingRange.length - 1 };
      lastRangeEndByUrl.set(segmentUrl, range.end + 1);
    }
    segments.push({
      url: segmentUrl,
      duration: pendingDuration ?? 0,
      sequence: mediaSequence + segments.length,
      range,
      key: currentKey,
      discontinuity: pendingDiscontinuity || undefined,
    });
    duration += pendingDuration ?? 0;
    pendingDuration = undefined;
    pendingRange = undefined;
    pendingDiscontinuity = false;
    sawAesInGroup = false;
  }

  return {
    url,
    targetDuration,
    segments,
    isLive: !endList && !vod,
    duration,
    endList,
    map,
    encryption,
    drmReason,
    mediaSequence,
  };
}

export function parseHlsPlaylist(text: string, url: string): HlsParseResult {
  const isMaster = /^\s*#EXT-X-STREAM-INF:/im.test(text) || /^\s*#EXT-X-MEDIA:/im.test(text);
  if (isMaster) return { type: 'master', info: parseHlsMaster(text, url) };
  return { type: 'media', playlist: parseHlsMediaPlaylist(text, url) };
}

export function hlsSegmentFormat(playlist: HlsMediaPlaylist): 'ts' | 'fmp4' | 'unknown' {
  if (playlist.map) return 'fmp4';
  const last = playlist.segments[playlist.segments.length - 1];
  if (!last) return 'unknown';
  const path = (last.url.split('?')[0] ?? '').toLowerCase();
  if (path.endsWith('.m4s') || path.endsWith('.mp4') || path.endsWith('.m4v') || path.endsWith('.cmfv')) {
    return 'fmp4';
  }
  if (path.endsWith('.ts') || path.endsWith('.m2ts')) return 'ts';
  return 'unknown';
}
