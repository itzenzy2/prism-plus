---
name: Prism Plus
description: Calibrated Day/Night Bridge Chart design system for the Prism Plus browser extension UI.
colors:
  cerulean-channel: "#0e6d8f"
  cerulean-channel-hover: "#0a5a77"
  cerulean-channel-ink: "#f7fcfd"
  cerulean-horizon-light: "#2489ab"
  cerulean-bridge: "#38a8cc"
  cerulean-bridge-hover: "#4db9db"
  cerulean-bridge-ink: "#07161d"
  cerulean-focus-dark: "#5cc2e3"
  atlantic-slate-header: "#16303d"
  night-bridge-header: "#10191e"
  header-fog-ink: "#f3f8fa"
  header-frost-ink: "#edf5f7"
  header-mist-sub: "#b1cbd6"
  header-slate-sub: "#98b4c2"
  harbor-green: "#136f4e"
  harbor-green-dot: "#1ca070"
  harbor-mint: "#49cf9f"
  beacon-amber: "#9a5806"
  beacon-amber-dot: "#d98916"
  beacon-gold: "#f0b85b"
  maritime-coral: "#b83232"
  maritime-coral-dot: "#dc4545"
  maritime-coral-live: "#c93838"
  maritime-rose: "#f27c7c"
  toast-coral-bg: "#a82828"
  toast-coral-border: "#8c1f1f"
  toast-plum-bg: "#401a1e"
  toast-blush-ink: "#ffd9d9"
  sea-salt-canvas: "#edf3f5"
  daylight-paper: "#fafdfd"
  daylight-wash: "#e5eff2"
  daylight-sunken: "#dce8ec"
  pure-overlay: "#ffffff"
  daylight-border: "#cbdbe1"
  daylight-border-strong: "#aec5ce"
  daylight-divider: "#d8e5ea"
  daylight-field-border: "#b5cad3"
  daylight-switch-off: "#9db4be"
  maritime-ink: "#10222a"
  slate-cyan-secondary: "#375361"
  slate-cyan-tertiary: "#4a6775"
  night-bridge-canvas: "#151f24"
  night-bridge-surface: "#1c2930"
  night-bridge-elevated: "#23333c"
  night-bridge-sunken: "#121b20"
  night-bridge-overlay: "#213039"
  night-bridge-field: "#162228"
  night-bridge-border: "#2c3f4a"
  night-bridge-border-strong: "#3d5664"
  night-bridge-divider: "#24343d"
  night-bridge-field-border: "#344b57"
  night-bridge-switch-off: "#3c5360"
  seafoam-bone-ink: "#e6f0f3"
  twilight-slate-secondary: "#a3bcc7"
  twilight-slate-tertiary: "#8ba7b4"
typography:
  headline:
    fontFamily: "\"Segoe UI Variable Text\", \"Segoe UI\", \"Inter Variable\", \"Inter\", system-ui, -apple-system, Roboto, \"Helvetica Neue\", Arial, sans-serif"
    fontSize: "18px"
    fontWeight: 700
    lineHeight: 1.25
    letterSpacing: "-0.02em"
  title:
    fontFamily: "\"Segoe UI Variable Text\", \"Segoe UI\", \"Inter Variable\", \"Inter\", system-ui, -apple-system, Roboto, \"Helvetica Neue\", Arial, sans-serif"
    fontSize: "14px"
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: "-0.015em"
  body:
    fontFamily: "\"Segoe UI Variable Text\", \"Segoe UI\", \"Inter Variable\", \"Inter\", system-ui, -apple-system, Roboto, \"Helvetica Neue\", Arial, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.45
    letterSpacing: "0em"
  label:
    fontFamily: "\"Segoe UI Variable Text\", \"Segoe UI\", \"Inter Variable\", \"Inter\", system-ui, -apple-system, Roboto, \"Helvetica Neue\", Arial, sans-serif"
    fontSize: "11.5px"
    fontWeight: 600
    lineHeight: 1.3
    letterSpacing: "0.01em"
  mono:
    fontFamily: "\"Cascadia Mono\", \"JetBrains Mono Variable\", \"JetBrains Mono\", ui-monospace, \"SF Mono\", Menlo, Consolas, monospace"
    fontSize: "12.5px"
    fontWeight: 400
    lineHeight: 1.55
    letterSpacing: "0em"
rounded:
  xs: "6px"
  sm: "8px"
  card: "9px"
  md: "10px"
  pill: "999px"
