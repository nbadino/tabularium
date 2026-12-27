import { describe, expect, it } from 'vitest'
import {
  applyHeaderTemplate,
  deleteTrack,
  dropBoundary,
  emptyGrid,
  extractHeaderTemplate,
  fillDown,
  insertBoundary,
  insertTrack,
  joinColumns,
  mergeKeepsEveryText,
  mergeRange,
  normalizeColumn,
  resizeGrid,
  setVerified,
  splitCell,
  splitColumn,
  splitHeaderAcrossRows,
  splitStartRow,
  transformColumnCase,
} from './grid'
import type { TableGrid } from './types'

describe('table grid operations', () => {
  it('merges and splits a physical range without losing anchor text', () => {
    const base = emptyGrid(2, 2)
    base.cells[0].text = 'header'
    const merged = mergeRange(base, 0, 0, 0, 1)
    expect(merged?.cells).toHaveLength(3)
    expect(merged?.cells.find((c) => c.colspan === 2)?.text).toBe('header')
    const split = merged && splitCell(merged, 0, 1)
    expect(split?.cells).toHaveLength(4)
    expect(split?.cells.find((c) => c.r === 0 && c.c === 0)?.text).toBe('header')
  })

  it('keeps a vertical header when the text sits under the empty corner', () => {
    const base = emptyGrid(2, 2)
    base.cells = base.cells.map((cell) =>
      cell.r === 1 && cell.c === 0
        ? { ...cell, text: 'Fig', source: 'model' as const, verified: true }
        : cell,
    )
    const merged = mergeRange(base, 0, 0, 1, 0)
    const header = merged?.cells.find((cell) => cell.r === 0 && cell.c === 0)
    expect(header).toMatchObject({
      rowspan: 2,
      colspan: 1,
      text: 'Fig',
      source: 'model',
      verified: true,
    })
  })

  it('keeps adjustable ruling positions when resizing', () => {
    const grid = emptyGrid(2, 2)
    grid.vlines![1] = 0.42
    const resized = resizeGrid(grid, 3, 2)
    expect(resized.vlines?.[1]).toBe(0.42)
    expect(resized.hlines).toHaveLength(4)
  })
})

