import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  groupDetections,
  parseDashManifest,
  parseHlsMaster,
  type DetectedMedia,
  type MediaGroup,
  type MediaOption,
} from '../src/shared/moss';

const nativeRequest = vi.fn(async (_msg: unknown, _opts?: unknown) => ({ ok: true, accepted: true }));
const downloadsDownload = vi.fn(async () => 1);
const getAllCookies = vi.fn(async () => [{ name: 'sid', value: 'v1', path: '/' }]);
const fetchMock = vi.fn();

(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: { getManifest: () => ({ version: '1.4.1' }) },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
  cookies: { getAll: getAllCookies, getAllCookieStores: async () => [] },
  downloads: { download: downloadsDownload },
  tabs: { get: async (id: number) => ({ id, url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', title: 'Test Video', incognito: false }) },
};
(globalThis as unknown as { fetch: unknown }).fetch = fetchMock;

vi.mock('../src/background/native', () => ({ native: { request: (msg: unknown, opts?: unknown) => nativeRequest(msg, opts) } }));
vi.mock('../src/background/state', () => ({
  getState: async () => ({ settings: { excludedSites: ['blocked.test'], videoSites: ['youtube.com'] } }),
  getConnection: () => ({ state: 'connected' }),
}));
vi.mock('../src/background/sniffer', () => ({
  getTabMedia: async () => [],
  getTabDetected: async () => [],
  refreshTabYouTube: async () => {},
  setTabYouTubeProbedFormats: async () => {},
  upsertProbedSiteDetection: async () => {},
}));

const { fetchTextResource, fetchRangeResource } = await import('../src/background/probe-net');
const { withSessionHeaders, clearStaleRules } = await import('../src/background/dnr');
const { downloadGroupOption, downloadPageWithPrism, sendVideo } = await import('../src/background/video');

beforeEach(() => {
  nativeRequest.mockReset();
  nativeRequest.mockResolvedValue({ ok: true, accepted: true });
  downloadsDownload.mockClear();
  getAllCookies.mockClear();
  fetchMock.mockReset();
});

describe('dnr & probe-net safety', () => {
  it('withSessionHeaders and clearStaleRules no-op cleanly when DNR is absent', async () => {
    await expect(clearStaleRules()).resolves.toBeUndefined();
    const res = await withSessionHeaders({ referer: 'https://example.com/' }, async () => 42);
    expect(res).toBe(42);
  });

  it('skips account-locking sites in fetchTextResource and fetchRangeResource', async () => {
    const text = await fetchTextResource('https://www.instagram.com/reel/abc/master.m3u8');
    const range = await fetchRangeResource('https://hses9.hotstar.com/video.mp4');
    expect(text.ok).toBe(false);
    expect(range.ok).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('downloadGroupOption & sendVideo extensions', () => {
  const ytDetection: DetectedMedia = {
    id: 'yt1',
    tabId: 1,
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    kind: 'direct',
    origin: 'page',
    pageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    pageTitle: 'Rick Astley',
    host: 'youtube.com',
    title: 'Rick Astley',
    youtube: true,
    portrait: true,
    qualityHeights: [1080, 720],
    discoveredAt: 1,
    lastSeenAt: 1,
  };

  const ytGroup: MediaGroup = {
    id: 'direct:yt',
    bucket: 'direct',
    detections: [ytDetection],
    primary: ytDetection,
    title: 'Rick Astley',
    pageUrl: ytDetection.pageUrl,
    host: 'youtube.com',
    isLive: false,
    drm: false,
    supported: true,
    hasVideo: true,
    hasAudio: true,
    noisy: false,
    options: [],
  };

  it('dispatches YouTube MediaGroup options with portrait-aware maxHeight and audioOnly', async () => {
    const opt: MediaOption = { id: 'y:yt1:1080', role: 'video', detectionId: 'yt1', height: 1080 };
    await downloadGroupOption(1, ytGroup.pageUrl, opt, ytGroup);
    expect(nativeRequest.mock.calls[0]![0]).toMatchObject({
      type: 'video',
      formatId: 'v1080p',
      maxHeight: 1080,
      portrait: true,
      cookies: 'sid=v1',
    });

    await downloadGroupOption(1, ytGroup.pageUrl, opt, ytGroup, { audioOnly: true });
    expect(nativeRequest.mock.calls[1]![0]).toMatchObject({
      type: 'video',
      formatId: 'a-m4a',
      audioOnly: true,
    });
  });

  it('falls back to chrome.downloads.download for subtitles and direct files when Prism is offline', async () => {
    nativeRequest.mockRejectedValue({ code: 'app_not_running', message: 'offline' });
    const subOpt: MediaOption = {
      id: 'sub:1',
      role: 'subtitles',
      detectionId: 'd1',
      url: 'https://cdn.example.com/en.vtt',
    };
    const directDetection: DetectedMedia = {
      ...ytDetection,
      id: 'd1',
      youtube: false,
      url: 'https://cdn.example.com/clip.mp4',
      pageUrl: 'https://example.com/watch',
      host: 'example.com',
    };
    const directGroup: MediaGroup = {
      ...ytGroup,
      id: 'direct:d1',
      detections: [directDetection],
      primary: directDetection,
      pageUrl: 'https://example.com/watch',
      host: 'example.com',
    };

    await downloadGroupOption(1, directGroup.pageUrl, subOpt, directGroup);
    expect(downloadsDownload).toHaveBeenCalledWith({ url: 'https://cdn.example.com/en.vtt' });

    const directOpt: MediaOption = {
      id: 'd:d1',
      role: 'video',
      detectionId: 'd1',
      height: 720,
      url: 'https://cdn.example.com/clip.mp4',
    };
    await downloadGroupOption(1, directGroup.pageUrl, directOpt, directGroup);
    expect(downloadsDownload).toHaveBeenCalledWith({ url: 'https://cdn.example.com/clip.mp4' });
  });

  it('forwards optional maxHeight, portrait, audioOnly, and subtitleUrl in sendVideo', async () => {
    await sendVideo(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      'Video',
      { id: 'yt:v720p', label: '720p', group: 'video', formatId: 'v720p', maxHeight: 720, portrait: false, audioOnly: false, subtitleUrl: 'https://cdn.example.com/en.vtt' },
      undefined,
    );
    expect(nativeRequest.mock.calls[0]![0]).toMatchObject({
      type: 'video',
      formatId: 'v720p',
      maxHeight: 720,
      portrait: false,
      audioOnly: false,
      subtitleUrl: 'https://cdn.example.com/en.vtt',
    });
  });

  it('sends raw MPD variantIndex (1 for 1080p, not sorted 0) for ascending DASH manifest', async () => {
    const ascendingMpd = `<MPD type="static" mediaPresentationDuration="PT20S">
      <Period>
        <AdaptationSet contentType="video" mimeType="video/mp4">
          <SegmentTemplate timescale="1" duration="5" media="$RepresentationID$/$Number$.m4s"/>
          <Representation id="v360" bandwidth="800000" width="640" height="360"/>
          <Representation id="v1080" bandwidth="4000000" width="1920" height="1080"/>
        </AdaptationSet>
        <AdaptationSet contentType="audio" mimeType="audio/mp4" lang="en">
          <SegmentTemplate timescale="1" duration="5" media="a/$Number$.m4s"/>
          <Representation id="a128" bandwidth="128000" codecs="mp4a.40.2"/>
        </AdaptationSet>
      </Period>
    </MPD>`;
    const mpdUrl = 'https://cdn.example.com/manifest.mpd';
    const dash = parseDashManifest(ascendingMpd, mpdUrl);
    const detection: DetectedMedia = {
      id: 'dash-asc',
      tabId: 1,
      url: mpdUrl,
      kind: 'dash',
      origin: 'network',
      pageUrl: 'https://example.com/watch',
      pageTitle: 'DASH Watch',
      host: 'example.com',
      title: 'DASH Video',
      dash,
      supported: true,
      discoveredAt: 1,
      lastSeenAt: 1,
    };
    const [group] = groupDetections([detection]);
    const opt1080 = group!.options.find((o) => o.role === 'video' && o.height === 1080)!;
    expect(opt1080.variantIndex).toBe(1);

    await downloadGroupOption(1, group!.pageUrl, opt1080, group!);
    const dashCall = nativeRequest.mock.calls[0]![0] as Record<string, unknown>;
    expect(dashCall).toMatchObject({
      type: 'video',
      streams: [
        expect.objectContaining({
          url: mpdUrl,
          kind: 'dash',
          variantIndex: 1,
        }),
      ],
    });
    expect(dashCall.maxHeight).toBeUndefined();
    expect(dashCall.audioOnly).toBeUndefined();
  });

  it('sends raw master playlist variantIndex on HLS master with separate audio', async () => {
    const masterUrl = 'https://cdn.example.com/hls/master.m3u8';
    const master = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud"
video/360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,AUDIO="aud"
video/720.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080,AUDIO="aud"
video/1080.m3u8
`;
    const hls = parseHlsMaster(master, masterUrl);
    const detection: DetectedMedia = {
      id: 'hls-sep',
      tabId: 1,
      url: masterUrl,
      kind: 'hls',
      origin: 'network',
      pageUrl: 'https://example.com/watch',
      pageTitle: 'HLS Watch',
      host: 'example.com',
      title: 'HLS Video',
      hls,
      supported: true,
      discoveredAt: 1,
      lastSeenAt: 1,
    };
    const [group] = groupDetections([detection]);
    const opt1080 = group!.options.find((o) => o.role === 'video' && o.height === 1080)!;
    expect(opt1080.variantIndex).toBe(2);

    await downloadGroupOption(1, group!.pageUrl, opt1080, group!);
    const hlsCall = nativeRequest.mock.calls[0]![0] as Record<string, unknown>;
    expect(hlsCall).toMatchObject({
      type: 'video',
      streams: [
        expect.objectContaining({
          url: masterUrl,
          kind: 'hls',
          variantIndex: 2,
        }),
      ],
    });
    expect(hlsCall.maxHeight).toBeUndefined();
    expect(hlsCall.audioOnly).toBeUndefined();
  });

  it('rejects unsupported blob MSE groups instead of sending blob: URLs to native host', async () => {
    const blobDetection: DetectedMedia = {
      id: 'blob1',
      tabId: 1,
      url: 'blob:prism-mse:https://example.com/1',
      kind: 'blob',
      origin: 'page',
      pageUrl: 'https://example.com/watch',
      pageTitle: 'Blob Watch',
      host: 'example.com',
      title: 'MSE Stream',
      supported: false,
      unsupportedReason: 'MSE stream cannot be downloaded directly',
      discoveredAt: 1,
      lastSeenAt: 1,
    };
    const [blobGroup] = groupDetections([blobDetection]);
    expect(blobGroup?.supported).toBe(false);
    await expect(
      downloadGroupOption(1, blobGroup!.pageUrl, {
        id: 'b:1',
        role: 'video',
        detectionId: 'blob1',
        url: 'blob:prism-mse:https://example.com/1',
      }, blobGroup!),
    ).rejects.toThrow(/MSE stream cannot be downloaded directly/i);
    expect(nativeRequest).not.toHaveBeenCalled();
  });

  it('downloadPageWithPrism sends { type: "video", pageUrl, streams: [] }', async () => {
    await downloadPageWithPrism(1, 'https://vimeo.com/123456', 'Vimeo Clip');
    expect(nativeRequest.mock.calls[0]![0]).toMatchObject({
      type: 'video',
      pageUrl: 'https://vimeo.com/123456',
      title: 'Vimeo Clip',
      streams: [],
      cookies: 'sid=v1',
    });

    await downloadPageWithPrism(1, 'https://youtu.be/dQw4w9WgXcQ?t=5', 'YT Clip');
    expect(nativeRequest.mock.calls[1]![0]).toMatchObject({
      type: 'video',
      pageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      streams: [],
    });
  });

  it('dispatches non-YouTube probedFormats popup selections via VideoRequest with formatId', async () => {
    const vimeoDet: DetectedMedia = {
      id: 'vm-1',
      tabId: 1,
      url: 'https://vimeo.com/112233',
      kind: 'direct',
      origin: 'native',
      pageUrl: 'https://vimeo.com/112233',
      pageTitle: 'Vimeo Demo',
      host: 'vimeo.com',
      title: 'Vimeo Demo',
      probedFormats: [
        { id: 'v1080p', label: '1080p · MP4', note: 'MP4 · ~45 MB', kind: 'video', height: 1080, size: 45_000_000 },
      ],
      supported: true,
      discoveredAt: 1,
      lastSeenAt: 1,
    };
    const [group] = groupDetections([vimeoDet]);
    const opt = group!.options[0]!;
    await downloadGroupOption(1, group!.pageUrl, opt, group!);
    expect(nativeRequest.mock.calls[0]![0]).toMatchObject({
      type: 'video',
      pageUrl: 'https://vimeo.com/112233',
      formatId: 'v1080p',
      maxHeight: 1080,
      streams: [],
    });
  });
});
