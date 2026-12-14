/** Styles for the in-page video button (inside a shadow root). Carbon Monochrome. */
export const VIDEO_BUTTON_CSS = `
:host {
  all: initial;
  --p-surface: linear-gradient(180deg, rgba(24, 24, 27, .88), rgba(17, 17, 20, .92));
  --p-surface-hover: linear-gradient(180deg, rgba(39, 39, 42, .94), rgba(24, 24, 27, .96));
  --p-text: #f4f4f5;
  --p-muted: #a1a1aa;
  --p-border: rgba(255, 255, 255, .11);
  --p-border-hover: rgba(255, 255, 255, .24);
  --p-hover: rgba(255, 255, 255, .08);
  --p-divider: rgba(255, 255, 255, .08);
  --p-focus: #e4e4e7;
  --p-shadow: 0 12px 32px rgba(0, 0, 0, .48), 0 1px 0 rgba(255, 255, 255, .12) inset;
  --p-scroll: rgba(255, 255, 255, .22);
  --p-note-bg: rgba(245, 158, 11, .12);
  --p-note-border: rgba(245, 158, 11, .24);
  --p-note-text: #fde68a;
  --p-drm-bg: rgba(239, 68, 68, .14);
  --p-drm-border: rgba(239, 68, 68, .28);
  --p-drm-text: #fca5a5;
  --p-ok: rgba(34, 197, 94, .6);
  --p-err: rgba(239, 68, 68, .65);
}
@media (prefers-color-scheme: light) {
  :host {
    --p-surface: linear-gradient(180deg, rgba(250, 250, 250, .90), rgba(244, 244, 245, .94));
    --p-surface-hover: linear-gradient(180deg, rgba(255, 255, 255, .96), rgba(244, 244, 245, .98));
    --p-text: #18181b;
    --p-muted: #52525b;
    --p-border: rgba(24, 24, 27, .12);
    --p-border-hover: rgba(24, 24, 27, .24);
    --p-hover: rgba(24, 24, 27, .06);
    --p-divider: rgba(24, 24, 27, .08);
    --p-focus: #18181b;
    --p-shadow: 0 10px 28px rgba(0, 0, 0, .14), 0 1px 0 rgba(255, 255, 255, .75) inset;
    --p-scroll: rgba(24, 24, 27, .22);
    --p-note-bg: rgba(245, 158, 11, .12);
    --p-note-border: rgba(217, 119, 6, .28);
    --p-note-text: #92400e;
    --p-drm-bg: rgba(220, 38, 38, .10);
    --p-drm-border: rgba(220, 38, 38, .25);
    --p-drm-text: #b91c1c;
    --p-ok: rgba(22, 163, 74, .6);
    --p-err: rgba(220, 38, 38, .65);
  }
}
* { box-sizing: border-box; }
.wrap {
  position: fixed; top: 0; left: 0;
  font: 500 12.5px/1.2 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  font-variant-numeric: tabular-nums;
  color: var(--p-text);
  opacity: 0; transform: translate3d(var(--x, 0px), var(--y, 0px), 0) scale(.95);
  transform-origin: top right;
  transition: opacity .15s ease, transform .15s cubic-bezier(.2, .9, .3, 1.15);
  pointer-events: none;
  -webkit-font-smoothing: antialiased;
}
.wrap.show { opacity: 1; transform: translate3d(var(--x, 0px), var(--y, 0px), 0) scale(1); }
.wrap.show .pill, .wrap.show .dismiss, .wrap.show .menu { pointer-events: auto; }
.controls { display: flex; align-items: center; gap: 4px; }
.glass {
  background: var(--p-surface);
  -webkit-backdrop-filter: blur(18px) saturate(150%);
  backdrop-filter: blur(18px) saturate(150%);
  border: 1px solid var(--p-border);
  box-shadow: var(--p-shadow);
}
.pill {
  display: inline-flex; align-items: center; gap: 7px;
  height: 32px; padding: 0 10px 0 9px; border-radius: 999px;
  cursor: pointer; color: inherit; font: inherit; letter-spacing: .01em;
  outline: none; user-select: none; white-space: nowrap;
  transition: background .14s ease, border-color .14s ease, box-shadow .14s ease;
}
.dismiss {
  display: inline-grid; place-items: center;
  width: 32px; height: 32px; padding: 0; border-radius: 50%;
  color: inherit; cursor: pointer;
}
.pill:hover, .pill[aria-expanded="true"], .dismiss:hover {
  border-color: var(--p-border-hover);
  background: var(--p-surface-hover);
}
.pill:focus-visible, .dismiss:focus-visible {
  outline: 2px solid var(--p-focus); outline-offset: 2px;
}
.pill .label { font-weight: 600; }
.pill .chev { opacity: .65; display: inline-flex; transition: transform .14s ease; }
.pill[aria-expanded="true"] .chev { transform: rotate(180deg); }
.pill.done { border-color: var(--p-ok); }
.pill.err { border-color: var(--p-err); }
.prism-mark { display: block; }
.menu {
  position: absolute; left: var(--menu-x); top: calc(100% + 6px);
  width: var(--menu-width); max-height: var(--menu-height); overflow: auto;
  border-radius: 12px; padding: 6px;
  display: none;
  scrollbar-width: thin; scrollbar-color: var(--p-scroll) transparent;
}
.menu.open { display: block; animation: pop .12s ease-out; }
.menu.up { top: auto; bottom: calc(100% + 6px); }
@keyframes pop { from { opacity: 0; transform: translateY(-4px); } to { opacity: 1; transform: none; } }
.head { display: flex; align-items: center; gap: 8px; padding: 6px 8px 8px; border-bottom: 1px solid var(--p-divider); margin-bottom: 4px; }
.head .t { flex: 1; min-width: 0; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.head .src { font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .08em; color: var(--p-muted); }
.group { padding: 8px 8px 4px; font-size: 10px; font-weight: 600; text-transform: uppercase; letter-spacing: .08em; color: var(--p-muted); }
.item {
  display: flex; align-items: center; gap: 10px; width: 100%;
  padding: 8px; border: 0; border-radius: 8px; background: transparent;
  color: inherit; font: inherit; text-align: left; cursor: pointer;
}
.item:hover, .item:focus-visible { background: var(--p-hover); outline: none; }
.item .ic { flex: none; display: inline-flex; color: var(--p-muted); }
.item:hover .ic { color: var(--p-text); }
.item .tx { flex: 1; min-width: 0; }
.item .l-row { display: flex; align-items: center; gap: 6px; min-width: 0; }
.item .l { display: block; font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item .d { display: block; margin-top: 2px; font-size: 11px; color: var(--p-muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.item .tag {
  flex: none; font-size: 9.5px; font-weight: 700; letter-spacing: .05em; text-transform: uppercase;
  padding: 1px 5px; border-radius: 4px; line-height: 1.3;
}
.item .tag.drm { color: var(--p-drm-text); background: var(--p-drm-bg); border: 1px solid var(--p-drm-border); }
.item .go { opacity: 0; color: var(--p-text); display: inline-flex; transition: opacity .12s; }
.item:hover .go, .item:focus-visible .go { opacity: .85; }
.note { margin: 4px; padding: 8px 10px; border-radius: 8px; font-size: 11.5px; line-height: 1.4; color: var(--p-note-text); background: var(--p-note-bg); border: 1px solid var(--p-note-border); }
.empty, .loading { padding: 14px 10px; color: var(--p-muted); display: flex; align-items: center; gap: 10px; }
.spin { width: 15px; height: 15px; border-radius: 50%; border: 2px solid var(--p-border); border-top-color: var(--p-text); animation: r .7s linear infinite; }
@keyframes r { to { transform: rotate(360deg); } }
/* Compact (#215): a small round Prism button; its close button shows on hover, as a badge. */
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
