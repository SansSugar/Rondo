import React, { useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { MainWindow } from "./windows/MainWindow";
import { DesktopLyricWindow } from "./windows/DesktopLyricWindow";
import { LyricToolbarWindow } from "./windows/LyricToolbarWindow";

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
    return <DesktopLyricWindow />;
  }

  if (windowLabel === "lyric-toolbar") {
    return <LyricToolbarWindow />;
  }

  return <MainWindow />;
};

export default App;
