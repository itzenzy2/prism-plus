/**
 * Concurrency-limited manifest and byte-range network probes for the sniffer.
 * - Uses `cache: 'force-cache'` for manifests so playlists just fetched by the page are read
 *   straight from the browser cache with zero extra origin hit and zero single-use token burn.
 * - Follows cross-host CDN redirects cleanly so scoped DNR/Firefox header rules survive 302 hops.
 * - Skips account-locking sites (`locksAccount`) to preserve Prism's anti-lockout guarantees.
 */
import { hostOf } from '../shared/moss';
import { locksAccount } from '../shared/rules';
import { withSessionHeaders } from './dnr';

export interface TextFetchResult {
  ok: boolean;
  status: number;
  text: string;
  contentType?: string;
  finalUrl: string;
  error?: string;
}

export interface RangeFetchResult {
  ok: boolean;
  status: number;
  bytes: Uint8Array;
  contentType?: string;
  totalSize?: number;
  contentRange?: string;
  error?: string;
}

const MAX_TEXT_BYTES = 8 * 1024 * 1024;
const MAX_RANGE_BYTES = 512 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REDIRECT_HOPS = 5;

const SIGNED_PARAM_RE =
  /(?:[?&])(token|sig|signature|hdnea|hdnts|policy|x-amz-signature|x-goog-signature|auth_key|verify|nonce|st|e|expires|exp|hmac|hash)=/i;

/** Heuristic for strict signed/expiring media URLs where redundant probes should be minimized. */
export function looksSignedSingleUseUrl(url: string): boolean {
  return SIGNED_PARAM_RE.test(url);
}

function limiter(max: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async function run<T>(task: () => Promise<T>): Promise<T> {
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    active++;
    try {
      return await task();
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
}

const textLimit = limiter(3);
const rangeLimit = limiter(3);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readCapped(response: Response, maxBytes: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (remaining <= 0) {
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value.subarray(0, remaining));
      total += Math.min(value.length, remaining);
      if (total >= maxBytes) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function withTimeout(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, clear: () => clearTimeout(timer) };
}

const FORBIDDEN_FETCH_HEADERS = new Set([
  'referer',
  'origin',
  'host',
  'cookie',
  'range',
  'content-length',
  'connection',
  'accept-encoding',
  'upgrade-insecure-requests',
]);

function safeFetchHeaders(headers?: Record<string, string>, stripAuth = false): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!v) continue;
    const lower = k.toLowerCase();
    if (
      FORBIDDEN_FETCH_HEADERS.has(lower) ||
      lower.startsWith('sec-fetch-') ||
      lower.startsWith('sec-ch-') ||
      (stripAuth && lower === 'authorization')
    ) {
      continue;
    }
    out[k] = v;
  }
  return out;
}

function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Fetches `url` with host-scoped DNR/Firefox session headers, following up to `MAX_REDIRECT_HOPS`
 * redirects so cross-host CDN redirects retain `Referer`/`Origin` without leaking `Authorization`
 * across origins or colliding with concurrent probes on other hosts.
 */
async function fetchWithScopedHeaders(
  initialUrl: string,
  opts: {
    referer?: string;
    headers?: Record<string, string>;
    extraFetchHeaders: Record<string, string>;
    cache: RequestCache;
    signal: AbortSignal;
  },
): Promise<{ response: Response; finalUrl: string }> {
  let currentUrl = initialUrl;
  let crossedOrigin = false;

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop++) {
    const host = hostOf(currentUrl);
    const hopHeaders = safeFetchHeaders(opts.headers, crossedOrigin);
    const response = await withSessionHeaders(
      { referer: opts.referer, hosts: host ? [host] : undefined, headers: hopHeaders },
      () =>
        fetch(currentUrl, {
          credentials: 'include',
          cache: opts.cache,
          redirect: 'manual',
          signal: opts.signal,
          headers: {
            ...hopHeaders,
            ...opts.extraFetchHeaders,
          },
        }),
    );

    if (response.type === 'opaqueredirect') {
      // Defensive fallback if an environment obscures redirect targets: follow automatically with unscoped rule.
      const fallback = await withSessionHeaders(
        { referer: opts.referer, headers: hopHeaders },
        () =>
          fetch(currentUrl, {
            credentials: 'include',
            cache: opts.cache,
            redirect: 'follow',
            signal: opts.signal,
            headers: {
              ...hopHeaders,
              ...opts.extraFetchHeaders,
            },
          }),
      );
      return { response: fallback, finalUrl: fallback.url || currentUrl };
    }

    if (response.status >= 300 && response.status < 400 && hop < MAX_REDIRECT_HOPS) {
      const loc = response.headers.get('location');
      if (loc) {
        try {
          const nextUrl = new URL(loc, currentUrl).href;
          if (/^https?:/i.test(nextUrl) && !locksAccount(nextUrl, opts.referer)) {
            if (!sameOrigin(currentUrl, nextUrl)) crossedOrigin = true;
            currentUrl = nextUrl;
            continue;
          }
        } catch {
          /* invalid redirect location */
        }
      }
    }

    return { response, finalUrl: response.url || currentUrl };
  }

  throw new Error('too many redirects');
}

