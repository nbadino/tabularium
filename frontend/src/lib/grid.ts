/** Helpers on table grids: physical matrix, merge, split, resize. */
import type { HeaderTemplate, TableCell, TableGrid } from './types'
import { toFractionGlyphs } from './fractions'

/**
 * Normalise grids coming from previous versions of the backend. `phantom_cols` was added after
 * the first persisted format and can therefore be missing in responses already saved.
 */
export function normalizeTableGrid(value: TableGrid): TableGrid {
  return {
    ...value,
    rows: Number(value.rows) || 0,
    cols: Number(value.cols) || 0,
    cells: Array.isArray(value.cells) ? value.cells : [],
    phantom_cols: Array.isArray(value.phantom_cols) ? value.phantom_cols : [],
    header_rows: Math.max(0, Math.min(20, Number(value.header_rows) || 0)),
  }
}

/** Map every physical position (r,c) to the logical cell that covers it. */
export function ownerMap(grid: TableGrid): (TableCell | undefined)[][] {
  const map: (TableCell | undefined)[][] = Array.from({ length: grid.rows }, () =>
    Array(grid.cols).fill(undefined),
  )
  for (const cell of grid.cells) {
    for (let rr = cell.r; rr < cell.r + cell.rowspan; rr++) {
      for (let cc = cell.c; cc < cell.c + cell.colspan; cc++) {
        if (rr < grid.rows && cc < grid.cols) map[rr][cc] = cell
      }
    }
  }
  return map
}

function isSingular(cell: TableCell | undefined): cell is TableCell {
  return !!cell && cell.rowspan === 1 && cell.colspan === 1
}

/**
 * Extract a selection as a self-contained header, keeping merges and texts relative to its
 * corner. It refuses merges that cross the edge: a partial selection does not describe a reusable
 * structure.
 */
export function extractHeaderTemplate(
  grid: TableGrid,
  selection: { startRow: number; startColumn: number; endRow: number; endColumn: number },
): HeaderTemplate | null {
  const minR = Math.max(0, Math.min(selection.startRow, selection.endRow))
  const maxR = Math.min(grid.rows - 1, Math.max(selection.startRow, selection.endRow))
  const minC = Math.max(0, Math.min(selection.startColumn, selection.endColumn))
  const maxC = Math.min(grid.cols - 1, Math.max(selection.startColumn, selection.endColumn))
  if (maxR < minR || maxC < minC) return null

  const map = ownerMap(grid)
  const logical = new Map<string, TableCell>()
  for (let r = minR; r <= maxR; r++) {
    for (let c = minC; c <= maxC; c++) {
      const owner = map[r]?.[c]
      if (!owner) continue
      const inside = owner.r >= minR && owner.c >= minC
        && owner.r + owner.rowspan - 1 <= maxR
        && owner.c + owner.colspan - 1 <= maxC
      if (!inside) return null
      logical.set(`${owner.r}:${owner.c}`, owner)
    }
  }
  // Materialise the empty positions too: the applied header must replace the whole rectangle, not
  // leave holes with previous cells.
  for (let r = minR; r <= maxR; r++) {
    for (let c = minC; c <= maxC; c++) {
      if (!logical.has(`${r}:${c}`) && !map[r]?.[c]) logical.set(`${r}:${c}`, { r, c, rowspan: 1, colspan: 1, text: '' })
    }
  }
  return {
    rows: maxR - minR + 1,
    cols: maxC - minC + 1,
    cells: [...logical.values()]
      .sort((a, b) => a.r - b.r || a.c - b.c)
      .map((cell) => ({
        r: cell.r - minR,
        c: cell.c - minC,
        rowspan: cell.rowspan,
        colspan: cell.colspan,
        text: cell.text ?? '',
      })),
  }
}

/**
 * Replace a rectangle with a known header. The starting point is the selected corner; the data
 * below stays intact.
 */
export function applyHeaderTemplate(
  grid: TableGrid,
  header: HeaderTemplate,
  selection: { startRow: number; startColumn: number; endRow: number; endColumn: number },
): TableGrid | null {
  const startRow = Math.max(0, Math.min(selection.startRow, selection.endRow))
  const startColumn = Math.max(0, Math.min(selection.startColumn, selection.endColumn))
  const selectedEndRow = Math.max(selection.startRow, selection.endRow)
  if (startRow < 0 || startColumn < 0 || header.rows < 1 || header.cols < 1) return null

  // The selected rectangle is what gets replaced. When the known header is taller or wider, the
  // difference becomes a real insertion/removal: the data rows below shift, they are not
  // overwritten.
  let adjusted: TableGrid = grid
  const rowDelta = header.rows - (selectedEndRow - startRow + 1)
  if (rowDelta > 0) {
    for (let i = 0; i < rowDelta; i++) adjusted = insertTrack(adjusted, 'row', selectedEndRow + 1 + i)
  } else if (rowDelta < 0) {
    for (let i = 0; i < -rowDelta; i++) {
      const next = deleteTrack(adjusted, 'row', startRow + header.rows)
      if (!next) return null
      adjusted = next
    }
  }
  const endRow = startRow + header.rows - 1
  const endColumn = startColumn + header.cols - 1
  const grown = growGrid(adjusted, Math.max(adjusted.rows, endRow + 1), Math.max(adjusted.cols, endColumn + 1))
  const map = ownerMap(grown)
  const toRemove = new Set<TableCell>()
  for (let r = startRow; r <= endRow; r++) {
    for (let c = startColumn; c <= endColumn; c++) {
      const owner = map[r]?.[c]
      if (!owner) continue
      const fullyInside = owner.r >= startRow && owner.c >= startColumn
        && owner.r + owner.rowspan - 1 <= endRow
        && owner.c + owner.colspan - 1 <= endColumn
      if (!fullyInside) return null
      toRemove.add(owner)
    }
  }
  const cells: TableCell[] = grown.cells.filter((cell) => !toRemove.has(cell))
  for (const cell of header.cells) {
    if (cell.r < 0 || cell.c < 0 || cell.r + cell.rowspan > header.rows || cell.c + cell.colspan > header.cols) return null
    cells.push({
      r: startRow + cell.r,
      c: startColumn + cell.c,
      rowspan: cell.rowspan,
      colspan: cell.colspan,
      text: cell.text,
      source: 'manual',
      verified: true,
      verification_source: null,
    })
  }
  return {
    ...grown,
    cells,
    header_rows: startRow === 0 ? Math.max(grown.header_rows ?? 0, header.rows) : grown.header_rows,
  }
}

