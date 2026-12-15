import { describe, expect, it, vi } from 'vitest';
import { extractMediaUrlsFromText } from '../src/content/dom-scan';
import { applyFilenameTemplate } from '../src/shared/settings';
import {
  ALL_FILTER_TYPES,
  canonicalYouTubeUrl,
  classifyContentType,
  classifyUrl,
  dashInitSegment,
  dashRepLabel,
  dashSegments,
  defaultOptionId,
  detectionId,
  filenameFromContentDisposition,
  filterGroups,
  findMoovOffsets,
  formatBytes,
  formatDuration,
  formatResolution,
  groupDetections,
  groupIsNoise,
  heightFromUrl,
  hlsSegmentFormat,
  isYouTubeMediaUrl,
  isYouTubeUrl,
  looksLikeManifestUrl,
  looksLikeMediaMagic,
  looseUrlKey,
  maxGroupHeight,
  mergeDetection,
  optionSizeLabel,
  parseDashAttributes,
  parseDashManifest,
  parseHlsAttributes,
  parseHlsMaster,
  parseHlsMediaPlaylist,
  parseHlsPlaylist,
  parseIsoDuration,
  parseMp4Metadata,
  parseMp4Tail,
  parseWebmDuration,
  readYouTubeQualities,
  sameMediaPage,
  sameYouTubePage,
  youtubeNativeFormat,
  youtubeQualityLadder,
  youtubeThumbnail,
  youtubeTitle,
  youtubeVideoId,
  type DashRep,
  type DetectedMedia,
  type HlsVariant,
} from '../src/shared/moss';

/* ----------------------------- Test Helpers ----------------------------- */

function media(patch: Partial<DetectedMedia> = {}): DetectedMedia {
  const now = 1_700_000_000_000;
  const url = patch.url ?? 'https://cdn.test/video.mp4';
  return {
    id: patch.id ?? detectionId(patch.kind ?? 'direct', url),
    tabId: 1,
    url,
    kind: 'direct',
    origin: 'network',
    pageUrl: 'https://site.test/watch',
    pageTitle: 'Watch',
    host: 'cdn.test',
    title: 'Example video',
    discoveredAt: now,
    lastSeenAt: now,
    supported: true,
    ...patch,
  };
}

function hlsVariant(height: number, bandwidth = 1_000_000): HlsVariant {
  return {
    url: `https://cdn.test/${height}/index.m3u8`,
    height,
    bandwidth,
    codecs: 'avc1.64001f,mp4a.40.2',
  };
}

function dashRep(id: string, type: 'video' | 'audio', height?: number): DashRep {
  return {
    id,
    type,
    height: type === 'video' ? (height ?? 1080) : undefined,
    bandwidth: type === 'video' ? 4_000_000 : 128_000,
    baseUrl: 'https://cdn.test/dash/',
  };
}

/* ------------------------ Synthetic MP4 Builders ------------------------ */

