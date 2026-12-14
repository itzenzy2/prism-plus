# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Personal and power-user desktop browser users capturing direct file downloads, long VODs, adaptive live/VOD streams (HLS/DASH), and high-resolution YouTube videos locally on desktop Chromium and Firefox browsers paired with the Prism Plus desktop download manager.

## Product Purpose

Prism Plus is a local custom fork of the open-source Prism Download Manager combined with an MV3 browser extension that merges Prism browser capture with real-time media sniffing. The extension lets the user verify desktop app connectivity, inspect every detected video/audio stream and YouTube format (resolution, framerate, codec, HDR, and file size) from the active tab, and send downloads straight to Prism Plus with zero SSD temp-file dependency for streams and accelerated multi-connection / `yt-dlp` transfer performance.

## Positioning

Unifies native download-manager capture with instant, zero-reprobe YouTube format and size picking (backed by deduplicated background `probeVideo` warming), real-time HLS/DASH/MP4 sniffing (with child-playlist deduplication and direct-stream routing without redundant format pickers), and optional deep page hooks — running locally at low resource cost while remaining protocol-compatible with the original Chrome Web Store Prism extension (`mmcdeiglkbfbicdjboocmhehodogilfl`).

## Operating Context

- Extension surfaces in scope: the toolbar Popup (compact popover), the full-tab Options page, and the on-page floating video download button injected over HTML5 video elements.
- Used repeatedly during everyday browsing across both bright daylight and low-light rooms; the extension automatically follows the browser/OS light and dark appearance setting (`prefers-color-scheme`).
- Core workflow is rapid, repeat utility operation: glance at connection state and detected media, scan title + resolution + codec + estimated size, pick a format, click Download in one action, or toggle capture/site-exclusion/extensive-hooks/compact-view, search/filter media, batch-capture page links/images/videos, or configure rules in Options.

## Capabilities and Constraints

- Existing codebase: Rust/Tauri desktop application (`Prism Plus v1.4.3`) and TypeScript MV3 Chromium/Firefox extension (`esbuild`, CSS custom properties, `vitest`).
- All existing functionality must be preserved without regression: app connection status and version indicator, capture on/off toggle, per-site exclude toggle, extensive detection toggle, rescan, compact row toggle, on-demand search (`/` shortcut) and type filter (`All`, `Video`, `Audio`, `Stream`), clear all, hide item with undo toast, per-media quality/format `<select>`, single-click download dispatch, copy URL / item actions menu, batch page actions (`All links`, `All images`, `All videos`), `Open Prism Plus` and `Options` shortcuts, offline warning banner, floating video download overlay button, and Options configuration (server port, interception rules, excluded domains, file extensions, floating button behavior, extensive hooks).
- Must stay lightweight, responsive, and compatible with the original Prism Chrome Web Store extension ID (`mmcdeiglkbfbicdjboocmhehodogilfl`).
- MV3 extension CSP restricts remote script/stylesheet dependencies; extension UI assets and fonts must run reliably offline from the local bundle or local system stacks.

## Brand Commitments

- Name: **Prism Plus**, anchored by the existing geometric prism outline mark in `extension/src/shared/icons.ts` and desktop app icon.
- Voice: Concise, technical, matter-of-fact utility copy — no marketing hype, no decorative emoji labels, no filler text.

## Evidence on Hand

- Working extension source in `extension/src/` (`popup/`, `options/`, `content/`, `shared/`), interactive demo fixture (`popup.html?demo=1`), and automated unit test suite (`115` passing Vitest tests across `12` files).
- No marketing testimonials, customer quotes, pricing, or external benchmarks exist; future work must not fabricate them.

## Product Principles

- Effortless glanceable readability: titles, format specs, file sizes, hostnames, and status must read cleanly in both light and dark modes without glare or visual fatigue.
- Single-step operational velocity: the primary path (verify format -> trigger download) stays immediate, calm, and unmistakable.
- Progressive depth over permanent clutter: routine triage stays quiet while power controls (search, filters, extensive hooks, site rules, batch extraction) remain one click or keystroke away.
- Zero regressions, low overhead: visual clarity never trades away speed, responsiveness, or compatibility with the desktop app.

## Accessibility & Inclusion

- Automatic Light and Dark appearance matching the browser/OS (`prefers-color-scheme`), calibrated for glare-free reading comfort in both modes (specifically avoiding harsh stark-white slabs against pitch-black backgrounds or dim low-contrast metadata).
- High-legibility text hierarchy (`>= 4.5:1` contrast for all body copy, labels, and secondary metadata such as codecs/sizes/domains), clear visible focus indicators, and full keyboard operability (including `/` search focus and `Escape` dismissal).
