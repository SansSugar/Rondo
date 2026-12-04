import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/inter";
import "@fontsource-variable/noto-serif-sc";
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

const rootElement = document.getElementById("root");
if (rootElement) {
  ReactDOM.createRoot(rootElement).render(
    <React.StrictMode>
      <ErrorBoundary title="全局应用级渲染异常" isGlobal>
        <App />
      </ErrorBoundary>
    </React.StrictMode>
  );
}