describe('intestazioni riutilizzabili', () => {
  const source = (): TableGrid => {
    const grid = emptyGrid(4, 3)
    grid.header_rows = 2
    grid.cells = [
      { r: 0, c: 0, rowspan: 2, colspan: 1, text: 'Vessel' },
      { r: 0, c: 1, rowspan: 1, colspan: 2, text: 'Year' },
      { r: 1, c: 1, rowspan: 1, colspan: 1, text: 'Built' },
      { r: 1, c: 2, rowspan: 1, colspan: 1, text: 'Gross' },
      { r: 2, c: 0, rowspan: 1, colspan: 1, text: 'Achilles' },
      { r: 2, c: 1, rowspan: 1, colspan: 1, text: '22' },
      { r: 2, c: 2, rowspan: 1, colspan: 1, text: '998' },
      { r: 3, c: 0, rowspan: 1, colspan: 1, text: 'Achroite' },
      { r: 3, c: 1, rowspan: 1, colspan: 1, text: '98' },
      { r: 3, c: 2, rowspan: 1, colspan: 1, text: '1196' },
    ]
    return grid
  }

  it('extracts merges and texts relative to the selection', () => {
    const header = extractHeaderTemplate(source(), {
      startRow: 0,
      startColumn: 0,
      endRow: 1,
      endColumn: 2,
    })!
    expect(header.rows).toBe(2)
    expect(header.cols).toBe(3)
    expect(header.cells).toEqual([
      { r: 0, c: 0, rowspan: 2, colspan: 1, text: 'Vessel' },
      { r: 0, c: 1, rowspan: 1, colspan: 2, text: 'Year' },
      { r: 1, c: 1, rowspan: 1, colspan: 1, text: 'Built' },
      { r: 1, c: 2, rowspan: 1, colspan: 1, text: 'Gross' },
    ])
  })

  it('replaces only the chosen rectangle and keeps the data rows', () => {
    const target = source()
    target.cells = target.cells.map((cell) => (cell.r >= 2 ? cell : { ...cell, text: 'old' }))
    const header = extractHeaderTemplate(source(), {
      startRow: 0,
      startColumn: 0,
      endRow: 1,
      endColumn: 2,
    })!
    const out = applyHeaderTemplate(target, header, {
      startRow: 0,
      startColumn: 0,
      endRow: 1,
      endColumn: 2,
    })!
    expect(out.header_rows).toBe(2)
    expect(out.cells.find((cell) => cell.r === 0 && cell.c === 0)?.text).toBe('Vessel')
    expect(out.cells.filter((cell) => cell.verified && cell.r < 2)).toHaveLength(4)
    expect(out.cells.find((cell) => cell.r === 2 && cell.c === 0)?.text).toBe('Achilles')
  })

  it('refuses a selection that cuts a merge', () => {
    expect(
      extractHeaderTemplate(source(), { startRow: 0, startColumn: 1, endRow: 0, endColumn: 1 }),
    ).toBeNull()
  })

  it('with a taller header it moves the data down instead of overwriting them', () => {
    const header = extractHeaderTemplate(source(), {
      startRow: 0,
      startColumn: 0,
      endRow: 1,
      endColumn: 2,
    })!
    const target = emptyGrid(3, 3)
    target.cells = [
      { r: 0, c: 0, rowspan: 1, colspan: 1, text: 'old header' },
      { r: 0, c: 1, rowspan: 1, colspan: 1, text: '' },
      { r: 0, c: 2, rowspan: 1, colspan: 1, text: '' },
      { r: 1, c: 0, rowspan: 1, colspan: 1, text: 'first ship' },
      { r: 1, c: 1, rowspan: 1, colspan: 1, text: '22' },
      { r: 1, c: 2, rowspan: 1, colspan: 1, text: '998' },
      { r: 2, c: 0, rowspan: 1, colspan: 1, text: 'second ship' },
      { r: 2, c: 1, rowspan: 1, colspan: 1, text: '98' },
      { r: 2, c: 2, rowspan: 1, colspan: 1, text: '1196' },
    ]
    const out = applyHeaderTemplate(target, header, {
      startRow: 0,
      startColumn: 0,
      endRow: 0,
      endColumn: 2,
    })!
    expect(out.rows).toBe(4)
    expect(out.cells.find((cell) => cell.r === 2 && cell.c === 0)?.text).toBe('first ship')
    expect(out.cells.find((cell) => cell.r === 3 && cell.c === 0)?.text).toBe('second ship')
  })

  it('does not delete an extra column when the sheet has more than the header', () => {
    const header = extractHeaderTemplate(source(), {
      startRow: 0,
      startColumn: 0,
      endRow: 1,
      endColumn: 2,
    })!
    const target = emptyGrid(3, 4)
    target.cells = target.cells.map((cell) => ({ ...cell, text: cell.c === 3 ? 'keep' : '' }))
    const out = applyHeaderTemplate(target, header, {
      startRow: 0,
      startColumn: 0,
      endRow: 0,
      endColumn: 3,
    })!
    expect(out.cols).toBe(4)
    expect(out.cells.find((cell) => cell.r === 3 && cell.c === 3)?.text).toBe('keep')
  })
})

