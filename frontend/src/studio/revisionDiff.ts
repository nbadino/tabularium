/**
 * Pure diff helper for comparing two persisted page revision snapshots.
 *
 * Uses `charDiff` from `consensus.ts` for character-level text diffs and compares linked
 * table grids cell by cell so the Page history drawer can show inline deletions/insertions
 * and table cell updates.
 */
import type { PageRevisionSnapshot, PageRevisionSnapshotBlock, TableGrid } from '../lib/types'
import { charDiff, type DiffPart } from './consensus'

export interface TableCellDiff {
  r: number
  c: number
  oldText: string
  newText: string
  parts: DiffPart[]
}

export interface BlockRevisionDiff {
  key: string
  blockNumber: number
  label: string
  oldLabel?: string
  kind: 'added' | 'removed' | 'text' | 'table'
  textParts?: DiffPart[]
  cellDiffs?: TableCellDiff[]
  gridSizeChanged?: {
    oldRows: number
    oldCols: number
    newRows: number
    newCols: number
  }
}

function cellMap(
  grid: TableGrid | null | undefined,
): Map<string, { r: number; c: number; text: string }> {
  const map = new Map<string, { r: number; c: number; text: string }>()
  if (!grid?.cells) return map
  for (const cell of grid.cells) {
    map.set(`${cell.r}:${cell.c}`, { r: cell.r, c: cell.c, text: String(cell.text ?? '') })
  }
  return map
}

function diffTables(
  oldGrid: TableGrid | null | undefined,
  newGrid: TableGrid | null | undefined,
): {
  cellDiffs: TableCellDiff[]
  gridSizeChanged?: BlockRevisionDiff['gridSizeChanged']
} {
  const oldCells = cellMap(oldGrid)
  const newCells = cellMap(newGrid)
  const coords = new Set<string>([...oldCells.keys(), ...newCells.keys()])
  const cellDiffs: TableCellDiff[] = []

  const sorted = [...coords]
    .map((key) => {
      const [r, c] = key.split(':').map(Number)
      return { key, r, c }
    })
    .sort((a, b) => a.r - b.r || a.c - b.c)

  for (const { key, r, c } of sorted) {
    const oldText = oldCells.get(key)?.text ?? ''
    const newText = newCells.get(key)?.text ?? ''
    if (oldText !== newText) {
      cellDiffs.push({
        r,
        c,
        oldText,
        newText,
        parts: charDiff(oldText, newText),
      })
    }
  }

  const oldRows = oldGrid?.rows ?? 0
  const oldCols = oldGrid?.cols ?? 0
  const newRows = newGrid?.rows ?? 0
  const newCols = newGrid?.cols ?? 0
  const gridSizeChanged =
    oldRows !== newRows || oldCols !== newCols ? { oldRows, oldCols, newRows, newCols } : undefined

  return { cellDiffs, gridSizeChanged }
}

function blockKey(block: PageRevisionSnapshotBlock, fallbackIdx: number): string {
  return block.id != null ? `id:${block.id}` : `idx:${block.order_idx ?? fallbackIdx}`
}

/**
 * Compute block-level and table-cell diffs from `fromSnap` (earlier revision) to `toSnap` (current).
 */
export function diffSnapshots(
  fromSnap: PageRevisionSnapshot,
  toSnap: PageRevisionSnapshot,
): BlockRevisionDiff[] {
  const oldBlocks = fromSnap.blocks ?? []
  const newBlocks = toSnap.blocks ?? []

  const oldByKey = new Map<string, { block: PageRevisionSnapshotBlock; idx: number }>()
  oldBlocks.forEach((block, idx) => {
    oldByKey.set(blockKey(block, idx), { block, idx })
  })

  const newByKey = new Map<string, { block: PageRevisionSnapshotBlock; idx: number }>()
  newBlocks.forEach((block, idx) => {
    newByKey.set(blockKey(block, idx), { block, idx })
  })

  const diffs: BlockRevisionDiff[] = []

  // Walk current blocks first so ordering matches the current page
  newBlocks.forEach((next, idx) => {
    const key = blockKey(next, idx)
    const prevEntry = oldByKey.get(key)
    const blockNumber = (next.order_idx ?? idx) + 1

    if (!prevEntry) {
      const isTable = next.label === 'Table' || Boolean(next.grid)
      diffs.push({
        key,
        blockNumber,
        label: next.label,
        kind: 'added',
        textParts: !isTable && next.content ? [{ text: next.content, kind: 'ins' }] : undefined,
        cellDiffs: isTable && next.grid ? diffTables(null, next.grid).cellDiffs : undefined,
      })
      return
    }

    const prev = prevEntry.block
    const isTable =
      next.label === 'Table' || prev.label === 'Table' || Boolean(next.grid || prev.grid)

    if (isTable) {
      const { cellDiffs, gridSizeChanged } = diffTables(prev.grid, next.grid)
      const labelChanged = prev.label !== next.label
      if (cellDiffs.length > 0 || gridSizeChanged || labelChanged) {
        diffs.push({
          key,
          blockNumber,
          label: next.label,
          oldLabel: labelChanged ? prev.label : undefined,
          kind: 'table',
          cellDiffs,
          gridSizeChanged,
        })
      }
      return
    }

    const oldText = prev.content ?? ''
    const newText = next.content ?? ''
    const labelChanged = prev.label !== next.label
    if (oldText !== newText || labelChanged) {
      diffs.push({
        key,
        blockNumber,
        label: next.label,
        oldLabel: labelChanged ? prev.label : undefined,
        kind: 'text',
        textParts: oldText !== newText ? charDiff(oldText, newText) : undefined,
      })
    }
  })

  // Blocks that were removed between fromSnap and toSnap
  oldBlocks.forEach((prev, idx) => {
    const key = blockKey(prev, idx)
    if (newByKey.has(key)) return
    const blockNumber = (prev.order_idx ?? idx) + 1
    const isTable = prev.label === 'Table' || Boolean(prev.grid)
    diffs.push({
      key,
      blockNumber,
      label: prev.label,
      kind: 'removed',
      textParts: !isTable && prev.content ? [{ text: prev.content, kind: 'del' }] : undefined,
      cellDiffs: isTable && prev.grid ? diffTables(prev.grid, null).cellDiffs : undefined,
    })
  })

  return diffs
}
