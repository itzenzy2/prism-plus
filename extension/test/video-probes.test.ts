import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MediaItem } from '../src/shared/media';
import { parseHlsMaster, type DetectedMedia } from '../src/shared/moss';

// Instagram and JioHotstar locked accounts after the video button sent their session to yt-dlp
// on its own. No probe for an excluded or account-locking site may read the cookie store.
const getAll = vi.fn(async () => [{ name: 'sessionid', value: 's1', path: '/' }]);
const sendMessage = vi.fn(async () => undefined);
(globalThis as unknown as { chrome: unknown }).chrome = {
  runtime: { getManifest: () => ({ version: '0.0.0' }) },
  storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener: () => {} } },
  cookies: { getAll, getAllCookieStores: async () => [] },
  tabs: { sendMessage },
};

const request = vi.fn(async (_msg: { type: string; cookies?: string }, _opts?: unknown) => ({
  title: 'Probed Title',
  formats: [
    { id: 'v1080p', label: '1080p · H.264', note: 'MP4 · ~42 MB', kind: 'video' },
    { id: 'a-m4a', label: 'Audio · M4A', note: 'M4A · ~3.2 MB', kind: 'audio' },
  ],
}));
let media: MediaItem[] = [];
let detected: DetectedMedia[] = [];
const settings: { videoSites: string[]; excludedSites: string[]; filenameTemplate?: string } = {
  videoSites: ['youtube.com', 'instagram.com', 'facebook.com'],
  excludedSites: ['bank.example'],
};
vi.mock('../src/background/native', () => ({ native: { request: (msg: { type: string }, opts?: unknown) => request(msg, opts) } }));
vi.mock('../src/background/state', () => ({
  getState: async () => ({ settings }),
  getConnection: () => ({ state: 'connected' }),
}));
const upsertProbedSiteDetection = vi.fn(async (..._args: unknown[]) => {});
vi.mock('../src/background/sniffer', () => ({
  getTabMedia: async () => media,
  getTabDetected: async () => detected,
  getTabEmbedUrls: () => [],
  refreshTabYouTube: async () => {},
  setTabYouTubeProbedFormats: vi.fn(async () => {}),
  upsertProbedSiteDetection,
}));

const { clearYouTubeProbeCache, downloadGroupOption, videoOptions } = await import('../src/background/video');
const { groupDetections } = await import('../src/shared/moss');
const { cookieHeaderFor } = await import('../src/background/context');

const dash = (url: string, pageUrl: string): MediaItem => ({ key: url, url, kind: 'dash', streamKind: 'dash', name: 'master.mpd', frameUrl: pageUrl, ts: 0 } as MediaItem);
const hls = (url: string, pageUrl: string): MediaItem => ({ key: url, url, kind: 'hls', streamKind: 'hls', name: 'master.m3u8', frameUrl: pageUrl, ts: 0 } as MediaItem);
const tab = (url: string) => ({ id: 1, url, incognito: false }) as chrome.tabs.Tab;
const ask = (url: string) => videoOptions({ pageUrl: url, title: 't' }, tab(url));

beforeEach(() => {
  getAll.mockClear();
  request.mockClear();
  sendMessage.mockClear();
  clearYouTubeProbeCache();
  upsertProbedSiteDetection.mockClear();
  media = [];
  detected = [];
});