describe('confini: rifiuto e inserimento', () => {
  /** 2x3 grid with recognisable text in every cell. */
  const g3 = (): TableGrid => {
    const base = emptyGrid(2, 3)
    return {
      ...base,
      vlines: [0, 0.3, 0.6, 1],
      hlines: [0, 0.5, 1],
      cells: base.cells.map((c) => ({ ...c, text: `${c.r}${c.c}` })),
    }
  }

  it('refusing a boundary merges the two columns and joins the text', () => {
    const out = dropBoundary(g3(), 'v', 1)!
    expect(out.cols).toBe(2)
    expect(out.vlines).toEqual([0, 0.6, 1])
    const at = (r: number, c: number) => out.cells.find((x) => x.r === r && x.c === c)
    // Columns 0 and 1 were a single one on the page: the text is concatenated.
    expect(at(0, 0)?.text).toBe('00 01')
    expect(at(1, 0)?.text).toBe('10 11')
    // The third column shifts left and keeps its own text.
    expect(at(0, 1)?.text).toBe('02')
  })

  it('a merged cell that crosses the boundary loses a column, not the text', () => {
    const merged = mergeRange(g3(), 0, 0, 0, 1)!
    const out = dropBoundary(merged, 'v', 1)!
    const spanning = out.cells.find((c) => c.r === 0 && c.c === 0)!
    expect(spanning.colspan).toBe(1)
    expect(spanning.text).toBe('00')
  })

  it('refuses the ambiguous merge instead of choosing it for the user', () => {
    // A vertically merged cell on column 0 and single cells on column 1: merging the two columns
    // has no single outcome.
    const merged = mergeRange(g3(), 0, 0, 1, 0)!
    expect(dropBoundary(merged, 'v', 1)).toBeNull()
  })

  it('does not touch the outer edges: they are the outline of the content, not boundaries', () => {
    expect(dropBoundary(g3(), 'v', 0)).toBeNull()
    expect(dropBoundary(g3(), 'v', 3)).toBeNull()
  })

  it('inserting a boundary splits the column and leaves the text on the left', () => {
    const out = insertBoundary(g3(), 'v', 0.45)!
    expect(out.cols).toBe(4)
    expect(out.vlines).toEqual([0, 0.3, 0.45, 0.6, 1])
    const at = (r: number, c: number) => out.cells.find((x) => x.r === r && x.c === c)
    expect(at(0, 1)?.text).toBe('01')
    expect(at(0, 2)?.text).toBe('')
    expect(at(0, 3)?.text).toBe('02')
  })

  it('inserting and then refusing the same boundary goes back to the initial number of columns', () => {
    const start = g3()
    const out = dropBoundary(insertBoundary(start, 'v', 0.45)!, 'v', 2)!
    expect(out.cols).toBe(start.cols)
    expect(out.vlines).toEqual(start.vlines)
  })

  it('a boundary outside the content or on top of another is not inserted', () => {
    expect(insertBoundary(g3(), 'v', 0)).toBeNull()
    expect(insertBoundary(g3(), 'v', 1)).toBeNull()
    expect(insertBoundary(g3(), 'v', 0.3)).toBeNull()
  })

  it('works identically on the rows', () => {
    const out = dropBoundary(g3(), 'h', 1)!
    expect(out.rows).toBe(1)
    expect(out.hlines).toEqual([0, 1])
    expect(out.cells.find((c) => c.r === 0 && c.c === 0)?.text).toBe('00 10')
  })
})

describe('inserting a track', () => {
  /** 3x4 with explicit geometry, as it would come out of the detector. */
  const g4 = (): TableGrid => {
    const base = emptyGrid(3, 4)
    return {
      ...base,
      vlines: [0, 0.25, 0.5, 0.75, 1],
      hlines: [0, 1 / 3, 2 / 3, 1],
      cells: base.cells.map((c) => ({ ...c, text: `${c.r}${c.c}` })),
    }
  }

  /** The contract the backend verifies: increasing boundaries in (0, 1). */
  const increasing = (values: number[]) => values.every((v, i) => i === 0 || v > values[i - 1])

  const at = (out: TableGrid, r: number, c: number) => out.cells.find((x) => x.r === r && x.c === c)

  it('gives the new boundary a positive width, not an overlapping track', () => {
    const out = insertTrack(g4(), 'col', 2)
    expect(out.cols).toBe(5)
    expect(out.vlines).toHaveLength(6)
    expect(increasing(out.vlines!)).toBe(true)
    // The new track takes half of its neighbour: column 2 becomes 0.5–0.625.
    expect(out.vlines!.slice(2, 4)).toEqual([0.5, 0.625])
    expect(at(out, 0, 2)?.text).toBe('')
    expect(at(out, 0, 3)?.text).toBe('02')
  })

  it('works at the head, where there is no room outside the crop', () => {
    const out = insertTrack(g4(), 'col', 0)
    expect(out.cols).toBe(5)
    expect(out.vlines![0]).toBe(0)
    expect(increasing(out.vlines!)).toBe(true)
    expect(at(out, 0, 0)?.text).toBe('')
    expect(at(out, 0, 1)?.text).toBe('00')
  })

  it('funziona in coda', () => {
    const out = insertTrack(g4(), 'col', 4)
    expect(out.cols).toBe(5)
    expect(out.vlines![out.vlines!.length - 1]).toBe(1)
    expect(increasing(out.vlines!)).toBe(true)
    expect(out.cells.filter((x) => x.c === 4)).toHaveLength(3)
  })

  it('holds identically on the rows', () => {
    const out = insertTrack(g4(), 'row', 1)
    expect(out.rows).toBe(4)
    expect(out.hlines).toHaveLength(5)
    expect(increasing(out.hlines!)).toBe(true)
    expect(out.cells.filter((x) => x.r === 1)).toHaveLength(4)
  })

  it('leaves no holes: every position has its cell', () => {
    for (const axis of ['row', 'col'] as const) {
      for (const index of [0, 1, 3, 4]) {
        const out = insertTrack(g4(), axis, index)
        expect(out.cells).toHaveLength(out.rows * out.cols)
      }
    }
  })

  it('keeps the bent boundaries aligned with the new cardinality', () => {
    const base: TableGrid = {
      ...g4(),
      row_columns: Array.from({ length: 3 }, () => [0.25, 0.5, 0.75]),
      row_columns_proven: Array.from({ length: 3 }, () => [true, true, true]),
    }

    // Column: every row gains an inner boundary, not proven.
    const byCol = insertTrack(base, 'col', 1)
    expect(byCol.row_columns).toHaveLength(3)
    for (const row of byCol.row_columns!) {
      expect(row).toHaveLength(byCol.cols - 1)
      expect(increasing(row)).toBe(true)
    }
    expect(byCol.row_columns_proven![0]).toEqual([true, false, true, true])

    // Row: one more row, same number of inner boundaries.
    const byRow = insertTrack(base, 'row', 1)
    expect(byRow.row_columns).toHaveLength(4)
    for (const row of byRow.row_columns!) expect(row).toHaveLength(byRow.cols - 1)
    expect(byRow.row_columns_proven![1]).toEqual([false, false, false])
  })
})

