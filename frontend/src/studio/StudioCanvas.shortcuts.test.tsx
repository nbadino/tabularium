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
const centerOnBox = vi.fn()
const fitBox = vi.fn()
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
    centerOnBox,
    fitBox,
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
  Rect: ({
    name,
    x,
    y,
    width,
    height,
  }: {
    name?: string
    x?: number
    y?: number
    width?: number
    height?: number
  }) =>
    name ? (
      <div
        data-testid={`konva-rect-${name}`}
        data-x={x}
        data-y={y}
        data-w={width}
        data-h={height}
      />
    ) : null,
  Line: ({ name, points }: { name?: string; points?: number[] }) =>
    name ? (
      <div data-testid={`konva-line-${name}`} data-points={JSON.stringify(points ?? [])} />
    ) : null,
  Label: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Tag: () => null,
  Text: () => null,
}))

vi.mock('./components/BlockLayer', () => ({
  default: () => null,
}))

function renderCanvas(over: Partial<Parameters<typeof StudioCanvas>[0]> = {}) {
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
      {...over}
    />,
  )
}

beforeEach(() => {
  fit.mockReset()
  zoomBy.mockReset()
  zoomTo100.mockReset()
  centerOnBox.mockReset()
  fitBox.mockReset()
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

  it('suppresses Delete and Escape while any [role="dialog"] modal is open', () => {
    const onDeleteBlock = vi.fn()
    const onSelect = vi.fn()
    renderCanvas({
      blocks: [
        {
          id: 'srv-1',
          serverId: 1,
          label: 'Text',
          kind: 'rect',
          points: [
            { x: 10, y: 10 },
            { x: 100, y: 40 },
          ],
          content: 'Row 1',
          orderIdx: 1,
          confirmed: true,
        },
      ],
      selectedId: 'srv-1',
      onDeleteBlock,
      onSelect,
    })

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', cancelable: true }))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(onDeleteBlock).not.toHaveBeenCalled()
    expect(onSelect).not.toHaveBeenCalled()

    dialog.remove()

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', cancelable: true }))
    expect(onDeleteBlock).toHaveBeenCalledWith('srv-1')
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }))
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it('renders a temporary draft preview outline when draftPreview is set and clears it when null', () => {
    const { queryByTestId, rerender } = renderCanvas({
      draftPreview: {
        points: [
          { x: 20, y: 30 },
          { x: 220, y: 80 },
        ],
        label: 'Header',
      },
    })

    const rect = queryByTestId('konva-rect-draft-preview')
    expect(rect).toBeTruthy()
    expect(rect?.getAttribute('data-x')).toBe('20')
    expect(rect?.getAttribute('data-y')).toBe('30')
    expect(rect?.getAttribute('data-w')).toBe('200')
    expect(rect?.getAttribute('data-h')).toBe('50')

    rerender(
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
        draftPreview={null}
      />,
    )
    expect(queryByTestId('konva-rect-draft-preview')).toBeNull()
  })

  it('triggers fitBox on Alt+Shift+F when a block is selected', () => {
    renderCanvas({
      blocks: [
        {
          id: 'srv-1',
          serverId: 1,
          label: 'Text',
          kind: 'rect',
          points: [
            { x: 10, y: 20 },
            { x: 110, y: 60 },
          ],
          content: 'Row 1',
          orderIdx: 1,
          confirmed: true,
        },
      ],
      selectedId: 'srv-1',
      selectionOrigin: 'canvas',
    })

    const event = new KeyboardEvent('keydown', {
      key: 'F',
      code: 'KeyF',
      altKey: true,
      shiftKey: true,
      cancelable: true,
    })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(true)
    expect(fitBox).toHaveBeenCalledWith({ x: 10, y: 20, w: 100, h: 40 })
  })
})
