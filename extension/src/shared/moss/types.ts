/** Shared data model for Moss-ported pure media detection, parsing, and grouping. */

export type MediaKind = 'direct' | 'hls' | 'dash' | 'audio' | 'subtitles' | 'blob';
export type DetectionOrigin = 'network' | 'page' | 'media-element' | 'manual' | 'native';

/* ------------------------------ HLS ------------------------------------- */

export interface HlsVariant {
  url: string;
  bandwidth?: number;
  width?: number;
  height?: number;
  fps?: number;
  codecs?: string;
  name?: string;
  audioGroup?: string;
  subtitleGroup?: string;
}

export interface HlsTrack {
  url?: string;
  groupId?: string;
  name?: string;
  lang?: string;
  isDefault?: boolean;
  type: 'audio' | 'subtitles';
  channels?: string;
}

export interface HlsKeyInfo {
  method: string;
  uri?: string;
  iv?: string;
  keyFormat?: string;
}

export interface HlsSegment {
  url: string;
  duration: number;
  sequence: number;
  range?: { start: number; end: number };
  key?: HlsKeyInfo;
  discontinuity?: boolean;
}

export interface HlsMediaPlaylist {
  url: string;
  targetDuration: number;
  segments: HlsSegment[];
  isLive: boolean;
  duration: number;
  endList: boolean;
  map?: { url: string; range?: string };
  encryption: 'none' | 'aes-128' | 'unsupported';
  drmReason?: string;
  mediaSequence: number;
}

export interface HlsInfo {
  masterUrl: string;
  variants: HlsVariant[];
  audio: HlsTrack[];
  subtitles: HlsTrack[];
  media?: HlsMediaPlaylist;
  isLive?: boolean;
  duration?: number;
  drm?: boolean;
  drmReason?: string;
  segmentFormat?: 'ts' | 'fmp4' | 'unknown';
}

export type HlsParseResult =
  | { type: 'master'; info: HlsInfo }
  | { type: 'media'; playlist: HlsMediaPlaylist };

/* ------------------------------ DASH ------------------------------------ */

export interface DashSegmentTemplate {
  media: string;
  initialization?: string;
  startNumber: number;
  timescale: number;
  duration?: number;
  endNumber?: number;
  timeline?: Array<{ t: number; d: number; r: number }>;
}

export interface DashRep {
  id: string;
  type: 'video' | 'audio' | 'text';
  bandwidth?: number;
  width?: number;
  height?: number;
  fps?: number;
  codecs?: string;
  mimeType?: string;
  lang?: string;
  /** Absolute URL of the representation's BaseURL (or the MPD when none). */
  baseUrl: string;
  template?: DashSegmentTemplate;
  segmentList?: Array<{ url: string; range?: string }>;
  init?: { url: string; range?: string };
  singleFile?: boolean;
  duration?: number;
}

export interface DashInfo {
  mpdUrl: string;
  video: DashRep[];
  audio: DashRep[];
  text: DashRep[];
  isLive: boolean;
  duration?: number;
  drm?: boolean;
  drmReason?: string;
  unsupported?: string;
}

/* --------------------------- Detections -------------------------------- */

export interface DetectedMedia {
  id: string;
  tabId: number;
  url: string;
  kind: MediaKind;
  origin: DetectionOrigin;
  pageUrl: string;
  pageTitle: string;
  host: string;
  title?: string;
  thumbnail?: string;
  poster?: string;
  contentType?: string;
  size?: number;
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  /**
   * YouTube only: the qualities the player can actually serve, as YouTube
   * labels them (the short side, so a portrait 1080x1920 video reports 1080).
   */
  qualityHeights?: number[];
  /**
   * YouTube only: the video is taller than wide. yt-dlp stores such a stream's
   * `height` as the long side (1080x1920 reports 1920), so the native format
   * filter has to cap on `width` instead of `height`.
   */
  portrait?: boolean;
  codecs?: string;
  hasAudio?: boolean;
  /**
   * The page plays this media muted and either loops it or autoplays it — the
   * background-clip/ambient profile. Popup scoring sorts such cards to the
   * bottom regardless of size or duration.
   */
  ambientLoop?: boolean;
  /** The single card representing the YouTube video currently being watched. */
  youtube?: boolean;
  isLive?: boolean;
  drm?: boolean;
  drmReason?: string;
  hls?: HlsInfo;
  dash?: DashInfo;
  segmentCount?: number;
  requestCount?: number;
  probeState?: 'pending' | 'done' | 'failed';
  error?: string;
  supported?: boolean;
  unsupportedReason?: string;
  discoveredAt: number;
  lastSeenAt: number;
  headers?: Record<string, string>;
}

/* ----------------------------- Grouping -------------------------------- */

export type GroupBucket = 'hls' | 'dash' | 'direct' | 'audio' | 'subtitles';
export type OptionRole = 'video' | 'audio' | 'subtitles';

export interface MediaOption {
  id: string;
  role: OptionRole;
  detectionId: string;
  /** Optional secondary label, e.g. an audio track language/name. */
  label?: string;
  height?: number;
  fps?: number;
  bandwidth?: number;
  size?: number;
  estimatedSize?: boolean;
  url?: string;
  repId?: string;
  lang?: string;
  codecs?: string;
  isDefault?: boolean;
}

export interface MediaGroup {
  id: string;
  bucket: GroupBucket;
  detections: DetectedMedia[];
  primary: DetectedMedia;
  title: string;
  pageUrl: string;
  host: string;
  thumbnail?: string;
  duration?: number;
  isLive: boolean;
  drm: boolean;
  hasVideo: boolean;
  hasAudio: boolean;
  /**
   * Probable ambient/asset clip rather than the page's main video (tiny byte
   * size or very short duration). Noise cards sort below main media.
   */
  noisy: boolean;
  options: MediaOption[];
}

/* ----------------------------- Page Events ----------------------------- */

export interface PageEvent {
  kind: 'media' | 'manifest' | 'fetch' | 'xhr' | 'mse';
  url?: string;
  contentType?: string;
  width?: number;
  height?: number;
  duration?: number;
  poster?: string;
  mime?: string;
  isBlob?: boolean;
  /** Element state for the media hooks; used to spot ambient background clips. */
  muted?: boolean;
  loop?: boolean;
  autoplay?: boolean;
  frameUrl?: string;
}

export interface PageMeta {
  url: string;
  title?: string;
  poster?: string;
  favicon?: string;
}

/* ------------------------------ Filtering ------------------------------ */

export type FilterType = 'hls' | 'dash' | 'direct' | 'audio' | 'subtitles';
export type SortMode = 'newest' | 'resolution' | 'size' | 'duration';

export interface FilterState {
  types: FilterType[];
  minHeight: number;
  sort: SortMode;
}
