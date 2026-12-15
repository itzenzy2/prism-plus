/** Styles for the in-page video button (inside a shadow root). Follows system theme. */
export const VIDEO_BUTTON_CSS = `
:host {
  all: initial;
  --p-surface: rgba(24, 36, 42, .94);
  --p-surface-hover: rgba(31, 46, 54, .98);
  --p-hdr-bg: #10191e;
  --p-hdr-text: #edf5f7;
  --p-hdr-sub: #98b4c2;
  --p-text: #e6f0f3;
  --p-muted: #a3bcc7;
  --p-accent: #38a8cc;
  --p-accent-soft: rgba(56, 168, 204, .16);
  --p-border: rgba(163, 188, 199, .24);
  --p-border-hover: rgba(56, 168, 204, .58);
  --p-hover: rgba(56, 168, 204, .14);
  --p-divider: rgba(163, 188, 199, .15);
  --p-focus: #5cc2e3;
  --p-shadow: 0 12px 30px rgba(6, 13, 18, .50), 0 1px 0 rgba(230, 240, 243, .08) inset;
  --p-scroll: rgba(163, 188, 199, .30);
  --p-note-bg: rgba(240, 184, 91, .14);
  --p-note-border: rgba(240, 184, 91, .34);
  --p-note-text: #f3c879;
  --p-drm-bg: rgba(242, 124, 124, .14);
  --p-drm-border: rgba(242, 124, 124, .36);
  --p-drm-text: #f7a1a1;
  --p-ok: #49cf9f;
  --p-err: #f27c7c;
}
@media (prefers-color-scheme: light) {
  :host {
    --p-surface: rgba(250, 253, 253, .95);
    --p-surface-hover: #ffffff;
    --p-hdr-bg: #16303d;
    --p-hdr-text: #f3f8fa;
    --p-hdr-sub: #b1cbd6;
    --p-text: #10222a;
    --p-muted: #375361;
    --p-accent: #0e6d8f;
    --p-accent-soft: rgba(14, 109, 143, .11);
    --p-border: rgba(16, 34, 42, .18);
    --p-border-hover: rgba(14, 109, 143, .52);
    --p-hover: rgba(14, 109, 143, .10);
    --p-divider: #d8e5ea;
    --p-focus: #0e6d8f;
    --p-shadow: 0 10px 26px rgba(16, 34, 42, .18), 0 1px 0 rgba(255, 255, 255, .85) inset;
    --p-scroll: rgba(16, 34, 42, .24);
    --p-note-bg: rgba(217, 137, 22, .13);
    --p-note-border: rgba(154, 88, 6, .34);
    --p-note-text: #8c4f05;
    --p-drm-bg: rgba(220, 69, 69, .11);
    --p-drm-border: rgba(184, 50, 50, .32);
    --p-drm-text: #a82929;
    --p-ok: #136f4e;
    --p-err: #b83232;
  }
}
* { box-sizing: border-box; }
.wrap {
  position: fixed; top: 0; left: 0;
  font: 500 12.5px/1.25 "Segoe UI Variable Text", "Segoe UI", ui-sans-serif, system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif;
  font-variant-numeric: tabular-nums;
  color: var(--p-text);
  opacity: 0; transform: translate3d(var(--x, 0px), var(--y, 0px), 0) scale(.96);
  transform-origin: top right;
  transition: opacity .15s ease, transform .15s cubic-bezier(0.16, 1, 0.3, 1);
  pointer-events: none;
  -webkit-font-smoothing: antialiased;
}
.wrap.show { opacity: 1; transform: translate3d(var(--x, 0px), var(--y, 0px), 0) scale(1); }
.wrap.show .pill, .wrap.show .dismiss, .wrap.show .menu { pointer-events: auto; }
.controls { display: flex; align-items: center; gap: 5px; }
.glass {
  background: var(--p-surface);
  -webkit-backdrop-filter: blur(14px) saturate(135%);
  backdrop-filter: blur(14px) saturate(135%);
  border: 1px solid var(--p-border);
  box-shadow: var(--p-shadow);
}
.pill {
  display: inline-flex; align-items: center; gap: 7px;
  height: 32px; padding: 0 11px 0 10px; border-radius: 999px;
  cursor: pointer; color: inherit; font: inherit;
  outline: none; user-select: none; white-space: nowrap;
  transition: background .14s ease, border-color .14s ease, box-shadow .14s ease;
}
.pill .prism-mark { color: var(--p-accent); }
.dismiss {
  display: inline-grid; place-items: center;
  width: 32px; height: 32px; padding: 0; border-radius: 50%;
  color: var(--p-muted); cursor: pointer;
  transition: background .14s ease, border-color .14s ease, color .14s ease;
}
.pill:hover, .pill[aria-expanded="true"] {
  border-color: var(--p-border-hover);
  background: var(--p-surface-hover);
}
.dismiss:hover {
  border-color: var(--p-border-hover);
  background: var(--p-surface-hover);
  color: var(--p-text);
}
.pill:focus-visible, .dismiss:focus-visible {
  outline: 2px solid var(--p-focus); outline-offset: 2px;
}
.pill .label { font-weight: 600; }
.pill .chev { color: var(--p-muted); display: inline-flex; transition: transform .14s ease; }
.pill[aria-expanded="true"] .chev { transform: rotate(180deg); color: var(--p-accent); }
.pill.done { border-color: var(--p-ok); }
.pill.err { border-color: var(--p-err); border-style: dashed; }
.prism-mark { display: block; }
.menu {
  position: absolute; left: var(--menu-x); top: calc(100% + 6px);
  width: var(--menu-width); max-height: var(--menu-height); overflow-y: auto; overflow-x: hidden;
  border-radius: 11px; padding: 6px;
  display: none;
  scrollbar-width: thin; scrollbar-color: var(--p-scroll) transparent;
}
.menu.open { display: block; animation: pop .12s ease-out; }
.menu.up { top: auto; bottom: calc(100% + 6px); }
@keyframes pop { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
.head {
  display: flex; align-items: center; gap: 8px;
  margin: -6px -6px 6px; padding: 9px 12px;
  background: var(--p-hdr-bg); color: var(--p-hdr-text);
  border-bottom: 2px solid var(--p-accent);
}
.head .prism-mark { color: var(--p-hdr-text); flex: none; }
.head .t { flex: 1; min-width: 0; font-weight: 650; font-size: 12.5px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.head .src { font-size: 11px; font-weight: 600; color: var(--p-hdr-sub); flex: none; }
.group { padding: 7px 8px 4px; font-size: 11px; font-weight: 700; color: var(--p-muted); }
.item {
  display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 8px; border: 0; border-radius: 7px; background: transparent;
  color: inherit; font: inherit; text-align: left; cursor: pointer;
  transition: background .12s ease, color .12s ease;
}
.item:hover:not(:disabled) { background: var(--p-hover); }
.item:disabled { opacity: .55; cursor: not-allowed; }
.item:disabled .go { display: none; }
.item:focus-visible { background: var(--p-hover); outline: 2px solid var(--p-focus); outline-offset: -2px; }
.item .ic { flex: none; display: inline-flex; color: var(--p-muted); transition: color .12s ease; }
.item:hover .ic, .item:focus-visible .ic { color: var(--p-accent); }
.item .tx { flex: 1; min-width: 0; }
.item .l-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.item .l { display: block; font-weight: 600; font-size: 12.5px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item .d { display: block; margin-top: 2px; font-size: 11.5px; color: var(--p-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item .tag {
  flex: none; font-size: 10.5px; font-weight: 700;
  padding: 1px 6px; border-radius: 4px; line-height: 1.3;
}
.item .tag.drm { color: var(--p-drm-text); background: var(--p-drm-bg); border: 1px dashed var(--p-drm-border); }
.item .go { opacity: 0; color: var(--p-accent); display: inline-flex; transition: opacity .12s; }
.item:hover .go, .item:focus-visible .go { opacity: 1; }
.note { margin: 4px; padding: 8px 10px; border-radius: 7px; font-size: 11.5px; line-height: 1.42; color: var(--p-note-text); background: var(--p-note-bg); border: 1px solid var(--p-note-border); }
.empty, .loading { padding: 14px 10px; color: var(--p-muted); display: flex; align-items: center; gap: 10px; font-size: 12px; }
.spin { width: 15px; height: 15px; border-radius: 50%; border: 2px solid var(--p-border); border-top-color: var(--p-accent); animation: r .7s linear infinite; }
@keyframes r { to { transform: rotate(360deg); } }
/* Compact: small round Prism button; close badge reveals on hover/focus. */
.wrap.compact .controls { position: relative; }
.wrap.compact .pill { width: 34px; height: 34px; padding: 0; gap: 0; justify-content: center; }
.wrap.compact .pill .label, .wrap.compact .pill .chev { display: none; }
.wrap.compact .prism-mark { width: 20px; height: 20px; }
.wrap.compact .dismiss {
  position: absolute; top: -6px; left: -6px; width: 18px; height: 18px;
  opacity: 0; transform: scale(.7); transition: opacity .12s ease, transform .12s ease;
}
.wrap.compact .dismiss svg { width: 11px; height: 11px; }
.wrap.compact .controls:hover .dismiss, .wrap.compact .dismiss:focus-visible { opacity: 1; transform: none; }
.wrap.compact .pill.done { box-shadow: var(--p-shadow), 0 0 0 2px var(--p-ok); }
.wrap.compact .pill.err { box-shadow: var(--p-shadow), 0 0 0 2px var(--p-err); }
@media (prefers-reduced-motion: reduce) { .wrap, .menu.open { transition: none; animation: none; } }
`;
