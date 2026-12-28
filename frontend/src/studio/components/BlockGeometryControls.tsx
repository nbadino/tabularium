import {
  IconDown,
  IconMinus,
  IconNext,
  IconPlus,
  IconPrev,
  IconTrash,
  IconUp,
} from '../../app/icons'
import { useI18n } from '../../i18n'
import { bboxPoints, type Pt } from '../../lib/coords'
import {
  insertPolygonVertex,
  moveBlockPoints,
  movePolygonVertex,
  nudgePolygonVertex,
  nudgeResizeBlockPoints,
  removePolygonVertex,
  resizeBlockPoints,
  type Size,
} from '../canvasGeometry'
import type { DisplayBlock } from '../types'

export interface BlockGeometryControlsProps {
  block: DisplayBlock
  imageNatural: Size
  onUpdateBlock: (id: string, points: Pt[]) => void
  onAnnounce?: (message: string) => void
  /** Active vertex index when editing a polygon's individual vertices. */
  activeVertexIndex?: number | null
  onSelectVertex?: (index: number | null) => void
  onInsertVertex?: (id: string, edgeIndex: number) => void
  onDeleteVertex?: (id: string, index: number) => void
  /** Step in image pixels per stepper button click (default: 8). */
  step?: number
  /** Compact floating bar on the canvas vs inline panel inside a ContentPane row. */
  compact?: boolean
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
  activeVertexIndex = null,
  onSelectVertex,
  onInsertVertex,
  onDeleteVertex,
  step = 8,
  compact = false,
  className = '',
}: BlockGeometryControlsProps) {
  const { t } = useI18n()
  if (imageNatural.w <= 0 || imageNatural.h <= 0 || block.points.length === 0) return null

  const inputClass = 'fld mono h-6 !w-14 px-1 text-[11px]'
  const containerClass = compact
    ? `float-layer flex flex-wrap items-center gap-1.5 px-2 py-1 text-[11px] ${className}`
    : `mt-2 flex flex-wrap items-center gap-1.5 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-1.5 text-[11px] ${className}`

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

    const commitVertexCoord = (axis: 'x' | 'y', raw: string) => {
      const parsed = Number(raw)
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
        <span className="mono px-1 font-medium tabular-nums text-[color:var(--color-sig)]">
          {t('canvas.vertexCounter', { n: activeVertexIndex + 1, total: block.points.length })}
        </span>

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
            <input
              type="number"
              min={0}
              max={Math.round(imageNatural.w)}
              value={vx}
              onChange={(e) => commitVertexCoord('x', e.target.value)}
              aria-label={t('canvas.vertexX')}
              className={inputClass}
            />
          </label>
          <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
            <span>{t('canvas.geometryY')}</span>
            <input
              type="number"
              min={0}
              max={Math.round(imageNatural.h)}
              value={vy}
              onChange={(e) => commitVertexCoord('y', e.target.value)}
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
        </div>
      </div>
    )
  }

  const box = bboxPoints(block.points)
  const x = Math.round(box.x)
  const y = Math.round(box.y)
  const w = Math.round(box.w)
  const h = Math.round(box.h)

  const commitMove = (dx: number, dy: number) => {
    const next = moveBlockPoints(block.points, dx, dy, imageNatural)
    if (next === block.points) return
    onUpdateBlock(block.id, next)
    const nextBox = bboxPoints(next)
    onAnnounce?.(
      t('canvas.announceBlockMoved', { x: Math.round(nextBox.x), y: Math.round(nextBox.y) }),
    )
  }

  const commitResizeDelta = (dw: number, dh: number) => {
    const next = nudgeResizeBlockPoints(block.points, block.kind, dw, dh, imageNatural)
    onUpdateBlock(block.id, next)
    const nextBox = bboxPoints(next)
    onAnnounce?.(
      t('canvas.announceBlockResized', { w: Math.round(nextBox.w), h: Math.round(nextBox.h) }),
    )
  }

  const commitField = (field: 'x' | 'y' | 'w' | 'h', raw: string) => {
    const parsed = Number(raw)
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
          <input
            type="number"
            min={0}
            max={Math.round(imageNatural.w)}
            value={x}
            onChange={(e) => commitField('x', e.target.value)}
            aria-label={t('canvas.geometryX')}
            className={inputClass}
          />
        </label>
        <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
          <span>{t('canvas.geometryY')}</span>
          <input
            type="number"
            min={0}
            max={Math.round(imageNatural.h)}
            value={y}
            onChange={(e) => commitField('y', e.target.value)}
            aria-label={t('canvas.geometryY')}
            className={inputClass}
          />
        </label>
      </div>

      <div className="inline-flex items-center gap-1 border-l border-[color:var(--color-rule)] pl-1.5">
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
          <input
            type="number"
            min={3}
            max={Math.round(imageNatural.w)}
            value={w}
            onChange={(e) => commitField('w', e.target.value)}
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
          <input
            type="number"
            min={3}
            max={Math.round(imageNatural.h)}
            value={h}
            onChange={(e) => commitField('h', e.target.value)}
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
    </div>
  )
}
