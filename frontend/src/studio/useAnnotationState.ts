import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../i18n'
import { ApiError, apiGet, apiPut } from '../lib/api'
import { bboxPoints, type Pt, toPage } from '../lib/coords'
import { describeError } from '../lib/errors'
import { rebaseTags } from '../lib/standoff'
import type {
  BlockBulkWrite,
  BlockComment,
  BlockListOut,
  BlockOut,
  BlockTag,
  LabelDef,
  PageItem,
  TableGrid,
  TableGridOut,
  TableSaveOut,
} from '../lib/types'
import {
  clampPoints,
  mergeBlocksGeometry,
  splitBlockGeometry,
  splitTextByRatio,
  translateBlocksPoints,
} from './canvasGeometry'
import { shouldIgnoreShortcut } from './shortcutGuard'
import type { DisplayBlock, SaveStatus, SplitAxis, Tool, UpdateBlockOptions } from './types'
import { type OutsideStep, useHistory } from './useHistory'
import { matchStudioShortcut, useStudioShortcuts } from './useStudioShortcuts'

let _cid = 0
function nextId(): string {
  _cid += 1
  return `c${_cid}`
}

export const BLOCK_CLIPBOARD_STORAGE_KEY = 'tabularium.studio.blockClipboard.v1'
const PASTE_OFFSET_PX = 16

export interface ClipboardBlock {
  label: string
  kind: 'rect' | 'polygon'
  /** Points normalized to source page pixel coordinates. */
  points: Pt[]
  content: string
}

interface BlockClipboardPayload {
  sourcePageId: number | null
  blocks: ClipboardBlock[]
  pasteCount: number
}

let memoryClipboard: BlockClipboardPayload | null = null
const clipboardListeners = new Set<() => void>()

function notifyClipboardListeners(): void {
  for (const listener of clipboardListeners) listener()
}

function isValidClipboardBlock(value: unknown): value is ClipboardBlock {
  if (!value || typeof value !== 'object') return false
  const item = value as Record<string, unknown>
  if (typeof item.label !== 'string' || typeof item.content !== 'string') return false
  if (item.kind !== 'rect' && item.kind !== 'polygon') return false
  if (!Array.isArray(item.points) || item.points.length < 2) return false
  return item.points.every(
    (pt) =>
      Boolean(pt) &&
      typeof pt === 'object' &&
      typeof (pt as Pt).x === 'number' &&
      Number.isFinite((pt as Pt).x) &&
      typeof (pt as Pt).y === 'number' &&
      Number.isFinite((pt as Pt).y),
  )
}

function parseClipboardPayload(raw: string | null): BlockClipboardPayload | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw) as Partial<BlockClipboardPayload> | null
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.blocks)) return null
    const validBlocks = parsed.blocks.filter(isValidClipboardBlock)
    if (validBlocks.length === 0) return null
    return {
      sourcePageId: typeof parsed.sourcePageId === 'number' ? parsed.sourcePageId : null,
      blocks: validBlocks.map((b) => ({
        label: b.label,
        kind: b.kind,
        content: b.content,
        points: b.points.map((pt) => ({ x: pt.x, y: pt.y })),
      })),
      pasteCount:
        typeof parsed.pasteCount === 'number' &&
        Number.isFinite(parsed.pasteCount) &&
        parsed.pasteCount >= 0
          ? Math.floor(parsed.pasteCount)
          : 0,
    }
  } catch {
    return null
  }
}

function readBlockClipboard(): BlockClipboardPayload | null {
  try {
    if (typeof sessionStorage !== 'undefined') {
      const stored = parseClipboardPayload(sessionStorage.getItem(BLOCK_CLIPBOARD_STORAGE_KEY))
      if (stored) {
        memoryClipboard = stored
        return stored
      }
    }
  } catch {
    // sessionStorage unavailable or restricted: fall back to in-memory clipboard.
  }
  return memoryClipboard
}

function writeBlockClipboard(payload: BlockClipboardPayload | null): void {
  memoryClipboard = payload
  try {
    if (typeof sessionStorage !== 'undefined') {
      if (payload && payload.blocks.length > 0) {
        sessionStorage.setItem(BLOCK_CLIPBOARD_STORAGE_KEY, JSON.stringify(payload))
      } else {
        sessionStorage.removeItem(BLOCK_CLIPBOARD_STORAGE_KEY)
      }
    }
  } catch {
    // sessionStorage unavailable or quota exceeded: keep in-memory clipboard.
  }
  notifyClipboardListeners()
}

/** Clears both in-memory and sessionStorage block clipboard (used in tests). */
export function clearBlockClipboard(): void {
  writeBlockClipboard(null)
}

function resolveDisplayBounds(
  page: PageItem | null,
  ratio: number,
  explicitBounds?: { w: number; h: number },
): { w: number; h: number } | null {
  if (explicitBounds && explicitBounds.w > 0 && explicitBounds.h > 0) {
    return explicitBounds
  }
  if (page && page.width > 0 && page.height > 0 && ratio > 0) {
    return { w: page.width * ratio, h: page.height * ratio }
  }
  return null
}

function placeClipboardPoints(
  pagePoints: Pt[],
  ratio: number,
  offsetPx: number,
  bounds: { w: number; h: number } | null,
): Pt[] {
  const safeRatio = ratio > 0 ? ratio : 1
  const shifted = pagePoints.map((pt) => ({
    x: pt.x * safeRatio + offsetPx,
    y: pt.y * safeRatio + offsetPx,
  }))
  if (!bounds || bounds.w <= 0 || bounds.h <= 0 || shifted.length === 0) {
    return shifted
  }
  const box = bboxPoints(shifted)
  const fixX =
    box.w <= bounds.w
      ? box.x < 0
        ? -box.x
        : box.x + box.w > bounds.w
          ? bounds.w - (box.x + box.w)
          : 0
      : -box.x
  const fixY =
    box.h <= bounds.h
      ? box.y < 0
        ? -box.y
        : box.y + box.h > bounds.h
          ? bounds.h - (box.y + box.h)
          : 0
      : -box.y
  const repositioned =
    fixX === 0 && fixY === 0 ? shifted : shifted.map((pt) => ({ x: pt.x + fixX, y: pt.y + fixY }))
  return clampPoints(repositioned, bounds)
}