/** Fetch a manifest as text (capped at 8 MB, 20s timeout, max 3 concurrent, prefers HTTP cache with clean fallback). */
export async function fetchTextResource(
  url: string,
  options: { referer?: string; timeoutMs?: number; headers?: Record<string, string>; noCache?: boolean } = {},
): Promise<TextFetchResult> {
  if (locksAccount(url, options.referer)) {
    return { ok: false, status: 0, text: '', finalUrl: url, error: 'skipped account-locking site' };
  }
  const { referer, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const acceptHeader = 'application/vnd.apple.mpegurl, application/dash+xml, application/x-mpegURL, */*';
  return textLimit(async () => {
    const timer = withTimeout(timeoutMs);
    try {
      let response: Response | null = null;
      let finalUrl = url;
      let primaryError: string | undefined;
      try {
        const res = await fetchWithScopedHeaders(url, {
          referer,
          headers: options.headers,
          extraFetchHeaders: { Accept: acceptHeader },
          cache: options.noCache ? 'no-store' : 'force-cache',
          signal: timer.signal,
        });
        response = res.response;
        finalUrl = res.finalUrl;
      } catch (error) {
        primaryError = errorMessage(error);
      }

      // Fallback retry without force-cache / credentials / DNR Origin for CORS-wildcard relays
      // (e.g. personal Vercel relays returning `Access-Control-Allow-Origin: *` + `Cache-Control: no-store`).
      if (!response || !response.ok) {
        try {
          const retry = await fetch(url, {
            credentials: 'omit',
            cache: 'no-store',
            redirect: 'follow',
            signal: timer.signal,
            headers: { Accept: acceptHeader },
          });
          if (retry.ok || !response) {
            response = retry;
            finalUrl = retry.url || url;
          }
        } catch (retryErr) {
          if (!response) {
            return { ok: false, status: 0, text: '', finalUrl: url, error: primaryError ?? errorMessage(retryErr) };
          }
        }
      }

      const contentType = response.headers.get('content-type') ?? undefined;
      const text = new TextDecoder().decode(await readCapped(response, MAX_TEXT_BYTES));
      return { ok: response.ok, status: response.status, text, contentType, finalUrl };
    } catch (error) {
      return { ok: false, status: 0, text: '', finalUrl: url, error: errorMessage(error) };
    } finally {
      timer.clear();
    }
  });
}

/**
 * Fetch a byte window (max 512 KiB) at the start or tail (`tailBytes`) of a media file.
 * Tail windows use `Range: bytes=-N` to reach the `moov` atom of non-faststart MP4s.
 */
export async function fetchRangeResource(
  url: string,
  options: { referer?: string; maxBytes?: number; tailBytes?: number; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<RangeFetchResult> {
  if (locksAccount(url, options.referer)) {
    return { ok: false, status: 0, bytes: new Uint8Array(0), error: 'skipped account-locking site' };
  }
  const { referer, tailBytes, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const maxBytes = tailBytes ? Math.min(tailBytes, MAX_RANGE_BYTES) : Math.min(options.maxBytes ?? MAX_RANGE_BYTES, MAX_RANGE_BYTES);
  return rangeLimit(async () => {
    const timer = withTimeout(timeoutMs);
    try {
      const { response } = await fetchWithScopedHeaders(url, {
        referer,
        headers: options.headers,
        extraFetchHeaders: {
          Range: tailBytes ? `bytes=-${maxBytes}` : `bytes=0-${maxBytes - 1}`,
          Accept: '*/*',
        },
        cache: 'default',
        signal: timer.signal,
      });
      const contentType = response.headers.get('content-type') ?? undefined;
      const contentRange = response.headers.get('content-range') ?? undefined;
      const contentLength = Number(response.headers.get('content-length') ?? '');
      let totalSize: number | undefined;
      if (contentRange) {
        const match = contentRange.match(/\/(\d+)\s*$/);
        if (match) totalSize = Number(match[1]);
      } else if (Number.isFinite(contentLength) && contentLength > 0) {
        totalSize = contentLength;
      }
      const bytes = response.ok ? await readCapped(response, maxBytes) : new Uint8Array(0);
      return { ok: response.ok, status: response.status, bytes, contentType, totalSize, contentRange };
    } catch (error) {
      return { ok: false, status: 0, bytes: new Uint8Array(0), error: errorMessage(error) };
    } finally {
      timer.clear();
    }
  });
}
