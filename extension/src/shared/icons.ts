/** Inline SVG icons (drawn for Prism Plus; crisp 1.8px monochrome strokes). */

let markSeq = 0;

/** The Prism Plus mark: clean monochrome geometric prism matching app LogoMark. */
export function prismMark(size = 18): string {
  const id = `prism-m${++markSeq}`;
  return `<svg class="prism-mark" width="${size}" height="${size}" viewBox="0 0 64 64" fill="none" aria-hidden="true">
<defs><linearGradient id="${id}" x1="16" y1="10" x2="48" y2="52" gradientUnits="userSpaceOnUse">
<stop offset="0" stop-color="currentColor" stop-opacity=".22"/><stop offset="1" stop-color="currentColor" stop-opacity=".04"/></linearGradient></defs>
<path d="M29.4 10.2a3 3 0 0 1 5.2 0l19.2 35.8a3 3 0 0 1-2.6 4.4H12.8a3 3 0 0 1-2.6-4.4z" fill="url(#${id})" stroke="currentColor" stroke-opacity=".92" stroke-width="2.6" stroke-linejoin="round"/>
<path d="M32 11.5V50" stroke="currentColor" stroke-opacity=".26" stroke-width="1.8"/>
<path d="M18.5 38.5 45.5 29.5" stroke="currentColor" stroke-opacity=".72" stroke-width="2.4" stroke-linecap="round"/>
</svg>`;
}

const s = (body: string, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

export const icons = {
  download: (n?: number) => s('<path d="M12 4v11"/><path d="m7 10.5 5 5 5-5"/><path d="M5 19.5h14"/>', n),
  chevronDown: (n?: number) => s('<path d="m6.5 9.5 5.5 5.5 5.5-5.5"/>', n),
  check: (n?: number) => s('<path d="m5 12.5 4.5 4.5L19 7.5"/>', n),
  link: (n?: number) =>
    s('<path d="M10 14a4.5 4.5 0 0 0 6.4 0l2.8-2.8a4.5 4.5 0 0 0-6.4-6.4L11.6 6"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-2.8 2.8a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2"/>', n),
  image: (n?: number) =>
    s('<rect x="3.5" y="4.5" width="17" height="15" rx="3"/><circle cx="9" cy="10" r="1.5"/><path d="m4 17 4.5-4.5 3.5 3.5 2.5-2.5L20 19"/>', n),
  film: (n?: number) =>
    s('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><path d="m10.5 9.5 4.5 2.5-4.5 2.5z" fill="currentColor" stroke="none"/>', n),
  audio: (n?: number) => s('<path d="M9 17.5V6l10-2v11.5"/><circle cx="6.5" cy="17.5" r="2.5"/><circle cx="16.5" cy="15.5" r="2.5"/>', n),
  stream: (n?: number) => s('<path d="M4 7h16M4 12h16M4 17h9"/><path d="m16.5 14.5 4 2.5-4 2.5z" fill="currentColor" stroke="none"/>', n),
  gear: (n?: number) =>
    s('<circle cx="12" cy="12" r="3"/><path d="M19.4 13.5a7.6 7.6 0 0 0 0-3l2-1.6-2-3.4-2.4 1a7.6 7.6 0 0 0-2.6-1.5L14 2.5h-4l-.4 2.5A7.6 7.6 0 0 0 7 6.5l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 3l-2 1.6 2 3.4 2.4-1a7.6 7.6 0 0 0 2.6 1.5l.4 2.5h4l.4-2.5a7.6 7.6 0 0 0 2.6-1.5l2.4 1 2-3.4z"/>', n),
  external: (n?: number) => s('<path d="M14 4.5h5.5V10"/><path d="M19.5 4.5 11 13"/><path d="M18 14v4.5a1 1 0 0 1-1 1H5.5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1H10"/>', n),
  alert: (n?: number) => s('<path d="M12 4 2.8 19.5h18.4z"/><path d="M12 10v4.2"/><path d="M12 17.2h.01"/>', n),
  refresh: (n?: number) => s('<path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3"/><path d="M19.5 4.5v4h-4"/>', n),
  close: (n?: number) => s('<path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/>', n),
  x: (n?: number) => s('<path d="m6.5 6.5 11 11M17.5 6.5l-11 11"/>', n),
  search: (n?: number) => s('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>', n),
  filter: (n?: number) => s('<path d="M4 6h16"/><path d="M7 12h10"/><path d="M10 18h4"/>', n),
  zap: (n?: number) => s('<path d="M13 2.5 4.5 13.5H12l-1 8 8.5-11H12z"/>', n),
  ban: (n?: number) => s('<circle cx="12" cy="12" r="8.5"/><path d="m6 6 12 12"/>', n),
  rows: (n?: number) => s('<rect x="4" y="5" width="16" height="5" rx="1.5"/><rect x="4" y="14" width="16" height="5" rx="1.5"/>', n),
  more: (n?: number) => s('<circle cx="6" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none"/><circle cx="18" cy="12" r="1.4" fill="currentColor" stroke="none"/>', n),
  copy: (n?: number) => s('<rect x="9" y="9" width="10.5" height="10.5" rx="2"/><path d="M5 15H4.5a1.5 1.5 0 0 1-1.5-1.5V4.5A1.5 1.5 0 0 1 4.5 3H13.5A1.5 1.5 0 0 1 15 4.5V5"/>', n),
  eyeOff: (n?: number) => s('<path d="M3 3 21 21"/><path d="M10.6 5.2A9.8 9.8 0 0 1 12 5c5.2 0 9 4.2 9.8 7-.4 1.3-1.2 2.7-2.4 3.9"/><path d="M6.6 6.6C4.4 8 3 10.2 2.2 12c.8 2.8 4.6 7 9.8 7 1.6 0 3.1-.4 4.4-1"/>', n),
  subtitles: (n?: number) => s('<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M7 13h4m2 0h4M7 16h6m2 0h2"/>', n),
  pause: (n?: number) => s('<rect x="6.5" y="5" width="3.5" height="14" rx="1"/><rect x="14" y="5" width="3.5" height="14" rx="1"/>', n),
  play: (n?: number) => s('<path d="m7.5 5 11 7-11 7z" fill="currentColor" stroke="none"/>', n),
  record: (n?: number) => s('<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3.5" fill="currentColor" stroke="none"/>', n),
  stop: (n?: number) => s('<rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor" stroke="none"/>', n),
  checkSquare: (n?: number) => s('<rect x="4" y="4" width="16" height="16" rx="2.5"/><path d="m8.5 12.2 2.4 2.4 4.8-4.8"/>', n),
};
