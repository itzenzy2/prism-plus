/**
 * Minimal MP4/ISO-BMFF and WebM metadata reader. Reads the moov atom from the
 * first bytes of a file (faststart videos), or from a tail window for
 * non-faststart files whose moov sits at the end, and extracts duration,
 * dimensions and codec fourCCs. Returns null when the moov box is not present.
 */

export interface Mp4Track {
  type: 'video' | 'audio' | 'other';
  codec?: string;
  width?: number;
  height?: number;
  duration?: number;
  timescale?: number;
}

export interface Mp4Metadata {
  durationSec?: number;
  width?: number;
  height?: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec?: string;
  audioCodec?: string;
  brands: string[];
  tracks: Mp4Track[];
}

interface Box {
  type: string;
  start: number;
  end: number;
  contentStart: number;
}

function byteAt(data: Uint8Array, offset: number): number {
  return data[offset] ?? 0;
}

function readU32(data: Uint8Array, offset: number): number {
  return (
    ((byteAt(data, offset) << 24) >>> 0) +
    (byteAt(data, offset + 1) << 16) +
    (byteAt(data, offset + 2) << 8) +
    byteAt(data, offset + 3)
  );
}

function readU64(data: Uint8Array, offset: number): number {
  const hi = readU32(data, offset);
  const lo = readU32(data, offset + 4);
  return hi * 0x100000000 + lo;
}

function readFourCC(data: Uint8Array, offset: number): string {
  return String.fromCharCode(
    byteAt(data, offset),
    byteAt(data, offset + 1),
    byteAt(data, offset + 2),
    byteAt(data, offset + 3),
  );
}

function iterateBoxes(data: Uint8Array, start: number, end: number): Box[] {
  const boxes: Box[] = [];
  let offset = start;
  let guard = 0;
  while (offset + 8 <= end && guard++ < 512) {
    let size = readU32(data, offset);
    const type = readFourCC(data, offset + 4);
    let contentStart = offset + 8;
    if (size === 1) {
      if (offset + 16 > end) break;
      size = readU64(data, offset + 8);
      contentStart = offset + 16;
    } else if (size === 0) {
      size = end - offset;
    }
    if (size < 8 || offset + size > end) break;
    boxes.push({ type, start: offset, end: offset + size, contentStart });
    offset += size;
  }
  return boxes;
}

const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'udta']);

function findBox(data: Uint8Array, parent: Box | null, type: string, depth = 5): Box | undefined {
  const start = parent ? parent.contentStart : 0;
  const end = parent ? parent.end : data.length;
  for (const child of iterateBoxes(data, start, end)) {
    if (child.type === type) return child;
    if (depth > 0 && CONTAINER_BOXES.has(child.type)) {
      const found = findBox(data, child, type, depth - 1);
      if (found) return found;
    }
  }
  return undefined;
}

function parseTkhd(data: Uint8Array, box: Box): { width?: number; height?: number } {
  const p = box.contentStart;
  if (p >= box.end) return {};
  const version = byteAt(data, p);
  const widthOffset = version === 1 ? 88 : 76;
  const w = p + widthOffset;
  if (w + 8 > box.end) return {};
  return {
    width: Math.round(readU32(data, w) / 65536) || undefined,
    height: Math.round(readU32(data, w + 4) / 65536) || undefined,
  };
}

function parseMvhd(data: Uint8Array, box: Box): { durationSec?: number } {
  const p = box.contentStart;
  if (p >= box.end) return {};
  const version = byteAt(data, p);
  if (version === 1 && p + 32 <= box.end) {
    const timescale = readU32(data, p + 20);
    const duration = readU64(data, p + 24);
    return { durationSec: timescale ? duration / timescale : undefined };
  }
  if (p + 20 <= box.end) {
    const timescale = readU32(data, p + 12);
    const duration = readU32(data, p + 16);
    return { durationSec: timescale ? duration / timescale : undefined };
  }
  return {};
}

function parseMdhd(data: Uint8Array, box: Box): { duration?: number; timescale?: number } {
  const p = box.contentStart;
  if (p >= box.end) return {};
  const version = byteAt(data, p);
  if (version === 1 && p + 32 <= box.end) {
    return { timescale: readU32(data, p + 20), duration: readU64(data, p + 24) };
  }
  if (p + 20 <= box.end) {
    return { timescale: readU32(data, p + 12), duration: readU32(data, p + 16) };
  }
  return {};
}

function parseHdlr(data: Uint8Array, box: Box): string | undefined {
  const p = box.contentStart + 8;
  if (p + 4 > box.end) return undefined;
  return readFourCC(data, p);
}