/**
 * Merge the selected rectangular area into a single cell. It requires every position of the area
 * to be covered by a single 1x1 cell.
 */
export function mergeRange(
  grid: TableGrid,
  r1: number,
  c1: number,
  r2: number,
  c2: number,
): TableGrid | null {
  const minR = Math.min(r1, r2)
  const maxR = Math.max(r1, r2)
  const minC = Math.min(c1, c2)
  const maxC = Math.max(c1, c2)
  const map = ownerMap(grid)

  for (let rr = minR; rr <= maxR; rr++) {
    for (let cc = minC; cc <= maxC; cc++) {
      const owner = map[rr]?.[cc]
      if (!isSingular(owner) || owner.r !== rr || owner.c !== cc) return null
    }
  }

  // The geometric anchor is at the top left, but for a vertical header the text can be in the
  // second row (for example `Fig` under an empty cell). In that case keeping it is safe: the
  // range contains a single value. We take the first non-empty cell in reading order.
  const textCell = (() => {
    for (let rr = minR; rr <= maxR; rr++) {
      for (let cc = minC; cc <= maxC; cc++) {
        const cell = map[rr]?.[cc]
        if (cell && (cell.text ?? '').trim() !== '') return cell
      }
    }
    return map[minR][minC] ?? { r: minR, c: minC, rowspan: 1, colspan: 1, text: '' }
  })()
  const cells = grid.cells.filter(
    (cell) =>
      !(
        cell.r >= minR &&
        cell.r <= maxR &&
        cell.c >= minC &&
        cell.c <= maxC &&
        cell.rowspan === 1 &&
        cell.colspan === 1
      ),
  )
  cells.push({
    r: minR,
    c: minC,
    rowspan: maxR - minR + 1,
    colspan: maxC - minC + 1,
    text: textCell.text,
    source: textCell.source,
    verified: textCell.verified,
    verification_source: textCell.verification_source,
  })
  return { ...grid, cells }
}

/** Split a merged cell into its single positions. Returns null when not merged. */
export function splitCell(grid: TableGrid, r: number, c: number): TableGrid | null {
  const owner = ownerMap(grid)[r]?.[c]
  if (!owner || (owner.rowspan === 1 && owner.colspan === 1)) return null
  const cells = grid.cells.filter((cell) => cell !== owner)
  for (let rr = owner.r; rr < owner.r + owner.rowspan; rr++) {
    for (let cc = owner.c; cc < owner.c + owner.colspan; cc++) {
      cells.push({
        r: rr,
        c: cc,
        rowspan: 1,
        colspan: 1,
        text: rr === owner.r && cc === owner.c ? owner.text : '',
      })
    }
  }
  return { ...grid, cells }
}

/** Resize the grid (truncating spans and discarding cells outside the area). */
export function resizeGrid(grid: TableGrid, rows: number, cols: number): TableGrid {
  const cells = grid.cells
    .filter((c) => c.r < rows && c.c < cols)
    .map((c) => ({
      ...c,
      rowspan: Math.min(c.rowspan, rows - c.r),
      colspan: Math.min(c.colspan, cols - c.c),
    }))
  return {
    rows,
    cols,
    cells,
    phantom_cols: grid.phantom_cols.filter((i) => i < cols),
    vlines: Array.from({ length: cols + 1 }, (_, i) => grid.vlines?.[i] ?? i / cols),
    hlines: Array.from({ length: rows + 1 }, (_, i) => grid.hlines?.[i] ?? i / rows),
  }
}

/**
 * Resize while filling: the new positions — or those left uncovered — become empty 1x1 cells.
 * `resizeGrid` truncates but does not create: in the spreadsheet an added row or column must be
 * writable at once, not appear as a row of holes that cannot be selected.
 */
export function growGrid(grid: TableGrid, rows: number, cols: number): TableGrid {
  const resized = resizeGrid(grid, rows, cols)
  const map = ownerMap(resized)
  const cells: TableCell[] = [...resized.cells]
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!map[r]?.[c]) cells.push({ r, c, rowspan: 1, colspan: 1, text: '' })
    }
  }
  return { ...resized, cells }
}

/**
 * Uniform boundaries over `count` tracks: the fallback geometry when the grid does not carry a
 * usable one.
 */
function uniformLines(count: number): number[] {
  return Array.from({ length: count + 1 }, (_, i) => i / count)
}

