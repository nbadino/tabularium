import { useEffect, useId, useState } from 'react'
import {
  IconCheck,
  IconDown,
  IconMinus,
  IconNext,
  IconPlus,
  IconPolygon,
  IconPrev,
  IconSplit,
  IconTrash,
  IconUp,
} from '../../app/icons'
import { useI18n } from '../../i18n'
import { bboxPoints, type Pt } from '../../lib/coords'
import {
  clamp,
  insertPolygonVertex,
  moveBlockPoints,
  movePolygonVertex,
  nudgePolygonVertex,
  nudgeResizeBlockPoints,
  removePolygonVertex,
  resizeBlockPoints,
  type Size,
} from '../canvasGeometry'
import type { DisplayBlock, SplitAxis, UpdateBlockOptions } from '../types'
import NumericDraftInput from './NumericDraftInput'

const MIN_SIZE = 3

export interface BlockGeometryControlsProps {
  block: DisplayBlock
  imageNatural: Size
  onUpdateBlock: (id: string, points: Pt[], opts?: UpdateBlockOptions) => void
  onAnnounce?: (message: string) => void
  splitAxis?: SplitAxis
  onSplitAxisChange?: (axis: SplitAxis) => void
  onSplitBlock?: (id: string, axis: SplitAxis, cutCoord: number) => boolean
  /** Active vertex index when editing a polygon's individual vertices. */
  activeVertexIndex?: number | null
  onSelectVertex?: (index: number | null) => void
  onInsertVertex?: (id: string, edgeIndex: number) => void
  onDeleteVertex?: (id: string, index: number) => void
  /** Step in image pixels per stepper button click (default: 8). */
  step?: number
  /** Compact floating bar on the canvas vs inline panel inside a ContentPane row. */
  compact?: boolean
  /** Flush layout inside the docked Studio contextual sub-bar. */
  docked?: boolean
  className?: string
}

/**
 * Shared single-pointer and numeric geometry controls for moving and resizing the selected block
 * (WCAG 2.2 SC 2.1.1 & SC 2.5.7). When a polygon vertex is active, exposes active-vertex X/Y
 * coordinates, directional nudging, and point insertion/deletion. All coordinate updates route
 * through `canvasGeometry` clamping and `onUpdateBlock` so Konva `BlockLayer` and undo history
 * stay synchronized.
 */