describe('the bent boundaries follow every change of structure', () => {
  /** The same rules the backend applies to PUT /blocks/{id}/table. */
  const valid = (grid: TableGrid) => {
    const increasing = (values: number[]) => values.every((v, i) => i === 0 || v > values[i - 1])
    if (grid.vlines?.length) {
      expect(grid.vlines).toHaveLength(grid.cols + 1)
      expect(increasing(grid.vlines)).toBe(true)
    }
    if (grid.hlines?.length) {
      expect(grid.hlines).toHaveLength(grid.rows + 1)
      expect(increasing(grid.hlines)).toBe(true)
    }
    if (grid.row_columns?.length) {
      expect(grid.row_columns).toHaveLength(grid.rows)
      expect(grid.row_columns_proven).toHaveLength(grid.rows)
      for (const [i, row] of grid.row_columns.entries()) {
        expect(row).toHaveLength(grid.cols - 1)
        expect(increasing(row)).toBe(true)
        expect(grid.row_columns_proven![i]).toHaveLength(row.length)
      }
    }
  }

  /** 3x4 with bent boundaries, as a detection persists them. */
  const withColumns = (): TableGrid => ({
    ...emptyGrid(3, 4),
    vlines: [0, 0.25, 0.5, 0.75, 1],
    hlines: [0, 1 / 3, 2 / 3, 1],
    row_columns: Array.from({ length: 3 }, (_, r) => [
      0.24 + r * 0.01,
      0.49 + r * 0.01,
      0.74 + r * 0.01,
    ]),
    row_columns_proven: Array.from({ length: 3 }, () => [true, true, true]),
  })

  it('inserting and removing a track', () => {
    for (const axis of ['row', 'col'] as const) {
      for (const at of [0, 2, 4]) {
        const inserted = insertTrack(withColumns(), axis, at)
        valid(inserted)
        valid(deleteTrack(inserted, axis, 1)!)
      }
    }
  })

  it('adding and refusing a boundary', () => {
    const byColumn = insertBoundary(withColumns(), 'v', 0.4)!
    valid(byColumn)
    valid(dropBoundary(byColumn, 'v', 2)!)

    const byRow = insertBoundary(withColumns(), 'h', 0.5)!
    valid(byRow)
    valid(dropBoundary(byRow, 'h', 1)!)
  })

  it('without bent boundaries it invents none', () => {
    const plain: TableGrid = { ...emptyGrid(3, 4), vlines: [0, 0.25, 0.5, 0.75, 1] }
    const out = insertTrack(plain, 'col', 1)
    expect(out.row_columns ?? []).toHaveLength(0)
    expect(out.vlines).toHaveLength(out.cols + 1)
  })
})

