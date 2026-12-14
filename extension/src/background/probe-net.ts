/**
 * Concurrency-limited manifest and byte-range network probes for the sniffer.
 * Skips account-locking sites (`locksAccount`) to preserve Prism's anti-lockout guarantees.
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

/** Fetch a manifest as text (capped at 8 MB, 20s timeout, max 3 concurrent). */
export async function fetchTextResource(
  url: string,
  options: { referer?: string; timeoutMs?: number; headers?: Record<string, string> } = {},
): Promise<TextFetchResult> {
  if (locksAccount(url, options.referer)) {
    return { ok: false, status: 0, text: '', finalUrl: url, error: 'skipped account-locking site' };
  }
  const { referer, timeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const host = hostOf(url);
  return textLimit(async () => {
    const timer = withTimeout(timeoutMs);
    try {
      const response = await withSessionHeaders(
        { referer, hosts: host ? [host] : undefined, headers: options.headers },
        () =>
          fetch(url, {
            credentials: 'include',
            cache: 'no-store',
            redirect: 'follow',
            signal: timer.signal,
            headers: {
              Accept: 'application/vnd.apple.mpegurl, application/dash+xml, application/x-mpegURL, */*',
              ...(options.headers ?? {}),
            },
          }),
      );
      const contentType = response.headers.get('content-type') ?? undefined;
      const text = new TextDecoder().decode(await readCapped(response, MAX_TEXT_BYTES));
      return { ok: response.ok, status: response.status, text, contentType, finalUrl: response.url || url };
    } catch (error) {
      return { ok: false, status: 0, text: '', finalUrl: url, error: errorMessage(error) };
    } finally {
      timer.clear();
    }
  });
}

function safeFetchHeaders(headers?: Record<string, string>): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (!v) continue;
    const lower = k.toLowerCase();
    if (lower === 'referer' || lower === 'origin' || lower === 'host' || lower === 'cookie' || lower === 'range') {
      continue;
    }
    out[k] = v;
  }
  return out;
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
  const host = hostOf(url);
  return rangeLimit(async () => {
    const timer = withTimeout(timeoutMs);
    try {
      const response = await withSessionHeaders(
        { referer, hosts: host ? [host] : undefined, headers: options.headers },
        () =>
          fetch(url, {
            credentials: 'include',
            cache: 'no-store',
            redirect: 'follow',
            signal: timer.signal,
            headers: {
              ...safeFetchHeaders(options.headers),
              Range: tailBytes ? `bytes=-${maxBytes}` : `bytes=0-${maxBytes - 1}`,
              Accept: '*/*',
            },
          }),
      );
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
