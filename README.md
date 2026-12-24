<div align="center">

<img src="public/rondo-icon.png" width="88" height="88" alt="Rondo" />

# Rondo

适用于 Windows 的本地无损音乐播放器。

[![License](https://img.shields.io/badge/License-GPL--3.0--or--later-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%20%2F%2011%20x64-0078D6.svg)](#下载与安装)

[下载与安装](#下载与安装) · [功能](#功能) · [从源码构建](#从源码构建) · **简体中文** | [English](./README.en.md)

</div>

<p align="center">
  <img src="./assets/screenshots/main.png" alt="Rondo 主界面" width="880" />
</p>

Rondo 是一款面向本地音乐收藏的 Windows 桌面播放器，支持常见无损与有损格式以及 `.cue` 分轨，提供任务栏 / 桌面双模式歌词、10 段均衡器与本地曲库管理。所有曲库数据和设置均保存在本地，安装程序内置标准安装与便携安装两种模式。

## 下载与安装

前往 [Releases](https://github.com/SansSugar/Rondo/releases) 下载最新版本安装程序（`Rondo_<version>_x64-setup.exe`），向导内可自由选择安装方式，两种模式均支持应用内检查更新与在线自动升级：

- **标准安装**：常规安装到电脑，创建开始菜单快捷方式与系统卸载项，曲库和配置保存在系统 `AppData` 目录。
- **便携安装**：所有文件、曲库、配置与缓存统一存放在所选文件夹内的 `data/` 目录，不写入系统注册表，便于备份或随身携带。

**系统要求**：Windows 10 / 11（64 位），需要 Microsoft Edge WebView2 Runtime。Windows 11 默认已包含；Windows 10 在安装过程中会自动配置，程序运行时若缺少环境也会给出官方下载提示。

## 功能

### 播放与音频
- 支持 `FLAC`、`WAV`、`MP3`、`OGG` 格式，原生解析 `.cue` 分轨文件，无需手动切分整轨专辑。
- 支持 WASAPI（共享 / 独占）、DirectSound 和 WinMM 音频后端，可在设置中切换输出设备并调整缓冲延迟。
- 内置 10 段均衡器（含多套预设与防破音保护）、ReplayGain 响度均衡、无缝切歌与区间循环。

### 界面与歌词
- 支持专辑封套与黑胶唱机两种主视图，背景色调随封面主色实时变化，支持浅色、深色和跟随系统主题。
- 实时音频频谱提供柱状与波纹两种样式；窗口最小化或隐藏至托盘时自动停止渲染，降低后台占用。
- 支持标准、双语及逐字 LRC 歌词，支持滚轮滚动歌词定位进度，以及微调歌词时间偏移并保存到本地。
- 内置轻量离线模型，自动识别歌词中的演职员等非演唱信息，并结合人声活跃度与演唱节奏分析每句的起止、换气停顿与拖音快唱，让普通 LRC 歌词也能呈现贴合实际演唱的拟真逐字进度与精准的前奏 / 间奏 / 尾奏提示。
- 底部控制栏支持长按拖拽调整按钮顺序，进度条支持声波包络预览与区间循环标记。

<p align="center">
  <img src="./assets/screenshots/main-dark.png" alt="深色主题与黑胶唱机" width="880" />
</p>

### 任务栏与桌面歌词
- **任务栏模式**：自动探测并贴合到 Windows 任务栏空闲位置显示，适配横 / 竖向任务栏和系统明暗外观；若系统开启了任务栏自动隐藏，将自动切换至桌面模式。
- **桌面模式**：自由拖拽悬浮在桌面任意位置，支持直接从任务栏拖出切至桌面模式，或拖回任务栏自动磁吸。
- 鼠标悬停时显示独立悬浮控制栏，支持播放控制、锁定点击穿透、桌面置顶、全屏应用自动隐藏，以及任务栏与桌面两种模式的独立字号调节。

<p align="center">
  <img src="./assets/screenshots/taskbar-desktop-lyric.png" alt="任务栏与桌面歌词" width="880" />
</p>

### 本地曲库与系统集成
- 添加本地文件夹即可自动扫描入库，启动时增量同步文件变动；提供全部歌曲、收藏、播放列表、最近播放与自定义歌单视图。
- 支持在线搜索匹配网易云音乐与 QQ 音乐的歌词和封面，支持手动绑定本地歌词与封面（可选自动归档至曲库目录），支持将自定义歌单导出为 UTF-8 格式的 M3U8 文件。
- 支持 Windows 任务栏图标播放进度、系统媒体控制（SMTC）、窗口与全局快捷键自定义、音频文件关联以及简体中文 / English 界面切换。

<p align="center">
  <img src="./assets/screenshots/library.png" alt="本地音乐库" width="49%" /> <img src="./assets/screenshots/equalizer.png" alt="10 段均衡器" width="49%" />
</p>

## 从源码构建

需要本地安装 **Node.js**（LTS）、**Rust**（Windows MSVC 工具链）；如需打包发布安装程序，还需 **PowerShell 7 (`pwsh`)**。

```pwsh
# 安装依赖
npm install

# 启动开发环境
npm run tauri dev

# 构建可执行文件（不生成安装包）
npm run build:app

# 打包二合一安装程序（输出至 release/ 目录）
npm run build:release
```

## 致谢

本项目使用了 [miniaudio](https://github.com/mackron/miniaudio)、[stb_vorbis](https://github.com/nothings/stb)、[lofty](https://github.com/Serial-ATA/lofty-rs)、[rusqlite](https://github.com/rusqlite/rusqlite)、[Tauri](https://github.com/tauri-apps/tauri)、[React](https://github.com/facebook/react)、[Framer Motion](https://github.com/motiondivision/motion) 和 [Lucide](https://github.com/lucide-icons/lucide) 等开源项目。

## License

本项目采用 GNU GPL v3.0 协议开源，完整许可条款请参阅 [LICENSE](./LICENSE) 文件。

演示截图中的专辑封面与歌词版权归原版权方所有，仅用于展示播放器界面效果；如有侵权，请通过 Issue 或邮件联系删除。
