/**
 * The bridge between our table model and Univer.
 *
 * Pure functions, testable without a browser: the integration's risk is here, not in the React
 * component. The bridge does not import the sheet's graphics runtime.
 *
 * Three things stay **ours**, and Univer never sees them:
 *
 * 1. **The geometry** (`vlines`/`hlines`, the bent boundaries): it is measured on the scan's
 *    crop, not on the spreadsheet.
 * 2. **The per-cell metadata** (`source`, `verified`): Univer owns text, style and merges — not
 *    who wrote the text nor whether a human confirmed it. It is the training data, so it is not
 *    delegated.
 * 3. **The phantom columns** and the declared header rows: they are properties of the document,
 *    not of the calculation grid. The header rows, however, *are visible*: they become frozen and
 *    bold.
 */
import type { ICellData, IWorkbookData, IWorksheetData } from '@univerjs/core'
import type { LocaleType } from '@univerjs/core'
import type { TableCell, TableGrid } from './types'

/**
 * Univer's `CellValueType.STRING` and `BooleanNumber.TRUE/FALSE`.
 *
 * Importing the enum here would drag Univer's runtime into a module that must stay pure (and
 * testable in Node): the values are those declared by the enum, not numbers chosen by us.
 */
const CELL_STRING = 1
const TRUE = 1
const FALSE = 0

/** Id of the only sheet: the spreadsheet serves *one* table. */
export const UNIVER_SHEET_ID = 'tab'
/** Id of the header rows' style. */
const HEADER_STYLE_ID = 'tabHeader'

/**
 * In the serialised document the sheets are partial: Univer accepts a snapshot that does not
 * declare everything, and its normalisation supplies the rest.
 */
function worksheetOf(data: IWorkbookData): Partial<IWorksheetData> | undefined {
  return data.sheets?.[UNIVER_SHEET_ID] ?? Object.values(data.sheets ?? {})[0]
}

/**
 * Text of a cell, as a string: Univer holds numbers and booleans, and a cell edited in place
 * can hold a small document (`p`) with no `v`. The document wins: it is what the sheet shows.
 */
export function cellText(cell: Pick<ICellData, 'v' | 'p'> | null | undefined): string {
  const stream = cell?.p?.body?.dataStream
  // A document ends with "\r\n" and separates its lines with "\r".
  if (stream != null) return stream.replace(/\r\n$/, '').replace(/\r/g, '\n')
  return cell?.v == null ? '' : String(cell.v)
}

function textAt(sheet: Partial<IWorksheetData> | undefined, r: number, c: number): string {
  return cellText(sheet?.cellData?.[r]?.[c])
}

/**
 * Our model → Univer's document.
 *
 * Empty cells are not written: in Univer an absent cell is an empty cell, and materialising it
 * would only serve to paint borders that do not exist. The header rows are the exception: they
 * carry the style and so must exist even when empty.
 */
export function gridToUniver(grid: TableGrid): IWorkbookData {
  const rows = Math.max(1, grid.rows)
  const cols = Math.max(1, grid.cols)
  const header = Math.min(Math.max(0, grid.header_rows ?? 0), rows)
  const cellData: IWorksheetData['cellData'] = {}
  const mergeData: IWorksheetData['mergeData'] = []

  for (const cell of grid.cells) {
    if (cell.r >= rows || cell.c >= cols) continue
    const rs = Math.max(1, cell.rowspan ?? 1)
    const cs = Math.max(1, cell.colspan ?? 1)
    if (rs > 1 || cs > 1) {
      mergeData.push({
        startRow: cell.r,
        startColumn: cell.c,
        endRow: cell.r + rs - 1,
        endColumn: cell.c + cs - 1,
      })
    }
    const text = cell.text ?? ''
    const isHeader = cell.r < header
    if (!text && !isHeader) continue
    const entry: ICellData = {}
    if (text) {
      entry.v = text
      entry.t = CELL_STRING
    }
    if (isHeader) entry.s = HEADER_STYLE_ID
    cellData[cell.r] = { ...(cellData[cell.r] ?? {}), [cell.c]: entry }
  }

  return {
    id: 'tabularium-table',
    name: 'Table',
    appVersion: '0.25.1',
    locale: 'enUS' as LocaleType,
    styles: { [HEADER_STYLE_ID]: { bl: TRUE, bg: { rgb: '#f1f0ec' } } },
    sheetOrder: [UNIVER_SHEET_ID],
    sheets: {
      [UNIVER_SHEET_ID]: {
        id: UNIVER_SHEET_ID,
        name: 'Table',
        tabColor: '',
        hidden: FALSE,
        freeze: { xSplit: 0, ySplit: header, startRow: header, startColumn: 0 },
        rowCount: rows,
        columnCount: cols,
        zoomRatio: 1,
        scrollTop: 0,
        scrollLeft: 0,
        defaultColumnWidth: 96,
        defaultRowHeight: 24,
        mergeData,
        cellData,
        rowData: {},
        columnData: {},
        rowHeader: { width: 46 },
        columnHeader: { height: 22 },
        showGridlines: TRUE,
      },
    },
  }
}

