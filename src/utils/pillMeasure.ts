import { translate } from "../i18n";

const MAX_TOOLTIP_WIDTH_CACHE = 256;
const tooltipWidthCache = new Map<string, number>();

if (typeof document !== "undefined" && document.fonts?.ready) {
  void document.fonts.ready.then(() => {
    tooltipWidthCache.clear();
  });
}

/**
 * 同步测量底栏悬停提示胶囊（`.quartz-tooltip-pill`）的渲染像素宽度（带容量上限 LRU 缓存与 WebFont 就绪重测）。
 * 探测节点盒模型与逐字 `inline-block` 排版须与 `MeasuredTooltipBubble` 保持一致，
 * 确保未先悬停直接触发时也能得到准确的起止宽度；无 DOM 环境时按字符数降级估算。
 */
export function measureQuartzTooltipWidth(text: string): number {
  const cached = tooltipWidthCache.get(text);
  if (cached !== undefined) {
    tooltipWidthCache.delete(text);
    tooltipWidthCache.set(text, cached);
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
  if (tooltipWidthCache.size >= MAX_TOOLTIP_WIDTH_CACHE) {
    const oldest = tooltipWidthCache.keys().next().value;
    if (oldest !== undefined) {
      tooltipWidthCache.delete(oldest);
    }
  }
  tooltipWidthCache.set(text, result);
  return result;
}

export function getPanelTooltipText(id: "library" | "eq" | "settings"): string {
  return translate(`panels.${id}`);
}
