const tooltipWidthCache = new Map<string, number>();

/**
 * 同步测量底栏悬停提示胶囊（`.quartz-tooltip-pill`）的渲染像素宽度（带内存缓存）。
 * 探测节点盒模型与逐字 `inline-block` 排版须与 `MeasuredTooltipBubble` 保持一致，
 * 确保未先悬停直接触发时也能得到准确的起止宽度；无 DOM 环境时按字符数降级估算。
 */
export function measureQuartzTooltipWidth(text: string): number {
  const cached = tooltipWidthCache.get(text);
  if (cached !== undefined) {
    return cached;
  }

  if (typeof document === "undefined") {
    return Math.max(44, text.length * 11 + 22);
  }

  const probe = document.createElement("div");
  probe.setAttribute("aria-hidden", "true");
  probe.className =
    "pointer-events-none invisible fixed whitespace-nowrap h-[27px] px-2.5 border border-transparent box-border inline-flex items-center justify-center text-[11px] font-medium tracking-[0.01em]";
  probe.style.left = "-9999px";
  probe.style.top = "-9999px";

  const row = document.createElement("span");
  row.className = "inline-flex items-center";
  for (const char of Array.from(text)) {
    const chSpan = document.createElement("span");
    chSpan.className = "inline-block";
    chSpan.textContent = char === " " ? "\u00A0" : char;
    row.appendChild(chSpan);
  }
  probe.appendChild(row);

  const host = document.body || document.documentElement;
  host.appendChild(probe);
  const measured = Math.ceil(probe.getBoundingClientRect().width);
  host.removeChild(probe);

  const result = measured > 0 ? measured : Math.max(44, text.length * 11 + 22);
  tooltipWidthCache.set(text, result);
  return result;
}

import { translate } from "../i18n";

export function getPanelTooltipText(id: "library" | "eq" | "settings"): string {
  return translate(`panels.${id}`);
}
