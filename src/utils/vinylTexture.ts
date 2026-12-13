/**
 * 拟真黑胶唱机静态超采样贴图资产映射与预解码器。
 *
 * 所有 17 张 3×~4× 超采样 WebP 贴图由 `npm run bake:turntable`（基于 vinylTextureCore.ts）
 * 在构建期预烘焙至 `public/turntable/`，运行期零 CPU 逐像素计算、首帧即出。
 */

import type { TurntableTheme } from "./vinylTextureCore";

export type { TurntableTheme };

export interface VinylDiscAssets {
  surfaceUrl: string;
  microSpinUrl: string;
  sheenUrl: string;
}

export interface ThemeDeckAssets {
  plinthUrl: string;
  bearingBaseUrl: string;
  bearingCapUrl: string;
  restUrl: string;
  metalUrl: string;
  shadowUrl: string;
  contactShadowUrl: string;
}

export const VINYL_DISC_ASSETS: Readonly<VinylDiscAssets> = {
  surfaceUrl: "/turntable/vinyl-surface.webp",
  microSpinUrl: "/turntable/vinyl-micro-spin.webp",
  sheenUrl: "/turntable/vinyl-sheen.webp",
};

export const THEME_DECK_ASSETS: Readonly<Record<TurntableTheme, Readonly<ThemeDeckAssets>>> = {
  light: {
    plinthUrl: "/turntable/light-plinth.webp",
    bearingBaseUrl: "/turntable/light-bearing-base.webp",
    bearingCapUrl: "/turntable/light-bearing-cap.webp",
    restUrl: "/turntable/light-rest.webp",
    metalUrl: "/turntable/light-tonearm-metal.webp",
    shadowUrl: "/turntable/light-tonearm-shadow.webp",
    contactShadowUrl: "/turntable/light-tonearm-contact.webp",
  },
  dark: {
    plinthUrl: "/turntable/dark-plinth.webp",
    bearingBaseUrl: "/turntable/dark-bearing-base.webp",
    bearingCapUrl: "/turntable/dark-bearing-cap.webp",
    restUrl: "/turntable/dark-rest.webp",
    metalUrl: "/turntable/dark-tonearm-metal.webp",
    shadowUrl: "/turntable/dark-tonearm-shadow.webp",
    contactShadowUrl: "/turntable/dark-tonearm-contact.webp",
  },
};

// 保活预解码的 17 张静态唱机贴图对象，防止组件首帧挂载前被 GC 回收已解码位图
const retainedAssetImages = new Map<string, HTMLImageElement>();

function preloadImageUrl(url: string): void {
  if (typeof Image === "undefined" || retainedAssetImages.has(url)) return;
  const img = new Image();
  img.decoding = "async";
  img.src = url;
  retainedAssetImages.set(url, img);
  if (typeof img.decode === "function") {
    void img.decode().catch(() => undefined);
  }
}

function detectInitialTurntableTheme(): TurntableTheme {
  if (typeof document !== "undefined") {
    if (
      document.documentElement.dataset.theme === "dark" ||
      document.documentElement.classList.contains("dark")
    ) {
      return "dark";
    }
    if (document.documentElement.dataset.theme === "light") {
      return "light";
    }
  }
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

/** 在主窗口入口尽早触发首屏黑胶与当前主题唱臂贴图预解码 */
export function warmupTurntableAssets(theme?: TurntableTheme): void {
  const targetTheme = theme ?? detectInitialTurntableTheme();
  const deck = THEME_DECK_ASSETS[targetTheme];
  preloadImageUrl(VINYL_DISC_ASSETS.surfaceUrl);
  preloadImageUrl(VINYL_DISC_ASSETS.microSpinUrl);
  preloadImageUrl(VINYL_DISC_ASSETS.sheenUrl);
  preloadImageUrl(deck.bearingBaseUrl);
  preloadImageUrl(deck.bearingCapUrl);
  preloadImageUrl(deck.restUrl);
  preloadImageUrl(deck.metalUrl);
  preloadImageUrl(deck.shadowUrl);
  preloadImageUrl(deck.contactShadowUrl);
  preloadImageUrl(deck.plinthUrl);
}

/** 空闲时静默预解码另一套明暗主题贴图，切换主题零闪烁 */
export function preloadOtherThemeDeck(currentTheme: TurntableTheme): void {
  const otherTheme: TurntableTheme = currentTheme === "dark" ? "light" : "dark";
  const deck = THEME_DECK_ASSETS[otherTheme];
  const run = () => {
    preloadImageUrl(deck.bearingBaseUrl);
    preloadImageUrl(deck.bearingCapUrl);
    preloadImageUrl(deck.restUrl);
    preloadImageUrl(deck.metalUrl);
    preloadImageUrl(deck.shadowUrl);
    preloadImageUrl(deck.contactShadowUrl);
    preloadImageUrl(deck.plinthUrl);
  };

  if (typeof window !== "undefined" && "requestIdleCallback" in window) {
    (
      window as Window & {
        requestIdleCallback: (cb: () => void, opts?: { timeout: number }) => number;
      }
    ).requestIdleCallback(run, { timeout: 2000 });
  } else if (typeof setTimeout !== "undefined") {
    setTimeout(run, 120);
  }
}
