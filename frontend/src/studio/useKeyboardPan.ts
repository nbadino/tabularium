import { useCallback } from 'react'

export const INTERACTIVE_TARGET_SELECTOR =
  'input, textarea, select, button, a, [contenteditable="true"]'

export function isInteractiveTarget(target: EventTarget | null): boolean {
  return Boolean((target as HTMLElement | null)?.closest?.(INTERACTIVE_TARGET_SELECTOR))
}

export interface UseKeyboardPanOptions {
  /** Pan the viewport by screen-pixel deltas (`+dx` moves content right / viewport left). */
  onPan: (dx: number, dy: number) => void
  /** Reset viewport to fit the whole image. */
  onFit: () => void
  /** Optional zoom in handler (triggered by `+` or `=`). */
  onZoomIn?: () => void
  /** Optional zoom out handler (triggered by `-`). */
  onZoomOut?: () => void
  /** When true, keyboard pan shortcuts are ignored. */
  disabled?: boolean
  /** Default pan step in screen pixels (default: 48). */
  step?: number
  /** Coarse pan step in screen pixels when Shift is held (default: 160). */
  largeStep?: number
}

/**
 * Shared keyboard-pan handler for focusable document/scan viewports (WCAG 2.2 SC 2.1.1).
 * Supports Arrow keys (with Shift for coarse steps), `0` / `Home` to fit, and optional `+`/`-` zoom.
 */
export function useKeyboardPan({
  onPan,
  onFit,
  onZoomIn,
  onZoomOut,
  disabled = false,
  step = 48,
  largeStep = 160,
}: UseKeyboardPanOptions) {
  return useCallback(
    (e: React.KeyboardEvent<HTMLElement>) => {
      if (disabled) return
      if (isInteractiveTarget(e.target)) return
      if (e.ctrlKey || e.metaKey || e.altKey) return

      const delta = e.shiftKey ? largeStep : step
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        onPan(delta, 0)
        return
      }
      if (e.key === 'ArrowRight') {
        e.preventDefault()
        onPan(-delta, 0)
        return
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault()
        onPan(0, delta)
        return
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault()
        onPan(0, -delta)
        return
      }
      if (e.key === '0' || e.key === 'Home') {
        e.preventDefault()
        onFit()
        return
      }
      if ((e.key === '+' || e.key === '=') && onZoomIn) {
        e.preventDefault()
        onZoomIn()
        return
      }
      if (e.key === '-' && onZoomOut) {
        e.preventDefault()
        onZoomOut()
      }
    },
    [disabled, largeStep, onFit, onPan, onZoomIn, onZoomOut, step],
  )
}
