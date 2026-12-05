<div align="center">

<img src="public/rondo-icon.png" width="88" height="88" alt="Rondo" />

# Rondo

A local lossless music player for Windows.

[![License](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20x64-0078D6.svg)](#download--installation)

[Download](#download--installation) · [Features](#features) · [Building from Source](#building-from-source) · [简体中文](./README.md) | **English**

</div>

<!-- Replace with main window screenshot, e.g.: <img src="./assets/screenshots/main.png" alt="Rondo Main Window" width="900" /> -->
<p align="center"><em>(Main window screenshot to be added)</em></p>

Rondo is a desktop music player built for local audio libraries on Windows. It supports common lossless and lossy formats along with `.cue` sheets, taskbar and desktop lyrics, a 10-band equalizer, and local library management. All data and settings stay on your machine, available as both an installer and a portable zip.

## Download & Installation

Download the latest build from [Releases](https://github.com/SansSugar/Rondo/releases). Both editions include built-in update checks and in-app updates:

- **Installer** (`Rondo_<version>_x64-setup.exe`): Standard Windows setup wizard; stores library data and settings in `AppData`.
- **Portable** (`Rondo_<version>_x64-portable.zip`): Extract and run; stores library data, settings, and cache in a local `data/` folder next to the executable.

**Requirements**: Windows 10 / 11 (64-bit) with Microsoft Edge WebView2 Runtime (pre-installed on Windows 11; handled automatically by the installer, or prompted if missing on portable builds).

## Features

### Playback & Audio
- Supports `FLAC`, `WAV`, `MP3`, and `OGG`, with native `.cue` sheet parsing for single-file albums.
- Supports WASAPI (Exclusive / Shared), DirectSound, and WinMM backends with selectable output devices and buffer latency.
- Built-in 10-band equalizer, ReplayGain loudness normalization, gapless playback, and section loop.

### Interface & Lyrics
- Switch between vinyl turntable and album sleeve views; background tones adapt to album artwork, with Light, Dark, and System themes.
- Real-time audio spectrum with Bar and Wave styles; rendering pauses automatically when minimized or hidden to the tray.
- Supports standard, bilingual, and word-by-word LRC lyrics, mouse-wheel lyric seeking, and saving manual timing offsets.
- Long-press to reorder bottom control bar buttons; waveform seek bar with section loop markers.

### Taskbar & Desktop Lyrics
- **Taskbar mode**: Docks into available space on the Windows taskbar, adapting to horizontal/vertical layouts and light/dark themes.
- **Desktop mode**: Floats freely anywhere on screen and switches back to taskbar mode at any time.
- Hovering reveals a floating toolbar for playback controls, click-through lock, auto-hide in fullscreen apps, and font size adjustments.

<!-- Add feature screenshots here (e.g. taskbar lyrics, library, equalizer) under assets/screenshots/ -->
<p align="center"><em>(Taskbar lyrics / Library / Equalizer screenshots to be added)</em></p>

### Library & Windows Integration
- Scans local folders with incremental sync on startup; includes All Tracks, Favorites, Recently Played, and custom playlists.
- Edit audio tags and embedded artwork, search online for lyrics and covers (NetEase Cloud Music & QQ Music), and import/export UTF-8 M3U8 playlists.
- Integrates with Windows taskbar progress, System Media Transport Controls (SMTC), global hotkeys, audio file associations, and English / Simplified Chinese UI switching.

## Building from Source

Requires **Node.js** (LTS) and **Rust** (Windows MSVC toolchain). **PowerShell 7 (`pwsh`)** is also required to run the dual-track release packaging script.

```pwsh
# Install dependencies
npm install

# Run in development mode
npm run tauri dev

# Build standalone executable (without installer)
npm run build:app

# Build installer and portable zip (output to release/)
npm run build:release
```

## Acknowledgments

Built with [miniaudio](https://github.com/mackron/miniaudio), [stb_vorbis](https://github.com/nothings/stb), [lofty](https://github.com/Serial-ATA/lofty-rs), [rusqlite](https://github.com/rusqlite/rusqlite), [Tauri](https://github.com/tauri-apps/tauri), [React](https://github.com/facebook/react), [Framer Motion](https://github.com/motiondivision/motion), and [Lucide](https://github.com/lucide-icons/lucide).

## License

This project is open-sourced under the GNU GPL v3.0 license. See [LICENSE](./LICENSE) for the full text.
