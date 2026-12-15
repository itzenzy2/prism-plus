/**
 * DASH MPD parsing without a DOM (service workers have no DOMParser).
 * Supports SegmentTemplate (number/time/timeline), SegmentList and
 * single-file SegmentBase representations.
 */

import type { DashInfo, DashRep, DashSegmentTemplate } from './types';

const PREFIX = '(?:[A-Za-z0-9_.-]+:)?';

interface XmlElement {
  attrs: string;
  body: string;
  start: number;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractElements(xml: string, name: string): XmlElement[] {
  const escaped = escapeRegExp(name);
  const re = new RegExp(
    `<${PREFIX}${escaped}\\b([^>]*?)(?:\\/\\s*>|>([\\s\\S]*?)<\\/${PREFIX}${escaped}\\s*>)`,
    'gi',
  );
  const out: XmlElement[] = [];
  let match: RegExpExecArray | null;
  let guard = 0;
  while ((match = re.exec(xml)) !== null && guard++ < 5000) {
    out.push({ attrs: match[1] ?? '', body: match[2] ?? '', start: match.index });
    if (match[0].length === 0) re.lastIndex++;
  }
  return out;
}

function firstElementText(xml: string, name: string): string | undefined {
  const el = extractElements(xml, name)[0];
  return el ? el.body.trim() : undefined;
}

export function parseDashAttributes(input: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(input)) !== null) {
    const key = match[1];
    if (key) attrs[key] = match[2] ?? match[3] ?? '';
  }
  return attrs;
}

function attr(attrs: Record<string, string>, name: string): string | undefined {
  if (attrs[name] != null) return attrs[name];
  const lower = name.toLowerCase();
  const key = Object.keys(attrs).find((k) => k.toLowerCase() === lower);
  return key ? attrs[key] : undefined;
}

function num(value?: string): number | undefined {
  if (value == null || value === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

function resolve(ref: string | undefined, base: string): string | undefined {
  if (!ref) return undefined;
  const trimmed = ref.trim();
  try {
    return new URL(trimmed, base).toString();
  } catch {
    return undefined;
  }
}

export function parseIsoDuration(value?: string): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed === 'P' || trimmed === 'PT') return undefined;
  const m = trimmed.match(
    /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i,
  );
  if (!m) return undefined;
  const years = Number(m[1] ?? 0);
  const months = Number(m[2] ?? 0);
  const days = Number(m[3] ?? 0);
  const hours = Number(m[4] ?? 0);
  const minutes = Number(m[5] ?? 0);
  const seconds = Number(m[6] ?? 0);
  const total =
    years * 365 * 86400 +
    months * 30 * 86400 +
    days * 86400 +
    hours * 3600 +
    minutes * 60 +
    seconds;
  return Number.isFinite(total) ? total : undefined;
}

function baseUrlOf(xml: string): string | undefined {
  return firstElementText(xml, 'BaseURL');
}

function templateFromElement(el: XmlElement): DashSegmentTemplate | undefined {
  const a = parseDashAttributes(el.attrs);
  const media = a.media;
  if (!media) return undefined;
  const timelineEl = extractElements(el.body, 'SegmentTimeline')[0];
  let timeline: DashSegmentTemplate['timeline'];
  if (timelineEl) {
    const entries = extractElements(timelineEl.body, 'S');
    timeline = entries.map((entry) => {
      const sa = parseDashAttributes(entry.attrs);
      // t omitted means "continue from the previous segment"; -1 is the sentinel.
      return { t: num(sa.t) ?? -1, d: num(sa.d) ?? 0, r: num(sa.r) ?? 0 };
    });
  }
  return {
    media,
    initialization: a.initialization,
    startNumber: num(a.startNumber) ?? 1,
    timescale: num(a.timescale) ?? 1,
    duration: num(a.duration),
    endNumber: num(a.endNumber),
    timeline,
  };
}

function templateOf(xml: string): DashSegmentTemplate | undefined {
  const el = extractElements(xml, 'SegmentTemplate')[0];
  return el ? templateFromElement(el) : undefined;
}

interface ListInfo {
  segments: Array<{ url: string; range?: string }>;
  init?: { url: string; range?: string };
}

