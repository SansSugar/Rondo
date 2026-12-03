import { useEffect, useLayoutEffect, useState } from "react";
import { useSettingsStore } from "../stores/useSettingsStore";
import { ResolvedTheme, ThemeMode } from "../types/settings";

const DARK_MEDIA_QUERY = "(prefers-color-scheme: dark)";

/** 同步读取当前操作系统是否为深色模式。 */
export function getSystemResolvedTheme(): ResolvedTheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "light";
  }
  return window.matchMedia(DARK_MEDIA_QUERY).matches ? "dark" : "light";
}

/** 将用户配置主题模式解析为实际明暗主题。 */
export function resolveThemeMode(
  mode: ThemeMode,
  systemTheme: ResolvedTheme = getSystemResolvedTheme()
): ResolvedTheme {
  if (mode === "light" || mode === "dark") {
    return mode;
  }
  return systemTheme;
}

/** 同步写入文档根节点主题标记与 Tailwind `dark` 类，确保 Portal 浮层与主视图无闪变对齐。 */
export function applyDocumentTheme(resolved: ResolvedTheme): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.theme !== resolved) {
    root.dataset.theme = resolved;
  }
  root.classList.toggle("dark", resolved === "dark");
  if (root.style.colorScheme !== resolved) {
    root.style.colorScheme = resolved;
  }
}

/**
 * 订阅应用主题配置与操作系统明暗切换事件，自动同步至 `documentElement`。
 */
export function useResolvedTheme(): ResolvedTheme {
  const themeMode = useSettingsStore((s) => s.themeMode);
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(getSystemResolvedTheme);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia(DARK_MEDIA_QUERY);
    const sync = () => setSystemTheme(mq.matches ? "dark" : "light");
    sync();

    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", sync);
      return () => mq.removeEventListener("change", sync);
    }
    mq.addListener(sync);
    return () => mq.removeListener(sync);
  }, []);

  const resolved = resolveThemeMode(themeMode, systemTheme);

  useLayoutEffect(() => {
    applyDocumentTheme(resolved);
  }, [resolved]);

  return resolved;
}
