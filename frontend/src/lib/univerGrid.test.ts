import { describe, expect, it } from 'vitest'
import { emptyGrid } from './grid'
import type { TableGrid } from './types'
import { gridToUniver, UNIVER_SHEET_ID, univerToGrid } from './univerGrid'

/** 3x4 with geometry and metadata, as it comes out of the prefill. */
const g4 = (): TableGrid => {
  const base = emptyGrid(3, 4)
  return {
    ...base,
    header_rows: 1,
    phantom_cols: [2],
    vlines: [0, 0.25, 0.5, 0.75, 1],
    hlines: [0, 1 / 3, 2 / 3, 1],
    row_columns: [[0.24, 0.49, 0.74]],
    row_columns_proven: [[true, false, true]],
    cells: base.cells.map((c) => ({
      ...c,
      text: `${c.r}${c.c}`,
      source: 'ocr' as const,
      verified: false,
    })),
  }
}

const cellAt = (grid: TableGrid, r: number, c: number) =>
  grid.cells.find((x) => x.r === r && x.c === c)
const sheetOf = (data: ReturnType<typeof gridToUniver>) => data.sheets![UNIVER_SHEET_ID]!

describe('gridToUniver', () => {
  it('carries text and merged cells, and does not materialise the empty cells', () => {
    const grid = g4()
    const data = gridToUniver(grid)
    const sheet = sheetOf(data)

    expect(sheet.rowCount).toBe(3)
    expect(sheet.columnCount).toBe(4)
    expect(sheet.cellData![0]![1]!.v).toBe('01')
    // The full cells are all there; the empty ones are not.
    const presenti = Object.values(sheet.cellData!).reduce(
      (n, row) => n + Object.keys(row).length,
      0,
    )
    expect(presenti).toBe(12)
  })

  it('a merged cell becomes a merge, only once', () => {
    const grid = g4()
    const cells = grid.cells.map((c) =>
      c.r === 0 && c.c === 0 ? { ...c, rowspan: 2, colspan: 2 } : c,
    )
    const sheet = sheetOf(
      gridToUniver({ ...grid, cells: cells.filter((c) => !(c.r === 0 && c.c === 1)) }),
    )
    expect(sheet.mergeData).toHaveLength(1)
    expect(sheet.mergeData![0]).toEqual({ startRow: 0, startColumn: 0, endRow: 1, endColumn: 1 })
  })

  it('the header rows are visible: frozen and bold', () => {
    const data = gridToUniver(g4())
    const sheet = sheetOf(data)
    expect(sheet.freeze).toEqual({ xSplit: 0, ySplit: 1, startRow: 1, startColumn: 0 })
    expect(sheet.cellData![0]![0]!.s).toBe('tabHeader')
    expect(data.styles!.tabHeader).toEqual({ bl: 1, bg: { rgb: '#f1f0ec' } })
    // Outside the header no style.
    expect(sheet.cellData![1]![0]!.s).toBeUndefined()
  })
})

describe('univerToGrid', () => {
  it('the full round trip keeps text, merges and geometry', () => {
    const grid = g4()
    const back = univerToGrid(gridToUniver(grid), grid)
    expect(back.rows).toBe(grid.rows)
    expect(back.cols).toBe(grid.cols)
    expect(back.cells.map((c) => c.text)).toEqual(grid.cells.map((c) => c.text))
    expect(back.vlines).toEqual(grid.vlines)
    expect(back.hlines).toEqual(grid.hlines)
    expect(back.row_columns).toEqual(grid.row_columns)
    expect(back.phantom_cols).toEqual([2])
    expect(back.header_rows).toBe(1)
  })

  it('unchanged text keeps its history', () => {
    const grid = g4()
    const back = univerToGrid(gridToUniver(grid), grid)
    expect(cellAt(back, 1, 1)?.source).toBe('ocr')
    expect(cellAt(back, 1, 1)?.verified).toBe(false)
  })

  it('manual non-empty edit marks the cell verified and clearing un-verifies it', () => {
    const grid = g4()
    const data = gridToUniver(grid)
    data.sheets![UNIVER_SHEET_ID]!.cellData![1]![1]!.v = 'corretto'
    const back = univerToGrid(data, grid)
    expect(cellAt(back, 1, 1)?.text).toBe('corretto')
    expect(cellAt(back, 1, 1)?.source).toBe('manual')
    expect(cellAt(back, 1, 1)?.verified).toBe(true)
    // Untouched cells stay unchanged.
    expect(cellAt(back, 1, 2)?.source).toBe('ocr')
    expect(cellAt(back, 1, 2)?.verified).toBe(false)
  })

  it('text added to a cell in place is kept, though Univer moves it into a document', () => {
    const grid: TableGrid = {
      ...emptyGrid(1, 2),
      cells: [{ r: 0, c: 0, rowspan: 1, colspan: 1, text: 'b' }],
    }
    const data = gridToUniver(grid)
    data.sheets[UNIVER_SHEET_ID].cellData = {
      0: {
        0: { p: { id: 'd', documentStyle: {}, body: { dataStream: 'bopen\r\n' } } },
        1: { v: 'old', p: { id: 'd', documentStyle: {}, body: { dataStream: 'two\rlines\r\n' } } },
      },
    }
    expect(univerToGrid(data, grid).cells.map((cell) => cell.text)).toEqual(['bopen', 'two\nlines'])
  })

  it('clearing a verified cell or editing to empty marks it unverified', () => {
    const grid = g4()
    const verified = {
      ...grid,
      cells: grid.cells.map((c) => (c.r === 2 && c.c === 2 ? { ...c, verified: true } : c)),
    }
    const cleared = gridToUniver(verified)
    cleared.sheets![UNIVER_SHEET_ID]!.cellData![2]![2]!.v = ''
    expect(cellAt(univerToGrid(cleared, verified), 2, 2)?.verified).toBe(false)
    // Editing to new non-empty value keeps it manually verified.
    const rewritten = gridToUniver(verified)
    rewritten.sheets![UNIVER_SHEET_ID]!.cellData![2]![2]!.v = 'riscritto'
    expect(cellAt(univerToGrid(rewritten, verified), 2, 2)?.verified).toBe(true)
    // Untouched verified cell stays verified.
    expect(cellAt(univerToGrid(gridToUniver(verified), verified), 2, 2)?.verified).toBe(true)
  })

  it('the new sizes crop the geometry instead of inventing it', () => {
    const grid = g4()
    const data = gridToUniver(grid)
    data.sheets![UNIVER_SHEET_ID]!.rowCount = 2
    data.sheets![UNIVER_SHEET_ID]!.columnCount = 3
    const back = univerToGrid(data, grid)
    expect(back.rows).toBe(2)
    expect(back.cols).toBe(3)
    expect(back.vlines).toHaveLength(4)
    expect(back.hlines).toHaveLength(3)
    expect(back.cells.every((c) => c.r < 2 && c.c < 3)).toBe(true)
    // Phantom column 2 still exists (there are 3 columns)…
    expect(back.phantom_cols).toEqual([2])

    // …but disappears when the column is no longer there.
    const narrower = gridToUniver(grid)
    narrower.sheets![UNIVER_SHEET_ID]!.columnCount = 2
    expect(univerToGrid(narrower, grid).phantom_cols).toEqual([])
  })
})
