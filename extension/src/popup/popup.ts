import { api, sendInternal } from '../shared/api';
import { setDocumentLanguage, t } from '../shared/i18n';
import { icons, prismMark } from '../shared/icons';
import {
  ALL_FILTER_TYPES,
  DEFAULT_FILTERS,
  type DetectedMedia,
  type FilterState,
  type FilterType,
  type MediaGroup,
  type MediaOption,
  type SortMode,
  defaultOptionId,
  filterGroups,
  formatBytes,
  formatDuration,
  groupDetections,
  hostOf,
  maxGroupHeight,
  optionSizeLabel,
} from '../shared/moss';
import type { ActionResult, ConnectionInfo, MseCaptureStatus, PopupGroupsState } from '../shared/messages';
import type { BatchKind } from '../shared/protocol';
import { defaultState } from '../shared/settings';

if (api?.runtime?.id && api.i18n) setDocumentLanguage();

const IS_DEMO = new URLSearchParams(location.search).has('demo');
if (IS_DEMO) {
  const demoTheme = new URLSearchParams(location.search).get('theme');
  if (demoTheme === 'light' || demoTheme === 'dark') {
    document.documentElement.dataset.theme = demoTheme;
  }
}
const app = document.getElementById('app')!;

let tabId = -1;
let state: PopupGroupsState | null = null;
let busy = false;
let searchQuery = '';
let searchOpen = false;
let filters: FilterState = { ...DEFAULT_FILTERS, types: [...DEFAULT_FILTERS.types] };
let filterPanelOpen = false;
let noiseOpen = false;
let openMenuGroupId: string | null = null;
let bulkMode = false;
const selectedGroupIds = new Set<string>();
let previewGroupId: string | null = null;
let msePollTimer: ReturnType<typeof setInterval> | null = null;

/** Remembered option ID per group.id so quality selection persists across refreshes. */
const chosen = new Map<string, string>();

/** Delayed Clear commit state (3-second undo window). */
let pendingClear: { timer: ReturnType<typeof setTimeout>; groups: MediaGroup[] } | null = null;
let toastUndoAction: (() => void) | null = null;

/* ------------------------------ Utilities ------------------------------ */

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function tr(key: string, fallback: string, ...subs: string[]): string {
  if (IS_DEMO) return fallback;
  try {
    const msg = t(key as Parameters<typeof t>[0], subs.length ? subs : undefined);
    return !msg || msg === key ? fallback : msg;
  } catch {
    return fallback;
  }
}