function segmentListOf(xml: string, base: string): ListInfo | undefined {
  const el = extractElements(xml, 'SegmentList')[0];
  if (!el) return undefined;
  const segments: Array<{ url: string; range?: string }> = [];
  const baseFromList = baseUrlOf(el.body);
  const listBase = resolve(baseFromList, base) ?? base;
  for (const item of extractElements(el.body, 'SegmentURL')) {
    const a = parseDashAttributes(item.attrs);
    const url = resolve(a.media, listBase) ?? listBase;
    if (url) segments.push({ url, range: a.mediaRange });
  }
  const initEl = extractElements(el.body, 'Initialization')[0];
  let init: ListInfo['init'];
  if (initEl) {
    const a = parseDashAttributes(initEl.attrs);
    const url = resolve(a.sourceURL, listBase) ?? listBase;
    if (url) init = { url, range: a.range };
  }
  if (!segments.length) return undefined;
  return { segments, init };
}

function inferType(
  mimeType?: string,
  codecs?: string,
  contentType?: string,
  width?: number,
  height?: number,
): DashRep['type'] | undefined {
  const ct = (contentType ?? '').toLowerCase();
  const mime = (mimeType ?? '').toLowerCase();
  const codec = (codecs ?? '').toLowerCase();
  if (ct === 'video' || mime.startsWith('video/') || width || height) return 'video';
  if (ct === 'audio' || mime.startsWith('audio/')) return 'audio';
  if (ct === 'text' || mime.includes('ttml') || mime.startsWith('text/')) return 'text';
  if (/avc|hvc|hev|vp0?9|av01|dvh/.test(codec)) return 'video';
  if (/mp4a|opus|ac-3|ec-3|flac|vorbis/.test(codec)) return 'audio';
  if (/stpp|wvtt/.test(codec)) return 'text';
  return undefined;
}

function drmInfo(xml: string): string | undefined {
  const protections = extractElements(xml, 'ContentProtection');
  if (!protections.length) return undefined;
  const systems = new Set<string>();
  for (const protection of protections) {
    const a = parseDashAttributes(protection.attrs);
    const scheme = (a.schemeIdUri ?? '').toLowerCase();
    if (scheme.includes('widevine') || scheme.includes('edef8ba9')) systems.add('Widevine');
    else if (scheme.includes('playready') || scheme.includes('9a04f079')) systems.add('PlayReady');
    else if (scheme.includes('fairplay') || scheme.includes('94ce86fb')) systems.add('FairPlay');
    else if (scheme.includes('clearkey') || scheme.includes('e2719d58')) systems.add('ClearKey');
    else systems.add('ContentProtection');
  }
  const label = [...systems].join(' / ');
  return `This DASH stream is DRM protected (${label}). DRM-protected streams cannot be bypassed.`;
}

function parseFrameRate(value?: string): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes('/')) {
    const [n, d] = trimmed.split('/').map(Number);
    if (n && d && Number.isFinite(n) && Number.isFinite(d) && d > 0) return n / d;
    return undefined;
  }
  const v = Number(trimmed);
  return Number.isFinite(v) && v > 0 ? v : undefined;
}

function periodBase(mpdXml: string, periodBody: string, mpdBase: string): string {
  const periodIdx = mpdXml.search(new RegExp(`<${PREFIX}Period\\b`, 'i'));
  const beforePeriods = periodIdx >= 0 ? mpdXml.slice(0, periodIdx) : mpdXml;
  const mpdLevelBase = resolve(baseUrlOf(beforePeriods), mpdBase) ?? mpdBase;
  const periodHead = periodBody.replace(
    new RegExp(
      `<${PREFIX}AdaptationSet\\b[^>]*?\\/>|<${PREFIX}AdaptationSet\\b[^>]*>[\\s\\S]*?<\\/${PREFIX}AdaptationSet\\s*>`,
      'gi',
    ),
    '',
  );
  const ownBase = resolve(baseUrlOf(periodHead), mpdLevelBase);
  return ownBase ?? mpdLevelBase;
}

