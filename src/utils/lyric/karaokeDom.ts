/**
 * 卡拉 OK 渐变扫掠与 `mask-image` 羽化遮罩 DOM 直写工具（绕过 React State 实现 60fps 零重渲染）。
 */

export const KARAOKE_UNPLAYED_COLOR = "rgba(15, 23, 42, 0.36)";
export const KARAOKE_PLAYED_COLOR = "#0F172A";
export const KARAOKE_DARK_UNPLAYED_COLOR = "rgba(226, 232, 240, 0.36)";
export const KARAOKE_DARK_PLAYED_COLOR = "#F1F5F9";

export type BackdropTone = "light" | "dark";

export function applyLineKaraokeStyle(
  el: HTMLSpanElement | null,
  prog: number,
  accentColor: string,
  isDark: boolean = false
) {
  if (!el) return;

  const playedColor = isDark ? KARAOKE_DARK_PLAYED_COLOR : KARAOKE_PLAYED_COLOR;
  const unplayedColor = isDark ? KARAOKE_DARK_UNPLAYED_COLOR : KARAOKE_UNPLAYED_COLOR;

  if (prog <= 0) {
    el.style.backgroundImage = "none";
    el.style.backgroundClip = "unset";
    el.style.webkitBackgroundClip = "unset";
    el.style.color = unplayedColor;
    return;
  }

  if (prog >= 100) {
    el.style.backgroundImage = "none";
    el.style.backgroundClip = "unset";
    el.style.webkitBackgroundClip = "unset";
    el.style.color = playedColor;
    return;
  }

  const leadWidth = Math.min(8, prog * 1.5);
  const trailWidth = Math.min(6, (100 - prog) * 1.5);

  const p1 = Math.max(0, prog - trailWidth).toFixed(1);
  const p2 = prog.toFixed(1);
  const p3 = Math.min(100, prog + leadWidth).toFixed(1);

  el.style.backgroundImage = `linear-gradient(90deg, ${playedColor} 0%, ${playedColor} ${p1}%, ${accentColor} ${p2}%, ${unplayedColor} ${p3}%, ${unplayedColor} 100%)`;
  el.style.backgroundClip = "text";
  el.style.webkitBackgroundClip = "text";
  el.style.color = "transparent";
}

export function applyAdaptiveKaraokeStyle(
  el: HTMLElement | null,
  prog: number | null,
  backdropTone: BackdropTone,
  accentColor: string,
  vertical: boolean = false
) {
  if (!el) return;

  const playedColor = backdropTone === "light" ? "#0F172A" : "#F8FAFC";
  const unplayedColor =
    backdropTone === "light" ? "rgba(15, 23, 42, 0.35)" : "rgba(248, 250, 252, 0.44)";

  if (prog === null || prog >= 100) {
    el.style.backgroundImage = "none";
    el.style.backgroundClip = "unset";
    el.style.webkitBackgroundClip = "unset";
    el.style.color = playedColor;
    return;
  }

  if (prog <= 0) {
    el.style.backgroundImage = "none";
    el.style.backgroundClip = "unset";
    el.style.webkitBackgroundClip = "unset";
    el.style.color = unplayedColor;
    return;
  }

  const leadWidth = Math.min(8, prog * 1.5);
  const trailWidth = Math.min(6, (100 - prog) * 1.5);

  const p1 = Math.max(0, prog - trailWidth).toFixed(1);
  const p2 = prog.toFixed(1);
  const p3 = Math.min(100, prog + leadWidth).toFixed(1);
  const deg = vertical ? "180deg" : "90deg";

  el.style.backgroundImage = `linear-gradient(${deg}, ${playedColor} 0%, ${playedColor} ${p1}%, ${accentColor} ${p2}%, ${unplayedColor} ${p3}%, ${unplayedColor} 100%)`;
  el.style.backgroundClip = "text";
  el.style.webkitBackgroundClip = "text";
  el.style.color = "transparent";
}

// 使用 mask-image 替代 background-clip: text，避免底层文字阴影穿透并允许 CSS 颜色平滑过渡
export function applyFeatheredMaskProgress(
  el: HTMLElement | null,
  prog: number | null,
  vertical: boolean = false
) {
  if (!el) return;

  if (prog === null || prog >= 100) {
    el.style.opacity = "1";
    el.style.maskImage = "none";
    el.style.webkitMaskImage = "none";
    return;
  }

  if (prog <= 0) {
    el.style.opacity = "0";
    el.style.maskImage = "none";
    el.style.webkitMaskImage = "none";
    return;
  }

  const trail = Math.min(4.5, prog * 0.9);
  const lead = Math.min(5.5, (100 - prog) * 0.9);
  const pStart = Math.max(0, prog - trail).toFixed(2);
  const pEnd = Math.min(100, prog + lead).toFixed(2);
  const deg = vertical ? "180deg" : "90deg";
  const mask = `linear-gradient(${deg}, #000 0%, #000 ${pStart}%, transparent ${pEnd}%, transparent 100%)`;

  el.style.opacity = "1";
  el.style.maskImage = mask;
  el.style.webkitMaskImage = mask;
}
