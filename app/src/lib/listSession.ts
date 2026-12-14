import type { View } from "./store";
import type { Bootstrap } from "./types";

const SESSION_KEY = "prism.list.session";

interface StoredSession {
  sessionId: string;
  view?: string;
  search?: string;
  filter?: string;
  scroll?: string;
}

let activeSessionId: string | undefined;

function readSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredSession> | null;
    if (!parsed || typeof parsed.sessionId !== "string" || !parsed.sessionId) return null;
    return parsed as StoredSession;
  } catch {
    return null;
  }
}

function writeSession(session: StoredSession) {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* storage unavailable */
  }
}

/**
 * Bind list persistence to the backend process's session ID.
 * A new process ID clears stale list state so fresh launches honor `startView`;
 * the same process ID (e.g. reopening from tray after WebView2 destroy) keeps it.
 */
export function initListSession(sessionId?: string) {
  activeSessionId = sessionId || undefined;
  if (!activeSessionId) return;
  const cur = readSession();
  if (cur?.sessionId !== activeSessionId) {
    writeSession({ sessionId: activeSessionId });
  }
}

// Process-scoped when `sessionId` is active (survives WebView2 destroy in tray),
// falling back to tab-scoped sessionStorage when no sessionId is active (preview/tests).
export function listValue(name: string): string {
  if (activeSessionId) {
    const cur = readSession();
    if (cur?.sessionId !== activeSessionId) return "";
    const val = (cur as unknown as Record<string, unknown>)[name];
    return typeof val === "string" ? val : "";
  }
  try {
    return sessionStorage.getItem("prism.list." + name) ?? "";
  } catch {
    return "";
  }
}

export function saveListValue(name: string, value: string) {
  if (activeSessionId) {
    const cur = readSession();
    const next: Record<string, string> =
      cur?.sessionId === activeSessionId
        ? { ...(cur as unknown as Record<string, string>) }
        : { sessionId: activeSessionId };
    if (value === "") delete next[name];
    else next[name] = value;
    writeSession(next as unknown as StoredSession);
    return;
  }
  try {
    sessionStorage.setItem("prism.list." + name, value);
  } catch {
    /* storage unavailable */
  }
}

export function initialView(boot: Bootstrap): View {
  if (boot.settings.appearance.compactView) return { kind: "all" };
  const raw = listValue("view");
  try {
    const view: View = JSON.parse(raw || "null");
    switch (view?.kind) {
      case "all":
      case "trash":
        return { kind: view.kind };
      case "status":
        if (["unfinished", "finished", "active", "failed"].includes(view.id)) return view;
        break;
      case "category":
        if (boot.categories?.some((x) => x.id === view.id)) return view;
        break;
      case "queue":
        if (boot.queues?.some((x) => x.id === view.id)) return view;
        break;
      case "grabber":
        if (boot.grabberProjects?.some((x) => x.id === view.id)) return view;
    }
  } catch {
    /* Invalid or outdated state. */
  }
  if (raw) {
    saveListValue("view", "");
    saveListValue("search", "");
    saveListValue("filter", "");
    saveListValue("scroll", "");
  }
  return boot.settings.appearance.startView === "unfinished" ? { kind: "status", id: "unfinished" } : { kind: "all" };
}