/** Parse a DASH MPD into downloadable representations. */
export function parseDashManifest(xml: string, mpdUrl: string): DashInfo {
  const mpdAttrs = parseDashAttributes(extractElements(xml, 'MPD')[0]?.attrs ?? '');
  const duration = parseIsoDuration(attr(mpdAttrs, 'mediaPresentationDuration'));
  const isLive = (attr(mpdAttrs, 'type') ?? 'static').toLowerCase() === 'dynamic';
  const mpdBase = mpdUrl;
  const drmReason = drmInfo(xml);

  const periods = extractElements(xml, 'Period');
  const periodBodies = periods.length ? periods.map((p) => p.body) : [xml];
  const video: DashRep[] = [];
  const audio: DashRep[] = [];
  const text: DashRep[] = [];
  let found = 0;

  for (const body of periodBodies) {
    const periodAttrs = parseDashAttributes(periods.find((p) => p.body === body)?.attrs ?? '');
    const thisPeriodDuration = parseIsoDuration(attr(periodAttrs, 'duration')) ?? duration;
    const pBase = periodBase(xml, body, mpdBase);

    for (const set of extractElements(body, 'AdaptationSet')) {
      const setAttrs = parseDashAttributes(set.attrs);
      const contentType = attr(setAttrs, 'contentType');
      const setMime = attr(setAttrs, 'mimeType');
      const setCodecs = attr(setAttrs, 'codecs');
      const setLang = attr(setAttrs, 'lang');
      const setWidth = num(attr(setAttrs, 'width'));
      const setHeight = num(attr(setAttrs, 'height'));
      const setFps = parseFrameRate(attr(setAttrs, 'frameRate'));
      const setType = inferType(setMime, setCodecs, contentType, setWidth, setHeight);

      // A Representation's own BaseURL must not shadow the AdaptationSet's.
      const setBodyWithoutReps = set.body.replace(
        new RegExp(
          `<${PREFIX}Representation\\b[^>]*?\\/>|<${PREFIX}Representation\\b[^>]*>[\\s\\S]*?<\\/${PREFIX}Representation\\s*>`,
          'gi',
        ),
        '',
      );
      const setBase = resolve(baseUrlOf(setBodyWithoutReps), pBase) ?? pBase;
      const setTemplate = templateOf(set.body);
      const setList = segmentListOf(set.body, setBase);

      for (const rep of extractElements(set.body, 'Representation')) {
        const repAttrs = parseDashAttributes(rep.attrs);
        const repBase = resolve(baseUrlOf(rep.body), setBase) ?? setBase;
        const mimeType = attr(repAttrs, 'mimeType') ?? setMime;
        const codecs = attr(repAttrs, 'codecs') ?? setCodecs;
        const width = num(attr(repAttrs, 'width')) ?? setWidth;
        const height = num(attr(repAttrs, 'height')) ?? setHeight;
        const fps = parseFrameRate(attr(repAttrs, 'frameRate')) ?? setFps;
        const type = inferType(mimeType, codecs, contentType, width, height) ?? setType;
        if (!type) continue;
        const repsId =
          attr(repAttrs, 'id') ??
          `${type}-${num(attr(repAttrs, 'bandwidth')) ?? 0}-${width ?? 0}x${height ?? 0}`;
        const template = templateOf(rep.body) ?? setTemplate;
        const list = segmentListOf(rep.body, repBase) ?? setList;
        const initEl =
          extractElements(rep.body, 'Initialization')[0] ??
          extractElements(set.body, 'Initialization')[0];
        const initAttrs = parseDashAttributes(initEl?.attrs ?? '');
        const initUrl = resolve(attr(initAttrs, 'sourceURL'), repBase);
        const initRange = attr(initAttrs, 'range');
        const segmentBase =
          extractElements(rep.body, 'SegmentBase')[0] ?? extractElements(set.body, 'SegmentBase')[0];

        const target = type === 'video' ? video : type === 'audio' ? audio : text;
        const repOut: DashRep = {
          id: repsId,
          ...(type === 'video' ? { rawIndex: video.length } : {}),
          type,
          bandwidth: num(attr(repAttrs, 'bandwidth')) ?? num(attr(setAttrs, 'bandwidth')),
          width,
          height,
          fps,
          codecs,
          mimeType,
          lang: attr(repAttrs, 'lang') ?? setLang,
          baseUrl: repBase,
          template,
          segmentList: list?.segments,
          init: list?.init ?? (initUrl ? { url: initUrl, range: initRange } : undefined),
          duration: thisPeriodDuration,
          singleFile: !template && !list,
        };
        if (segmentBase && !template && !list) {
          repOut.singleFile = true;
          if (!repOut.init && initRange) {
            repOut.init = { url: repBase, range: initRange };
          }
        }
        target.push(repOut);
        found++;
      }
    }
  }

  video.sort((a, b) => (b.height ?? 0) - (a.height ?? 0) || (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
  audio.sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
  text.sort((a, b) => (a.lang ?? '').localeCompare(b.lang ?? ''));

  return {
    mpdUrl,
    video,
    audio,
    text,
    isLive,
    duration,
    drm: Boolean(drmReason),
    drmReason,
    multiPeriod: periods.length > 1,
    unsupported: found === 0 ? 'No downloadable representations found in this MPD.' : undefined,
  };
}

function substitute(template: string, rep: DashRep, number: number, time: number): string {
  let out = template.replace(/\$RepresentationID\$/g, rep.id);
  out = out.replace(/\$Bandwidth\$|\$Bandwidth%0(\d+)d\$/g, (_m, width?: string) =>
    String(rep.bandwidth ?? 0).padStart(width ? Number(width) : 0, '0'),
  );
  out = out.replace(/\$Number(?:%0(\d+)d)?\$/g, (_m, width?: string) =>
    String(number).padStart(width ? Number(width) : 0, '0'),
  );
  out = out.replace(/\$Time(?:%0(\d+)d)?\$/g, (_m, width?: string) =>
    String(time).padStart(width ? Number(width) : 0, '0'),
  );
  out = out.replace(/\$\$/g, '$');
  return out;
}

function resolveSegment(ref: string, base: string): string | undefined {
  try {
    return new URL(ref, base).toString();
  } catch {
    return undefined;
  }
}

/** Initialization segment for a representation, if it has one. */
export function dashInitSegment(rep: DashRep): { url: string; range?: string } | undefined {
  if (rep.init) return rep.init;
  if (rep.template?.initialization) {
    const raw = substitute(rep.template.initialization, rep, rep.template.startNumber, 0);
    const url = resolveSegment(raw, rep.baseUrl);
    if (url) return { url };
  }
  return undefined;
}

/** Expand a DASH representation into concrete segments. */
export function dashSegments(
  rep: DashRep,
  totalDuration?: number,
  limit = 20_000,
): Array<{ url: string; range?: string }> {
  if (rep.segmentList?.length) return rep.segmentList.slice(0, limit);
  if (rep.singleFile) return [];

  const template = rep.template;
  if (!template) return [];
  const result: Array<{ url: string; range?: string }> = [];
  const timescale = template.timescale || 1;
  const periodDuration = totalDuration ?? rep.duration;

  const push = (number: number, time: number) => {
    if (result.length >= limit) return;
    const raw = substitute(template.media, rep, number, time);
    const url = resolveSegment(raw, rep.baseUrl);
    if (url) result.push({ url });
  };

  if (template.timeline?.length) {
    let number = template.startNumber || 1;
    let nextTime = template.timeline[0]?.t ?? 0;
    for (let i = 0; i < template.timeline.length && result.length < limit; i++) {
      const entry = template.timeline[i];
      if (!entry || !entry.d) continue;
      const start = entry.t >= 0 ? entry.t : nextTime;
      let count = entry.r + 1;
      if (entry.r < 0) {
        const endTime = periodDuration ? periodDuration * timescale : start + entry.d;
        count = Math.max(1, Math.ceil((endTime - start) / entry.d));
      }
      count = Math.min(count, limit - result.length);
      for (let k = 0; k < count; k++) {
        const time = start + k * entry.d;
        push(number++, time);
      }
      nextTime = start + count * entry.d;
    }
    return result;
  }

  if (template.duration) {
    const count = periodDuration
      ? Math.ceil((periodDuration * timescale) / template.duration)
      : template.endNumber != null
        ? template.endNumber - template.startNumber + 1
        : 0;
    const maxNumber = template.endNumber ?? Number.POSITIVE_INFINITY;
    for (let i = 0; i < count && result.length < limit; i++) {
      const number = template.startNumber + i;
      if (number > maxNumber) break;
      push(number, i * template.duration);
    }
  }
  return result;
}

/** Format a representation for display: e.g. "1080p (1920×1080)". */
export function dashRepLabel(rep: DashRep): string {
  if (rep.type === 'video' && rep.height) {
    return `${rep.height}p${rep.width ? ` (${rep.width}×${rep.height})` : ''}`;
  }
  if (rep.type === 'audio') return `${Math.round((rep.bandwidth ?? 0) / 1000)} kbps`;
  return rep.lang ?? rep.id;
}
