import { afterEach, expect, it, vi } from "vitest";
import { initialView, listValue, saveListValue } from "./listSession";
import type { Bootstrap } from "./types";

afterEach(() => { vi.unstubAllGlobals(); });

it("keeps the current list and discards missing queues", () => {
  const data = new Map<string,string>();
  vi.stubGlobal("sessionStorage", { getItem: (k: string) => data.get(k), setItem: (k: string,v: string) => data.set(k,v) });
  const boot = { queues: [{id: "main"}], settings: { appearance: { startView: "unfinished" } } } as Bootstrap;
  expect(initialView(boot)).toEqual({kind: "status", id: "unfinished"});
  saveListValue("view", JSON.stringify({kind: "queue", id: "main"}));
  expect(initialView(boot)).toEqual({kind: "queue", id: "main"});
  expect(initialView({...boot, queues: []})).toEqual({kind: "status", id: "unfinished"});
  for (const key of ["search","scroll","filter"]) {
    saveListValue(key, "123");
    expect(listValue(key)).toBe("123");
  }
});

it("keeps the list usable without browser storage", () => {
  vi.stubGlobal("sessionStorage", undefined);
  saveListValue("search", "file");
  expect(listValue("search")).toBe("");
});
