/**
 * 歌词解析、结构化间奏分析、卡拉 OK DOM 直写与双栖激活行聚合导出入口。
 */

export {
  isInstrumentalMarkerLine,
  isIntroNonSingingLine,
  isJapaneseText,
  isLooseCreditLine,
  isMetadataLine,
  isTrackHeaderDashLine,
  normalizeTrackToken,
} from "./lyric/creditsAndRoles";

export type { BackdropTone } from "./lyric/karaokeDom";
export {
  KARAOKE_DARK_PLAYED_COLOR,
  KARAOKE_DARK_UNPLAYED_COLOR,
  KARAOKE_PLAYED_COLOR,
  KARAOKE_UNPLAYED_COLOR,
  applyAdaptiveKaraokeStyle,
  applyFeatheredMaskProgress,
  applyLineKaraokeStyle,
} from "./lyric/karaokeDom";

export type {
  InterludePlacement,
  InterludeSpan,
  InterludeStateInfo,
  LyricLineRole,
  LyricStructure,
} from "./lyric/interlude";
export {
  analyzeLyricStructure,
  estimateVocalDurationMs,
  findLyricIndexAt,
  resolveInterludeState,
  resolveInterludeStateFromStructure,
} from "./lyric/interlude";

export type { ActiveLyricDisplay, TaskbarLyricSegment } from "./lyric/activeDisplay";
export {
  resolveActiveLyricDisplay,
  resolveTaskbarLyricSegment,
} from "./lyric/activeDisplay";

export {
  buildLyricModelKey,
  getCachedLyricModelRoles,
  requestLyricModelRoles,
  subscribeLyricModelRoles,
  warmupLyricMetadataModel,
} from "./lyric/metadataModelClient";
export { useLyricStructure } from "./lyric/useLyricStructure";
