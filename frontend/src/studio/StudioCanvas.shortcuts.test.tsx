// @vitest-environment jsdom
/**
 * StudioCanvas leaves native Ctrl/Cmd browser page zoom unobstructed (WCAG 2.2 SC 1.4.4)
 * and provides non-conflicting Alt+Shift canvas zoom shortcuts.
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import SelectionActionBar from './components/SelectionActionBar'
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
  setLocale('en')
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

describe('StudioCanvas block copy, paste, and duplicate shortcuts and SelectionActionBar', () => {
  const sampleBlocks = [
    {
      id: 'b1',
      serverId: 1,
      label: 'Table',
      kind: 'rect' as const,
      points: [
        { x: 20, y: 30 },
        { x: 220, y: 120 },
      ],
      content: 'Register table',
      orderIdx: 1,
      confirmed: true,
    },
    {
      id: 'b2',
      serverId: 2,
      label: 'Text',
      kind: 'rect' as const,
      points: [
        { x: 20, y: 140 },
        { x: 220, y: 190 },
      ],
      content: 'Footnote',
      orderIdx: 2,
      confirmed: false,
    },
  ]

  it('handles Ctrl/Cmd+C, Ctrl/Cmd+V, and Ctrl/Cmd+D with live announcements and conditional preventDefault', () => {
    const onCopyBlocks = vi.fn(() => 1)
    const onPasteBlocks = vi.fn(() => ['c1'])
    const onDuplicateBlocks = vi.fn(() => ['c2'])

    const { rerender } = renderCanvas({
      blocks: sampleBlocks,
      selectedId: null,
      selectedIds: [],
      hasClipboardBlocks: false,
      onCopyBlocks,
      onPasteBlocks,
      onDuplicateBlocks,
    })

    // With no selection and empty clipboard, shortcuts do not call preventDefault
    const emptyCopy = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true })
    const emptyPaste = new KeyboardEvent('keydown', { key: 'v', ctrlKey: true, cancelable: true })
    const emptyDup = new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, cancelable: true })
    window.dispatchEvent(emptyCopy)
    window.dispatchEvent(emptyPaste)
    window.dispatchEvent(emptyDup)
    expect(emptyCopy.defaultPrevented).toBe(false)
    expect(emptyPaste.defaultPrevented).toBe(false)
    expect(emptyDup.defaultPrevented).toBe(false)
    expect(onCopyBlocks).not.toHaveBeenCalled()
    expect(onPasteBlocks).not.toHaveBeenCalled()
    expect(onDuplicateBlocks).not.toHaveBeenCalled()

    // Select a block and mark clipboard non-empty
    rerender(
      <StudioCanvas
        interactive
        imageUrl="/scan.png"
        imageNatural={{ w: 1000, h: 1400 }}
        blocks={sampleBlocks}
        selectedId="b1"
        selectedIds={['b1']}
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#000'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onDeleteBlock={vi.fn()}
        hasClipboardBlocks
        onCopyBlocks={onCopyBlocks}
        onPasteBlocks={onPasteBlocks}
        onDuplicateBlocks={onDuplicateBlocks}
      />,
    )

    const copyEvt = new KeyboardEvent('keydown', { key: 'c', ctrlKey: true, cancelable: true })
    act(() => {
      window.dispatchEvent(copyEvt)
    })
    expect(copyEvt.defaultPrevented).toBe(true)
    expect(onCopyBlocks).toHaveBeenCalledWith(['b1'])
    expect(screen.getByRole('status').textContent).toBe('Copied 1 block')

    const pasteEvt = new KeyboardEvent('keydown', { key: 'v', metaKey: true, cancelable: true })
    act(() => {
      window.dispatchEvent(pasteEvt)
    })
    expect(pasteEvt.defaultPrevented).toBe(true)
    expect(onPasteBlocks).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('status').textContent).toBe('Pasted 1 block')

    const dupEvt = new KeyboardEvent('keydown', { key: 'd', ctrlKey: true, cancelable: true })
    act(() => {
      window.dispatchEvent(dupEvt)
    })
    expect(dupEvt.defaultPrevented).toBe(true)
    expect(onDuplicateBlocks).toHaveBeenCalledWith(['b1'])
    expect(screen.getByRole('status').textContent).toBe('Duplicated 1 block')
  })

  it('keeps native clipboard behavior inside editable fields and open dialogs', () => {
    const onCopyBlocks = vi.fn(() => 1)
    const onPasteBlocks = vi.fn(() => ['c1'])
    const onDuplicateBlocks = vi.fn(() => ['c2'])

    renderCanvas({
      blocks: sampleBlocks,
      selectedId: 'b1',
      selectedIds: ['b1'],
      hasClipboardBlocks: true,
      onCopyBlocks,
      onPasteBlocks,
      onDuplicateBlocks,
    })

    const textarea = document.createElement('textarea')
    document.body.appendChild(textarea)
    textarea.focus()

    for (const key of ['c', 'v', 'd']) {
      const evt = new KeyboardEvent('keydown', {
        key,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      })
      textarea.dispatchEvent(evt)
      expect(evt.defaultPrevented).toBe(false)
    }
    textarea.remove()

    const dialog = document.createElement('div')
    dialog.setAttribute('role', 'dialog')
    document.body.appendChild(dialog)
    for (const key of ['c', 'v', 'd']) {
      const evt = new KeyboardEvent('keydown', { key, ctrlKey: true, cancelable: true })
      window.dispatchEvent(evt)
      expect(evt.defaultPrevented).toBe(false)
    }
    dialog.remove()

    expect(onCopyBlocks).not.toHaveBeenCalled()
    expect(onPasteBlocks).not.toHaveBeenCalled()
    expect(onDuplicateBlocks).not.toHaveBeenCalled()
  })

  it('offers Copy and Duplicate in SelectionActionBar for single and multi-block selections', () => {
    const onCopy = vi.fn((ids: string[]) => ids.length)
    const onDuplicate = vi.fn((ids: string[]) => ids.map((id) => `dup-${id}`))
    const onAnnounce = vi.fn()
    const bar = (ids: string[]) => (
      <SelectionActionBar
        variant="docked"
        selectedBlocks={sampleBlocks.filter((b) => ids.includes(b.id))}
        labels={[]}
        canMerge={false}
        onCopy={onCopy}
        onDuplicate={onDuplicate}
        onDeselect={vi.fn()}
        onAnnounce={onAnnounce}
      />
    )

    const { rerender } = render(bar(['b1']))
    for (const [ids, counted] of [
      [['b1'], '1 block'],
      [['b1', 'b2'], '2 blocks'],
    ] as const) {
      rerender(bar([...ids]))
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
      expect(onCopy).toHaveBeenLastCalledWith(ids)
      expect(onAnnounce).toHaveBeenLastCalledWith(`Copied ${counted}`)
      fireEvent.click(screen.getByRole('button', { name: 'Duplicate' }))
      expect(onDuplicate).toHaveBeenLastCalledWith(ids)
      expect(onAnnounce).toHaveBeenLastCalledWith(`Duplicated ${counted}`)
    }
  })
})