/** The inner boundaries of a row/column, without the two edges of the content. */
function innerBoundaries(lines: number[] | undefined, count: number): number[] {
  if (count < 1) return []
  const full = lines && lines.length === count + 1 ? lines : uniformLines(count)
  return full.slice(1, count)
}

/** The bent boundaries in the form the contract requires. */
type RowColumns = { row_columns: number[][]; row_columns_proven: boolean[][] }
type RowColumnsPatch = Partial<RowColumns>
interface RowColumnsShape {
  columns: number[][]
  proven: boolean[][]
}

/** The bent boundaries of a grid, or `null` when there are none or they do not add up. */
function rowColumnsShape(grid: TableGrid): RowColumnsShape | null {
  const columns = grid.row_columns ?? []
  const expected = Math.max(0, grid.cols - 1)
  if (!columns.length || columns.length !== grid.rows) return null
  if (!columns.every((row) => row.length === expected)) return null
  // The provenance can be missing: without it, every boundary is not proven.
  const given = grid.row_columns_proven ?? []
  const proven =
    given.length === columns.length && given.every((row, i) => row.length === columns[i].length)
      ? given
      : columns.map((row) => row.map(() => false))
  return { columns: columns.map((row) => [...row]), proven: proven.map((row) => [...row]) }
}

/**
 * Apply to the bent boundaries the same change made to the straight ones.
 *
 * They serve to draw the real polyline and to fill the cells: when the structure changes they
 * must change with it. Skipping the step leaves the old cardinality and the backend rejects the
 * save ("cardinalità dei confini interni non valida") — a second 400 behind the one of the
 * `vlines`. `{}` when the grid carries none: nothing to update.
 */
function withRowColumns(
  grid: TableGrid,
  edit: (shape: RowColumnsShape) => RowColumns,
): RowColumnsPatch {
  const shape = rowColumnsShape(grid)
  return shape ? edit(shape) : {}
}

/**
 * Insert into every row the inner boundary `index`, marked not proven. `value` receives the two
 * boundaries the row really has around that point.
 */
function insertRowColumn(
  shape: RowColumnsShape,
  index: number,
  value: (lo: number, hi: number) => number,
): RowColumns {
  const columns = shape.columns.map((row) => {
    const lo = index === 0 ? 0 : row[index - 1]
    const hi = index === row.length ? 1 : row[index]
    const out = [...row]
    out.splice(index, 0, value(lo, hi))
    return out
  })
  const proven = shape.proven.map((row) => {
    const out = [...row]
    out.splice(index, 0, false)
    return out
  })
  return { row_columns: columns, row_columns_proven: proven }
}

/** Remove from every row the inner boundary `index`. */
function removeRowColumn(shape: RowColumnsShape, index: number): RowColumns {
  return {
    row_columns: shape.columns.map((row) => row.filter((_, i) => i !== index)),
    row_columns_proven: shape.proven.map((row) => row.filter((_, i) => i !== index)),
  }
}

/** Add a row of boundaries at position `at`, not proven. */
function insertRowColumnRow(shape: RowColumnsShape, at: number, row: number[]): RowColumns {
  const columns = [...shape.columns]
  const proven = [...shape.proven]
  columns.splice(at, 0, [...row])
  proven.splice(at, 0, row.map(() => false))
  return { row_columns: columns, row_columns_proven: proven }
}

/** Remove the row of boundaries `at`. */
function removeRowColumnRow(shape: RowColumnsShape, at: number): RowColumns {
  return {
    row_columns: shape.columns.filter((_, i) => i !== at),
    row_columns_proven: shape.proven.filter((_, i) => i !== at),
  }
}

/**
 * Insert an empty track (row or column) at position `at`, shifting the following ones and
 * widening the merged cells that cross the point. `at` can equal the number of tracks: it
 * appends.
 */
export function insertTrack(grid: TableGrid, axis: 'row' | 'col', at: number): TableGrid {
  const isRow = axis === 'row'
  const count = isRow ? grid.rows : grid.cols
  if (count < 1) return grid
  const pos = Math.max(0, Math.min(at, count))
  const start = (c: TableCell) => (isRow ? c.r : c.c)
  const span = (c: TableCell) => (isRow ? c.rowspan : c.colspan)
  const key = isRow ? 'r' : 'c'
  const spanKey = isRow ? 'rowspan' : 'colspan'

  const cells = grid.cells.map((cell) => {
    const s = start(cell)
    if (s >= pos) return { ...cell, [key]: s + 1 } as TableCell
    if (s + span(cell) > pos) return { ...cell, [spanKey]: span(cell) + 1 } as TableCell
    return cell
  })

  const source = (isRow ? grid.hlines : grid.vlines) ?? []
  const lines = source.length === count + 1 ? [...source] : uniformLines(count)

  // The new boundary is derived from the neighbouring track **downstream** (upstream only when
  // appending): the new track takes half the width of the one next to it. Repeating an existing
  // boundary would instead give a zero-width track — two overlapping boundaries the boundary
  // contract refuses, exactly as `insertBoundary` refuses a boundary right up against another.
  const boundary = Math.min(pos + 1, count)
  lines.splice(boundary, 0, (lines[boundary - 1] + lines[boundary]) / 2)

  const rows = isRow ? grid.rows + 1 : grid.rows
  const cols = isRow ? grid.cols : grid.cols + 1
  const next: TableGrid = {
    ...grid,
    rows,
    cols,
    cells,
    phantom_cols: isRow
      ? grid.phantom_cols
      : grid.phantom_cols.map((i) => (i >= pos ? i + 1 : i)),
    vlines: isRow ? grid.vlines : lines,
    hlines: isRow ? lines : grid.hlines,
    ...withRowColumns(grid, (shape) =>
      isRow
        ? insertRowColumnRow(shape, pos, innerBoundaries(grid.vlines, grid.cols))
        : insertRowColumn(shape, boundary - 1, (lo, hi) => (lo + hi) / 2),
    ),
  }

  // The new track has no ink: where no cell covers it — no merge crossed it by widening — an
  // empty cell is born, otherwise the model is left with a hole OTSL cannot represent.
  const map = ownerMap(next)
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (!map[r][c]) cells.push({ r, c, rowspan: 1, colspan: 1, text: '' })
    }
  }
  return next
}

