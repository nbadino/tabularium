import { useEffect, useId, useState } from 'react'
import {
  IconDown,
  IconMinus,
  IconNext,
  IconPlus,
  IconPrev,
  IconSplit,
  IconUp,
} from '../../app/icons'
import { useI18n } from '../../i18n'
import { bboxPoints, type Pt } from '../../lib/coords'
import {
  clamp,
  moveBlockPoints,
  nudgeResizeBlockPoints,
  resizeBlockPoints,
  type Size,
} from '../canvasGeometry'
import type { DisplayBlock, SplitAxis } from '../types'

const MIN_SIZE = 3

export interface BlockGeometryControlsProps {
  block: DisplayBlock
  imageNatural: Size
  onUpdateBlock: (id: string, points: Pt[]) => void
  onAnnounce?: (message: string) => void
  splitAxis?: SplitAxis
  onSplitAxisChange?: (axis: SplitAxis) => void
  onSplitBlock?: (id: string, axis: SplitAxis, cutCoord: number) => boolean
  /** Step in image pixels per stepper button click (default: 8). */
  step?: number
  /** Compact floating bar on the canvas vs inline panel inside a ContentPane row. */
  compact?: boolean
  className?: string
}

/**
 * Shared single-pointer and numeric geometry controls for moving and resizing the selected block
 * (WCAG 2.2 SC 2.1.1 & SC 2.5.7). All coordinate updates route through `canvasGeometry` clamping
 * and `onUpdateBlock` so Konva `BlockLayer` and undo history stay synchronized.
 */
export default function BlockGeometryControls({
  block,
  imageNatural,
  onUpdateBlock,
  onAnnounce,
  splitAxis,
  onSplitAxisChange,
  onSplitBlock,
  step = 8,
  compact = false,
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

  const inputClass = 'fld mono h-6 !w-14 px-1 text-[11px]'

  return (
    <div
      role="group"
      aria-label={t('canvas.geometryGroup')}
      className={
        compact
          ? `float-layer flex flex-wrap items-center gap-1.5 px-2 py-1 text-[11px] ${className}`
          : `mt-2 flex flex-wrap items-center gap-1.5 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-1.5 text-[11px] ${className}`
      }
    >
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
            <input
              type="number"
              min={1}
              max={99}
              step={1}
              disabled={splitDisabled}
              value={splitPct}
              onChange={(e) => {
                if (e.target.value.trim() === '') return
                const parsed = Number(e.target.value)
                if (Number.isFinite(parsed)) setSplitPct(clamp(parsed, 1, 99))
              }}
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
