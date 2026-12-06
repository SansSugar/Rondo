import React, { Suspense, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

const MainWindow = React.lazy(() =>
  import("./windows/MainWindow").then((m) => ({ default: m.MainWindow }))
);
const DesktopLyricWindow = React.lazy(() =>
  import("./windows/DesktopLyricWindow").then((m) => ({ default: m.DesktopLyricWindow }))
);
const LyricToolbarWindow = React.lazy(() =>
  import("./windows/LyricToolbarWindow").then((m) => ({ default: m.LyricToolbarWindow }))
);

export const App: React.FC = () => {
  // 同步读取当前窗口 label，防止副窗口在首帧异步阶段误挂载 MainWindow
  const [windowLabel] = useState<string>(() => {
    try {
      return getCurrentWindow().label;
    } catch {
      return "main";
    }
  });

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
