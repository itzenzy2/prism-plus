import { afterEach, expect, it, vi } from "vitest";
import { initListSession, initialView, listValue, saveListValue } from "./listSession";
import type { Bootstrap } from "./types";

afterEach(() => {
  initListSession(undefined);
  vi.unstubAllGlobals();
});

function stubStorage() {
  const local = new Map<string, string>();
  const session = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => local.set(k, v),
  });
  vi.stubGlobal("sessionStorage", {
    getItem: (k: string) => session.get(k) ?? null,
    setItem: (k: string, v: string) => session.set(k, v),
  });
  return { local, session };
}

it("keeps the current list and discards missing queues", () => {
  stubStorage();
  const boot = { queues: [{ id: "main" }], settings: { appearance: { startView: "unfinished" } } } as Bootstrap;
  expect(initialView(boot)).toEqual({ kind: "status", id: "unfinished" });
  saveListValue("view", JSON.stringify({ kind: "queue", id: "main" }));
  expect(initialView(boot)).toEqual({ kind: "queue", id: "main" });
  expect(initialView({ ...boot, queues: [] })).toEqual({ kind: "status", id: "unfinished" });
  for (const key of ["search", "scroll", "filter"]) {
    saveListValue(key, "123");
    expect(listValue(key)).toBe("123");
  }
});

it("persists list state across WebView2 destroy when sessionId matches", () => {
  stubStorage();
  const boot = { queues: [{ id: "main" }], settings: { appearance: { startView: "all" } } } as Bootstrap;
  initListSession("proc-1");
  saveListValue("view", JSON.stringify({ kind: "queue", id: "main" }));
  saveListValue("search", "ubuntu");
  saveListValue("filter", "active");
  saveListValue("scroll", "420");

  // Reopen in the same backend process (same sessionId): everything restores.
  initListSession("proc-1");
  expect(initialView(boot)).toEqual({ kind: "queue", id: "main" });
  expect(listValue("search")).toBe("ubuntu");
  expect(listValue("filter")).toBe("active");
  expect(listValue("scroll")).toBe("420");
});

it("resets list state when a new process starts with a different sessionId", () => {
  stubStorage();
  const boot = { queues: [{ id: "main" }], settings: { appearance: { startView: "unfinished" } } } as Bootstrap;
  initListSession("proc-1");
  saveListValue("view", JSON.stringify({ kind: "queue", id: "main" }));
  saveListValue("search", "ubuntu");
  saveListValue("filter", "active");
  saveListValue("scroll", "420");

  // Fresh app launch with a new sessionId resets to startView with empty search/filter/scroll.
  initListSession("proc-2");
  expect(initialView(boot)).toEqual({ kind: "status", id: "unfinished" });
  expect(listValue("search")).toBe("");
  expect(listValue("filter")).toBe("");
  expect(listValue("scroll")).toBe("");
});

it("clears stale search, filter, and scroll when saved view no longer exists", () => {
  stubStorage();
  const boot = { queues: [{ id: "main" }], settings: { appearance: { startView: "all" } } } as Bootstrap;
  initListSession("proc-1");
  saveListValue("view", JSON.stringify({ kind: "queue", id: "main" }));
  saveListValue("search", "ubuntu");
  saveListValue("filter", "active");
  saveListValue("scroll", "420");

  expect(initialView({ ...boot, queues: [] })).toEqual({ kind: "all" });
  expect(listValue("view")).toBe("");
  expect(listValue("search")).toBe("");
  expect(listValue("filter")).toBe("");
  expect(listValue("scroll")).toBe("");
});

it("keeps the list usable without browser storage", () => {
  vi.stubGlobal("sessionStorage", undefined);
  vi.stubGlobal("localStorage", undefined);
  initListSession("proc-1");
  saveListValue("search", "file");
  expect(listValue("search")).toBe("");
});
