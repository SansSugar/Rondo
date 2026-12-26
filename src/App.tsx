import React, { Suspense, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { warmupTurntableAssets } from "./utils/vinylTexture";
import type { StartupBootstrapPayload } from "./stores/startupBootstrap";

function resolveCurrentWindowLabel(): string {
  try {
    return getCurrentWindow().label;
  } catch {
    return "main";
  }
}

const initialWindowLabel = resolveCurrentWindowLabel();

// 按窗口职责按需加载可变字体，避免纯图标工具栏 (`lyric-toolbar`) 与双栖歌词窗加载冗余字体包
if (initialWindowLabel === "main") {
  void import("@fontsource-variable/inter");
  void import("@fontsource-variable/noto-serif-sc");
} else if (initialWindowLabel === "desktop-lyric") {
  void import("@fontsource-variable/noto-serif-sc");
}

// 主窗口在模块顶层第 0ms 即并发抢跑：唱机贴图预解码 + 原子冷启动快照 IPC + 首屏 Store 水合，不阻塞副窗口轻量化加载
let mainWindowReadyPromise: Promise<void> | null = null;
if (initialWindowLabel === "main") {
  warmupTurntableAssets();
  const prelaunchedBootstrap = invoke<StartupBootstrapPayload>("get_startup_bootstrap");
  mainWindowReadyPromise = import("./stores/startupBootstrap")
    .then((m) => {
      void m.startMainWindowBootstrap(prelaunchedBootstrap);
      return m.waitMainWindowBootstrapReady(120);
    })
    .catch(() => undefined);
}

const MainWindow = React.lazy(async () => {
  const [mod] = await Promise.all([
    import("./windows/MainWindow"),
    mainWindowReadyPromise ?? Promise.resolve(),
  ]);
  return { default: mod.MainWindow };
});
const DesktopLyricWindow = React.lazy(() =>
  import("./windows/DesktopLyricWindow").then((m) => ({ default: m.DesktopLyricWindow }))
);
const LyricToolbarWindow = React.lazy(() =>
  import("./windows/LyricToolbarWindow").then((m) => ({ default: m.LyricToolbarWindow }))
);

export const App: React.FC = () => {
  // 同步读取当前窗口 label，防止副窗口在首帧异步阶段误挂载 MainWindow
  const [windowLabel] = useState<string>(initialWindowLabel);

  if (windowLabel === "desktop-lyric") {
    return (
      <Suspense fallback={null}>
        <DesktopLyricWindow />
      </Suspense>
    );
  }

  if (windowLabel === "lyric-toolbar") {
    return (
      <Suspense fallback={null}>
        <LyricToolbarWindow />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={null}>
      <MainWindow />
    </Suspense>
  );
};

export default App;
