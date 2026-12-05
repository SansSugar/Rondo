<div align="center">

<img src="public/rondo-icon.png" width="96" height="96" alt="Rondo Logo" />

# Rondo

**A Pure, Tactile Local Lossless Music Player for Windows**

Built with **Rust · Tauri v2 · React · miniaudio**, combining an audiophile-grade audio engine, quartz glassmorphism aesthetics, and amphibious desktop/taskbar lyrics.

[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](./LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20(x64)-0078D6.svg)](#download--installation)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-FFC131.svg)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584.svg)](https://www.rust-lang.org/)

[简体中文](./README.md) | **English**

</div>

> [!NOTE]
> **Hero Screenshot (Placeholder)**  
> Add a high-resolution overview screenshot of the Rondo main window here (e.g., light/dark showcase at 16:9). Save it to `assets/screenshots/hero.png` and replace this note with:  
> `![Rondo Main Window](./assets/screenshots/hero.png)`

<!-- Uncomment after adding your hero screenshot and remove the NOTE block above -->
<!--
<div align="center">
  <img src="./assets/screenshots/hero.png" alt="Rondo Main Window" width="920" />
</div>
-->

## ✨ Key Features

### 🎵 Audiophile Audio Engine & DSP
- **Zero External Audio DLLs**: Statically compiled C99 `miniaudio` and `stb_vorbis` with native playback for **FLAC, WAV, MP3, and OGG**.
- **Native `.cue` Sheet Splitting**: Automatically parses `.cue` sheets into virtual tracks without splitting your lossless album files.
- **Flexible Windows Audio Backends**: Supports **WASAPI (Exclusive & Shared)**, DirectSound, and WinMM with hot-swappable output devices and configurable buffer latency.
- **Built-in DSP Pipeline**: Audio-thread **10-Band Biquad Peaking EQ** (31.25 Hz – 16 kHz), dynamic **ReplayGain** loudness normalization, dual-slot **Gapless Playback**, and frame-accurate **A-B Repeat**.

### 🎨 Quartz Glassmorphism & Immersive Stage
- **3D Parallax Vinyl Turntable**: Procedural 3× anisotropic vinyl surface and 4× cylindrical tonearm tracking, smoothly morphing between **Sleeve** and **Vinyl** modes.
- **Adaptive Ambient Bokeh & Themes**: Dual-track HSL dominant color extraction from album art with Light, Dark, and System themes.
- **60fps Acoustic Spectrum**: Real-time 1024-point FFT visualizer with Bar and Silk Wave modes, automatically suspending when minimized or hidden to the system tray for zero idle overhead.
- **Spring-Physics Lyrics Stage**: 9-line domino-cascade scrolling, mouse-wheel seeking, interlude breathing capsule, standard/bilingual/word-by-word LRC parsing, and live timing offset saving.
- **Customizable Control Island**: Long-press drag-to-reorder dock controls paired with an 80-bar acoustic waveform seek bar and A-B markers.

### 💬 Amphibious Desktop & Taskbar Lyrics
- **Seamless Mode Switching**: Automatically docks into available **Windows Taskbar** space (supporting horizontal/vertical taskbars and light/dark adaptation) or floats freely as **Desktop Lyrics**.
- **Floating Control Capsule**: Dedicated 7-button toolbar with click-through lock, automatic hide in fullscreen apps, and independent font sizing.

### 📚 Local Library & Deep Windows Integration
- **Fast Local Library**: Bundled SQLite3 (`rusqlite`) database with multi-threaded folder scanning and incremental startup sync. Includes All Tracks, Favorites, Recently Played, custom playlists, and UTF-8 **M3U8** import/export.
- **Metadata & Online Matching**: Lossless tag and embedded cover art read/write via `lofty`, plus online lyrics and cover lookup (NetEase Cloud Music & QQ Music).
- **Native Windows Experience**:
  - Windows Taskbar progress indicator (`ITaskbarList3`) and **SMTC** (System Media Transport Controls) with cover thumbnails and timeline sync
  - Native global hotkeys (`RegisterHotKey`) and data-directory-isolated single-instance coordination
  - Non-elevated HKCU audio file associations with automatic path-drift repair
  - Full-stack i18n (**Simplified Chinese** & **English** built in; add new languages by dropping a JSON file into `src/locales/`)

## 📸 Screenshots

> [!NOTE]
> **Screenshot Placeholders (To Be Added)**  
> Place your screenshots or GIFs (PNG / WebP / GIF) under `assets/screenshots/` and replace the placeholders below.

| View | Description | Preview |
| :--- | :--- | :--- |
| **Main Stage & Turntable** | Sleeve/vinyl deck, 60fps spectrum, and scrolling lyrics | *Pending: `assets/screenshots/stage.png`* |
| **Taskbar & Desktop Lyrics** | Taskbar-docked lyrics and floating 7-button toolbar capsule | *Pending: `assets/screenshots/lyric.png`* |
| **Library & 10-Band EQ** | Local library search, playlists, and acoustic EQ panel | *Pending: `assets/screenshots/library-eq.png`* |
| **Settings & Dark Mode** | Five-tab settings center, audio backends, and dark theme | *Pending: `assets/screenshots/settings-dark.png`* |

## 📦 Download & Installation

Download the latest release from [**GitHub Releases**](https://github.com/SansSugar/Rondo/releases). Rondo ships in two Windows distributions, both supporting built-in update checks with SHA-256 verification:

| Edition | Filename | Highlights & Data Location |
| :--- | :--- | :--- |
| **Installer (Recommended)** | `Rondo_<version>_x64-setup.exe` | Custom NSIS wizard, automatic WebView2 setup, stores library & config in Windows `AppData`. |
| **Portable** | `Rondo_<version>_x64-portable.zip` | Unzip and run (includes `.portable` marker); keeps library, config, and cache inside `./data/`. |

**System Requirements**: Windows 10 / 11 (x64) with Microsoft Edge WebView2 Runtime (pre-installed on Windows 11; handled automatically by the installer, with an official download prompt on portable builds if missing).

## 🛠️ Tech Stack & Project Structure

| Layer | Technologies |
| :--- | :--- |
| **App Framework** | Rust (Edition 2021) · Tauri v2 · `windows-rs` |
| **Audio & DSP** | `miniaudio` (C99) · `stb_vorbis` · Biquad 10-Band EQ · 1024-pt FFT |
| **Library & Metadata** | `rusqlite` (Bundled SQLite3) · `lofty` · CUE / LRC / M3U8 |
| **Frontend & Motion** | React 18 · TypeScript · Vite 6 · Tailwind CSS 3.4 · Framer Motion · Zustand |

<details>
<summary>Expand project directory structure</summary>

```text
Rondo/
├── public/                 # Static frontend assets (app icon, favicon)
├── scripts/                # Dual-track release packaging script (build-release.ps1)
├── vendor/                 # Statically inlined C audio engine (miniaudio.h, stb_vorbis.c)
├── src-tauri/              # Rust + Tauri v2 backend
│   ├── nsis/               # Custom NSIS installer template, locales, and uninstall hooks
│   ├── capabilities/       # Tauri v2 least-privilege window capabilities
│   └── src/
│       ├── audio/          # Audio engine, FFI, device management, DSP, and FFT spectrum
│       ├── library/        # SQLite DB, scanner, metadata, CUE, lyrics, online match, playlists
│       ├── ipc/            # IPC commands, 60fps stream dispatcher, amphibious lyric manager
│       └── *.rs            # Dual-track paths, config, hotkeys, file associations, i18n, updater, Windows integration
└── src/                    # React + TypeScript frontend
    ├── i18n/ & locales/    # Declarative i18n engine and extensible JSON locale packs
    ├── windows/            # Main, Desktop/Taskbar Lyric, and Floating Toolbar windows
    ├── components/         # Stage, Control Island, modal panels, and Quartz UI primitives
    ├── stores/             # Zustand state stores
    ├── utils/              # Color extraction, cover cache, vinyl textures, lyric wrap, theming
    └── types/              # Shared TypeScript definitions
```

</details>

## 💻 Development & Build

### Prerequisites
- **Node.js** (LTS recommended)
- **Rust toolchain** (Windows MSVC target)
- **PowerShell 7 (`pwsh`)** (required for `npm run build:release`)

### Commands

```pwsh
# 1. Install frontend dependencies
npm install

# 2. Start development server (HMR + WebView2 CDP on port 9888)
npm run tauri dev

# 3. Type-check frontend and Rust backend
npx tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml

# 4. Build standalone executable (without installer bundle)
npm run build:app

# 5. Build dual-track release artifacts (NSIS setup.exe + portable.zip in release/)
npm run build:release
```

## 🙏 Acknowledgments

Rondo is built on top of these open-source projects:

- [miniaudio](https://github.com/mackron/miniaudio) · [stb_vorbis](https://github.com/nothings/stb) — High-performance single-header audio engine and OGG decoder
- [lofty](https://github.com/Serial-ATA/lofty-rs) — Audio metadata and embedded cover library for Rust
- [rusqlite](https://github.com/rusqlite/rusqlite) & SQLite — Embedded local music library storage
- [Tauri](https://github.com/tauri-apps/tauri) — Lightweight desktop application framework
- [React](https://github.com/facebook/react) · [Framer Motion](https://github.com/motiondivision/motion) · [Lucide Icons](https://github.com/lucide-icons/lucide) · [Inter](https://github.com/rsms/inter) & Noto Serif SC

## License

This project is licensed under the **GNU General Public License v3.0 (GPL-3.0-or-later)**.

You are free to run, study, modify, and redistribute this software under the terms of the GNU GPL v3.0; any publicly distributed derivative works must also be released under the same license with attribution preserved. See the [LICENSE](./LICENSE) file for the full text.