function mutedIcon(size = 11): string {
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/></svg>`;
}

function isRestrictedUrl(url: string): boolean {
  if (!url || IS_DEMO) return false;
  return /^(chrome|edge|about|moz-extension|chrome-extension|view-source|devtools):/i.test(url);
}

function filtersAreDefault(): boolean {
  return (
    filters.types.length === ALL_FILTER_TYPES.length &&
    filters.minHeight === 0 &&
    filters.sort === 'newest'
  );
}

function chosenOptionFor(group: MediaGroup): MediaOption | undefined {
  const pickedId = chosen.get(group.id);
  if (pickedId) {
    const match = group.options.find((o) => o.id === pickedId);
    if (match) return match;
  }
  const defId = defaultOptionId(group);
  return group.options.find((o) => o.id === defId) ?? group.options[0];
}

function applyCompactAttr(compact: boolean): void {
  if (compact) document.documentElement.dataset.compact = 'true';
  else delete document.documentElement.dataset.compact;
}

/* ------------------------------ Toast ---------------------------------- */

function dismissToast(): void {
  const el = document.getElementById('toast');
  if (!el) return;
  clearTimeout(Number(el.dataset.timer));
  el.classList.remove('show');
  toastUndoAction = null;
}

function toast(text: string, opts?: { bad?: boolean; undoLabel?: string; onUndo?: () => void; durationMs?: number }): void {
  let el = document.getElementById('toast') as HTMLDivElement | null;
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    el.className = 'toast';
    el.setAttribute('role', 'status');
    document.body.append(el);
  }
  clearTimeout(Number(el.dataset.timer));
  toastUndoAction = opts?.onUndo ?? null;
  el.innerHTML = `<span class="toast-msg">${esc(text)}</span>${
    opts?.onUndo ? `<button type="button" class="toast-undo" data-toast-undo="1">${esc(opts.undoLabel ?? 'Undo')}</button>` : ''
  }`;
  el.classList.toggle('bad', Boolean(opts?.bad));
  el.classList.add('show');
  const ms = opts?.durationMs ?? (opts?.onUndo ? 3000 : 2200);
  el.dataset.timer = String(setTimeout(dismissToast, ms));
}

document.addEventListener('click', (e) => {
  const undoBtn = (e.target as HTMLElement).closest<HTMLElement>('[data-toast-undo]');
  if (undoBtn && toastUndoAction) {
    const fn = toastUndoAction;
    dismissToast();
    fn();
  }
});

/* ------------------------------ Formatting ----------------------------- */

function connectionChipHtml(c: ConnectionInfo, versionFallback?: string): string {
  const ver = c.appVersion || versionFallback;
  if (c.state === 'connected') {
    const label = `${tr('connected', 'Connected')}${ver ? ` · v${ver}` : ''}`;
    return `<span class="conn-badge ok" id="conn" data-state="connected" title="${esc(label)}" aria-label="${esc(label)}"><span class="dot"></span></span>`;
  }
  if (c.state === 'unknown') {
    const label = tr('checking', 'Checking…');
    return `<span class="conn-badge unknown" id="conn" data-state="unknown" title="${esc(label)}" aria-label="${esc(label)}"><span class="dot"></span></span>`;
  }
  const label = tr('notConnected', 'Prism Plus off');
  return `<span class="conn-badge bad" id="conn" data-state="${esc(c.state)}" title="${esc(label)}" aria-label="${esc(label)}"><span class="dot"></span><span>Off</span></span>`;
}

function alertCardHtml(c: ConnectionInfo): string {
  if (c.state === 'connected' || c.state === 'unknown') return '';
  const missing = c.state === 'host_missing';
  const title = missing ? tr('integrationMissing', 'Browser integration isn’t installed') : tr('prismUnreachable', 'Prism Plus isn’t reachable');
  const hint = missing
    ? 'Open Prism Plus › Settings › Browser integration and click Repair. Direct files and subtitles still download via browser fallback.'
    : 'Start Prism Plus, or repair browser integration in Settings. Direct files and subtitles still download via browser fallback.';
  return `<section class="alert card" id="fix">
    <span class="ic">${icons.alert(18)}</span><b>${esc(title)}</b>
    <p>${esc(hint)}${c.error ? `<br><span class="small">${esc(tr('details', `Details: ${c.error}`, c.error))}</span>` : ''}</p>
    <div class="actions">
      ${missing ? '' : `<button type="button" class="btn primary sm" data-act="launch">${icons.external(13)}${esc(tr('startPrism', 'Start Prism'))}</button>`}
      <button type="button" class="btn sm" data-act="retry">${icons.refresh(13)}${esc(tr('retry', 'Retry'))}</button>
    </div>
  </section>`;
}

function bucketLabel(group: MediaGroup): string {
  if (group.primary.youtube) return 'YouTube';
  switch (group.bucket) {
    case 'hls':
      return 'HLS';
    case 'dash':
      return 'DASH';
    case 'audio':
      return 'Audio';
    case 'subtitles':
      return 'Subtitles';
    default: {
      if (group.primary.probedFormats?.length) {
        return group.primary.probedFormats.some((f) => f.kind === 'video') ? 'Video' : 'Audio';
      }
      try {
        const seg = new URL(group.primary.url).pathname.split('/').pop() ?? '';
        if (seg.includes('.')) {
          const ext = seg.split('.').pop()?.toUpperCase();
          if (ext && ext.length >= 2 && ext.length <= 5 && /^[A-Z0-9]+$/.test(ext)) return ext;
        }
      } catch {
        /* ignore */
      }
      const ct = (group.primary.contentType ?? '').toLowerCase();
      if (ct.includes('webm')) return 'WEBM';
      if (ct.includes('matroska') || ct.includes('mkv')) return 'MKV';
      if (ct.includes('quicktime')) return 'MOV';
      if (ct.includes('mp4')) return 'MP4';
      if (ct.includes('mpeg')) return 'MP3';
      if (ct.includes('ogg')) return 'OGG';
      if (ct.includes('aac')) return 'AAC';
      if (ct.includes('flac')) return 'FLAC';
      return 'Video';
    }
  }
}

function groupKindIcon(group: MediaGroup): string {
  if (group.bucket === 'audio') return icons.audio(16);
  if (group.bucket === 'subtitles') return icons.subtitles(16);
  if (group.bucket === 'hls' || group.bucket === 'dash') return icons.stream(16);
  return icons.film(16);
}

function mapCodecToken(token: string): string {
  const raw = token.trim();
  if (!raw) return '';
  const lower = raw.toLowerCase();
  if (/^h\.?264$/i.test(raw) || lower.startsWith('avc1') || lower.includes('h264')) return 'H.264';
  if (/^h\.?265$/i.test(raw)) return 'H.265';
  if (/^hevc$/i.test(raw) || lower.startsWith('hev1') || lower.startsWith('hvc1') || lower.includes('hevc')) return 'HEVC';
  if (/^vp9$/i.test(raw) || lower.startsWith('vp09') || lower.startsWith('vp9')) return 'VP9';
  if (/^vp8$/i.test(raw) || lower.startsWith('vp08') || lower.startsWith('vp8')) return 'VP8';
  if (/^av1$/i.test(raw) || lower.startsWith('av01') || lower === 'av1') return 'AV1';
  if (/^aac$/i.test(raw) || lower.startsWith('mp4a') || lower.includes('aac')) return 'AAC';
  if (/^opus$/i.test(raw) || lower.includes('opus')) return 'Opus';
  if (/^mp3$/i.test(raw) || lower.includes('mp3') || lower.includes('mp4a.40.34')) return 'MP3';
  if (/^flac$/i.test(raw) || lower.includes('flac')) return 'FLAC';
  if (/^e-ac-3$/i.test(raw) || lower.includes('ec-3') || lower.includes('ec3')) return 'E-AC-3';
  if (/^ac-3$/i.test(raw) || lower.includes('ac-3') || lower.includes('ac3')) return 'AC-3';
  if (/^vorbis$/i.test(raw) || lower.includes('vorbis')) return 'Vorbis';
  return '';
}

function shortCodec(codecs?: string, role?: MediaOption['role']): string {
  if (!codecs) return '';
  const parts = codecs.split(/[,;]+/).map(mapCodecToken).filter(Boolean);
  if (!parts.length) return '';
  if (role === 'audio') {
    return parts.find((p) => /^(AAC|Opus|MP3|FLAC|AC-3|E-AC-3|Vorbis)$/.test(p)) ?? parts[0]!;
  }
  return parts.find((p) => /^(H\.264|VP9|VP8|AV1|HEVC|H\.265)$/.test(p)) ?? parts[0]!;
}

function formatBitrate(bps?: number): string {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return '';
  if (bps >= 1_000_000) {
    const mbps = bps / 1_000_000;
    return `${mbps >= 10 ? Math.round(mbps) : mbps.toFixed(1)} Mbps`;
  }
  return `${Math.round(bps / 1000)} kbps`;
}

function joinUniqueSegments(a: string, b: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of [...a.split(/\s*·\s*/), ...b.split(/\s*·\s*/)]) {
    const clean = part.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out.join(' · ');
}

function formatOptionLabel(opt: MediaOption): string {
  if (opt.detail && opt.label) {
    return joinUniqueSegments(opt.label, opt.detail);
  }
  const size = optionSizeLabel(opt);
  const bitrate = !size ? formatBitrate(opt.bandwidth) : '';
  if (opt.role === 'video') {
    const roundedFps = opt.fps && Number.isFinite(opt.fps) ? Math.round(opt.fps) : 0;
    const fps = roundedFps > 0 && roundedFps !== 30 ? String(roundedFps) : '';
    const res = opt.height ? `${opt.height}p${fps}` : opt.label || 'Best';
    const codec = shortCodec(opt.codecs, 'video');
    return [res, opt.hdr ? 'HDR' : '', codec, bitrate, size].filter(Boolean).join(' · ');
  }
  if (opt.role === 'audio') {
    const base = opt.label || 'Audio';
    const lang = opt.lang && !base.toLowerCase().includes(opt.lang.toLowerCase()) ? `${base} (${opt.lang})` : base;
    const codec = shortCodec(opt.codecs, 'audio');
    const showCodec =
      codec &&
      !lang.toLowerCase().includes(codec.toLowerCase()) &&
      !(codec === 'AAC' && /\bm4a\b/i.test(lang));
    return [lang, showCodec ? codec : '', bitrate, size].filter(Boolean).join(' · ');
  }
  const base = opt.label || opt.lang || 'Subtitles';
  return opt.lang && !base.toLowerCase().includes(opt.lang.toLowerCase()) ? `${base} (${opt.lang})` : base;
}

function renderOptionsHtml(group: MediaGroup, picked?: MediaOption): string {
  const videos = group.options.filter((o) => o.role === 'video');
  const audios = group.options.filter((o) => o.role === 'audio');
  const subs = group.options.filter((o) => o.role === 'subtitles');
  const optTag = (o: MediaOption) =>
    `<option value="${esc(o.id)}"${o.id === picked?.id ? ' selected' : ''}>${esc(formatOptionLabel(o))}</option>`;

  const parts: string[] = [];
  if (videos.length) parts.push(`<optgroup label="Video">${videos.map(optTag).join('')}</optgroup>`);
  if (audios.length) parts.push(`<optgroup label="Audio">${audios.map(optTag).join('')}</optgroup>`);
  if (subs.length) parts.push(`<optgroup label="Subtitles">${subs.map(optTag).join('')}</optgroup>`);
  return parts.join('');
}

function mediaRailClass(group: MediaGroup): string {
  if (group.error && !group.unsupportedReason) return ' rail-error';
  if (group.drm || !group.supported || group.unsupportedReason) return ' rail-warn';
  return '';
}

function depthGaugeHtml(group: MediaGroup, picked?: MediaOption): string {
  if (group.drm || !group.supported || !group.options.length) {
    return `<span class="depth-gauge is-blocked" aria-hidden="true" title="Unavailable"><i></i><i></i><i></i><i></i></span>`;
  }
  if (picked?.role === 'audio') {
    return `<span class="depth-gauge is-audio" aria-hidden="true" title="Audio track"><i class="on"></i><i class="on"></i><i></i><i></i></span>`;
  }
  if (picked?.role === 'subtitles') {
    return `<span class="depth-gauge tier-1" aria-hidden="true" title="Subtitles"><i class="on"></i><i></i><i></i><i></i></span>`;
  }
  const h = picked?.height || maxGroupHeight(group);
  const level = h >= 1440 ? 4 : h >= 1080 ? 3 : h >= 720 ? 2 : 1;
  const label = h > 0 ? `${h}p quality tier` : 'Standard quality';
  const bars = [1, 2, 3, 4].map((n) => `<i${n <= level ? ' class="on"' : ''}></i>`).join('');
  return `<span class="depth-gauge tier-${level}" aria-hidden="true" title="${esc(label)}">${bars}</span>`;
}

function isDownloadableGroup(group: MediaGroup): boolean {
  return Boolean(group.supported && !group.drm && group.options.length > 0 && group.primary.kind !== 'blob');
}

function mseRecorderCardHtml(mse: MseCaptureStatus): string {
  const rec = mse.recording;
  const trackParts: string[] = [];
  if (mse.videoBytes > 0) trackParts.push(`video ${formatBytes(mse.videoBytes)}`);
  if (mse.audioBytes > 0) trackParts.push(`audio ${formatBytes(mse.audioBytes)}`);
  const metaText =
    mse.bytes > 0
      ? [formatBytes(mse.bytes), trackParts.join(' + '), mse.hasInit ? 'init ready' : ''].filter(Boolean).join(' · ')
      : rec
        ? 'Waiting for media chunks — play or seek the video…'
        : mse.hasInit
          ? 'Init segment cached — click Record to capture stream'
          : 'MediaSource stream active — click Record to capture';

  const actionsHtml = rec
    ? `<button type="button" class="btn danger sm" data-act="mse-stop">${icons.stop(12)}Stop</button>
       ${mse.bytes > 0 ? `<button type="button" class="btn primary sm" data-act="mse-save">${icons.download(13)}Save (${esc(formatBytes(mse.bytes))})</button>` : ''}`
    : `<button type="button" class="btn primary sm" data-act="mse-start">${icons.record(13)}${mse.bytes > 0 ? 'Resume' : 'Record'}</button>
       ${mse.bytes > 0 ? `<button type="button" class="btn sm" data-act="mse-save">${icons.download(13)}Save (${esc(formatBytes(mse.bytes))})</button><button type="button" class="btn ghost sm" data-act="mse-clear">Clear</button>` : ''}`;

  return `<section class="mse-card${rec ? ' is-recording' : ''}" aria-label="MSE Stream Recorder">
    <div class="mse-head">
      <span class="mse-dot${rec ? ' is-rec' : ''}" aria-hidden="true"></span>
      <span class="mse-title">MSE Stream Recorder</span>
      <span class="pill-type">BLOB</span>
    </div>
    <div class="mse-meta tnum">${esc(metaText)}</div>
    <div class="mse-actions">${actionsHtml}</div>
  </section>`;
}

function mediaCardHtml(group: MediaGroup): string {
  const picked = chosenOptionFor(group);
  const durBadge = group.isLive
    ? `<span class="thumb-badge is-live tnum">LIVE</span>`
    : group.duration && group.duration > 0
      ? `<span class="thumb-badge tnum">${esc(formatDuration(group.duration))}</span>`
      : '';
  const thumbHtml = group.thumbnail
    ? `<img class="thumb-img" src="${esc(group.thumbnail)}" alt="" referrerpolicy="no-referrer" loading="lazy" /><span class="thumb-fallback" hidden>${groupKindIcon(group)}</span>`
    : `<span class="thumb-fallback">${groupKindIcon(group)}</span>`;

  const maxH = maxGroupHeight(group);
  const trackBits: string[] = [];
  if (maxH > 0) trackBits.push(`${maxH}p`);
  if (group.options.length > 1) trackBits.push(`${group.options.length} tracks`);
  else if (group.host) trackBits.push(group.host);
  const detailText = trackBits.join(' · ');

  const dlIcon = group.isLive ? icons.record(13) : icons.download(13);
  const dlLabel = group.drm
    ? 'DRM'
    : group.isLive
      ? 'Record'
      : picked?.role === 'subtitles'
        ? 'Save'
        : tr('download', 'Download');
  const disableReason = group.drm
    ? 'Protected by DRM'
    : !group.supported
      ? group.unsupportedReason || 'Unsupported stream'
      : !group.options.length
        ? 'No downloadable options'
        : '';
  const dlDisabled = disableReason
    ? ` disabled title="${esc(disableReason)}"`
    : group.isLive
      ? ` title="Record live stream in Prism Plus — click Pause/Stop to save"`
      : '';
  const singleOption = group.options.length <= 1;
  const trackBadge = picked?.audioUrl
    ? `<span class="pill-track is-muxed" title="Separate audio track automatically paired for muxing">Muxed</span>`
    : group.hasVideo && !group.hasAudio
      ? `<span class="pill-track is-muted" title="No audio track">${mutedIcon(11)}<span>No audio</span></span>`
      : !group.hasVideo && group.hasAudio
        ? `<span class="pill-track" title="Audio track">${icons.audio(11)}<span>Audio</span></span>`
        : '';
  const notice = group.unsupportedReason || group.error;
  const canBulk = bulkMode && isDownloadableGroup(group);
  const isChecked = canBulk && selectedGroupIds.has(group.id);
  const previewUrl =
    previewGroupId === group.id &&
    picked?.url &&
    /^https?:/i.test(picked.url) &&
    (group.bucket === 'direct' || group.bucket === 'audio')
      ? picked.url
      : undefined;
  const previewHtml = previewUrl
    ? `<div class="preview-box">
        ${
          group.bucket === 'audio' || picked?.role === 'audio'
            ? `<audio class="preview-audio" controls preload="metadata" src="${esc(previewUrl)}"></audio>`
            : `<video class="preview-player" controls muted playsinline preload="metadata" src="${esc(previewUrl)}"></video>`
        }
        <button type="button" class="btn ghost sm preview-close" data-act="close-preview" title="Close preview">Close preview</button>
      </div>`
    : '';

  return `<article class="media${mediaRailClass(group)}${isChecked ? ' is-selected' : ''}" data-group="${esc(group.id)}">
    <div class="media-top">
      ${canBulk ? `<label class="bulk-check" title="Select for bulk download"><input type="checkbox" data-bulk-id="${esc(group.id)}" ${isChecked ? 'checked' : ''} /></label>` : ''}
      <div class="thumb">${thumbHtml}${durBadge}</div>
      <div class="media-info">
        <span class="name" title="${esc(group.title)}">${esc(group.title)}</span>
        <div class="meta-row">
          <span class="pill-type">${esc(bucketLabel(group))}</span>
          ${group.drm ? '<span class="pill-drm">DRM</span>' : ''}
          ${trackBadge}
          ${detailText ? `<span class="meta-detail tnum">${esc(detailText)}</span>` : ''}
        </div>
      </div>
    </div>
    ${notice ? `<div class="media-notice${group.error && !group.unsupportedReason ? ' is-error' : ''}">${icons.alert(12)}<span>${esc(notice)}</span></div>` : ''}
    ${previewHtml}
    <div class="controls-row">
      ${depthGaugeHtml(group, picked)}
      <select class="variant tnum" data-group="${esc(group.id)}" aria-label="${esc(tr('quality', 'Quality'))}"${singleOption && group.options.length === 0 ? ' disabled' : ''}>
        ${group.options.length ? renderOptionsHtml(group, picked) : '<option>Default</option>'}
      </select>
      <button type="button" class="btn primary sm dl-btn" data-act="media" data-group="${esc(group.id)}"${dlDisabled}>${dlIcon}${esc(dlLabel)}</button>
      <button type="button" class="btn icon sm more-btn" data-act="menu" data-group="${esc(group.id)}" aria-haspopup="menu" aria-expanded="${openMenuGroupId === group.id ? 'true' : 'false'}" title="More actions" aria-label="More actions">${icons.more(14)}</button>
    </div>
  </article>`;
}

/* ------------------------------ Shell & Partial Renders ---------------- */

function renderShell(): void {
  if (!state) return;
  applyCompactAttr(state.compactPopup);
  const host = hostOf(state.tabUrl);

  app.innerHTML = `
    <header class="top">
      <div class="top-brand" id="hdr-slot"></div>
      <span class="top-sep" aria-hidden="true"></span>
      <div class="top-controls" id="toolbar-slot"></div>
    </header>
    <div id="alert-slot"></div>
    <section class="section" id="media-section">
      <div class="section-bar">
        <span class="section-title">
          <span>Media</span>
          <span class="count-badge tnum" id="media-count">0</span>
          <span class="section-host" id="section-host">${esc(host || '')}</span>
        </span>
        <div class="section-actions">
          <button type="button" id="bulk-btn" class="btn icon sm tool-btn" data-act="toggle-bulk" title="Select multiple streams" aria-label="Select multiple streams" aria-pressed="false" hidden>
            ${icons.checkSquare(14)}
          </button>
          <button type="button" id="search-btn" class="btn icon sm tool-btn" data-act="toggle-search" title="Search media (/)" aria-label="Search media" aria-expanded="false">
            ${icons.search(14)}
          </button>
          <button type="button" id="filter-btn" class="btn icon sm tool-btn filter-btn" data-act="toggle-filter" title="Filter & sort" aria-label="Filter and sort" aria-expanded="false">
            ${icons.filter(14)}
            <span class="filter-dot" id="filter-dot" hidden></span>
          </button>
          <button type="button" id="clear-btn" class="btn ghost sm" data-act="clear" title="${esc(tr('clearMediaHint', 'Clear the list. Media the page plays next shows up again.'))}">${esc(tr('clearMedia', 'Clear'))}</button>
        </div>
      </div>
      <div class="search-row" id="search-row" hidden>
        <div class="search-wrap">
          <span class="search-ic">${icons.search(13)}</span>
          <input type="search" id="search-input" class="search-input" placeholder="Search media, title, URL…" aria-label="Search detected media" autocomplete="off" spellcheck="false" />
          <button type="button" id="search-clear" class="search-clear" title="Clear search" aria-label="Clear search" hidden>${icons.x(12)}</button>
        </div>
      </div>
      <div class="filter-panel" id="filter-panel" hidden></div>
      <div id="media-list-slot"></div>
    </section>
    <div class="grab-wrap">
      <section class="grab" aria-label="Page collector">
        <button type="button" class="btn" data-act="collect" data-mode="links">${icons.link(13)}${esc(tr('allLinks', 'All links'))}</button>
        <button type="button" class="btn" data-act="collect" data-mode="images">${icons.image(13)}${esc(tr('allImages', 'All images'))}</button>
        <button type="button" class="btn" data-act="collect" data-mode="videos">${icons.film(13)}${esc(tr('allVideos', 'All videos'))}</button>
      </section>
    </div>
    <footer class="foot">
      <button type="button" class="btn ghost sm" data-act="open">${prismMark(14)}${esc(tr('openPrism', 'Open Prism Plus'))}</button>
      <span class="spacer"></span>
      <span class="foot-ver tnum" id="app-ver"></span>
      <button type="button" class="btn ghost icon sm" data-act="options" title="${esc(tr('options', 'Options'))}" aria-label="${esc(tr('options', 'Options'))}">${icons.gear(15)}</button>
    </footer>
    <div id="split-menu" class="split-menu" role="menu" hidden></div>
  `;

  // Wire thumbnail error fallback via capture-phase listener (MV3 CSP forbids inline onerror).
  app.addEventListener(
    'error',
    (e) => {
      const target = e.target;
      if (target instanceof HTMLImageElement && target.classList.contains('thumb-img')) {
        target.hidden = true;
        const fallback = target.nextElementSibling as HTMLElement | null;
        if (fallback) fallback.hidden = false;
      }
    },
    true,
  );

  const searchInput = document.getElementById('search-input') as HTMLInputElement;
  const searchClear = document.getElementById('search-clear') as HTMLButtonElement;
  searchInput.value = searchQuery;
  searchClear.hidden = !searchQuery;

  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    searchClear.hidden = !searchQuery;
    renderMediaList();
  });

  searchClear.addEventListener('click', () => {
    searchQuery = '';
    searchInput.value = '';
    searchClear.hidden = true;
    searchInput.focus();
    renderMediaList();
  });

  renderHeader();
  renderToolbar();
  renderAlert();
  renderFilterPanel();
  renderMediaList();
}

function renderHeader(): void {
  const hdr = document.getElementById('hdr-slot');
  if (!hdr || !state) return;
  const host = hostOf(state.tabUrl);
  const ver = state.connection.appVersion || state.appVersion;
  hdr.innerHTML = `
    <span class="brand-mark">${prismMark(17)}</span>
    <span class="brand-title">Prism Plus</span>
    ${connectionChipHtml(state.connection, state.appVersion)}
  `;
  const hostEl = document.getElementById('section-host');
  if (hostEl) {
    hostEl.textContent = host || '';
    hostEl.hidden = !host;
  }
  const verEl = document.getElementById('app-ver');
  if (verEl) {
    verEl.textContent = ver ? `v${ver}` : '';
    verEl.hidden = !ver;
  }
}

function renderToolbar(): void {
  const bar = document.getElementById('toolbar-slot');
  if (!bar || !state) return;
  const st = state.state;
  const capturing = st.settings.captureEnabled && !st.paused;
  const captureText = !st.settings.captureEnabled
    ? 'Disabled'
    : st.paused
      ? 'Paused'
      : 'Capture';
  const captureTitle = !st.settings.captureEnabled
    ? tr('disabledInSettings', 'Capture disabled in settings')
    : st.paused
      ? tr('capturePaused', 'Capture paused — click to resume')
      : tr('pauseCapture', 'Capture on — click to pause');
  const host = hostOf(state.tabUrl);
  const canExclude = Boolean(host) && !isRestrictedUrl(state.tabUrl);

  bar.innerHTML = `
    <label class="capture-pill" title="${esc(captureTitle)}">
      <span class="switch">
        <input type="checkbox" id="capture" ${capturing ? 'checked' : ''} ${st.settings.captureEnabled ? '' : 'disabled'} aria-label="${esc(tr('captureDownloads', 'Capture downloads'))}" />
        <span></span>
      </span>
      <span class="capture-label${capturing ? '' : ' is-muted'}">${esc(captureText)}</span>
    </label>
    <div class="tool-actions">
      <button type="button" class="btn icon sm tool-btn${state.siteExcluded ? ' is-active' : ''}" data-act="toggle-exclude"
        aria-pressed="${state.siteExcluded ? 'true' : 'false'}"
        ${canExclude ? '' : 'disabled'}
        title="${state.siteExcluded ? `Enable capture on ${esc(host)}` : host ? `Exclude ${esc(host)}` : 'No site to exclude'}"
        aria-label="${state.siteExcluded ? 'Enable this site' : 'Exclude this site'}">
        ${icons.ban(14)}
      </button>
      <button type="button" class="btn icon sm tool-btn${state.extensiveDetection ? ' is-active' : ''}" data-act="toggle-extensive"
        aria-pressed="${state.extensiveDetection ? 'true' : 'false'}"
        title="${state.extensiveDetection ? 'Extensive detection on (click to turn off)' : 'Enable Extensive detection'}"
        aria-label="Extensive detection">
        ${icons.zap(14)}
      </button>
      <button type="button" class="btn icon sm tool-btn" data-act="rescan" id="rescan-btn"
        title="${esc(tr('rescan', 'Rescan page for media'))}" aria-label="${esc(tr('rescan', 'Rescan page'))}">
        ${icons.refresh(14)}
      </button>
      <button type="button" class="btn icon sm tool-btn${state.compactPopup ? ' is-active' : ''}" data-act="toggle-compact"
        aria-pressed="${state.compactPopup ? 'true' : 'false'}"
        title="${state.compactPopup ? 'Standard layout' : 'Compact mode'}"
        aria-label="Compact mode">
        ${icons.rows(14)}
      </button>
    </div>
  `;
}

function renderAlert(): void {
  const slot = document.getElementById('alert-slot');
  if (!slot || !state) return;
  slot.innerHTML = alertCardHtml(state.connection);
}

function renderFilterPanel(): void {
  const panel = document.getElementById('filter-panel');
  const btn = document.getElementById('filter-btn');
  const dot = document.getElementById('filter-dot');
  if (!panel || !btn || !dot) return;

  const active = !filtersAreDefault();
  dot.hidden = !active;
  btn.classList.toggle('is-active', filterPanelOpen);
  btn.setAttribute('aria-expanded', filterPanelOpen ? 'true' : 'false');
  panel.hidden = !filterPanelOpen;

  if (!filterPanelOpen) return;

  const typeLabels: Array<{ id: FilterType; label: string }> = [
    { id: 'hls', label: 'HLS' },
    { id: 'dash', label: 'DASH' },
    { id: 'direct', label: 'MP4' },
    { id: 'audio', label: 'Audio' },
    { id: 'subtitles', label: 'Subtitles' },
  ];

  panel.innerHTML = `
    <div class="filter-types" role="group" aria-label="Media types">
      ${typeLabels
        .map((item) => {
          const on = filters.types.includes(item.id);
          return `<button type="button" class="type-pill" data-filter-type="${item.id}" aria-pressed="${on ? 'true' : 'false'}">${item.label}</button>`;
        })
        .join('')}
    </div>
    <div class="filter-selects">
      <label class="filter-select-label">
        <span>Min</span>
        <select id="filter-height" class="filter-select tnum" aria-label="Minimum resolution">
          <option value="0"${filters.minHeight === 0 ? ' selected' : ''}>Any</option>
          <option value="480"${filters.minHeight === 480 ? ' selected' : ''}>480p+</option>
          <option value="720"${filters.minHeight === 720 ? ' selected' : ''}>720p+</option>
          <option value="1080"${filters.minHeight === 1080 ? ' selected' : ''}>1080p+</option>
          <option value="1440"${filters.minHeight === 1440 ? ' selected' : ''}>1440p+</option>
          <option value="2160"${filters.minHeight === 2160 ? ' selected' : ''}>4K</option>
        </select>
      </label>
      <label class="filter-select-label">
        <span>Sort</span>
        <select id="filter-sort" class="filter-select" aria-label="Sort order">
          <option value="newest"${filters.sort === 'newest' ? ' selected' : ''}>Newest</option>
          <option value="resolution"${filters.sort === 'resolution' ? ' selected' : ''}>Resolution</option>
          <option value="size"${filters.sort === 'size' ? ' selected' : ''}>Size</option>
          <option value="duration"${filters.sort === 'duration' ? ' selected' : ''}>Duration</option>
        </select>
      </label>
      <button type="button" class="btn ghost sm" data-act="reset-filters"${active ? '' : ' disabled'}>Reset</button>
    </div>
  `;
}

function visibleGroups(): MediaGroup[] {
  if (!state || pendingClear) return [];
  const hidden = new Set(state.hiddenIds);
  return state.groups.filter((g) => !hidden.has(g.id));
}

function renderSearchVisibility(itemCount: number): void {
  const row = document.getElementById('search-row');
  const btn = document.getElementById('search-btn');
  if (!row || !btn) return;
  const shown = searchOpen || Boolean(searchQuery) || itemCount >= 5;
  row.hidden = !shown;
  btn.classList.toggle('is-active', shown);
  btn.setAttribute('aria-expanded', shown ? 'true' : 'false');
}

function syncMsePolling(): void {
  const shouldPoll = Boolean(!IS_DEMO && state?.mseCapture?.recording);
  if (shouldPoll && !msePollTimer) {
    msePollTimer = setInterval(async () => {
      if (!state || !state.mseCapture?.recording) {
        syncMsePolling();
        return;
      }
      const r = await sendInternal<{ ok: boolean; mseCapture?: MseCaptureStatus }>({
        kind: 'mseControl',
        tabId,
        action: 'status',
      });
      if (r?.mseCapture && state) {
        state.mseCapture = r.mseCapture;
        renderMediaList();
      }
    }, 1200);
  } else if (!shouldPoll && msePollTimer) {
    clearInterval(msePollTimer);
    msePollTimer = null;
  }
}

function renderMediaList(): void {
  const slot = document.getElementById('media-list-slot');
  const countEl = document.getElementById('media-count');
  const clearBtn = document.getElementById('clear-btn') as HTMLButtonElement | null;
  const bulkBtn = document.getElementById('bulk-btn') as HTMLButtonElement | null;
  if (!slot || !state) return;

  syncMsePolling();

  const mse = state.mseCapture;
  const showMseRecorder = Boolean(mse?.available);
  const rawBase = visibleGroups();
  // Hide redundant dead-end blob placeholder card when the interactive MSE Recorder card is active.
  const base = showMseRecorder ? rawBase.filter((g) => g.primary.kind !== 'blob') : rawBase;

  renderSearchVisibility(base.length);
  const filtered = filterGroups(base, searchQuery, filters);
  const mainGroups = filtered.filter((g) => !g.noisy);
  const noisyGroups = filtered.filter((g) => g.noisy);
  const downloadableMain = mainGroups.filter(isDownloadableGroup);

  const filteringActive = Boolean(searchQuery.trim()) || !filtersAreDefault();
  const badgeAlignedCount = filteringActive
    ? filtered.length
    : mainGroups.filter((g) => g.supported).length || mainGroups.length;
  if (countEl) countEl.textContent = String(badgeAlignedCount);
  if (clearBtn) clearBtn.disabled = rawBase.length === 0;

  if (downloadableMain.length < 2) {
    bulkMode = false;
    selectedGroupIds.clear();
  }
  if (bulkBtn) {
    bulkBtn.hidden = downloadableMain.length < 2;
    bulkBtn.classList.toggle('is-active', bulkMode);
    bulkBtn.setAttribute('aria-pressed', bulkMode ? 'true' : 'false');
  }

  // Close split menu or preview if its group disappeared
  if (openMenuGroupId && !filtered.some((g) => g.id === openMenuGroupId)) {
    closeSplitMenu();
  }
  if (previewGroupId && !filtered.some((g) => g.id === previewGroupId)) {
    previewGroupId = null;
  }

  if (isRestrictedUrl(state.tabUrl)) {
    slot.innerHTML = `<div class="empty">
      <div class="empty-ic">${icons.ban(16)}</div>
      <b>Restricted browser page</b>
      <p>Browser security prevents inspecting media on internal pages.</p>
    </div>`;
    return;
  }

  if (state.siteExcluded && base.length === 0 && !showMseRecorder) {
    const host = hostOf(state.tabUrl);
    slot.innerHTML = `<div class="empty">
      <div class="empty-ic">${icons.ban(16)}</div>
      <b>Site excluded</b>
      <p>Prism Plus is paused on ${esc(host || 'this site')}.</p>
      <div class="empty-actions">
        <button type="button" class="btn primary sm" data-act="toggle-exclude">Enable on this site</button>
      </div>
    </div>`;
    return;
  }

  if (base.length === 0 && !showMseRecorder) {
    const canDownloadPage =
      !state.siteExcluded &&
      /^https?:/i.test(state.tabUrl) &&
      state.connection.state === 'connected';
    if (state.probing) {
      slot.innerHTML = `<div class="empty is-probing">
        <div class="empty-ic"><span class="probe-spin" aria-hidden="true"></span></div>
        <b>Scanning page for streams…</b>
        <p>Checking available qualities and sizes with Prism Plus.</p>
        <div class="empty-actions">
          ${canDownloadPage ? `<button type="button" class="btn primary sm" data-act="download-page">${icons.download(13)}Download page with Prism Plus</button>` : ''}
          <button type="button" class="btn sm" data-act="rescan">${icons.refresh(13)}${esc(tr('rescan', 'Rescan page'))}</button>
        </div>
      </div>`;
      return;
    }
    slot.innerHTML = `<div class="empty">
      <div class="empty-ic">${icons.film(16)}</div>
      <b>${esc(tr('noMedia', 'No media detected yet'))}</b>
      <p>Play a video or audio stream on the page, or run a scan.</p>
      <div class="empty-actions">
        ${canDownloadPage ? `<button type="button" class="btn primary sm" data-act="download-page">${icons.download(13)}Download page with Prism Plus</button>` : ''}
        ${state.extensiveDetection ? '' : `<button type="button" class="btn ${canDownloadPage ? '' : 'primary '}sm" data-act="enable-extensive">${icons.zap(13)}Enable Extensive detection</button>`}
        <button type="button" class="btn sm" data-act="rescan">${icons.refresh(13)}${esc(tr('rescan', 'Rescan page'))}</button>
        ${state.hiddenIds.length ? `<button type="button" class="btn ghost sm" data-act="unhide-all">Show ${state.hiddenIds.length} hidden</button>` : ''}
      </div>
    </div>`;
    return;
  }

  if (filtered.length === 0 && !showMseRecorder) {
    slot.innerHTML = `<div class="empty">
      <div class="empty-ic">${icons.search(16)}</div>
      <b>No matching media</b>
      <p>Nothing matches your current search or filter settings.</p>
      <div class="empty-actions">
        <button type="button" class="btn sm" data-act="reset-filters">Clear filters</button>
      </div>
    </div>`;
    return;
  }

  const probeHtml = state.probing
    ? `<div class="probe-bar" role="status"><span class="probe-spin" aria-hidden="true"></span><span>Checking page for higher qualities and exact sizes…</span></div>`
    : '';

  const mseHtml = showMseRecorder && mse ? mseRecorderCardHtml(mse) : '';

  const activeSelectedCount = downloadableMain.filter((g) => selectedGroupIds.has(g.id)).length;
  const allSelected = downloadableMain.length > 0 && activeSelectedCount === downloadableMain.length;
  const bulkBarHtml = bulkMode
    ? `<div class="bulk-bar">
        <label class="bulk-all">
          <input type="checkbox" id="bulk-select-all" ${allSelected ? 'checked' : ''} />
          <span class="tnum">${activeSelectedCount} of ${downloadableMain.length} selected</span>
        </label>
        <div class="bulk-actions">
          <button type="button" class="btn primary sm" data-act="download-bulk"${activeSelectedCount ? '' : ' disabled'}>${icons.download(13)}Download (${activeSelectedCount})</button>
          <button type="button" class="btn ghost sm" data-act="toggle-bulk">Done</button>
        </div>
      </div>`
    : '';

  const noiseHtml = noisyGroups.length
    ? `<details class="noise-group" id="noise-group"${noiseOpen ? ' open' : ''}>
        <summary><span class="noise-label"><span class="noise-chev">${icons.chevronDown(13)}</span><span>Small clips / previews</span></span><span class="count-badge tnum">${noisyGroups.length}</span></summary>
        <div class="noise-list">${noisyGroups.map(mediaCardHtml).join('')}</div>
      </details>`
    : '';

  slot.innerHTML = `${probeHtml}${bulkBarHtml}<div class="list" id="media">${mseHtml}${mainGroups.map(mediaCardHtml).join('')}${noiseHtml}</div>`;

  const detailsEl = document.getElementById('noise-group') as HTMLDetailsElement | null;
  if (detailsEl) {
    detailsEl.addEventListener('toggle', () => {
      noiseOpen = detailsEl.open;
    });
  }
}

/* ------------------------------ Split Menu ----------------------------- */

function closeSplitMenu(): void {
  const menu = document.getElementById('split-menu');
  if (menu) menu.hidden = true;
  if (openMenuGroupId) {
    const btn = document.querySelector<HTMLElement>(`.more-btn[data-group="${CSS.escape(openMenuGroupId)}"]`);
    if (btn) btn.setAttribute('aria-expanded', 'false');
    openMenuGroupId = null;
  }
}

function openSplitMenu(groupId: string, anchor: HTMLElement): void {
  const menu = document.getElementById('split-menu');
  const group = state?.groups.find((g) => g.id === groupId);
  if (!menu || !group) return;

  if (openMenuGroupId === groupId && !menu.hidden) {
    closeSplitMenu();
    return;
  }
  closeSplitMenu();

  const picked = chosenOptionFor(group);
  const hasSubs = group.options.some((o) => o.role === 'subtitles');
  const canAudioOnly = group.bucket !== 'subtitles' && group.hasAudio !== false;
  const canDirectFallback =
    !group.primary.youtube &&
    (group.bucket === 'direct' || picked?.role === 'audio' || picked?.role === 'subtitles');
  const canPreview =
    !group.drm &&
    !group.primary.youtube &&
    (group.bucket === 'direct' || group.bucket === 'audio') &&
    Boolean(picked?.url && /^https?:/i.test(picked.url));

  const items: string[] = [];
  if (canPreview) {
    const isOpen = previewGroupId === group.id;
    items.push(`<button type="button" class="menu-item" role="menuitem" data-menu-act="preview" data-group="${esc(group.id)}">${icons.play(14)}<span>${isOpen ? 'Close preview' : 'Preview stream'}</span></button>`);
  }
  if (canAudioOnly) {
    items.push(`<button type="button" class="menu-item" role="menuitem" data-menu-act="audio" data-group="${esc(group.id)}">${icons.audio(14)}<span>Download audio only</span></button>`);
  }
  if (hasSubs) {
    items.push(`<button type="button" class="menu-item" role="menuitem" data-menu-act="subtitles" data-group="${esc(group.id)}">${icons.subtitles(14)}<span>Download subtitles</span></button>`);
  }
  items.push(`<button type="button" class="menu-item" role="menuitem" data-menu-act="copy" data-group="${esc(group.id)}">${icons.copy(14)}<span>Copy URL</span></button>`);
  if (/^https?:/i.test(group.pageUrl)) {
    items.push(`<button type="button" class="menu-item" role="menuitem" data-menu-act="open-in-prism" data-group="${esc(group.id)}">${icons.external(14)}<span>Open in Prism Plus (yt-dlp)</span></button>`);
  }
  if (canDirectFallback) {
    items.push(`<button type="button" class="menu-item" role="menuitem" data-menu-act="direct" data-group="${esc(group.id)}">${icons.download(14)}<span>Direct browser download</span></button>`);
  }
  items.push(`<div class="menu-sep"></div>`);
  items.push(`<button type="button" class="menu-item" role="menuitem" data-menu-act="hide" data-group="${esc(group.id)}">${icons.eyeOff(14)}<span>Hide item</span></button>`);

  menu.innerHTML = items.join('');
  menu.hidden = false;
  openMenuGroupId = groupId;
  anchor.setAttribute('aria-expanded', 'true');

  // Position cleanly without clipping against popup edges.
  const rect = anchor.getBoundingClientRect();
  const menuW = menu.offsetWidth || 196;
  const menuH = menu.offsetHeight || 160;
  const left = Math.max(8, Math.min(rect.right - menuW, window.innerWidth - menuW - 8));
  const fitsBelow = rect.bottom + 4 + menuH <= window.innerHeight - 8;
  const top = fitsBelow ? rect.bottom + 4 : Math.max(8, rect.top - menuH - 4);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
}

/* ------------------------------ Data & Actions ------------------------- */

async function fetchState(): Promise<PopupGroupsState | null> {
  if (IS_DEMO) return buildDemoState();
  const s = await sendInternal<PopupGroupsState>({ kind: 'popupGroups', tabId });
  return s ?? null;
}

async function load(): Promise<void> {
  const s = await fetchState();
  if (!s) return;
  state = s;
  if (tabId < 0 && s.tabId >= 0) tabId = s.tabId;
  renderShell();
}

let followTimer: ReturnType<typeof setTimeout> | undefined;
function follow(): void {
  clearTimeout(followTimer);
  followTimer = setTimeout(async () => {
    // Do not disrupt an open native <select> or open split menu.
    if (document.activeElement instanceof HTMLSelectElement || openMenuGroupId) return follow();
    const s = await fetchState();
    if (!s || !state) return;
    state.groups = s.groups;
    state.hiddenIds = s.hiddenIds;
    state.tabUrl = s.tabUrl;
    state.pageTitle = s.pageTitle;
    state.siteExcluded = s.siteExcluded;
    state.probing = s.probing;
    state.mseCapture = s.mseCapture;
    state.connection = s.connection;
    state.appVersion = s.appVersion;
    // Update only dynamic slots so #search-input focus and cursor never break.
    renderHeader();
    renderAlert();
    renderMediaList();
  }, 450);
}

async function refreshStatus(): Promise<void> {
  if (IS_DEMO || !state) return;
  const c = await sendInternal<ConnectionInfo>({ kind: 'refreshStatus' });
  if (c && state) {
    state.connection = c;
    renderHeader();
    renderAlert();
  }
}

async function dispatchGroupDownload(
  group: MediaGroup,
  option: MediaOption,
  overrides?: { audioOnly?: boolean; directFallback?: boolean },
): Promise<ActionResult> {
  if (IS_DEMO) {
    const label = overrides?.directFallback
      ? 'Started direct browser download'
      : overrides?.audioOnly
        ? 'Sent audio track to Prism Plus'
        : option.role === 'subtitles'
          ? 'Saved subtitles'
          : 'Sent to Prism Plus';
    toast(label);
    return { ok: true };
  }
  const r = await sendInternal<ActionResult>({
    kind: 'downloadGroupOption',
    tabId,
    tabUrl: state?.tabUrl,
    option,
    group,
    ...(overrides ? { overrides } : {}),
  });
  if (r?.ok) toast(overrides?.directFallback ? 'Started browser download' : 'Sent to Prism Plus');
  return r ?? { ok: false, error: tr('extensionRestarting', 'Prism extension is restarting — try again') };
}

function cancelPendingClear(): void {
  if (!pendingClear) return;
  clearTimeout(pendingClear.timer);
  if (state) state.groups = pendingClear.groups;
  pendingClear = null;
  dismissToast();
}

function flushPendingClear(): void {
  if (!pendingClear) return;
  clearTimeout(pendingClear.timer);
  pendingClear = null;
  if (!IS_DEMO) void sendInternal({ kind: 'clearMedia', tabId });
}

function startDelayedClear(): void {
  if (!state) return;
  flushPendingClear();
  const snapshot = [...state.groups];
  const timer = setTimeout(() => {
    if (!pendingClear) return;
    pendingClear = null;
    if (state) state.groups = [];
    chosen.clear();
    if (!IS_DEMO) void sendInternal({ kind: 'clearMedia', tabId });
    renderMediaList();
  }, 3000);
  pendingClear = { timer, groups: snapshot };
  renderMediaList();
  toast('Cleared media list', {
    undoLabel: 'Undo',
    durationMs: 3000,
    onUndo: () => {
      if (!pendingClear) return;
      clearTimeout(pendingClear.timer);
      if (state) state.groups = pendingClear.groups;
      pendingClear = null;
      renderMediaList();
    },
  });
}

async function act(el: HTMLElement): Promise<void> {
  if (!state) return;
  const a = el.dataset.act;

  if (a === 'toggle-bulk') {
    bulkMode = !bulkMode;
    selectedGroupIds.clear();
    if (bulkMode) {
      const filtered = filterGroups(visibleGroups(), searchQuery, filters).filter((g) => !g.noisy && isDownloadableGroup(g));
      for (const g of filtered) selectedGroupIds.add(g.id);
    }
    renderMediaList();
    return;
  }

  if (a === 'close-preview') {
    previewGroupId = null;
    renderMediaList();
    return;
  }

  if (a === 'toggle-search') {
    searchOpen = !searchOpen;
    if (!searchOpen) {
      searchQuery = '';
      const input = document.getElementById('search-input') as HTMLInputElement | null;
      const clearSearch = document.getElementById('search-clear') as HTMLButtonElement | null;
      if (input) input.value = '';
      if (clearSearch) clearSearch.hidden = true;
      renderMediaList();
    } else {
      renderSearchVisibility(visibleGroups().length);
      (document.getElementById('search-input') as HTMLInputElement | null)?.focus();
    }
    return;
  }

  if (a === 'toggle-filter') {
    filterPanelOpen = !filterPanelOpen;
    renderFilterPanel();
    return;
  }

  if (a === 'reset-filters') {
    searchQuery = '';
    const input = document.getElementById('search-input') as HTMLInputElement | null;
    const clearSearch = document.getElementById('search-clear') as HTMLButtonElement | null;
    if (input) input.value = '';
    if (clearSearch) clearSearch.hidden = true;
    filters = { ...DEFAULT_FILTERS, types: [...DEFAULT_FILTERS.types] };
    renderFilterPanel();
    renderMediaList();
    return;
  }

  if (a === 'menu') {
    const gid = el.dataset.group;
    if (gid) openSplitMenu(gid, el);
    return;
  }

  if (a === 'clear') {
    startDelayedClear();
    return;
  }

  if (a === 'options') {
    if (IS_DEMO) toast('Options opened');
    else await api.runtime.openOptionsPage();
    return;
  }

  if (busy) return;
  busy = true;
  if (el instanceof HTMLButtonElement) el.disabled = true;

  try {
    let r: ActionResult | undefined;
    switch (a) {
      case 'media': {
        const gid = el.dataset.group!;
        const group = state.groups.find((g) => g.id === gid);
        const option = group ? chosenOptionFor(group) : undefined;
        if (!group || !option) {
          r = { ok: false, error: tr('mediaGone', 'media item is gone (page navigated?)') };
          break;
        }
        r = await dispatchGroupDownload(group, option);
        break;
      }
      case 'download-bulk': {
        const items = filterGroups(visibleGroups(), searchQuery, filters)
          .filter((g) => !g.noisy && selectedGroupIds.has(g.id) && isDownloadableGroup(g))
          .map((group) => ({ group, option: chosenOptionFor(group)! }))
          .filter((x) => Boolean(x.option));
        if (!items.length) {
          r = { ok: false, error: 'No streams selected' };
          break;
        }
        if (IS_DEMO) {
          r = { ok: true, count: items.length };
        } else {
          r = await sendInternal<ActionResult>({
            kind: 'downloadGroupsBulk',
            tabId,
            tabUrl: state.tabUrl,
            items,
          });
        }
        if (r?.ok) {
          bulkMode = false;
          selectedGroupIds.clear();
          renderMediaList();
          toast(`Sent ${r.count ?? items.length} streams to Prism Plus`);
        }
        break;
      }
      case 'mse-start':
      case 'mse-stop':
      case 'mse-save':
      case 'mse-clear': {
        const action = a.replace('mse-', '') as 'start' | 'stop' | 'save' | 'clear';
        if (IS_DEMO) {
          const cur: MseCaptureStatus = state.mseCapture ?? {
            available: true,
            recording: false,
            bytes: 0,
            videoBytes: 0,
            audioBytes: 0,
            chunks: 0,
            mimes: ['video/mp4', 'audio/mp4'],
            hasInit: true,
          };
          if (action === 'start') {
            state.mseCapture = { ...cur, recording: true, bytes: cur.bytes || 14_800_000, videoBytes: cur.videoBytes || 12_400_000, audioBytes: cur.audioBytes || 2_400_000, chunks: cur.chunks || 42 };
            toast('Recording MSE stream');
          } else if (action === 'stop') {
            state.mseCapture = { ...cur, recording: false };
            toast('Stopped MSE recording');
          } else if (action === 'save') {
            toast('Saved recorded MSE stream');
          } else if (action === 'clear') {
            state.mseCapture = { ...cur, recording: false, bytes: 0, videoBytes: 0, audioBytes: 0, chunks: 0 };
            toast('Cleared MSE buffer');
          }
          renderMediaList();
          r = { ok: true };
        } else {
          const res = await sendInternal<ActionResult & { mseCapture?: MseCaptureStatus }>({
            kind: 'mseControl',
            tabId,
            action,
            title: state.pageTitle,
          });
          if (res?.mseCapture) state.mseCapture = res.mseCapture;
          renderMediaList();
          r = res;
          if (res?.ok) {
            const label =
              action === 'start'
                ? 'Recording MSE stream'
                : action === 'stop'
                  ? 'Stopped MSE recording'
                  : action === 'save'
                    ? 'Saved recorded MSE stream'
                    : 'Cleared MSE buffer';
            toast(label);
          }
        }
        break;
      }
      case 'download-page': {
        if (IS_DEMO) {
          r = { ok: true };
          toast('Sent page to Prism Plus');
        } else {
          r = await sendInternal<ActionResult>({
            kind: 'downloadPageWithPrism',
            tabId: state.tabId,
            pageUrl: state.tabUrl,
            title: state.pageTitle,
          });
          if (r?.ok) toast('Sent page to Prism Plus');
        }
        break;
      }
      case 'toggle-exclude': {
        const host = hostOf(state.tabUrl);
        if (!host) return;
        const nextExcluded = !state.siteExcluded;
        if (IS_DEMO) {
          state.siteExcluded = nextExcluded;
          r = { ok: true };
        } else {
          r = await sendInternal<ActionResult>({ kind: 'toggleSiteExcluded', host, excluded: nextExcluded, tabId });
          if (r?.ok) {
            const refreshed = await fetchState();
            if (refreshed) state = refreshed;
          }
        }
        renderToolbar();
        renderMediaList();
        toast(state.siteExcluded ? `Excluded ${host}` : `Enabled ${host}`);
        break;
      }
      case 'toggle-extensive':
      case 'enable-extensive': {
        const next = a === 'enable-extensive' ? true : !state.extensiveDetection;
        if (IS_DEMO) {
          state.extensiveDetection = next;
          r = { ok: true };
        } else {
          r = await sendInternal<ActionResult>({ kind: 'setExtensiveDetection', enabled: next, tabId });
          if (r?.ok) state.extensiveDetection = next;
        }
        renderToolbar();
        renderMediaList();
        toast(next ? 'Extensive detection enabled' : 'Extensive detection off');
        break;
      }
      case 'toggle-compact': {
        const next = !state.compactPopup;
        if (IS_DEMO) {
          state.compactPopup = next;
          r = { ok: true };
        } else {
          r = await sendInternal<ActionResult>({ kind: 'setCompactPopup', compact: next });
          if (r?.ok) state.compactPopup = next;
        }
        applyCompactAttr(state.compactPopup);
        renderToolbar();
        break;
      }
      case 'rescan': {
        cancelPendingClear();
        const btn = document.getElementById('rescan-btn');
        btn?.classList.add('is-spin');
        if (IS_DEMO) {
          r = { ok: true };
        } else {
          r = await sendInternal<ActionResult>({ kind: 'rescanTab', tabId });
          const refreshed = await fetchState();
          if (refreshed) state = refreshed;
        }
        setTimeout(() => btn?.classList.remove('is-spin'), 450);
        renderMediaList();
        if (r?.ok) toast('Page rescanned');
        break;
      }
      case 'unhide-all': {
        if (IS_DEMO) {
          state.hiddenIds = [];
          r = { ok: true };
        } else {
          r = await sendInternal<ActionResult>({ kind: 'unhideAllGroups', tabId });
          if (r?.ok) state.hiddenIds = [];
        }
        renderMediaList();
        break;
      }
      case 'collect': {
        const mode = el.dataset.mode as BatchKind;
        if (IS_DEMO) {
          r = { ok: true, count: mode === 'links' ? 14 : mode === 'images' ? 8 : 3 };
        } else {
          r = await sendInternal<ActionResult>({ kind: 'collect', tabId, mode });
        }
        if (r?.ok) {
          toast(
            r.count === 1
              ? tr('sentOne', 'Sent 1 item to Prism Plus')
              : r.count
                ? tr('sentMany', `Sent ${r.count} items to Prism Plus`, String(r.count))
                : tr('nothingFound', 'Nothing found on this page'),
          );
        }
        break;
      }
      case 'open':
      case 'launch': {
        if (IS_DEMO) {
          state.connection = { state: 'connected', appVersion: '1.4.4' };
          renderHeader();
          renderAlert();
          r = { ok: true };
          toast('Launched Prism Plus');
        } else {
          r = await sendInternal<ActionResult>({ kind: 'openApp', page: 'main' });
          if (r?.ok) {
            if (a === 'open') window.close();
            else await refreshStatus();
          }
        }
        break;
      }
      case 'retry': {
        await refreshStatus();
        r = { ok: true };
        break;
      }
    }
    if (r && !r.ok) toast(r.error ?? tr('somethingWentWrong', 'Something went wrong'), { bad: true });
    else if (!r) toast(tr('extensionRestarting', 'Prism Plus extension is restarting — try again'), { bad: true });
  } finally {
    busy = false;
    if (el instanceof HTMLButtonElement) el.disabled = false;
    if (a !== 'retry' && a !== 'launch' && a !== 'toggle-compact' && !IS_DEMO) void refreshStatus();
  }
}

async function handleMenuAction(item: HTMLElement): Promise<void> {
  if (!state) return;
  const actName = item.dataset.menuAct;
  const gid = item.dataset.group;
  closeSplitMenu();
  if (!actName || !gid) return;
  const group = state.groups.find((g) => g.id === gid);
  if (!group) return;
  const picked = chosenOptionFor(group);

  switch (actName) {
    case 'preview': {
      previewGroupId = previewGroupId === group.id ? null : group.id;
      renderMediaList();
      break;
    }
    case 'audio': {
      const audioOpt = group.options.find((o) => o.role === 'audio') ?? picked;
      if (audioOpt) {
        const r = await dispatchGroupDownload(group, audioOpt, { audioOnly: true });
        if (!r.ok) toast(r.error ?? tr('somethingWentWrong', 'Something went wrong'), { bad: true });
      }
      break;
    }
    case 'subtitles': {
      const subOpt =
        (picked?.role === 'subtitles' ? picked : undefined) ??
        group.options.find((o) => o.role === 'subtitles');
      if (subOpt) {
        const r = await dispatchGroupDownload(group, subOpt);
        if (!r.ok) toast(r.error ?? tr('somethingWentWrong', 'Something went wrong'), { bad: true });
      }
      break;
    }
    case 'copy': {
      const url = picked?.url || group.primary.url;
      try {
        await navigator.clipboard.writeText(url);
        toast('Copied URL');
      } catch {
        toast('Could not copy URL', { bad: true });
      }
      break;
    }
    case 'open-in-prism': {
      if (IS_DEMO) {
        toast('Sent page to Prism Plus');
        break;
      }
      const r = await sendInternal<ActionResult>({
        kind: 'downloadPageWithPrism',
        tabId: state.tabId,
        pageUrl: group.pageUrl,
        title: group.title,
      });
      if (r?.ok) toast('Sent page to Prism Plus');
      else toast(r?.error ?? tr('somethingWentWrong', 'Something went wrong'), { bad: true });
      break;
    }
    case 'direct': {
      if (picked) {
        const r = await dispatchGroupDownload(group, picked, { directFallback: true });
        if (!r.ok) toast(r.error ?? tr('somethingWentWrong', 'Something went wrong'), { bad: true });
      }
      break;
    }
    case 'hide': {
      if (!state.hiddenIds.includes(group.id)) state.hiddenIds = [...state.hiddenIds, group.id];
      if (!IS_DEMO) void sendInternal({ kind: 'hideGroup', tabId: state.tabId, groupId: group.id });
      renderMediaList();
      toast('Item hidden', {
        undoLabel: 'Undo',
        durationMs: 3200,
        onUndo: () => {
          if (!state) return;
          state.hiddenIds = state.hiddenIds.filter((id) => id !== group.id);
          if (!IS_DEMO) void sendInternal({ kind: 'unhideGroup', tabId: state.tabId, groupId: group.id });
          renderMediaList();
        },
      });
      break;
    }
  }
}

/* ------------------------------ Event Wiring --------------------------- */

app.addEventListener('click', (e) => {
  const target = e.target as HTMLElement;

  const menuBtn = target.closest<HTMLElement>('[data-menu-act]');
  if (menuBtn) {
    void handleMenuAction(menuBtn);
    return;
  }

  const typeBtn = target.closest<HTMLElement>('[data-filter-type]');
  if (typeBtn) {
    const ft = typeBtn.dataset.filterType as FilterType;
    const exists = filters.types.includes(ft);
    if (exists && filters.types.length > 1) {
      filters.types = filters.types.filter((t) => t !== ft);
    } else if (!exists) {
      filters.types = [...filters.types, ft];
    }
    renderFilterPanel();
    renderMediaList();
    return;
  }

  const actEl = target.closest<HTMLElement>('[data-act]');
  if (actEl) {
    if (actEl.dataset.act !== 'menu') closeSplitMenu();
    void act(actEl);
    return;
  }

  if (!target.closest('#split-menu')) closeSplitMenu();
});

app.addEventListener('change', async (e) => {
  const target = e.target as HTMLElement;

  if (target instanceof HTMLInputElement && target.dataset.bulkId) {
    const id = target.dataset.bulkId;
    if (target.checked) selectedGroupIds.add(id);
    else selectedGroupIds.delete(id);
    renderMediaList();
    return;
  }

  if (target instanceof HTMLInputElement && target.id === 'bulk-select-all') {
    const downloadable = filterGroups(visibleGroups(), searchQuery, filters).filter(
      (g) => !g.noisy && isDownloadableGroup(g),
    );
    selectedGroupIds.clear();
    if (target.checked) {
      for (const g of downloadable) selectedGroupIds.add(g.id);
    }
    renderMediaList();
    return;
  }

  if (target instanceof HTMLSelectElement && target.dataset.group) {
    chosen.set(target.dataset.group, target.value);
    renderMediaList();
    return;
  }

  if (target.id === 'filter-height' && target instanceof HTMLSelectElement) {
    filters.minHeight = Number(target.value) || 0;
    renderFilterPanel();
    renderMediaList();
    return;
  }

  if (target.id === 'filter-sort' && target instanceof HTMLSelectElement) {
    filters.sort = target.value as SortMode;
    renderFilterPanel();
    renderMediaList();
    return;
  }

  if (target.id === 'capture' && target instanceof HTMLInputElement && state) {
    const paused = !target.checked;
    state.state.paused = paused;
    if (!IS_DEMO) await sendInternal({ kind: 'setPaused', paused });
    renderToolbar();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (openMenuGroupId) {
      closeSplitMenu();
      return;
    }
    if (previewGroupId) {
      previewGroupId = null;
      renderMediaList();
      return;
    }
    if (bulkMode) {
      bulkMode = false;
      selectedGroupIds.clear();
      renderMediaList();
      return;
    }
    if (searchOpen && !searchQuery) {
      searchOpen = false;
      renderSearchVisibility(visibleGroups().length);
    }
    return;
  }
  if (
    e.key === '/' &&
    !e.ctrlKey &&
    !e.metaKey &&
    !e.altKey &&
    !(e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement || e.target instanceof HTMLSelectElement)
  ) {
    e.preventDefault();
    searchOpen = true;
    renderSearchVisibility(visibleGroups().length);
    (document.getElementById('search-input') as HTMLInputElement | null)?.focus();
  }
});

window.addEventListener('pagehide', flushPendingClear);

if (api?.runtime?.onMessage) {
  api.runtime.onMessage.addListener((msg: { kind?: string; tabId?: number }) => {
    if (msg?.kind === 'mediaChanged' && msg.tabId === tabId) follow();
    return false;
  });
}

/* ------------------------------ Demo Preview Data ---------------------- */

function svgThumb(label: string, accent: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="72" viewBox="0 0 120 72"><rect width="120" height="72" fill="#13222a"/><rect x="8" y="8" width="104" height="56" rx="4" fill="#1d333f"/><circle cx="60" cy="36" r="14" fill="${accent}" fill-opacity="0.24"/><polygon points="56,30 67,36 56,42" fill="#edf5f7"/><text x="12" y="20" fill="#a3bcc7" font-family="sans-serif" font-size="9" font-weight="600">${label}</text></svg>`;
  return `data:image/svg+xml;utf8,${encodeURIComponent(svg)}`;
}

