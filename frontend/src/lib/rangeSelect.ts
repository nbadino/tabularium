/**
 * Pure Shift-click range selection helper shared by ProjectDetailPage, PageWall,
 * and ReviewQueuePage.
 */
export interface RangeSelectionResult {
  selected: Set<number>
  anchorId: number
}

export function applyRangeSelection(
  orderedIds: readonly number[],
  currentSelected: ReadonlySet<number>,
  clickedId: number,
  anchorId: number | null,
  shiftKey: boolean,
): RangeSelectionResult {
  const next = new Set(currentSelected)
  const shouldSelect = !currentSelected.has(clickedId)

  if (shiftKey && anchorId !== null) {
    const start = orderedIds.indexOf(anchorId)
    const end = orderedIds.indexOf(clickedId)
    if (start >= 0 && end >= 0) {
      const lo = Math.min(start, end)
      const hi = Math.max(start, end)
      for (let i = lo; i <= hi; i += 1) {
        if (shouldSelect) next.add(orderedIds[i])
        else next.delete(orderedIds[i])
      }
      return { selected: next, anchorId: clickedId }
    }
  }

  if (shouldSelect) next.add(clickedId)
  else next.delete(clickedId)
  return { selected: next, anchorId: clickedId }
}
