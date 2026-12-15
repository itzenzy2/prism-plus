/**
 * Lightweight, bounded DOM + open/closed Shadow DOM + structured metadata + embedded state media scanner.
 * Shared across `content/index.ts` (popup/sniffer bridge), `hooks.ts` (MAIN world), and `video-button.ts`.
 */
import type { PageEvent } from '../shared/moss';

const DATA_URL_ATTRS = [
  'data-src',
  'data-hls',
  'data-mp4',
  'data-stream',
  'data-video-src',
  'data-video-url',
  'data-audio-src',
  'data-file',
  'data-media-url',
];

const EMBED_PLAYER_RE =
  /^https?:\/\/(?:[\w-]+\.)?(?:youtube(?:-nocookie)?\.com\/embed\/|youtu\.be\/|player\.vimeo\.com\/video\/|dailymotion\.com\/embed\/video\/|geo\.dailymotion\.com\/player|streamable\.com\/(?:e|o)\/|fast\.wistia\.(?:net|com)\/embed\/|player\.twitch\.tv\/|clips\.twitch\.tv\/embed|rumble\.com\/embed\/|player\.kick\.com\/|player\.bilibili\.com\/|iframe\.videodelivery\.net\/|iframe\.cloudflarestream\.com\/|iframe\.mediadelivery\.net\/|stream\.mux\.com\/|vk\.com\/video_ext\.php|odysee\.com\/\$\/embed\/|w\.soundcloud\.com\/player\/|open\.spotify\.com\/embed\/)/i;