describe('splitting a column on the separator', () => {
  /** 4 rows x 3 columns with register text in column 1. */
  const register = (): TableGrid => {
    const base = emptyGrid(4, 3)
    const texts = [
      ['', 'Doris .. (Br)', '1'],
      ['', 'Aagtekerk .. (Ne)', '2'],
      ['', 'Nettuno', '3'],
      ['', '', '4'],
    ]
    return {
      ...base,
      header_rows: 1,
      vlines: [0, 0.2, 0.6, 1],
      hlines: [0, 0.25, 0.5, 0.75, 1],
      cells: base.cells.map((c) => ({
        ...c,
        text: texts[c.r][c.c],
        source: 'ocr' as const,
        verified: false,
      })),
    }
  }

  const at = (grid: TableGrid, r: number, c: number) =>
    grid.cells.find((x) => x.r === r && x.c === c)

  it('splits from the right, preserving a compound name', () => {
    const grid = register()
    grid.cells = grid.cells.map((cell) =>
      cell.r === 1 && cell.c === 1 ? { ...cell, text: 'Acton Manor Br' } : cell,
    )
    const out = splitColumn(grid, 1, { separator: ' ', fromRight: true })!
    expect(at(out, 1, 1)?.text).toBe('Acton Manor')
    expect(at(out, 1, 2)?.text).toBe('Br')
    expect(at(out, 1, 3)?.text).toBe('2')
  })

  it('limits the split to the chosen rows, leaving a merged header intact', () => {
    const grid = register()
    grid.cells = grid.cells
      .map((cell) =>
        cell.r === 0 && cell.c === 1 ? { ...cell, rowspan: 2, text: 'VESSEL Owner' } : cell,
      )
      .filter((cell) => !(cell.r === 1 && cell.c === 1))
    // The window already proposes the first data row: a merged header must not force the user to
    // correct the range by hand.
    expect(splitStartRow(grid, 1)).toBe(2)
    const fromDefault = splitColumn(grid, 1, { separator: ' ', startRow: splitStartRow(grid, 1) })!
    expect(fromDefault).not.toBeNull()
    const out = splitColumn(grid, 1, { separator: ' ', startRow: 2, endRow: 3 })!
    expect(out).not.toBeNull()
    expect(at(out, 0, 1)?.text).toBe('VESSEL Owner')
    expect(at(out, 0, 1)?.rowspan).toBe(2)
    expect(at(out, 2, 1)?.text).toBe('Nettuno')
    expect(splitColumn(grid, 1, { separator: ' ', startRow: 1, endRow: 3 })).toBeNull()
    expect(splitColumn(grid, 1, { separator: ' ', startRow: 3, endRow: 2 })).toBeNull()
  })

  it('divides into two columns on the space and leaves the rest in place', () => {
    const out = splitColumn(register(), 1, { separator: ' ' })!
    expect(out.cols).toBe(4)
    expect(at(out, 1, 1)?.text).toBe('Aagtekerk')
    expect(at(out, 1, 2)?.text).toBe('.. (Ne)')
    // The right-hand column shifts and its text is not lost.
    expect(at(out, 1, 3)?.text).toBe('2')
    // Rows without a separator: untouched.
    expect(at(out, 2, 1)?.text).toBe('Nettuno')
    expect(at(out, 2, 2)?.text).toBe('')
  })

  it('splits the header too when the data are really divided', () => {
    const grid = emptyGrid(4, 3)
    grid.rows = 4
    grid.cols = 3
    grid.cells = [
      { r: 0, c: 0, rowspan: 2, colspan: 1, text: 'Vessel', source: 'model' },
      { r: 0, c: 1, rowspan: 2, colspan: 1, text: 'Fig Reg', source: 'model', verified: true },
      { r: 0, c: 2, rowspan: 2, colspan: 1, text: 'Year', source: 'model' },
      { r: 2, c: 0, rowspan: 1, colspan: 1, text: 'Achilles', source: 'model' },
      { r: 2, c: 1, rowspan: 1, colspan: 1, text: 'Ge G', source: 'model' },
      { r: 2, c: 2, rowspan: 1, colspan: 1, text: '22', source: 'model' },
      { r: 3, c: 0, rowspan: 1, colspan: 1, text: 'Achroite', source: 'model' },
      { r: 3, c: 1, rowspan: 1, colspan: 1, text: 'Br Sw', source: 'model' },
      { r: 3, c: 2, rowspan: 1, colspan: 1, text: '98', source: 'model' },
    ]
    const out = splitColumn(grid, 1, {
      separator: ' ',
      splitHeader: true,
      startRow: splitStartRow(grid, 1),
    })!
    expect(at(out, 0, 1)?.text).toBe('Fig')
    expect(at(out, 0, 1)?.rowspan).toBe(2)
    expect(at(out, 0, 2)?.text).toBe('Reg')
    expect(at(out, 0, 2)?.rowspan).toBe(2)
    expect(out.cells.some((cell) => cell.r === 1 && cell.c === 2)).toBe(false)
    expect(at(out, 2, 1)?.text).toBe('Ge')
    expect(at(out, 2, 2)?.text).toBe('G')
    expect(at(out, 3, 1)?.text).toBe('Br')
    expect(at(out, 3, 2)?.text).toBe('Sw')
  })

  it('distributes a vertically merged header over the rows it occupies', () => {
    const grid = emptyGrid(4, 4)
    grid.cells = [
      { r: 0, c: 0, rowspan: 2, colspan: 1, text: 'Vessel', source: 'model' },
      { r: 0, c: 1, rowspan: 2, colspan: 1, text: 'Fig Reg', source: 'model' },
      { r: 0, c: 2, rowspan: 2, colspan: 1, text: 'Year blt', source: 'model' },
      { r: 0, c: 3, rowspan: 1, colspan: 2, text: 'Tons', source: 'model' },
      { r: 1, c: 3, rowspan: 1, colspan: 1, text: 'Gross', source: 'model' },
      { r: 1, c: 4, rowspan: 1, colspan: 1, text: 'Net', source: 'model' },
      { r: 2, c: 0, rowspan: 1, colspan: 1, text: 'Achilles', source: 'model' },
      { r: 2, c: 1, rowspan: 1, colspan: 1, text: 'Ge', source: 'model' },
      { r: 2, c: 2, rowspan: 1, colspan: 1, text: '22', source: 'model' },
      { r: 2, c: 3, rowspan: 1, colspan: 1, text: '998', source: 'model' },
      { r: 2, c: 4, rowspan: 1, colspan: 1, text: '591', source: 'model' },
      { r: 3, c: 0, rowspan: 1, colspan: 1, text: 'Achroite', source: 'model' },
      { r: 3, c: 1, rowspan: 1, colspan: 1, text: 'Br', source: 'model' },
      { r: 3, c: 2, rowspan: 1, colspan: 1, text: '98', source: 'model' },
      { r: 3, c: 3, rowspan: 1, colspan: 1, text: '1196', source: 'model' },
      { r: 3, c: 4, rowspan: 1, colspan: 1, text: '710', source: 'model' },
    ]
    const out = splitHeaderAcrossRows(grid, 2, { separator: ' ' })!
    expect(out.cols).toBe(grid.cols)
    expect(at(out, 0, 2)?.text).toBe('Year')
    expect(at(out, 0, 2)?.rowspan).toBe(1)
    expect(at(out, 1, 2)?.text).toBe('blt')
    expect(at(out, 1, 2)?.rowspan).toBe(1)
    expect(at(out, 2, 2)?.text).toBe('22')
  })

  it('runs of spaces are a single separator', () => {
    const grid = register()
    grid.cells = grid.cells.map((c) =>
      c.r === 1 && c.c === 1 ? { ...c, text: 'Aagtekerk   ..   (Ne)' } : c,
    )
    const out = splitColumn(grid, 1, { separator: ' ' })!
    expect(at(out, 1, 1)?.text).toBe('Aagtekerk')
    expect(at(out, 1, 2)?.text).toBe('.. (Ne)')
  })

  it('with three columns the extra pieces stay joined in the last one', () => {
    const out = splitColumn(register(), 1, { separator: ' ', maxParts: 3 })!
    expect(out.cols).toBe(5)
    // "Doris .. (Br)" over three columns: Doris | .. | (Br)
    expect(at(out, 0, 1)?.text).toBe('Doris')
    expect(at(out, 0, 2)?.text).toBe('..')
    expect(at(out, 0, 3)?.text).toBe('(Br)')

    const many: TableGrid = {
      ...register(),
      cells: register().cells.map((c) =>
        c.r === 1 && c.c === 1 ? { ...c, text: 'uno due tre quattro' } : c,
      ),
    }
    const capped = splitColumn(many, 1, { separator: ' ', maxParts: 2 })!
    expect(capped.cols).toBe(4)
    expect(at(capped, 1, 1)?.text).toBe('uno')
    expect(at(capped, 1, 2)?.text).toBe('due tre quattro')
  })

  it('a comma divides the same way', () => {
    const grid = register()
    grid.cells = grid.cells.map((c) =>
      c.r === 1 && c.c === 1 ? { ...c, text: 'Aagtekerk, 1924, Ne' } : c,
    )
    const out = splitColumn(grid, 1, { separator: ',' })!
    expect(at(out, 1, 1)?.text).toBe('Aagtekerk')
    expect(at(out, 1, 2)?.text).toBe('1924, Ne')
  })

  it('the divided text must be looked at again: it does not stay verified', () => {
    const grid = register()
    grid.cells = grid.cells.map((c) => (c.r === 1 && c.c === 1 ? { ...c, verified: true } : c))
    const out = splitColumn(grid, 1, { separator: ' ' })!
    expect(at(out, 1, 1)?.verified).toBe(false)
    expect(at(out, 1, 1)?.source).toBe('manual')
    // The row that was not split keeps its history.
    expect(at(out, 2, 1)?.source).toBe('ocr')
  })

  it('geometry and bent boundaries follow the new columns', () => {
    const out = splitColumn(register(), 1, { separator: ' ' })!
    expect(out.vlines).toHaveLength(out.cols + 1)
    expect((out.vlines ?? []).every((v, i, all) => i === 0 || v > all[i - 1])).toBe(true)
    expect(out.phantom_cols).toEqual([])
  })

  it('refuses to divide a column inside a merged cell', () => {
    const merged = mergeRange(register(), 0, 1, 0, 2)!
    expect(splitColumn(merged, 1, { separator: ' ' })).toBeNull()
    // An empty separator is not a separator.
    expect(splitColumn(register(), 1, { separator: '' })).toBeNull()
    expect(splitColumn(register(), 9, { separator: ' ' })).toBeNull()
  })
})