function buildDemoState(): PopupGroupsState {
  const now = Date.now();
  const base = defaultState();
  base.appVersion = '1.4.3';
  const ytDemoDetection: DetectedMedia = {
    id: 'demo-yt',
    tabId: 1,
    url: 'https://www.youtube.com/watch?v=uxpDa-c-4Mc',
    kind: 'direct',
    origin: 'page',
    pageUrl: 'https://www.youtube.com/watch?v=uxpDa-c-4Mc',
    pageTitle: 'Charge — Blender Open Movie (4K) - YouTube',
    host: 'youtube.com',
    title: 'Charge — Blender Open Movie (4K)',
    thumbnail: svgThumb('4K HDR', '#38a8cc'),
    duration: 214,
    width: 3840,
    height: 2160,
    qualityHeights: [2160, 1080, 720],
    youtubeFormats: [
      { height: 2160, width: 3840, fps: 60, vcodec: 'AV1', container: 'WEBM', size: 422 * 1024 * 1024, estimatedSize: true },
      { height: 1080, width: 1920, fps: 30, vcodec: 'H.264', container: 'MP4', size: 159 * 1024 * 1024, estimatedSize: true },
      { height: 720, width: 1280, fps: 30, vcodec: 'H.264', container: 'MP4', size: 88 * 1024 * 1024, estimatedSize: true },
    ],
    youtubeAudio: {
      m4aSize: 13 * 1024 * 1024,
      mp3EstSize: 19 * 1024 * 1024,
      estimatedSize: true,
    },
    youtube: true,
    hasAudio: true,
    supported: true,
    discoveredAt: now - 30_000,
    lastSeenAt: now - 1000,
  };

  // Override youtube grouping quirk in demo mode so all 4 sample cards show simultaneously!
  const otherDemoDetections: DetectedMedia[] = [
    {
      id: 'demo-hls',
      tabId: 1,
      url: 'https://cdn.twitch.tv/live/finals/master.m3u8',
      kind: 'hls',
      origin: 'network',
      pageUrl: 'https://www.twitch.tv/esl_finals',
      pageTitle: 'Grand Finals — Main Broadcast',
      host: 'twitch.tv',
      title: 'Grand Finals — Main Broadcast (60fps)',
      thumbnail: svgThumb('HLS', '#49cf9f'),
      duration: 3420,
      hasAudio: true,
      supported: true,
      hls: {
        masterUrl: 'https://cdn.twitch.tv/live/finals/master.m3u8',
        variants: [
          { url: 'https://cdn.twitch.tv/live/finals/1080p60.m3u8', bandwidth: 6_200_000, width: 1920, height: 1080, fps: 60 },
          { url: 'https://cdn.twitch.tv/live/finals/720p60.m3u8', bandwidth: 3_100_000, width: 1280, height: 720, fps: 60 },
          { url: 'https://cdn.twitch.tv/live/finals/480p.m3u8', bandwidth: 1_400_000, width: 854, height: 480, fps: 30 },
        ],
        audio: [
          { url: 'https://cdn.twitch.tv/live/finals/audio-en.m3u8', name: 'English (Source)', lang: 'en', type: 'audio', isDefault: true },
        ],
        subtitles: [
          { url: 'https://cdn.twitch.tv/live/finals/subs-en.vtt', name: 'English CC', lang: 'en', type: 'subtitles', isDefault: true },
          { url: 'https://cdn.twitch.tv/live/finals/subs-ja.vtt', name: 'Japanese', lang: 'ja', type: 'subtitles' },
        ],
        duration: 3420,
      },
      discoveredAt: now - 20_000,
      lastSeenAt: now - 2000,
    },
    {
      id: 'demo-mp4',
      tabId: 1,
      url: 'https://assets.example.com/releases/product-demo-1080p.mp4',
      kind: 'direct',
      origin: 'network',
      pageUrl: 'https://example.com/showcase',
      pageTitle: 'Product Showcase',
      host: 'example.com',
      title: 'product-demo-1080p.mp4',
      thumbnail: svgThumb('MP4', '#8ba7b4'),
      contentType: 'video/mp4',
      size: 50_960_793,
      duration: 92,
      width: 1920,
      height: 1080,
      hasAudio: true,
      supported: true,
      discoveredAt: now - 15_000,
      lastSeenAt: now - 3000,
    },
    {
      id: 'demo-noise',
      tabId: 1,
      url: 'https://assets.example.com/hero-loop-ambient.mp4',
      kind: 'direct',
      origin: 'media-element',
      pageUrl: 'https://example.com/showcase',
      pageTitle: 'Product Showcase',
      host: 'example.com',
      title: 'hero-loop-ambient.mp4',
      contentType: 'video/mp4',
      size: 420_000,
      duration: 4,
      width: 1280,
      height: 720,
      hasAudio: false,
      ambientLoop: true,
      supported: true,
      discoveredAt: now - 10_000,
      lastSeenAt: now - 4000,
    },
  ];

  const combined = [...groupDetections([ytDemoDetection]), ...groupDetections(otherDemoDetections)];
  const params = new URLSearchParams(location.search);
  const offlineDemo = params.get('offline') === '1';
  const probingDemo = params.get('probing') === '1';
  const mseDemo = params.get('mse') === '1';
  const liveDemo = params.get('live') === '1';
  if (liveDemo && combined[1]) {
    combined[1].isLive = true;
    combined[1].duration = undefined;
  }
  if (params.get('bulk') === '1') {
    bulkMode = true;
    for (const g of combined) {
      if (!g.noisy && isDownloadableGroup(g)) selectedGroupIds.add(g.id);
    }
  }
  base.appVersion = '1.4.4';

  return {
    groups: combined,
    hiddenIds: [],
    tabId: 1,
    tabUrl: 'https://www.youtube.com/watch?v=uxpDa-c-4Mc',
    pageTitle: 'Charge — Blender Open Movie (4K)',
    siteExcluded: false,
    extensiveDetection: mseDemo,
    compactPopup: params.get('compact') === '1',
    probing: probingDemo,
    ...(mseDemo
      ? {
          mseCapture: {
            available: true,
            recording: true,
            bytes: 18_600_000,
            videoBytes: 15_900_000,
            audioBytes: 2_700_000,
            chunks: 54,
            mimes: ['video/mp4; codecs="avc1.640028"', 'audio/mp4; codecs="mp4a.40.2"'],
            hasInit: true,
          },
        }
      : {}),
    state: base,
    connection: offlineDemo
      ? { state: 'app_down', error: 'Native host unreachable' }
      : { state: 'connected', appVersion: '1.4.4' },
    appVersion: '1.4.4',
  };
}

/* ------------------------------ Init ----------------------------------- */

(async () => {
  if (!IS_DEMO) {
    const q = new URLSearchParams(location.search).get('tabId');
    if (q) tabId = Number(q);
    else if (api?.tabs?.query) {
      const [tab] = await api.tabs.query({ active: true, currentWindow: true });
      tabId = tab?.id ?? -1;
    }
  } else {
    tabId = 1;
  }
  await load();
  await refreshStatus();
})();
