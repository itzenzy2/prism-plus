/** Messages between content scripts / popup / options and the background (field `kind`). */
import type { ElementSource, MediaItem } from './media';
import type { MediaGroup, MediaOption, PageEvent, PageMeta } from './moss';
import type { BatchKind, VideoStream } from './protocol';
import type { StoredState } from './settings';

export type ConnectionState = 'unknown' | 'connected' | 'app_down' | 'host_missing' | 'error';

export interface MseCaptureStatus {
  available: boolean;
  recording: boolean;
  bytes: number;
  videoBytes: number;
  audioBytes: number;
  chunks: number;
  mimes: string[];
  hasInit: boolean;
}

export interface ConnectionInfo {
  state: ConnectionState;
  appVersion?: string;
  error?: string;
  errorCode?: string;
  checkedAt?: number;
}

export interface VideoOption {
  id: string;
  label: string;
  detail?: string;
  /** `element` = a source of the hovered <video> itself; `stream` = anything else sniffed in the tab. */
  group: 'element' | 'video' | 'audio' | 'stream';
  /** For app-resolved formats. */
  formatId?: string;
  /** For sniffed streams. */
  stream?: VideoStream;
  maxHeight?: number;
  portrait?: boolean;
  audioOnly?: boolean;
  subtitleUrl?: string;
  drm?: boolean;
  drmReason?: string;
  estimatedSize?: boolean;
  duration?: number;
}

export interface VideoOptionsResult {
  source: 'probe' | 'sniffed';
  /** The page the app read the formats from (the hovered post on a feed); downloads use it. */
  pageUrl?: string;
  title?: string;
  options: VideoOption[];
  notice?: string;
  /** True while Prism `probeVideo` is still warming in the background to upgrade instant player formats. */
  probing?: boolean;
}

export type InternalMessage =
  | { kind: 'bypass'; url?: string; ts: number }
  | { kind: 'warmYouTubeProbe'; pageUrl: string }
  | { kind: 'videoOptions'; pageUrl: string; title: string; sources?: ElementSource[]; postUrl?: string }
  | { kind: 'videoDownload'; pageUrl: string; title: string; option: VideoOption }
  | { kind: 'downloadPageWithPrism'; tabId?: number; pageUrl: string; title?: string }
  | { kind: 'popupState'; tabId: number }
  | { kind: 'refreshStatus' }
  | { kind: 'downloadMedia'; tabId: number; key: string }
  /** The popup's Clear: forget the media found on this tab so far (#234). */
  | { kind: 'clearMedia'; tabId: number }
  | { kind: 'collect'; tabId: number; mode: BatchKind; frameId?: number }
  | { kind: 'setPaused'; paused: boolean }
  | { kind: 'openApp'; page?: 'main' | 'browserIntegration' | 'settings' }
  | { kind: 'syncSettings' }
  | { kind: 'saveSettings'; settings: unknown }
  | { kind: 'pageEvent'; event: PageEvent; pageUrl?: string }
  | { kind: 'pageMeta'; meta: PageMeta }
  | { kind: 'popupGroups'; tabId: number }
  | {
      kind: 'downloadGroupOption';
      tabId: number;
      tabUrl?: string;
      option: MediaOption;
      group: MediaGroup;
      overrides?: { audioOnly?: boolean; directFallback?: boolean };
      audioOnly?: boolean;
      directFallback?: boolean;
    }
  | { kind: 'toggleSiteExcluded'; host: string; excluded?: boolean; tabId?: number }
  | { kind: 'setExtensiveDetection'; enabled: boolean; tabId?: number }
  | { kind: 'setCompactPopup'; compact: boolean }
  | { kind: 'rescanTab'; tabId: number }
  | { kind: 'hideGroup'; tabId: number; groupId: string }
  | { kind: 'unhideGroup'; tabId: number; groupId: string }
  | { kind: 'unhideAllGroups'; tabId: number }
  | { kind: 'mseControl'; tabId: number; action: 'start' | 'stop' | 'save' | 'clear' | 'status'; title?: string }
  | {
      kind: 'downloadGroupsBulk';
      tabId: number;
      tabUrl?: string;
      items: Array<{ group: MediaGroup; option: MediaOption }>;
    };

export interface PopupState {
  connection: ConnectionInfo;
  media: MediaItem[];
  state: StoredState;
  tabUrl?: string;
}

export interface PopupGroupsState {
  groups: MediaGroup[];
  hiddenIds: string[];
  tabId: number;
  tabUrl: string;
  pageTitle: string;
  siteExcluded: boolean;
  extensiveDetection: boolean;
  compactPopup: boolean;
  /** True while background `probeVideo` / YouTube format inspection is still in flight. */
  probing?: boolean;
  /** Live MSE buffer recorder state on this tab (when MediaSource buffers are active). */
  mseCapture?: MseCaptureStatus;
  state: StoredState;
  connection: ConnectionInfo;
  appVersion?: string;
}

export interface ActionResult {
  ok: boolean;
  error?: string;
  count?: number;
}
