/** Shared data model for Moss-ported pure media detection, parsing, and grouping. */

export type MediaKind = 'direct' | 'hls' | 'dash' | 'audio' | 'subtitles' | 'blob';
export type DetectionOrigin = 'network' | 'page' | 'media-element' | 'manual' | 'native';

/* ------------------------------ HLS ------------------------------------- */

export interface HlsVariant {
  url: string;
  /** 0-based index of this `#EXT-X-STREAM-INF` in raw master playlist order (matches Rust `VariantSelection::Index`). */
  rawIndex?: number;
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
  /** 0-based index of this video representation in raw MPD order (matches Rust `VariantSelection::Index`). */
  rawIndex?: number;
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
  multiPeriod?: boolean;
  unsupported?: string;
}

/* --------------------------- Detections -------------------------------- */

export interface YouTubeFormatInfo {
  /** Short-side quality rung (`1080`, `2160`, `720`, etc.). */
  height: number;
  width?: number;
  /** Raw format height (`1920` for portrait `1080x1920`). */
  rawHeight?: number;
  fps?: number;
  hdr?: boolean;
  vcodec?: string;
  container?: string;
  /** Combined video + best audio bytes (exact `contentLength` when available, else bitrate estimate). */
  size?: number;
  estimatedSize?: boolean;
  qualityLabel?: string;
}

export interface YouTubeAudioInfo {
  m4aSize?: number;
  opusSize?: number;
  mp3EstSize?: number;
  estimatedSize?: boolean;
}

export interface ProbedVideoFormat {
  id: string;
  label: string;
  note?: string;
  kind: 'video' | 'audio';
  height?: number;
  fps?: number;
  hdr?: boolean;
  codecs?: string;
  size?: number;
  estimatedSize?: boolean;
}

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
  /** YouTube only: real formats extracted at 0 ms from `#movie_player.getPlayerResponse()`. */
  youtubeFormats?: YouTubeFormatInfo[];
  /** YouTube only: audio stream byte sizes extracted from `#movie_player.getPlayerResponse()`. */
  youtubeAudio?: YouTubeAudioInfo;
  /** Exact formats returned by Prism Plus `probeVideo` (`yt-dlp -J`) when warm. */
  probedFormats?: ProbedVideoFormat[];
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
  /** True when discovered inside an embedded iframe on a non-YouTube host page. */
  embedded?: boolean;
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
  hdr?: boolean;
  bandwidth?: number;
  size?: number;
  estimatedSize?: boolean;
  url?: string;
  /** Optional paired audio URL for split video+audio progressive/M4S streams (e.g. Reddit/Vimeo/Bilibili). */
  audioUrl?: string;
  repId?: string;
  /** Raw 0-based manifest index matching Rust `VariantSelection::Index`. */
  variantIndex?: number;
  /** Exact Prism `Choice.id` (e.g. `v1080p60`, `a-m4a`) when known. */
  formatId?: string;
  /** Secondary note from Prism `probeVideo` (e.g. `MP4 · ~159 MB`). */
  detail?: string;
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
  supported: boolean;
  unsupportedReason?: string;
  error?: string;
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
  kind: 'media' | 'manifest' | 'fetch' | 'xhr' | 'mse' | 'embed';
  url?: string;
  contentType?: string;
  mediaTag?: 'video' | 'audio';
  title?: string;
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
  /** Live MSE recorder state emitted by MAIN-world hooks. */
  mseStatus?: {
    available: boolean;
    recording: boolean;
    bytes: number;
    videoBytes: number;
    audioBytes: number;
    chunks: number;
    mimes: string[];
    hasInit: boolean;
  };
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