spacing:
  xs: "4px"
  sm: "6px"
  md: "10px"
  lg: "14px"
  xl: "22px"
components:
  button-primary:
    backgroundColor: "{colors.cerulean-channel}"
    textColor: "{colors.cerulean-channel-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "32px"
  button-primary-hover:
    backgroundColor: "{colors.cerulean-channel-hover}"
  button-secondary:
    backgroundColor: "{colors.daylight-wash}"
    textColor: "{colors.maritime-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "32px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.slate-cyan-secondary}"
    typography: "{typography.body}"
    rounded: "{rounded.sm}"
    padding: "0 12px"
    height: "32px"
  button-compact-dl:
    backgroundColor: "{colors.cerulean-channel}"
    textColor: "{colors.cerulean-channel-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.xs}"
    padding: "0 12px"
    height: "30px"
  input-field:
    backgroundColor: "{colors.pure-overlay}"
    textColor: "{colors.maritime-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.xs}"
    padding: "0 28px 0 30px"
    height: "30px"
  select-variant:
    backgroundColor: "{colors.pure-overlay}"
    textColor: "{colors.maritime-ink}"
    typography: "{typography.label}"
    rounded: "{rounded.xs}"
    padding: "6px 8px 6px 9px"
    height: "30px"
  card-media:
    backgroundColor: "{colors.daylight-paper}"
    textColor: "{colors.maritime-ink}"
    typography: "{typography.body}"
    rounded: "{rounded.card}"
    padding: "10px 11px"
  chip-connected:
    backgroundColor: "{colors.daylight-wash}"
    textColor: "{colors.harbor-green}"
    typography: "{typography.label}"
    rounded: "{rounded.pill}"
    padding: "0 9px"
    height: "24px"
  toast-error:
    backgroundColor: "{colors.toast-coral-bg}"
    textColor: "{colors.pure-overlay}"
    typography: "{typography.label}"
    rounded: "{rounded.sm}"
    padding: "8px 13px"
---

# Design System: Prism Plus

## Overview

**Creative North Star: "Day/Night Bridge Chart"**

Prism Plus borrows the disciplined clarity of hydrographic and marine navigation charts—calibrated equally for bright daylight scanning and low-light bridge watches. Instead of stark white cards over pitch-black chrome, the extension pairs pale sea-salt paper (`Daylight Chart`) with muted twilight maritime slate (`Night-Bridge`), anchored by an always-committed deep Atlantic-slate header band and a `2px` cerulean horizon rule.

Every surface is engineered for high-velocity operational triage: verify desktop connection status, scan stream titles and tabular format specs (`1440p60 · H.264 · ~9.7 GB`), confirm resolution tier via the 4-bar depth gauge, and dispatch a single-click download. Depth relies on crisp tonal stepping and clean 1px full-frame solid or dashed borders rather than heavy drop shadows, neon accents, or thick accent side-bars.

**Key Characteristics:**
- **Calibrated Dual-Polarity Bridge:** Automatic `prefers-color-scheme` switching between glare-free Daylight Chart paper surfaces and low-glare Night-Bridge twilight slate, with explicit `data-theme` override support for preview fixtures.
- **Anchored Maritime Header:** A deep Atlantic-slate header (`#16303d` light / `#10191e` dark) underlined by a crisp `2px` cerulean horizon rule (`#2489ab` / `#38a8cc`) grounds the popup, options hero, and in-page video menu alike.
- **Full-Frame Solid & Dashed State Encoding:** Media plates, alerts, and status chips communicate normal, warning/DRM, error, and checking states through complete 1px perimeter strokes (`solid`, `dashed`, `dotted`) paired with iconography and explicit text labels—never color alone.
- **Tabular Precision & Exponential Motion:** Aligned numerals (`tabular-nums`) keep resolutions, durations, and counts rock-steady, while interactions snap cleanly on an exponential deceleration curve (`cubic-bezier(0.16, 1, 0.3, 1)`).

## Colors

The palette pairs calm maritime neutrals with a single cerulean interactive channel and restrained semantic accents reserved strictly for connection, warning, and error states.

### Primary

