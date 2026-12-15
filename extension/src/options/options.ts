import { api, sendInternal } from '../shared/api';
import { localizeDocument, t } from '../shared/i18n';
import { prismMark } from '../shared/icons';
import type { CaptureSettings } from '../shared/protocol';
import {
  DEFAULT_FILENAME_TEMPLATE,
  DEFAULT_SETTINGS,
  STATE_KEY,
  type StoredState,
  applyFilenameTemplate,
  normalizeState,
} from '../shared/settings';

if (api?.runtime?.id && api.i18n) localizeDocument();
const PREVIEW_PARAMS = new URLSearchParams(location.search);
const IS_DEMO = PREVIEW_PARAMS.has('demo');
if (IS_DEMO) {
  const demoTheme = PREVIEW_PARAMS.get('theme');
  if (demoTheme === 'light' || demoTheme === 'dark') {
    document.documentElement.dataset.theme = demoTheme;
  }
}

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const form = $<HTMLFormElement>('form');
const status = $<HTMLSpanElement>('status');

$('mark').innerHTML = prismMark(26);

function setStatus(text: string, kind: '' | 'ok' | 'bad' = ''): void {
  status.textContent = text;
  status.className = `muted small ${kind}`;
}

function updateTemplatePreview(): void {
  const input = $<HTMLInputElement>('filenameTemplate');
  const preview = document.getElementById('template-preview');
  if (!input || !preview) return;
  const rendered = applyFilenameTemplate(input.value || DEFAULT_FILENAME_TEMPLATE, {
    title: 'Big Buck Bunny',
    quality: '1080p',
    host: 'vimeo.com',
    ext: 'mp4',
  });
  preview.textContent = `Preview: ${rendered}`;
}

function fill(s: CaptureSettings, st?: StoredState): void {
  $<HTMLInputElement>('captureEnabled').checked = s.captureEnabled;
  $<HTMLInputElement>('extensiveDetection').checked = Boolean(st?.extensiveDetection);
  $<HTMLInputElement>('compactPopup').checked = Boolean(st?.compactPopup);
  $<HTMLInputElement>('showVideoButton').checked = s.showVideoButton;
  $<HTMLInputElement>('compactVideoButton').checked = s.videoButtonStyle === 'compact';
  $<HTMLInputElement>('videoMinDurationSecs').value = String(s.videoMinDurationSecs ?? 0);
  $<HTMLInputElement>('filenameTemplate').value = s.filenameTemplate || DEFAULT_FILENAME_TEMPLATE;
  updateTemplatePreview();
  $<HTMLSelectElement>('bypassKey').value = s.bypassKey;
  $<HTMLTextAreaElement>('extensions').value = s.extensions.join(' ');
  $<HTMLTextAreaElement>('mimeTypes').value = s.mimeTypes.join('\n');
  $<HTMLInputElement>('minSize').value = String(Math.round(s.minSize / 1024));
  $<HTMLTextAreaElement>('excludedSites').value = s.excludedSites.join('\n');
  $<HTMLTextAreaElement>('videoSites').value = s.videoSites.join('\n');
  if (st) {
    $('source-line').textContent =
      st.settingsSource === 'app'
        ? t('localOverridesApp', st.appVersion ? ` (v${st.appVersion})` : '')
        : t('usingLocalSettings');
  }
}

function read(): Partial<CaptureSettings> {
  const lines = (id: string) => $<HTMLTextAreaElement>(id).value.split(/\n+/).map((s) => s.trim()).filter(Boolean);
  return {
    captureEnabled: $<HTMLInputElement>('captureEnabled').checked,
    showVideoButton: $<HTMLInputElement>('showVideoButton').checked,
    videoButtonStyle: $<HTMLInputElement>('compactVideoButton').checked ? 'compact' : 'full',
    videoMinDurationSecs: Math.max(0, Math.floor(Number($<HTMLInputElement>('videoMinDurationSecs').value) || 0)),
    filenameTemplate: $<HTMLInputElement>('filenameTemplate').value.trim() || DEFAULT_FILENAME_TEMPLATE,
    bypassKey: $<HTMLSelectElement>('bypassKey').value as CaptureSettings['bypassKey'],
    extensions: $<HTMLTextAreaElement>('extensions').value.split(/[\s,;]+/).filter(Boolean),
    mimeTypes: lines('mimeTypes'),
    minSize: Math.max(0, Number($<HTMLInputElement>('minSize').value) || 0) * 1024,
    excludedSites: lines('excludedSites'),
    videoSites: lines('videoSites'),
  };
}

async function load(): Promise<void> {
  if (!api?.storage?.local) {
    if (IS_DEMO) fill(DEFAULT_SETTINGS);
    return;
  }
  const r = await api.storage.local.get(STATE_KEY);
  const st = normalizeState(r[STATE_KEY]);
  fill(st.settings, st);
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const extensive = $<HTMLInputElement>('extensiveDetection').checked;
  const compact = $<HTMLInputElement>('compactPopup').checked;
  const [r] = await Promise.all([
    sendInternal<{ ok: boolean; state?: StoredState; error?: string }>({ kind: 'saveSettings', settings: read() }),
    sendInternal({ kind: 'setExtensiveDetection', enabled: extensive }),
    sendInternal({ kind: 'setCompactPopup', compact }),
  ]);
  if (r?.ok && r.state) {
    fill(r.state.settings, { ...r.state, extensiveDetection: extensive, compactPopup: compact });
    setStatus(t('saved'), 'ok');
  } else setStatus(r?.error ?? t('couldNotSave'), 'bad');
});

$('reset').addEventListener('click', () => {
  fill(DEFAULT_SETTINGS);
  $<HTMLInputElement>('extensiveDetection').checked = false;
  $<HTMLInputElement>('compactPopup').checked = false;
  setStatus(t('defaultsRestored'));
});

$('sync').addEventListener('click', async () => {
  setStatus(t('askingPrism'));
  const r = await sendInternal<{ ok: boolean; state?: StoredState; error?: string }>({ kind: 'syncSettings' });
  if (r?.ok && r.state) {
    fill(r.state.settings, r.state);
    setStatus(t('settingsSynced'), 'ok');
  } else setStatus(t('syncFailed', r?.error ?? t('noAnswer')), 'bad');
});

$<HTMLInputElement>('filenameTemplate').addEventListener('input', updateTemplatePreview);
document.querySelectorAll<HTMLButtonElement>('.token-chip').forEach((chip) => {
  chip.addEventListener('click', () => {
    const token = chip.dataset.token;
    const input = $<HTMLInputElement>('filenameTemplate');
    if (!token || !input) return;
    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? input.value.length;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const sep = before && !/[\s._\-[({]$/.test(before) && token !== '.{ext}' ? ' ' : '';
    input.value = `${before}${sep}${token}${after}`;
    const pos = before.length + sep.length + token.length;
    input.setSelectionRange(pos, pos);
    input.focus();
    updateTemplatePreview();
  });
});

void load();
