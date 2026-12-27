import { describe, expect, it } from 'vitest'
import type { PageRevisionSnapshot } from '../lib/types'
import { diffSnapshots } from './revisionDiff'

describe('diffSnapshots', () => {
  it('computes inline character diffs for modified text blocks and cell diffs for tables', () => {
    const oldSnap: PageRevisionSnapshot = {
      blocks: [
        {
          id: 10,
          label: 'Text',
          kind: 'rect',
          points: [
            [0, 0],
            [100, 50],
          ],
          content: 'Annual Statistical Return for the Fiscal Year 1893, Province of Milan.',
          order_idx: 1,
          prefill_source: null,
          confirmed: true,
        },
        {
          id: 11,
          label: 'Table',
          kind: 'rect',
          points: [
            [0, 60],
            [200, 200],
          ],
          content: '',
          order_idx: 4,
          prefill_source: null,
          confirmed: true,
          grid: {
            rows: 4,
            cols: 3,
            cells: [{ r: 3, c: 2, rowspan: 1, colspan: 1, text: '1,420' }],
            phantom_cols: [],
          },
        },
      ],
    }

    const currentSnap: PageRevisionSnapshot = {
      blocks: [
        {
          ...oldSnap.blocks[0],
          content: 'Annual Statistical Return for the Fiscal Year 1894, Province of Milan.',
        },
        {
          ...oldSnap.blocks[1],
          grid: {
            rows: 4,
            cols: 3,
            cells: [{ r: 3, c: 2, rowspan: 1, colspan: 1, text: '1,450' }],
            phantom_cols: [],
          },
        },
      ],
    }

    const diffs = diffSnapshots(oldSnap, currentSnap)
    expect(diffs).toHaveLength(2)

    const textDiff = diffs[0]
    expect(textDiff.kind).toBe('text')
    expect(textDiff.blockNumber).toBe(2)
    expect(textDiff.textParts?.some((p) => p.kind === 'del' && p.text === '3')).toBe(true)
    expect(textDiff.textParts?.some((p) => p.kind === 'ins' && p.text === '4')).toBe(true)

    const tableDiff = diffs[1]
    expect(tableDiff.kind).toBe('table')
    expect(tableDiff.blockNumber).toBe(5)
    expect(tableDiff.cellDiffs).toHaveLength(1)
    expect(tableDiff.cellDiffs?.[0]).toMatchObject({
      r: 3,
      c: 2,
      oldText: '1,420',
      newText: '1,450',
    })
  })

  it('detects added and removed blocks', () => {
    const oldSnap: PageRevisionSnapshot = {
      blocks: [
        {
          id: 1,
          label: 'Title',
          kind: 'rect',
          points: [
            [0, 0],
            [50, 20],
          ],
          content: 'Old heading',
          order_idx: 0,
          prefill_source: null,
          confirmed: true,
        },
      ],
    }
    const newSnap: PageRevisionSnapshot = {
      blocks: [
        {
          id: 2,
          label: 'Text',
          kind: 'rect',
          points: [
            [0, 30],
            [50, 60],
          ],
          content: 'New paragraph',
          order_idx: 0,
          prefill_source: null,
          confirmed: true,
        },
      ],
    }
    const diffs = diffSnapshots(oldSnap, newSnap)
    expect(diffs.map((d) => d.kind)).toEqual(['added', 'removed'])
    expect(diffs[0].textParts).toEqual([{ text: 'New paragraph', kind: 'ins' }])
    expect(diffs[1].textParts).toEqual([{ text: 'Old heading', kind: 'del' }])
  })
})