- **Cerulean Channel** (`#0e6d8f` light / `#38a8cc` dark): Primary download buttons, active switches, active filter pills, focus outlines, text caret (`caret-color`), and selection highlight. Hover shifts to Cerulean Channel Hover (`#0a5a77` light / `#4db9db` dark), paired with Cerulean Ink (`#f7fcfd` light / `#07161d` dark) for high-contrast button text.
- **Cerulean Horizon** (`#2489ab` light / `#38a8cc` dark): The `2px` bottom rule dividing the committed maritime header from operational toolbars and sheets.
- **Atlantic Slate Header** (`#16303d` light / `#10191e` dark): Dedicated dark header canvas across the popup top bar, Options hero banner, and in-page floating video menu header, carrying Header Fog/Frost Ink (`#f3f8fa` / `#edf5f7`) and mist-slate subtitles (`#b1cbd6` / `#98b4c2`).

### Secondary

- **Harbor Green** (`#136f4e` light / `#49cf9f` dark): Reserved exclusively for verified desktop app connection chips, `1080p` tier-3 depth gauges, and successful save feedback. Uses translucent status wash (`rgba(28, 160, 112, 0.12)` light / `rgba(73, 207, 159, 0.14)` dark).
- **Beacon Amber** (`#9a5806` light / `#f0b85b` dark): Reserved for DRM warnings, unsupported-stream notices, audio depth gauges, and active "Extensive detection" tool buttons (`rgba(217, 137, 22, 0.13)` light / `rgba(240, 184, 91, 0.14)` dark).
- **Maritime Coral** (`#b83232` light / `#f27c7c` dark): Reserved for offline alert banners, disconnected chips, error notices, active site-exclusion tool buttons, and `LIVE` badges (`#c93838`). Error toasts use dedicated high-contrast surfaces (`#a82828` light with `#ffffff` text; `#401a1e` dark with `#ffd9d9` text and `#f27c7c` border).

### Neutral

- **Daylight Chart Planes:** Built from Sea-Salt Canvas (`#edf3f5`), Daylight Paper (`#fafdfd`) for elevated cards and toolbars, Daylight Wash (`#e5eff2`) for secondary buttons and badges, Daylight Sunken (`#dce8ec`) for thumbnail wells and disclosure drawers, and Pure Overlay (`#ffffff`) for inputs and menus. Ink steps from Maritime Ink (`#10222a`) to Slate-Cyan Secondary (`#375361`, `>= 7.2:1` AAA) and Tertiary (`#4a6775`, `>= 5.3:1` AA+).
- **Night-Bridge Planes:** Built from Night-Bridge Canvas (`#151f24`), Surface (`#1c2930`), Elevated (`#23333c`), Sunken (`#121b20`), Overlay (`#213039`), and Field (`#162228`). Ink steps from Seafoam Bone (`#e6f0f3`) to Twilight Slate Secondary (`#a3bcc7`, `>= 7.6:1` AAA) and Tertiary (`#8ba7b4`, `>= 5.8:1` AA+).
- **Structural Strokes:** Crisp low-glare dividers and borders step cleanly (`#cbdbe1` / `#aec5ce` / `#d8e5ea` in light; `#2c3f4a` / `#3d5664` / `#24343d` in dark) so every container reads without harsh black or stark white lines.

### Named Rules

**The Day/Night Bridge Calibration Rule.** Never use pure `#000000` backgrounds or stark `#ffffff` page canvases; ground every surface in calibrated slate or sea-salt tones that sustain `>= 4.5:1` contrast across primary text, metadata, and error toasts.

**The Semantic Restraint Rule.** Harbor Green, Beacon Amber, and Maritime Coral carry operational meaning only; never apply status colors to decorative badges, branding, or standard interactive chrome.

## Typography

**Headline / Title Font:** `"Segoe UI Variable Text", "Segoe UI", "Inter Variable", "Inter", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif`  
**Body Font:** `"Segoe UI Variable Text", "Segoe UI", "Inter Variable", "Inter", system-ui, -apple-system, Roboto, "Helvetica Neue", Arial, sans-serif`  
**Mono Font:** `"Cascadia Mono", "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace`

**Character:** Crisp, neutral, OS-native humanist sans paired with technical monospace for configuration patterns and MIME rules. All assets load offline from local system stacks to satisfy MV3 Content Security Policy constraints with zero network font latency.

### Hierarchy

