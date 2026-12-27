import { useRef, useState } from 'react'
import { IconMinus, IconPlus } from '../../app/icons'
import { useI18n } from '../../i18n'

interface SplitterProps {
  /** Current width (px) of the panel the handle governs. */
  value: number
  min: number
  max: number
  /** Side of the panel with respect to the handle: 'left' = grows when dragging right. */
  side: 'left' | 'right'
  label: string
  onChange: (value: number) => void
  /** Double click, Enter, 0, or Reset button: back to the resting width. */
  onReset: () => void
}

const STEP = 16
const COARSE_STEP = 48

/**
 * Resize handle between two columns of the studio. A rule that wakes up: 1px at rest, a signal
 * plate when it is live (hover or dragging). Commands: dragging, arrow keys (±{STEP}px, Shift for
 * ±{COARSE_STEP}px), Home/End for min/max bounds, Enter/0 or double click to reset, and
 * single-pointer narrower/reset/wider buttons revealed on focus or via the adjacent toggle.
 */
export default function Splitter({
  value,
  min,
  max,
  side,
  label,
  onChange,
  onReset,
}: SplitterProps) {
  const { t } = useI18n()
  const dragRef = useRef<{ startX: number; startValue: number } | null>(null)
  const [dragging, setDragging] = useState(false)
  const [controlsOpen, setControlsOpen] = useState(false)

  const clampValue = (next: number) => Math.min(max, Math.max(min, next))

  const applyDelta = (delta: number) => {
    const next =
      side === 'left' ? dragRef.current!.startValue + delta : dragRef.current!.startValue - delta
    onChange(clampValue(next))
  }

  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    dragRef.current = { startX: e.clientX, startValue: value }
    setDragging(true)
    // The cursor follows the element under the pointer: while dragging we set it on the body, so
    // it stays "col-resize" outside the rule too.
    document.body.style.cursor = 'col-resize'
  }

  const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return
    applyDelta(e.clientX - dragRef.current.startX)
  }

  const endDrag = () => {
    dragRef.current = null
    setDragging(false)
    document.body.style.cursor = ''
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Enter' || e.key === '0') {
      e.preventDefault()
      onReset()
      return
    }
    if (e.key === 'Home') {
      e.preventDefault()
      onChange(min)
      return
    }
    if (e.key === 'End') {
      e.preventDefault()
      onChange(max)
      return
    }
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const step = e.shiftKey ? COARSE_STEP : STEP
    const dir = e.key === 'ArrowLeft' ? -1 : 1
    const next = side === 'left' ? value + dir * step : value - dir * step
    onChange(clampValue(next))
  }

  const live = dragging || undefined
  const atMin = value <= min
  const atMax = value >= max

  return (
    <div className="group/split relative z-10 w-[5px] shrink-0 select-none">
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={label}
        aria-valuenow={Math.round(value)}
        aria-valuemin={Math.round(min)}
        aria-valuemax={Math.round(max)}
        tabIndex={0}
        title={label}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onKeyDown}
        onDoubleClick={onReset}
        className="group absolute inset-y-0 left-1/2 w-6 min-w-[24px] -translate-x-1/2 cursor-col-resize touch-none"
        data-dragging={live}
      >
        {/* Crisp 1px visual rule centered inside the 24px interactive grab box. */}
        <div
          className={
            dragging
              ? 'absolute inset-y-0 left-1/2 w-[3px] -translate-x-1/2 bg-[color:var(--color-sig)]'
              : 'absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-[color:var(--color-rule)] transition-colors group-hover:bg-[color:var(--color-sig)] group-focus-visible:bg-[color:var(--color-sig)]'
          }
        />
      </div>

      {/* Sibling single-pointer controls (never nested inside role="separator"). */}
      <div className="pointer-events-none absolute left-1/2 top-2 z-20 flex -translate-x-1/2 flex-col items-center gap-1">
        <button
          type="button"
          aria-expanded={controlsOpen}
          aria-label={t('canvas.splitterControls', { label })}
          title={t('canvas.splitterControls', { label })}
          onClick={() => setControlsOpen((open) => !open)}
          className={`pointer-events-auto flex h-6 w-6 min-h-[24px] min-w-[24px] items-center justify-center rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] text-2xs leading-none text-[color:var(--color-ink-2)] shadow-xs transition-opacity hover:border-[color:var(--color-sig)] hover:text-[color:var(--color-ink)] ${
            controlsOpen
              ? 'opacity-100'
              : 'opacity-0 group-hover/split:opacity-100 group-focus-within/split:opacity-100 focus-visible:opacity-100'
          }`}
        >
          ↔
        </button>

        <div
          role="group"
          aria-label={t('canvas.splitterControls', { label })}
          className={`float-layer flex items-center gap-0.5 px-1 py-0.5 transition-opacity ${
            controlsOpen
              ? 'pointer-events-auto opacity-100'
              : 'pointer-events-none opacity-0 group-focus-within/split:pointer-events-auto group-focus-within/split:opacity-100'
          }`}
        >
          <button
            type="button"
            disabled={atMin}
            onClick={() => onChange(clampValue(value - STEP))}
            aria-label={t('canvas.splitterNarrower')}
            title={t('canvas.splitterNarrower')}
            className="btn btn-sm"
          >
            <IconMinus size={11} />
          </button>
          <button
            type="button"
            onClick={onReset}
            aria-label={t('canvas.splitterReset')}
            title={t('canvas.splitterReset')}
            className="btn btn-sm mono"
          >
            0
          </button>
          <button
            type="button"
            disabled={atMax}
            onClick={() => onChange(clampValue(value + STEP))}
            aria-label={t('canvas.splitterWider')}
            title={t('canvas.splitterWider')}
            className="btn btn-sm"
          >
            <IconPlus size={11} />
          </button>
        </div>
      </div>
    </div>
  )
}
