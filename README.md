<p align="center">
  <img src="assets/brand/png/app-icon-256.png" width="120" alt="Prism Plus">
</p>

<h1 align="center">Prism Plus</h1>

<p align="center">
  <b>One beam. Many rays. Supercharged.</b><br>
  An enhanced open-source fork of <a href="https://github.com/FortoGraphy/prism-download-manager">Prism Download Manager</a> with zero-temp live HLS remuxing, universal media detection, an upgraded browser extension, and faster streaming downloads.
</p>

<p align="center">
  <a href="https://github.com/itzenzy2/prism-plus/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/itzenzy2/prism-plus?style=flat-square&color=38a8cc"></a>
  <a href="https://github.com/itzenzy2/prism-plus/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/itzenzy2/prism-plus/total?style=flat-square&color=0e6d8f"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-2ecc71?style=flat-square"></a>
  <img alt="Platforms" src="https://img.shields.io/badge/Windows%20·%20macOS%20·%20Linux-555?style=flat-square">
</p>

<p align="center">
  <a href="https://github.com/itzenzy2/prism-plus/releases/latest"><b>Download v1.4.4</b></a> ·
  <a href="#browser-extension"><b>Browser Extension</b></a> ·
  <a href="#whats-new-in-prism-plus"><b>What's New</b></a> ·
  <a href="#build-from-source"><b>Build from Source</b></a> ·
  <a href="docs/guide/agents-and-command-line.md"><b>AI Agents &amp; CLI</b></a>
</p>

---