/** Remote state the server attaches to an annotation conflict. */
type RemoteState = { items: BlockOut[]; annotation_revision?: number }

function remoteOf(error: ApiError): RemoteState | null {
  try {
    const detail = (JSON.parse(error.body) as { detail?: unknown }).detail
    if (!detail || typeof detail !== 'object') return null
    const remote = (detail as { remote?: unknown }).remote
    if (!remote || typeof remote !== 'object') return null
    return remote as RemoteState
  } catch {
    return null
  }
}

type SentItem = BlockBulkWrite['items'][number]

/** Signature of a block, to compare what we sent with what the server really has. */
function signature(b: {
  label: string
  kind: string
  points: number[][]
  content: string
  order_idx?: number | null
  confirmed?: boolean
}): string {
  return JSON.stringify([
    b.label,
    b.kind,
    b.points,
    b.content,
    b.order_idx ?? null,
    Boolean(b.confirmed),
  ])
}

/**
 * True when the server already has exactly the blocks we were sending.
 *
 * The most frequent conflict does not come from another user but from us: two saves that left
 * together carry the same expected revision, the first advances it and the second is told the
 * page has changed. When the remote content matches ours, there is nothing to resolve.
 *
 * Cautious by construction: one new block, still without an id, is enough for the match to be
 * impossible to prove, and then the conflict stays.
 */
function landedAlready(error: ApiError, sent: SentItem[], deleted: number[]): boolean {
  const remote = remoteOf(error)
  if (!remote?.items) return false
  const byId = new Map(remote.items.map((b) => [b.id, b]))
  const canvas = remote.items.filter((b) => !b.prefill_source || b.confirmed || b.label === 'Table')
  if (canvas.length !== sent.length || deleted.some((id) => byId.has(id))) return false
  return sent.every((item) => {
    if (item.id == null) return false
    const mirror = byId.get(item.id)
    return !!mirror && signature(mirror) === signature(item)
  })
}

export interface ReadingChange {
  patch?: { id: string; label: string; content: string }[]
  remove?: string[]
  add?: { points: { x: number; y: number }[]; label: string; content: string }[]
}

export interface SelectBlockOptions {
  /** Ctrl/Cmd+click: toggle membership in multi-selection. */
  toggle?: boolean
  /** Shift+click: range select (when orderedIds provided) or additive multi-select. */
  range?: boolean
  /** Reading-order block IDs for contiguous Shift+click range selection in ContentPane. */
  orderedIds?: string[]
}

export interface UseAnnotationStateReturn {
  blocks: DisplayBlock[]
  selectedIds: string[]
  selectedId: string | null
  setSelectedId: (id: string | null) => void
  selectBlock: (id: string | null, opts?: SelectBlockOptions) => void
  tool: Tool
  setTool: (t: Tool) => void
  splitAxis: SplitAxis
  setSplitAxis: (axis: SplitAxis) => void
  toggleSplitAxis: () => void
  activeLabel: string
  setActiveLabel: (l: string) => void
  save: SaveStatus
  canUndo: boolean
  canRedo: boolean
  /** One line for the whole page: the canvas and, through `pushStep`, the drafts. */
  undo: () => void
  redo: () => void
  /** A gesture on a draft, which is not on the canvas, takes its place in the undo. */
  pushStep: (step: OutsideStep) => void
  /** The server no longer has this block: its steps can no longer be undone. */
  forgetBlock: (serverId: number) => void
  /** The page is being left: nothing of it can be undone any more. */
  clearHistory: () => void
  /** What undo takes back now; compare it with the id returned by `deleteBlock` or `applyReading`. */
  lastStep: number | null
  addBlock: (input: {
    kind: 'rect' | 'polygon'
    points: { x: number; y: number }[]
    label: string
  }) => void
  updateBlockPoints: (
    id: string,
    points: { x: number; y: number }[],
    opts?: UpdateBlockOptions,
  ) => void
  /** Split a non-table block into two consecutive blocks in a single undo step. */
  splitBlock: (
    id: string,
    axis: SplitAxis,
    cutCoord: number,
    minSize?: number,
  ) => { firstId: string; secondId: string } | null
  /** Merge two or more non-table blocks in reading order in a single undo step. */
  mergeBlocks: (ids?: string[]) => string | null
  canMerge: boolean
  selectionHasTable: boolean
  /**
   * Block already written by the backend (streaming prefill): it is added to the canvas without
   * selecting it, with a known `serverId`.
   */
  insertServerBlock: (block: DisplayBlock) => void
  setBlockLabel: (id: string, label: string) => void
  /** Bulk-update class on multiple blocks in a single undo step. Returns updated block count. */
  setBlocksLabel: (ids: string[], label: string) => number
  setBlockContent: (id: string, content: string) => void
  setBlockConfirmed: (id: string, confirmed: boolean) => void
  /** Bulk-update confirmed flag on multiple blocks in a single undo step. Returns updated block count. */
  setBlocksConfirmed: (ids: string[], confirmed: boolean) => number
  /** Translate multiple blocks by a union-clamped delta in a single undo step. */
  translateBlocks: (
    ids: string[],
    dx: number,
    dy: number,
    bounds?: { w: number; h: number },
  ) => { dx: number; dy: number; movedIds: string[] } | null
  /** Copy selected (or specified) blocks to the cross-page block clipboard. Returns copied count. */
  copyBlocks: (ids?: string[]) => number
  /** Paste blocks from the cross-page block clipboard in a single undo step. Returns created IDs. */
  pasteBlocks: (bounds?: { w: number; h: number }) => string[]
  /** Duplicate selected (or specified) blocks in place in a single undo step. Returns created IDs. */
  duplicateBlocks: (ids?: string[], bounds?: { w: number; h: number }) => string[]
  /** True when the shared cross-page block clipboard contains one or more blocks. */
  hasClipboardBlocks: boolean
  /** Update tags or comments on a block in place without creating a canvas undo step. */
  patchBlockMeta: (
    serverId: number,
    patch: { tags?: BlockTag[]; comments?: BlockComment[] },
  ) => void
  /** Resolve current serverId for a client block id (useful right after flush). */
  getServerId: (clientId: string) => number | null
  /** Returns the id of its undo step. */
  deleteBlock: (id: string) => number
  /** Delete multiple blocks in a single undo step. Returns step id, or null if none matched. */
  deleteBlocks: (ids?: string[]) => number | null
  /**
   * Model comparison: a model's reading goes into a single undo step — `patch` rewrites class and
   * text, `remove` removes, `add` adds (display coordinates). Returns the step's id.
   */
  applyReading: (change: ReadingChange) => number
  moveBlock: (id: string, dir: -1 | 1) => void
  reorderReset: () => void
  saveNow: () => Promise<void>
  /** True when there are changes not persisted yet. */
  dirty: boolean
  /**
   * Synchronous read of `dirty`: it serves those who must decide *before* changing page, without
   * waiting for the render cycle.
   */
  getDirty: () => boolean
  /**
   * Save now when dirty, otherwise do nothing. To be awaited before changing page or project: the
   * debounced autosave would not protect internal navigation, only the closing of the browser.
   */
  flush: () => Promise<void>
  runExternal: <T extends { annotation_revision?: number }>(write: () => Promise<T>) => Promise<T>
  /** Start over from these blocks; the undo steps on the blocks `keepSteps` accepts survive. */
  reset: (
    blocks?: DisplayBlock[],
    annotationRevision?: number,
    keepSteps?: (serverId: number) => boolean,
  ) => void
  /**
   * Adopt the remote state without touching the selection when the block still exists. Used by
   * the live channel: another user saved and the canvas realigns to the server's version.
   */
  adoptRemote: (
    blocks: DisplayBlock[],
    annotationRevision?: number,
    keepSteps?: (serverId: number) => boolean,
  ) => void
  /**
   * Revision currently applied: the live channel compares it with the event's to ignore the echo
   * of its own changes.
   */
  getRevision: () => number
  /** The write on its way to the server, if any: until it settles the revision may be behind. */
  getWriting: () => Promise<void> | null
  /**
   * Realign the expected revision after a write that does not go through the autosave (saving a
   * table grid, patching a block): the server advanced it and the canvas must know.
   */
  syncRevision: (annotationRevision: number | undefined) => void
  selectedBlock: DisplayBlock | null
  selectedBboxPage: { x: number; y: number; w: number; h: number } | null
  colorFor: (label: string) => string
}

