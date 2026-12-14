import {
  computeSlotCenters,
  computeSlotHoverOffset,
  DOCK_FULL_WIDTH,
  DOCK_PADDING_X,
  DockItemId,
  getItemWidth,
} from "./constants";

export function isPointOutsideDockBar(
  x: number,
  y: number,
  containerRect: DOMRect,
  marginPx: number
): boolean {
  const dockCenterX = (containerRect.left + containerRect.right) / 2;
  const dockHalfWidth = DOCK_FULL_WIDTH / 2;
  return (
    y < containerRect.top - marginPx ||
    y > containerRect.bottom + marginPx ||
    x < dockCenterX - dockHalfWidth - marginPx ||
    x > dockCenterX + dockHalfWidth + marginPx
  );
}

/** 带 10px 磁滞死区的目标插槽索引匹配，防止在两槽中线附近高频抖动换位。 */
export function resolveHysteresisSlotIndex(
  draggedCenterX: number,
  slotCenters: number[],
  currentTargetIdx: number
): number {
  let bestIdx = currentTargetIdx;
  let minDiscrepancy = Math.abs(draggedCenterX - (slotCenters[currentTargetIdx] ?? 0));

  for (let i = 0; i < slotCenters.length; i++) {
    if (i === currentTargetIdx) continue;
    const dist = Math.abs(draggedCenterX - slotCenters[i]);
    if (dist < minDiscrepancy - 10) {
      minDiscrepancy = dist;
      bestIdx = i;
    }
  }
  return bestIdx;
}

export function reorderDockList(
  order: DockItemId[],
  draggedId: DockItemId,
  targetIndex: number
): DockItemId[] {
  const remaining = order.filter((item) => item !== draggedId);
  const safeIdx = Math.max(0, Math.min(targetIndex, remaining.length));
  const next = [...remaining];
  next.splice(safeIdx, 0, draggedId);
  return next;
}

export function computeDockLandingGeometry(params: {
  order: DockItemId[];
  activeDragId: DockItemId;
  origIdx: number;
  finalTargetIdx: number;
  containerRect: DOMRect;
  endPos: { x: number; y: number };
  grabOffset: { x: number; y: number };
  isReleaseOutside: boolean;
}) {
  const {
    order,
    activeDragId,
    origIdx,
    finalTargetIdx,
    containerRect,
    endPos,
    grabOffset,
    isReleaseOutside,
  } = params;

  const dockCenterX = (containerRect.left + containerRect.right) / 2;
  const contentLeft = dockCenterX - (DOCK_FULL_WIDTH / 2 - DOCK_PADDING_X);
  const targetY = (containerRect.top + containerRect.bottom) / 2;
  const currentCenters = computeSlotCenters(order);

  let nextOrder: DockItemId[] | null = null;
  let targetSlotLocalCenter: number;

  if (finalTargetIdx !== origIdx) {
    nextOrder = reorderDockList(order, activeDragId, finalTargetIdx);
    const safeIdx = Math.max(0, Math.min(finalTargetIdx, nextOrder.length - 1));
    targetSlotLocalCenter = computeSlotCenters(nextOrder)[safeIdx] ?? 0;
  } else {
    targetSlotLocalCenter = currentCenters[origIdx] ?? 0;
  }

  const targetX = contentLeft + targetSlotLocalCenter;

  let landOffset = { x: 0, y: 0 };
  let landScale = 1;
  if (!isReleaseOutside) {
    const hoverRes = computeSlotHoverOffset(
      endPos.x - containerRect.left,
      endPos.y - containerRect.top,
      targetSlotLocalCenter,
      getItemWidth(activeDragId),
      activeDragId === "playback"
    );
    landOffset = { x: hoverRes.totalX, y: hoverRes.totalY };
    landScale = hoverRes.waveScale;
  }

  const destX = targetX + landOffset.x;
  const destY = targetY + landOffset.y;
  const totalDist = Math.hypot(
    destX - (endPos.x - grabOffset.x),
    destY - (endPos.y - grabOffset.y)
  );

  return {
    nextOrder,
    landOffset,
    landScale,
    dest: { x: destX, y: destY },
    totalDist,
  };
}
