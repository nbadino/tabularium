import type { RefObject } from 'react'
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react'
import { useConfirm } from '../../app/confirm'
import { ErrorBoundary } from '../../app/ErrorBoundary'
import {
  IconChevron,
  IconKeyboard,
  IconRedo,
  IconSave,
  IconTable,
  IconUndo,
  IconWarn,
} from '../../app/icons'
import { ErrorNotice, LoadingGrid, Menu, WarnNotice } from '../../app/ui'
import { useI18n } from '../../i18n'
import { apiGet, apiPost } from '../../lib/api'
import { API_BASE } from '../../lib/endpoints'
import { describeError } from '../../lib/errors'
import {
  applyHeaderTemplate,
  deleteTrack,
  emptyGrid,
  extractHeaderTemplate,
  fillDown,
  fractionsColumn,
  insertTrack,
  joinColumns,
  mergeKeepsEveryText,
  mergeRange,
  normalizeColumn,
  setVerified,
  splitCell,
  transformColumnCase,
} from '../../lib/grid'
import type {
  HeaderTemplate,
  KnownTableHeader,
  KnownTableHeadersOut,
  TableCell,
  TableCheck,
  TableChecksOut,
  TableGrid,
  TableGridOut,
} from '../../lib/types'
import { univerGridSignature } from '../../lib/univerGrid'
import { matchesAltShortcut, useVirtualKeyboard } from '../../lib/virtualKeyboard'
import {
  cellBand,
  charDiff,
  confirmGroups,
  disputedCells,
  estimateRowBand,
  type GridConsensus,
  nextDisputedCell,
} from '../consensus'
import { hasNestedDialog, isEditableTarget } from '../shortcutGuard'
import KnownHeaderDialog from './KnownHeaderDialog'
import SplitColumnDialog from './SplitColumnDialog'
import Splitter from './Splitter'
import StructureRepairsMenu from './StructureRepairsMenu'
import TablePageImage from './TablePageImage'
import type { CellChoice, ColumnOp, SheetSelection, TrackOp, UniverController } from './UniverSheet'
import VirtualKeyboardDialog from './VirtualKeyboardDialog'
import VirtualKeyboardStrip from './VirtualKeyboardStrip'

const UniverSheet = lazy(() => import('./UniverSheet'))

function sumErrorMessage(
  check: TableCheck,
  t: (key: string, vars?: Record<string, string | number>) => string,
) {
  const along = check.kind === 'row' ? 1 : 0
  const at = check.cells.map((cell) => `(${cell[along] + 1})`)
  const parts = at.length > 5 ? [at[0], at[1], '…', at[at.length - 1]].join(' + ') : at.join(' + ')
  return t(check.kind === 'row' ? 'table.checkSumErrorColumn' : 'table.checkSumErrorRow', {
    total: check.total[along] + 1,
    parts,
  })
}

/** Cells with text confirmed, out of the total of those that can be confirmed. */
function verifiedCount(grid: TableGrid): { n: number; total: number } {
  const filled = grid.cells.filter((cell) => (cell.text ?? '').trim() !== '')
  return { n: filled.filter((cell) => cell.verified).length, total: filled.length }
}
// An editing gesture involves several Univer commands (opening, confirmation, possible
// conversion): they stay a single step as long as they concern the same cells. The window also
// covers typing that is not very short.
const CELL_COALESCE_MS = 5000

/**
 * Key of the changed positions: several commands produced by the same edit on the same cell go
 * into a single undo step.
 */
function changedCellKey(before: TableGrid, after: TableGrid): string | null {
  const beforeCells = new Map(before.cells.map((cell) => [`${cell.r}:${cell.c}`, cell]))
  const afterCells = new Map(after.cells.map((cell) => [`${cell.r}:${cell.c}`, cell]))
  const positions = new Set([...beforeCells.keys(), ...afterCells.keys()])
  const changed: string[] = []
  for (const position of positions) {
    const a = beforeCells.get(position)
    const b = afterCells.get(position)
    const shape = (cell: typeof a) =>
      cell && [
        cell.text ?? '',
        cell.rowspan,
        cell.colspan,
        cell.source ?? '',
        Boolean(cell.verified),
        cell.verification_source ?? '',
      ]
    if (JSON.stringify(shape(a)) !== JSON.stringify(shape(b))) changed.push(position)
  }
  return changed.length > 0 ? `${before.rows}x${before.cols}:${changed.sort().join(',')}` : null
}

/**
 * Content of the table without the cell's review metadata. It serves to recognise the
 * intermediate states Univer creates during a single edit: same text and same geometry, but
 * `verified` already off.
 */
function gridContentSignature(grid: TableGrid): string {
  return JSON.stringify([
    grid.rows,
    grid.cols,
    grid.header_rows ?? 0,
    grid.phantom_cols,
    grid.cells.map((cell) => [cell.r, cell.c, cell.rowspan, cell.colspan, cell.text ?? '']),
  ])
}

const cellPosition = (cell: TableCell) => `${cell.r}:${cell.c}`

/**
 * Keeps the last verified form of every cell. A text edit makes the cell not verified, but must
 * not erase the previous truth: it serves to restore it when Ctrl+Z goes back to exactly that
 * text.
 */
function updateVerifiedCache(cache: Map<string, TableCell>, before: TableGrid, after: TableGrid) {
  const previous = new Map(before.cells.map((cell) => [cellPosition(cell), cell]))
  for (const cell of after.cells) {
    const old = previous.get(cellPosition(cell))
    if (cell.verified) cache.set(cellPosition(cell), cell)
    else if (old?.verified && (old.text ?? '') === (cell.text ?? ''))
      cache.delete(cellPosition(cell))
  }
}

function restoreVerifiedMetadata(grid: TableGrid, cache: Map<string, TableCell>): TableGrid {
  let changed = false
  const cells = grid.cells.map((cell) => {
    if (cell.verified || (cell.text ?? '').trim() === '') return cell
    const verified = cache.get(cellPosition(cell))
    if (!verified?.verified || (verified.text ?? '') !== (cell.text ?? '')) return cell
    changed = true
    return {
      ...cell,
      source: verified.source,
      verified: true,
      verification_source: verified.verification_source,
    }
  })
  return changed ? { ...grid, cells } : grid
}

function columnName(column: number): string {
  let value = column + 1
  let out = ''
  while (value > 0) {
    value -= 1
    out = String.fromCharCode(65 + (value % 26)) + out
    value = Math.floor(value / 26)
  }
  return out
}

function selectionLabel(selection: SheetSelection): string {
  const start = `${columnName(selection.startColumn)}${selection.startRow + 1}`
  const end = `${columnName(selection.endColumn)}${selection.endRow + 1}`
  return start === end ? start : `${start}:${end}`
}

/**
 * The body of the work view: it loads the grid from the server, owns the boundaries on the ink
 * and mounts the chosen surface.
 */