function parseStsdCodec(data: Uint8Array, box: Box): string | undefined {
  // stsd has version/flags (4), entry count (4), then the first entry box.
  const entries = iterateBoxes(data, box.contentStart + 8, box.end);
  const type = entries[0]?.type;
  if (type && /^[A-Za-z0-9]{4}$/.test(type)) return type;
  // Defensive fallback for unusual stsd layouts: scan for a known sample entry.
  const known = [
    'avc1',
    'avc3',
    'hvc1',
    'hev1',
    'vp09',
    'vp08',
    'av01',
    'mp4a',
    'Opus',
    'ac-3',
    'ec-3',
    'stpp',
    'wvtt',
  ];
  let best: { offset: number; codec: string } | undefined;
  for (const codec of known) {
    const b0 = codec.charCodeAt(0);
    const b1 = codec.charCodeAt(1);
    const b2 = codec.charCodeAt(2);
    const b3 = codec.charCodeAt(3);
    for (let i = box.contentStart; i + 4 <= box.end; i++) {
      if (data[i] === b0 && data[i + 1] === b1 && data[i + 2] === b2 && data[i + 3] === b3) {
        if (!best || i < best.offset) best = { offset: i, codec };
        break;
      }
    }
  }
  return best?.codec;
}

export function parseMp4Metadata(data: Uint8Array, brands?: string[]): Mp4Metadata | null {
  if (!data || data.length < 16) return null;
  const top = iterateBoxes(data, 0, data.length);
  const ftyp = top.find((b) => b.type === 'ftyp');
  const detectedBrands: string[] = [];
  if (ftyp) {
    const brandAt = (p: number) => {
      if (p + 4 > ftyp.end) return;
      detectedBrands.push(readFourCC(data, p));
    };
    brandAt(ftyp.contentStart);
    const count = Math.min(8, Math.floor((ftyp.end - ftyp.contentStart - 8) / 4));
    for (let i = 0; i < count; i++) brandAt(ftyp.contentStart + 8 + i * 4);
  }
  const moov = top.find((b) => b.type === 'moov');
  if (!moov) return null;
  return parseMoovMetadata(data, moov, brands ?? detectedBrands);
}

/**
 * Extract metadata from an already-located moov box. Shared by the head probe
 * (`parseMp4Metadata`) and the tail probe (`parseMp4Tail`).
 */
function parseMoovMetadata(data: Uint8Array, moov: Box, brands: string[]): Mp4Metadata {
  const mvhd = findBox(data, moov, 'mvhd');
  const meta: Mp4Metadata = {
    hasVideo: false,
    hasAudio: false,
    brands,
    tracks: [],
  };
  if (mvhd) meta.durationSec = parseMvhd(data, mvhd).durationSec;
  if (!meta.durationSec || !Number.isFinite(meta.durationSec)) delete meta.durationSec;

  for (const trak of iterateBoxes(data, moov.contentStart, moov.end)) {
    if (trak.type !== 'trak') continue;
    const tkhd = findBox(data, trak, 'tkhd');
    const mdia = findBox(data, trak, 'mdia');
    if (!mdia) continue;
    const hdlr = findBox(data, mdia, 'hdlr');
    const handler = hdlr ? parseHdlr(data, hdlr) : undefined;
    const mdhd = findBox(data, mdia, 'mdhd');
    const timing = mdhd ? parseMdhd(data, mdhd) : {};
    const stsd = findBox(data, mdia, 'stsd');
    const codec = stsd ? parseStsdCodec(data, stsd) : undefined;
    const dimensions = tkhd ? parseTkhd(data, tkhd) : {};
    const type: Mp4Track['type'] = handler === 'vide' ? 'video' : handler === 'soun' ? 'audio' : 'other';
    const track: Mp4Track = {
      type,
      codec,
      width: dimensions.width,
      height: dimensions.height,
      duration: timing.duration,
      timescale: timing.timescale,
    };
    meta.tracks.push(track);
    if (type === 'video') {
      meta.hasVideo = true;
      meta.videoCodec = meta.videoCodec ?? codec;
      if (dimensions.width && dimensions.height) {
        meta.width = dimensions.width;
        meta.height = dimensions.height;
      }
    } else if (type === 'audio') {
      meta.hasAudio = true;
      meta.audioCodec = meta.audioCodec ?? codec;
    }
  }
  return meta;
}

/**
 * Byte offsets in a window where a top-level 'moov' box header plausibly
 * begins ('moov' fourCC preceded by a sane box size). Their number is bounded
 * so a mdat window full of pseudo-random bytes cannot turn the scan into a
 * full-text search.
 */
