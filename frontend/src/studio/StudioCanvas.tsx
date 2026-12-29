import Konva from 'konva'
import {
  type MutableRefObject,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { Group, Image as KonvaImage, Label, Layer, Line, Rect, Stage, Tag, Text } from 'react-konva'
import useImage from 'use-image'
import { useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { bboxPoints, type Pt } from '../lib/coords'
import {
  clamp,
  clampDragDelta,
  clampPoints,
  cutGuideSegment,
  defaultCenterRectPoints,
  insertPolygonVertex,
  moveBlockPoints,
  movePolygonVertex,
  nudgePolygonVertex,
  nudgeResizeBlockPoints,
  pointInBlock,
  removePolygonVertex,
  splitBlockGeometry,
  translateBlocksPoints,
  unionBbox,
} from './canvasGeometry'
import BlockLayer from './components/BlockLayer'
import ViewportControls from './components/ViewportControls'
import { type OverlayRect, withAlpha } from './consensus'
import { shouldIgnoreShortcut } from './shortcutGuard'
import type { DisplayBlock, SplitAxis, Tool, UpdateBlockOptions } from './types'
import { isInteractiveTarget, useKeyboardPan } from './useKeyboardPan'
import { matchStudioShortcut, useStudioShortcuts } from './useStudioShortcuts'
import { useViewport } from './useViewport'

export interface StudioCanvasActions {
  addDefaultBlock: () => void
  finishPolygon: () => void
}

interface StudioCanvasProps {
  interactive?: boolean
  imageUrl: string
  imageNatural: { w: number; h: number }
  blocks: DisplayBlock[]
  selectedId: string | null
  selectedIds?: string[]
  tool: Tool
  splitAxis?: SplitAxis
  activeLabel: string
  showFlow: boolean
  colorFor: (label: string) => string
  onSelect: (id: string | null, opts?: { toggle?: boolean; range?: boolean }) => void
  onAddBlock: (input: { kind: 'rect' | 'polygon'; points: Pt[]; label: string }) => void
  onUpdateBlock: (id: string, points: Pt[], opts?: UpdateBlockOptions) => void
  onMoveBlocks?: (ids: string[], dx: number, dy: number) => void
  onDeleteBlock: (id: string) => void
  onDeleteBlocks?: (ids: string[]) => void
  hasClipboardBlocks?: boolean
  onCopyBlocks?: (ids: string[]) => number
  onPasteBlocks?: () => string[]
  onDuplicateBlocks?: (ids: string[]) => string[]
  onSplitBlock?: (id: string, axis: SplitAxis, cutCoord: number) => boolean
  canMerge?: boolean
  onMergeBlocks?: () => void
  /** Controlled active polygon vertex index lifted to AnnotationPage (falls back to local state). */
  activeVertexIndex?: number | null
  onSelectVertex?: (index: number | null) => void
  onInsertVertex?: (id: string, edgeIndex: number) => void
  onDeleteVertex?: (id: string, index: number) => void
  /** Imperative ref exposing New block and Finish polygon actions for StudioToolbar. */
  actionsRef?: MutableRefObject<StudioCanvasActions | null>
  /** Notifies parent when the in-progress polygon draft vertex count changes. */
  onPolygonDraftChange?: (vertexCount: number) => void
  /** Rectangles drawn above the blocks (consensus heatmap); the blocks under them stay editable. */
  overlay?: { rects: OverlayRect[]; selected: number | null; onSelect: (cluster: number) => void }
  /** Non-destructive CSS filter string applied only to the scan image layer. */
  scanFilter?: string
  /** Whether block overlays are currently shown. */
  showOverlays?: boolean
  /** Opacity (0–100) for block overlays. */
  overlayOpacity?: number
  /** Toggle block overlay visibility (shortcut M when merge is inactive). */
  onToggleOverlays?: () => void
  /** Automatically pan the stage to center a block selected outside the canvas. */
  autoCenterSelection?: boolean
  /** Origin of the latest selection; `'canvas'` clicks skip auto-centering. */
  selectionOrigin?: 'canvas' | 'external'
  /** Monotonic counter bumped on external row selections so re-clicking the same row re-centers. */
  selectionSeq?: number
  /** Temporary preview outline for a selected pending prefill draft (display coordinates). */
  draftPreview?: { points: Pt[]; label?: string } | null
}

const MIN_SIZE = 3
// Beyond this movement (px on the screen) a press is a drag.
const CLICK_SLOP = 4

const StudioCanvas = memo(function StudioCanvas({
  interactive = true,
  imageUrl,
  imageNatural,
  blocks,
  selectedId,
  selectedIds,
  tool,
  splitAxis = 'horizontal',
  activeLabel,
  showFlow,
  colorFor,
  onSelect,
  onAddBlock,
  onUpdateBlock,
  onMoveBlocks,
  onDeleteBlock,
  onDeleteBlocks,
  hasClipboardBlocks = false,
  onCopyBlocks,
  onPasteBlocks,
  onDuplicateBlocks,
  onSplitBlock,
  canMerge = false,
  onMergeBlocks,
  activeVertexIndex: controlledActiveVertexIndex,
  onSelectVertex: onSelectVertexProp,
  onInsertVertex: onInsertVertexProp,
  onDeleteVertex: onDeleteVertexProp,
  actionsRef,
  onPolygonDraftChange,
  overlay,
  scanFilter = 'none',
  showOverlays = true,
  overlayOpacity = 100,
  onToggleOverlays,
  autoCenterSelection = true,
  selectionOrigin = 'external',
  selectionSeq = 0,
  draftPreview = null,
}: StudioCanvasProps) {
  const { t, tn } = useI18n()
  const { mode: shortcutMode } = useStudioShortcuts()
  const [image] = useImage(imageUrl)
  const [peekingRaw, setPeekingRaw] = useState(false)
  const effectiveFilter = peekingRaw ? 'none' : scanFilter
  const overlaysVisible = showOverlays && !peekingRaw
  const effectiveOverlayOpacity = overlaysVisible ? clamp(overlayOpacity, 0, 100) / 100 : 0

  // The scan surfaces when it has arrived, instead of appearing abruptly.
  const imageLayerRef = useRef<Konva.Layer>(null)
  useEffect(() => {
    const layer = imageLayerRef.current
    if (!image || !layer) return
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return
    layer.opacity(0)
    const tween = new Konva.Tween({
      node: layer,
      opacity: 1,
      duration: 0.2,
      easing: Konva.Easings.EaseOut,
    })
    tween.play()
    return () => tween.destroy()
  }, [image])
  useEffect(() => {
    const canvas = imageLayerRef.current?.getCanvas()?._canvas
    if (canvas) {
      canvas.style.filter = effectiveFilter === 'none' ? '' : effectiveFilter
    }
  }, [effectiveFilter, image])
  const vp = useViewport(imageNatural, imageUrl)
  const { viewport, containerSize, containerRef, stageRef } = vp

  const [tempRect, setTempRect] = useState<Pt[] | null>(null)
  const [rectAnchor, setRectAnchor] = useState<Pt | null>(null)
  const rectDraggingRef = useRef(false)
  const [polyVerts, setPolyVerts] = useState<Pt[]>([])
  const [localActiveVertexIndex, setLocalActiveVertexIndex] = useState<number | null>(null)
  const isVertexControlled = controlledActiveVertexIndex !== undefined
  const activeVertexIndex = isVertexControlled
    ? controlledActiveVertexIndex
    : localActiveVertexIndex
  const setActiveVertexIndex = useCallback(
    (index: number | null) => {
      if (onSelectVertexProp) onSelectVertexProp(index)
      else setLocalActiveVertexIndex(index)
    },
    [onSelectVertexProp],
  )
  const [spacePan, setSpacePan] = useState(false)
  const [splitPointer, setSplitPointer] = useState<Pt | null>(null)
  const [keyboardSplitCoord, setKeyboardSplitCoord] = useState<number | null>(null)
  const [announcement, setAnnouncement] = useState('')

  const announce = useCallback((message: string) => {
    setAnnouncement(message)
  }, [])

  const effectiveSelectedIds = useMemo(
    () => (selectedIds && selectedIds.length > 0 ? selectedIds : selectedId ? [selectedId] : []),
    [selectedId, selectedIds],
  )
  const selectedBlocks = useMemo(
    () =>
      effectiveSelectedIds
        .map((id) => blocks.find((b) => b.id === id))
        .filter((b): b is DisplayBlock => Boolean(b)),
    [effectiveSelectedIds, blocks],
  )
  const isMultiSelect = selectedBlocks.length >= 2
  const selectedBlock = selectedId ? (blocks.find((b) => b.id === selectedId) ?? null) : null
  const isEditingPolygon =
    tool === 'select' &&
    effectiveSelectedIds.length === 1 &&
    selectedBlock?.kind === 'polygon' &&
    selectedBlock.points.length >= 3
  const effectiveActiveVertexIndex =
    isEditingPolygon && activeVertexIndex !== null && selectedBlock
      ? Math.min(activeVertexIndex, selectedBlock.points.length - 1)
      : null

  useEffect(() => {
    if (!isVertexControlled) setLocalActiveVertexIndex(null)
  }, [isVertexControlled, selectedId, tool, effectiveSelectedIds.length])

  useEffect(() => {
    onPolygonDraftChange?.(polyVerts.length)
  }, [onPolygonDraftChange, polyVerts.length])

  const activeSelectionBox = useMemo(() => {
    if (selectedBlocks.length >= 2) return unionBbox(selectedBlocks)
    if (selectedBlock && selectedBlock.points.length >= 2) return bboxPoints(selectedBlock.points)
    if (draftPreview && draftPreview.points.length >= 2) return bboxPoints(draftPreview.points)
    return null
  }, [selectedBlocks, selectedBlock, draftPreview])

  const activeSelectionBoxRef = useRef(activeSelectionBox)
  activeSelectionBoxRef.current = activeSelectionBox
  const centerOnBoxRef = useRef(vp.centerOnBox)
  centerOnBoxRef.current = vp.centerOnBox
  const lastCenteredKeyRef = useRef('')

  const selectionIdentity =
    effectiveSelectedIds.length > 0
      ? effectiveSelectedIds.join(',')
      : draftPreview
        ? `draft:${selectedId ?? ''}`
        : ''
  const selectionKey = selectionIdentity ? `${selectionSeq}:${selectionIdentity}` : ''

  useEffect(() => {
    if (!selectionKey) {
      lastCenteredKeyRef.current = ''
      return
    }
    if (!autoCenterSelection || selectionOrigin === 'canvas') {
      lastCenteredKeyRef.current = selectionKey
      return
    }
    if (lastCenteredKeyRef.current === selectionKey) return
    if (
      containerSize.w <= 0 ||
      containerSize.h <= 0 ||
      imageNatural.w <= 0 ||
      imageNatural.h <= 0
    ) {
      return
    }
    const box = activeSelectionBoxRef.current
    if (!box) return
    lastCenteredKeyRef.current = selectionKey
    centerOnBoxRef.current(box)
  }, [
    autoCenterSelection,
    containerSize.h,
    containerSize.w,
    imageNatural.h,
    imageNatural.w,
    selectionKey,
    selectionOrigin,
  ])

  const handleMoveVertex = useCallback(
    (id: string, index: number, pt: Pt) => {
      const block = blocks.find((b) => b.id === id)
      if (!block || block.kind !== 'polygon') return
      const next = movePolygonVertex(block.points, index, pt, imageNatural)
      if (next === block.points) return
      onUpdateBlock(id, next)
      const moved = next[index]
      announce(
        t('canvas.announceVertexMoved', {
          n: index + 1,
          x: Math.round(moved.x),
          y: Math.round(moved.y),
        }),
      )
    },
    [announce, blocks, imageNatural, onUpdateBlock, t],
  )

  const handleInsertVertex = useCallback(
    (id: string, edgeIndex: number) => {
      if (onInsertVertexProp) {
        onInsertVertexProp(id, edgeIndex)
        return
      }
      const block = blocks.find((b) => b.id === id)
      if (!block || block.kind !== 'polygon') return
      const next = insertPolygonVertex(block.points, edgeIndex, imageNatural)
      if (next.length <= block.points.length) return
      onUpdateBlock(id, next)
      const insertedIndex = edgeIndex + 1
      setActiveVertexIndex(insertedIndex)
      announce(t('canvas.announceVertexAdded', { n: insertedIndex + 1, total: next.length }))
    },
    [announce, blocks, imageNatural, onInsertVertexProp, onUpdateBlock, setActiveVertexIndex, t],
  )

  const handleDeleteVertex = useCallback(
    (id: string, index: number) => {
      if (onDeleteVertexProp) {
        onDeleteVertexProp(id, index)
        return
      }
      const block = blocks.find((b) => b.id === id)
      if (!block || block.kind !== 'polygon') return
      const next = removePolygonVertex(block.points, index)
      if (!next) {
        announce(t('canvas.announceMinVertices'))
        return
      }
      onUpdateBlock(id, next)
      setActiveVertexIndex(Math.min(index, next.length - 1))
      announce(t('canvas.announceVertexDeleted', { total: next.length }))
    },
    [announce, blocks, onDeleteVertexProp, onUpdateBlock, setActiveVertexIndex, t],
  )

  const findHoveredBlock = useCallback(
    (sp: Pt): DisplayBlock | null => {
      for (let i = blocks.length - 1; i >= 0; i--) {
        if (pointInBlock(sp, blocks[i])) return blocks[i]
      }
      return null
    },
    [blocks],
  )

  const splitPreview = (() => {
    if (tool !== 'split' || spacePan) return null
    if (splitPointer) {
      const target = findHoveredBlock(splitPointer)
      if (!target || target.label === 'Table') return null
      const cutCoord = splitAxis === 'horizontal' ? splitPointer.y : splitPointer.x
      const segment = cutGuideSegment(target, splitAxis, cutCoord)
      if (!segment) return null
      const valid =
        splitBlockGeometry(target.kind, target.points, splitAxis, cutCoord, MIN_SIZE) !== null
      if (!valid) return null
      return { blockId: target.id, segment, cutCoord }
    }
    if (keyboardSplitCoord !== null && selectedBlock && selectedBlock.label !== 'Table') {
      const segment = cutGuideSegment(selectedBlock, splitAxis, keyboardSplitCoord)
      if (!segment) return null
      const valid =
        splitBlockGeometry(
          selectedBlock.kind,
          selectedBlock.points,
          splitAxis,
          keyboardSplitCoord,
          MIN_SIZE,
        ) !== null
      if (!valid) return null
      return { blockId: selectedBlock.id, segment, cutCoord: keyboardSplitCoord }
    }
    return null
  })()

  // scene coordinates from the pointer
  const scenePoint = useCallback((): Pt | null => {
    const p = stageRef.current?.getPointerPosition()
    if (!p) return null
    return {
      x: clamp((p.x - viewport.x) / viewport.k, 0, imageNatural.w),
      y: clamp((p.y - viewport.y) / viewport.k, 0, imageNatural.h),
    }
  }, [imageNatural.h, imageNatural.w, viewport, stageRef])

  // Konva closes every press with a `click` on the shape where it ends, even after dragging the
  // page: without this check moving the view with the hand would select the block it lands on,
  // and with the polygon it would add a vertex to it.
  const pressAt = useRef<{ x: number; y: number } | null>(null)
  const markPress = () => {
    pressAt.current = stageRef.current?.getPointerPosition() ?? null
  }
  const wasDrag = () => {
    const from = pressAt.current
    const to = stageRef.current?.getPointerPosition()
    return !!from && !!to && Math.hypot(to.x - from.x, to.y - from.y) > CLICK_SLOP
  }
  const selectOnClick = (id: string | null, opts?: { toggle?: boolean; range?: boolean }) => {
    if (wasDrag()) return
    if (opts?.toggle || opts?.range) onSelect(id, opts)
    else onSelect(id)
  }

  // --- mouse handlers (compongono pan + disegno) ----------------------------
  const onMouseDown = (e: Konva.KonvaEventObject<MouseEvent>) => {
    if (interactive) containerRef.current?.focus({ preventScroll: true })
    markPress()
    const wantsPan = tool === 'pan' || spacePan || e.evt.button === 1
    if (wantsPan) {
      vp.startPan(e)
      return
    }
    if (e.evt.button !== 0) return
    const sp = scenePoint()
    if (tool === 'rect' && sp) {
      if (rectAnchor) {
        const w = Math.abs(sp.x - rectAnchor.x)
        const h = Math.abs(sp.y - rectAnchor.y)
        if (w >= MIN_SIZE && h >= MIN_SIZE) {
          const x1 = Math.min(rectAnchor.x, sp.x)
          const y1 = Math.min(rectAnchor.y, sp.y)
          onAddBlock({
            kind: 'rect',
            label: activeLabel,
            points: clampPoints(
              [
                { x: x1, y: y1 },
                { x: x1 + w, y: y1 + h },
              ],
              imageNatural,
            ),
          })
          announce(t('canvas.announceBlockAdded', { label: labelName(activeLabel) }))
        }
        setRectAnchor(null)
        setTempRect(null)
        rectDraggingRef.current = false
        return
      }
      rectDraggingRef.current = true
      setTempRect([sp, sp])
      return
    }
    if (tool === 'select') {
      // Deselection happens by pressing on empty space, and only there. The image is in a
      // non-listening layer, so pressing on the page reaches the stage.
      //
      // The previous version asked for `target.getType()` and compared it with 'Rect'/'Line'. In
      // Konva `getType()` is the NODE type — 'Stage', 'Layer', 'Group', 'Shape' — not the class
      // (`getClassName()`), so the comparison was always false and every press deselected. On the
      // blocks it was not visible, because the click that followed selected them again; but the
      // transformer's handles have no click to make up for it, and grabbing one detached the
      // transformer before the drag began: the handles vanished and the resize never started.
      if (e.target === e.target.getStage()) onSelect(null)
    }
  }

  const onMouseMove = () => {
    if (vp.isPanning) {
      vp.updatePan()
      return
    }
    if (rectDraggingRef.current && tempRect) {
      const sp = scenePoint()
      if (sp) setTempRect([tempRect[0], sp])
      return
    }
    if (tool === 'rect' && rectAnchor) {
      const sp = scenePoint()
      if (sp) setTempRect([rectAnchor, sp])
      return
    }
    if (tool === 'split' && !spacePan) {
      const sp = scenePoint()
      setKeyboardSplitCoord(null)
      setSplitPointer(sp)
    }
  }

  const onMouseUp = () => {
    if (vp.isPanning) {
      vp.endPan()
      return
    }
    if (rectDraggingRef.current && tempRect) {
      rectDraggingRef.current = false
      const [a, b] = tempRect
      const w = Math.abs(b.x - a.x)
      const h = Math.abs(b.y - a.y)
      if (wasDrag() && w >= MIN_SIZE && h >= MIN_SIZE) {
        const x1 = Math.min(a.x, b.x)
        const y1 = Math.min(a.y, b.y)
        onAddBlock({
          kind: 'rect',
          label: activeLabel,
          points: clampPoints(
            [
              { x: x1, y: y1 },
              { x: x1 + w, y: y1 + h },
            ],
            imageNatural,
          ),
        })
        announce(t('canvas.announceBlockAdded', { label: labelName(activeLabel) }))
        setTempRect(null)
        setRectAnchor(null)
      } else {
        // Single-pointer two-click corner placement: first click anchors corner 1.
        setRectAnchor(a)
        setTempRect([a, a])
      }
    }
  }

  useEffect(() => {
    setTempRect(null)
    setRectAnchor(null)
    rectDraggingRef.current = false
    setPolyVerts([])
    setSplitPointer(null)
    setKeyboardSplitCoord(null)
    vp.endPan()
    // Changing tool concludes the current gesture; endPan is stable.
  }, [tool]) // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setKeyboardSplitCoord(null)
  }, [selectedId, splitAxis])

  const finishPolygon = useCallback(() => {
    setPolyVerts((verts) => {
      if (verts.length >= 3) {
        onAddBlock({
          kind: 'polygon',
          label: activeLabel,
          points: clampPoints(verts, imageNatural),
        })
        announce(t('canvas.announceBlockAdded', { label: labelName(activeLabel) }))
        return []
      }
      return verts
    })
  }, [activeLabel, announce, imageNatural, onAddBlock, t])

  const addDefaultBlock = useCallback(() => {
    if (imageNatural.w <= 0 || imageNatural.h <= 0) return
    const points = defaultCenterRectPoints(viewport, containerSize, imageNatural)
    onAddBlock({ kind: 'rect', label: activeLabel, points })
    announce(t('canvas.announceBlockAdded', { label: labelName(activeLabel) }))
  }, [activeLabel, announce, containerSize, imageNatural, onAddBlock, t, viewport])

  useEffect(() => {
    if (!actionsRef) return
    actionsRef.current = { addDefaultBlock, finishPolygon }
    return () => {
      actionsRef.current = null
    }
  }, [actionsRef, addDefaultBlock, finishPolygon])

  const onStageClick = () => {
    if (wasDrag()) return
    if (tool === 'polygon') {
      const sp = scenePoint()
      if (sp) setPolyVerts((v) => [...v, sp])
      return
    }
    if (tool === 'split' && !spacePan && onSplitBlock) {
      const sp = scenePoint()
      if (!sp) return
      const target = findHoveredBlock(sp)
      if (!target) return
      if (target.label === 'Table') {
        announce(t('canvas.announceTableSplitBlocked'))
        return
      }
      const cutCoord = splitAxis === 'horizontal' ? sp.y : sp.x
      if (onSplitBlock(target.id, splitAxis, cutCoord)) {
        setSplitPointer(null)
        announce(t('canvas.announceBlockSplit'))
      }
    }
  }

  const onStageDblClick = () => {
    setPolyVerts((verts) => {
      const stripped = verts.slice(0, -1)
      if (stripped.length >= 3) {
        onAddBlock({
          kind: 'polygon',
          label: activeLabel,
          points: clampPoints(stripped, imageNatural),
        })
        announce(t('canvas.announceBlockAdded', { label: labelName(activeLabel) }))
        return []
      }
      return verts
    })
  }

  const handlePan = useCallback(
    (dx: number, dy: number) => {
      vp.panBy(dx, dy)
      if (dx > 0) announce(t('canvas.announcePanLeft'))
      else if (dx < 0) announce(t('canvas.announcePanRight'))
      else if (dy > 0) announce(t('canvas.announcePanUp'))
      else if (dy < 0) announce(t('canvas.announcePanDown'))
    },
    [announce, t, vp.panBy],
  )

  const handleZoomBy = useCallback(
    (factor: number) => {
      vp.zoomBy(factor)
      const nextPct = Math.round(clamp(viewport.k * factor, 0.03, 24) * 100)
      announce(t('canvas.announceZoom', { pct: nextPct }))
    },
    [announce, t, viewport.k, vp.zoomBy],
  )

  const handleFit = useCallback(() => {
    vp.fit()
    if (imageNatural.w > 0 && imageNatural.h > 0 && containerSize.w > 0 && containerSize.h > 0) {
      const pct = Math.round(
        Math.min(containerSize.w / imageNatural.w, containerSize.h / imageNatural.h) * 0.96 * 100,
      )
      announce(t('canvas.announceFit', { pct }))
    }
  }, [announce, containerSize.h, containerSize.w, imageNatural.h, imageNatural.w, t, vp.fit])

  const handleZoomTo100 = useCallback(() => {
    vp.zoomTo100()
    announce(t('canvas.announceZoom', { pct: 100 }))
  }, [announce, t, vp.zoomTo100])

  const handleFocusSelected = useCallback(() => {
    if (!activeSelectionBox) return
    if (
      imageNatural.w <= 0 ||
      imageNatural.h <= 0 ||
      containerSize.w <= 0 ||
      containerSize.h <= 0
    ) {
      return
    }
    vp.fitBox(activeSelectionBox)
    announce(t('canvas.announceFocusBlock'))
  }, [
    activeSelectionBox,
    announce,
    containerSize.h,
    containerSize.w,
    imageNatural.h,
    imageNatural.w,
    t,
    vp.fitBox,
  ])

  const onViewportKeyDown = useKeyboardPan({
    onPan: handlePan,
    onFit: handleFit,
    onZoomIn: () => handleZoomBy(1.25),
    onZoomOut: () => handleZoomBy(1 / 1.25),
    disabled: !interactive,
  })

  // --- keyboard: delete selected block / cancel polygon -----------------------
  // Only Delete deletes: Backspace stays free (close to the transcription). The deletion can be
  // undone from the toast/Ctrl+Z before the next autosave.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!interactive) return
      if (shouldIgnoreShortcut(e, { allowModifiers: true })) return
      if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey) {
        const key = e.key.toLowerCase()
        if (key === 'c' && onCopyBlocks && selectedBlocks.length > 0) {
          const textSelection = window.getSelection?.()?.toString() ?? ''
          if (!textSelection) {
            e.preventDefault()
            const copied = onCopyBlocks(selectedBlocks.map((b) => b.id))
            if (copied > 0) announce(tn('canvas.announceBlocksCopied', copied))
            return
          }
        }
        if (key === 'v' && onPasteBlocks && hasClipboardBlocks) {
          e.preventDefault()
          const pasted = onPasteBlocks()
          if (pasted.length > 0) announce(tn('canvas.announceBlocksPasted', pasted.length))
          return
        }
        if (key === 'd' && onDuplicateBlocks && selectedBlocks.length > 0) {
          e.preventDefault()
          const duplicated = onDuplicateBlocks(selectedBlocks.map((b) => b.id))
          if (duplicated.length > 0) {
            announce(tn('canvas.announceBlocksDuplicated', duplicated.length))
          }
          return
        }
      }
      if (isInteractiveTarget(e.target)) return
      if (e.key === 'Delete' && !shouldIgnoreShortcut(e)) {
        if (isMultiSelect) {
          e.preventDefault()
          const idsToDelete = selectedBlocks.map((b) => b.id)
          if (onDeleteBlocks) onDeleteBlocks(idsToDelete)
          else for (const id of idsToDelete) onDeleteBlock(id)
        } else if (selectedBlock) {
          e.preventDefault()
          if (effectiveActiveVertexIndex !== null) {
            handleDeleteVertex(selectedBlock.id, effectiveActiveVertexIndex)
          } else {
            onDeleteBlock(selectedBlock.id)
          }
        }
      }
      if (
        e.key === 'Enter' &&
        tool === 'polygon' &&
        polyVerts.length >= 3 &&
        !shouldIgnoreShortcut(e)
      ) {
        e.preventDefault()
        finishPolygon()
      }
      if (e.key === 'Escape' && !shouldIgnoreShortcut(e)) {
        if (effectiveActiveVertexIndex !== null) {
          e.preventDefault()
          setActiveVertexIndex(null)
          return
        }
        setPolyVerts([])
        setTempRect(null)
        setRectAnchor(null)
        setSplitPointer(null)
        setKeyboardSplitCoord(null)
        rectDraggingRef.current = false
        vp.endPan()
        onSelect(null)
      }
      if (e.code === 'Space' && !e.repeat) {
        e.preventDefault()
        setSpacePan(true)
      }
      if (!e.repeat) {
        if (matchStudioShortcut(e, shortcutMode, 'm')) {
          if (canMerge && onMergeBlocks) {
            e.preventDefault()
            onMergeBlocks()
            announce(t('canvas.announceBlocksMerged', { n: effectiveSelectedIds.length }))
          } else if (onToggleOverlays) {
            e.preventDefault()
            onToggleOverlays()
          }
        } else if (matchStudioShortcut(e, shortcutMode, 'o')) {
          e.preventDefault()
          setPeekingRaw(true)
        }
      }
      // Canvas keyboard zoom uses Alt+Shift with +, =, -, 0, or F so native Ctrl/Cmd browser page
      // zoom remains unobstructed (WCAG 2.2 SC 1.4.4 / Technique G142).
      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey) {
        const isFit = e.key === '0' || e.key === ')' || e.code === 'Digit0' || e.code === 'Numpad0'
        const isZoomOut =
          e.key === '-' || e.key === '_' || e.code === 'Minus' || e.code === 'NumpadSubtract'
        const isZoomIn =
          e.key === '+' || e.key === '=' || e.code === 'Equal' || e.code === 'NumpadAdd'
        const isFocusBlock = e.key.toLowerCase() === 'f' || e.code === 'KeyF'
        if (isFit || isZoomOut || isZoomIn || isFocusBlock) {
          e.preventDefault()
          if (isFit) handleFit()
          else if (isFocusBlock) handleFocusSelected()
          else handleZoomBy(isZoomOut ? 1 / 1.25 : 1.25)
        }
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        setSpacePan(false)
        vp.endPan()
      }
      if (e.key.toLowerCase() === 'o') {
        setPeekingRaw(false)
      }
    }
    const onBlur = () => {
      setSpacePan(false)
      setPeekingRaw(false)
      vp.endPan()
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKeyUp)
    window.addEventListener('blur', onBlur)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
    }
  }, [
    announce,
    canMerge,
    effectiveActiveVertexIndex,
    effectiveSelectedIds.length,
    finishPolygon,
    handleDeleteVertex,
    handleFit,
    handleFocusSelected,
    handleZoomBy,
    hasClipboardBlocks,
    interactive,
    isMultiSelect,
    onCopyBlocks,
    onDeleteBlock,
    onDeleteBlocks,
    onDuplicateBlocks,
    onMergeBlocks,
    onPasteBlocks,
    onSelect,
    onToggleOverlays,
    polyVerts.length,
    selectedBlock,
    selectedBlocks,
    selectedId,
    setActiveVertexIndex,
    shortcutMode,
    t,
    tn,
    tool,
    vp.endPan,
  ])

  useEffect(() => {
    if (!interactive) setPeekingRaw(false)
  }, [interactive])

  // --- transform / drag handlers ---------------------------------------------
  const onRectTransformEnd = (id: string) => {
    const node = (stageRef.current?.findOne(`#${id}`) ?? null) as Konva.Rect | null
    if (!node) return
    const sx = node.scaleX()
    const sy = node.scaleY()
    const points = clampPoints(
      [
        { x: node.x(), y: node.y() },
        { x: node.x() + node.width() * sx, y: node.y() + node.height() * sy },
      ],
      imageNatural,
    )
    node.scale({ x: 1, y: 1 })
    onUpdateBlock(id, points)
  }

  const onLineTransformEnd = (id: string) => {
    const node = (stageRef.current?.findOne(`#${id}`) ?? null) as Konva.Line | null
    if (!node) return
    const arr = node.points()
    const transform = node.getTransform().copy()
    const pts: Pt[] = []
    for (let i = 0; i < arr.length; i += 2) {
      pts.push(transform.point({ x: arr[i], y: arr[i + 1] }))
    }
    node.position({ x: 0, y: 0 })
    node.scale({ x: 1, y: 1 })
    const bounded = clampPoints(pts, imageNatural)
    node.points(bounded.flatMap((p) => [p.x, p.y]))
    onUpdateBlock(id, bounded)
  }

  // The node's position at dragstart is the only reliable reference: a re-render during the drag
  // (autosave, selection…) re-applies x/y from the props and the position on release would also
  // contain the origin, not only the gesture. Reading node.x() as if it were the movement alone
  // made the block "collapse" downwards by its own position, accumulating at every drag.
  const dragSessionRef = useRef<{
    leadId: string
    groupIds: string[]
    unionBox: { x: number; y: number; w: number; h: number }
    starts: Map<string, { x: number; y: number }>
    tagStarts: Map<string, { x: number; y: number }>
  } | null>(null)

  const onDragStart = (id: string) => {
    const stage = stageRef.current
    if (!stage) {
      dragSessionRef.current = null
      return
    }
    const isGroupDrag = isMultiSelect && effectiveSelectedIds.includes(id)
    const groupBlocks = isGroupDrag ? selectedBlocks : blocks.filter((item) => item.id === id)
    const box = unionBbox(groupBlocks)
    if (!box || groupBlocks.length === 0) {
      dragSessionRef.current = null
      return
    }
    const groupIds = groupBlocks.map((b) => b.id)
    const starts = new Map<string, { x: number; y: number }>()
    const tagStarts = new Map<string, { x: number; y: number }>()
    for (const bid of groupIds) {
      const node = stage.findOne(`#${bid}`) as Konva.Node | null
      if (node) {
        starts.set(bid, { x: node.x(), y: node.y() })
        if (isGroupDrag && bid !== id) {
          node.opacity(effectiveOverlayOpacity * 0.5)
        }
      }
      const tag = stage.findOne(`#tag-${bid}`) as Konva.Node | null
      if (tag) {
        tagStarts.set(bid, { x: tag.x(), y: tag.y() })
      }
    }
    if (isGroupDrag) {
      ;(stage.findOne(`#${id}`) as Konva.Node | null)?.getLayer()?.batchDraw()
    }
    dragSessionRef.current = {
      leadId: id,
      groupIds,
      unionBox: box,
      starts,
      tagStarts,
    }
  }

  const onDragMove = (id: string) => {
    const stage = stageRef.current
    const session = dragSessionRef.current
    if (!stage || !session || session.leadId !== id) return
    const leadNode = stage.findOne(`#${id}`) as Konva.Node | null
    const leadStart = session.starts.get(id)
    if (!leadNode || !leadStart) return
    const delta = clampDragDelta(
      session.unionBox,
      leadNode.x() - leadStart.x,
      leadNode.y() - leadStart.y,
      imageNatural,
    )
    leadNode.position({ x: leadStart.x + delta.x, y: leadStart.y + delta.y })
    for (const bid of session.groupIds) {
      if (bid !== id) {
        const sibling = stage.findOne(`#${bid}`) as Konva.Node | null
        const start = session.starts.get(bid)
        if (sibling && start) {
          sibling.position({ x: start.x + delta.x, y: start.y + delta.y })
        }
      }
      const tag = stage.findOne(`#tag-${bid}`) as Konva.Node | null
      const tagStart = session.tagStarts.get(bid)
      if (tag && tagStart) {
        tag.position({ x: tagStart.x + delta.x, y: tagStart.y + delta.y })
      }
    }
    if (session.groupIds.length > 1) {
      leadNode.getLayer()?.batchDraw()
    }
  }

  const onDragEnd = (id: string, _kind: 'rect' | 'polygon') => {
    const stage = stageRef.current
    const session = dragSessionRef.current
    dragSessionRef.current = null
    if (!stage) return
    const leadNode = stage.findOne(`#${id}`) as Konva.Node | null
    if (!leadNode) return
    const leadStart = session?.starts.get(id) ?? { x: 0, y: 0 }
    const rawDx = leadNode.x() - leadStart.x
    const rawDy = leadNode.y() - leadStart.y
    const delta = session
      ? clampDragDelta(session.unionBox, rawDx, rawDy, imageNatural)
      : { x: rawDx, y: rawDy }
    const groupIds = session?.groupIds ?? [id]

    for (const bid of groupIds) {
      const node = stage.findOne(`#${bid}`) as Konva.Node | null
      const start = session?.starts.get(bid)
      if (node && start) {
        node.position({ x: start.x, y: start.y })
        node.opacity(effectiveOverlayOpacity)
      }
      const tag = stage.findOne(`#tag-${bid}`) as Konva.Node | null
      const tagStart = session?.tagStarts.get(bid)
      if (tag && tagStart) {
        tag.position({ x: tagStart.x, y: tagStart.y })
      }
    }
    leadNode.getLayer()?.batchDraw()

    if (!delta.x && !delta.y) return
    if (groupIds.length >= 2) {
      if (onMoveBlocks) {
        onMoveBlocks(groupIds, delta.x, delta.y)
      } else {
        for (const bid of groupIds) {
          const blk = blocks.find((item) => item.id === bid)
          if (blk) {
            onUpdateBlock(
              bid,
              blk.points.map((p) => ({ x: p.x + delta.x, y: p.y + delta.y })),
            )
          }
        }
      }
      announce(
        t('canvas.announceBlocksMoved', {
          n: groupIds.length,
          dx: Math.round(delta.x),
          dy: Math.round(delta.y),
        }),
      )
      return
    }
    const block = blocks.find((b) => b.id === id)
    if (!block) return
    onUpdateBlock(
      id,
      block.points.map((p) => ({ x: p.x + delta.x, y: p.y + delta.y })),
    )
  }

  const sw = 2 / viewport.k
  const interactionTool: Tool = spacePan ? 'pan' : tool
  const canvasCursor = vp.isPanning
    ? 'cursor-grabbing'
    : interactionTool === 'pan'
      ? 'cursor-grab'
      : interactionTool === 'select'
        ? 'cursor-default'
        : 'cursor-crosshair'
  const interactionHint =
    interactionTool === 'pan'
      ? t('canvas.panHint')
      : interactionTool === 'select'
        ? isEditingPolygon
          ? t('canvas.polygonEditHint')
          : t('canvas.selectHint')
        : interactionTool === 'rect'
          ? t('canvas.rectHint')
          : interactionTool === 'split'
            ? splitAxis === 'horizontal'
              ? t('canvas.splitHintHorizontal')
              : t('canvas.splitHintVertical')
            : t('canvas.polygonHint')

  useEffect(() => {
    const container = stageRef.current?.container()
    if (container) container.style.cursor = ''
  }, [interactionTool, stageRef, vp.isPanning])

  const handleMoveSelectedBlocks = useCallback(
    (dx: number, dy: number) => {
      if (!isMultiSelect) return
      const translated = translateBlocksPoints(selectedBlocks, dx, dy, imageNatural)
      if (!translated) return
      const ids = selectedBlocks.map((b) => b.id)
      if (onMoveBlocks) {
        onMoveBlocks(ids, translated.dx, translated.dy)
      } else {
        for (const [bid, nextPoints] of translated.pointsById) {
          onUpdateBlock(bid, nextPoints)
        }
      }
      announce(
        t('canvas.announceBlocksMoved', {
          n: ids.length,
          dx: Math.round(translated.dx),
          dy: Math.round(translated.dy),
        }),
      )
    },
    [announce, imageNatural, isMultiSelect, onMoveBlocks, onUpdateBlock, selectedBlocks, t],
  )

  const onCanvasKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLDivElement>) => {
      if (!interactive || isInteractiveTarget(e.target)) return
      if (selectedBlock && interactionTool === 'split' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const deltaDir =
          splitAxis === 'horizontal'
            ? e.key === 'ArrowUp'
              ? -1
              : e.key === 'ArrowDown'
                ? 1
                : 0
            : e.key === 'ArrowLeft'
              ? -1
              : e.key === 'ArrowRight'
                ? 1
                : 0
        if (e.key === 'Enter' || deltaDir !== 0) {
          e.preventDefault()
          if (selectedBlock.label === 'Table') {
            announce(t('canvas.announceTableSplitBlocked'))
            return
          }
          const box = bboxPoints(selectedBlock.points)
          const origin = splitAxis === 'horizontal' ? box.y : box.x
          const span = splitAxis === 'horizontal' ? box.h : box.w
          if (span < MIN_SIZE * 2) return
          if (deltaDir !== 0) {
            const step = e.shiftKey ? 20 : 4
            const base = keyboardSplitCoord ?? origin + span / 2
            const nextCut = clamp(
              base + deltaDir * step,
              origin + MIN_SIZE,
              origin + span - MIN_SIZE,
            )
            setSplitPointer(null)
            setKeyboardSplitCoord(nextCut)
            const pct = Math.round(((nextCut - origin) / span) * 100)
            announce(t('canvas.announceSplitGuide', { pct }))
            return
          }
          if (e.key === 'Enter' && onSplitBlock) {
            const fallbackMid = origin + span / 2
            const activeCut =
              keyboardSplitCoord ??
              (splitPreview?.blockId === selectedBlock.id ? splitPreview.cutCoord : fallbackMid)
            const cutCoord = clamp(activeCut, origin + MIN_SIZE, origin + span - MIN_SIZE)
            if (onSplitBlock(selectedBlock.id, splitAxis, cutCoord)) {
              setKeyboardSplitCoord(null)
              setSplitPointer(null)
              announce(t('canvas.announceBlockSplit'))
            }
          }
          return
        }
      }
      if (
        (e.key === '[' || e.key === ']') &&
        isEditingPolygon &&
        selectedBlock &&
        interactionTool === 'select' &&
        !e.metaKey &&
        // Italian and French layouts type brackets with Option (alt) or AltGr (ctrl+alt).
        (!e.ctrlKey || e.altKey)
      ) {
        e.preventDefault()
        const isPrev = e.key === '['
        const count = selectedBlock.points.length
        const nextIdx =
          effectiveActiveVertexIndex === null
            ? isPrev
              ? count - 1
              : 0
            : (effectiveActiveVertexIndex + (isPrev ? -1 : 1) + count) % count
        setActiveVertexIndex(nextIdx)
        const pt = selectedBlock.points[nextIdx]
        announce(
          t('canvas.announceVertexSelected', {
            n: nextIdx + 1,
            total: count,
            x: Math.round(pt.x),
            y: Math.round(pt.y),
          }),
        )
        return
      }
      if (
        (isMultiSelect || selectedBlock) &&
        interactionTool === 'select' &&
        !e.ctrlKey &&
        !e.metaKey &&
        (e.key === 'ArrowLeft' ||
          e.key === 'ArrowRight' ||
          e.key === 'ArrowUp' ||
          e.key === 'ArrowDown')
      ) {
        e.preventDefault()
        const step = e.shiftKey ? 20 : 4
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0
        if (isMultiSelect) {
          if (e.altKey) return
          handleMoveSelectedBlocks(dx, dy)
          return
        }
        if (selectedBlock) {
          if (effectiveActiveVertexIndex !== null && !e.altKey) {
            const next = nudgePolygonVertex(
              selectedBlock.points,
              effectiveActiveVertexIndex,
              dx,
              dy,
              imageNatural,
            )
            if (next !== selectedBlock.points) {
              onUpdateBlock(selectedBlock.id, next)
              const moved = next[effectiveActiveVertexIndex]
              announce(
                t('canvas.announceVertexMoved', {
                  n: effectiveActiveVertexIndex + 1,
                  x: Math.round(moved.x),
                  y: Math.round(moved.y),
                }),
              )
            }
            return
          }
          if (e.altKey) {
            const next = nudgeResizeBlockPoints(
              selectedBlock.points,
              selectedBlock.kind,
              dx,
              dy,
              imageNatural,
            )
            onUpdateBlock(selectedBlock.id, next)
            const box = bboxPoints(next)
            announce(
              t('canvas.announceBlockResized', { w: Math.round(box.w), h: Math.round(box.h) }),
            )
          } else {
            const next = moveBlockPoints(selectedBlock.points, dx, dy, imageNatural)
            if (next !== selectedBlock.points) {
              onUpdateBlock(selectedBlock.id, next)
              const box = bboxPoints(next)
              announce(
                t('canvas.announceBlockMoved', { x: Math.round(box.x), y: Math.round(box.y) }),
              )
            }
          }
        }
        return
      }
      onViewportKeyDown(e)
    },
    [
      announce,
      effectiveActiveVertexIndex,
      handleMoveSelectedBlocks,
      imageNatural,
      interactionTool,
      interactive,
      isEditingPolygon,
      isMultiSelect,
      keyboardSplitCoord,
      onSplitBlock,
      onUpdateBlock,
      onViewportKeyDown,
      selectedBlock,
      splitAxis,
      splitPreview,
      t,
    ],
  )

  return (
    <div
      ref={containerRef}
      className="lighttable relative h-full w-full overflow-hidden"
      role="region"
      aria-label={t('canvas.regionAria')}
      tabIndex={interactive ? 0 : undefined}
      onKeyDown={onCanvasKeyDown}
      style={{ touchAction: 'none' }}
    >
      {/* Dedicated non-interactive image surface: all buttons and controls stay sibling DOM nodes. */}
      <div role="img" aria-label={t('canvas.aria', { n: blocks.length })} className="h-full w-full">
        {!image && imageNatural.w > 0 && (
          // Until the scan arrives, its shape is in its place.
          <span
            aria-hidden
            className="load-cell pointer-events-none absolute rounded-sm"
            style={{
              left: viewport.x,
              top: viewport.y,
              width: imageNatural.w * viewport.k,
              height: imageNatural.h * viewport.k,
            }}
          />
        )}
        <Stage
          ref={stageRef}
          width={containerSize.w}
          height={containerSize.h}
          x={viewport.x}
          y={viewport.y}
          scaleX={viewport.k}
          scaleY={viewport.k}
          onWheel={vp.onWheel}
          onMouseDown={onMouseDown}
          onMouseMove={onMouseMove}
          onMouseUp={onMouseUp}
          onMouseLeave={() => {
            setSplitPointer(null)
            if (vp.isPanning) vp.endPan()
          }}
          onClick={onStageClick}
          onDblClick={onStageDblClick}
          onTouchStart={(e) => {
            markPress()
            vp.onTouchStart(e)
            if (e.evt.touches.length === 1 && interactionTool === 'pan') vp.startPan(e)
          }}
          onTouchMove={(e) => {
            vp.onTouchMove(e)
            if (e.evt.touches.length === 1 && vp.isPanning) vp.updatePan()
          }}
          onTouchEnd={(e) => {
            vp.onTouchEnd(e)
            if (e.evt.touches.length === 0) vp.endPan()
          }}
          className={canvasCursor}
        >
          <Layer ref={imageLayerRef} listening={false}>
            <KonvaImage image={image} width={imageNatural.w} height={imageNatural.h} />
          </Layer>
          <Layer>
            <BlockLayer
              blocks={blocks}
              selectedId={selectedId}
              selectedIds={effectiveSelectedIds}
              tool={interactionTool}
              viewportK={viewport.k}
              showFlow={showFlow}
              visible={overlaysVisible}
              opacity={effectiveOverlayOpacity}
              imageNatural={imageNatural}
              activeVertexIndex={effectiveActiveVertexIndex}
              colorFor={colorFor}
              onSelect={selectOnClick}
              onDragStart={onDragStart}
              onDragMove={onDragMove}
              onDragEnd={onDragEnd}
              onRectTransformEnd={onRectTransformEnd}
              onLineTransformEnd={onLineTransformEnd}
              onSelectVertex={setActiveVertexIndex}
              onMoveVertex={handleMoveVertex}
              onInsertVertex={handleInsertVertex}
              onDeleteVertex={handleDeleteVertex}
            />

            {/* Temporary preview outline for a selected pending prefill draft */}
            {overlaysVisible &&
              draftPreview &&
              draftPreview.points.length >= 2 &&
              (draftPreview.points.length === 2 ? (
                (() => {
                  const box = bboxPoints(draftPreview.points)
                  return (
                    <Rect
                      name="draft-preview"
                      x={box.x}
                      y={box.y}
                      width={box.w}
                      height={box.h}
                      stroke="#a3000e"
                      fill="rgba(163, 0, 14, 0.08)"
                      strokeWidth={sw}
                      listening={false}
                    />
                  )
                })()
              ) : (
                <Line
                  name="draft-preview"
                  points={draftPreview.points.flatMap((p) => [p.x, p.y])}
                  closed
                  stroke="#a3000e"
                  fill="rgba(163, 0, 14, 0.08)"
                  strokeWidth={sw}
                  listening={false}
                />
              ))}

            {/* rettangolo temporaneo (disegno) */}
            {tempRect && (
              <Rect
                x={Math.min(tempRect[0].x, tempRect[1].x)}
                y={Math.min(tempRect[0].y, tempRect[1].y)}
                width={Math.abs(tempRect[1].x - tempRect[0].x)}
                height={Math.abs(tempRect[1].y - tempRect[0].y)}
                stroke="#a3000e"
                strokeWidth={sw}
                dash={[6 / viewport.k, 4 / viewport.k]}
                listening={false}
              />
            )}

            {/* preview poligono */}
            {polyVerts.length > 0 && (
              <Line
                points={polyVerts.flatMap((p) => [p.x, p.y])}
                closed={polyVerts.length >= 3}
                stroke="#a3000e"
                strokeWidth={sw}
                dash={[4 / viewport.k, 3 / viewport.k]}
                listening={false}
              />
            )}
            {polyVerts.map((v, i) => (
              <Rect
                key={i}
                x={v.x - 2 / viewport.k}
                y={v.y - 2 / viewport.k}
                width={4 / viewport.k}
                height={4 / viewport.k}
                fill="#a3000e"
                listening={false}
              />
            ))}

            {/* live cut guide clipped to hovered block */}
            {splitPreview && (
              <Group listening={false}>
                <Line
                  points={[
                    splitPreview.segment[0].x,
                    splitPreview.segment[0].y,
                    splitPreview.segment[1].x,
                    splitPreview.segment[1].y,
                  ]}
                  stroke="#a3000e"
                  strokeWidth={sw}
                  dash={[6 / viewport.k, 4 / viewport.k]}
                  listening={false}
                />
                <Label
                  x={
                    splitAxis === 'horizontal'
                      ? splitPreview.segment[1].x - 22 / viewport.k
                      : splitPreview.segment[0].x - 9 / viewport.k
                  }
                  y={
                    splitAxis === 'horizontal'
                      ? splitPreview.segment[0].y - 9 / viewport.k
                      : splitPreview.segment[1].y - 22 / viewport.k
                  }
                  listening={false}
                >
                  <Tag
                    fill="#ffffff"
                    stroke="#a3000e"
                    strokeWidth={1.5 / viewport.k}
                    cornerRadius={10 / viewport.k}
                  />
                  <Text
                    text="✂"
                    fontSize={10 / viewport.k}
                    padding={3 / viewport.k}
                    fill="#a3000e"
                  />
                </Label>
              </Group>
            )}
          </Layer>
          {overlay && (
            <Layer>
              {overlay.rects.map((rect, index) => {
                const box = bboxPoints(rect.points)
                const selected = rect.cluster === overlay.selected
                return (
                  <Rect
                    key={index}
                    x={box.x}
                    y={box.y}
                    width={box.w}
                    height={box.h}
                    fill={withAlpha(rect.color, selected ? 0.24 : 0.12)}
                    stroke={rect.color}
                    strokeWidth={(selected ? 3 : 1.5) / viewport.k}
                    dash={rect.dashed ? [6 / viewport.k, 4 / viewport.k] : undefined}
                    listening={rect.listening}
                    onClick={() => {
                      if (!wasDrag()) overlay.onSelect(rect.cluster)
                    }}
                    onTap={() => overlay.onSelect(rect.cluster)}
                  />
                )
              })}
              {/* The verdict in words at each area's corner, above its own box: a tag
                is the same size on screen at any zoom. */}
              {overlay.rects.map((rect, index) => {
                if (!rect.tag) return null
                const box = bboxPoints(rect.points)
                const selected = rect.cluster === overlay.selected
                return (
                  <Group key={`tag-${index}`} x={box.x} y={box.y} listening={false}>
                    <Label y={-16 / viewport.k}>
                      <Tag
                        fill={rect.color}
                        opacity={selected ? 1 : 0.9}
                        cornerRadius={2 / viewport.k}
                      />
                      <Text
                        text={rect.tag}
                        fontSize={11 / viewport.k}
                        fontStyle={selected ? 'bold' : 'normal'}
                        padding={3 / viewport.k}
                        fill="#ffffff"
                      />
                    </Label>
                  </Group>
                )
              })}
            </Layer>
          )}
        </Stage>
      </div>

      {containerSize.w >= 720 && !isMultiSelect && (
        <p className="pointer-events-none absolute bottom-2 left-2 hidden max-w-[calc(100%-520px)] rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-2 py-1 text-[11px] text-[color:var(--color-ink-2)] sm:block">
          {overlay ? t('consensus.canvasHint') : interactionHint}
          {tool === 'polygon' &&
            polyVerts.length >= 3 &&
            ` — ${tn('canvas.vertices', polyVerts.length)}`}
        </p>
      )}

      {/* The zoom level is information, not a mystery. */}
      <ViewportControls
        variant="floating"
        scale={viewport.k}
        onZoomOut={() => handleZoomBy(1 / 1.25)}
        onZoomIn={() => handleZoomBy(1.25)}
        onFit={handleFit}
        onZoomTo100={handleZoomTo100}
        onFocusSelected={handleFocusSelected}
        canFocusSelected={activeSelectionBox !== null}
        onPan={handlePan}
        className="absolute bottom-2 right-2"
      />

      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>
    </div>
  )
})

export default StudioCanvas