/**
 * Delete the track `at` (0-based). The text of the cells there is LOST: the UI asks for
 * confirmation. The merged cells that cross the track shrink; the following ones shift. null when
 * the track does not exist or is the last one left.
 */
export function deleteTrack(grid: TableGrid, axis: 'row' | 'col', at: number): TableGrid | null {
  const isRow = axis === 'row'
  const count = isRow ? grid.rows : grid.cols
  if (at < 0 || at >= count || count < 2) return null
  const start = (c: TableCell) => (isRow ? c.r : c.c)
  const span = (c: TableCell) => (isRow ? c.rowspan : c.colspan)
  const key = isRow ? 'r' : 'c'
  const spanKey = isRow ? 'rowspan' : 'colspan'

  const cells: TableCell[] = []
  for (const cell of grid.cells) {
    const s = start(cell)
    const e = s + span(cell) - 1
    if (e < at || s > at) {
      // Entirely before or entirely after: only a possible shift.
      cells.push(s > at ? ({ ...cell, [key]: s - 1 } as TableCell) : cell)
      continue
    }
    // It crosses the deleted track: it shrinks (or moves its anchor).
    if (span(cell) > 1) {
      const nextSpan = span(cell) - 1
      if (nextSpan === 0) continue // only the deleted track was wide
      cells.push({
        ...cell,
        [key]: s > at ? s - 1 : s,
        [spanKey]: nextSpan,
      } as TableCell)
    }
    // start === at && span === 1: the deleted cell, its text is lost.
  }

  const lines = [...((isRow ? grid.hlines : grid.vlines) ?? [])]
  if (lines.length === count + 1) lines.splice(at + 1, 1)

  return {
    ...grid,
    rows: isRow ? grid.rows - 1 : grid.rows,
    cols: isRow ? grid.cols : grid.cols - 1,
    cells,
    phantom_cols: isRow
      ? grid.phantom_cols
      : grid.phantom_cols.filter((i) => i !== at).map((i) => (i > at ? i - 1 : i)),
    vlines: isRow ? grid.vlines : lines,
    hlines: isRow ? lines : grid.hlines,
    // The deleted column takes its bent boundary with it (the straight ones remove it in
    // `lines`); the deleted row takes its row with it.
    ...withRowColumns(grid, (shape) =>
      isRow ? removeRowColumnRow(shape, at) : removeRowColumn(shape, at),
    ),
  }
}

/** Cells sorted by (r, c), useful for rendering and comparisons. */
export function sortedCells(grid: TableGrid): TableCell[] {
  return [...grid.cells].sort((a, b) => a.r - b.r || a.c - b.c)
}

/** Empty grid (all 1x1 cells without text). */
export function emptyGrid(rows: number, cols: number): TableGrid {
  const cells: TableCell[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      cells.push({ r, c, rowspan: 1, colspan: 1, text: '' })
    }
  }
  return {
    rows,
    cols,
    cells,
    phantom_cols: [],
    vlines: Array.from({ length: cols + 1 }, (_, i) => i / cols),
    hlines: Array.from({ length: rows + 1 }, (_, i) => i / rows),
  }
}

/** Axis to act on: vertical boundaries (columns) or horizontal ones (rows). */
export type Axis = 'v' | 'h'

/**
 * Reject the inner boundary `index`, merging the two tracks it separates.
 *
 * It is the counterpart of "the detector made this boundary up": the proposal is corrected by
 * removing a line, not by redrawing the grid.
 *
 * The text of the two merged cells is concatenated, because that is what happened physically on
 * the page: two columns the detector had separated were a single one. Returns `null` when the
 * merge would be **ambiguous** — two merged cells with a different extent on the other axis —
 * instead of choosing on the user's behalf: there the merged cell must be split first.
 */
