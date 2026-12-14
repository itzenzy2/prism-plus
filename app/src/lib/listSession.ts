import type { View } from "./store";
import type { Bootstrap } from "./types";

// Tab-scoped so a fresh launch still honors the configured start view.
export function listValue(name: string): string {
  try { return sessionStorage.getItem("prism.list." + name) ?? ""; } catch { return ""; }
}
export function saveListValue(name: string, value: string) {
  try { sessionStorage.setItem("prism.list." + name, value); } catch { /* storage unavailable */ }
}

export function initialView(boot: Bootstrap): View {
  if (boot.settings.appearance.compactView) return { kind: "all" };
  try {
    const view: View = JSON.parse(listValue("view") || "null");
    switch (view?.kind) {
      case "all":
      case "trash":
        return { kind: view.kind };
      case "status":
        if (["unfinished", "finished", "active", "failed"].includes(view.id)) return view;
        break;
      case "category":
        if (boot.categories.some(x => x.id === view.id)) return view;
        break;
      case "queue":
        if (boot.queues.some(x => x.id === view.id)) return view;
        break;
      case "grabber":
        if (boot.grabberProjects.some(x => x.id === view.id)) return view;
    }
  } catch { /* Invalid or outdated state. */ }
  return boot.settings.appearance.startView === "unfinished" ? {kind: "status", id: "unfinished"} : {kind: "all"};
}
