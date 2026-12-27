// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import React from 'react'

const mockImageCanvas = { style: { filter: '' } }

vi.mock('konva', () => ({
  default: {
    Tween: class {
      play() {}
      destroy() {}
    },
    Easings: { EaseOut: () => 1 },
  },
}))

vi.mock('use-image', () => ({
  default: () => [{} as HTMLImageElement, 'loaded'],
}))

vi.mock('react-konva', () => ({
  Stage: React.forwardRef(({ children }: { children?: React.ReactNode }, _ref) => (
    <div data-testid="konva-stage">{children}</div>
  )),
  Layer: React.forwardRef(
    ({ children, listening }: { children?: React.ReactNode; listening?: boolean }, ref) => {
      if (ref && typeof ref === 'object' && 'current' in ref) {
        ;(ref as React.MutableRefObject<unknown>).current = {
          opacity: vi.fn(),
          getCanvas: () => ({ _canvas: mockImageCanvas }),
        }
      }
      return <div data-testid={listening === false ? 'image-layer' : 'overlay-layer'}>{children}</div>
    },
  ),
  Image: () => <div data-testid="konva-image" />,
  Rect: () => null,
  Line: () => null,
  Group: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Label: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Tag: () => null,
  Text: () => null,
}))

vi.mock('./components/BlockLayer', () => ({
  default: ({ visible, opacity }: { visible?: boolean; opacity?: number }) => (
    <div data-testid="block-layer" data-visible={String(visible)} data-opacity={String(opacity)} />
  ),
}))

import StudioCanvas from './StudioCanvas'

afterEach(() => {
  cleanup()
  mockImageCanvas.style.filter = ''
})

const baseProps = {
  imageUrl: '/scan.jpg',
  imageNatural: { w: 1000, h: 1400 },
  blocks: [],
  selectedId: null,
  tool: 'select' as const,
  activeLabel: 'Text',
  showFlow: false,
  colorFor: () => '#a3000e',
  onSelect: vi.fn(),
  onAddBlock: vi.fn(),
  onUpdateBlock: vi.fn(),
  onDeleteBlock: vi.fn(),
}

describe('StudioCanvas display filters, overlays, and shortcuts', () => {
  it('applies CSS filter only to the image layer canvas and passes overlay visibility/opacity to BlockLayer', () => {
    const { rerender } = render(
      <StudioCanvas
        {...baseProps}
        scanFilter="brightness(125%) contrast(140%)"
        showOverlays={true}
        overlayOpacity={60}
      />,
    )

    expect(mockImageCanvas.style.filter).toBe('brightness(125%) contrast(140%)')
    expect(screen.getByTestId('block-layer').getAttribute('data-visible')).toBe('true')
    expect(screen.getByTestId('block-layer').getAttribute('data-opacity')).toBe('0.6')

    rerender(
      <StudioCanvas
        {...baseProps}
        scanFilter="none"
        showOverlays={false}
        overlayOpacity={60}
      />,
    )

    expect(mockImageCanvas.style.filter).toBe('')
    expect(screen.getByTestId('block-layer').getAttribute('data-visible')).toBe('false')
    expect(screen.getByTestId('block-layer').getAttribute('data-opacity')).toBe('0')
  })

  it('toggles overlays on M and peeks at raw scan while holding O, releasing on keyup and blur', () => {
    const onToggleOverlays = vi.fn()
    render(
      <StudioCanvas
        {...baseProps}
        scanFilter="brightness(130%) invert(100%)"
        showOverlays={true}
        overlayOpacity={80}
        onToggleOverlays={onToggleOverlays}
      />,
    )

    fireEvent.keyDown(window, { key: 'm' })
    expect(onToggleOverlays).toHaveBeenCalledTimes(1)

    // Hold O -> clears filter and hides overlays
    fireEvent.keyDown(window, { key: 'o' })
    expect(mockImageCanvas.style.filter).toBe('')
    expect(screen.getByTestId('block-layer').getAttribute('data-visible')).toBe('false')

    // Release O -> restores filter and overlays
    fireEvent.keyUp(window, { key: 'o' })
    expect(mockImageCanvas.style.filter).toBe('brightness(130%) invert(100%)')
    expect(screen.getByTestId('block-layer').getAttribute('data-visible')).toBe('true')

    // Hold O then window blur -> releases peek state
    fireEvent.keyDown(window, { key: 'O' })
    expect(screen.getByTestId('block-layer').getAttribute('data-visible')).toBe('false')
    act(() => {
      window.dispatchEvent(new Event('blur'))
    })
    expect(screen.getByTestId('block-layer').getAttribute('data-visible')).toBe('true')
    expect(mockImageCanvas.style.filter).toBe('brightness(130%) invert(100%)')
  })

  it('ignores M and O when focus is inside an input, textarea, or select', () => {
    const onToggleOverlays = vi.fn()
    render(
      <>
        <input aria-label="test-input" />
        <textarea aria-label="test-textarea" />
        <select aria-label="test-select" />
        <StudioCanvas
          {...baseProps}
          scanFilter="contrast(140%)"
          showOverlays={true}
          overlayOpacity={100}
          onToggleOverlays={onToggleOverlays}
        />
      </>,
    )

    for (const el of [
      screen.getByLabelText('test-input'),
      screen.getByLabelText('test-textarea'),
      screen.getByLabelText('test-select'),
    ]) {
      fireEvent.keyDown(el, { key: 'm' })
      fireEvent.keyDown(el, { key: 'o' })
    }

    expect(onToggleOverlays).not.toHaveBeenCalled()
    expect(mockImageCanvas.style.filter).toBe('contrast(140%)')
    expect(screen.getByTestId('block-layer').getAttribute('data-visible')).toBe('true')
  })
})
