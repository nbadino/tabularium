import { useRef, useState } from 'react'

interface SplitterProps {
  /** Current width (px) of the panel the handle governs. */
  value: number
  min: number
  max: number
  /** Side of the panel with respect to the handle: 'left' = grows when dragging right. */
  side: 'left' | 'right'
  label: string
  onChange: (value: number) => void
  /** Double click: back to the resting width. */
  onReset: () => void
}

const STEP = 16

/**
 * Resize handle between two columns of the studio. A rule that wakes up: 1px at rest, a signal
 * plate when it is live (hover or dragging). Commands: dragging, arrow keys (±{STEP}px), double
 * click to reset.
 */
export default function Splitter({ value, min, max, side, label, onChange, onReset }: SplitterProps) {
  const dragRef = useRef<{ startX: number; startValue: number } | null>(null)
  const [dragging, setDragging] = useState(false)

  const applyDelta = (delta: number) => {
    const next = side === 'left' ? dragRef.current!.startValue + delta : dragRef.current!.startValue - delta
    onChange(Math.min(max, Math.max(min, next)))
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
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
    e.preventDefault()
    const dir = e.key === 'ArrowLeft' ? -1 : 1
    const next = side === 'left' ? value + dir * STEP : value - dir * STEP
    onChange(Math.min(max, Math.max(min, next)))
  }

  const live = dragging || undefined
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={Math.round(value)}
      aria-valuemin={min}
      aria-valuemax={max}
      tabIndex={0}
      title={label}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onKeyDown={onKeyDown}
      onDoubleClick={onReset}
      className="group relative z-10 w-[5px] shrink-0 cursor-col-resize touch-none select-none"
      data-dragging={live}
    >
      {/* Generous, invisible grab area: the drawn rule stays 1px. */}
      <div className="absolute inset-y-0 -left-1 -right-1" />
      <div
        className={
          dragging
            ? 'absolute inset-y-0 left-1/2 w-[3px] -translate-x-1/2 bg-[color:var(--color-sig)]'
            : 'absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-[color:var(--color-rule)] transition-colors group-hover:bg-[color:var(--color-sig)] group-focus-visible:bg-[color:var(--color-sig)]'
        }
      />
    </div>
  )
}