- **Headline** (`700`, `18px`, line-height `1.25`, tracking `-0.02em`): Options page hero heading (`Prism Plus browser integration`).
- **Title** (`700`, `14px`, line-height `1.2`, tracking `-0.015em`): Committed header brand title (`Prism Plus`), paired with `11.5px` subtitle host line.
- **Body** (`400`–`600`, `13px`, line-height `1.45`): Base popup and options copy, media titles (`600` weight, `-0.01em` tracking, single-line ellipsis), toggle labels (`13.5px`, `600`), and standard button labels (`12.5px`, `500`–`600`).
- **Label** (`600`–`700`, `10.5px`–`12px`, line-height `1.2`–`1.38`): Section headers (`12px`, `700`, `+0.01em`), status chips (`11.5px`, `600`), protocol/DRM pills (`10.5px`, `700`), and thumbnail duration badges (`10px`, `700`).
- **Mono** (`400`, `12.5px`, line-height `1.55`): Options page multi-line textareas for file extensions, MIME types, and site exclusion rules, plus `11.5px` inline `<code>` tokens.

### Named Rules

**The Tabular Numerals Rule.** Apply `font-variant-numeric: tabular-nums` (`.tnum`) to every resolution, duration badge, bitrate, file size, version string, media count badge, and numeric input so scanning rows never jitters horizontally.

**The Local Stack Rule.** Rely strictly on local system font stacks with zero external font fetches so MV3 extension popups, options sheets, and injected Shadow DOM menus render instantaneously offline.

## Layout

Prism Plus adapts its spatial grammar across three distinct surfaces while keeping a consistent vertical rhythm (`4px` / `6px` / `10px` / `14px` / `22px`) and predictable scanning order:

- **Toolbar Popup (`420px` fixed width, `min-height: 220px`):** Vertical flex stack divided into anchored horizontal planes: (1) committed maritime header (`12px 14px`), (2) utility toolbar (`9px 14px`) with capture switch left and `30px` icon actions right, (3) conditional offline alert banner (`10px 10px 2px`), (4) media section bar (`9px 14px 6px`) with on-demand search row and filter panel (`10px` side margins), (5) scrollable media plate list (`max-height: 376px`, `7px` vertical gap, `2px 10px 10px` padding, `6px` thin scrollbar), (6) 3-column equal-width batch collector strip (`repeat(3, 1fr)`, `6px` gap), and (7) quiet utility footer (`7px 10px 8px`).
- **Compact Popup Density (`html[data-compact="true"]`):** Compresses padding across header (`9px 12px`), toolbar (`6px 12px`), media list (`5px` gap, `7px 9px` card padding), thumbnails (`56x32px` down from `68x40px`), and control heights (`26px` down from `30px`).
- **Options Page (`max-width: 740px` centered sheet):** Single-column settings ledger (`28px 20px 48px` outer padding) joining the `.hero` maritime header directly onto a unified `.card` with `16px 22px` divided rows and a `14px 22px` tonal footer. Below `560px`, padding tightens (`14px 12px 32px`), header/footer wrap, and `230px` selects/number inputs expand to `100%`.
- **In-Page Floating Video Button:** Fixed Shadow DOM overlay positioned via `--x`/`--y` transforms (`32px` pill + `32px` dismiss circle, or `34px` compact circular badge) with an anchored dropdown menu that flips upward (`.menu.up`) when viewport space below is constrained.

## Elevation & Depth

Surfaces rely primarily on **tonal layering** across canvas (`--bg`), primary cards (`--surface`), secondary controls (`--surface-2`), and recessed wells (`--surface-sunken`), keeping resting interfaces crisp and flat. Subtle directional shadows separate hovered rows, floating menus, and toasts, while frosted translucency (`backdrop-filter: blur(14px) saturate(135%)`) appears only on the in-page video button floating over live web video.

### Shadow Vocabulary

- **Subtle Card Lift** (`box-shadow: 0 1px 3px rgba(16, 34, 42, 0.07)` light / `0 1px 3px rgba(6, 12, 16, 0.30)` dark): Resting elevation for cards, offline alerts, and the Options sheet.
- **Row Hover Accent** (`box-shadow: 0 2px 8px rgba(16, 34, 42, 0.08)` light / `0 3px 10px rgba(6, 12, 16, 0.36)` dark): Applied only on `.media:hover` and `.media:focus-within`.
- **Floating Overlay & Toast** (`box-shadow: 0 10px 28px rgba(16, 34, 42, 0.16), 0 1px 3px rgba(16, 34, 42, 0.08)` light / `0 12px 32px rgba(4, 10, 14, 0.56), 0 0 0 1px rgba(163, 188, 199, 0.12)` dark): Grounds `.split-menu` and `.toast` above scrolling lists.
- **In-Page Video Overlay** (`box-shadow: 0 10px 26px rgba(16, 34, 42, 0.18), 0 1px 0 rgba(255, 255, 255, 0.85) inset` light / `0 12px 30px rgba(6, 13, 18, 0.50), 0 1px 0 rgba(230, 240, 243, 0.08) inset` dark): Separates the floating pill and menu from arbitrary host page video backgrounds.

