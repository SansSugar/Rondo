// 必须作为首个 import：利用 ESM 静态求值顺序抢在 Framer Motion 捕获 requestAnimationFrame 之前安装全局节拍器
import "./utils/framePacer";
import React from "react";
import ReactDOM from "react-dom/client";
import App from "./App";
import "./index.css";
import { ErrorBoundary } from "./components/common/ErrorBoundary";

window.addEventListener("error", (event) => {
  console.error("[Global Error Trap] 未捕获的全局异常:", event.error || event.message);
});

window.addEventListener("unhandledrejection", (event) => {
  console.error("[Global Promise Trap] 未处理的 Promise 拒绝:", event.reason);
});

// 移除元素原生 title 属性，避免触发 Windows 系统默认黑色悬浮提示框
document.addEventListener(
  "mouseover",
  (e) => {
    const target = e.target as HTMLElement | null;
    if (target && target.nodeType === Node.ELEMENT_NODE) {
      const el = target.closest("[title]");
      if (el && el.tagName.toLowerCase() !== "title") {
        el.removeAttribute("title");
      }
    }
  },
  { capture: true, passive: true }
);

// 禁用 WebView2 默认浏览器右键菜单
document.addEventListener("contextmenu", (e) => {
  e.preventDefault();
});

// 禁用 WebView2 鼠标中键自动滚动（网页式上下箭头光标）及默认中键行为
document.addEventListener(
  "mousedown",
  (e) => {
    if (e.button === 1) {
      e.preventDefault();
    }
  },
  { capture: true }
);

document.addEventListener(
  "auxclick",
  (e) => {
    if (e.button === 1) {
      e.preventDefault();
    }
  },
  { capture: true }
);

const rootElement = document.getElementById("root");
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <ErrorBoundary isGlobal>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  );
}