/**
 * The way back: from Univer's document to our model.
 *
 * `previous` is the grid we started from: it serves to bring back onto the reapplied merges the
 * metadata Univer does not know, and to preserve the geometry. A cell whose text has changed goes
 * back to `source: 'manual'` and not verified — it is a human correction to confirm.
 */
export function univerToGrid(data: IWorkbookData, previous: TableGrid): TableGrid {
  const sheet = worksheetOf(data)
  const rows = Math.max(1, sheet?.rowCount ?? previous.rows)
  const cols = Math.max(1, sheet?.columnCount ?? previous.cols)

  const spans = new Map<string, { rs: number; cs: number }>()
  const covered = new Set<string>()
  for (const range of sheet?.mergeData ?? []) {
    const rs = range.endRow - range.startRow + 1
    const cs = range.endColumn - range.startColumn + 1
    if (rs < 1 || cs < 1) continue
    spans.set(`${range.startRow}:${range.startColumn}`, { rs, cs })
    for (let r = range.startRow; r <= range.endRow; r++) {
      for (let c = range.startColumn; c <= range.endColumn; c++) {
        if (r !== range.startRow || c !== range.startColumn) covered.add(`${r}:${c}`)
      }
    }
  }

  const before = new Map(previous.cells.map((cell) => [`${cell.r}:${cell.c}`, cell]))
  const cells: TableCell[] = []
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (covered.has(`${r}:${c}`)) continue
      const text = textAt(sheet, r, c)
      const old = before.get(`${r}:${c}`)
      const span = spans.get(`${r}:${c}`)
      const unchanged = old ? (old.text ?? '') === text : false
      cells.push({
        r,
        c,
        rowspan: span?.rs ?? 1,
        colspan: span?.cs ?? 1,
        text,
        // Untouched cells preserve provenance; manual non-empty edits auto-verify.
        source: unchanged ? old?.source : 'manual',
        verified: unchanged ? old?.verified ?? false : text.trim() !== '',
        verification_source: unchanged ? old?.verification_source ?? null : null,
      })
    }
  }

  return {
    ...previous,
    rows,
    cols,
    cells,
    // The geometry does not live in the sheet: it passes through, trimmed to the new dimensions.
    phantom_cols: previous.phantom_cols.filter((c) => c < cols),
    vlines: (previous.vlines ?? []).filter((_, i) => i <= cols),
    hlines: (previous.hlines ?? []).filter((_, i) => i <= rows),
  }
}

/** Fingerprint of the model: it serves to avoid rewriting on the server what is already there. */
export function univerGridSignature(grid: TableGrid): string {
  return JSON.stringify([
    grid.rows,
    grid.cols,
    grid.phantom_cols,
    grid.header_rows ?? 0,
    grid.cells.map((cell) => [
      cell.r,
      cell.c,
      cell.rowspan,
      cell.colspan,
      cell.text,
      cell.source ?? '',
      cell.verified ?? false,
    ]),
    grid.misprints ?? [],
    grid.vlines ?? [],
    grid.hlines ?? [],
    grid.row_columns ?? [],
    grid.row_columns_proven ?? [],
  ])
}