### Named Rules

**The Tonal Plane First Rule.** Establish hierarchy through background stepping (`--bg` -> `--surface` -> `--surface-2`) and `1px` borders before reaching for shadows.

**The Scoped Frosted Glass Rule.** Reserve `backdrop-filter: blur(14px) saturate(135%)` strictly for the in-page floating video button over video frames; keep extension popup and options surfaces opaque and glare-free.

## Shapes

The system uses restrained, technical radii scaled to component footprint:
- **Containers & Sheets (`10px` / `9px`):** Options hero + card pair (`10px 10px 0 0` joined to `0 0 10px 10px`), split menus (`10px`), floating video menus (`11px`), and media cards / empty states (`9px`).
- **Controls & Tiles (`8px` / `6px`):** Standard buttons, filter panels, disclosure drawers, and toasts (`8px`; `7px` on popup header tile); compact buttons, form inputs, `<select>` pickers, thumbnails, batch collector buttons, and inline notices (`6px`).
- **Badges & Micro-Pills (`4px` / `3px` / `999px`):** Protocol/DRM/track tags (`4px`), thumbnail duration badges (`3px`), and status chips, switches, count badges, type filter pills, and the floating video pill (`999px`).

**Full-Frame Border Grammar:** Containers always render a complete 1px perimeter border rather than thick left-edge accent stripes (`3px` side-tabs are not used). State is conveyed symmetrically across all four edges: `1px solid` for nominal items, `1px dashed` for warnings, DRM/unsupported media, offline alerts, empty wells, and disconnected chips, and `1px dotted` for `Checking…` connection states.

## Components

Every interactive component shares an exponential transition timing function (`cubic-bezier(0.16, 1, 0.3, 1)`) at `120ms`–`160ms` (with `80ms` active press feedback and a global `prefers-reduced-motion: reduce` disable rule in the popup/options stylesheet).

### Buttons
- **Shape:** Standard `8px` radius (`32px` height, `0 12px` padding); compact `6px` radius (`28px` `.sm` or `30px` popup controls).
- **Primary (`.btn.primary`):** Solid Cerulean Channel fill (`--primary`), Cerulean Ink text (`--primary-text`), `600` weight, transparent border. Hover shifts to `--primary-hover`.
- **Secondary / Tool / Ghost:** Secondary buttons use `--surface-2` with `--border-strong`; tool buttons switch to `--primary-soft` + `--primary-border` + `--primary` when `.is-active`, except Extensive Detection (`.warn-bg` / `--warn-border` / `--warn`) and Site Exclude (`--bad-bg` / `--bad-border` / `--bad`). Rescan spins (`650ms linear infinite`) when `.is-spin` is active. Ghost buttons stay transparent until hover (`--hover`).
- **Hover / Focus / Active:** Hover shifts surface/border cleanly; `:active` nudges `translateY(0.5px)`; `:focus-visible` renders a `2px solid var(--focus)` ring with `2px` offset.

### Chips & Badges
- **Status Chips (`.chip`):** `24px` pill (`999px` radius) combining a `7px` status dot and `11.5px` `600`-weight label. `.chip.ok` uses Harbor Green solid border; `.chip.bad` uses a `1px dashed` Maritime Coral border and `2px`-radius square dot; `.chip.unknown` uses a `1px dotted` border. Header overrides calibrate transparency directly against `--hdr-bg`.
- **Metadata & Duration Pills:** Protocol (`MP4`, `HLS`, `DASH`, `YouTube`), audio/muted, and `DRM` badges stand `18px` tall (`4px` radius, `10.5px` `700`-weight). Thumbnail duration chips sit bottom-right at `10px` (`3px` radius) on `rgba(12, 22, 27, 0.88)` (or `#c93838` when `.is-live`).