export function dropBoundary(grid: TableGrid, axis: Axis, index: number): TableGrid | null {
  const count = axis === 'v' ? grid.cols : grid.rows
  if (index < 1 || index > count - 1 || count < 2) return null

  const start = (c: TableCell) => (axis === 'v' ? c.c : c.r)
  const span = (c: TableCell) => (axis === 'v' ? c.colspan : c.rowspan)
  const cross = (c: TableCell) => (axis === 'v' ? c.r : c.c)
  const crossSpan = (c: TableCell) => (axis === 'v' ? c.rowspan : c.colspan)
  // The two merged tracks both collapse onto `index - 1`.
  const remap = (j: number) => (j < index ? j : j - 1)

  const moved = grid.cells.map((cell) => {
    const from = remap(start(cell))
    const to = remap(start(cell) + span(cell) - 1)
    const next = { ...cell, [axis === 'v' ? 'c' : 'r']: from } as TableCell
    return { ...next, [axis === 'v' ? 'colspan' : 'rowspan']: to - from + 1 } as TableCell
  })

  // The only possible collision: two distinct cells both ending up on index-1.
  const out: TableCell[] = []
  const pending = new Map<string, TableCell>()
  for (const cell of moved) {
    if (start(cell) !== index - 1) {
      out.push(cell)
      continue
    }
    const key = `${cross(cell)}:${crossSpan(cell)}`
    const twin = pending.get(key)
    if (!twin) {
      pending.set(key, cell)
      continue
    }
    const text = [twin.text, cell.text].map((s) => s.trim()).filter(Boolean).join(' ')
    pending.set(key, {
      ...twin,
      text,
      [axis === 'v' ? 'colspan' : 'rowspan']: Math.max(span(twin), span(cell)),
    } as TableCell)
  }
  const anchored = [...pending.values()]
  // Two cells with a different extent on the other axis cannot be merged.
  const seen = new Set<number>()
  for (const cell of anchored) {
    if (seen.has(cross(cell))) return null
    for (let k = cross(cell); k < cross(cell) + crossSpan(cell); k++) seen.add(k)
  }

  const lines = axis === 'v' ? grid.vlines : grid.hlines
  const kept = (lines ?? []).filter((_, i) => i !== index)
  return {
    ...grid,
    rows: axis === 'h' ? grid.rows - 1 : grid.rows,
    cols: axis === 'v' ? grid.cols - 1 : grid.cols,
    cells: [...out, ...anchored],
    phantom_cols:
      axis === 'v'
        ? grid.phantom_cols.filter((i) => i !== index - 1).map((i) => (i >= index ? i - 1 : i))
        : grid.phantom_cols,
    vlines: axis === 'v' ? kept : grid.vlines,
    hlines: axis === 'h' ? kept : grid.hlines,
    // The two merged tracks become one: the bent boundary that separated them no longer exists.
    // The rows collapse onto `index - 1`, so the row of boundaries `index` is removed.
    ...withRowColumns(grid, (shape) =>
      axis === 'v' ? removeRowColumn(shape, index - 1) : removeRowColumnRow(shape, index),
    ),
  }
}

/**
 * Insert a boundary at the normalised position `at`, breaking the track that contains it. It is
 * the gesture "the detector did not see a column here".
 *
 * The text stays in the left (or top) track: moving it halfway would be a guess, and the
 * annotator moves it where it goes. Returns `null` when `at` falls outside the content or on an
 * existing boundary.
 */
export function insertBoundary(grid: TableGrid, axis: Axis, at: number): TableGrid | null {
  const lines = [...((axis === 'v' ? grid.vlines : grid.hlines) ?? [])]
  if (lines.length < 2) return null
  if (at <= lines[0] || at >= lines[lines.length - 1]) return null
  const index = lines.findIndex((v) => v > at)
  if (index < 1) return null
  // A boundary right up against another separates nothing and creates an empty track.
  const tooClose = Math.abs(at - lines[index]) < 1e-4 || Math.abs(at - lines[index - 1]) < 1e-4
  if (tooClose) return null

  const track = index - 1 // traccia spezzata
  // Where the boundary falls inside the track, in proportion: it serves to propose the same point
  // to the bent boundaries, not a centre the user did not choose.
  const ratio = (at - lines[index - 1]) / (lines[index] - lines[index - 1])
  const start = (c: TableCell) => (axis === 'v' ? c.c : c.r)
  const span = (c: TableCell) => (axis === 'v' ? c.colspan : c.rowspan)
  const key = axis === 'v' ? 'c' : 'r'
  const spanKey = axis === 'v' ? 'colspan' : 'rowspan'

  const cells: TableCell[] = []
  for (const cell of grid.cells) {
    const from = start(cell)
    const to = from + span(cell) - 1
    if (to < track) {
      cells.push(cell)
    } else if (from > track) {
      cells.push({ ...cell, [key]: from + 1 } as TableCell)
    } else if (span(cell) > 1) {
      // The cell crosses the broken track: it widens by one.
      cells.push({ ...cell, [spanKey]: span(cell) + 1 } as TableCell)
    } else {
      cells.push(cell)
      cells.push({ ...cell, [key]: from + 1, text: '' } as TableCell)
    }
  }

  lines.splice(index, 0, at)
  return {
    ...grid,
    rows: axis === 'h' ? grid.rows + 1 : grid.rows,
    cols: axis === 'v' ? grid.cols + 1 : grid.cols,
    cells,
    phantom_cols:
      axis === 'v' ? grid.phantom_cols.map((i) => (i > track ? i + 1 : i)) : grid.phantom_cols,
    vlines: axis === 'v' ? lines : grid.vlines,
    hlines: axis === 'h' ? lines : grid.hlines,
    // The new track is born from the broken `track`: it inherits that one's bent boundaries, not
    // proven, so the polyline stays readable.
    ...withRowColumns(grid, (shape) =>
      axis === 'v'
        ? insertRowColumn(shape, track, (lo, hi) => lo + ratio * (hi - lo))
        : insertRowColumnRow(shape, index, shape.columns[track]),
    ),
  }
}

export interface SplitColumnOptions {
  /**
   * Literal separator. A space splits on runs of spaces (in the register a cell often has two
   * spaces where the eye sees one).
   */
  separator: string
  /** Into how many columns to split at most. 2 = one new column. */
  maxParts?: number
  fromRight?: boolean
  startRow?: number
  endRow?: number
  /**
   * Also split the column's header when its text uses the same separator and at least one data
   * row is actually split.
   */
  splitHeader?: boolean
}

const MAX_SPLIT_PARTS = 8