function mp4Box(type: string, content: Uint8Array): Uint8Array {
  const out = new Uint8Array(8 + content.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, out.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(content, 8);
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function mp4FullBox(type: string, version: number, payload: Uint8Array): Uint8Array {
  const content = new Uint8Array(4 + payload.length);
  content[0] = version;
  content.set(payload, 4);
  return mp4Box(type, content);
}

function mp4Mvhd(timescale: number, duration: number): Uint8Array {
  const p = new Uint8Array(92);
  const v = new DataView(p.buffer);
  v.setUint32(8, timescale);
  v.setUint32(12, duration);
  return mp4FullBox('mvhd', 0, p);
}

function mp4Mdhd(timescale: number, duration: number): Uint8Array {
  const p = new Uint8Array(16);
  const v = new DataView(p.buffer);
  v.setUint32(8, timescale);
  v.setUint32(12, duration);
  return mp4FullBox('mdhd', 0, p);
}

function mp4Hdlr(handler: string): Uint8Array {
  const p = new Uint8Array(16);
  for (let i = 0; i < 4; i++) p[4 + i] = handler.charCodeAt(i);
  return mp4FullBox('hdlr', 0, p);
}

function mp4Stsd(codec: string): Uint8Array {
  const content = new Uint8Array(8);
  new DataView(content.buffer).setUint32(0, 1);
  const entry = new Uint8Array(8);
  new DataView(entry.buffer).setUint32(0, 8);
  for (let i = 0; i < 4; i++) entry[4 + i] = codec.charCodeAt(i);
  return mp4FullBox('stsd', 0, concatBytes([content, entry]));
}

function mp4Trak(kind: 'vide' | 'soun', codec: string, width = 0, height = 0): Uint8Array {
  const tkhdPayload = new Uint8Array(80);
  const view = new DataView(tkhdPayload.buffer);
  view.setUint32(12, 1);
  view.setUint32(16, 10_000);
  view.setUint32(72, width * 65536);
  view.setUint32(76, height * 65536);
  const minf = mp4Box('minf', mp4Box('stbl', mp4Stsd(codec)));
  return mp4Box(
    'trak',
    concatBytes([
      mp4FullBox('tkhd', 0, tkhdPayload),
      mp4Box('mdia', concatBytes([mp4Mdhd(1000, 10_000), mp4Hdlr(kind), minf])),
    ]),
  );
}

function makeSyntheticMp4(withMoov = true): Uint8Array {
  const ftypPayload = new Uint8Array(12);
  ftypPayload.set([0x69, 0x73, 0x6f, 0x6d], 0); // major_brand: isom
  // bytes 4..7: minor_version (0)
  ftypPayload.set([0x6d, 0x70, 0x34, 0x32], 8); // compatible_brands[0]: mp42
  const ftyp = mp4Box('ftyp', ftypPayload);
  if (!withMoov) return ftyp;
  const moov = mp4Box(
    'moov',
    concatBytes([mp4Mvhd(1000, 12_000), mp4Trak('vide', 'avc1', 1920, 1080), mp4Trak('soun', 'mp4a')]),
  );
  return concatBytes([ftyp, moov]);
}

/* ================================= HLS ================================== */

describe('HLS parsing', () => {
  const master = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,AUTOSELECT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="subs/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=1200000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
video/360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,FRAME-RATE=60.000,CODECS="avc1.640028,mp4a.40.2",AUDIO="aud",SUBTITLES="subs"
video/1080.m3u8
`;

  it('parses master playlists, sorts variants descending, and extracts tracks', () => {
    const result = parseHlsPlaylist(master, 'https://cdn.test/hls/master.m3u8');
    expect(result.type).toBe('master');
    if (result.type !== 'master') return;
    const { info } = result;
    expect(info.variants).toHaveLength(2);
    expect(info.variants[0]).toMatchObject({
      url: 'https://cdn.test/hls/video/1080.m3u8',
      width: 1920,
      height: 1080,
      fps: 60,
      bandwidth: 5_000_000,
      audioGroup: 'aud',
      subtitleGroup: 'subs',
    });
    expect(info.variants[1]?.height).toBe(360);
    expect(info.audio[0]).toMatchObject({
      type: 'audio',
      lang: 'en',
      isDefault: true,
      url: 'https://cdn.test/hls/audio/en.m3u8',
    });
    expect(info.subtitles[0]).toMatchObject({
      type: 'subtitles',
      lang: 'en',
      url: 'https://cdn.test/hls/subs/en.m3u8',
    });
  });

  it('preserves rawIndex matching original master playlist order when sorting ascending variants', () => {
    const ascendingMaster = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
video/360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
video/720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
video/1080.m3u8
`;
    const info = parseHlsMaster(ascendingMaster, 'https://cdn.test/hls/master.m3u8');
    expect(info.variants.map((v) => ({ height: v.height, rawIndex: v.rawIndex }))).toEqual([
      { height: 1080, rawIndex: 2 },
      { height: 720, rawIndex: 1 },
      { height: 360, rawIndex: 0 },
    ]);
  });

  it('detects FairPlay / SAMPLE-AES DRM on master and media playlists', () => {
    const drmMaster = master.replace(
      '#EXT-X-VERSION:6',
      '#EXT-X-VERSION:6\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://key",KEYFORMAT="com.apple.streamingkeydelivery"',
    );
    const info = parseHlsMaster(drmMaster, 'https://cdn.test/hls/master.m3u8');
    expect(info.drm).toBe(true);
    expect(info.drmReason).toMatch(/FairPlay|SAMPLE-AES/i);

    const drmMedia = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-KEY:METHOD=SAMPLE-AES-CTR,URI="skd://x"
#EXTINF:6,
seg-1.m4s
#EXT-X-ENDLIST
`;
    const playlist = parseHlsMediaPlaylist(drmMedia, 'https://cdn.test/x.m3u8');
    expect(playlist.encryption).toBe('unsupported');
    expect(playlist.drmReason).toMatch(/DRM/i);
  });

  it('distinguishes AES-128 from SAMPLE-AES and resolves relative keys with quoted commas', () => {
    expect(parseHlsAttributes('METHOD=AES-128,URI="key?a=1,b=2",IV=0x01')).toEqual({
      METHOD: 'AES-128',
      URI: 'key?a=1,b=2',
      IV: '0x01',
    });

    const enc = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-PLAYLIST-TYPE:VOD
#EXT-X-KEY:METHOD=AES-128,URI="../keys/k1.bin?a=1,b=2",IV=0x00000000000000000000000000000001
#EXTINF:6.0,
../seg/1.ts
#EXTINF:4.5,
#EXT-X-BYTERANGE:1000@5000
../seg/2.ts
#EXT-X-ENDLIST
`;
    const p = parseHlsMediaPlaylist(enc, 'https://cdn.test/a/b/index.m3u8');
    expect(p.encryption).toBe('aes-128');
    expect(p.isLive).toBe(false);
    expect(p.endList).toBe(true);
    expect(p.duration).toBeCloseTo(10.5);
    expect(p.segments).toHaveLength(2);
    expect(p.segments[0]?.key?.uri).toBe('https://cdn.test/a/keys/k1.bin?a=1,b=2');
    expect(p.segments[0]?.key?.iv).toBe('0x00000000000000000000000000000001');
    expect(p.segments[1]?.sequence).toBe(11);
    expect(p.segments[1]?.range).toEqual({ start: 5000, end: 5999 });
    expect(hlsSegmentFormat(p)).toBe('ts');
  });

  it('detects live playlists and fMP4 segment formats', () => {
    const live = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXTINF:4,
seg-1.m4s
`;
    const parsed = parseHlsPlaylist(live, 'https://cdn.test/live/index.m3u8');
    expect(parsed.type).toBe('media');
    if (parsed.type !== 'media') return;
    expect(parsed.playlist.isLive).toBe(true);
    expect(parsed.playlist.endList).toBe(false);
    expect(parsed.playlist.map?.url).toBe('https://cdn.test/live/init.mp4');
    expect(hlsSegmentFormat(parsed.playlist)).toBe('fmp4');
  });
});

/* ================================= DASH ================================= */

describe('DASH parsing', () => {
  const mpd = `<?xml version="1.0" encoding="utf-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT0H0M30.000S">
  <BaseURL>https://cdn.test/dash/</BaseURL>
  <Period id="p0">
    <BaseURL>period1/</BaseURL>
    <AdaptationSet contentType="video" mimeType="video/mp4" segmentAlignment="true">
      <BaseURL>sets/</BaseURL>
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1"
        media="$RepresentationID$/seg-$Number%03d$.m4s"
        initialization="$RepresentationID$/init.mp4"/>
      <Representation id="v720" bandwidth="1500000" width="1280" height="720" codecs="avc1.4d401f"/>
      <Representation id="v1080" bandwidth="3000000" width="1920" height="1080" codecs="avc1.640028">
        <BaseURL>uhd/</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
      <SegmentTemplate timescale="1000" duration="4000" startNumber="1"
        media="a/$RepresentationID$/seg-$Number$.m4s"
        initialization="a/$RepresentationID$/init.mp4"/>
      <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
    </AdaptationSet>
  </Period>
</MPD>`;

  it('parses ISO-8601 durations and DASH attributes', () => {
    expect(parseIsoDuration('PT1H2M3.5S')).toBeCloseTo(3723.5);
    expect(parseIsoDuration('PT30S')).toBe(30);
    expect(parseIsoDuration('P1DT2H')).toBe(93600);
    expect(parseIsoDuration('PT')).toBeUndefined();
    expect(parseIsoDuration('garbage')).toBeUndefined();
    expect(parseDashAttributes(`id="v1" width='1920'`)).toEqual({ id: 'v1', width: '1920' });
  });

  it('cascades BaseURL across MPD, Period, AdaptationSet, and Representation without shadowing', () => {
    const info = parseDashManifest(mpd, 'https://origin.test/manifest.mpd');
    expect(info.isLive).toBe(false);
    expect(info.duration).toBeCloseTo(30);
    expect(info.video.map((v) => v.id)).toEqual(['v1080', 'v720']);
    // v1080 has <BaseURL>uhd/</BaseURL> inside AdaptationSet <BaseURL>sets/</BaseURL> inside Period <BaseURL>period1/</BaseURL>
    expect(info.video[0]?.baseUrl).toBe('https://cdn.test/dash/period1/sets/uhd/');
    // v720 inherits sets/ and must NOT be shadowed by v1080's uhd/
    expect(info.video[1]?.baseUrl).toBe('https://cdn.test/dash/period1/sets/');
    expect(dashInitSegment(info.video[1]!)?.url).toBe(
      'https://cdn.test/dash/period1/sets/v720/init.mp4',
    );
    const segs = dashSegments(info.video[1]!, info.duration);
    expect(segs).toHaveLength(8);
    expect(segs[0]?.url).toBe('https://cdn.test/dash/period1/sets/v720/seg-001.m4s');
    expect(dashRepLabel(info.video[0]!)).toBe('1080p (1920×1080)');
    expect(dashRepLabel(info.audio[0]!)).toBe('128 kbps');
  });

  it('expands SegmentTemplate with SegmentTimeline repeats and implicit t', () => {
    const timelineMpd = `<MPD type="static" mediaPresentationDuration="PT14S">
      <BaseURL>https://cdn.test/dash/</BaseURL>
      <Period>
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <SegmentTemplate timescale="1000" media="v/$RepresentationID$/$Time$.m4s">
            <SegmentTimeline><S t="0" d="4000" r="2"/><S d="2000"/></SegmentTimeline>
          </SegmentTemplate>
          <Representation id="v1080" bandwidth="3000000" width="1920" height="1080"/>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const info = parseDashManifest(timelineMpd, 'https://cdn.test/m.mpd');
    const segs = dashSegments(info.video[0]!, info.duration);
    expect(segs.map((s) => s.url)).toEqual([
      'https://cdn.test/dash/v/v1080/0.m4s',
      'https://cdn.test/dash/v/v1080/4000.m4s',
      'https://cdn.test/dash/v/v1080/8000.m4s',
      'https://cdn.test/dash/v/v1080/12000.m4s',
    ]);
  });

  it('detects Widevine DRM and live dynamic MPDs', () => {
    const drmMpd = mpd
      .replace('type="static"', 'type="dynamic"')
      .replace(
        '<Representation id="v720"',
        '<ContentProtection schemeIdUri="urn:uuid:EDEF8BA9-79D6-4ACE-A3C8-27DCD51D21ED"/><Representation id="v720"',
      );
    const info = parseDashManifest(drmMpd, 'https://cdn.test/manifest.mpd');
    expect(info.isLive).toBe(true);
    expect(info.drm).toBe(true);
    expect(info.drmReason).toMatch(/Widevine/);
  });

  it('supports SegmentList and single-file SegmentBase representations', () => {
    const combinedMpd = `<MPD mediaPresentationDuration="PT10S"><Period>
      <AdaptationSet contentType="video" mimeType="video/mp4">
        <Representation id="v" bandwidth="1000" width="640" height="360">
          <SegmentList timescale="1" duration="5">
            <Initialization sourceURL="init.mp4"/>
            <SegmentURL media="s1.m4s"/>
            <SegmentURL media="s2.m4s"/>
          </SegmentList>
        </Representation>
      </AdaptationSet>
      <AdaptationSet contentType="audio" mimeType="audio/mp4">
        <Representation id="a" bandwidth="128000">
          <BaseURL>audio.mp4</BaseURL>
          <SegmentBase indexRange="0-1000"/>
        </Representation>
      </AdaptationSet>
    </Period></MPD>`;
    const info = parseDashManifest(combinedMpd, 'https://cdn.test/path/manifest.mpd');
    expect(info.video[0]?.segmentList?.map((s) => s.url)).toEqual([
      'https://cdn.test/path/s1.m4s',
      'https://cdn.test/path/s2.m4s',
    ]);
    expect(info.video[0]?.init?.url).toBe('https://cdn.test/path/init.mp4');
    expect(info.audio[0]?.singleFile).toBe(true);
    expect(info.audio[0]?.baseUrl).toBe('https://cdn.test/path/audio.mp4');
    expect(dashSegments(info.audio[0]!, 10)).toEqual([]);
  });

  it('sets rawIndex matching raw MPD video representation order when sorting ascending representations', () => {
    const ascendingMpd = `<MPD type="static" mediaPresentationDuration="PT10S">
      <Period>
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <SegmentTemplate timescale="1" duration="5" media="$RepresentationID$/$Number$.m4s"/>
          <Representation id="v360" bandwidth="800000" width="640" height="360"/>
          <Representation id="v1080" bandwidth="4000000" width="1920" height="1080"/>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const info = parseDashManifest(ascendingMpd, 'https://cdn.test/manifest.mpd');
    expect(info.video.map((v) => ({ id: v.id, height: v.height, rawIndex: v.rawIndex }))).toEqual([
      { id: 'v1080', height: 1080, rawIndex: 1 },
      { id: 'v360', height: 360, rawIndex: 0 },
    ]);
  });
});

/* =========================== MP4 & WebM Probes ========================== */

describe('MP4 & WebM binary metadata parsing', () => {
  it('parses faststart ftyp + moov head metadata', () => {
    const meta = parseMp4Metadata(makeSyntheticMp4(true));
    expect(meta).not.toBeNull();
    expect(meta!.durationSec).toBeCloseTo(12);
    expect(meta!.width).toBe(1920);
    expect(meta!.height).toBe(1080);
    expect(meta!.hasVideo).toBe(true);
    expect(meta!.hasAudio).toBe(true);
    expect(meta!.videoCodec).toBe('avc1');
    expect(meta!.audioCodec).toBe('mp4a');
    expect(meta!.brands).toContain('isom');
    expect(meta!.brands).toContain('mp42');
  });

  it('returns null when moov is absent from head bytes', () => {
    expect(parseMp4Metadata(makeSyntheticMp4(false))).toBeNull();
    expect(parseMp4Metadata(new Uint8Array([1, 2, 3]))).toBeNull();
  });

  it('recovers trailing moov from a tail Range window, skipping fake mdat moov fourCCs', () => {
    const ftypOnly = makeSyntheticMp4(false);
    const full = makeSyntheticMp4(true);
    const moov = full.subarray(ftypOnly.length);

    const payload = new Uint8Array(2048);
    // Plant a bogus size=8 'moov' header inside the trailing mdat payload window.
    payload.set([0, 0, 0, 8, 0x6d, 0x6f, 0x6f, 0x76], 1600);
    const file = concatBytes([mp4Box('mdat', payload), moov]);
    const window = file.subarray(file.length - 1200);

    expect(findMoovOffsets(window).length).toBeGreaterThanOrEqual(2);
    const meta = parseMp4Tail(window);
    expect(meta).not.toBeNull();
    expect(meta!.width).toBe(1920);
    expect(meta!.height).toBe(1080);
    expect(meta!.hasVideo).toBe(true);
    expect(meta!.hasAudio).toBe(true);
    expect(meta!.durationSec).toBeCloseTo(12);
  });

  it('parses a truncated trailing moov window when video trak precedes audio trak', () => {
    const ftypOnly = makeSyntheticMp4(false);
    const moov = makeSyntheticMp4(true).subarray(ftypOnly.length);
    const truncatedMoov = moov.subarray(0, moov.length - 24);
    const mdatTail = mp4Box('mdat', new Uint8Array(512)).subarray(448);
    const meta = parseMp4Tail(concatBytes([mdatTail, truncatedMoov]));
    expect(meta).not.toBeNull();
    expect(meta!.width).toBe(1920);
    expect(meta!.height).toBe(1080);
    expect(meta!.hasVideo).toBe(true);
  });

  it('extracts WebM EBML float32 and float64 durations with TimestampScale', () => {
    // Default Matroska TimestampScale = 1_000_000 ns (1 ms per tick) => 42500 ticks = 42.5 s
    const f32 = new Uint8Array(16);
    f32[0] = 0x18;
    f32[1] = 0x53;
    f32[2] = 0x80;
    f32[3] = 0x67;
    f32[4] = 0x44;
    f32[5] = 0x89;
    f32[6] = 0x84; // VINT size 4 (float32)
    new DataView(f32.buffer).setFloat32(7, 42_500);
    expect(parseWebmDuration(f32)).toBeCloseTo(42.5);

    // Explicit TimestampScale = 500_000 ns (0.5 ms) + Float64 duration = 200_000 ticks => 100 s
    const f64 = new Uint8Array(32);
    f64[0] = 0x1a;
    f64[1] = 0x45;
    f64[2] = 0xdf;
    f64[3] = 0xa3;
    // TimestampScale (0x2AD7B1), VINT size 3 (0x83), value 0x07A120 (500_000)
    f64[4] = 0x2a;
    f64[5] = 0xd7;
    f64[6] = 0xb1;
    f64[7] = 0x83;
    f64[8] = 0x07;
    f64[9] = 0xa1;
    f64[10] = 0x20;
    // Duration (0x4489), VINT size 8 (0x88), float64 200_000
    f64[11] = 0x44;
    f64[12] = 0x89;
    f64[13] = 0x88;
    new DataView(f64.buffer).setFloat64(14, 200_000);
    expect(parseWebmDuration(f64)).toBeCloseTo(100);
  });
});

/* =============================== YouTube ================================ */

describe('YouTube helpers', () => {
  it('parses video IDs, canonical URLs, titles, thumbnails, and sameYouTubePage', () => {
    expect(youtubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42s')).toBe('dQw4w9WgXcQ');
    expect(youtubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(youtubeVideoId('https://youtu.be/dQw4w9WgXcQ?si=abc')).toBe('dQw4w9WgXcQ');
    expect(youtubeVideoId('https://www.youtube.com/feed/subscriptions')).toBeUndefined();

    expect(canonicalYouTubeUrl('https://youtu.be/dQw4w9WgXcQ?t=10')).toBe(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    );
    expect(canonicalYouTubeUrl('https://example.com/v')).toBeUndefined();

    expect(youtubeTitle('Blender - Logo & Symbol - YouTube')).toBe('Blender - Logo & Symbol');
    expect(youtubeThumbnail('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(
      'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
    );

    expect(
      sameYouTubePage(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=5s',
        'https://youtu.be/dQw4w9WgXcQ',
      ),
    ).toBe(true);
    expect(
      sameYouTubePage(
        'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        'https://www.youtube.com/watch?v=abcdefghijk',
      ),
    ).toBe(false);
    expect(sameYouTubePage('https://example.com/a', 'https://example.com/a')).toBe(false);
  });

  it('computes portrait-aware quality ladders and native yt-dlp format strings', () => {
    expect(youtubeQualityLadder(2160)).toEqual([2160, 1440, 1080, 720, 480, 360, 240, 144]);
    // Portrait 1080x1920 capped by long side 1920 snaps down cleanly to 1440 (no 1920p row)
    expect(youtubeQualityLadder(1920)).toEqual([1440, 1080, 720, 480, 360, 240, 144]);
    expect(youtubeQualityLadder(undefined)).toEqual([1080, 720, 480, 360, 240, 144]);

    expect(youtubeNativeFormat('2160', false)).toBe('bv*[height<=2160]+ba/b[height<=2160]');
    expect(youtubeNativeFormat('1080', true)).toBe('bv*[width<=1080]+ba/b[width<=1080]');
    expect(youtubeNativeFormat(undefined, true)).toBe('bv*+ba/b');
  });

  it('identifies YouTube page hosts vs googlevideo/ytimg media hosts', () => {
    expect(isYouTubeUrl('https://music.youtube.com/watch?v=dQw4w9WgXcQ')).toBe(true);
    expect(isYouTubeUrl('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ')).toBe(false);
    expect(isYouTubeMediaUrl('https://rr1---sn-abc.googlevideo.com/videoplayback?expire=1')).toBe(
      true,
    );
    expect(isYouTubeMediaUrl('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')).toBe(true);
    expect(isYouTubeMediaUrl('https://www.youtube.com/api/timedtext?v=abc')).toBe(true);
    expect(isYouTubeMediaUrl('https://cdn.example.com/video.mp4')).toBe(false);
  });

  it('readYouTubeQualities unions player response short-side qualities and available levels', async () => {
    const fakePlayer = {
      getPlayerResponse: () => ({
        videoDetails: { videoId: 'dQw4w9WgXcQ' },
        streamingData: {
          formats: [{ width: 720, height: 1280 }],
          adaptiveFormats: [{ width: 1080, height: 1920 }],
        },
      }),
      getAvailableQualityLevels: () => ['hd720', 'large'],
    };
    const fakeVideo = { videoWidth: 720, videoHeight: 1280 };
    vi.stubGlobal('document', {
      getElementById: (id: string) => (id === 'movie_player' ? fakePlayer : null),
      querySelector: (sel: string) => (sel === 'video' ? fakeVideo : null),
    });
    try {
      const res = await readYouTubeQualities('dQw4w9WgXcQ');
      expect(res.heights).toEqual([1080, 720, 480]);
      expect(res.height).toBe(720);
      expect(res.portrait).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/* =================== Dedupe, Grouping, Noise, Filter ==================== */

describe('Classification, dedupe, grouping, noise & filtering', () => {
  it('strips volatile tokens in looseUrlKey and produces stable detectionId', () => {
    const urlA = 'https://cdn.test/movie.mp4?id=42&token=aaa&expires=100#t=10';
    const urlB = 'https://cdn.test/movie.mp4?id=42&token=bbb&Signature=xyz#t=90';
    expect(looseUrlKey(urlA)).toBe(looseUrlKey(urlB));
    expect(detectionId('direct', urlA)).toBe(detectionId('direct', urlB));
    expect(detectionId('direct', urlA)).not.toBe(detectionId('hls', urlA));
    expect(detectionId('direct', urlA)).not.toBe(
      detectionId('direct', 'https://cdn.test/movie.mp4?id=43&token=aaa'),
    );

    expect(classifyUrl('https://cdn.test/master.m3u8').kind).toBe('hls');
    expect(classifyContentType('application/dash+xml')).toBe('dash');
    expect(classifyUrl('https://site.com/watch/clip.mp4', 'text/html; charset=utf-8').kind).toBeUndefined();
    expect(classifyUrl('https://site.com/watch/clip.mp4', 'application/json').kind).toBeUndefined();
    expect(classifyUrl('https://site.com/watch/clip.mp4', 'image/png').kind).toBeUndefined();
    expect(classifyUrl('https://site.com/watch/clip.mp4', 'video/mp4').kind).toBe('direct');
    expect(heightFromUrl('https://cdn.test/720p/clip.mp4')).toBe(720);
    expect(heightFromUrl('https://cdn.test/clip.mp4?quality=1080p')).toBe(1080);
  });

  it('merges observations without downgrading probeState or replacing title with host', () => {
    const existing = media({
      id: 'd_orig',
      discoveredAt: 1000,
      lastSeenAt: 1000,
      title: 'Real Movie',
      host: 'cdn.test',
      probeState: 'done',
      width: 1920,
      headers: { Referer: 'https://site.test/' },
    });
    const next = media({
      id: 'd_new',
      discoveredAt: 5000,
      title: 'cdn.test',
      host: 'cdn.test',
      probeState: 'failed',
      width: undefined,
      size: 50_000_000,
    });
    const merged = mergeDetection(existing, next);
    expect(merged.id).toBe('d_orig');
    expect(merged.discoveredAt).toBe(1000);
    expect(merged.title).toBe('Real Movie');
    expect(merged.probeState).toBe('done');
    expect(merged.width).toBe(1920);
    expect(merged.size).toBe(50_000_000);
    expect(merged.headers).toEqual({ Referer: 'https://site.test/' });
  });

  it('collapses multi-quality direct MP4s into one group', () => {
    const groups = groupDetections([
      media({
        id: 'd720',
        url: 'https://cdn.test/clip-720p.mp4',
        height: 720,
        duration: 120.2,
        size: 12_000_000,
      }),
      media({
        id: 'd1080',
        url: 'https://cdn.test/clip-1080p.mp4',
        height: 1080,
        duration: 120.0,
        size: 25_000_000,
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.options.map((o) => o.height)).toEqual([1080, 720]);
    expect(defaultOptionId(groups[0]!)).toBe('d:d1080');
    expect(maxGroupHeight(groups[0]!)).toBe(1080);
    expect(optionSizeLabel(groups[0]!.options[0]!)).toBe('23.8 MB');
  });

  it('scores ambientLoop and tiny clips as noise and sorts !noisy ahead of noisy in filterGroups', () => {
    const now = 1_700_000_000_000;
    const groups = groupDetections([
      media({
        id: 'ambient',
        url: 'https://cdn.test/hero-loop.mp4',
        title: 'Hero loop',
        size: 120_000_000,
        duration: 600,
        height: 1080,
        ambientLoop: true,
        lastSeenAt: now + 500, // newer than main!
      }),
      media({
        id: 'tiny',
        url: 'https://cdn.test/tiny.mp4',
        title: 'Tiny clip',
        size: 500_000,
        duration: 30,
        lastSeenAt: now + 400,
      }),
      media({
        id: 'main',
        url: 'https://cdn.test/main-feature.mp4',
        title: 'Main feature',
        size: 80_000_000,
        duration: 600,
        height: 720,
        lastSeenAt: now,
      }),
    ]);

    expect(groupIsNoise([media({ ambientLoop: true, size: 120_000_000 })])).toBe(true);
    expect(groupIsNoise([media({ kind: 'hls', duration: 2 })])).toBe(false);

    const filtered = filterGroups(groups, '', {
      types: ALL_FILTER_TYPES,
      minHeight: 0,
      sort: 'newest',
    });
    expect(filtered[0]?.primary.id).toBe('main');
    expect(filtered[0]?.noisy).toBe(false);
    expect(filtered.slice(1).every((g) => g.noisy)).toBe(true);

    const byRes = filterGroups(groups, '', {
      types: ALL_FILTER_TYPES,
      minHeight: 0,
      sort: 'resolution',
    });
    expect(byRes[0]?.primary.id).toBe('main');
  });

  it('overrides page list with the single clean YouTube card when present', () => {
    const groups = groupDetections([
      media({
        id: 'yt-main',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'Clean YT Card',
        duration: 213,
        height: 1080,
        qualityHeights: [2160, 1080, 720],
        youtube: true,
      }),
      media({
        id: 'noise',
        url: 'https://cdn.test/ad-loop.mp4',
        duration: 2,
      }),
      media({
        id: 'hls-side',
        kind: 'hls',
        url: 'https://cdn.test/other.m3u8',
        hls: { masterUrl: 'https://cdn.test/other.m3u8', variants: [hlsVariant(720)], audio: [], subtitles: [] },
      }),
      media({
        id: 'dash-side',
        kind: 'dash',
        url: 'https://cdn.test/other.mpd',
        dash: { mpdUrl: 'https://cdn.test/other.mpd', video: [dashRep('v1', 'video')], audio: [], text: [], isLive: false },
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.primary.id).toBe('yt-main');
    expect(groups[0]?.options.filter((o) => o.role === 'video').map((o) => o.height)).toEqual([
      2160, 1440, 1080, 720, 480, 360, 240, 144,
    ]);
    expect(groups[0]?.options.filter((o) => o.role === 'audio').map((o) => o.formatId)).toEqual(['a-m4a', 'a-mp3']);
    expect(groups[0]?.options.find((o) => o.isDefault)?.height).toBe(1080);
  });

  it('emits rich YouTube options with sizes, codecs, fps, HDR, and audio sizes from youtubeFormats + youtubeAudio', () => {
    const groups = groupDetections([
      media({
        id: 'yt-rich',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'Rich YT',
        duration: 213,
        height: 1080,
        youtube: true,
        youtubeFormats: [
          { height: 2160, fps: 60, hdr: true, vcodec: 'VP9', size: 320_000_000, estimatedSize: false },
          { height: 1080, fps: 30, vcodec: 'H.264', size: 65_000_000, estimatedSize: false },
        ],
        youtubeAudio: {
          m4aSize: 3_400_000,
          mp3EstSize: 5_112_000,
          estimatedSize: false,
        },
      }),
    ]);
    expect(groups).toHaveLength(1);
    const opts = groups[0]!.options;
    expect(opts).toHaveLength(4);
    expect(opts[0]).toMatchObject({
      role: 'video',
      height: 2160,
      fps: 60,
      hdr: true,
      codecs: 'VP9',
      size: 320_000_000,
      formatId: 'v2160p60-hdr',
      isDefault: false,
    });
    expect(opts[1]).toMatchObject({
      role: 'video',
      height: 1080,
      fps: 30,
      codecs: 'H.264',
      size: 65_000_000,
      formatId: 'v1080p',
      isDefault: true,
    });
    expect(opts[2]).toMatchObject({
      role: 'audio',
      label: 'Audio · M4A',
      formatId: 'a-m4a',
      size: 3_400_000,
    });
    expect(opts[3]).toMatchObject({
      role: 'audio',
      label: 'Audio · MP3',
      formatId: 'a-mp3',
      size: 5_112_000,
    });
  });

  it('emits exact Prism formatIds, labels, details, and sizes when probedFormats is populated', () => {
    const groups = groupDetections([
      media({
        id: 'yt-probed',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        title: 'Probed YT',
        height: 1080,
        youtube: true,
        probedFormats: [
          {
            id: '137+140',
            label: '1080p · H.264',
            note: 'MP4 · 64.2 MB',
            kind: 'video',
            height: 1080,
            fps: 30,
            codecs: 'H.264',
            size: 67_318_579,
            estimatedSize: false,
          },
          {
            id: 'a-m4a',
            label: 'Audio · M4A',
            note: 'M4A · ~3.4 MB',
            kind: 'audio',
            codecs: 'AAC',
            size: 3_565_158,
            estimatedSize: true,
          },
        ],
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.options).toEqual([
      expect.objectContaining({
        role: 'video',
        formatId: '137+140',
        label: '1080p · H.264',
        detail: 'MP4 · 64.2 MB',
        size: 67_318_579,
        isDefault: true,
      }),
      expect.objectContaining({
        role: 'audio',
        formatId: 'a-m4a',
        label: 'Audio · M4A',
        detail: 'M4A · ~3.4 MB',
        size: 3_565_158,
      }),
    ]);
  });

  it('marks standalone blob MSE detections unsupported with empty options and suppresses them when real video exists', () => {
    const blob = media({
      id: 'blob-1',
      kind: 'blob',
      url: 'blob:prism-mse:https://site.test/abc',
      supported: false,
      unsupportedReason: 'MSE blob placeholder',
    });
    const standalone = groupDetections([blob]);
    expect(standalone).toHaveLength(1);
    expect(standalone[0]?.supported).toBe(false);
    expect(standalone[0]?.options).toEqual([]);

    const withReal = groupDetections([
      blob,
      media({
        id: 'real-hls',
        kind: 'hls',
        url: 'https://cdn.test/master.m3u8',
        hls: { masterUrl: 'https://cdn.test/master.m3u8', variants: [hlsVariant(720)], audio: [], subtitles: [] },
      }),
    ]);
    expect(withReal).toHaveLength(1);
    expect(withReal[0]?.primary.id).toBe('real-hls');
  });

  it('suppresses a child HLS media playlist when its parent master playlist is already detected', () => {
    const childUrl = 'https://cdn.test/vod/1440p60/index-dvr.m3u8?token=abc';
    const master = media({
      id: 'hls-master',
      kind: 'hls',
      url: 'https://cdn.test/vod/master.m3u8',
      hls: {
        masterUrl: 'https://cdn.test/vod/master.m3u8',
        variants: [
          { url: childUrl, height: 1440, bandwidth: 8_000_000, rawIndex: 0 },
          { url: 'https://cdn.test/vod/720p/index-dvr.m3u8', height: 720, bandwidth: 3_000_000, rawIndex: 1 },
        ],
        audio: [],
        subtitles: [],
      },
    });
    const child = media({
      id: 'hls-child',
      kind: 'hls',
      url: 'https://cdn.test/vod/1440p60/index-dvr.m3u8?token=xyz',
      hls: {
        masterUrl: 'https://cdn.test/vod/1440p60/index-dvr.m3u8?token=xyz',
        variants: [],
        audio: [],
        subtitles: [],
      },
    });
    const groups = groupDetections([child, master]);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.primary.id).toBe('hls-master');
    expect(groups[0]?.options.filter((o) => o.role === 'video')).toHaveLength(2);
  });

  it('formats bytes, durations, and resolutions cleanly', () => {
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(undefined)).toBe('—');
    expect(formatDuration(3723)).toBe('1:02:03');
    expect(formatDuration(95)).toBe('1:35');
    expect(formatResolution(1920, 1080)).toBe('1080p');
    expect(formatResolution(1080, 1920)).toBe('1080p');
    expect(formatResolution(3840, 2160)).toBe('4K');
    expect(formatResolution(undefined, undefined)).toBe('—');
  });

  it('detects extensionless manifest hints, Content-Disposition filenames, and container magic bytes', () => {
    expect(looksLikeManifestUrl('https://cdn.example/api/hls/master?sig=abc')).toBe(true);
    expect(looksLikeManifestUrl('https://cdn.example/stream/playlist?id=9')).toBe(true);
    expect(looksLikeManifestUrl('https://cdn.example/static/playlist.js')).toBe(false);
    expect(looksLikeManifestUrl('https://cdn.example/api/manifest.json')).toBe(false);

    expect(filenameFromContentDisposition('attachment; filename="clip_1080p.mp4"')).toBe('clip_1080p.mp4');
    expect(filenameFromContentDisposition("inline; filename*=UTF-8''live%20stream.m3u8")).toBe('live stream.m3u8');
    expect(filenameFromContentDisposition('inline')).toBeUndefined();

    const mp4Bytes = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
    const webmBytes = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81]);
    const htmlBytes = new TextEncoder().encode('<!doctype html><html></html>');
    expect(looksLikeMediaMagic(mp4Bytes)).toBe('mp4');
    expect(looksLikeMediaMagic(webmBytes)).toBe('webm');
    expect(looksLikeMediaMagic(htmlBytes)).toBeNull();
  });

  it('builds exact options for non-YouTube probedFormats cards and keeps embedded YouTube alongside page videos', () => {
    const vimeoProbed = media({
      id: 'vimeo-1',
      url: 'https://vimeo.com/123456789',
      pageUrl: 'https://vimeo.com/123456789',
      host: 'vimeo.com',
      title: 'Short Film',
      duration: 4, // short clip, but probedFormats must never be marked noisy
      probedFormats: [
        { id: 'v1080p', label: '1080p · MP4', note: 'MP4 · ~28 MB', kind: 'video', height: 1080, size: 28_000_000 },
        { id: 'v720p', label: '720p · MP4', note: 'MP4 · ~14 MB', kind: 'video', height: 720, size: 14_000_000 },
        { id: 'a-mp3', label: 'MP3 · audio only', note: 'MP3 · ~1.2 MB', kind: 'audio', size: 1_200_000 },
      ],
    });
    const [vimeoGroup] = groupDetections([vimeoProbed]);
    expect(vimeoGroup?.noisy).toBe(false);
    expect(vimeoGroup?.options.map((o) => o.formatId)).toEqual(['v1080p', 'v720p', 'a-mp3']);

    // Embedded YouTube on a third-party article must NOT wipe out the article's own MP4.
    const embedGroups = groupDetections([
      media({
        id: 'yt-embed',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        pageUrl: 'https://blog.example.com/article',
        youtube: true,
        embedded: true,
        qualityHeights: [1080, 720],
      }),
      media({
        id: 'article-mp4',
        url: 'https://blog.example.com/demo.mp4',
        pageUrl: 'https://blog.example.com/article',
        size: 12_000_000,
      }),
    ]);
    expect(embedGroups).toHaveLength(2);
  });

  it('pairs split video-only and standalone audio MP4s, dedupes non-YT probed cards, and keeps probed cards visible when MP4 filter is off', () => {
    const splitGroups = groupDetections([
      media({
        id: 'split-v',
        url: 'https://cdn.example.com/media/clip-video-1080p.mp4',
        pageUrl: 'https://example.com/post/1',
        title: 'My Clip',
        height: 1080,
        duration: 120,
        hasAudio: false,
        size: 32_000_000,
      }),
      media({
        id: 'split-a',
        kind: 'audio',
        url: 'https://cdn.example.com/media/clip-audio.m4a',
        pageUrl: 'https://example.com/post/1',
        title: 'My Clip',
        duration: 120.4,
        hasAudio: true,
        size: 2_400_000,
      }),
    ]);
    expect(splitGroups).toHaveLength(1);
    expect(splitGroups[0]!.hasAudio).toBe(true);
    expect(splitGroups[0]!.options[0]).toMatchObject({
      role: 'video',
      audioUrl: 'https://cdn.example.com/media/clip-audio.m4a',
    });
    expect(splitGroups[0]!.options.some((o) => o.role === 'audio' && o.url === 'https://cdn.example.com/media/clip-audio.m4a')).toBe(true);

    // Non-YouTube probedFormats card suppresses redundant raw sniffed HLS on same page
    const deduped = groupDetections([
      media({
        id: 'twitch-probed',
        url: 'https://www.twitch.tv/videos/12345',
        pageUrl: 'https://www.twitch.tv/videos/12345',
        host: 'twitch.tv',
        title: 'VOD Title',
        probedFormats: [{ id: '1080p60', label: '1080p60', kind: 'video', height: 1080, fps: 60 }],
      }),
      media({
        id: 'twitch-hls',
        kind: 'hls',
        url: 'https://usher.ttvnw.net/vod/12345.m3u8',
        pageUrl: 'https://www.twitch.tv/videos/12345',
        host: 'twitch.tv',
        title: 'VOD Title',
        hls: { masterUrl: 'https://usher.ttvnw.net/vod/12345.m3u8', variants: [], audio: [], subtitles: [] },
      }),
    ]);
    expect(deduped).toHaveLength(1);
    expect(deduped[0]!.primary.id).toBe('twitch-probed');

    // Unchecking `direct` (MP4) must NOT hide probed/YouTube cards
    const filtered = filterGroups(deduped, '', {
      types: ['hls', 'dash', 'audio', 'subtitles'],
      minHeight: 0,
      sort: 'newest',
    });
    expect(filtered).toHaveLength(1);
  });

  it('handles dual AES-128+SAMPLE-AES HLS, Representation-level DASH types, disguised PNG MPEG-TS magic, embedded JSON URLs, and smart filename templates', () => {
    const dualHls = `#EXTM3U
#EXT-X-VERSION:6
#EXT-X-TARGETDURATION:4
#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/k.bin"
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://fairplay"
#EXTINF:4,
seg0.ts
#EXT-X-ENDLIST`;
    const parsedDual = parseHlsMediaPlaylist(dualHls, 'https://cdn.example/dual/index.m3u8');
    expect(parsedDual.encryption).toBe('aes-128');

    const repOnlyMpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT30S">
  <Period>
    <AdaptationSet>
      <Representation id="v1" mimeType="video/webm" bandwidth="1500000" width="1280" height="720" frameRate="60/1">
        <BaseURL>v.webm</BaseURL>
      </Representation>
    </AdaptationSet>
    <AdaptationSet>
      <Representation id="a1" mimeType="audio/webm" bandwidth="128000">
        <BaseURL>a.webm</BaseURL>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;
    const dash = parseDashManifest(repOnlyMpd, 'https://cdn.example/live/manifest.mpd');
    expect(dash.video).toHaveLength(1);
    expect(dash.video[0]!.fps).toBe(60);
    expect(dash.audio).toHaveLength(1);

    // Disguised PNG header wrapping MPEG-TS 0x47 packets (3 sync packets)
    const fakePngTs = new Uint8Array(16 + 188 * 3);
    fakePngTs.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    fakePngTs[16] = 0x47;
    fakePngTs[16 + 188] = 0x47;
    fakePngTs[16 + 376] = 0x47;
    expect(looksLikeMediaMagic(fakePngTs)).toBe('ts');
    expect(looksLikeMediaMagic(new Uint8Array([0xff, 0xf1, 0x50, 0x80, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('mp3');

    const jsonBlob = '{"playback":"https:\\/\\/cdn.example.com\\/v\\/master.m3u8?a=1\\u0026b=2","mp4":"https://cdn.example.com/clip.mp4"}';
    expect(extractMediaUrlsFromText(jsonBlob, 'https://example.com')).toEqual([
      'https://cdn.example.com/v/master.m3u8?a=1&b=2',
      'https://cdn.example.com/clip.mp4',
    ]);

    expect(
      applyFilenameTemplate('{host} - {title} [{quality}].{ext}', {
        title: 'Demo: Part 1/2',
        quality: '1080p',
        host: 'vimeo.com',
        ext: 'mp4',
      }),
    ).toBe('vimeo.com - Demo Part 1 2 [1080p].mp4');
  });

  it('detects twitch-2k-vercel relayed 1440p60 manifests, preserves them across Twitch ?t= updates, and prefers 1440p60 over 1080p yt-dlp probes', () => {
    const relayUrl =
      'https://my-twitch-relay.vercel.app/api/relay?usher=https%3A%2F%2Fusher.ttvnw.net%2Fvod%2F2654321.m3u8%3Fnauthsig%3Dabc%26supported_codecs%3Dav1,h265,h264';
    expect(looksLikeManifestUrl(relayUrl)).toBe(true);

    expect(
      sameMediaPage('https://www.twitch.tv/videos/2654321', 'https://www.twitch.tv/videos/2654321?t=00h05m12s'),
    ).toBe(true);
    expect(
      sameMediaPage('https://www.twitch.tv/videos/2654321', 'https://www.twitch.tv/videos/9999999'),
    ).toBe(false);

    // Local yt-dlp probe returns 1080p60 max; twitch-2k-vercel relay sniffs 1440p60 (even with ?t= query diff)
    const groups = groupDetections([
      media({
        id: 'twitch-ytdlp-1080',
        url: 'https://www.twitch.tv/videos/2654321',
        pageUrl: 'https://www.twitch.tv/videos/2654321',
        host: 'twitch.tv',
        title: 'VOD Stream',
        thumbnail: 'https://static-cdn.jtvnw.net/thumb.jpg',
        duration: 7200,
        probedFormats: [
          { id: '1080p60', label: '1080p60', kind: 'video', height: 1080, fps: 60 },
          { id: '720p60', label: '720p60', kind: 'video', height: 720, fps: 60 },
        ],
      }),
      media({
        id: 'twitch-2k-hls',
        kind: 'hls',
        url: relayUrl,
        pageUrl: 'https://www.twitch.tv/videos/2654321?t=00h01m00s',
        host: 'twitch.tv',
        title: 'HLS stream',
        height: 1440,
        hls: {
          masterUrl: relayUrl,
          variants: [
            {
              url: 'https://d1m7jfoe9zdc1j.cloudfront.net/vod/1440p60/index-dvr.m3u8',
              width: 2560,
              height: 1440,
              fps: 60,
              bandwidth: 9_200_000,
              codecs: 'hvc1.1.6.L150.90,mp4a.40.2',
            },
            {
              url: 'https://d1m7jfoe9zdc1j.cloudfront.net/vod/1080p60/index-dvr.m3u8',
              width: 1920,
              height: 1080,
              fps: 60,
              bandwidth: 6_200_000,
              codecs: 'avc1.64002A,mp4a.40.2',
            },
          ],
          audio: [],
          subtitles: [],
        },
      }),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.primary.id).toBe('twitch-2k-hls');
    expect(groups[0]!.title).toBe('VOD Stream');
    expect(groups[0]!.thumbnail).toBe('https://static-cdn.jtvnw.net/thumb.jpg');
    expect(groups[0]!.options[0]!.height).toBe(1440);
  });
});