**Prism Plus** builds on top of [Prism Download Manager](https://github.com/FortoGraphy/prism-download-manager) by Jan Sechovec and contributors. It keeps Prism's fast Rust multi-connection engine (up to 32 parallel connections, crash-safe resume, HTTP/FTP/HLS/DASH/BitTorrent, AI model downloads, MCP server & CLI) while solving major real-world streaming, capture, and browser-extension pain points.

Free, open source, no ads, no accounts, no telemetry.

## What's New in Prism Plus

### Engine & Media Pipeline
- **Zero-temp live HLS pipe remuxing** — streams HLS segments directly into `ffmpeg` without writing gigabytes of temporary segment files to your SSD, drastically speeding up large HLS downloads and saving disk space.
- **Fast YouTube & yt-dlp downloads** — single-probe backend metadata caching with instant `VideoWindow` loading when clicking a format from the browser extension (no double-loading or quality resets).
- **Live stream recording, paired video+audio muxing & audio-only HLS/DASH** — record active live HLS streams, automatically pair separate video + audio streams (including DASH/HLS renditions), and extract audio-only tracks directly.
- **Smarter host throttling & Seedr/single-stream handling** — persistent per-host connection limits (`HostLimits`) that survive restarts, HTTP/1.1 connection tuning, session cookie jar + browser address refresh, and an in-app HTTP log ring buffer.
- **Expanded download & torrent controls** — per-torrent file selection/options, "When done" actions, resizable/draggable mini window, startup launch fix, and disabled upstream auto-updater so your Prism Plus build is never overwritten.

### Prism Plus Browser Extension (Chromium & Firefox)
- **Universal pre-play media detection** — combines network interception, main-world XHR/fetch/MediaSource hooks, manifest parsing (HLS/DASH), and DOM video inspection to catch videos and every available quality/format + estimated file size across YouTube, Twitch (including browser-unlocked 1440p60 streams), and general video sites.
- **Unified popup & floating video button** — both surfaces share the same probed track list and quality selector, with instant one-click handoff into Prism Plus.
- **Opt-in MSE stream recorder & bulk download mode** — capture MSE-only streams directly from the page, filter/sort detected media, and batch-queue multiple streams at once.
- **Redesigned Day/Night Bridge Chart UI** — compact 44px header command bar, dark & light themes, compact density mode, smart filename templates, and full backwards compatibility with the original Prism Chrome Web Store extension.

## Download

Grab the latest Windows installer and browser extension packages from **[Releases](https://github.com/itzenzy2/prism-plus/releases/latest)**:

| Component | Release Asset | Notes |
|---|---|---|
| **Windows Desktop App** (x64) | `Prism Plus_1.4.4_x64-setup.exe` | NSIS installer (Windows 10/11, no admin rights needed) |
| **Chromium Extension** | `prism-chromium.zip` | Chrome, Edge, Brave, Opera, Vivaldi |
| **Firefox Extension** | `prism-firefox.zip` | Firefox MV3 build |

> **First start on Windows:** The installer is not signed with a paid code-signing certificate. If SmartScreen appears, click **More info → Run anyway**.

## Browser Extension

Because the Chrome Web Store restricts extensions that download YouTube videos, the **Prism Plus** extension is distributed directly via GitHub Releases as an unpacked package (and the desktop app also remains compatible with the upstream [Prism Chrome Web Store extension](https://chromewebstore.google.com/detail/prism-download-manager/mmcdeiglkbfbicdjboocmhehodogilfl)).

### Installing `prism-chromium.zip` (Chrome / Edge / Brave / Vivaldi)
1. Download `prism-chromium.zip` from the [latest release](https://github.com/itzenzy2/prism-plus/releases/latest) and extract it to a permanent folder (for example, `C:\Tools\prism-plus-extension`).
2. Open `chrome://extensions` (or `edge://extensions`).
3. Enable **Developer mode** in the top-right corner.
4. Click **Load unpacked** and select the extracted folder.
5. Pin **Prism Plus** to the toolbar — the status dot turns green once the desktop app is running.

*(If you previously installed the original Prism extension, disable it so only one extension intercepts browser downloads.)*

## Core Prism Features

- **Dynamic segmentation** — splits files across up to 32 parallel connections and dynamically splits slow tails.
- **Straight to disk** — writes directly to the destination file (sparse on NTFS, pre-allocated on Linux) with no slow post-download assembly step.
- **Crash-safe resume** — checkpoints only after flushing to disk and validates `ETag` / `Last-Modified` with `If-Range`.
- **Every protocol** — HTTP(S), FTP/FTPS, HLS/DASH streams, BitTorrent/magnet links, and Hugging Face AI models with SHA-256 verification.
- **MCP server & CLI** — built-in Model Context Protocol server and CLI for AI agents and scripts ([guide](docs/guide/agents-and-command-line.md)).
- **Rust + Tauri 2** — small, fast, low-memory native desktop shell.

Deep dive: [ARCHITECTURE.md](ARCHITECTURE.md).

## Build from Source

```bash
git clone https://github.com/itzenzy2/prism-plus.git
cd prism-plus
npm ci --prefix app && npm ci --prefix extension
npm run build --prefix extension
cd app && npm run tauri:build
```

Prerequisites and platform notes: [BUILD.md](BUILD.md) (Windows, Linux) · [docs/BUILD_MACOS.md](docs/BUILD_MACOS.md) (macOS).

```text
crates/prism-engine       download engine: segmented HTTP/FTP, live HLS pipe, DASH, resume, host limits
crates/prism-core         app logic: manager, SQLite, queues, scheduler, grabber, browser IPC, HTTP log
crates/prism-video        yt-dlp / ffmpeg management, quality probing, paired muxing, live recording
crates/prism-torrent      BitTorrent / magnet support
crates/prism-native-host  browser ↔ app bridge (native messaging) and browser registration
crates/prism-testserver   configurable HTTP server for tests and benchmarks
app/                      React UI + Tauri 2 shell
extension/                Prism Plus MV3 extension (Chromium + Firefox)
```

## Credits & License

**Prism Plus** is a fork of [Prism Download Manager](https://github.com/FortoGraphy/prism-download-manager) (`Copyright (c) 2026 Jan Sechovec and Prism contributors`).

Licensed under the [MIT License](LICENSE). Bundled and downloaded components keep their own licenses — see [THIRD_PARTY.md](THIRD_PARTY.md).