/**
 * First row "Split by separator" can treat, 0-based.
 *
 * The declared header rows are not data. When the model has not declared them, the merged cells
 * that occupy the beginning of the column are skipped anyway: they are multi-column headers, not
 * values to split. Stopping at the first unmerged row avoids skipping by mistake a merged cell
 * that appears further down, in the body of the table.
 */
export function splitStartRow(grid: TableGrid, at: number): number {
  if (at < 0 || at >= grid.cols || grid.rows < 1) return 0
  const map = ownerMap(grid)
  let row = Math.min(grid.rows - 1, Math.max(0, grid.header_rows ?? 0))
  while (row < grid.rows) {
    const owner = map[row]?.[at]
    if (!owner || (owner.rowspan <= 1 && owner.colspan <= 1)) break
    row += 1
  }
  return Math.min(row, grid.rows - 1)
}

/**
 * The pieces of a text, at most `maxParts`.
 *
 * A space splits on *runs* of spaces: in the register a cell often has two spaces where the eye
 * sees one, and "Doris  .. (Br)" must give two pieces, not four. A literal separator, instead, is
 * never recomposed: the rest is kept **as it was**, spaces included — reassembling it with `join`
 * would eat the space after the comma of "Aagtekerk, 1924, Ne".
 */
function splitParts(text: string, separator: string, maxParts: number, fromRight = false): string[] {
  const trimmed = text.trim()
  if (!trimmed) return ['']
  if (separator === ' ') {
    const parts = trimmed.split(/\s+/).filter((part) => part !== '')
    if (fromRight && parts.length > maxParts) return [parts.slice(0, parts.length - maxParts + 1).join(' '), ...parts.slice(parts.length - maxParts + 1)]
    return parts.length > maxParts
      ? [...parts.slice(0, maxParts - 1), parts.slice(maxParts - 1).join(' ')]
      : parts
  }
  const parts: string[] = []
  let rest = trimmed
  for (let k = 1; k < maxParts; k++) {
    const cut = fromRight ? rest.lastIndexOf(separator) : rest.indexOf(separator)
    if (cut < 0) break
    if (fromRight) {
      parts.unshift(rest.slice(cut + separator.length))
      rest = rest.slice(0, cut)
    } else {
      parts.push(rest.slice(0, cut))
      rest = rest.slice(cut + separator.length)
    }
  }
  if (fromRight) parts.unshift(rest)
  else parts.push(rest)
  return parts.map((part) => part.trim()).filter((part) => part !== '')
}

/**
 * The header that can follow the splitting of the data. Only a cell that occupies a single column
 * is accepted: a header already merged over several columns is a deliberate grouping, not text to
 * break. The vertical `rowspan`, instead, is normal in two-row headers and is preserved.
 */
function splitHeaderFor(
  grid: TableGrid,
  at: number,
  separator: string,
  maxParts: number,
  fromRight: boolean,
): { anchor: TableCell; parts: string[] } | null {
  const firstDataRow = splitStartRow(grid, at)
  if (firstDataRow < 1) return null
  const map = ownerMap(grid)
  for (let r = 0; r < firstDataRow; r++) {
    const anchor = map[r]?.[at]
    if (!anchor || anchor.c !== at || anchor.colspan !== 1) continue
    const parts = splitParts(anchor.text ?? '', separator, maxParts, fromRight)
    if (parts.length > 1) return { anchor, parts }
  }
  return null
}

/**
 * Rewrite the header over the columns just inserted. The empty cells created by the insertion are
 * replaced by a single header with the same `rowspan`, so the vertical alignment stays that of
 * the neighbouring columns.
 */
function applyHeaderSplit(
  grid: TableGrid,
  at: number,
  header: { anchor: TableCell; parts: string[] },
): TableGrid {
  const { anchor, parts } = header
  const headerEnd = anchor.r + anchor.rowspan
  const cells = grid.cells
    .filter((cell) => !(cell.c > at && cell.c < at + parts.length && cell.r >= anchor.r && cell.r < headerEnd))
    .map((cell) =>
      cell.r === anchor.r && cell.c === at
        ? { ...cell, text: parts[0], source: 'manual' as const, verified: false, verification_source: null }
        : cell,
    )
  for (let k = 1; k < parts.length; k++) {
    cells.push({
      ...anchor,
      c: at + k,
      text: parts[k],
      source: 'manual',
      verified: false,
      verification_source: null,
    })
  }
  return { ...grid, cells }
}

/**
 * Header cell that anchors a column and can be distributed over the rows it occupies. It is the
 * case of "Year blt" on two header rows.
 */
export function splitHeaderAcrossRows(
  grid: TableGrid,
  at: number,
  options: { separator: string; fromRight?: boolean },
): TableGrid | null {
  if (at < 0 || at >= grid.cols || !options.separator) return null
  const firstDataRow = splitStartRow(grid, at)
  if (firstDataRow < 1) return null
  const map = ownerMap(grid)
  let anchor: TableCell | null = null
  for (let r = 0; r < firstDataRow; r++) {
    const candidate = map[r]?.[at]
    if (candidate?.c === at && candidate.colspan === 1 && candidate.rowspan > 1) {
      anchor = candidate
      break
    }
  }
  if (!anchor) return null
  const parts = splitParts(anchor.text ?? '', options.separator, Math.min(MAX_SPLIT_PARTS, anchor.rowspan), options.fromRight)
  if (parts.length < 2) return null

  const cells = grid.cells.filter((cell) => !(cell.r === anchor!.r && cell.c === anchor!.c))
  for (let row = 0; row < anchor.rowspan; row++) {
    cells.push({
      ...anchor,
      r: anchor.r + row,
      rowspan: 1,
      text: parts[row] ?? '',
      source: 'manual',
      verified: false,
      verification_source: null,
    })
  }
  return { ...grid, cells }
}

