import { describe, expect, it } from 'vitest'
import { applyRangeSelection } from './rangeSelect'

describe('applyRangeSelection', () => {
  const ids = [10, 20, 30, 40, 50]

  it('toggles a single id without shiftKey and sets the anchor', () => {
    const r1 = applyRangeSelection(ids, new Set(), 20, null, false)
    expect([...r1.selected]).toEqual([20])
    expect(r1.anchorId).toBe(20)

    const r2 = applyRangeSelection(ids, r1.selected, 20, r1.anchorId, false)
    expect([...r2.selected]).toEqual([])
    expect(r2.anchorId).toBe(20)
  })

  it('selects an inclusive forward or backward range on shift-click', () => {
    const first = applyRangeSelection(ids, new Set(), 20, null, false)
    const forward = applyRangeSelection(ids, first.selected, 50, first.anchorId, true)
    expect([...forward.selected]).toEqual([20, 30, 40, 50])
    expect(forward.anchorId).toBe(50)

    const backwardStart = applyRangeSelection(ids, new Set(), 40, null, false)
    const backward = applyRangeSelection(
      ids,
      backwardStart.selected,
      10,
      backwardStart.anchorId,
      true,
    )
    expect([...backward.selected].sort((a, b) => a - b)).toEqual([10, 20, 30, 40])
  })

  it('deselects an inclusive range when shift-clicking an already selected item', () => {
    const all = new Set(ids)
    const res = applyRangeSelection(ids, all, 20, 40, true)
    expect([...res.selected]).toEqual([10, 50])
  })

  it('falls back to single toggle when anchor is not in current orderedIds', () => {
    const res = applyRangeSelection(ids, new Set(), 30, 999, true)
    expect([...res.selected]).toEqual([30])
    expect(res.anchorId).toBe(30)
  })
})
