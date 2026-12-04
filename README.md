# Rondo

> 基于 **Rust + Tauri v2 + React + miniaudio** 的桌面本地无损音乐播放器，支持安装版与便携版双轨分发。

---

## 📁 工程目录全景

```text
Rondo/
├── public/                              # 前端公共静态资源目录
├── scripts/                             # 构建与打包脚本
├── vendor/                              # 静态 C 依赖（miniaudio.h, stb_vorbis.c）
├── src-tauri/                           # Rust + Tauri v2 后端工程
│   ├── Cargo.toml                       # Rust 依赖声明
│   ├── tauri.conf.json                  # Tauri v2 多窗口配置
│   └── src/
│       ├── audio/                       # 音频内核、设备管理与 DSP（EQ、区间循环、FFT）
│       ├── library/                     # 本地曲库、标签、歌词、CUE 与在线匹配
│       └── ipc/                         # 前后端双通道通信与 60fps 实时推流
└── src/                                 # React + TypeScript + Vite 前端工程
    ├── windows/                         # 主窗口 (MainWindow)、歌词窗口 (DesktopLyricWindow) 与工具栏窗口 (LyricToolbarWindow)
    ├── components/                      # 舞台、控制岛、中央模态面板与通用组件
    ├── stores/                          # Zustand 状态管理（播放器、曲库、EQ、设置、通知）
    ├── utils/                           # 封面色相提取、边缘对比度与窗口调度
    └── types/                           # 全局 TypeScript 类型定义
```

---

## 🛠️ 核心架构与技术栈

- **后端架构（`src-tauri/`）**：Rust + Tauri v2
  - **音频引擎**：通过 `cc` 静态内联编译 `vendor/miniaudio.h` 与 `vendor/stb_vorbis.c`，零外部 DLL。支持 WASAPI（独占/共享）、DirectSound、WinMM 原生音频输出；
  - **音频 DSP**：纯 Rust 双二阶 (Biquad) 10 段 Peaking EQ、区间循环、ReplayGain 响度均衡、无缝切歌 (Gapless)、1024 点 FFT 频谱分析；
  - **曲库持久化**：静态内联 SQLite3 (`rusqlite`)，纯便携化存储（`./data/config.json`, `./data/library.db`）；
  - **元数据与分轨**：基于 `lofty` 的无损标签与内嵌封面读写，原生支持 `.cue` 虚拟音轨平铺解析。
- **前端架构（`src/`）**：React + TypeScript + Vite + Tailwind CSS v3.4 + Framer Motion + Zustand
  - **多窗口协同**：主窗口（`main`）、桌面/任务栏双栖歌词窗口（`desktop-lyric`）与独立歌词悬浮工具栏窗口（`lyric-toolbar`）；
  - **核心视图**：黑胶唱机与 60fps 双态频谱舞台、滚动歌词舞台、可拖拽重排控制岛与中央模态面板（音乐库 / 均衡器 / 设置）。

---

## 💻 常用开发与构建指令

本项目统一使用 **PowerShell 7 (`pwsh`)** 在工作区根目录执行命令行交互：

```pwsh
# 安装前端依赖
npm install

# 启动开发服务器（热重载 + WebView2 CDP 端口 9888 调试）
npm run tauri dev

# 前端类型检查
npx tsc --noEmit

# Rust 后端语法与类型检查
cargo check --manifest-path src-tauri/Cargo.toml

# 生产构建（仅单可执行文件，不打安装包）
npm run build:app

# 双轨正式分发打包（同时产出 release/Rondo_<version>_x64-setup.exe 与含 Rondo 目录的 release/Rondo_<version>_x64-portable.zip）
npm run build:release
```