/**
 * Split a column into several columns on the chosen separator.
 *
 * In the registers the same cell holds different things — ship's name, flag, tonnage, type —
 * separated by a space or a comma: separating them is the annotator's first job, and doing it by
 * hand on fifty rows is where alignment errors are born.
 *
 * The new columns are derived **from the width of the one being split** (inserted one at a time
 * right after it, so each takes half of its neighbour): the geometry stays inside the crop, and
 * the `vlines` and the bent boundaries follow, they are not invented.
 *
 * The split text is a **transformation**, not a human correction: the cells that change go back
 * to not verified, because they must be looked at. The rows that do not have the separator stay
 * intact, history included.
 *
 * Returns `null` when the column is covered by a merged cell: there the text is only one and it
 * is not known in which row it would end up. That one is split first.
 */
export function splitColumn(
  grid: TableGrid,
  at: number,
  options: SplitColumnOptions,
): TableGrid | null {
  if (at < 0 || at >= grid.cols) return null
  const separator = options.separator
  if (!separator) return null
  const maxParts = Math.max(2, Math.min(MAX_SPLIT_PARTS, options.maxParts ?? 2))

  const map = ownerMap(grid)
  const rowParts = new Map<number, string[]>()
  const header = options.splitHeader
    ? splitHeaderFor(grid, at, separator, maxParts, Boolean(options.fromRight))
    : null
  let dataWillSplit = false
  const start = options.startRow ?? 0
  const end = options.endRow ?? grid.rows - 1
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end >= grid.rows || start > end) return null
  for (let r = start; r <= end; r++) {
    const owner = map[r]?.[at]
    if (owner && (owner.rowspan > 1 || owner.colspan > 1)) return null
    // Beyond the cap the rest stays joined in the last column: breaking a description into eight
    // columns is not what the user asked for.
    const parts = splitParts(owner?.text ?? '', separator, maxParts, options.fromRight)
    if (parts.length > 1) dataWillSplit = true
    rowParts.set(r, parts)
  }

  // One insertion at a time **at the same position**: the second pushes the first to the right,
  // and the new columns all remain children of the one being split.
  let next = grid
  for (let k = 1; k < maxParts; k++) next = insertTrack(next, 'col', at + 1)

  const cells = next.cells.map((cell) => {
    if (cell.r >= grid.rows || cell.c < at || cell.c >= at + maxParts) return cell
    const parts = rowParts.get(cell.r) ?? []
    if (parts.length < 2) return cell
    const index = cell.c - at
    if (index === 0) {
      return { ...cell, text: parts[0], source: 'manual' as const, verified: false, verification_source: null }
    }
    const text = parts[index] ?? ''
    // Empty stays empty: what has no text is not marked as a correction.
    if (!text) return cell
    return { ...cell, text, source: 'manual' as const, verified: false, verification_source: null }
  })

  const result = { ...next, cells }
  return header && dataWillSplit ? applyHeaderSplit(result, at, header) : result
}

/**
 * A rewritten text is a human correction to verify; when nothing changed, the cell keeps its
 * history.
 */
function withText(cell: TableCell, text: string): TableCell {
  if ((cell.text ?? '') === text) return cell
  return { ...cell, text, source: 'manual' as const, verified: false }
}

/**
 * True when merging that range loses nothing.
 *
 * `mergeRange` can keep the text of the first non-empty cell, but it cannot hold several
 * different values in a single cell. On a register this would almost always be a loss — and
 * moreover the cell would stay `verified` — so the merge is refused instead of choosing for the
 * user. The normal case of headers passes: zero or a single value in the range, even when that
 * value is below the empty top-left corner.
 */
export function mergeKeepsEveryText(
  grid: TableGrid,
  r1: number,
  c1: number,
  r2: number,
  c2: number,
): boolean {
  const minR = Math.min(r1, r2)
  const maxR = Math.max(r1, r2)
  const minC = Math.min(c1, c2)
  const maxC = Math.max(c1, c2)
  let keptText: string | null = null
  for (const cell of grid.cells) {
    if (cell.r < minR || cell.r > maxR || cell.c < minC || cell.c > maxC) continue
    const text = (cell.text ?? '').trim()
    if (!text) continue
    if (keptText != null) return false
    keptText = text
  }
  return true
}

/**
 * The 1x1 cells of a column, with their row. It skips the positions covered by a merged cell:
 * there the text belongs to another cell and is not touched.
 */
function columnCells(grid: TableGrid, at: number): { row: number; cell: TableCell }[] {
  const map = ownerMap(grid)
  const out: { row: number; cell: TableCell }[] = []
  for (let r = 0; r < grid.rows; r++) {
    const owner = map[r]?.[at]
    if (!owner || owner.rowspan > 1 || owner.colspan > 1) continue
    out.push({ row: r, cell: owner })
  }
  return out
}

/**
 * Merge two or more adjacent columns into one, with the chosen separator.
 *
 * It is the inverse of splitting, and it is needed when the detector broke what was a single
 * field on the page. The structure is carried by `dropBoundary`, which knows what happens to
 * merged cells and **refuses** the ambiguous cases instead of choosing: here only the text is
 * redone, taking it from the original columns, because `dropBoundary` joins them with a space and
 * here the user decides the separator.
 */