describe('the other column operations', () => {
  /** 4 rows x 3 columns: 0 and 1 can be merged, 2 cannot. */
  const g = (): TableGrid => {
    const base = emptyGrid(4, 3)
    const texts = [
      ['Doris', '.. (Br)', '1'],
      ['Aagtekerk', '.. (Ne)', '2'],
      ['', '', '3'],
      ['  Ysabel   1924 ', '\t(Br) ', '4'],
    ]
    return {
      ...base,
      vlines: [0, 0.3, 0.6, 1],
      hlines: [0, 0.25, 0.5, 0.75, 1],
      cells: base.cells.map((c) => ({
        ...c,
        text: texts[c.r][c.c],
        source: 'ocr' as const,
        verified: false,
      })),
    }
  }
  const at = (grid: TableGrid, r: number, c: number) =>
    grid.cells.find((x) => x.r === r && x.c === c)

  it('joining two columns merges them into one, with the chosen separator', () => {
    const out = joinColumns(g(), 0, { separator: ' ' })!
    expect(out.cols).toBe(2)
    expect(at(out, 0, 0)?.text).toBe('Doris .. (Br)')
    expect(at(out, 1, 0)?.text).toBe('Aagtekerk .. (Ne)')
    // The right-hand column shifts and is not lost.
    expect(at(out, 0, 1)?.text).toBe('1')
    // Empty rows stay empty: no separator is invented.
    expect(at(out, 2, 0)?.text).toBe('')
    expect(out.vlines).toHaveLength(out.cols + 1)
  })

  it('joining does not leave verified what it rewrote', () => {
    const out = joinColumns(g(), 0, { separator: ' ' })!
    expect(at(out, 0, 0)?.verified).toBe(false)
    expect(at(out, 0, 0)?.source).toBe('manual')
  })

  it('refuses to join when the merge would be ambiguous', () => {
    // A vertically merged cell on column 0 and single cells on column 1.
    const merged = mergeRange(g(), 0, 0, 1, 0)!
    expect(joinColumns(merged, 0, { separator: ' ' })).toBeNull()
    expect(joinColumns(g(), 2, { separator: ' ' })).toBeNull()
  })

  it('normalises double spaces, tabs and spaces at the edges', () => {
    const out = normalizeColumn(g(), 0)!
    expect(at(out, 3, 0)?.text).toBe('Ysabel 1924')
    // The column next to it is not touched.
    expect(at(out, 3, 1)?.text).toBe('\t(Br) ')
    expect(at(out, 0, 0)?.text).toBe('Doris')
  })

  it('normalising does not eat the line breaks: they are lines of the page', () => {
    const grid = g()
    grid.cells = grid.cells.map((c) =>
      c.r === 0 && c.c === 0 ? { ...c, text: '  Doris  \n  .. (Br) ' } : c,
    )
    const out = normalizeColumn(grid, 0)!
    expect(at(out, 0, 0)?.text).toBe('Doris\n.. (Br)')
  })

  it('maiuscole, minuscole e iniziale maiuscola', () => {
    expect(at(transformColumnCase(g(), 0, 'upper')!, 0, 0)?.text).toBe('DORIS')
    expect(at(transformColumnCase(g(), 0, 'lower')!, 0, 0)?.text).toBe('doris')
    expect(at(transformColumnCase(g(), 1, 'upper')!, 0, 1)?.text).toBe('.. (BR)')
    const grid = g()
    grid.cells = grid.cells.map((c) =>
      c.r === 0 && c.c === 0 ? { ...c, text: 'aagtekerk van nederland' } : c,
    )
    expect(at(transformColumnCase(grid, 0, 'title')!, 0, 0)?.text).toBe('Aagtekerk Van Nederland')
  })

  it('fills down only the given rows', () => {
    const grid = g()
    const out = fillDown(grid, 0, 0, 2)!
    expect(at(out, 1, 0)?.text).toBe('Doris')
    expect(at(out, 2, 0)?.text).toBe('Doris')
    // Outside the range it stays as it was (row 3 is the dirty one).
    expect(at(out, 3, 0)?.text).toBe('  Ysabel   1924 ')
    // The column next to it is not touched.
    expect(at(out, 1, 1)?.text).toBe('.. (Ne)')
    expect(fillDown(grid, 0, 3, 1)).toBeNull()
  })

  it('filling does not enter the positions covered by a merged cell', () => {
    const merged = mergeRange(g(), 1, 0, 2, 0)!
    const out = fillDown(merged, 0, 0, 3)!
    // Row 1 is inside a vertically merged cell: it is not rewritten.
    expect(at(out, 1, 0)?.text).toBe('Aagtekerk')
    expect(out.cells.find((c) => c.r === 1 && c.c === 0)?.rowspan).toBe(2)
  })
})

