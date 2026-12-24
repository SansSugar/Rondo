<div align="center">

<img src="public/rondo-icon.png" width="88" height="88" alt="Rondo" />

# Rondo

A local lossless music player for Windows.

[![License](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20x64-0078D6.svg)](#download--installation)

[Download](#download--installation) · [Features](#features) · [Building from Source](#building-from-source) · [简体中文](./README.md) | **English**

</div>

<p align="center">
  <img src="./assets/screenshots/main.png" alt="Rondo Main Window" width="880" />
</p>

Rondo is a desktop music player built for local audio libraries on Windows. It supports common lossless and lossy formats along with `.cue` sheets, taskbar and desktop lyrics, a 10-band equalizer, and local library management. All data and settings stay on your machine, with both Standard and Portable modes built into a single installer.

## Download & Installation

Download the latest installer (`Rondo_<version>_x64-setup.exe`) from [Releases](https://github.com/SansSugar/Rondo/releases). You can choose either installation mode in the setup wizard, and both support built-in update checks and in-app upgrades:

- **Standard Install**: Regular Windows installation with Start Menu shortcuts and uninstaller; stores library data and settings in `AppData`.
- **Portable Install**: Stores all files, library data, settings, and cache inside a `data/` folder within the chosen directory without touching the system registry, making it easy to back up or move.

**Requirements**: Windows 10 / 11 (64-bit) with Microsoft Edge WebView2 Runtime (pre-installed on Windows 11; automatically configured by the installer on Windows 10, with a download prompt if missing at runtime).

## Features

### Playback & Audio
- Supports `FLAC`, `WAV`, `MP3`, and `OGG`, with native `.cue` sheet parsing for single-file albums.
- Supports WASAPI (Shared / Exclusive), DirectSound, and WinMM backends with selectable output devices and buffer latency.
- Built-in 10-band equalizer (with presets and clipping protection), ReplayGain loudness normalization, gapless playback, and section loop.

### Interface & Lyrics
- Switch between album sleeve and vinyl turntable views; background tones adapt dynamically to album artwork, with Light, Dark, and System themes.
- Real-time audio spectrum with Bar and Wave styles; rendering pauses automatically when minimized or hidden to the tray.
- Supports standard, bilingual, and word-by-word LRC lyrics, mouse-wheel lyric seeking, and saving manual timing offsets locally.
- Built-in lightweight offline models automatically identify non-lyric credits and analyze vocal activity, phrasing pauses, sustained notes, and singing cadence—giving standard LRC files expressive, vocal-synced word-level sweep and accurate intro/interlude/outro cues.
- Long-press to reorder bottom control bar buttons; waveform seek bar with section loop markers.

<p align="center">
  <img src="./assets/screenshots/main-dark.png" alt="Dark Theme & Vinyl Turntable" width="880" />
</p>

### Taskbar & Desktop Lyrics
- **Taskbar mode**: Automatically detects and docks into available space on the Windows taskbar, adapting to horizontal/vertical layouts and light/dark themes (falls back to desktop mode when taskbar auto-hide is enabled).
- **Desktop mode**: Floats freely anywhere on screen; drag directly out of the taskbar to switch to desktop mode, or drag back to snap onto the taskbar.
- Hovering reveals a floating toolbar for playback controls, click-through lock, always-on-top toggle, auto-hide in fullscreen apps, and separate font size controls for taskbar and desktop modes.

<p align="center">
  <img src="./assets/screenshots/taskbar-desktop-lyric.png" alt="Taskbar & Desktop Lyrics" width="880" />
</p>

### Library & Windows Integration
- Scans local folders with incremental sync on startup; includes All Tracks, Favorites, Queue, Recently Played, and custom playlists.
- Search online for lyrics and covers (NetEase Cloud Music & QQ Music), manually bind local lyrics or cover images (with optional auto-archiving to your music folder), and export custom playlists as UTF-8 M3U8 files.
- Integrates with Windows taskbar progress, System Media Transport Controls (SMTC), customizable window and global hotkeys, audio file associations, and English / Simplified Chinese UI switching.

<p align="center">
  <img src="./assets/screenshots/library.png" alt="Local Music Library" width="49%" /> <img src="./assets/screenshots/equalizer.png" alt="10-Band Equalizer" width="49%" />
</p>

## Building from Source

Requires **Node.js** (LTS) and **Rust** (Windows MSVC toolchain). **PowerShell 7 (`pwsh`)** is also required to run the release packaging script.

```pwsh
# Install dependencies
npm install

# Run in development mode
npm run tauri dev

# Build standalone executable (without installer)
npm run build:app

# Build the all-in-one installer (output to release/)
npm run build:release
```

## Acknowledgments

Built with [miniaudio](https://github.com/mackron/miniaudio), [stb_vorbis](https://github.com/nothings/stb), [lofty](https://github.com/Serial-ATA/lofty-rs), [rusqlite](https://github.com/rusqlite/rusqlite), [Tauri](https://github.com/tauri-apps/tauri), [React](https://github.com/facebook/react), [Framer Motion](https://github.com/motiondivision/motion), and [Lucide](https://github.com/lucide-icons/lucide).

## License

This project is open-sourced under the GNU GPL v3.0 license. See [LICENSE](./LICENSE) for the full text.

Album artwork and lyrics shown in the screenshots belong to their respective copyright holders and are used solely to demonstrate the player interface. If you believe any content infringes your rights, please contact us via Issues or email for removal.