export function joinColumns(
  grid: TableGrid,
  at: number,
  options: { separator: string; count?: number },
): TableGrid | null {
  const count = Math.max(2, Math.min(4, options.count ?? 2))
  if (at < 0 || at + count > grid.cols) return null
  const separator = options.separator

  // The joined text is read from the starting columns, not from the result.
  const joined = new Map<number, string>()
  for (let r = 0; r < grid.rows; r++) {
    const parts: string[] = []
    for (let k = 0; k < count; k++) {
      const cell = grid.cells.find((c) => c.r === r && c.c === at + k)
      const text = (cell?.text ?? '').trim()
      if (text) parts.push(text)
    }
    joined.set(r, parts.join(separator))
  }

  let next = grid
  for (let k = 1; k < count; k++) {
    const dropped = dropBoundary(next, 'v', at + 1)
    if (!dropped) return null
    next = dropped
  }
  // The comparison is with the **starting** column, not with the result of `dropBoundary`: that
  // one has already concatenated the texts, and compared with it the cell would look "unchanged"
  // and stay verified while its text is a merge.
  const cells = next.cells.map((cell) => {
    if (cell.c !== at || cell.r >= grid.rows) return cell
    const joinedText = joined.get(cell.r) ?? ''
    const original = grid.cells.find((c) => c.r === cell.r && c.c === at)?.text ?? ''
    if (joinedText === original) return cell
    return { ...cell, text: joinedText, source: 'manual' as const, verified: false }
  })
  return { ...next, cells }
}

/**
 * Normalise a column's horizontal spaces: runs of spaces and tabs become one space, and leading
 * and trailing spaces disappear.
 *
 * **Line breaks stay**: on these registers they represent the lines of the page, they are data
 * and not noise. Only the spaces around a line break are removed, since they are layout.
 */
export function normalizeColumn(grid: TableGrid, at: number): TableGrid | null {
  if (at < 0 || at >= grid.cols) return null
  const cells = grid.cells.map((cell) => {
    if (cell.c !== at || cell.rowspan > 1 || cell.colspan > 1) return cell
    const normalized = (cell.text ?? '')
      .replace(/[^\S\n]+/g, ' ')
      .replace(/ *\n */g, '\n')
      .trim()
    return withText(cell, normalized)
  })
  return { ...grid, cells }
}

/** Typed → typographic fractions on a column (see `lib/fractions.ts`). */
export function fractionsColumn(grid: TableGrid, at: number): TableGrid | null {
  if (at < 0 || at >= grid.cols) return null
  const cells = grid.cells.map((cell) =>
    cell.c !== at || cell.rowspan > 1 || cell.colspan > 1 ? cell : withText(cell, toFractionGlyphs(cell.text ?? '')),
  )
  return { ...grid, cells }
}

export type CaseMode = 'upper' | 'lower' | 'title'

/** Upper case, lower case or initial capital on a column. */
export function transformColumnCase(grid: TableGrid, at: number, mode: CaseMode): TableGrid | null {
  if (at < 0 || at >= grid.cols) return null
  const cells = grid.cells.map((cell) => {
    if (cell.c !== at || cell.rowspan > 1 || cell.colspan > 1) return cell
    const text = cell.text ?? ''
    const next =
      mode === 'upper'
        ? text.toUpperCase()
        : mode === 'lower'
          ? text.toLowerCase()
          : text.replace(/\p{L}[\p{L}\p{N}’'-]*/gu, (word) => word[0].toUpperCase() + word.slice(1).toLowerCase())
    return withText(cell, next)
  })
  return { ...grid, cells }
}

/**
 * Propagate a cell's value downwards, from row `from` to row `to` inclusive.
 *
 * It serves for empty headers and for the values that on the page hold for the whole block below
 * them. It does not touch the positions covered by a merged cell: there is no cell to fill there.
 */
export function fillDown(
  grid: TableGrid,
  at: number,
  from: number,
  to: number,
): TableGrid | null {
  if (at < 0 || at >= grid.cols) return null
  // A reversed range is a wrong call, not "nothing to do": it is refused, like the other
  // operations, instead of returning an identical grid that hides the caller's mistake.
  if (from < 0 || from >= grid.rows || to < from) return null
  const first = from
  const last = Math.min(to, grid.rows - 1)
  const source = grid.cells.find((c) => c.r === first && c.c === at)
  if (!source || source.rowspan > 1 || source.colspan > 1) return null
  const text = source.text ?? ''
  const targets = new Set(columnCells(grid, at).filter((c) => c.row > first && c.row <= last).map((c) => c.row))
  const cells = grid.cells.map((cell) =>
    targets.has(cell.r) && cell.c === at ? withText(cell, text) : cell,
  )
  return { ...grid, cells }
}

/**
 * Mark as verified (or not) the cells with text inside the range.
 *
 * It is the annotator's confirmation that the cell matches the scan: the text does not change. A
 * merged cell counts when its origin is in the range; empty cells have nothing to confirm.
 */
export function setVerified(
  grid: TableGrid,
  range: { startRow: number; startColumn: number; endRow: number; endColumn: number },
  verified: boolean,
): TableGrid {
  const cells = grid.cells.map((cell) =>
    cell.r >= range.startRow && cell.r <= range.endRow &&
    cell.c >= range.startColumn && cell.c <= range.endColumn &&
    (cell.text ?? '').trim() !== ''
      ? { ...cell, verified }
      : cell,
  )
  return { ...grid, cells }
}