const EMBEDDED_MEDIA_URL_RE =
  /https?:\/\/[^\s"'<>\\`]+?\.(?:m3u8|mpd|mp4|m4v|webm|m4a|mp3|ogg|opus)(?:[?&#][^\s"'<>\\`]*)?(?=["'\s<>\\`]|$)/gi;

function resolveUrl(raw: string | null | undefined, baseHref: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed || /^(?:javascript:|data:|about:)/i.test(trimmed)) return undefined;
  try {
    return new URL(trimmed, baseHref).href;
  } catch {
    return undefined;
  }
}

/** Unescapes JSON-encoded URLs (`\/`, `\u002F`, `\u0026`, `\u003D`, `\u003F`). */
export function unescapeEmbeddedUrl(raw: string): string {
  return raw
    .replace(/\\\//g, '/')
    .replace(/\\u002[fF]/g, '/')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003[dD]/g, '=')
    .replace(/\\u003[fF]/g, '?')
    .replace(/&amp;/g, '&');
}

/**
 * Queries `selector` across `root` and any nested open (or captured closed) Shadow DOM trees
 * (bounded by `maxShadowRoots` so huge custom-element pages stay fast).
 */
export function walkShadowElements<T extends Element>(
  root: ParentNode,
  selector: string,
  maxShadowRoots = 80,
  closedShadowLookup?: (el: Element) => ShadowRoot | null | undefined,
): T[] {
  const found: T[] = [];
  const visited = new Set<ParentNode>();
  const queue: ParentNode[] = [root];
  let shadowCount = 0;

  while (queue.length) {
    const node = queue.shift()!;
    if (visited.has(node)) continue;
    visited.add(node);

    try {
      node.querySelectorAll<T>(selector).forEach((el) => found.push(el));
    } catch {
      /* ignore detached/invalid roots */
    }

    if (shadowCount >= maxShadowRoots) continue;
    try {
      const elements = node.querySelectorAll('*');
      for (let i = 0; i < elements.length && shadowCount < maxShadowRoots; i++) {
        const el = elements[i];
        if (!el) continue;
        const sr = el.shadowRoot ?? closedShadowLookup?.(el);
        if (sr && !visited.has(sr)) {
          shadowCount++;
          queue.push(sr);
        }
      }
    } catch {
      /* ignore */
    }
  }
  return found;
}

export interface ExtractedSource {
  url: string;
  contentType?: string;
}

/** Extracts `currentSrc`, `src`, ALL `<source>` children, `data-sources` JSON, and common `data-*` video URLs. */
export function extractMediaSources(el: HTMLMediaElement, baseHref: string): ExtractedSource[] {
  const seen = new Set<string>();
  const out: ExtractedSource[] = [];
  const push = (raw: string | null | undefined, contentType?: string | null) => {
    const resolved = raw?.startsWith('blob:') ? raw : resolveUrl(raw, baseHref);
    if (!resolved || seen.has(resolved)) return;
    seen.add(resolved);
    out.push({ url: resolved.slice(0, 30_000), ...(contentType ? { contentType: contentType.slice(0, 200) } : {}) });
  };

  push(el.currentSrc);
  push(el.getAttribute('src') || el.src);

  el.querySelectorAll('source').forEach((s) => {
    push(s.getAttribute('src') || s.src, s.getAttribute('type') || s.type || undefined);
    for (const attr of DATA_URL_ATTRS) push(s.getAttribute(attr), s.getAttribute('type') || undefined);
  });

  // LinkedIn / Video.js `data-sources='[{"src":"...","type":"video/mp4"}]'`
  const dataSources = el.getAttribute('data-sources');
  if (dataSources) {
    try {
      const parsed = JSON.parse(dataSources) as Array<{ src?: string; url?: string; type?: string }>;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          push(item?.src ?? item?.url, typeof item?.type === 'string' ? item.type : undefined);
        }
      }
    } catch {
      /* malformed JSON */
    }
  }

  for (const attr of DATA_URL_ATTRS) {
    push(el.getAttribute(attr));
  }

  return out;
}

/**
 * Captures a compact 160x90 JPEG frame thumbnail directly from a loaded `<video>` element
 * when no explicit `poster` attribute is present. Silently returns `undefined` on cross-origin
 * tainted canvases or unloaded media.
 */
export function captureVideoFrameThumbnail(video: HTMLVideoElement): string | undefined {
  try {
    if (video.poster || video.readyState < 2 || video.videoWidth <= 0 || video.videoHeight <= 0) {
      return undefined;
    }
    const maxW = 160;
    const maxH = 90;
    const scale = Math.min(maxW / video.videoWidth, maxH / video.videoHeight, 1);
    const w = Math.max(16, Math.round(video.videoWidth * scale));
    const h = Math.max(9, Math.round(video.videoHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return undefined;
    ctx.drawImage(video, 0, 0, w, h);
    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    if (!dataUrl.startsWith('data:image/jpeg;base64,') || dataUrl.length > 60_000) return undefined;
    return dataUrl;
  } catch {
    return undefined;
  }
}

/** Extracts media URLs embedded inside JSON/text payloads (API responses, `__NEXT_DATA__`, inline configs). */
export function extractMediaUrlsFromText(text: string, baseHref: string, maxUrls = 16): string[] {
  if (!text) return [];
  const lower = text.toLowerCase();
  if (
    !lower.includes('.m3u8') &&
    !lower.includes('.mpd') &&
    !lower.includes('.mp4') &&
    !lower.includes('.webm') &&
    !lower.includes('.m4a') &&
    !lower.includes('.mp3')
  ) {
    return [];
  }
  const normalized = unescapeEmbeddedUrl(text);
  const seen = new Set<string>();
  const out: string[] = [];
  EMBEDDED_MEDIA_URL_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = EMBEDDED_MEDIA_URL_RE.exec(normalized)) !== null && out.length < maxUrls) {
    const cleaned = match[0].replace(/[),.;]+$/, '');
    const resolved = resolveUrl(cleaned, baseHref);
    if (!resolved || !/^https?:/i.test(resolved) || seen.has(resolved)) continue;
    // Skip obvious preview/sprite/thumbnail mp4s or self-referencing docs
    if (/(?:sprite|storyboard|thumb|preview_gif)/i.test(resolved)) continue;
    seen.add(resolved);
    out.push(resolved.slice(0, 30_000));
  }
  return out;
}

function collectJsonLdMedia(doc: Document, baseHref: string, frameUrl: string): PageEvent[] {
  const events: PageEvent[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown, depth = 0): void => {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    const obj = node as Record<string, unknown>;
    const rawType = obj['@type'];
    const isVideoObj =
      rawType === 'VideoObject' ||
      rawType === 'AudioObject' ||
      (Array.isArray(rawType) && (rawType.includes('VideoObject') || rawType.includes('AudioObject')));
    if (isVideoObj) {
      const isAudio = rawType === 'AudioObject' || (Array.isArray(rawType) && rawType.includes('AudioObject'));
      const title = typeof obj.name === 'string' ? obj.name.trim().slice(0, 500) : undefined;
      const poster =
        typeof obj.thumbnailUrl === 'string'
          ? resolveUrl(obj.thumbnailUrl, baseHref)
          : Array.isArray(obj.thumbnailUrl) && typeof obj.thumbnailUrl[0] === 'string'
            ? resolveUrl(obj.thumbnailUrl[0], baseHref)
            : undefined;
      const contentUrl = typeof obj.contentUrl === 'string' ? resolveUrl(obj.contentUrl, baseHref) : undefined;
      if (contentUrl && /^https?:/i.test(contentUrl) && !seen.has(contentUrl)) {
        seen.add(contentUrl);
        events.push({
          kind: 'media',
          url: contentUrl,
          mediaTag: isAudio ? 'audio' : 'video',
          ...(title ? { title } : {}),
          ...(poster ? { poster } : {}),
          frameUrl,
        });
      }
      const embedUrl = typeof obj.embedUrl === 'string' ? resolveUrl(obj.embedUrl, baseHref) : undefined;
      if (embedUrl && EMBED_PLAYER_RE.test(embedUrl) && !seen.has(embedUrl)) {
        seen.add(embedUrl);
        events.push({
          kind: 'embed',
          url: embedUrl,
          ...(title ? { title } : {}),
          ...(poster ? { poster } : {}),
          frameUrl,
        });
      }
    }
    for (const val of Object.values(obj)) {
      if (val && typeof val === 'object') visit(val, depth + 1);
    }
  };

  try {
    doc.querySelectorAll('script[type="application/ld+json"]').forEach((script) => {
      const text = script.textContent?.trim();
      if (!text || text.length > 200_000) return;
      try {
        visit(JSON.parse(text));
      } catch {
        /* ignore invalid JSON-LD */
      }
    });
  } catch {
    /* ignore */
  }
  return events;
}

/**
 * Bounded scan of `__NEXT_DATA__`, JSON script islands, and player config `<script>` blocks
 * so streams are surfaced before the user clicks Play.
 */
export function extractEmbeddedStateUrls(doc: Document, baseHref: string): PageEvent[] {
  const events: PageEvent[] = [];
  const seen = new Set<string>();
  const MAX_SCRIPTS = 20;
  const MAX_SCRIPT_CHARS = 250_000;
  try {
    const scripts = doc.querySelectorAll(
      'script#__NEXT_DATA__, script[type="application/json"], script:not([src]):not([type="application/ld+json"])',
    );
    let scanned = 0;
    for (let i = 0; i < scripts.length && scanned < MAX_SCRIPTS && events.length < 12; i++) {
      const script = scripts[i];
      if (!script) continue;
      const text = script.textContent;
      if (!text || text.length < 24 || text.length > MAX_SCRIPT_CHARS) continue;
      scanned++;
      for (const url of extractMediaUrlsFromText(text, baseHref, 8)) {
        if (seen.has(url)) continue;
        seen.add(url);
        const isManifest = /\.(?:m3u8|mpd)(?:$|[?#])/i.test(url);
        events.push({
          kind: isManifest ? 'manifest' : 'media',
          url,
          mediaTag: /\.(?:mp3|m4a|ogg|opus)(?:$|[?#])/i.test(url) ? 'audio' : 'video',
          frameUrl: baseHref,
        });
      }
    }
  } catch {
    /* ignore */
  }
  return events;
}

/**
 * Extracts page-level structured media (`og:video*`, `twitter:player:stream`,
 * JSON-LD `VideoObject`/`AudioObject`, embedded video player `<iframe>`s, and SSR state scripts).
 */
export function extractStructuredPageMedia(
  doc: Document,
  baseHref: string,
  closedShadowLookup?: (el: Element) => ShadowRoot | null | undefined,
): PageEvent[] {
  const events: PageEvent[] = [];
  const seen = new Set<string>();
  const frameUrl = baseHref;

  const pushMetaUrl = (raw: string | null | undefined, contentType?: string | null) => {
    const resolved = resolveUrl(raw, baseHref);
    if (!resolved || !/^https?:/i.test(resolved) || seen.has(resolved)) return;
    seen.add(resolved);
    if (EMBED_PLAYER_RE.test(resolved)) {
      events.push({ kind: 'embed', url: resolved, frameUrl });
    } else if (
      (contentType && /^(?:video|audio)\/|mpegurl|dash\+xml/i.test(contentType)) ||
      /\.(?:m3u8|mpd|mp4|m4v|webm|mov|mkv|mp3|m4a)(?:$|[?#])/i.test(resolved)
    ) {
      events.push({
        kind: 'media',
        url: resolved,
        mediaTag: contentType?.toLowerCase().startsWith('audio/') ? 'audio' : 'video',
        ...(contentType ? { contentType } : {}),
        frameUrl,
      });
    }
  };

  try {
    const ogType = doc.querySelector('meta[property="og:video:type"]')?.getAttribute('content');
    for (const sel of [
      'meta[property="og:video:secure_url"]',
      'meta[property="og:video:url"]',
      'meta[property="og:video"]',
      'meta[name="twitter:player:stream"]',
    ]) {
      doc.querySelectorAll(sel).forEach((m) => pushMetaUrl(m.getAttribute('content'), ogType));
    }
  } catch {
    /* ignore */
  }

  for (const ev of collectJsonLdMedia(doc, baseHref, frameUrl)) {
    if (ev.url && !seen.has(ev.url)) {
      seen.add(ev.url);
      events.push(ev);
    }
  }

  try {
    walkShadowElements<HTMLIFrameElement>(doc, 'iframe[src], iframe[data-src]', 80, closedShadowLookup).forEach((iframe) => {
      const src = resolveUrl(iframe.getAttribute('src') || iframe.getAttribute('data-src'), baseHref);
      if (!src || !EMBED_PLAYER_RE.test(src) || seen.has(src)) return;
      seen.add(src);
      const title = iframe.getAttribute('title')?.trim().slice(0, 500) || undefined;
      events.push({ kind: 'embed', url: src, ...(title ? { title } : {}), frameUrl });
    });
  } catch {
    /* ignore */
  }

  for (const ev of extractEmbeddedStateUrls(doc, baseHref)) {
    if (ev.url && !seen.has(ev.url)) {
      seen.add(ev.url);
      events.push(ev);
    }
  }

  return events;
}