function byServerId(blocks: DisplayBlock[]): Map<number, DisplayBlock> {
  return new Map(blocks.flatMap((b) => (b.serverId == null ? [] : [[b.serverId, b] as const])))
}

export function useAnnotationState(
  page: PageItem | null,
  ratio: number,
  labels: LabelDef[],
  keyboardEnabled = true,
): UseAnnotationStateReturn {
  const hist = useHistory<DisplayBlock[]>([])
  const {
    present: blocks,
    set: histSet,
    push: histPush,
    mapAll: histMapAll,
    dropSteps: histDropSteps,
    undo: histUndo,
    redo: histRedo,
    reset: histReset,
    clear: histClear,
    lastStep,
    canUndo,
    canRedo,
  } = hist
  const blocksRef = useRef(blocks)
  blocksRef.current = blocks
  const canUndoRef = useRef(canUndo)
  canUndoRef.current = canUndo
  const canRedoRef = useRef(canRedo)
  canRedoRef.current = canRedo
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const setSelectedId = useCallback((id: string | null) => {
    setSelectedIds(id ? [id] : [])
  }, [])
  const selectBlock = useCallback((id: string | null, opts?: SelectBlockOptions) => {
    if (!id) {
      setSelectedIds([])
      return
    }
    if (opts?.toggle) {
      setSelectedIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
      return
    }
    if (opts?.range) {
      setSelectedIds((prev) => {
        const anchor = prev[prev.length - 1]
        if (opts.orderedIds && opts.orderedIds.length > 0 && anchor) {
          const ai = opts.orderedIds.indexOf(anchor)
          const ti = opts.orderedIds.indexOf(id)
          if (ai !== -1 && ti !== -1) {
            const [lo, hi] = ai <= ti ? [ai, ti] : [ti, ai]
            const slice = opts.orderedIds.slice(lo, hi + 1)
            const merged = new Set([...prev, ...slice])
            return opts.orderedIds.filter((item) => merged.has(item))
          }
        }
        return prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
      })
      return
    }
    setSelectedIds([id])
  }, [])
  // Start with the hand: a page is explored before editing it, and a drag does not move a block
  // by mistake. A click on a block selects it anyway; to move or resize it one switches to V.
  const [tool, setTool] = useState<Tool>('pan')
  const [splitAxis, setSplitAxis] = useState<SplitAxis>('horizontal')
  const toggleSplitAxis = useCallback(() => {
    setSplitAxis((cur) => (cur === 'horizontal' ? 'vertical' : 'horizontal'))
  }, [])
  const [activeLabel, setActiveLabel] = useState('Text')
  const [save, setSave] = useState<SaveStatus>({ state: 'idle' })
  const dirtyRef = useRef(false)
  // Blocks deleted and not saved yet. The server cannot deduce the deletion from their absence —
  // drafts the canvas does not carry also live on the page — so it is declared. An undo brings
  // them back among the blocks and the server ignores the request for that id.
  const deletedRef = useRef<Set<number>>(new Set())
  // Blocks on the server at the last load or save, by id: the ones a save drops are gone.
  const savedRef = useRef<Map<number, DisplayBlock>>(new Map())
  // Grids of the deleted tables, by client id. The server deletes a grid with its block,
  // so undoing the deletion must write it back or the corrected cells would be lost.
  const deletedGridsRef = useRef<Map<string, TableGrid>>(new Map())
  // One save at a time. Two concurrent PUTs carry the same `expected_revision`: the first
  // advances it, the second finds the page already changed and the server declares a conflict —
  // which is not another user's, it is us twice. It happened regularly when a gesture started the
  // autosave and a `flush` together (the table's re-detection).
  const inFlightRef = useRef<Promise<void> | null>(null)
  // With an open conflict the autosave stops: retrying with the same stale revision gives the
  // same 409 forever, and that is what was seen — a warning that came back every 700 ms. It
  // starts again from the remote reload.
  const conflictRef = useRef(false)
  const annotationRevisionRef = useRef(page?.annotation_revision ?? 0)
  // Reactive copy of dirtyRef: the "not saved" indicator in the UI must update on render, while
  // navigation reads the ref synchronously (getDirty) without waiting for the render cycle.
  const [dirty, setDirty] = useState(false)
  const changeVersion = useRef(0)
  const markDirty = useCallback(() => {
    changeVersion.current += 1
    if (!dirtyRef.current) {
      dirtyRef.current = true
      setDirty(true)
    }
  }, [])
  const clearDirty = useCallback(() => {
    dirtyRef.current = false
    setDirty(false)
  }, [])

  // Undo/redo change the blocks just as much as an addition: they must be saved. After their use
  // we mark the state as "dirty" so the autosave persists the restored version too (otherwise,
  // changing page or reloading, one went back to the state before the undo).
  // A draft's step writes to the server by itself. Until it is done nothing else is undone: it may
  // read the page again, which would overwrite what was undone in the meantime.
  const stepRunning = useRef(false)
  const travel = useCallback(
    (direction: 'undo' | 'redo') => {
      if (stepRunning.current || !(direction === 'undo' ? canUndoRef.current : canRedoRef.current))
        return
      const step = direction === 'undo' ? histUndo() : histRedo()
      if (!step) {
        markDirty()
        return
      }
      stepRunning.current = true
      void step[direction]().finally(() => {
        stepRunning.current = false
      })
    },
    [histUndo, histRedo, markDirty],
  )
  const undo = useCallback(() => travel('undo'), [travel])
  const redo = useCallback(() => travel('redo'), [travel])

  const reset = useCallback(
    (
      nextBlocks: DisplayBlock[] = [],
      annotationRevision = page?.annotation_revision ?? 0,
      keepSteps?: (serverId: number) => boolean,
    ) => {
      histReset(nextBlocks, keepSteps)
      savedRef.current = byServerId(nextBlocks)
      deletedGridsRef.current.clear()
      deletedRef.current.clear()
      conflictRef.current = false
      annotationRevisionRef.current = annotationRevision
      setSelectedId(null)
      clearDirty()
      setSave({ state: 'idle' })
    },
    [histReset, clearDirty, page?.annotation_revision, setSelectedId],
  )

  const syncRevision = useCallback((annotationRevision: number | undefined) => {
    if (typeof annotationRevision === 'number') {
      annotationRevisionRef.current = annotationRevision
    }
  }, [])

  /**
   * Adopt a remote version of the page (live channel). It replaces the present and clears the
   * canvas's history: merging two editing histories is the job of a CRDT, not of this layer — here the
   * truth stays the server's. The selection survives when the block still exists.
   */
  const adoptRemote = useCallback(
    (
      nextBlocks: DisplayBlock[],
      annotationRevision?: number,
      keepSteps?: (serverId: number) => boolean,
    ) => {
      histReset(nextBlocks, keepSteps)
      savedRef.current = byServerId(nextBlocks)
      deletedGridsRef.current.clear()
      deletedRef.current.clear()
      conflictRef.current = false
      if (typeof annotationRevision === 'number') {
        annotationRevisionRef.current = annotationRevision
      }
      setSelectedIds((cur) => cur.filter((id) => nextBlocks.some((b) => b.id === id)))
      clearDirty()
      setSave({ state: 'idle' })
    },
    [histReset, clearDirty],
  )

  const getRevision = useCallback(() => annotationRevisionRef.current, [])

  // --- block operations -----------------------------------------------------
  const addBlock = useCallback(
    (input: { kind: 'rect' | 'polygon'; points: { x: number; y: number }[]; label: string }) => {
      markDirty()
      const id = nextId()
      histSet((prev) => {
        const nextOrder = prev.reduce((max, b) => Math.max(max, b.orderIdx ?? 0), 0) + 1
        const block: DisplayBlock = {
          id,
          serverId: null,
          label: input.label,
          kind: input.kind,
          points: input.points,
          content: '',
          orderIdx: nextOrder,
          confirmed: false,
        }
        return [...prev, block]
      })
      setSelectedId(id)
    },
    [histSet, markDirty, setSelectedId],
  )

  const updateBlockPoints = useCallback(
    (id: string, points: { x: number; y: number }[], opts?: UpdateBlockOptions) => {
      markDirty()
      histSet(
        (prev) => prev.map((b) => (b.id === id ? { ...b, points } : b)),
        opts?.coalesceKey ? { coalesceKey: opts.coalesceKey } : undefined,
      )
    },
    [histSet, markDirty],
  )

  /**
   * Insert a block that arrived from the server during the prefill's streaming, without selecting
   * it: the canvas fills up as the backend writes. `serverId` is already known, so the autosave
   * updates it without inserting it again.
   */
  const insertServerBlock = useCallback(
    (block: DisplayBlock) => {
      markDirty()
      histSet((prev) => [...prev, block])
    },
    [histSet, markDirty],
  )

  const setBlockLabel = useCallback(
    (id: string, label: string) => {
      markDirty()
      histSet((prev) => prev.map((b) => (b.id === id ? { ...b, label } : b)))
    },
    [histSet, markDirty],
  )

  const setBlocksLabel = useCallback(
    (ids: string[], label: string): number => {
      const targetIds = new Set(ids)
      const matching = blocksRef.current.filter((b) => targetIds.has(b.id))
      if (matching.length === 0) return 0
      if (matching.every((b) => b.label === label)) return 0
      markDirty()
      histSet((prev) => prev.map((b) => (targetIds.has(b.id) ? { ...b, label } : b)))
      return matching.length
    },
    [histSet, markDirty],
  )

  const setBlockContent = useCallback(
    (id: string, content: string) => {
      markDirty()
      // Typing is a single gesture: keystrokes close together in the same cell do not generate an
      // undo step per letter.
      histSet(
        (prev) =>
          prev.map((b) =>
            b.id === id
              ? {
                  ...b,
                  content,
                  tags: b.tags?.length ? rebaseTags(b.content, content, b.tags) : b.tags,
                }
              : b,
          ),
        {
          coalesceKey: `content:${id}`,
        },
      )
    },
    [histSet, markDirty],
  )

  const setBlockConfirmed = useCallback(
    (id: string, confirmed: boolean) => {
      markDirty()
      histSet((prev) => prev.map((b) => (b.id === id ? { ...b, confirmed } : b)))
    },
    [histSet, markDirty],
  )

  const setBlocksConfirmed = useCallback(
    (ids: string[], confirmed: boolean): number => {
      const targetIds = new Set(ids)
      const matching = blocksRef.current.filter((b) => targetIds.has(b.id))
      if (matching.length === 0) return 0
      if (matching.every((b) => b.confirmed === confirmed)) return 0
      markDirty()
      histSet((prev) => prev.map((b) => (targetIds.has(b.id) ? { ...b, confirmed } : b)))
      return matching.length
    },
    [histSet, markDirty],
  )

  const translateBlocks = useCallback(
    (
      ids: string[],
      dx: number,
      dy: number,
      bounds?: { w: number; h: number },
    ): { dx: number; dy: number; movedIds: string[] } | null => {
      const targetIds = new Set(ids)
      const matching = blocksRef.current.filter((b) => targetIds.has(b.id))
      const translated = translateBlocksPoints(matching, dx, dy, bounds)
      if (!translated) return null
      markDirty()
      histSet((prev) =>
        prev.map((b) => {
          const nextPoints = translated.pointsById.get(b.id)
          return nextPoints ? { ...b, points: nextPoints } : b
        }),
      )
      return {
        dx: translated.dx,
        dy: translated.dy,
        movedIds: matching.map((b) => b.id),
      }
    },
    [histSet, markDirty],
  )

  const [hasClipboardBlocks, setHasClipboardBlocks] = useState<boolean>(
    () => (readBlockClipboard()?.blocks.length ?? 0) > 0,
  )
  useEffect(() => {
    const sync = () => {
      setHasClipboardBlocks((readBlockClipboard()?.blocks.length ?? 0) > 0)
    }
    sync()
    clipboardListeners.add(sync)
    return () => {
      clipboardListeners.delete(sync)
    }
  }, [])

  const copyBlocks = useCallback(
    (ids?: string[]): number => {
      const candidateIds = ids ?? selectedIds
      const targetIds = new Set(candidateIds)
      if (targetIds.size === 0) return 0
      const matching = blocksRef.current.filter((b) => targetIds.has(b.id))
      if (matching.length === 0) return 0
      const safeRatio = ratio > 0 ? ratio : 1
      const copied: ClipboardBlock[] = matching.map((b) => ({
        label: b.label,
        kind: b.kind,
        content: b.content,
        points: b.points.map((pt) => toPage(pt, safeRatio)),
      }))
      writeBlockClipboard({
        sourcePageId: page?.id ?? null,
        blocks: copied,
        pasteCount: 0,
      })
      return copied.length
    },
    [page?.id, ratio, selectedIds],
  )

  const insertClonedBlocks = useCallback(
    (
      sourceBlocks: ClipboardBlock[],
      offsetPx: number,
      explicitBounds?: { w: number; h: number },
    ): string[] => {
      if (sourceBlocks.length === 0) return []
      const bounds = resolveDisplayBounds(page, ratio, explicitBounds)
      const createdIds = sourceBlocks.map(() => nextId())
      markDirty()
      histSet((prev) => {
        const baseOrder = prev.reduce((max, b) => Math.max(max, b.orderIdx ?? 0), 0)
        const created: DisplayBlock[] = sourceBlocks.map((item, idx) => ({
          id: createdIds[idx],
          serverId: null,
          label: item.label,
          kind: item.kind,
          points: placeClipboardPoints(item.points, ratio, offsetPx, bounds),
          content: item.content,
          orderIdx: baseOrder + idx + 1,
          confirmed: false,
        }))
        return [...prev, ...created]
      })
      setSelectedIds(createdIds)
      return createdIds
    },
    [histSet, markDirty, page, ratio],
  )

  const pasteBlocks = useCallback(
    (bounds?: { w: number; h: number }): string[] => {
      const payload = readBlockClipboard()
      if (!payload || payload.blocks.length === 0) return []
      const samePage =
        payload.sourcePageId != null && page?.id != null && payload.sourcePageId === page.id
      const offsetPx = samePage ? PASTE_OFFSET_PX * (payload.pasteCount + 1) : 0
      const createdIds = insertClonedBlocks(payload.blocks, offsetPx, bounds)
      if (samePage && createdIds.length > 0) {
        writeBlockClipboard({
          ...payload,
          pasteCount: payload.pasteCount + 1,
        })
      }
      return createdIds
    },
    [insertClonedBlocks, page?.id],
  )

  const duplicateBlocks = useCallback(
    (ids?: string[], bounds?: { w: number; h: number }): string[] => {
      const candidateIds = ids ?? selectedIds
      const targetIds = new Set(candidateIds)
      if (targetIds.size === 0) return []
      const matching = blocksRef.current.filter((b) => targetIds.has(b.id))
      if (matching.length === 0) return []
      const safeRatio = ratio > 0 ? ratio : 1
      const sourceBlocks: ClipboardBlock[] = matching.map((b) => ({
        label: b.label,
        kind: b.kind,
        content: b.content,
        points: b.points.map((pt) => toPage(pt, safeRatio)),
      }))
      return insertClonedBlocks(sourceBlocks, PASTE_OFFSET_PX, bounds)
    },
    [insertClonedBlocks, ratio, selectedIds],
  )

  const patchBlockMeta = useCallback(
    (serverId: number, patch: { tags?: BlockTag[]; comments?: BlockComment[] }) => {
      histMapAll((snapshot) =>
        snapshot.map((b) => (b.serverId === serverId ? { ...b, ...patch } : b)),
      )
    },
    [histMapAll],
  )

  const getServerId = useCallback((clientId: string): number | null => {
    for (const [sid, b] of savedRef.current) {
      if (b.id === clientId) return sid
    }
    return null
  }, [])

  const deleteBlock = useCallback(
    (id: string) => {
      markDirty()
      return histSet((prev) => {
        const gone = prev.find((b) => b.id === id)
        if (gone?.serverId) deletedRef.current.add(gone.serverId)
        const next = prev.filter((b) => b.id !== id)
        setSelectedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : cur))
        return next
      })
    },
    [histSet, markDirty],
  )

  const deleteBlocks = useCallback(
    (ids?: string[]): number | null => {
      const candidateIds = ids ?? selectedIds
      const targetIds = new Set(candidateIds)
      if (targetIds.size === 0) return null
      const matching = blocksRef.current.filter((b) => targetIds.has(b.id))
      if (matching.length === 0) return null
      markDirty()
      return histSet((prev) => {
        for (const b of prev) {
          if (targetIds.has(b.id) && b.serverId != null) {
            deletedRef.current.add(b.serverId)
          }
        }
        const next = prev.filter((b) => !targetIds.has(b.id))
        setSelectedIds((cur) => cur.filter((x) => !targetIds.has(x)))
        return next
      })
    },
    [histSet, markDirty, selectedIds],
  )

  const splitBlock = useCallback(
    (
      id: string,
      axis: SplitAxis,
      cutCoord: number,
      minSize = 3,
    ): { firstId: string; secondId: string } | null => {
      const target = blocksRef.current.find((b) => b.id === id)
      if (!target || target.label === 'Table') return null
      const split = splitBlockGeometry(target.kind, target.points, axis, cutCoord, minSize)
      if (!split) return null
      const [firstContent, secondContent] = splitTextByRatio(target.content, split.ratio)
      const secondId = nextId()
      markDirty()
      histSet((prev) => {
        const current = prev.find((b) => b.id === id)
        if (!current) return prev
        const sorted = [...prev].sort(
          (a, b) =>
            (a.orderIdx ?? Number.MAX_SAFE_INTEGER) - (b.orderIdx ?? Number.MAX_SAFE_INTEGER),
        )
        const firstBlock: DisplayBlock = {
          ...current,
          points: split.first,
          content: firstContent,
          tags: current.tags?.length
            ? rebaseTags(current.content, firstContent, current.tags)
            : current.tags,
        }
        const secondBlock: DisplayBlock = {
          id: secondId,
          serverId: null,
          label: current.label,
          kind: current.kind,
          points: split.second,
          content: secondContent,
          orderIdx: null,
          confirmed: current.confirmed,
        }
        const idx = sorted.findIndex((b) => b.id === id)
        if (idx === -1) return prev
        const expanded = [
          ...sorted.slice(0, idx),
          firstBlock,
          secondBlock,
          ...sorted.slice(idx + 1),
        ]
        return expanded.map((b, i) => ({ ...b, orderIdx: i + 1 }))
      })
      setSelectedIds([target.id])
      return { firstId: target.id, secondId }
    },
    [histSet, markDirty],
  )

  const mergeBlocks = useCallback(
    (ids?: string[]): string | null => {
      const present = blocksRef.current
      const candidateIds = ids ?? selectedIds
      const uniqueIds = Array.from(new Set(candidateIds))
      const chosenRaw = present.filter((b) => uniqueIds.includes(b.id))
      if (chosenRaw.length < 2) return null
      if (chosenRaw.some((b) => b.label === 'Table')) return null
      const indexById = new Map(present.map((b, i) => [b.id, i]))
      const chosen = [...chosenRaw].sort((a, b) => {
        const oa = a.orderIdx ?? Number.MAX_SAFE_INTEGER
        const ob = b.orderIdx ?? Number.MAX_SAFE_INTEGER
        if (oa !== ob) return oa - ob
        return (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0)
      })
      const mergedGeom = mergeBlocksGeometry(chosen)
      if (!mergedGeom) return null
      const primary = chosen[0]
      const absorbedIds = new Set(chosen.slice(1).map((b) => b.id))
      const mergedContent = chosen
        .map((b) => b.content)
        .filter((c) => c.trim().length > 0)
        .join('\n')
      const mergedConfirmed = chosen.every((b) => b.confirmed)
      markDirty()
      histSet((prev) => {
        for (const b of prev) {
          if (absorbedIds.has(b.id) && b.serverId != null) {
            deletedRef.current.add(b.serverId)
          }
        }
        return prev
          .filter((b) => !absorbedIds.has(b.id))
          .map((b) =>
            b.id === primary.id
              ? {
                  ...b,
                  kind: mergedGeom.kind,
                  points: mergedGeom.points,
                  content: mergedContent,
                  orderIdx: primary.orderIdx,
                  confirmed: mergedConfirmed,
                  tags: b.tags?.length ? rebaseTags(b.content, mergedContent, b.tags) : b.tags,
                }
              : b,
          )
      })
      setSelectedIds([primary.id])
      return primary.id
    },
    [histSet, markDirty, selectedIds],
  )

  const applyReading = useCallback(
    (change: ReadingChange) => {
      markDirty()
      const added: DisplayBlock[] = (change.add ?? []).map((item) => ({
        id: nextId(),
        serverId: null,
        label: item.label,
        kind: 'rect',
        points: item.points,
        content: item.content,
        orderIdx: null,
        confirmed: false,
      }))
      const patches = new Map((change.patch ?? []).map((item) => [item.id, item]))
      const removed = new Set(change.remove ?? [])
      const step = histSet((prev) => {
        for (const b of prev)
          if (removed.has(b.id) && b.serverId) deletedRef.current.add(b.serverId)
        const kept = prev
          .filter((b) => !removed.has(b.id))
          .map((b) => {
            const p = patches.get(b.id)
            return p ? { ...b, label: p.label, content: p.content } : b
          })
        return [...kept, ...added]
      })
      const focus = added[0]?.id ?? change.patch?.[0]?.id ?? null
      if (focus) setSelectedId(focus)
      else setSelectedIds((cur) => cur.filter((id) => !removed.has(id)))
      return step
    },
    [histSet, markDirty, setSelectedId],
  )

  const moveBlock = useCallback(
    (id: string, dir: -1 | 1) => {
      markDirty()
      histSet((prev) => {
        const sorted = [...prev].sort(
          (a, b) =>
            (a.orderIdx ?? Number.MAX_SAFE_INTEGER) - (b.orderIdx ?? Number.MAX_SAFE_INTEGER),
        )
        const i = sorted.findIndex((b) => b.id === id)
        const j = i + dir
        if (i < 0 || j < 0 || j >= sorted.length) return prev
        ;[sorted[i], sorted[j]] = [sorted[j], sorted[i]]
        const posById = new Map(sorted.map((b, idx) => [b.id, idx + 1]))
        return prev.map((b) => ({ ...b, orderIdx: posById.get(b.id) ?? b.orderIdx }))
      })
    },
    [histSet, markDirty],
  )

  const reorderReset = useCallback(() => {
    markDirty()
    histSet((prev) => {
      const sorted = [...prev].sort(
        (a, b) => (a.orderIdx ?? Number.MAX_SAFE_INTEGER) - (b.orderIdx ?? Number.MAX_SAFE_INTEGER),
      )
      const posById = new Map(sorted.map((b, idx) => [b.id, idx + 1]))
      return prev.map((b) => ({ ...b, orderIdx: posById.get(b.id) ?? b.orderIdx }))
    })
  }, [histSet, markDirty])

  // --- salvataggio ----------------------------------------------------------
  /** A single trip to the server. The serialisation is in `saveNow`. */
  const saveOnce = useCallback(async () => {
    if (!page) return
    const present = blocksRef.current
    const sentVersion = changeVersion.current
    const clientIds = present.map((b) => b.id)
    setSave({ state: 'saving' })
    const r = ratio
    const presentServerIds = new Set(
      present.map((b) => b.serverId).filter((x): x is number => x != null),
    )
    const deleted = [...deletedRef.current].filter((id) => !presentServerIds.has(id))
    const items = present.map((b) => ({
      id: b.serverId ?? undefined,
      label: b.label,
      kind: b.kind,
      points: b.points.map((p) => {
        const pg = toPage(p, r)
        return [Number(pg.x.toFixed(2)), Number(pg.y.toFixed(2))]
      }),
      content: b.content,
      order_idx: b.orderIdx,
      confirmed: b.confirmed,
    }))
    const body: BlockBulkWrite = {
      expected_revision: annotationRevisionRef.current,
      deleted_ids: deleted,
      items,
    }
    try {
      const sent = present
      const sentIds = new Set(sent.map((b) => b.id))
      for (const [id, block] of savedRef.current) {
        if (block.label !== 'Table' || sentIds.has(block.id)) continue
        const { grid } = await apiGet<TableGridOut>(`/blocks/${id}/table`)
        if (grid) deletedGridsRef.current.set(block.id, grid)
      }
      const res = await apiPut<BlockListOut>(`/pages/${page.id}/annotations`, body)
      annotationRevisionRef.current = Number(
        res.annotation_revision ?? annotationRevisionRef.current + 1,
      )
      for (const id of deleted) deletedRef.current.delete(id)
      // The mapping of the server ids is not a change: it must not end up in the history,
      // otherwise the next "Undo" looked like a no-op. The ids come from `assigned_ids`, aligned
      // with the payload: `items` contains all the page's blocks — drafts included, which the
      // canvas does not carry — and pairing them by position gave one block another's id.
      const assigned = res.assigned_ids
      let gridError: unknown = null
      if (assigned) {
        // Before the new ids reach the canvas: the table editor must not open an empty grid.
        try {
          for (const [i, block] of sent.entries()) {
            const grid = deletedGridsRef.current.get(block.id)
            if (!grid) continue
            const saved = await apiPut<TableSaveOut>(
              `/blocks/${assigned[i]}/table?expected_revision=${annotationRevisionRef.current}`,
              grid,
            )
            annotationRevisionRef.current =
              saved.annotation_revision ?? annotationRevisionRef.current
            deletedGridsRef.current.delete(block.id)
          }
        } catch (e) {
          gridError = e
        }
        const byClient = new Map(clientIds.map((id, i) => [id, assigned[i]]))
        // A block removed by this save has no row any more: undoing the deletion must
        // insert it again, not update an id the server would refuse as a conflict.
        const onServer = new Set([...assigned, ...res.items.map((b) => b.id)])
        const gone = new Set(
          [...savedRef.current.keys(), ...deleted].filter((id) => !onServer.has(id)),
        )
        const byServer = new Map(res.items.map((b) => [b.id, b]))
        savedRef.current = new Map(sent.map((b, i) => [assigned[i], b]))
        histMapAll((snapshot) =>
          snapshot.map((b) => {
            const serverId =
              byClient.get(b.id) ?? (b.serverId != null && gone.has(b.serverId) ? null : b.serverId)
            const remote = serverId != null ? byServer.get(serverId) : undefined
            if (serverId === b.serverId && !remote) return b
            return {
              ...b,
              serverId,
              ...(remote && sentVersion === changeVersion.current
                ? { tags: remote.tags ?? [], comments: remote.comments ?? [] }
                : {}),
            }
          }),
        )
        histDropSteps((id) => gone.has(id))
      }
      if (gridError) throw gridError // still dirty: the next save tries again
      // Only now: while clean, the live echo of the first write would reload the page.
      if (sentVersion === changeVersion.current) clearDirty()
      setSave({ state: 'saved' })
    } catch (e) {
      const conflict = e instanceof ApiError && e.status === 409
      if (conflict && landedAlready(e, items, deleted)) {
        // The server already has exactly what we were sending: the conflict is with ourselves, a
        // save that left an instant earlier. There is nothing to resolve, only a revision to
        // realign.
        const remote = remoteOf(e)
        if (remote?.annotation_revision != null) {
          annotationRevisionRef.current = remote.annotation_revision
        }
        if (sentVersion === changeVersion.current) clearDirty()
        for (const id of deleted) deletedRef.current.delete(id)
        setSave({ state: 'saved' })
        return
      }
      if (conflict) conflictRef.current = true
      setSave({ state: conflict ? 'conflict' : 'error', message: describeError(e).messaggio })
    }
  }, [page, ratio, histMapAll, histDropSteps, clearDirty])

  const latestSave = useRef(saveOnce)
  latestSave.current = saveOnce
  const saveNow = useCallback(async () => {
    if (!page || !dirtyRef.current) return
    const previous = inFlightRef.current
    if (previous) {
      await previous.catch(() => undefined)
      // The save that preceded us may already have delivered everything we had to say.
      if (!dirtyRef.current || conflictRef.current) return
    }
    const run = latestSave.current()
    inFlightRef.current = run
    try {
      await run
    } finally {
      if (inFlightRef.current === run) inFlightRef.current = null
    }
  }, [page, saveOnce])

  // autosave with a 700ms debounce
  useEffect(() => {
    if (!page || !dirtyRef.current || conflictRef.current) return
    const t = setTimeout(() => void saveNow(), 700)
    return () => clearTimeout(t)
  }, [hist.present, page, saveNow, save.state])

  const flush = useCallback(async () => {
    if (inFlightRef.current) await inFlightRef.current
    while (dirtyRef.current) {
      const before = changeVersion.current
      await saveNow()
      if (dirtyRef.current && (conflictRef.current || before === changeVersion.current)) {
        throw new Error(t('annotate.saveFailed'))
      }
    }
  }, [saveNow])

  const externalQueue = useRef<Promise<unknown>>(Promise.resolve())
  const runExternal = useCallback(
    <T extends { annotation_revision?: number }>(write: () => Promise<T>): Promise<T> => {
      const operation = externalQueue.current
        .catch(() => {})
        .then(async () => {
          await flush()
          const writing = write().then((result) => {
            syncRevision(result.annotation_revision)
            return result
          })
          const lock = writing.then(
            () => {},
            () => {},
          )
          inFlightRef.current = lock
          try {
            return await writing
          } finally {
            if (inFlightRef.current === lock) inFlightRef.current = null
          }
        })
      externalQueue.current = operation
      return operation
    },
    [flush, syncRevision],
  )

  // Always up-to-date reference for the cleanup on unmount: otherwise the effect's closure does
  // not see the latest saveNow.
  const saveNowRef = useRef(saveNow)
  useEffect(() => {
    saveNowRef.current = saveNow
  }, [saveNow])

  // Changing page/project inside the app does not go through beforeunload: unmounting with dirty
  // work saves what can be saved, so the autosave does not depend on the debounce's timing.
  useEffect(
    () => () => {
      if (dirtyRef.current) void saveNowRef.current()
    },
    [],
  )

  // warn when closing/changing page with changes not saved yet
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) e.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  const { mode: shortcutMode } = useStudioShortcuts()

  // --- keyboard shortcuts (undo/redo + tools) -------------------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!keyboardEnabled) return
      if (shouldIgnoreShortcut(e, { allowModifiers: true })) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        redo()
        return
      }
      if (shortcutMode === 'single' && shouldIgnoreShortcut(e)) return
      const toolKeys: ReadonlyArray<readonly [string, Tool]> = [
        ['v', 'select'],
        ['r', 'rect'],
        ['p', 'polygon'],
        ['s', 'split'],
        ['h', 'pan'],
      ]
      for (const [key, nextTool] of toolKeys) {
        if (matchStudioShortcut(e, shortcutMode, key)) {
          if (shortcutMode === 'modifier') e.preventDefault()
          setTool(nextTool)
          return
        }
      }
      if (tool === 'split' && matchStudioShortcut(e, shortcutMode, 'x')) {
        if (shortcutMode === 'modifier') e.preventDefault()
        toggleSplitAxis()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo, keyboardEnabled, shortcutMode, tool, toggleSplitAxis])

  // --- derived --------------------------------------------------------------
  const activeSelectedIdsRef = useRef<string[]>([])
  const activeSelectedIds = useMemo(() => {
    const presentIds = new Set(blocks.map((b) => b.id))
    const next = selectedIds.filter((id) => presentIds.has(id))
    const prev = activeSelectedIdsRef.current
    if (prev.length === next.length && prev.every((id, i) => id === next[i])) {
      return prev
    }
    activeSelectedIdsRef.current = next
    return next
  }, [selectedIds, blocks])
  const selectedId =
    activeSelectedIds.length > 0 ? activeSelectedIds[activeSelectedIds.length - 1] : null
  const selectedBlocks = useMemo(
    () =>
      activeSelectedIds
        .map((id) => blocks.find((b) => b.id === id))
        .filter((b): b is DisplayBlock => Boolean(b)),
    [activeSelectedIds, blocks],
  )
  const selectionHasTable = selectedBlocks.some((b) => b.label === 'Table')
  const canMerge = selectedBlocks.length >= 2 && !selectionHasTable
  const selectedBlock = useMemo(
    () => blocks.find((b) => b.id === selectedId) ?? null,
    [blocks, selectedId],
  )
  const selectedBboxPage = useMemo(
    () =>
      selectedBlock
        ? (() => {
            const bb = bboxPoints(selectedBlock.points)
            const tl = toPage({ x: bb.x, y: bb.y }, ratio)
            const br = toPage({ x: bb.x + bb.w, y: bb.y + bb.h }, ratio)
            return { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y }
          })()
        : null,
    [selectedBlock, ratio],
  )

  const labelColors = useMemo(() => new Map(labels.map((l) => [l.name, l.color])), [labels])
  const colorFor = useCallback(
    (label: string) => labelColors.get(label) ?? '#64748b',
    [labelColors],
  )
  const forgetBlock = useCallback(
    (serverId: number) => histDropSteps((id) => id === serverId),
    [histDropSteps],
  )
  const getDirty = useCallback(() => dirtyRef.current, [])
  const getWriting = useCallback(() => inFlightRef.current, [])

  return {
    blocks,
    selectedIds: activeSelectedIds,
    selectedId,
    setSelectedId,
    selectBlock,
    tool,
    setTool,
    splitAxis,
    setSplitAxis,
    toggleSplitAxis,
    activeLabel,
    setActiveLabel,
    save,
    canUndo,
    canRedo,
    undo,
    redo,
    pushStep: histPush,
    forgetBlock,
    clearHistory: histClear,
    lastStep,
    addBlock,
    updateBlockPoints,
    splitBlock,
    mergeBlocks,
    canMerge,
    selectionHasTable,
    insertServerBlock,
    setBlockLabel,
    setBlocksLabel,
    setBlockContent,
    setBlockConfirmed,
    setBlocksConfirmed,
    translateBlocks,
    copyBlocks,
    pasteBlocks,
    duplicateBlocks,
    hasClipboardBlocks,
    patchBlockMeta,
    getServerId,
    deleteBlock,
    deleteBlocks,
    applyReading,
    moveBlock,
    reorderReset,
    saveNow,
    dirty,
    getDirty,
    flush,
    runExternal,
    reset,
    adoptRemote,
    getRevision,
    getWriting,
    syncRevision,
    selectedBlock,
    selectedBboxPage,
    colorFor,
  }
}