export function findMoovOffsets(data: Uint8Array, max = 8): number[] {
  const found: number[] = [];
  for (let p = 0; p + 8 <= data.length && found.length < max; p++) {
    if (data[p + 4] !== 0x6d || data[p + 5] !== 0x6f || data[p + 6] !== 0x6f || data[p + 7] !== 0x76) {
      continue;
    }
    let size = readU32(data, p);
    if (size === 1) {
      if (p + 16 > data.length) continue;
      size = readU64(data, p + 8);
    } else if (size === 0) {
      size = data.length - p;
    }
    if (size < 8 || size > 256 * 1024 * 1024) continue;
    found.push(p);
  }
  return found;
}

/**
 * Parse MP4 metadata from a tail byte window (`Range: bytes=-N`) of a file
 * whose moov box sits at the end (non-faststart MP4s, common on CDNs). The
 * window may open mid-box (the tail of mdat) and the moov box itself may be
 * truncated by the window; mvhd/tkhd/stsd precede the sample tables, so
 * dimensions, duration and codecs are still recoverable.
 */
export function parseMp4Tail(data: Uint8Array): Mp4Metadata | null {
  if (!data || data.length < 16) return null;
  for (const offset of findMoovOffsets(data)) {
    let size = readU32(data, offset);
    let contentStart = offset + 8;
    if (size === 1) {
      if (offset + 16 > data.length) continue;
      size = readU64(data, offset + 8);
      contentStart = offset + 16;
    } else if (size === 0) {
      size = data.length - offset;
    }
    const end = Math.min(offset + size, data.length);
    if (end - contentStart < 4) continue;
    const moov: Box = { type: 'moov', start: offset, end, contentStart };
    const meta = parseMoovMetadata(data, moov, []);
    // The first fourCC match may be payload noise inside mdat; only candidates
    // that actually parse into track metadata count.
    if (meta.tracks.length > 0) return meta;
  }
  return null;
}

/** Read an unsigned big-endian integer of 1..8 bytes (EBML uint). */
function readUintBE(data: Uint8Array, offset: number, len: number): number {
  let v = 0;
  for (let i = 0; i < len; i++) {
    v = v * 256 + byteAt(data, offset + i);
  }
  return v;
}

/**
 * Extract WebM/Matroska duration in seconds from Segment/Info.
 * Handles both 4-byte Float32 (`0x84`) and 8-byte Float64 (`0x88`) EBML `Duration` (`0x4489`),
 * scaled by `TimestampScale` (`0x2AD7B1`, Matroska default 1,000,000 ns = 1 ms).
 */
export function parseWebmDuration(data: Uint8Array): number | undefined {
  // Default Matroska TimestampScale is 1,000,000 ns (1 tick = 1 ms).
  let timestampScale = 1_000_000;
  let rawDuration: number | undefined;
  const limit = Math.min(data.length, 64 * 1024);

  for (let i = 0; i + 4 < limit; i++) {
    // TimestampScale (0x2AD7B1)
    if (data[i] === 0x2a && data[i + 1] === 0xd7 && data[i + 2] === 0xb1) {
      const sizeByte = byteAt(data, i + 3);
      if ((sizeByte & 0x80) === 0x80) {
        const len = sizeByte & 0x7f;
        if (len >= 1 && len <= 8 && i + 4 + len <= limit) {
          const scale = readUintBE(data, i + 4, len);
          if (Number.isFinite(scale) && scale > 0 && scale <= 1e12) {
            timestampScale = scale;
          }
        }
      }
      continue;
    }
    // Duration (0x4489): 4-byte Float32 (size 0x84) or 8-byte Float64 (size 0x88)
    if (data[i] === 0x44 && data[i + 1] === 0x89) {
      const sizeByte = byteAt(data, i + 2);
      if ((sizeByte & 0x80) === 0x80) {
        const len = sizeByte & 0x7f;
        const valueStart = i + 3;
        if (len === 4 && valueStart + 4 <= limit) {
          const view = new DataView(data.buffer, data.byteOffset + valueStart, 4);
          const value = view.getFloat32(0);
          if (Number.isFinite(value) && value > 0) {
            rawDuration = value;
            break;
          }
        } else if (len === 8 && valueStart + 8 <= limit) {
          const view = new DataView(data.buffer, data.byteOffset + valueStart, 8);
          const value = view.getFloat64(0);
          if (Number.isFinite(value) && value > 0) {
            rawDuration = value;
            break;
          }
        }
      }
    }
  }
  if (rawDuration === undefined) return undefined;
  const seconds = (rawDuration * timestampScale) / 1e9;
  return Number.isFinite(seconds) && seconds > 0 && seconds < 1e7 ? seconds : undefined;
}
