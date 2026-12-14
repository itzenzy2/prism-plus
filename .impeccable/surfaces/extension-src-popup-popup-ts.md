---
version: 1
slug: "extension-src-popup-popup-ts"
primary_target: "extension/src/popup/popup.ts"
related_targets: ["extension/src/popup/popup.css","extension/src/shared/ui.css","extension/src/options/options.html","extension/src/options/options.css","extension/src/content/styles.ts"]
---

# Surface Brief — Prism Plus Extension UI

- **Scope:** Toolbar Popup (`extension/src/popup/popup.ts`, `popup.css`), Shared Tokens (`extension/src/shared/ui.css`), Options Page (`extension/src/options/options.html`, `options.css`), and In-Page Floating Video Button (`extension/src/content/styles.ts`).
- **Mode:** Operate (code-led).
- **Audience & Task:** Power-user desktop browser user opening the 420px popup repeatedly in both bright daylight and low-light sessions to check connection and capture status, scan detected stream titles/resolutions/codecs/sizes at a glance, select a quality, and dispatch a one-click download to Prism Plus.
- **Constraints:** Automatic Light and Dark OS theme adaptation (`prefers-color-scheme`) with zero glare, `>= 4.5:1` contrast across all body and secondary metadata, zero regression to all `1.4.3` features and CWS ID `mmcdeiglkbfbicdjboocmhehodogilfl`, MV3 local-only assets, low resource usage.

## Direction contract

**THESIS:** Replace harsh pitch-black/glaring-white Chrome-extension monochrome with calibrated Day/Night Bridge Chart legibility — soft maritime slate in dark mode, pale sea-salt paper in light mode, and calm cerulean actions that read effortlessly for hours without eye fatigue.

**OWN-WORLD:** Deep Atlantic-slate header band (`#16303D` light / `#10191E` dark) underlined by a `2px` cerulean horizon rule; flat tonal surface planes (Daylight `#F0F5F6` / `#FAFDFD` / `#E7EFF2` vs Night-Bridge `#151F24` / `#1D2A31` / `#24353E`); high-comfort ink (`#11222A` / `#E6F0F3`) and readable slate-cyan metadata (`#3F5C69` / `#9CB6C2`); cerulean channel primary (`#0E6D8F` / `#38A8CC`), harbor green connected (`#167A57` / `#42C79A`), beacon amber warnings (`#B96C0B` / `#EBB252`), and maritime coral errors (`#C93B3B` / `#F07171`). Signature move: a 4-bar calibrated depth-tier quality gauge beside each format `<select>` encoding selected stream resolution (`2160p/4K`, `1440p`, `1080p`, `720p/SD`, or `Audio`) plus a non-color-redundant left rail (solid active/live, dashed warning/DRM).

**STORY:** Within two seconds the user verifies Prism Plus connection and capture status in the anchored header and utility bar, scans crisp titles and aligned tabular specs (`1440p60 · H.264 · ~9.7 GB`) without squinting, checks the depth gauge and format dropdown, and clicks Download.

**FIRST VIEWPORT:** `420px` popup stacked top-to-bottom in distinct flat planes: (1) committed maritime header (`Prism Plus`, active host, Connected pill with dot + glyph/border), (2) utility bar (`Capture on` cerulean switch + right-aligned Exclude, Extensive, Rescan, Compact icon buttons), (3) optional offline alert strip, (4) media section bar (`Media on this page` + count chip + Search/Filter/Clear) with on-demand Search and Filter trays, (5) hairline-and-rail media rows pairing thumbnail + duration badge, title + protocol pill + tabular metadata, and full-width controls row (4-bar depth gauge + quality `<select>` + cerulean `Download` button + overflow menu), (6) 3-column batch collector strip (`All links`, `All images`, `All videos`), and (7) quiet footer (`Open Prism Plus`, `Options`). Options page and floating video button inherit the same maritime header, cerulean primary/focus tokens, and glare-free Day/Night Bridge planes.

**FORM:** Hydrographic & Marine Navigation Chart (`Day/Night Bridge Chart`), candidate 4 of 7, `seed:547d33d9e2344589`.

**FINISH:** unreviewed and undocumented is unfinished; this build ends with the finish review, the verdict, DESIGN.md, and every shipping raster carrying its provenance.