export function TableWorkspacePanel({
  serverId,
  projectId,
  version = 0,
  pageImageUrl,
  pageId,
  pageImageSize,
  onSaveTable,
  flushRef,
  closeFailureCount = 0,
  onDiscardAndClose,
  canEdit = true,
}: {
  serverId: number
  /** Library of known headers: it lives in the project, not in the browser. */
  projectId: number | null
  /**
   * External version of the grid. An update reloads the data in the same panel, without
   * unmounting it.
   */
  version?: number
  pageImageUrl: string | null
  pageId: number | null
  pageImageSize: { w: number; h: number } | null
  onSaveTable: (serverId: number, grid: TableGrid) => Promise<string>
  /**
   * Receives a function that saves at once what the autosave has not saved yet: whoever closes
   * the view (the second window) calls it first.
   */
  flushRef?: RefObject<(() => Promise<void>) | null>
  /** Incremented by a host modal when a close-flush attempt fails, to focus the error and show discard. */
  closeFailureCount?: number
  /** Invoked when the user explicitly chooses to discard unsaved edits and close the host modal. */
  onDiscardAndClose?: () => void
  /** Whether the user can modify project-level settings like the virtual keyboard. */
  canEdit?: boolean
}) {
  const { t, tn } = useI18n()
  const confirm = useConfirm()
  const [grid, setGrid] = useState<TableGrid | null>(null)
  const [loadError, setLoadError] = useState<unknown>(null)
  const [reloading, setReloading] = useState(false)
  const [saveError, setSaveError] = useState<unknown>(null)
  const [closeSaveFailed, setCloseSaveFailed] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const loadRequestId = useRef(0)
  const saveErrorRef = useRef<HTMLDivElement>(null)
  const lastHandledCloseFailureRef = useRef(0)
  const discardedRef = useRef(false)
  const [knownHeaders, setKnownHeaders] = useState<KnownTableHeader[]>([])
  const [headerDialog, setHeaderDialog] = useState<{
    mode: 'save' | 'apply'
    selection: SheetSelection
    template?: HeaderTemplate
  } | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveVersion, setSaveVersion] = useState(0)
  const [showPage, setShowPage] = useState(false)
  const [imageWidth, setImageWidth] = useState(45)
  const [keyboardOpen, setKeyboardOpen] = useState(false)
  const [keyboardDialogOpen, setKeyboardDialogOpen] = useState(false)
  const { keyboard, saveKeyboard } = useVirtualKeyboard(projectId)
  const saveQueue = useRef<Promise<void>>(Promise.resolve())
  const pendingSave = useRef<{ signature: string; promise: Promise<void> } | null>(null)
  const workspace = useRef<HTMLDivElement>(null)
  const toolbarRef = useRef<HTMLDivElement>(null)
  const [workspaceWidth, setWorkspaceWidth] = useState(800)
  useEffect(() => {
    if (!grid || !workspace.current) return
    const node = workspace.current
    const resize = () => setWorkspaceWidth(node.clientWidth || 800)
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    return () => observer.disconnect()
  }, [!!grid])

  const [sheetFallbackRevision, setSheetFallbackRevision] = useState(0)
  const [splitAt, setSplitAt] = useState<number | null>(null)
  const isChildDialogOpen = splitAt !== null || headerDialog !== null || keyboardDialogOpen
  const isChildDialogOpenRef = useRef(isChildDialogOpen)
  isChildDialogOpenRef.current = isChildDialogOpen
  /**
   * The history is a sequence of complete snapshots: text, merges and the `source`/`verified`
   * metadata go back together. Univer receives every snapshot without being remounted, so scroll
   * and selection stay where they are.
   */
  const historyPast = useRef<TableGrid[]>([])
  const historyFuture = useRef<TableGrid[]>([])
  const sheetEditBase = useRef<TableGrid | null>(null)
  const lastSheetChange = useRef<{ key: string; at: number } | null>(null)
  const verifiedCache = useRef(new Map<string, TableCell>())
  const [sheetController, setSheetController] = useState<UniverController | null>(null)
  const gridRef = useRef<TableGrid | null>(null)
  const savedRef = useRef('')

  useEffect(() => {
    if (!projectId) {
      setKnownHeaders([])
      return
    }
    let stale = false
    apiGet<KnownTableHeadersOut>(`/projects/${projectId}/table-headers`)
      .then((out) => {
        if (!stale) setKnownHeaders(out.items ?? [])
      })
      .catch(() => {
        if (!stale) setKnownHeaders([])
      })
    return () => {
      stale = true
    }
  }, [projectId])

  // Arithmetic checks: the server redoes the sums on the current values shortly after every edit
  // and points to the suspect cells. A network error removes only the help, it does not block the
  // sheet.
  const [checks, setChecks] = useState<TableChecksOut | null>(null)
  const [active, setActive] = useState<{ r: number; c: number } | null>(null)
  const [selection, setSelection] = useState<SheetSelection>({
    startRow: 0,
    startColumn: 0,
    endRow: 0,
    endColumn: 0,
  })
  useEffect(() => {
    if (!grid) return
    let stale = false
    const timer = setTimeout(() => {
      apiPost<TableChecksOut>('/tables/checks', grid)
        .then((out) => {
          if (!stale) setChecks(Array.isArray(out?.checks) ? out : null)
        })
        .catch(() => {
          if (!stale) setChecks(null)
        })
    }, 400)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [grid])
  // Model comparison (consensus): the models' readings aligned onto this grid,
  // asked again after each change so inserted rows keep the colours in place.
  // Without a comparison for the page the answer is empty and nothing shows.
  const [consensus, setConsensus] = useState<GridConsensus | null>(null)
  const [showConsensus, setShowConsensus] = useState(true)
  useEffect(() => {
    if (!grid) return
    let stale = false
    const timer = setTimeout(() => {
      apiPost<GridConsensus>(`/blocks/${serverId}/consensus`, grid)
        .then((out) => {
          if (!stale) setConsensus(out?.cells?.length ? out : null)
        })
        .catch(() => {
          if (!stale) setConsensus(null)
        })
    }, 600)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [grid, serverId])
  const consensusCells = new Map(
    (consensus?.cells ?? []).map((cell) => [`${cell.r}:${cell.c}`, cell]),
  )
  // A cell that differs only by a convention (a dash, dot leaders…) is not painted:
  // it is no misreading. Its readings still show on hover and on right click.
  const disputed = disputedCells((consensus?.cells ?? []).filter((cell) => cell.score != null))
  // A disputed cell the user has edited (source becomes 'manual') or verified is
  // resolved: violet instead of amber or red, so the remaining work stays visible.
  const currentCells = new Map((grid?.cells ?? []).map((cell) => [`${cell.r}:${cell.c}`, cell]))
  const isResolved = (r: number, c: number) => {
    const cell = currentCells.get(`${r}:${c}`)
    return Boolean(cell && (cell.source === 'manual' || cell.verified))
  }
  const open = disputed.filter((cell) => !isResolved(cell.r, cell.c))
  const disagreements =
    consensus && showConsensus
      ? {
          partly: open
            .filter((cell) => cellBand(cell) === 'partly')
            .map((cell) => [cell.r, cell.c] as [number, number]),
          disagree: open
            .filter((cell) => cellBand(cell) === 'disagree')
            .map((cell) => [cell.r, cell.c] as [number, number]),
          resolved: disputed
            .filter((cell) => isResolved(cell.r, cell.c))
            .map((cell) => [cell.r, cell.c] as [number, number]),
        }
      : undefined
  const cellChoices =
    consensus && showConsensus
      ? (row: number, column: number) => {
          const cell = consensusCells.get(`${row}:${column}`)
          if (!cell || cell.score == null || cell.kind === 'same') return []
          const mine = currentCells.get(`${row}:${column}`)?.text ?? ''
          // A model that read nothing would empty the cell: said so, and offered last.
          const choices = consensus.models.flatMap((model) => {
            const value = cell.values[model.key]
            if (value == null || value === mine) return []
            return [
              value.trim()
                ? {
                    label: t('consensus.useModel', { name: model.name, value }),
                    value,
                    model: model.key,
                  }
                : {
                    label: t('consensus.useModelEmpty', { name: model.name }),
                    value,
                    model: model.key,
                  },
            ]
          })
          return [
            ...choices.filter((choice) => choice.value.trim()),
            ...choices.filter((choice) => !choice.value.trim()),
          ]
        }
      : undefined

  // Working through the disagreements: the kinds still open, the next cell
  // (numbers first), the cell's estimated place on the scan, and confirming a
  // reading that is already right, one cell or a whole column's pattern.
  const openKinds = { digits: 0, text: 0, missing: 0 }
  for (const cell of open)
    if (cell.kind !== 'same' && cell.kind !== 'convention') openKinds[cell.kind] += 1
  const conventionCells = (consensus?.cells ?? []).filter(
    (cell) => cell.kind === 'convention',
  ).length
  const goToCell = (cell: { r: number; c: number } | null) => {
    if (!cell) return
    sheetController?.select(cell.r, cell.c)
    setActive({ r: cell.r, c: cell.c })
    setSelection({ startRow: cell.r, startColumn: cell.c, endRow: cell.r, endColumn: cell.c })
  }
  const goNext = () => goToCell(nextDisputedCell(open, active))
  const myText = (r: number, c: number) =>
    (gridRef.current ?? grid)?.cells.find((cell) => cell.r === r && cell.c === c)?.text ?? ''
  // Each choice made here is recorded for everyone on the page (who, which model,
  // before and after), so it shows in the comparison's history and can be reverted.
  const cellState = (r: number, c: number) => {
    const cell = (gridRef.current ?? grid)?.cells.find((item) => item.r === r && item.c === c)
    return {
      r,
      c,
      text: cell?.text ?? '',
      verified: Boolean(cell?.verified),
      source: cell?.source ?? 'manual',
    }
  }
  const recordCells = (
    kind: 'use_model' | 'confirm_mine' | 'group_confirm',
    before: ReturnType<typeof cellState>[],
    after: { r: number; c: number; text?: string; verified?: boolean }[],
    modelKey?: string,
  ) => {
    if (pageId == null || consensus?.run_id == null || before.length === 0) return
    apiPost(`/pages/${pageId}/consensus/decisions`, {
      run_id: consensus.run_id,
      kind,
      block_id: serverId,
      ...(modelKey ? { model_key: modelKey } : {}),
      before: { cells: before },
      after: { cells: after },
    }).catch((e) =>
      setNotice(t('consensus.history.recordFailed', { error: describeError(e).messaggio })),
    )
  }
  const onCellChoice = (row: number, column: number, choice: CellChoice) => {
    const before = cellState(row, column)
    if (before.text === choice.value) return
    recordCells('use_model', [before], [{ r: row, c: column, text: choice.value }], choice.model)
  }
  /** Applies a model choice from the docked inspector or Alt+1..9 identically to the right-click menu. */
  const applyCellChoice = (row: number, column: number, choice: CellChoice) => {
    const current = gridRef.current
    if (!current) return
    const beforeText = current.cells.find((cell) => cell.r === row && cell.c === column)?.text ?? ''
    if (beforeText === choice.value) return
    onCellChoice(row, column, choice)
    const hasCell = current.cells.some((cell) => cell.r === row && cell.c === column)
    const updatedCell: TableCell = {
      r: row,
      c: column,
      rowspan: 1,
      colspan: 1,
      text: choice.value,
      source: 'manual',
      verified: choice.value.trim() !== '',
      verification_source: null,
    }
    const cells = hasCell
      ? current.cells.map((cell) =>
          cell.r === row && cell.c === column
            ? {
                ...cell,
                text: choice.value,
                source: 'manual' as const,
                verified: choice.value.trim() !== '',
                verification_source: null,
              }
            : cell,
        )
      : [...current.cells, updatedCell]
    commitModelChange({ ...current, cells })
  }
  const applyActiveChoiceIndex = (index: number) => {
    if (!active || !cellChoices) return false
    const choice = cellChoices(active.r, active.c)[index]
    if (!choice) return false
    applyCellChoice(active.r, active.c, choice)
    return true
  }
  /** Confirms cells and records it; only the cells that were not verified yet count. */
  const confirmCells = (
    kind: 'confirm_mine' | 'group_confirm',
    cells: { r: number; c: number }[],
  ) => {
    const before = cells.map((cell) => cellState(cell.r, cell.c)).filter((cell) => !cell.verified)
    verifyCells(cells)
    recordCells(
      kind,
      before,
      before.map((cell) => ({ r: cell.r, c: cell.c, text: cell.text, verified: true })),
    )
  }
  const verifyCells = (cells: { r: number; c: number }[]) => {
    const current = gridRef.current
    if (!current || !cells.length) return
    const next = cells.reduce(
      (acc, cell) =>
        setVerified(
          acc,
          { startRow: cell.r, startColumn: cell.c, endRow: cell.r, endColumn: cell.c },
          true,
        ),
      current,
    )
    if (
      univerGridSignature(next) === univerGridSignature(current) &&
      next.cells.every((cell, i) => cell.verified === current.cells[i]?.verified)
    )
      return
    remember(current)
    applySnapshot(next)
  }
  const confirmAndNext = () => {
    if (!active || !myText(active.r, active.c).trim()) return
    const after = nextDisputedCell(open, active)
    confirmCells('confirm_mine', [active])
    if (after && (after.r !== active.r || after.c !== active.c)) goToCell(after)
  }
  const activeConsensus = active ? consensusCells.get(`${active.r}:${active.c}`) : undefined
  const groups =
    consensus && showConsensus
      ? confirmGroups(
          open,
          myText,
          consensus.models.map((model) => model.key),
        )
      : []
  const modelName = (key: string) =>
    consensus?.models.find((model) => model.key === key)?.name ?? key
  const columnName = (c: number) => {
    const letter = String.fromCharCode(65 + (c % 26))
    const header = [0, 1]
      .map((r) => myText(r, c).trim())
      .filter(Boolean)
      .join(' ')
    return header ? `${letter} (${header})` : letter
  }
  const confirmGroup = async (group: (typeof groups)[number]) => {
    const ok = await confirm({
      title: t('consensus.groupTitle'),
      message: t('consensus.groupConfirm', {
        n: group.cells.length,
        column: columnName(group.column),
        agree: group.agree.map(modelName).join(', '),
        differ: group.differ.map(modelName).join(', '),
      }),
      acceptLabel: t('consensus.groupAccept', { n: group.cells.length }),
    })
    if (ok) confirmCells('group_confirm', group.cells)
  }
  const keysRef = useRef<{
    goNext: () => void
    confirmAndNext: () => void
    applyChoice: (index: number) => boolean
    editing: () => boolean
  }>({
    goNext,
    confirmAndNext,
    applyChoice: applyActiveChoiceIndex,
    editing: () => false,
  })
  keysRef.current = {
    goNext,
    confirmAndNext,
    applyChoice: applyActiveChoiceIndex,
    editing: () => sheetController?.isEditing() ?? false,
  }
  useEffect(() => {
    if (!consensus) return
    // Captured before the sheet's own keys. The sheet keeps the focus in a hidden
    // editable element even when nothing is typed: ask it whether a cell is being
    // edited (the key would confirm the old text), and leave other fields alone.
    const onKey = (event: KeyboardEvent) => {
      if (isChildDialogOpenRef.current || hasNestedDialog(workspace.current)) return
      if (!event.altKey || event.ctrlKey || event.metaKey) return
      const digitFromCode = /^Digit([1-9])$/.exec(event.code)?.[1]
      const digitFromKey = !event.code && /^[1-9]$/.test(event.key) ? event.key : null
      const digit = digitFromCode ?? digitFromKey
      if (event.code !== 'KeyN' && event.code !== 'KeyV' && !digit) return
      if (isEditableTarget(event.target)) return
      if (keysRef.current.editing()) return
      if (digit) {
        if (!keysRef.current.applyChoice(Number(digit) - 1)) return
        event.preventDefault()
        event.stopPropagation()
        return
      }
      event.preventDefault()
      event.stopPropagation()
      if (event.code === 'KeyN') keysRef.current.goNext()
      else keysRef.current.confirmAndNext()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [consensus])
  const failingChecks = (checks?.checks ?? [])
    .filter((k) => !k.ok && !k.misprint)
    .sort((a, b) => a.total[0] - b.total[0] || a.total[1] - b.total[1])
  const activeFailedIndex = active
    ? (() => {
        const onTotal = failingChecks.findIndex(
          (k) => k.total[0] === active.r && k.total[1] === active.c,
        )
        if (onTotal >= 0) return onTotal
        return failingChecks.findIndex((k) =>
          k.cells.some(([r, c]) => r === active.r && c === active.c),
        )
      })()
    : -1
  const stepFailingSum = (delta: 1 | -1) => {
    if (failingChecks.length === 0) return
    const nextIndex =
      activeFailedIndex < 0
        ? delta > 0
          ? 0
          : failingChecks.length - 1
        : (activeFailedIndex + delta + failingChecks.length) % failingChecks.length
    const target = failingChecks[nextIndex]
    goToCell({ r: target.total[0], c: target.total[1] })
  }
  const sumKeysRef = useRef<{ step: (delta: 1 | -1) => void; editing: () => boolean }>({
    step: stepFailingSum,
    editing: () => false,
  })
  sumKeysRef.current = {
    step: stepFailingSum,
    editing: () => sheetController?.isEditing() ?? false,
  }
  const hasFailingSums = failingChecks.length > 0
  useEffect(() => {
    if (!hasFailingSums) return
    const onKey = (event: KeyboardEvent) => {
      if (isChildDialogOpenRef.current || hasNestedDialog(workspace.current)) return
      if (!event.altKey || event.ctrlKey || event.metaKey) return
      const isKeyS =
        event.code === 'KeyS' || (!event.code && (event.key === 's' || event.key === 'S'))
      if (!isKeyS) return
      if (isEditableTarget(event.target)) return
      if (sumKeysRef.current.editing()) return
      event.preventDefault()
      event.stopPropagation()
      sumKeysRef.current.step(event.shiftKey ? -1 : 1)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [hasFailingSums])

  const activeProblems = active
    ? (checks?.checks ?? []).filter(
        (k) => !k.ok && [...k.cells, k.total].some(([r, c]) => r === active.r && c === active.c),
      )
    : []
  const hasActiveFailingSum = activeProblems.some((k) => !k.misprint)
  const imageFocus =
    consensus &&
    showConsensus &&
    active &&
    activeConsensus &&
    activeConsensus.kind !== 'same' &&
    grid &&
    !showPage
      ? {
          ...estimateRowBand(grid.rows, active.r),
          label: t('consensus.estimated', { row: active.r + 1, column: columnName(active.c) }),
        }
      : active && hasActiveFailingSum && grid && !showPage
        ? {
            ...estimateRowBand(grid.rows, active.r),
            label: t('consensus.estimated', { row: active.r + 1, column: columnName(active.c) }),
          }
        : null
  /**
   * Sum compared with the scan: the print is wrong, the transcription stays as it is and the sum
   * stops counting as an error.
   */
  const toggleMisprint = (key: string, on: boolean) => {
    const current = gridRef.current
    if (!current) return
    const rest = (current.misprints ?? []).filter((k) => k !== key)
    commitModelChange({ ...current, misprints: on ? [...rest, key] : rest }, false)
  }

  const reloadGrid = useCallback(() => {
    const reqId = ++loadRequestId.current
    setReloading(true)
    void apiGet<TableGridOut>(`/blocks/${serverId}/table`)
      .then((out) => {
        if (loadRequestId.current !== reqId) return
        const model = out.grid ?? emptyGrid(3, 4)
        historyPast.current = []
        historyFuture.current = []
        sheetEditBase.current = null
        lastSheetChange.current = null
        verifiedCache.current = new Map(
          model.cells.filter((cell) => cell.verified).map((cell) => [cellPosition(cell), cell]),
        )
        gridRef.current = model
        savedRef.current = univerGridSignature(model)
        setLoadError(null)
        setGrid(model)
      })
      .catch((err) => {
        if (loadRequestId.current !== reqId) return
        setLoadError(err)
      })
      .finally(() => {
        if (loadRequestId.current === reqId) setReloading(false)
      })
  }, [serverId])

  useEffect(() => {
    void version
    setLoadError(null)
    reloadGrid()
    return () => {
      loadRequestId.current += 1
    }
  }, [reloadGrid, version])

  // All the writes go through the same queue: an old response cannot overwrite the new
  // correction. Flush also waits for the saves in flight.
  const doSave = useCallback(
    (model: TableGrid): Promise<void> => {
      const signature = univerGridSignature(model)
      if (pendingSave.current?.signature === signature) return pendingSave.current.promise
      const operation = saveQueue.current
        .catch(() => {})
        .then(async () => {
          setSaving(true)
          try {
            await onSaveTable(serverId, model)
            savedRef.current = signature
            setSaveVersion((v) => v + 1)
            setSaveError(null)
            setCloseSaveFailed(false)
            setNotice(null)
          } catch (error) {
            setSaveError(error)
            throw error
          } finally {
            if (pendingSave.current?.promise === operation) pendingSave.current = null
            setSaving(false)
          }
        })
      pendingSave.current = { signature, promise: operation }
      saveQueue.current = operation
      return operation
    },
    [onSaveTable, serverId],
  )

  // Autosave with the blocks' debounce. It holds for the Univer surface, which notifies the model
  // after every actual change.
  useEffect(() => {
    if (!grid) return
    if (univerGridSignature(grid) === savedRef.current) return
    const timer = setTimeout(() => void doSave(grid).catch(() => {}), 900)
    return () => clearTimeout(timer)
  }, [grid, doSave])

  // The autosave waits 900 ms: whoever leaves earlier must not lose the last edit. `flush` saves
  // it at once; it is called on leaving the view (dialog closed, link, second window closed from
  // its button), and closing the window with edits still in flight asks for confirmation.
  const dirty = () => !!gridRef.current && univerGridSignature(gridRef.current) !== savedRef.current
  const sheetRef = useRef(sheetController)
  sheetRef.current = sheetController
  const flushLatest = useRef(async () => {})
  flushLatest.current = async () => {
    await sheetController?.commit()
    await saveQueue.current.catch(() => {})
    while (dirty()) await doSave(gridRef.current!)
  }
  useEffect(() => {
    if (closeFailureCount === 0) {
      lastHandledCloseFailureRef.current = 0
      return
    }
    if (closeFailureCount > lastHandledCloseFailureRef.current && saveError != null) {
      lastHandledCloseFailureRef.current = closeFailureCount
      setCloseSaveFailed(true)
      saveErrorRef.current?.focus()
    }
  }, [closeFailureCount, saveError])

  const discardAndClose = useCallback(() => {
    discardedRef.current = true
    if (gridRef.current) {
      savedRef.current = univerGridSignature(gridRef.current)
    }
    setSaveError(null)
    setCloseSaveFailed(false)
    onDiscardAndClose?.()
  }, [onDiscardAndClose])

  useEffect(() => {
    if (flushRef) flushRef.current = () => flushLatest.current()
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirty() || sheetRef.current?.isEditing()) e.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload)
      if (flushRef) flushRef.current = null
      if (!discardedRef.current) void flushLatest.current().catch(() => {})
    }
  }, [flushRef])

  const applyModel = (next: TableGrid) => {
    gridRef.current = next
    setGrid(next)
  }

  const remember = (current: TableGrid) => {
    historyPast.current = [...historyPast.current.slice(-49), current]
    historyFuture.current = []
  }

  /**
   * Bring a complete model into the sheet without remounting it. When the controller is not ready
   * yet the remount is the fallback, but it is the exception: normal work preserves view and
   * selection.
   */
  const applySnapshot = (next: TableGrid) => {
    const applied = sheetController?.applyGrid(next) ?? false
    if (!applied) setSheetFallbackRevision((revision) => revision + 1)
    applyModel(next)
  }

  /**
   * An edit born in the sheet is already visible in Univer: here only the previous snapshot is
   * recorded for the common history.
   */
  const commitFromSheet = (next: TableGrid, beforeEdit?: TableGrid) => {
    const current = gridRef.current
    if (!current || univerGridSignature(next) === univerGridSignature(current)) return
    const key = changedCellKey(current, next)
    const last = lastSheetChange.current
    const coalesce = Boolean(
      key && last && last.key === key && Date.now() - last.at < CELL_COALESCE_MS,
    )
    if (!coalesce && beforeEdit) {
      if (sheetEditBase.current !== beforeEdit) {
        remember(beforeEdit)
        sheetEditBase.current = beforeEdit
      }
    } else if (!coalesce) {
      sheetEditBase.current = null
      remember(current)
    }
    if (key) lastSheetChange.current = { key, at: Date.now() }
    updateVerifiedCache(verifiedCache.current, current, next)
    applyModel(next)
  }

  /** Edit computed outside Univer (merge, split, columns, rows). */
  const commitModelChange = (next: TableGrid, updateSheet = true) => {
    const current = gridRef.current
    if (!current || univerGridSignature(next) === univerGridSignature(current)) return
    sheetEditBase.current = null
    lastSheetChange.current = null
    remember(current)
    updateVerifiedCache(verifiedCache.current, current, next)
    if (updateSheet) applySnapshot(next)
    else applyModel(next)
  }

  const insertGlyphInActiveCell = (text: string) => {
    if (!text) return
    if (sheetController?.insertText?.(text)) return
    const current = gridRef.current
    if (!current) return
    const pos = active ?? { r: selection.startRow, c: selection.startColumn }
    let found = false
    const cells = current.cells.map((cell) => {
      if (cell.r === pos.r && cell.c === pos.c) {
        found = true
        return { ...cell, text: `${cell.text ?? ''}${text}`, verified: false }
      }
      return cell
    })
    if (!found) {
      cells.push({ r: pos.r, c: pos.c, rowspan: 1, colspan: 1, text, verified: false })
    }
    commitModelChange({ ...current, cells })
  }

  const vkShortcutRef = useRef({
    keyboard,
    insertGlyphInActiveCell,
    hasConsensus: Boolean(consensus),
    hasFailingSums,
    isEditing: () => sheetController?.isEditing() ?? false,
  })
  vkShortcutRef.current = {
    keyboard,
    insertGlyphInActiveCell,
    hasConsensus: Boolean(consensus),
    hasFailingSums,
    isEditing: () => sheetController?.isEditing() ?? false,
  }
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (isChildDialogOpenRef.current || hasNestedDialog(workspace.current)) return
      if (!event.altKey || event.ctrlKey || event.metaKey) return
      if (isEditableTarget(event.target)) return
      // Preserve consensus Alt+N / Alt+V and failing-sum Alt+S shortcuts when not editing
      if (
        vkShortcutRef.current.hasConsensus &&
        !vkShortcutRef.current.isEditing() &&
        (event.code === 'KeyN' || event.code === 'KeyV')
      )
        return
      if (
        vkShortcutRef.current.hasFailingSums &&
        !vkShortcutRef.current.isEditing() &&
        event.code === 'KeyS'
      )
        return
      for (const group of vkShortcutRef.current.keyboard.groups) {
        for (const keyItem of group.keys) {
          if (matchesAltShortcut(event, keyItem.shortcut)) {
            event.preventDefault()
            event.stopPropagation()
            vkShortcutRef.current.insertGlyphInActiveCell(keyItem.value)
            return
          }
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /** Apply the split chosen in the dialog without reloading the view. */
  const applySplit = (
    next: TableGrid | null,
    parts: number,
    mode: 'columns' | 'headerRows' = 'columns',
  ) => {
    const current = gridRef.current
    setSplitAt(null)
    if (!current || !next) return
    void parts
    void mode
    // Successful operation: the result is already in the sheet. A green or yellow banner that
    // only says "done" adds noise and shifts the attention.
    setNotice(null)
    commitModelChange(next)
  }

  const undo = () => {
    const current = gridRef.current
    let previous = historyPast.current.pop()
    if (!current || !previous) return
    const currentContent = gridContentSignature(current)
    let previousContent = gridContentSignature(previous)
    // When the undo is going back from an edited text to the original one, skip the intermediate
    // states that already have the original text but keep the "not verified" flag produced by
    // opening the editor.
    if (previousContent !== currentContent) {
      while (historyPast.current.length > 0) {
        const older = historyPast.current[historyPast.current.length - 1]
        if (gridContentSignature(older) !== previousContent) break
        previous = historyPast.current.pop()!
        previousContent = gridContentSignature(previous)
      }
    }
    sheetEditBase.current = null
    lastSheetChange.current = null
    historyFuture.current.push(current)
    setNotice(null)
    applySnapshot(restoreVerifiedMetadata(previous, verifiedCache.current))
  }

  const redo = () => {
    const current = gridRef.current
    const next = historyFuture.current.pop()
    if (!current || !next) return
    sheetEditBase.current = null
    lastSheetChange.current = null
    historyPast.current.push(current)
    setNotice(null)
    applySnapshot(next)
  }

  const canUndo = historyPast.current.length > 0
  const canRedo = historyFuture.current.length > 0

  const openSaveHeader = (selection: SheetSelection) => {
    const current = gridRef.current
    if (!projectId || !current) return
    const template = extractHeaderTemplate(current, selection)
    if (!template) {
      setNotice(t('knownHeader.selectionInvalid'))
      return
    }
    setNotice(null)
    setHeaderDialog({ mode: 'save', selection, template })
  }

  const openApplyHeader = (selection: SheetSelection) => {
    if (!projectId) return
    setNotice(null)
    setHeaderDialog({ mode: 'apply', selection })
  }

  const applyKnownHeader = (header: KnownTableHeader): string | null => {
    const current = gridRef.current
    if (!current || !headerDialog) return t('knownHeader.applyInvalid')
    const next = applyHeaderTemplate(current, header, headerDialog.selection)
    if (!next) return t('knownHeader.applyInvalid')
    commitModelChange(next)
    return null
  }

  /**
   * The column operations. Those that have nothing to ask are applied at once; the split goes
   * through the dialog, which serves to choose the separator and see the effect **before**
   * applying it.
   */
  const runColumnOp = (op: ColumnOp, selection: SheetSelection) => {
    const current = gridRef.current
    if (!current) return
    const { startRow: from, startColumn: column, endRow: to, endColumn } = selection

    if (op === 'split') {
      setSplitAt(column)
      return
    }

    /**
     * Rewrite the model saying how many cells really changed: on a fifty-row column it is the
     * only feedback there is.
     */
    const commit = (before: TableGrid, next: TableGrid) => {
      void before
      setNotice(null)
      commitModelChange(next)
    }

    if (op === 'merge') {
      if (from === to && column === endColumn) {
        setNotice(t('table.mergeNothing'))
        return
      }
      // A merge cannot hold several different values. On a register this would mean losing a
      // value while moreover staying `verified`: it is refused and we say what to do, instead of
      // choosing. A single value passes even when it is below the empty corner (typical case of
      // two-row headers).
      if (!mergeKeepsEveryText(current, from, column, to, endColumn)) {
        setNotice(t('table.mergeWouldLose'))
        return
      }
      const merged = mergeRange(current, from, column, to, endColumn)
      if (!merged) {
        setNotice(t('table.columnOpRefused'))
        return
      }
      commit(current, merged)
      return
    }

    if (op === 'unmerge') {
      const split = splitCell(current, from, column)
      if (!split) {
        setNotice(t('table.notMerged'))
        return
      }
      commit(current, split)
      return
    }

    const before = current
    const next =
      op === 'join'
        ? joinColumns(current, column, { separator: ' ' })
        : op === 'normalize'
          ? normalizeColumn(current, column)
          : op === 'fractions'
            ? fractionsColumn(current, column)
            : op === 'fill'
              ? // With **a single cell** selected the intent is "this value
                // holds for everything below it": it is propagated to the bottom of the column.
                // With a chosen range the range is respected.
                fillDown(current, column, from, to === from ? current.rows - 1 : to)
              : transformColumnCase(current, column, op)
    if (!next) {
      setNotice(t('table.columnOpRefused'))
      return
    }
    commit(before, next)
  }

  /**
   * Row or column: a track is added or removed.
   *
   * `lib/grid.ts` computes the new structure (`insertTrack`/`deleteTrack`): it knows what happens
   * to a merged cell that crosses the point and how `vlines`/`hlines`/`phantom_cols` follow; the
   * sheet receives the new snapshot in place. It is the gesture that corrects a header or a
   * column the model missed.
   */
  const runTrackOp = async (op: TrackOp, selection: SheetSelection) => {
    const current = gridRef.current
    if (!current) return
    const { startRow, startColumn, endRow, endColumn } = selection
    if (op === 'deleteRow' || op === 'deleteCol') {
      const ok = await confirm({
        title: t('table.deleteTrackConfirm'),
        message: t('table.deleteTrackMessage'),
      })
      if (!ok) return
    }
    const next =
      op === 'insertRowAbove'
        ? insertTrack(current, 'row', startRow)
        : op === 'insertRowBelow'
          ? insertTrack(current, 'row', endRow + 1)
          : op === 'insertColLeft'
            ? insertTrack(current, 'col', startColumn)
            : op === 'insertColRight'
              ? insertTrack(current, 'col', endColumn + 1)
              : op === 'deleteRow'
                ? deleteTrack(current, 'row', startRow)
                : deleteTrack(current, 'col', startColumn)
    if (!next) {
      setNotice(t('table.columnOpRefused'))
      return
    }
    // A track is a structural change and enters the same history as the cell corrections, without
    // remounting the sheet.
    setNotice(null)
    commitModelChange(next)
  }

  const focusWorkspaceExit = useCallback(() => {
    const toolbar = toolbarRef.current
    if (toolbar) {
      const firstControl = toolbar.querySelector<HTMLElement>(
        'button:not(:disabled), summary, a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      )
      if (firstControl) {
        firstControl.focus()
        return
      }
      toolbar.focus()
      return
    }
    const modalClose = workspace.current
      ?.closest('[role="dialog"]')
      ?.querySelector<HTMLElement>('[data-modal-close="true"]')
    modalClose?.focus()
  }, [])

  if (loadError != null && !grid) {
    return <ErrorNotice error={loadError} onRetry={reloadGrid} retrying={reloading} />
  }
  if (!grid) {
    // The shape of the view that is arriving — bar, actions, page and sheet — so when the data
    // arrives nothing jumps: every piece appears in its place.
    return (
      <div
        className="flex min-h-0 flex-1 flex-col gap-2"
        role="status"
        aria-label={t('content.tableLoading')}
      >
        <span className="load-cell h-7 w-full rounded-[var(--radius-md)]" />
        <span className="load-cell h-7 w-3/5 rounded-[var(--radius-md)]" />
        <div className="flex min-h-0 flex-1 gap-3">
          {pageImageUrl && (
            <span className="load-cell min-h-[320px] flex-1 rounded-[var(--radius-md)]" />
          )}
          <div className="min-w-0 flex-1">
            <LoadingGrid label={t('content.tableLoading')} rows={10} />
          </div>
        </div>
      </div>
    )
  }
  const verified = verifiedCount(grid)
  const activePos = active ?? { r: selection.startRow, c: selection.startColumn }
  const activeCellObj = grid.cells.find((cell) => cell.r === activePos.r && cell.c === activePos.c)
  const activeHasText = Boolean((activeCellObj?.text ?? '').trim())
  const activeVerified = Boolean(activeHasText && activeCellObj?.verified)
  const activeChoices = active && cellChoices ? cellChoices(active.r, active.c) : []
  const activeMine = active ? myText(active.r, active.c) : ''
  const isDirty = dirty()
  const saveLabel = saving ? t('table.saving') : isDirty ? t('table.saveGrid') : t('table.saved')
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <div
        ref={toolbarRef}
        tabIndex={-1}
        role="toolbar"
        aria-label={t('table.workspaceTools')}
        className="flex min-h-9 flex-wrap items-center gap-1.5 border-b border-[color:var(--color-rule)] pb-1.5 text-2xs text-[color:var(--color-ink-2)]"
      >
        <span className="mono px-1 text-[color:var(--color-ink)]" title={t('table.sheetSelection')}>
          {selectionLabel(selection)}
        </span>
        <span aria-hidden="true" className="h-4 w-px bg-[color:var(--color-rule)]" />
        <span
          className="inline-flex items-center gap-1 px-1"
          title={`${t('table.verifiedCount', verified)} — ${t('table.verifyHint')}`}
        >
          <span aria-hidden="true" className="text-[color:var(--color-ok)]">
            ✓
          </span>
          <span className="mono text-[color:var(--color-ink)]">
            {verified.n}/{verified.total}
          </span>
          <span className="sr-only">{t('table.verifiedShort')}</span>
        </span>
        {activeHasText && (
          <button
            type="button"
            aria-pressed={activeVerified}
            onClick={() => commitModelChange(setVerified(grid, selection, !activeVerified))}
            title={activeVerified ? t('table.unverifyCell') : t('table.verifyCell')}
            className={`btn btn-sm !px-1.5 !py-0.5 text-2xs ${activeVerified ? '!border-[color:var(--color-ok)] !bg-[color:var(--color-ok)]/10 !text-[color:var(--color-ok)]' : ''}`}
          >
            ✓ {activeVerified ? t('table.cellVerifiedChip') : t('table.cellVerifyChip')}
          </button>
        )}
        {verified.total > 0 && verified.n < verified.total && (
          <button
            type="button"
            onClick={() =>
              commitModelChange(
                setVerified(
                  grid,
                  { startRow: 0, startColumn: 0, endRow: grid.rows - 1, endColumn: grid.cols - 1 },
                  true,
                ),
              )
            }
            title={t('table.verifyAllHint')}
            className="btn btn-sm !px-1.5 !py-0.5 text-2xs"
          >
            {t('table.verifyAll')}
          </button>
        )}
        {checks && failingChecks.length > 0 && (
          <div
            role="group"
            aria-label={t('table.failingSumsGroup')}
            data-testid="sum-stepper"
            className="inline-flex min-h-6 items-center gap-0.5 rounded-[var(--radius-sm)] border border-[color:var(--color-warn-rule)]/60 bg-[color:var(--color-warn-wash)] px-1 font-semibold text-[color:var(--color-warn)]"
            title={
              t('table.checksSummary', {
                passed: checks.passed,
                total: checks.checks.length,
                failed: checks.failed,
              }) +
              ((checks.misprints ?? 0) > 0
                ? ` ${t('table.misprintsCount', { n: checks.misprints ?? 0 })}`
                : '')
            }
          >
            <button
              type="button"
              aria-label={t('table.prevFailingSum')}
              aria-keyshortcuts="Alt+Shift+S"
              title={`${t('table.prevFailingSum')} (Alt+Shift+S)`}
              onClick={() => stepFailingSum(-1)}
              className="flex min-h-6 min-w-6 items-center justify-center rounded-[var(--radius-sm)] text-[color:var(--color-warn)] hover:bg-[color:var(--color-warn-rule)]/20"
            >
              <IconChevron size={11} className="rotate-90" />
            </button>
            <button
              type="button"
              onClick={() => stepFailingSum(1)}
              className="inline-flex min-h-6 min-w-6 items-center justify-center gap-1 rounded-[var(--radius-sm)] px-1 text-[color:var(--color-warn)] hover:bg-[color:var(--color-warn-rule)]/20"
              title={`${t('table.nextFailingSum')} (Alt+S)`}
            >
              <span>Σ</span>
              <span className="mono">
                {checks.passed}/{checks.checks.length}
              </span>
              {activeFailedIndex >= 0 && (
                <span
                  className="mono text-2xs font-normal opacity-80"
                  data-testid="sum-stepper-index"
                >
                  {activeFailedIndex + 1}/{failingChecks.length}
                </span>
              )}
            </button>
            <button
              type="button"
              aria-label={t('table.nextFailingSum')}
              aria-keyshortcuts="Alt+S"
              title={`${t('table.nextFailingSum')} (Alt+S)`}
              onClick={() => stepFailingSum(1)}
              className="flex min-h-6 min-w-6 items-center justify-center rounded-[var(--radius-sm)] text-[color:var(--color-warn)] hover:bg-[color:var(--color-warn-rule)]/20"
            >
              <IconChevron size={11} className="-rotate-90" />
            </button>
            <kbd className="mono ml-0.5 border-l border-[color:var(--color-warn-rule)]/40 pl-1 text-2xs font-normal">
              Alt S
            </kbd>
          </div>
        )}
        {checks && checks.failed === 0 && checks.checks.length > 0 && (
          <span
            className="inline-flex items-center gap-1 px-1 text-[color:var(--color-ok)]"
            title={t('table.checksBalanced', { n: checks.checks.length })}
          >
            Σ ✓{' '}
            <span className="mono">
              {checks.passed}/{checks.checks.length}
            </span>
          </span>
        )}
        {checks && checks.checks.length === 0 && (
          <span
            className="inline-flex items-center gap-1 px-1 text-[color:var(--color-ink-3)]"
            title={t('table.checksNoneTitle')}
          >
            Σ 0 · {t('table.checksNone')}
          </span>
        )}
        <StructureRepairsMenu repairs={grid.structure_repairs} />

        <div className="ml-auto flex items-center gap-1">
          <button
            type="button"
            className={`btn btn-sm ${keyboardOpen ? 'btn-primary' : ''}`}
            aria-pressed={keyboardOpen}
            aria-expanded={keyboardOpen}
            aria-label={t('virtualKeyboard.toggleAria')}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setKeyboardOpen((v) => !v)}
          >
            <IconKeyboard size={12} />
            {t('virtualKeyboard.toggle')}
          </button>
          <Menu
            label={
              <>
                <IconTable size={12} />
                {t('table.structure')}
              </>
            }
            className="z-20"
          >
            <p className="px-2 py-1 text-2xs text-[color:var(--color-ink-3)]">
              {t('table.workspaceSummary', { rows: grid.rows, cols: grid.cols })}
              {grid.phantom_cols.length > 0
                ? ` · ${t('table.phantomColumns', { n: grid.phantom_cols.length })}`
                : ''}
            </p>
            <label className="menu-item justify-between" title={t('table.headerRowsTitle')}>
              <span>{t('table.headerShort')}</span>
              <input
                type="number"
                min={0}
                max={Math.min(grid.rows, 20)}
                value={grid.header_rows ?? 0}
                onChange={(event) => {
                  const n = Math.max(
                    0,
                    Math.min(Math.min(grid.rows, 20), Number(event.target.value) || 0),
                  )
                  if (n === (grid.header_rows ?? 0)) return
                  commitModelChange({ ...grid, header_rows: n })
                }}
                className="w-12 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-panel)] px-1 py-0.5 text-2xs"
              />
            </label>
            {projectId != null && (
              <>
                <button
                  type="button"
                  className="menu-item"
                  onClick={() => openSaveHeader(selection)}
                >
                  {t('knownHeader.saveMenu')}
                </button>
                <button
                  type="button"
                  className="menu-item flex items-center justify-between gap-3"
                  onClick={() => openApplyHeader(selection)}
                >
                  <span>{t('knownHeader.applyMenu')}</span>
                  {knownHeaders.length > 0 && (
                    <span className="mono text-[color:var(--color-ink-3)]">
                      {knownHeaders.length}
                    </span>
                  )}
                </button>
              </>
            )}
            <hr className="menu-sep" />
            <div className="px-2 pt-1 pb-0.5 text-2xs font-semibold text-[color:var(--color-ink-3)]">
              {t('table.rows')}
            </div>
            <button
              type="button"
              className="menu-item"
              onClick={() => void runTrackOp('insertRowAbove', selection)}
            >
              {t('table.insertRowAbove')}
            </button>
            <button
              type="button"
              className="menu-item"
              onClick={() => void runTrackOp('insertRowBelow', selection)}
            >
              {t('table.insertRowBelow')}
            </button>
            <button
              type="button"
              className="menu-item !text-[color:var(--color-sig-text)]"
              onClick={() => void runTrackOp('deleteRow', selection)}
            >
              {t('table.deleteRowAt')}
            </button>
            <div className="px-2 pt-1.5 pb-0.5 text-2xs font-semibold text-[color:var(--color-ink-3)]">
              {t('table.cols')}
            </div>
            <button
              type="button"
              className="menu-item"
              onClick={() => void runTrackOp('insertColLeft', selection)}
            >
              {t('table.insertColLeft')}
            </button>
            <button
              type="button"
              className="menu-item"
              onClick={() => void runTrackOp('insertColRight', selection)}
            >
              {t('table.insertColRight')}
            </button>
            <button
              type="button"
              className="menu-item flex items-center justify-between gap-2"
              aria-pressed={grid.phantom_cols.includes(selection.startColumn)}
              title={t('table.phantomTitle')}
              onClick={() => {
                const col = selection.startColumn
                const isPhantom = grid.phantom_cols.includes(col)
                const nextPhantomCols = isPhantom
                  ? grid.phantom_cols.filter((c) => c !== col)
                  : [...grid.phantom_cols, col].sort((a, b) => a - b)
                commitModelChange({ ...grid, phantom_cols: nextPhantomCols })
              }}
            >
              <span>{t('table.phantomColumn')}</span>
              {grid.phantom_cols.includes(selection.startColumn) && (
                <span aria-hidden="true">✓</span>
              )}
            </button>
            <button
              type="button"
              className="menu-item !text-[color:var(--color-sig-text)]"
              onClick={() => void runTrackOp('deleteCol', selection)}
            >
              {t('table.deleteColAt')}
            </button>
            <hr className="menu-sep" />
            <button
              type="button"
              className="menu-item"
              onClick={() => runColumnOp('merge', selection)}
            >
              {t('table.modeMerge')}
            </button>
            <button
              type="button"
              className="menu-item"
              onClick={() => runColumnOp('unmerge', selection)}
            >
              {t('table.splitCell')}
            </button>
            <hr className="menu-sep" />
            <button
              type="button"
              className="menu-item"
              onClick={() => runColumnOp('split', selection)}
            >
              {t('table.splitTitle')}
            </button>
            <hr className="menu-sep" />
            <div
              className="px-2 pt-1 pb-0.5 text-2xs font-semibold text-[color:var(--color-ink-3)]"
              title={t('table.quickActionsHint')}
            >
              {t('table.quickActions')}
            </div>
            {(['normalize', 'fill', 'join', 'upper', 'lower', 'fractions'] as const).map((op) => (
              <button
                key={op}
                type="button"
                className="menu-item"
                onClick={() => runColumnOp(op, selection)}
              >
                {op === 'fractions' ? t('table.toFractionsShort') : t(`table.${op}Short` as const)}
              </button>
            ))}
          </Menu>
          <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-[color:var(--color-rule)]" />
          <button
            type="button"
            className="btn btn-sm"
            title={t('annotate.undoTitle')}
            aria-label={t('annotate.undoTitle')}
            disabled={!canUndo}
            onClick={undo}
          >
            <IconUndo size={12} />
            <span>{t('annotate.undo')}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            title={t('annotate.redoTitle')}
            aria-label={t('annotate.redoTitle')}
            disabled={!canRedo}
            onClick={redo}
          >
            <IconRedo size={12} />
            <span>{t('annotate.redo')}</span>
          </button>
          <button
            type="button"
            onClick={() => void doSave(gridRef.current ?? grid).catch(() => {})}
            disabled={saving || !isDirty}
            className={`btn btn-sm ${isDirty ? 'btn-primary' : ''}`}
            title={isDirty ? t('table.unsaved') : saveLabel}
            data-save-version={saveVersion}
          >
            <IconSave size={11} />
            {saveLabel}
          </button>
        </div>
      </div>

      {keyboardOpen && (
        <VirtualKeyboardStrip
          layout={keyboard}
          projectId={projectId}
          canEdit={canEdit}
          onInsert={insertGlyphInActiveCell}
          onCustomize={() => setKeyboardDialogOpen(true)}
        />
      )}

      {/* The sums that do not add up and touch the selected cell, with their "misprint" command:
          they are needed to act, so they stay in one row. The rest of the state of the sums is
          the Σ above. */}
      {activeProblems.length > 0 && (
        <div
          data-testid="active-sum-problems"
          className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[color:var(--color-warn-rule)]/50 bg-[color:var(--color-warn-wash)] px-2.5 py-1 text-2xs text-[color:var(--color-warn)]"
        >
          {activeProblems.map((k, i) => (
            <span
              key={i}
              className="inline-flex flex-1 flex-wrap items-center justify-between gap-2"
            >
              <span className="inline-flex items-center gap-1.5">
                <IconWarn size={12} className="shrink-0" />
                <span
                  className={`mono ${k.misprint ? 'text-[color:var(--color-ink-2)] line-through' : 'font-medium text-[color:var(--color-warn)]'}`}
                >
                  {sumErrorMessage(k, t)}
                </span>
              </span>
              {k.key && (
                <button
                  type="button"
                  className="btn btn-sm"
                  title={t('table.misprintHint')}
                  onClick={() => toggleMisprint(k.key!, !k.misprint)}
                >
                  {k.misprint ? t('table.misprintUndo') : t('table.misprintMark')}
                </button>
              )}
            </span>
          ))}
        </div>
      )}

      {consensus && (
        <div
          className="space-y-1 text-2xs text-[color:var(--color-ink-2)]"
          data-testid="consensus-bar"
        >
          <div className="flex flex-wrap items-center gap-3">
            <span className="font-semibold text-[color:var(--color-ink)]">
              {tn('consensus.editorBar', open.length)}
            </span>
            {openKinds.digits > 0 && (
              <span
                className="font-semibold text-[color:var(--color-sig-text)]"
                data-testid="open-digits"
              >
                {tn('consensus.kindCount.digits', openKinds.digits)}
              </span>
            )}
            {openKinds.text > 0 && (
              <span className="font-semibold text-[color:var(--color-warn)]">
                {tn('consensus.kindCount.text', openKinds.text)}
              </span>
            )}
            {openKinds.missing > 0 && (
              <span className="font-semibold text-[color:var(--color-sig-text)]">
                {tn('consensus.kindCount.missing', openKinds.missing)}
              </span>
            )}
            {conventionCells > 0 && (
              <span title={t('consensus.conventionNotPainted')}>
                {tn('consensus.kindCount.convention', conventionCells)}
              </span>
            )}
            {disputed.length > open.length && (
              <span className="inline-flex items-center gap-1">
                <span
                  className="inline-block h-2.5 w-2.5 border border-[#1f6b5e]"
                  style={{ background: 'rgba(31, 107, 94, 0.3)' }}
                />
                {tn('consensus.resolvedCount', disputed.length - open.length)}
              </span>
            )}
            {showConsensus && open.length > 0 && (
              <span className="ml-auto inline-flex items-center gap-1">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  aria-keyshortcuts="Alt+N"
                  onClick={goNext}
                >
                  {t('consensus.nextCell')} <kbd className="mono text-2xs">Alt N</kbd>
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  aria-keyshortcuts="Alt+V"
                  disabled={!active || !myText(active.r, active.c).trim()}
                  title={t('consensus.confirmMineHint')}
                  onClick={confirmAndNext}
                >
                  {t('consensus.confirmMine')} <kbd className="mono text-2xs">Alt V</kbd>
                </button>
              </span>
            )}
            <label
              className={`${showConsensus && open.length > 0 ? '' : 'ml-auto '}inline-flex items-center gap-1`}
            >
              <input
                type="checkbox"
                checked={showConsensus}
                onChange={(event) => setShowConsensus(event.target.checked)}
              />
              {t('consensus.editorToggle')}
            </label>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <span>{consensus.models.map((model) => model.name).join(' · ')}</span>
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2.5 w-2.5"
                style={{ background: 'rgba(232, 161, 0, 0.45)' }}
              />
              {t('consensus.legendPartly')}
            </span>
            <span className="inline-flex items-center gap-1">
              <span
                className="inline-block h-2.5 w-2.5 border border-[#a3000e]"
                style={{ background: 'rgba(163, 0, 14, 0.25)' }}
              />
              {t('consensus.legendDisagreeCell')}
            </span>
            <span>{t('consensus.editorHover')}</span>
            <span>{t('consensus.editorRightClick')}</span>
          </div>
          {groups.length > 0 && (
            <ul className="space-y-0.5" data-testid="confirm-groups">
              {groups.slice(0, 3).map((group) => (
                <li
                  key={`${group.column}-${group.agree.join()}`}
                  className="flex flex-wrap items-center gap-2"
                >
                  <span>
                    {t('consensus.groupLine', {
                      n: group.cells.length,
                      column: columnName(group.column),
                      agree: group.agree.map(modelName).join(', '),
                      differ: group.differ.map(modelName).join(', '),
                    })}
                  </span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => goToCell(group.cells[0])}
                  >
                    {t('consensus.groupFirst')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => void confirmGroup(group)}
                  >
                    {t('consensus.groupAccept', { n: group.cells.length })}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {showConsensus && (
            <div data-testid="consensus-inspector-region" aria-live="polite" aria-atomic="false">
              {active && activeConsensus && activeConsensus.score != null && (
                <div
                  data-testid="consensus-inspector"
                  role="region"
                  aria-label={t('consensus.inspectorLabel', {
                    cell: selectionLabel({
                      startRow: active.r,
                      startColumn: active.c,
                      endRow: active.r,
                      endColumn: active.c,
                    }),
                  })}
                  className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-1 text-2xs"
                >
                  <span className="mono font-semibold text-[color:var(--color-ink)]">
                    {selectionLabel({
                      startRow: active.r,
                      startColumn: active.c,
                      endRow: active.r,
                      endColumn: active.c,
                    })}
                  </span>
                  {activeConsensus.kind !== 'same' && (
                    <span
                      className="font-semibold text-[color:var(--color-ink)]"
                      data-testid="consensus-inspector-kind"
                    >
                      {activeConsensus.kind === 'convention'
                        ? `${t('consensus.kind.convention')}: ${activeConsensus.conventions.map((rule) => t(`consensus.rule.${rule}`)).join(', ')}`
                        : t(`consensus.kind.${activeConsensus.kind}`)}
                    </span>
                  )}
                  <span className="text-[color:var(--color-ink-3)]">
                    {t('consensus.mine')}:{' '}
                    <span className="mono text-[color:var(--color-ink)]">{activeMine || '—'}</span>
                  </span>
                  {consensus.models.map((model) => {
                    const value = activeConsensus.values[model.key]
                    return (
                      <span key={model.key} className="inline-flex items-baseline gap-1">
                        <span className="font-semibold text-[color:var(--color-ink)]">
                          {model.name}:
                        </span>
                        {value == null || !value.trim() ? (
                          <span className="italic text-[color:var(--color-ink-3)]">
                            {value == null ? t('consensus.noValue') : t('consensus.emptyValue')}
                          </span>
                        ) : (
                          <span className="mono text-[color:var(--color-ink)]">
                            {charDiff(activeMine, value)
                              .filter((part) => part.kind !== 'del')
                              .map((part, index) =>
                                part.kind === 'same' ? (
                                  <span key={index}>{part.text}</span>
                                ) : (
                                  <mark
                                    key={index}
                                    className="bg-[color:var(--color-sig-wash)] text-[color:var(--color-sig-text)]"
                                  >
                                    {part.text}
                                  </mark>
                                ),
                              )}
                          </span>
                        )}
                      </span>
                    )
                  })}
                  {activeChoices.length > 0 && (
                    <span
                      className="ml-auto inline-flex flex-wrap items-center gap-1"
                      data-testid="consensus-inspector-choices"
                    >
                      {activeChoices.length <= 3 ? (
                        activeChoices.map((choice, index) => (
                          <button
                            key={`${choice.model ?? index}-${choice.value}`}
                            type="button"
                            className="btn btn-sm"
                            aria-keyshortcuts={index < 9 ? `Alt+${index + 1}` : undefined}
                            onClick={() => applyCellChoice(active.r, active.c, choice)}
                          >
                            {choice.label}
                            {index < 9 && <kbd className="mono text-2xs">Alt {index + 1}</kbd>}
                          </button>
                        ))
                      ) : (
                        <Menu
                          label={t('consensus.applyReadingMenu', { n: activeChoices.length })}
                          align="right"
                        >
                          {activeChoices.map((choice, index) => (
                            <button
                              key={`${choice.model ?? index}-${choice.value}`}
                              type="button"
                              className="menu-item flex items-center justify-between gap-2"
                              aria-keyshortcuts={index < 9 ? `Alt+${index + 1}` : undefined}
                              onClick={() => applyCellChoice(active.r, active.c, choice)}
                            >
                              <span>{choice.label}</span>
                              {index < 9 && (
                                <kbd className="mono text-2xs text-[color:var(--color-ink-3)]">
                                  Alt {index + 1}
                                </kbd>
                              )}
                            </button>
                          ))}
                        </Menu>
                      )}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {saveError != null && (
        <div
          ref={saveErrorRef}
          tabIndex={-1}
          data-testid="table-save-error"
          className="outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--color-ink)]"
        >
          <ErrorNotice
            error={saveError}
            onRetry={() => void flushLatest.current().catch(() => {})}
            retrying={saving}
            actions={
              closeSaveFailed && onDiscardAndClose ? (
                <button
                  type="button"
                  onClick={discardAndClose}
                  disabled={saving}
                  className="btn btn-sm btn-danger"
                >
                  {t('table.discardAndClose')}
                </button>
              ) : undefined
            }
          />
        </div>
      )}

      {notice && (
        <WarnNotice title={t('table.notice')}>
          <span className="flex flex-wrap items-center gap-2">{notice}</span>
        </WarnNotice>
      )}

      <div ref={workspace} className="flex min-h-0 flex-1 flex-col gap-2 md:flex-row">
        <div
          className="flex h-56 min-w-0 shrink-0 flex-col md:h-auto md:min-h-0 md:shrink md:flex-[0_0_var(--img-w)]"
          style={{ ['--img-w' as string]: `${imageWidth}%` }}
        >
          <TablePageImage
            key={showPage ? 'page' : 'crop'}
            src={showPage && pageImageUrl ? pageImageUrl : `${API_BASE}/blocks/${serverId}/crop`}
            pageId={showPage ? pageId : null}
            imageSize={showPage ? pageImageSize : null}
            mode={showPage ? 'page' : 'crop'}
            onModeChange={pageImageUrl ? (next) => setShowPage(next === 'page') : undefined}
            focus={imageFocus}
          />
        </div>
        <div className="hidden md:flex">
          <Splitter
            value={(workspaceWidth * imageWidth) / 100}
            min={workspaceWidth * 0.25}
            max={workspaceWidth * 0.65}
            side="left"
            label={t('table.imageWidth')}
            onChange={(width) => setImageWidth((width / workspaceWidth) * 100)}
            onReset={() => setImageWidth(45)}
          />
        </div>
        <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
          <ErrorBoundary tier="editor" resetKeys={[serverId, version]}>
            <Suspense fallback={<LoadingGrid label={t('content.tableLoading')} rows={10} />}>
              <UniverSheet
                key={`${serverId}:${version}:${sheetFallbackRevision}`}
                grid={grid}
                onGridChange={commitFromSheet}
                onColumnOp={runColumnOp}
                onTrackOp={runTrackOp}
                onSaveHeader={projectId != null ? openSaveHeader : undefined}
                onApplyHeader={projectId != null ? openApplyHeader : undefined}
                suspects={checks?.suspects}
                disagreements={disagreements}
                cellChoices={cellChoices}
                onCellChoice={onCellChoice}
                onEscapeExit={focusWorkspaceExit}
                onControllerChange={setSheetController}
                onUndo={undo}
                onRedo={redo}
                onSelectionChange={(sel) => {
                  setActive({ r: sel.startRow, c: sel.startColumn })
                  setSelection(sel)
                }}
                intro
              />
            </Suspense>
          </ErrorBoundary>
        </div>
      </div>

      {splitAt !== null && (
        <SplitColumnDialog
          grid={gridRef.current ?? grid}
          column={splitAt}
          onApply={applySplit}
          onClose={() => setSplitAt(null)}
        />
      )}

      {headerDialog && projectId != null && (
        <KnownHeaderDialog
          projectId={projectId}
          mode={headerDialog.mode}
          template={headerDialog.template}
          headers={knownHeaders}
          onHeadersChange={setKnownHeaders}
          onApply={headerDialog.mode === 'apply' ? applyKnownHeader : undefined}
          onClose={() => setHeaderDialog(null)}
        />
      )}

      {keyboardDialogOpen && (
        <VirtualKeyboardDialog
          projectId={projectId}
          layout={keyboard}
          canEdit={canEdit}
          onSave={saveKeyboard}
          onClose={() => setKeyboardDialogOpen(false)}
        />
      )}
    </div>
  )
}
