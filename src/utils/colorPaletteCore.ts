/**
 * 封面动态调色板纯计算核心聚合导出入口（无 DOM / 存储依赖，主线程与 Web Worker 共用）。
 */

export type { RgbTuple } from "./palette/colorSpace";
export {
  getContrastRatio,
  getRelativeLuminance,
  rgbToOklch,
  solveAccentColorForTargetY,
  solveDesktopLyricColor,
} from "./palette/colorSpace";

export type { AmbientPalette } from "./palette/extractor";
export {
  COLOR_SAMPLE_SIZE,
  DEFAULT_AMBIENT_PALETTE,
  MONOCHROME_AMBIENT_PALETTE,
  extractPaletteFromPixels,
} from "./palette/extractor";
