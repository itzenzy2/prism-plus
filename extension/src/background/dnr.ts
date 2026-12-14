/**
 * Session-scoped declarativeNetRequest rules used to attach page Referer,
 * Origin, and safe custom headers to extension-initiated manifest/range probes.
 * No-ops gracefully when declarativeNetRequest session rules are unavailable (e.g. Firefox).
 */
import { api } from '../shared/api';

const RULE_BASE = 4000;
let nextRuleId = RULE_BASE;
let staleClearDone: Promise<void> | null = null;

export interface HeaderRuleOptions {
  referer?: string;
  /** Restrict the rule to these hosts. Omit to cover every extension fetch. */
  hosts?: string[];
  /** Optional extra request headers (e.g. Authorization). */
  headers?: Record<string, string>;
}

function sanitizeHosts(hosts?: string[]): string[] | undefined {
  if (!hosts?.length) return undefined;
  const clean = [...new Set(hosts.map((h) => h.trim().toLowerCase()).filter((h) => /^[a-z0-9.-]+$/.test(h)))];
  return clean.length ? clean : undefined;
}

/** Add a temporary header rule for extension-initiated requests. */
export async function addHeaderRule(options: HeaderRuleOptions): Promise<number | null> {
  const dnr = api?.declarativeNetRequest;
  if (!dnr?.updateSessionRules) return null;
  if (staleClearDone) await staleClearDone;

  const referer = options.referer?.trim();
  let origin: string | undefined;
  if (referer) {
    try {
      origin = new URL(referer).origin;
    } catch {
      origin = undefined;
    }
  }

  const headers: chrome.declarativeNetRequest.ModifyHeaderInfo[] = [];
  if (referer) headers.push({ header: 'referer', operation: 'set', value: referer });
  if (origin) headers.push({ header: 'origin', operation: 'set', value: origin });
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (!value) continue;
    const lower = name.toLowerCase();
    if (lower === 'referer' || lower === 'origin' || lower === 'host' || lower === 'cookie') continue;
    headers.push({ header: name, operation: 'set', value });
  }
  if (!headers.length) return null;

  const id = nextRuleId++;
  const hosts = sanitizeHosts(options.hosts);
  const rule: chrome.declarativeNetRequest.Rule = {
    id,
    priority: 1,
    action: {
      type: 'modifyHeaders',
      requestHeaders: headers,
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

export async function removeHeaderRule(id: number | null | undefined): Promise<void> {
  if (!id) return;
  const dnr = api?.declarativeNetRequest;
  if (!dnr?.updateSessionRules) return;
  try {
    await dnr.updateSessionRules({ removeRuleIds: [id] });
  } catch {
    /* rule may already be gone */
  }
}

/** Run `fn` with temporary DNR session headers active for the extension's fetches. */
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