### Cards / Containers
- **Media Plate (`.media`):** `9px` radius, `10px 11px` padding, `1px solid var(--border)` on `--surface` (or `1px dashed var(--warn-border)` / `var(--bad-border)` for `.rail-warn` / `.rail-error`). Hover or `:focus-within` strengthens border color and applies `--shadow-row-hover`.
- **Offline Alert (`.alert`) & Empty State (`.empty`):** Both use `1px dashed` perimeter strokes (`--bad-border` on `--bad-bg` for alerts; `--border-strong` on `--surface` for empty states).
- **Small Clips Disclosure (`.noise-group`):** Recessed `--surface-sunken` container (`8px` radius) whose `13px` chevron rotates smoothly from `-90deg` (collapsed `>`) to `0deg` (`v` when `[open]`).

### Inputs / Fields & Selects
- **Text Inputs & Textareas:** `--field` background, `1px solid var(--field-border)`, `6px` radius, `caret-color: var(--primary)`, and `2px solid var(--focus)` (`1px` offset) on `:focus-visible`.
- **Native `<select>` Pickers:** Retain platform-native dropdown indicators with balanced vertical padding (`6px 8px 6px 9px` on `.variant` at `30px` height / `16px` line-height; `4px 6px 4px 8px` on `.filter-select` at `27px` height; `7px 8px 7px 11px` on Options `<select>` at `34px` height). `<option>` menus inherit `--surface-overlay` and `--text`.
- **Capture Switch (`.switch`):** `34px × 19px` pill track (`--switch-off` off, `--primary` on) with a `14px` thumb translating `15px` on `:checked`.

### Navigation & Overlays
- **Committed Header (`.top` / `.hero` / `.head`):** Atlantic Slate background (`--hdr-bg`) + `2px` Cerulean Horizon bottom border (`--hdr-rule`) + geometric `prismMark` icon tile.
- **Split Action Menu (`.split-menu`):** `204px` minimum width, `10px` radius, `--surface-overlay` with `--border-strong` and `--shadow-menu`, highlighting hovered items in `--primary-soft`.
- **Toast (`.toast`):** Centered bottom pill (`8px` radius) using `--hdr-bg` + `--hdr-rule` for normal feedback and dedicated `--toast-bad-bg`/`--toast-bad-border`/`--toast-bad-text` contrast tokens for errors, sliding `16px` upward into view with an inline `Undo` button when reversible.

### Depth-Tier Quality Gauge
- **Structure (`.depth-gauge`):** Four ascending vertical bars (`3px` wide, `1.5px` radius, `2px` gap; heights `5px`, `8px`, `12px`, `16px`) paired directly left of each quality `<select>`.
- **Monotonic 4-Tier Encoding:**
  - `tier-4` (`>= 1440p` / 4K): 4 active bars in `--primary`
  - `tier-3` (`1080p`): 3 active bars in `--ok`
  - `tier-2` (`720p`): 2 active bars in `--text-2`
  - `tier-1` (`< 720p` or subtitles): 1 active bar in `--text-3`
  - `is-audio`: 2 active bars in `--warn`
  - `is-blocked` (DRM / unsupported / no options): 0 active bars (`--border` at `0.6` opacity)

## Do's and Don'ts

### Do:
- **Do** keep the Atlantic-slate header (`#16303d` light / `#10191e` dark) and `2px` cerulean horizon border anchored across every extension surface.
- **Do** pair color changes with non-color cues (`dashed` or `dotted` full-frame borders, square vs round dots, explicit badges, icons, or bar counts in `.depth-gauge`).
- **Do** preserve `tabular-nums` (`.tnum`) on all resolutions, sizes, durations, counts, and numeric settings inputs.
- **Do** rely on platform-native `<select>` arrows with centered vertical padding (`line-height` + balanced top/bottom padding) and `caret-color: var(--primary)` on text fields.
- **Do** maintain `>= 4.5:1` contrast across both Daylight Chart and Night-Bridge modes, including dedicated `.toast.bad` surfaces.

### Don't:
- **Don't** add thick `3px` left-edge accent stripes (`border-left: 3px`) to media cards or banners; use complete `1px` solid or dashed perimeter borders.
- **Don't** introduce pure `#000000` dark surfaces, glaring `#ffffff` popup backgrounds, purple/neon gradients, or decorative emoji icons.
- **Don't** load remote fonts or external stylesheet/icon CDNs inside MV3 extension surfaces.
- **Don't** apply `backdrop-filter` blur inside the popup or Options sheet; reserve translucent glass solely for the in-page floating video overlay.
- **Don't** hide routine media specs (codec, bitrate, estimated size, or duration) behind hover-only tooltips when the user needs single-glance triage.
