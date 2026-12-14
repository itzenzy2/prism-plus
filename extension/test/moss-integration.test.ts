import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DetectedMedia, MediaGroup, MediaOption } from '../src/shared/moss';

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
}));

const { fetchTextResource, fetchRangeResource } = await import('../src/background/probe-net');
const { withSessionHeaders, clearStaleRules } = await import('../src/background/dnr');
const { downloadGroupOption, sendVideo } = await import('../src/background/video');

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
});
