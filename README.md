<div align="center">

<img src="public/rondo-icon.png" width="88" height="88" alt="Rondo" />

# Rondo

适用于 Windows 的本地无损音乐播放器。

[![License](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20x64-0078D6.svg)](#下载与安装)

[下载与安装](#下载与安装) · [功能](#功能) · [从源码构建](#从源码构建) · **简体中文** | [English](./README.en.md)

</div>

<!-- 在此处替换为主界面截图，例如：<img src="./assets/screenshots/main.png" alt="Rondo 主界面" width="900" /> -->
<p align="center"><em>（主界面截图待补充）</em></p>

Rondo 是一款面向本地音乐收藏的 Windows 桌面播放器，支持常见无损与有损格式以及 `.cue` 分轨，提供任务栏 / 桌面双模式歌词、10 段均衡器与本地曲库管理。所有曲库数据和设置均保存在本地，提供安装版和免安装便携版。

## 下载与安装

前往 [Releases](https://github.com/SansSugar/Rondo/releases) 下载最新版本，两个版本均支持应用内检查更新与自动升级：

- **安装版**（`Rondo_<version>_x64-setup.exe`）：常规 Windows 安装向导，曲库和配置保存在系统 `AppData` 目录。
- **便携版**（`Rondo_<version>_x64-portable.zip`）：解压即用，曲库、配置与缓存统一存放在程序同级的 `data/` 目录，便于备份或随身携带。

**系统要求**：Windows 10 / 11（64 位），需要 Microsoft Edge WebView2 Runtime。Windows 11 默认已包含；Windows 10 使用安装版时会自动配置，便携版在缺少运行环境时会给出官方下载提示。

## 功能

### 播放与音频
- 支持 `FLAC`、`WAV`、`MP3`、`OGG` 格式，原生解析 `.cue` 分轨文件，无需手动切分整轨专辑。
- 支持 WASAPI（独占 / 共享）、DirectSound 和 WinMM 音频后端，可在设置中切换输出设备并调整缓冲延迟。
- 内置 10 段均衡器、ReplayGain 响度均衡、无缝切歌与 A-B 区间循环。

### 界面与歌词
- 支持黑胶唱片与专辑封套两种主视图，背景色调随封面主色变化，支持浅色、深色和跟随系统主题。
- 实时音频频谱提供柱状与波纹两种样式；窗口最小化或隐藏至托盘时自动停止渲染，降低后台占用。
- 支持标准、双语及逐字 LRC 歌词，支持滚轮滚动歌词定位进度，以及微调歌词时间偏移并保存到本地。
- 底部控制栏支持长按拖拽调整按钮顺序，进度条支持波形预览与 A-B 区间标记。

### 任务栏与桌面歌词
- **任务栏模式**：自动贴合到 Windows 任务栏空闲位置显示，适配横 / 竖向任务栏和系统明暗外观。
- **桌面模式**：自由拖拽悬浮在桌面任意位置，可随时与任务栏模式互切。
- 鼠标悬停时显示独立控制栏，支持播放控制、锁定点击穿透、全屏应用自动隐藏和独立字号调节。

<!-- 在此处补充功能截图（如任务栏歌词、音乐库、均衡器等），建议放入 assets/screenshots/ 目录 -->
<p align="center"><em>（任务栏歌词 / 音乐库 / 均衡器截图待补充）</em></p>

### 本地曲库与系统集成
- 添加本地文件夹即可自动扫描入库，启动时增量同步文件变动；提供全部歌曲、收藏、最近播放与自定义歌单视图。
- 支持编辑音频标签与内嵌封面，支持在线搜索匹配网易云音乐与 QQ 音乐的歌词和封面，支持导入导出 UTF-8 格式的 M3U8 歌单。
- 支持 Windows 任务栏图标播放进度、系统媒体控制（SMTC）、全局快捷键、音频文件关联以及简体中文 / English 界面切换。

## 从源码构建

需要本地安装 **Node.js**（LTS）、**Rust**（Windows MSVC 工具链）；如需打包双轨发布文件，还需 **PowerShell 7 (`pwsh`)**。

```pwsh
# 安装依赖
npm install

# 启动开发环境
npm run tauri dev

# 构建可执行文件（不生成安装包）
npm run build:app

# 打包安装版与便携版（输出至 release/ 目录）
npm run build:release
```

## 致谢

本项目使用了 [miniaudio](https://github.com/mackron/miniaudio)、[stb_vorbis](https://github.com/nothings/stb)、[lofty](https://github.com/Serial-ATA/lofty-rs)、[rusqlite](https://github.com/rusqlite/rusqlite)、[Tauri](https://github.com/tauri-apps/tauri)、[React](https://github.com/facebook/react)、[Framer Motion](https://github.com/motiondivision/motion) 和 [Lucide](https://github.com/lucide-icons/lucide) 等开源项目。

## License

本项目采用 GNU GPL v3.0 协议开源，完整许可条款请参阅 [LICENSE](./LICENSE) 文件。
