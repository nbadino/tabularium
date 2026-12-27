// @vitest-environment jsdom
/**
 * StudioCanvas leaves native Ctrl/Cmd browser page zoom unobstructed (WCAG 2.2 SC 1.4.4)
 * and provides non-conflicting Alt+Shift canvas zoom shortcuts.
 */

import { cleanup, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import StudioCanvas from './StudioCanvas'

const fit = vi.fn()
const zoomBy = vi.fn()
const zoomTo100 = vi.fn()
const endPan = vi.fn()

vi.mock('./useViewport', () => ({
  useViewport: () => ({
    viewport: { x: 0, y: 0, k: 1 },
    containerSize: { w: 800, h: 600 },
    containerRef: { current: null },
    stageRef: { current: null },
    fit,
    zoomBy,
    zoomTo100,
    endPan,
    startPan: vi.fn(),
    movePan: vi.fn(),
    panning: false,
    handleWheel: vi.fn(),
    handleTouchStart: vi.fn(),
    handleTouchMove: vi.fn(),
    handleTouchEnd: vi.fn(),
  }),
}))

vi.mock('react-konva', () => ({
  Stage: ({ children }: { children?: ReactNode }) => (
    <div data-testid="konva-stage">{children}</div>
  ),
  Layer: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Image: () => null,
  Rect: () => null,
  Line: () => null,
  Label: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Tag: () => null,
  Text: () => null,
}))

vi.mock('./components/BlockLayer', () => ({
  default: () => null,
}))

function renderCanvas() {
  return render(
    <StudioCanvas
      interactive
      imageUrl="/scan.png"
      imageNatural={{ w: 1000, h: 1400 }}
      blocks={[]}
      selectedId={null}
      tool="select"
      activeLabel="Text"
      showFlow={false}
      colorFor={() => '#000'}
      onSelect={vi.fn()}
      onAddBlock={vi.fn()}
      onUpdateBlock={vi.fn()}
      onDeleteBlock={vi.fn()}
    />,
  )
}

beforeEach(() => {
  fit.mockReset()
  zoomBy.mockReset()
  zoomTo100.mockReset()
  endPan.mockReset()
})

afterEach(cleanup)

describe('StudioCanvas keyboard zoom', () => {
  it('does not intercept native Ctrl/Cmd browser zoom shortcuts', () => {
    renderCanvas()
    const nativeEvents = [
      new KeyboardEvent('keydown', { key: '+', ctrlKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: '=', ctrlKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: '-', ctrlKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: '0', ctrlKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: '+', metaKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: '-', metaKey: true, cancelable: true }),
      new KeyboardEvent('keydown', { key: '0', metaKey: true, cancelable: true }),
    ]
    for (const event of nativeEvents) {
      window.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(fit).not.toHaveBeenCalled()
    expect(zoomBy).not.toHaveBeenCalled()
  })

  it('zooms and fits the canvas with Alt+Shift and +, =, -, 0 (including macOS codes)', () => {
    renderCanvas()

    const zoomInPlus = new KeyboardEvent('keydown', {
      key: '+',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    })
    window.dispatchEvent(zoomInPlus)
    expect(zoomInPlus.defaultPrevented).toBe(true)
    expect(zoomBy).toHaveBeenLastCalledWith(1.25)

    const zoomInEqual = new KeyboardEvent('keydown', {
      key: '±',
      code: 'Equal',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    })
    window.dispatchEvent(zoomInEqual)
    expect(zoomInEqual.defaultPrevented).toBe(true)
    expect(zoomBy).toHaveBeenLastCalledWith(1.25)

    const zoomOutMinus = new KeyboardEvent('keydown', {
      key: '_',
      code: 'Minus',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    })
    window.dispatchEvent(zoomOutMinus)
    expect(zoomOutMinus.defaultPrevented).toBe(true)
    expect(zoomBy).toHaveBeenLastCalledWith(1 / 1.25)

    const fitZero = new KeyboardEvent('keydown', {
      key: '‚',
      code: 'Digit0',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    })
    window.dispatchEvent(fitZero)
    expect(fitZero.defaultPrevented).toBe(true)
    expect(fit).toHaveBeenCalledTimes(1)
  })
})