describe('video button probes', () => {
  it('reads a video site with its cookies (the mocks do see a probe)', async () => {
    await ask('https://www.youtube.com/watch?v=x');
    expect(request.mock.calls[0]![0]).toMatchObject({ type: 'probeVideo', cookies: 'sessionid=s1' });
  });

  it('sends nothing for a site on "Never capture on these sites"', async () => {
    media = [dash('https://cdn.bank.example/v.mpd', 'https://bank.example/v')];
    const res = await ask('https://bank.example/v');
    expect(res.options).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    expect(getAll).not.toHaveBeenCalled();
  });

  it('runs no yt-dlp for Instagram or Facebook even on the video sites list', async () => {
    await ask('https://www.instagram.com/reel/abc/');
    await ask('https://www.facebook.com/watch/?v=1');
    expect(request).not.toHaveBeenCalled();
    expect(getAll).not.toHaveBeenCalled();
  });

  it('reads no Hotstar manifest, but still lists the stream', async () => {
    media = [dash('https://hses9.hotstar.com/videos/hotstarint/master.mpd', 'https://www.hotstar.com/in/shows/x')];
    const res = await ask('https://www.hotstar.com/in/shows/x');
    expect(res.options).toHaveLength(1);
    expect(request).not.toHaveBeenCalled();
    expect(getAll).not.toHaveBeenCalled();
  });

  it('gives an account-locking site no cookies, not even the browser-sent ones', async () => {
    expect(await cookieHeaderFor('https://i.instagram.com/api/v1/x', false, 'sessionid=s1')).toBe('');
    expect(await cookieHeaderFor('https://www.example.com/a.mp4', false)).toBe('sessionid=s1');
  });

  it('returns instant YouTube formats/ladder + audio while warming probeVideo, then returns exact warm probe options at 0 ms', async () => {
    // 1) Without youtubeFormats populated: falls back to quality ladder + audio while warming probeVideo in background.
    const ladderRes = await ask('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(ladderRes.source).toBe('probe');
    expect(ladderRes.options.some((o) => o.formatId === 'v1080p' && o.maxHeight === 1080)).toBe(true);
    expect(ladderRes.options.some((o) => o.formatId === 'a-m4a' && o.audioOnly)).toBe(true);
    expect(ladderRes.options.some((o) => o.formatId === 'a-mp3' && o.audioOnly)).toBe(true);

    // Flush background warmYouTubeProbe microtasks.
    await new Promise((r) => setTimeout(r, 0));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![0]).toMatchObject({
      type: 'probeVideo',
      pageUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      cookies: 'sessionid=s1',
    });

    // 2) Once warm, videoOptions returns exact probeVideo options immediately with probing: false and no extra RPC.
    const warmRes = await ask('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(warmRes.source).toBe('probe');
    expect(warmRes.probing).toBe(false);
    expect(warmRes.title).toBe('Probed Title');
    expect(warmRes.options).toEqual([
      { id: 'fmt:v1080p', label: '1080p · H.264', detail: 'MP4 · ~42 MB', group: 'video', formatId: 'v1080p' },
      { id: 'fmt:a-m4a', label: 'Audio · M4A', detail: 'M4A · ~3.2 MB', group: 'audio', formatId: 'a-m4a' },
    ]);
    expect(request).toHaveBeenCalledTimes(1);

    // 3) With youtubeFormats + youtubeAudio on a cold video: returns rich formats/sizes immediately.
    clearYouTubeProbeCache();
    request.mockClear();
    detected = [
      {
        id: 'yt-rich',
        tabId: 1,
        url: 'https://www.youtube.com/watch?v=abcdefghijk',
        kind: 'direct',
        origin: 'page',
        pageUrl: 'https://www.youtube.com/watch?v=abcdefghijk',
        pageTitle: 'Rich Video',
        host: 'youtube.com',
        title: 'Rich Video',
        youtube: true,
        duration: 120,
        youtubeFormats: [
          { height: 2160, fps: 60, hdr: true, vcodec: 'VP9', container: 'MP4', size: 200_000_000, estimatedSize: false },
        ],
        youtubeAudio: { m4aSize: 2_000_000, mp3EstSize: 2_880_000, estimatedSize: false },
        discoveredAt: 1,
        lastSeenAt: 1,
      },
    ];
    const richRes = await ask('https://www.youtube.com/watch?v=abcdefghijk');
    expect(richRes.source).toBe('probe');
    expect(richRes.options[0]).toMatchObject({
      formatId: 'v2160p60-hdr',
      label: '2160p60 · HDR · VP9',
      maxHeight: 2160,
    });
    expect(richRes.options[1]).toMatchObject({ formatId: 'a-m4a', audioOnly: true });
    expect(richRes.options[2]).toMatchObject({ formatId: 'a-mp3', audioOnly: true });
  });

  it('uses already-parsed Moss variants in expandStream without calling probeStream', async () => {
    const masterUrl = 'https://cdn.example.com/hls/master.m3u8';
    const masterText = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="subs/en.vtt"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,AUDIO="aud",SUBTITLES="subs"
video/360.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=1920x1080,AUDIO="aud",SUBTITLES="subs"
video/1080.m3u8
`;
    const parsedHls = parseHlsMaster(masterText, masterUrl);
    media = [hls(masterUrl, 'https://example.com/watch')];
    detected = [
      {
        id: 'hls-1',
        tabId: 1,
        url: masterUrl,
        kind: 'hls',
        origin: 'network',
        pageUrl: 'https://example.com/watch',
        pageTitle: 'Watch',
        host: 'example.com',
        hls: parsedHls,
        duration: 60,
        supported: true,
        discoveredAt: 1,
        lastSeenAt: 1,
      },
    ];
    const res = await ask('https://example.com/watch');
    expect(request).not.toHaveBeenCalled();
    expect(res.source).toBe('sniffed');
    expect(res.options).toHaveLength(3);
    expect(res.options[0]).toMatchObject({
      label: '1080p',
      maxHeight: 1080,
      stream: expect.objectContaining({ url: masterUrl, variantIndex: 1 }),
    });
    expect(res.options[1]).toMatchObject({
      label: '360p',
      maxHeight: 360,
      stream: expect.objectContaining({ url: masterUrl, variantIndex: 0 }),
    });
    expect(res.options[2]).toMatchObject({
      label: 'Subtitles · English',
      subtitleUrl: 'https://cdn.example.com/hls/subs/en.vtt',
    });
  });

  it('shares non-YouTube probeVideo formats into the tab popup via upsertProbedSiteDetection', async () => {
    settings.videoSites = ['youtube.com', 'vimeo.com'];
    const res = await ask('https://vimeo.com/987654321');
    expect(res.source).toBe('probe');
    expect(res.options).toHaveLength(2);
    expect(upsertProbedSiteDetection).toHaveBeenCalledTimes(1);
    expect(upsertProbedSiteDetection.mock.calls[0]?.[1]).toBe('https://vimeo.com/987654321');
  });

  it('forwards audioOnly for DASH/direct audio extraction, isLive for live HLS, paired audioUrl, and custom filenameTemplate', async () => {
    settings.filenameTemplate = '{title} [{quality}].{ext}';
    const [dashGroup] = groupDetections([
      {
        id: 'dash-1',
        tabId: 1,
        url: 'https://cdn.example.com/stream.mpd',
        kind: 'dash',
        origin: 'network',
        pageUrl: 'https://example.com/watch',
        pageTitle: 'Concert',
        host: 'example.com',
        title: 'Concert',
        dash: {
          mpdUrl: 'https://cdn.example.com/stream.mpd',
          video: [{ id: 'v1', type: 'video', height: 1080, bandwidth: 4_000_000, baseUrl: 'https://cdn.example.com/v.m4s' }],
          audio: [{ id: 'a1', type: 'audio', bandwidth: 128_000, lang: 'en', baseUrl: 'https://cdn.example.com/a.m4s' }],
          text: [],
          isLive: false,
        },
        supported: true,
        discoveredAt: 1,
        lastSeenAt: 1,
      },
    ]);
    const audioOpt = dashGroup!.options.find((o) => o.role === 'audio')!;
    await downloadGroupOption(1, 'https://example.com/watch', audioOpt, dashGroup!);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'video',
        audioOnly: true,
        filename: 'Concert [audio].m4a',
        streams: [expect.objectContaining({ kind: 'dash', role: 'audio' })],
      }),
      expect.anything(),
    );

    const [liveGroup] = groupDetections([
      {
        id: 'hls-live',
        tabId: 1,
        url: 'https://cdn.example.com/live/master.m3u8',
        kind: 'hls',
        origin: 'network',
        pageUrl: 'https://example.com/live',
        pageTitle: 'Live Show',
        host: 'example.com',
        title: 'Live Show',
        isLive: true,
        hls: {
          masterUrl: 'https://cdn.example.com/live/master.m3u8',
          variants: [{ url: 'https://cdn.example.com/live/1080.m3u8', height: 1080, bandwidth: 5_000_000 }],
          audio: [],
          subtitles: [],
          isLive: true,
        },
        supported: true,
        discoveredAt: 1,
        lastSeenAt: 1,
      },
    ]);
    await downloadGroupOption(1, 'https://example.com/live', liveGroup!.options[0]!, liveGroup!);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'video',
        isLive: true,
        filename: 'Live Show [1080p].mp4',
        streams: [expect.objectContaining({ kind: 'hls', isLive: true })],
      }),
      expect.anything(),
    );

    const [pairedGroup] = groupDetections([
      {
        id: 'p-v',
        tabId: 1,
        url: 'https://cdn.example.com/video.mp4',
        kind: 'direct',
        origin: 'network',
        pageUrl: 'https://example.com/clip',
        pageTitle: 'Paired Clip',
        host: 'example.com',
        title: 'Paired Clip',
        height: 1080,
        duration: 60,
        hasAudio: false,
        size: 10_000_000,
        supported: true,
        discoveredAt: 1,
        lastSeenAt: 1,
      },
      {
        id: 'p-a',
        tabId: 1,
        url: 'https://cdn.example.com/audio.m4a',
        kind: 'audio',
        origin: 'network',
        pageUrl: 'https://example.com/clip',
        pageTitle: 'Paired Clip',
        host: 'example.com',
        title: 'Paired Clip',
        duration: 60,
        hasAudio: true,
        size: 1_000_000,
        supported: true,
        discoveredAt: 1,
        lastSeenAt: 1,
      },
    ]);
    await downloadGroupOption(1, 'https://example.com/clip', pairedGroup!.options[0]!, pairedGroup!);
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        type: 'video',
        filename: 'Paired Clip [1080p].mp4',
        streams: [
          expect.objectContaining({ url: 'https://cdn.example.com/video.mp4', audioUrl: 'https://cdn.example.com/audio.m4a' }),
          expect.objectContaining({ url: 'https://cdn.example.com/audio.m4a', role: 'audio' }),
        ],
      }),
      expect.anything(),
    );
    delete settings.filenameTemplate;
  });

  it('merges browser-unlocked 1440p60 HLS variants ahead of 1080p probeVideo options on Twitch floating button', async () => {
    settings.videoSites = ['youtube.com', 'twitch.tv'];
    const relayUrl = 'https://my-relay.vercel.app/api/relay?usher=https%3A%2F%2Fusher.ttvnw.net%2Fvod%2F2654321.m3u8';
    detected = [
      {
        id: 'twitch-2k',
        tabId: 1,
        url: relayUrl,
        kind: 'hls',
        origin: 'network',
        pageUrl: 'https://www.twitch.tv/videos/2654321',
        pageTitle: 'Twitch 2K VOD',
        host: 'twitch.tv',
        title: 'Twitch 2K VOD',
        duration: 3600,
        height: 1440,
        hls: {
          masterUrl: relayUrl,
          variants: [
            {
              url: 'https://d1m7jfoe9zdc1j.cloudfront.net/vod/1440p60/index-dvr.m3u8',
              rawIndex: 0,
              width: 2560,
              height: 1440,
              fps: 60,
              bandwidth: 9_000_000,
            },
            {
              url: 'https://d1m7jfoe9zdc1j.cloudfront.net/vod/1080p60/index-dvr.m3u8',
              rawIndex: 1,
              width: 1920,
              height: 1080,
              fps: 60,
              bandwidth: 6_000_000,
            },
          ],
          audio: [],
          subtitles: [],
        },
        supported: true,
        discoveredAt: 1,
        lastSeenAt: 1,
      },
    ];
    const res = await ask('https://www.twitch.tv/videos/2654321');
    expect(res.source).toBe('probe');
    expect(res.options[0]).toMatchObject({
      label: '1440p60',
      maxHeight: 1440,
      stream: expect.objectContaining({
        url: 'https://d1m7jfoe9zdc1j.cloudfront.net/vod/1440p60/index-dvr.m3u8',
      }),
    });
    expect(res.options.some((o) => o.formatId === 'v1080p')).toBe(true);
  });
});
