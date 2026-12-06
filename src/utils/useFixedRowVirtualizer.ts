import { useState, useEffect, useLayoutEffect, useRef } from "react";

export interface VirtualRange {
  startIndex: number;
  endIndex: number;
  totalHeight: number;
}

const DEFAULT_VIEWPORT_HEIGHT = 420;

/**
 * 固定行高视口虚拟化 Hook。
 * 按固定步距计算可视区间与上下 overscan 缓冲，避免大列表切换时同步挂载数百行 DOM 与观察器。
 */
export function useFixedRowVirtualizer(
  count: number,
  scrollContainerRef: React.RefObject<HTMLDivElement | null>,
  options?: {
    rowHeight?: number;
    gap?: number;
    overscan?: number;
    resetKey?: string;
    getInitialScrollTop?: (resetKey?: string) => number;
  }
): VirtualRange {
  const rowHeight = options?.rowHeight ?? 44;
  const gap = options?.gap ?? 4;
  const stride = rowHeight + gap;
  const overscan = options?.overscan ?? 6;
  const resetKey = options?.resetKey;

  const totalHeight = count > 0 ? count * stride - gap : 0;

  const computeRange = (scrollTop: number, viewportHeight: number, itemCount: number) => {
    if (itemCount <= 0) {
      return { startIndex: 0, endIndex: 0 };
    }
    const effectiveHeight = viewportHeight > 0 ? viewportHeight : DEFAULT_VIEWPORT_HEIGHT;
    const maxScrollTop = Math.max(0, itemCount * stride - gap - effectiveHeight);
    const clampedScrollTop = Math.max(0, Math.min(scrollTop, maxScrollTop));
    const rawStart = Math.floor(clampedScrollTop / stride);
    const rawEnd = Math.ceil((clampedScrollTop + effectiveHeight) / stride);
    return {
      startIndex: Math.max(0, rawStart - overscan),
      endIndex: Math.min(itemCount, rawEnd + overscan),
    };
  };

  const initialScrollTop = options?.getInitialScrollTop?.(resetKey) ?? 0;
  const [range, setRange] = useState<{ startIndex: number; endIndex: number }>(() =>
    computeRange(initialScrollTop, DEFAULT_VIEWPORT_HEIGHT, count)
  );
  const countRef = useRef(count);
  countRef.current = count;
  const hasInitializedRef = useRef(false);
  const prevResetKeyRef = useRef(resetKey);
  const getInitialScrollTopRef = useRef(options?.getInitialScrollTop);
  getInitialScrollTopRef.current = options?.getInitialScrollTop;
  const pendingRestoreTopRef = useRef<number | null>(null);

  // 首次挂载或分类/过滤视图切换时恢复（或重置）滚动位置
  useLayoutEffect(() => {
    const isFirstMount = !hasInitializedRef.current;
    const resetKeyChanged = prevResetKeyRef.current !== resetKey;
    if (!isFirstMount && !resetKeyChanged) return;

    hasInitializedRef.current = true;
    prevResetKeyRef.current = resetKey;

    const targetTop = getInitialScrollTopRef.current?.(resetKey) ?? 0;
    const el = scrollContainerRef.current;
    if (el) {
      if (count > 0) {
        if (Math.abs(el.scrollTop - targetTop) > 0.5) {
          el.scrollTop = targetTop;
        }
        pendingRestoreTopRef.current = null;
      } else {
        if (el.scrollTop !== 0) {
          el.scrollTop = 0;
        }
        pendingRestoreTopRef.current = targetTop > 0 ? targetTop : null;
      }
    } else {
      pendingRestoreTopRef.current = targetTop > 0 ? targetTop : null;
    }

    const next = computeRange(
      el ? el.scrollTop : targetTop,
      el?.clientHeight ?? DEFAULT_VIEWPORT_HEIGHT,
      count
    );
    setRange((prev) =>
      prev.startIndex === next.startIndex && prev.endIndex === next.endIndex ? prev : next
    );
  }, [resetKey, count, scrollContainerRef]); // eslint-disable-line react-hooks/exhaustive-deps

  // 列表长度变化时同步校准区间边界，并在容器延迟挂载或数据异步到达后补齐挂起的滚动恢复
  useLayoutEffect(() => {
    const el = scrollContainerRef.current;
    if (el && count > 0 && pendingRestoreTopRef.current !== null) {
      el.scrollTop = pendingRestoreTopRef.current;
      pendingRestoreTopRef.current = null;
    }
    const scrollTop = el ? el.scrollTop : 0;
    const clientHeight = el ? el.clientHeight : DEFAULT_VIEWPORT_HEIGHT;
    const next = computeRange(scrollTop, clientHeight, count);
    setRange((prev) =>
      prev.startIndex === next.startIndex && prev.endIndex === next.endIndex ? prev : next
    );
  }, [count, scrollContainerRef]); // eslint-disable-line react-hooks/exhaustive-deps

  const hasItems = count > 0;
  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el || !hasItems) return;

    let rafId: number | null = null;
    const updateFromScroll = () => {
      rafId = null;
      const next = computeRange(el.scrollTop, el.clientHeight, countRef.current);
      setRange((prev) =>
        prev.startIndex === next.startIndex && prev.endIndex === next.endIndex ? prev : next
      );
    };

    // 挂载或视图切换后同步一次当前视口高度下的渲染区间
    updateFromScroll();

    const handleScroll = () => {
      if (rafId === null) {
        rafId = window.requestAnimationFrame(updateFromScroll);
      }
    };

    el.addEventListener("scroll", handleScroll, { passive: true });

    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(() => {
        if (rafId === null) {
          rafId = window.requestAnimationFrame(updateFromScroll);
        }
      });
      ro.observe(el);
    }

    return () => {
      el.removeEventListener("scroll", handleScroll);
      ro?.disconnect();
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [scrollContainerRef, hasItems, resetKey]); // eslint-disable-line react-hooks/exhaustive-deps

  return {
    startIndex: Math.min(range.startIndex, count),
    endIndex: Math.min(range.endIndex, count),
    totalHeight,
  };
}