describe('merging cells without losing text', () => {
  const g = (): TableGrid => {
    const base = emptyGrid(3, 3)
    const texts = [
      ['Nave', '', ''],
      ['Doris', '.. (Br)', '1'],
      ['Aagtekerk', '', '2'],
    ]
    return { ...base, cells: base.cells.map((c) => ({ ...c, text: texts[c.r][c.c] })) }
  }

  it('passes when the only text is the one that survives', () => {
    expect(mergeKeepsEveryText(g(), 0, 0, 0, 1)).toBe(true)
    expect(mergeKeepsEveryText(g(), 2, 1, 2, 2)).toBe(true)
  })

  it('accepts a single value even when it is not in the corner, but refuses several values', () => {
    // Row 1: two cells with text.
    expect(mergeKeepsEveryText(g(), 1, 1, 1, 2)).toBe(false)
    // Row 2: the text is in the cell next to the anchor, which is empty: when merging, the text
    // can be brought into the anchor without loss.
    expect(mergeKeepsEveryText(g(), 2, 1, 2, 2)).toBe(true)
    // Vertically: the anchor is full, but there is another value below.
    expect(mergeKeepsEveryText(g(), 1, 0, 2, 0)).toBe(false)
    // And vertically, when there is nothing below, merging is safe.
    expect(mergeKeepsEveryText(g(), 1, 1, 2, 1)).toBe(true)
  })

  it('a range of empty cells only passes', () => {
    expect(mergeKeepsEveryText(g(), 0, 1, 0, 2)).toBe(true)
  })
})

describe('setVerified', () => {
  it('marks only the cells with text inside the range', () => {
    const grid = emptyGrid(2, 3)
    grid.cells = grid.cells.map((c) => (c.c < 2 ? { ...c, text: `${c.r}${c.c}` } : c))
    const out = setVerified(grid, { startRow: 0, startColumn: 1, endRow: 1, endColumn: 2 }, true)
    const v = (r: number, c: number) => out.cells.find((x) => x.r === r && x.c === c)?.verified
    expect([v(0, 0), v(0, 1), v(1, 1), v(0, 2)]).toEqual([undefined, true, true, undefined])
    expect(
      setVerified(out, { startRow: 0, startColumn: 0, endRow: 1, endColumn: 2 }, false).cells.some(
        (x) => x.verified,
      ),
    ).toBe(false)
  })
})
