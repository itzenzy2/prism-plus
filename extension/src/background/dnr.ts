/**
 * Session-scoped header attachment for extension-initiated manifest/range probes:
 * - Chromium MV3: uses `declarativeNetRequest.updateSessionRules` scoped to `tabIds: [-1]`.
 * - Firefox: falls back to a lightweight `webRequest.onBeforeSendHeaders` interceptor scoped strictly
 *   to `tabId === -1` so Firefox probes attach Referer, Origin, Authorization, and custom headers too.
 */
import { IS_FIREFOX, api } from '../shared/api';

const RULE_BASE = 4000;
let nextRuleId = RULE_BASE;
let staleClearDone: Promise<void> | null = null;

export interface HeaderRuleOptions {
  referer?: string;
  /** Restrict the rule to these hosts. Omit to cover every extension fetch. */
  hosts?: string[];
  /** Optional extra request headers (e.g. Authorization, X-Playback-Session-Id). */
  headers?: Record<string, string>;
}

const SKIP_DNR_HEADERS = new Set([
  'referer',
  'origin',
  'host',
  'cookie',
  'content-length',
  'connection',
  'accept',
  'accept-language',
  'accept-encoding',
  'range',
]);

function sanitizeHosts(hosts?: string[]): string[] | undefined {
  if (!hosts?.length) return undefined;
  const clean = [...new Set(hosts.map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h)))];
  return clean.length ? clean : undefined;
}

function buildHeaderEntries(options: HeaderRuleOptions): Array<{ name: string; value: string }> {
  const referer = options.referer?.trim();
  let origin: string | undefined;
  if (referer) {
    try {
      origin = new URL(referer).origin;
    } catch {
      origin = undefined;
    }
  }

  const out: Array<{ name: string; value: string }> = [];
  if (referer) out.push({ name: 'referer', value: referer });
  if (origin) out.push({ name: 'origin', value: origin });
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (!value) continue;
    const lower = name.toLowerCase();
    if (SKIP_DNR_HEADERS.has(lower) || lower.startsWith('sec-fetch-') || lower.startsWith('sec-ch-')) continue;
    if (!/^[a-z0-9-]+$/i.test(name)) continue;
    out.push({ name, value });
  }
  return out;
}

// ---- Firefox webRequest fallback (tabId === -1 only) ----------------------------

interface FirefoxRule {
  hosts?: Set<string>;
  headers: Array<{ name: string; value: string }>;
}

const firefoxRules = new Map<number, FirefoxRule>();
let firefoxListenerInstalled = false;

function ensureFirefoxListener(): boolean {
  if (firefoxListenerInstalled) return true;
  if (!IS_FIREFOX || !api?.webRequest?.onBeforeSendHeaders) return false;
  try {
    api.webRequest.onBeforeSendHeaders.addListener(
      (details) => {
        if (details.tabId !== -1 || firefoxRules.size === 0) return undefined;
        let host = '';
        try {
          host = new URL(details.url).hostname.toLowerCase();
        } catch {
          return undefined;
        }
        const matched: Array<{ name: string; value: string }> = [];
        for (const rule of firefoxRules.values()) {
          if (!rule.hosts || rule.hosts.has(host)) {
            matched.push(...rule.headers);
          }
        }
        if (!matched.length) return undefined;
        const reqHeaders = [...(details.requestHeaders ?? [])];
        for (const { name, value } of matched) {
          const lower = name.toLowerCase();
          const idx = reqHeaders.findIndex((h) => h.name.toLowerCase() === lower);
          if (idx >= 0) reqHeaders[idx] = { name: reqHeaders[idx]!.name, value };
          else reqHeaders.push({ name, value });
        }
        return { requestHeaders: reqHeaders };
      },
      { urls: ['<all_urls>'], types: ['xmlhttprequest', 'media', 'other', 'object'] },
      ['blocking', 'requestHeaders'],
    );
    firefoxListenerInstalled = true;
    return true;
  } catch {
    return false;
  }
}

/** Add a temporary header rule for extension-initiated requests. */
export async function addHeaderRule(options: HeaderRuleOptions): Promise<number | null> {
  const entries = buildHeaderEntries(options);
  if (!entries.length) return null;
  const hosts = sanitizeHosts(options.hosts);

  const dnr = api?.declarativeNetRequest;
  if (dnr?.updateSessionRules) {
    if (staleClearDone) await staleClearDone;
    const id = nextRuleId++;
    const rule: chrome.declarativeNetRequest.Rule = {
      id,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: entries.map((h) => ({ header: h.name, operation: 'set', value: h.value })),
      },
      condition: {
        tabIds: [-1],
        resourceTypes: ['xmlhttprequest', 'media', 'other', 'object'],
        ...(hosts ? { requestDomains: hosts } : {}),
      },
    };
    try {
      await dnr.updateSessionRules({ addRules: [rule] });
      return id;
    } catch {
      return null;
    }
  }

  if (ensureFirefoxListener()) {
    const id = nextRuleId++;
    firefoxRules.set(id, {
      ...(hosts ? { hosts: new Set(hosts) } : {}),
      headers: entries,
    });
    return id;
  }

  return null;
}

export async function removeHeaderRule(id: number | null | undefined): Promise<void> {
  if (!id) return;
  if (firefoxRules.delete(id)) return;
  const dnr = api?.declarativeNetRequest;
  if (!dnr?.updateSessionRules) return;
  try {
    await dnr.updateSessionRules({ removeRuleIds: [id] });
  } catch {
    /* rule may already be gone */
  }
}

/** Run `fn` with temporary DNR/webRequest session headers active for the extension's fetches. */
export async function withSessionHeaders<T>(options: HeaderRuleOptions, fn: () => Promise<T>): Promise<T> {
  const ruleId = await addHeaderRule(options);
  try {
    return await fn();
  } finally {
    await removeHeaderRule(ruleId);
  }
}

/** Remove session rules left behind by a previous service-worker run. */
export function clearStaleRules(): Promise<void> {
  firefoxRules.clear();
  const dnr = api?.declarativeNetRequest;
  if (!dnr?.getSessionRules || !dnr?.updateSessionRules) return Promise.resolve();
  const task = (async () => {
    try {
      const rules = await dnr.getSessionRules();
      const ids = rules.map((r) => r.id).filter((id) => id >= RULE_BASE);
      if (ids.length) await dnr.updateSessionRules({ removeRuleIds: ids });
    } catch {
      /* ignore */
    }
  })();
  staleClearDone = task;
  return task;
}
