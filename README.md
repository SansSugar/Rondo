<div align="center">

<img src="public/rondo-icon.png" width="96" height="96" alt="Rondo Logo" />

# Rondo

**简洁纯粹的 Windows 本地无损音乐播放器**

基于 **Rust · Tauri v2 · React · miniaudio** 构建，融合发烧级音频引擎、石英毛玻璃视觉美学与桌面/任务栏双栖歌词体验。

[![License: GPL-3.0-or-later](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](./LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20(x64)-0078D6.svg)](#下载与安装)
[![Tauri v2](https://img.shields.io/badge/Tauri-v2-FFC131.svg)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2021-DEA584.svg)](https://www.rust-lang.org/)

**简体中文** | [English](./README.en.md)

</div>

> [!NOTE]
> **主界面展示图（待补充）**  
> 建议在此处放置一张 Rondo 主播放窗口的高清全景截图（如 16:9 亮色/暗色主题效果图），例如保存至 `assets/screenshots/hero.png` 后替换为：  
> `![Rondo Main Window](./assets/screenshots/hero.png)`

<!-- 后续补图后可取消下方注释并移除上方 NOTE 提示块 -->
<!--
<div align="center">
  <img src="./assets/screenshots/hero.png" alt="Rondo 主界面" width="920" />
</div>
-->

## ✨ 核心特性

### 🎵 发烧级音频内核与 DSP
- **零外部 DLL 音频引擎**：静态内联编译 C99 `miniaudio` 与 `stb_vorbis`，原生支持 **FLAC / WAV / MP3 / OGG** 播放。
- **原生 `.cue` 分轨支持**：自动解析 `.cue` 分轨文件并生成虚拟单曲，无须手动切割整轨无损专辑。
- **多后端输出与设备热切换**：支持 **WASAPI（独占 / 共享）**、DirectSound、WinMM 音频后端，可自由切换输出设备并调节缓冲区延迟。
- **专业音频 DSP**：内置纯音频线程级 **10 段 Biquad Peaking EQ**（31.25 Hz – 16 kHz）、**ReplayGain** 动态响度均衡、双槽位**无缝切歌（Gapless）**以及精确帧级 **A-B 区间循环**。

### 🎨 石英材质美学与沉浸舞台
- **3D 视差磁浮黑胶唱机**：程序化 3× 各向异性黑胶纹理与 4× 金属唱臂循迹动画，支持**封套 / 裸盘**双形态平滑切换。
- **动态氛围散景与双主题**：自动提取专辑封面主色生成双轨 HSL 散景与强调色，支持浅色、深色与跟随系统主题。
- **60fps 双态声学频谱台**：实时 1024 点 FFT 频谱可视化（柱状 / 丝绸波双形态）；窗口最小化或隐藏至系统托盘时自动休眠，零后台渲染开销。
- **弹簧歌词舞台**：9 行多米诺级联弹簧滚动、滚轮寻轨、间奏呼吸胶囊；支持标准、双语与逐字 LRC 歌词解析，以及歌词时序微调落盘。
- **可定制底部控制岛**：支持长按拖拽重排功能按键、80 柱声波包络进度条与 A-B 循环锚点。

### 💬 桌面 / 任务栏双栖歌词
- **双模式无缝衔接**：支持**任务栏磁吸歌词**（智能空槽探测、横/竖任务栏布局与明暗主题自适应）与**桌面悬浮歌词**自由切换。
- **独立悬浮控制胶囊**：7 键对称工具栏，支持锁定点击穿透、全屏应用自动隐藏以及独立字号调节。

### 📚 本地曲库与 Windows 深度集成
- **轻量高速本地曲库**：基于静态内联 SQLite3（`rusqlite`）的多线程并发扫描，支持启动增量同步；涵盖全部乐曲、收藏、最近播放与自建歌单，支持标准 UTF-8 **M3U8** 歌单导入导出。
- **标签编辑与在线词封匹配**：基于 `lofty` 的音频元数据与内嵌封面读写，内置网易云音乐与 QQ 音乐歌词/封面在线检索匹配。
- **Windows 原生体验**：
  - 任务栏图标进度条（`ITaskbarList3`）与 **SMTC** 系统媒体控制（同步封面缩略图与播放时间轴）
  - 原生全局热键（`RegisterHotKey`）与单实例协同
  - 免管理员提权的 HKCU 音频文件关联注册与路径漂移自修复
  - 全栈多语言支持（内置**简体中文**与 **English**，在 `src/locales/` 新增 JSON 文件即可热扩展新语言）

## 📸 界面预览

> [!NOTE]
> **功能截图占位（待补充）**  
> 以下展示位已预留，后续可将对应截图或动图（PNG / WebP / GIF）放入 `assets/screenshots/` 目录并替换对应路径。

| 场景 | 说明 | 预览图 |
| :--- | :--- | :--- |
| **主舞台与黑胶唱机** | 封套 / 裸盘切换、频谱台与滚动歌词舞台 | *待补充：`assets/screenshots/stage.png`* |
| **任务栏 / 桌面双栖歌词** | 任务栏磁吸歌词与独立悬浮工具栏胶囊 | *待补充：`assets/screenshots/lyric.png`* |
| **音乐馆与 10 段均衡器** | 本地曲库检索、歌单管理与声学塑形面板 | *待补充：`assets/screenshots/library-eq.png`* |
| **设置中心与暗色主题** | 五维设置中心、音频后端与深色模式效果 | *待补充：`assets/screenshots/settings-dark.png`* |

## 📦 下载与安装

前往 [**GitHub Releases**](https://github.com/SansSugar/Rondo/releases) 下载最新正式版本。Rondo 提供双轨分发包，均内置应用内版本检测与 SHA-256 校验自动更新：

| 分发版本 | 文件名示例 | 适用场景与数据目录 |
| :--- | :--- | :--- |
| **安装版（推荐）** | `Rondo_<version>_x64-setup.exe` | 标准 NSIS 图形安装向导，自动配置 WebView2 运行环境，数据与配置存放于系统 `AppData` 目录。 |
| **便携版（免安装）** | `Rondo_<version>_x64-portable.zip` | 解压即用，内含 `.portable` 标记文件；曲库、配置与缓存全部保存在同级 `./data/` 目录，适合随身携带与备份。 |

**系统要求**：Windows 10 / 11（64 位），需已安装 Microsoft Edge WebView2 Runtime（Windows 11 默认内置；安装版会自动引导安装，便携版缺失时将提示官方下载入口）。

## 🛠️ 技术栈与工程结构

| 层级 | 核心技术 |
| :--- | :--- |
| **应用框架** | Rust (Edition 2021) · Tauri v2 · `windows-rs` |
| **音频与 DSP** | `miniaudio` (C99) · `stb_vorbis` · Biquad 10-Band EQ · 1024-pt FFT |
| **曲库与元数据** | `rusqlite` (Bundled SQLite3) · `lofty` · CUE / LRC / M3U8 |
| **前端与动效** | React 18 · TypeScript · Vite 6 · Tailwind CSS 3.4 · Framer Motion · Zustand |

<details>
<summary>展开查看主要目录结构</summary>

```text
Rondo/
├── public/                 # 前端静态资源（应用图标等）
├── scripts/                # 双轨发布打包脚本（build-release.ps1）
├── vendor/                 # 静态内联 C 音频引擎（miniaudio.h, stb_vorbis.c）
├── src-tauri/              # Rust + Tauri v2 后端工程
│   ├── nsis/               # NSIS 安装器定制模板、多语言词表与卸载钩子
│   ├── capabilities/       # Tauri v2 窗口最小权限声明
│   └── src/
│       ├── audio/          # 音频内核、FFI、设备管理、DSP 与 FFT 频谱
│       ├── library/        # SQLite 曲库、扫描器、标签、CUE、歌词、在线匹配与歌单
│       ├── ipc/            # IPC 指令、60fps 实时推流与双栖歌词窗口调度
│       └── *.rs            # 路径双轨解析、配置、热键、文件关联、多语言、更新器与 Windows 集成
└── src/                    # React + TypeScript 前端工程
    ├── i18n/ & locales/    # 声明式多语言引擎与可热扩展 JSON 语言包
    ├── windows/            # 主窗口、双栖歌词窗口、悬浮工具栏窗口
    ├── components/         # 主舞台、控制岛、中央模态面板与石英通用组件
    ├── stores/             # Zustand 状态管理
    ├── utils/              # 封面取色、缓存、黑胶纹理、歌词折行与主题工具
    └── types/              # TypeScript 类型定义
```

</details>

## 💻 本地开发与构建

### 环境依赖
- **Node.js**（推荐 LTS 版本）
- **Rust 工具链**（Windows MSVC 目标）
- **PowerShell 7 (`pwsh`)**（仅在执行双轨正式打包脚本时需要）

### 常用指令

```pwsh
# 1. 安装前端依赖
npm install

# 2. 启动开发模式（支持热重载与 WebView2 CDP 端口 9888 调试）
npm run tauri dev

# 3. 前端类型检查与 Rust 后端检查
npx tsc --noEmit
cargo check --manifest-path src-tauri/Cargo.toml

# 4. 仅构建单可执行文件（不生成安装包）
npm run build:app

# 5. 双轨正式分发打包（产出 NSIS 安装包与便携版 zip 至 release/ 目录）
npm run build:release
```

## 🙏 致谢

Rondo 的构建离不开以下优秀的开源项目：

- [miniaudio](https://github.com/mackron/miniaudio) · [stb_vorbis](https://github.com/nothings/stb) — 高性能单头文件音频引擎与 OGG 解码器
- [lofty](https://github.com/Serial-ATA/lofty-rs) — Rust 音频元数据与封面读写库
- [rusqlite](https://github.com/rusqlite/rusqlite) & SQLite — 嵌入式本地曲库存储
- [Tauri](https://github.com/tauri-apps/tauri) — 轻量级 Rust 桌面应用框架
- [React](https://github.com/facebook/react) · [Framer Motion](https://github.com/motiondivision/motion) · [Lucide Icons](https://github.com/lucide-icons/lucide) · [Inter](https://github.com/rsms/inter) & Noto Serif SC

## License

本项目采用 **GNU General Public License v3.0（GPL-3.0-or-later）** 协议开源。

你可以自由运行、学习、修改并重新分发本软件；若公开发布修改后的衍生版本，须同样遵循 GNU GPL v3.0 协议开放源代码并保留原作者署名与许可声明。完整协议条款请参阅 [LICENSE](./LICENSE) 文件。