export default function BlockGeometryControls({
  block,
  imageNatural,
  onUpdateBlock,
  onAnnounce,
  splitAxis,
  onSplitAxisChange,
  onSplitBlock,
  activeVertexIndex = null,
  onSelectVertex,
  onInsertVertex,
  onDeleteVertex,
  step = 8,
  compact = false,
  docked = false,
  className = '',
}: BlockGeometryControlsProps) {
  const { t } = useI18n()
  const [localSplitAxis, setLocalSplitAxis] = useState<SplitAxis>('horizontal')
  const [splitPct, setSplitPct] = useState(50)
  const splitBlockedId = useId()

  useEffect(() => {
    setSplitPct(50)
  }, [block.id])

  if (imageNatural.w <= 0 || imageNatural.h <= 0 || block.points.length === 0) return null

  const inputClass = 'fld mono h-6 !w-14 px-1 text-[11px]'
  const containerClass = docked
    ? `flex flex-wrap items-center gap-1.5 text-[11px] ${className}`
    : compact
      ? `float-layer flex flex-wrap items-center gap-1.5 px-2 py-1 text-[11px] ${className}`
      : `mt-2 flex flex-wrap items-center gap-1.5 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-1.5 text-[11px] ${className}`

  const selectVertex = (idx: number) => {
    if (!onSelectVertex || block.points.length === 0) return
    const count = block.points.length
    const normalized = ((idx % count) + count) % count
    onSelectVertex(normalized)
    const pt = block.points[normalized]
    onAnnounce?.(
      t('canvas.announceVertexSelected', {
        n: normalized + 1,
        total: count,
        x: Math.round(pt.x),
        y: Math.round(pt.y),
      }),
    )
  }

  const isVertexMode =
    block.kind === 'polygon' &&
    activeVertexIndex !== null &&
    activeVertexIndex >= 0 &&
    activeVertexIndex < block.points.length

  if (isVertexMode) {
    const pt = block.points[activeVertexIndex]
    const vx = Math.round(pt.x)
    const vy = Math.round(pt.y)
    const canDelete = block.points.length > 3

    const commitVertexNudge = (dx: number, dy: number) => {
      const next = nudgePolygonVertex(block.points, activeVertexIndex, dx, dy, imageNatural)
      if (next === block.points) return
      onUpdateBlock(block.id, next, {
        coalesceKey: `geom:${block.id}:vertex:${activeVertexIndex}`,
      })
      const moved = next[activeVertexIndex]
      onAnnounce?.(
        t('canvas.announceVertexMoved', {
          n: activeVertexIndex + 1,
          x: Math.round(moved.x),
          y: Math.round(moved.y),
        }),
      )
    }

    const commitVertexCoord = (axis: 'x' | 'y', parsed: number) => {
      if (!Number.isFinite(parsed)) return
      const target = axis === 'x' ? { x: parsed, y: pt.y } : { x: pt.x, y: parsed }
      const next = movePolygonVertex(block.points, activeVertexIndex, target, imageNatural)
      if (next === block.points) return
      onUpdateBlock(block.id, next)
      const moved = next[activeVertexIndex]
      onAnnounce?.(
        t('canvas.announceVertexMoved', {
          n: activeVertexIndex + 1,
          x: Math.round(moved.x),
          y: Math.round(moved.y),
        }),
      )
    }

    const handleAddVertex = () => {
      if (onInsertVertex) {
        onInsertVertex(block.id, activeVertexIndex)
        return
      }
      const next = insertPolygonVertex(block.points, activeVertexIndex, imageNatural)
      if (next.length > block.points.length) {
        onUpdateBlock(block.id, next)
        onSelectVertex?.(activeVertexIndex + 1)
        onAnnounce?.(
          t('canvas.announceVertexAdded', { n: activeVertexIndex + 2, total: next.length }),
        )
      }
    }

    const handleDeleteVertex = () => {
      if (onDeleteVertex) {
        onDeleteVertex(block.id, activeVertexIndex)
        return
      }
      const next = removePolygonVertex(block.points, activeVertexIndex)
      if (!next) {
        onAnnounce?.(t('canvas.announceMinVertices'))
        return
      }
      onUpdateBlock(block.id, next)
      onSelectVertex?.(Math.min(activeVertexIndex, next.length - 1))
      onAnnounce?.(t('canvas.announceVertexDeleted', { total: next.length }))
    }

    return (
      <div role="group" aria-label={t('canvas.vertexGroup')} className={containerClass}>
        <div className="inline-flex items-center gap-0.5">
          {onSelectVertex && (
            <button
              type="button"
              className="btn btn-sm"
              aria-label={t('canvas.prevVertex')}
              title={t('canvas.prevVertex')}
              onClick={() => selectVertex(activeVertexIndex - 1)}
            >
              <IconPrev size={11} />
            </button>
          )}
          <span className="mono px-1 font-medium tabular-nums text-[color:var(--color-sig)]">
            {t('canvas.vertexCounter', { n: activeVertexIndex + 1, total: block.points.length })}
          </span>
          {onSelectVertex && (
            <button
              type="button"
              className="btn btn-sm"
              aria-label={t('canvas.nextVertex')}
              title={t('canvas.nextVertex')}
              onClick={() => selectVertex(activeVertexIndex + 1)}
            >
              <IconNext size={11} />
            </button>
          )}
        </div>

        <div className="inline-flex items-center gap-0.5 border-l border-[color:var(--color-rule)] pl-1.5">
          <button
            type="button"
            className="btn btn-sm"
            aria-label={t('canvas.moveVertexLeft')}
            title={t('canvas.moveVertexLeft')}
            onClick={() => commitVertexNudge(-step, 0)}
          >
            <IconPrev size={11} />
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label={t('canvas.moveVertexUp')}
            title={t('canvas.moveVertexUp')}
            onClick={() => commitVertexNudge(0, -step)}
          >
            <IconUp size={11} />
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label={t('canvas.moveVertexDown')}
            title={t('canvas.moveVertexDown')}
            onClick={() => commitVertexNudge(0, step)}
          >
            <IconDown size={11} />
          </button>
          <button
            type="button"
            className="btn btn-sm"
            aria-label={t('canvas.moveVertexRight')}
            title={t('canvas.moveVertexRight')}
            onClick={() => commitVertexNudge(step, 0)}
          >
            <IconNext size={11} />
          </button>
        </div>

        <div className="inline-flex items-center gap-1 border-l border-[color:var(--color-rule)] pl-1.5">
          <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
            <span>{t('canvas.geometryX')}</span>
            <NumericDraftInput
              min={0}
              max={Math.round(imageNatural.w)}
              value={vx}
              resetKey={`${block.id}:v:${activeVertexIndex}`}
              onCommit={(nextVal) => commitVertexCoord('x', nextVal)}
              aria-label={t('canvas.vertexX')}
              className={inputClass}
            />
          </label>
          <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
            <span>{t('canvas.geometryY')}</span>
            <NumericDraftInput
              min={0}
              max={Math.round(imageNatural.h)}
              value={vy}
              resetKey={`${block.id}:v:${activeVertexIndex}`}
              onCommit={(nextVal) => commitVertexCoord('y', nextVal)}
              aria-label={t('canvas.vertexY')}
              className={inputClass}
            />
          </label>
        </div>

        <div className="inline-flex items-center gap-1 border-l border-[color:var(--color-rule)] pl-1.5">
          <button
            type="button"
            className="btn btn-sm"
            title={t('canvas.addVertexTitle')}
            onClick={handleAddVertex}
          >
            <IconPlus size={11} />
            <span>{t('canvas.addVertex')}</span>
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={!canDelete}
            title={canDelete ? t('canvas.deleteVertexTitle') : t('canvas.minVerticesHint')}
            onClick={handleDeleteVertex}
          >
            <IconTrash size={11} />
            <span>{t('canvas.deleteVertex')}</span>
          </button>
          {onSelectVertex && (
            <button
              type="button"
              className="btn btn-sm"
              title={t('canvas.doneVerticesTitle')}
              onClick={() => {
                onSelectVertex(null)
                onAnnounce?.(t('canvas.announceVertexModeExited'))
              }}
            >
              <IconCheck size={11} />
              <span>{t('canvas.doneVertices')}</span>
            </button>
          )}
        </div>
      </div>
    )
  }

  const activeSplitAxis = splitAxis ?? localSplitAxis
  const isTable = block.label === 'Table'
  const box = bboxPoints(block.points)
  const x = Math.round(box.x)
  const y = Math.round(box.y)
  const w = Math.round(box.w)
  const h = Math.round(box.h)

  const splitSpan = activeSplitAxis === 'horizontal' ? box.h : box.w
  const splitOrigin = activeSplitAxis === 'horizontal' ? box.y : box.x
  const canSplitSize = splitSpan >= MIN_SIZE * 2
  const splitDisabled = isTable || !canSplitSize

  const handleAxisChange = (nextAxis: SplitAxis) => {
    if (onSplitAxisChange) onSplitAxisChange(nextAxis)
    else setLocalSplitAxis(nextAxis)
  }

  const commitSplit = () => {
    if (!onSplitBlock) return
    if (isTable) {
      onAnnounce?.(t('canvas.announceTableSplitBlocked'))
      return
    }
    if (!canSplitSize) return
    const clampedPct = clamp(splitPct, 1, 99)
    const rawCut = splitOrigin + (clampedPct / 100) * splitSpan
    const cutCoord = clamp(rawCut, splitOrigin + MIN_SIZE, splitOrigin + splitSpan - MIN_SIZE)
    if (onSplitBlock(block.id, activeSplitAxis, cutCoord)) {
      onAnnounce?.(t('canvas.announceBlockSplit'))
    }
  }

  const commitMove = (dx: number, dy: number) => {
    const next = moveBlockPoints(block.points, dx, dy, imageNatural)
    if (next === block.points) return
    onUpdateBlock(block.id, next, { coalesceKey: `geom:${block.id}:move` })
    const nextBox = bboxPoints(next)
    onAnnounce?.(
      t('canvas.announceBlockMoved', { x: Math.round(nextBox.x), y: Math.round(nextBox.y) }),
    )
  }

  const commitResizeDelta = (dw: number, dh: number) => {
    const next = nudgeResizeBlockPoints(block.points, block.kind, dw, dh, imageNatural)
    onUpdateBlock(block.id, next, { coalesceKey: `geom:${block.id}:resize` })
    const nextBox = bboxPoints(next)
    onAnnounce?.(
      t('canvas.announceBlockResized', { w: Math.round(nextBox.w), h: Math.round(nextBox.h) }),
    )
  }

  const commitField = (field: 'x' | 'y' | 'w' | 'h', parsed: number) => {
    if (!Number.isFinite(parsed)) return
    const nextBox = {
      x: field === 'x' ? parsed : box.x,
      y: field === 'y' ? parsed : box.y,
      w: field === 'w' ? parsed : box.w,
      h: field === 'h' ? parsed : box.h,
    }
    const next = resizeBlockPoints(block.points, block.kind, nextBox, imageNatural)
    onUpdateBlock(block.id, next)
    const clamped = bboxPoints(next)
    if (field === 'x' || field === 'y') {
      onAnnounce?.(
        t('canvas.announceBlockMoved', { x: Math.round(clamped.x), y: Math.round(clamped.y) }),
      )
    } else {
      onAnnounce?.(
        t('canvas.announceBlockResized', { w: Math.round(clamped.w), h: Math.round(clamped.h) }),
      )
    }
  }

  return (
    <div role="group" aria-label={t('canvas.geometryGroup')} className={containerClass}>
      <div className="inline-flex items-center gap-0.5">
        <button
          type="button"
          className="btn btn-sm"
          aria-label={t('canvas.moveLeft')}
          title={t('canvas.moveLeft')}
          onClick={() => commitMove(-step, 0)}
        >
          <IconPrev size={11} />
        </button>
        <button
          type="button"
          className="btn btn-sm"
          aria-label={t('canvas.moveUp')}
          title={t('canvas.moveUp')}
          onClick={() => commitMove(0, -step)}
        >
          <IconUp size={11} />
        </button>
        <button
          type="button"
          className="btn btn-sm"
          aria-label={t('canvas.moveDown')}
          title={t('canvas.moveDown')}
          onClick={() => commitMove(0, step)}
        >
          <IconDown size={11} />
        </button>
        <button
          type="button"
          className="btn btn-sm"
          aria-label={t('canvas.moveRight')}
          title={t('canvas.moveRight')}
          onClick={() => commitMove(step, 0)}
        >
          <IconNext size={11} />
        </button>
      </div>

      <div className="inline-flex items-center gap-1 border-l border-[color:var(--color-rule)] pl-1.5">
        <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
          <span>{t('canvas.geometryX')}</span>
          <NumericDraftInput
            min={0}
            max={Math.round(imageNatural.w)}
            value={x}
            resetKey={block.id}
            onCommit={(nextVal) => commitField('x', nextVal)}
            aria-label={t('canvas.geometryX')}
            className={inputClass}
          />
        </label>
        <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
          <span>{t('canvas.geometryY')}</span>
          <NumericDraftInput
            min={0}
            max={Math.round(imageNatural.h)}
            value={y}
            resetKey={block.id}
            onCommit={(nextVal) => commitField('y', nextVal)}
            aria-label={t('canvas.geometryY')}
            className={inputClass}
          />
        </label>
      </div>

      <div className="inline-flex flex-wrap items-center gap-1 border-l border-[color:var(--color-rule)] pl-1.5">
        <button
          type="button"
          className="btn btn-sm"
          aria-label={t('canvas.narrowBlock')}
          title={t('canvas.narrowBlock')}
          onClick={() => commitResizeDelta(-step, 0)}
        >
          <IconMinus size={11} />
        </button>
        <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
          <span>{t('canvas.geometryW')}</span>
          <NumericDraftInput
            min={3}
            max={Math.round(imageNatural.w)}
            value={w}
            resetKey={block.id}
            onCommit={(nextVal) => commitField('w', nextVal)}
            aria-label={t('canvas.geometryW')}
            className={inputClass}
          />
        </label>
        <button
          type="button"
          className="btn btn-sm"
          aria-label={t('canvas.widenBlock')}
          title={t('canvas.widenBlock')}
          onClick={() => commitResizeDelta(step, 0)}
        >
          <IconPlus size={11} />
        </button>

        <button
          type="button"
          className="btn btn-sm ml-1"
          aria-label={t('canvas.shortenBlock')}
          title={t('canvas.shortenBlock')}
          onClick={() => commitResizeDelta(0, -step)}
        >
          <IconMinus size={11} />
        </button>
        <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
          <span>{t('canvas.geometryH')}</span>
          <NumericDraftInput
            min={3}
            max={Math.round(imageNatural.h)}
            value={h}
            resetKey={block.id}
            onCommit={(nextVal) => commitField('h', nextVal)}
            aria-label={t('canvas.geometryH')}
            className={inputClass}
          />
        </label>
        <button
          type="button"
          className="btn btn-sm"
          aria-label={t('canvas.tallenBlock')}
          title={t('canvas.tallenBlock')}
          onClick={() => commitResizeDelta(0, step)}
        >
          <IconPlus size={11} />
        </button>
      </div>

      {block.kind === 'polygon' && block.points.length >= 3 && onSelectVertex && (
        <div className="inline-flex items-center border-l border-[color:var(--color-rule)] pl-1.5">
          <button
            type="button"
            className="btn btn-sm"
            title={t('canvas.editVerticesTitle')}
            onClick={() => selectVertex(0)}
          >
            <IconPolygon size={11} />
            <span>{t('canvas.editVertices')}</span>
          </button>
        </div>
      )}

      {onSplitBlock && (
        <div
          role="group"
          aria-label={t('canvas.splitGroup')}
          className="inline-flex flex-wrap items-center gap-1 border-l border-[color:var(--color-rule)] pl-1.5"
        >
          <div
            role="group"
            aria-label={t('annotate.splitAxisAria')}
            className="inline-flex overflow-hidden rounded border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
          >
            {(['horizontal', 'vertical'] as const).map((axis) => {
              const active = activeSplitAxis === axis
              const axisLabel = t(
                axis === 'horizontal' ? 'annotate.splitHorizontal' : 'annotate.splitVertical',
              )
              return (
                <button
                  key={axis}
                  type="button"
                  disabled={isTable}
                  aria-pressed={active}
                  title={isTable ? t('canvas.announceTableSplitBlocked') : axisLabel}
                  onClick={() => handleAxisChange(axis)}
                  className={`btn btn-sm rounded-none border-0 border-r border-[color:var(--color-rule)] last:border-r-0 ${
                    active
                      ? 'bg-[color:var(--color-fill-2)] font-semibold text-[color:var(--color-ink)]'
                      : 'text-[color:var(--color-ink-2)]'
                  }`}
                >
                  {axisLabel}
                </button>
              )
            })}
          </div>
          <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
            <span>{t('canvas.splitPosition')}</span>
            <NumericDraftInput
              min={1}
              max={99}
              step={1}
              disabled={splitDisabled}
              value={splitPct}
              resetKey={block.id}
              onCommit={(parsed) => setSplitPct(clamp(parsed, 1, 99))}
              aria-label={t('canvas.splitPosition')}
              title={isTable ? t('canvas.announceTableSplitBlocked') : t('canvas.splitPosition')}
              className={inputClass}
            />
          </label>
          <button
            type="button"
            disabled={splitDisabled}
            onClick={commitSplit}
            title={isTable ? t('canvas.announceTableSplitBlocked') : t('canvas.splitAction')}
            aria-describedby={isTable ? splitBlockedId : undefined}
            className="btn btn-sm"
          >
            <IconSplit size={11} />
            <span>{t('canvas.splitAction')}</span>
          </button>
          {isTable && (
            <span id={splitBlockedId} className="sr-only">
              {t('canvas.announceTableSplitBlocked')}
            </span>
          )}
        </div>
      )}
    </div>
  )
}
