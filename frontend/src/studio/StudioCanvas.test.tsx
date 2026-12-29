// @vitest-environment jsdom

import { act, cleanup, createEvent, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import type { DisplayBlock } from './types'

vi.mock('use-image', () => ({
  default: () => [undefined, 'loading'],
}))

vi.mock('react-konva', () => ({
  Stage: ({
    children,
    className,
    x,
    y,
    scaleX,
  }: {
    children?: React.ReactNode
    className?: string
    x?: number
    y?: number
    scaleX?: number
  }) => (
    <div data-testid="konva-stage" className={className} data-x={x} data-y={y} data-scale={scaleX}>
      {children}
    </div>
  ),
  Layer: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Image: () => null,
  Circle: () => null,
  Rect: () => null,
  Line: () => null,
  Group: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Label: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
  Tag: () => null,
  Text: () => null,
  Arrow: () => null,
  Transformer: () => null,
}))

import StudioCanvas, { type StudioCanvasActions } from './StudioCanvas'

afterEach(cleanup)

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 800,
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 600,
  })
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

const sampleBlock: DisplayBlock = {
  id: 'b1',
  serverId: 1,
  label: 'Text',
  kind: 'rect',
  points: [
    { x: 50, y: 60 },
    { x: 150, y: 120 },
  ],
  content: '',
  orderIdx: 0,
  confirmed: false,
}

function renderCanvas(overrides: Partial<React.ComponentProps<typeof StudioCanvas>> = {}) {
  const onSelect = vi.fn()
  const onAddBlock = vi.fn()
  const onUpdateBlock = vi.fn()
  const onDeleteBlock = vi.fn()

  const utils = render(
    <StudioCanvas
      imageUrl="/scan.jpg"
      imageNatural={{ w: 1000, h: 800 }}
      blocks={[sampleBlock]}
      selectedId="b1"
      tool="select"
      activeLabel="Text"
      showFlow={false}
      colorFor={() => '#a3000e'}
      onSelect={onSelect}
      onAddBlock={onAddBlock}
      onUpdateBlock={onUpdateBlock}
      onDeleteBlock={onDeleteBlock}
      {...overrides}
    />,
  )
  return { ...utils, onSelect, onAddBlock, onUpdateBlock, onDeleteBlock }
}

describe('StudioCanvas accessibility', () => {
  it('uses role="region" on .lighttable and keeps all interactive controls outside role="img"', () => {
    const { container } = renderCanvas()
    const lighttable = container.querySelector('.lighttable') as HTMLElement
    expect(lighttable).toHaveAttribute('role', 'region')

    const imgSurface = screen.getByRole('img')
    expect(imgSurface.querySelector('button, input, select, textarea, a, [tabindex]')).toBeNull()

    // Zoom and pan buttons live as siblings outside role="img"
    const zoomIn = screen.getByRole('button', {
      name: /Zoom in|Aumenta lo zoom|Augmenter le zoom/i,
    })
    const panLeft = screen.getByRole('button', {
      name: /Pan left|Sposta vista a sinistra|Déplacer la vue à gauche/i,
    })
    expect(imgSurface.contains(zoomIn)).toBe(false)
    expect(imgSurface.contains(panLeft)).toBe(false)
    expect(lighttable.contains(zoomIn)).toBe(true)
    expect(lighttable.contains(panLeft)).toBe(true)
  })

  it('inserts a default rectangle via actionsRef.addDefaultBlock without a floating New block overlay', () => {
    const actionsRef: { current: StudioCanvasActions | null } = { current: null }
    const { onAddBlock } = renderCanvas({ selectedId: null, actionsRef })
    expect(
      screen.queryByRole('button', { name: /New block|Nuovo blocco|Nouveau bloc/i }),
    ).toBeNull()
    expect(actionsRef.current).not.toBeNull()
    act(() => {
      actionsRef.current?.addDefaultBlock()
    })
    expect(onAddBlock).toHaveBeenCalledTimes(1)
    const call = onAddBlock.mock.calls[0][0]
    expect(call.kind).toBe('rect')
    expect(call.label).toBe('Text')
    expect(call.points).toHaveLength(2)
    expect(screen.getByRole('status').textContent?.length).toBeGreaterThan(0)
  })

  it('nudges and resizes the selected block with arrow keys and Alt+arrows, while guarding inputs', () => {
    const { container, onUpdateBlock } = renderCanvas()
    const lighttable = container.querySelector('.lighttable') as HTMLElement

    fireEvent.keyDown(lighttable, { key: 'ArrowRight' })
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b1', [
      { x: 54, y: 60 },
      { x: 154, y: 120 },
    ])

    fireEvent.keyDown(lighttable, { key: 'ArrowDown', shiftKey: true })
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b1', [
      { x: 50, y: 80 },
      { x: 150, y: 140 },
    ])

    fireEvent.keyDown(lighttable, { key: 'ArrowRight', altKey: true, shiftKey: true })
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b1', [
      { x: 50, y: 60 },
      { x: 170, y: 120 },
    ])

    // Guardrail: keyboard events originating inside interactive controls must not trigger canvas nudging.
    onUpdateBlock.mockClear()
    const zoomIn = screen.getByRole('button', {
      name: /Zoom in|Aumenta lo zoom|Augmenter le zoom/i,
    })
    fireEvent.keyDown(zoomIn, { key: 'ArrowRight' })
    expect(onUpdateBlock).not.toHaveBeenCalled()
  })

  it('pans and fits via keyboard when no block is selected and announces via aria-live', () => {
    const { container } = renderCanvas({ selectedId: null })
    const lighttable = container.querySelector('.lighttable') as HTMLElement
    const status = screen.getByRole('status')

    fireEvent.keyDown(lighttable, { key: 'ArrowLeft' })
    expect(status.textContent).toMatch(/left|sinistra|gauche/i)

    fireEvent.keyDown(lighttable, { key: '0' })
    expect(status.textContent).toMatch(/fitted|adattata|ajustée/i)
  })

  it('cycles polygon vertices with [ and ], leaves Tab unhandled, nudges active vertex with arrows, deletes with Del, and clears focus on first Escape', () => {
    const polyBlock: DisplayBlock = {
      id: 'p1',
      serverId: 2,
      label: 'Text',
      kind: 'polygon',
      points: [
        { x: 100, y: 100 },
        { x: 200, y: 100 },
        { x: 200, y: 200 },
        { x: 100, y: 200 },
      ],
      content: '',
      orderIdx: 0,
      confirmed: true,
    }
    const { container, onSelect, onUpdateBlock, onDeleteBlock, rerender } = renderCanvas({
      blocks: [polyBlock],
      selectedId: 'p1',
    })
    const lighttable = container.querySelector('.lighttable') as HTMLElement

    const status = screen.getByRole('status')
    // Tab and Shift+Tab must not be prevented when a polygon is selected (WCAG 2.1.2).
    const tabBefore = createEvent.keyDown(lighttable, { key: 'Tab' })
    fireEvent(lighttable, tabBefore)
    expect(tabBefore.defaultPrevented).toBe(false)

    const shiftTabBefore = createEvent.keyDown(lighttable, { key: 'Tab', shiftKey: true })
    fireEvent(lighttable, shiftTabBefore)
    expect(shiftTabBefore.defaultPrevented).toBe(false)
    expect(status.textContent).not.toMatch(/1.*4/)

    // ] focuses vertex 1 of 4 and announces it (no floating overlay on canvas).
    fireEvent.keyDown(lighttable, { key: ']' })
    expect(status.textContent).toMatch(/1.*4/)

    // ] advances to vertex 2, [ steps back to vertex 1, and [ wraps to vertex 4 (also with shiftKey for international layouts).
    fireEvent.keyDown(lighttable, { key: ']' })
    expect(status.textContent).toMatch(/2.*4/)

    fireEvent.keyDown(lighttable, { key: '[' })
    expect(status.textContent).toMatch(/1.*4/)

    fireEvent.keyDown(lighttable, { key: '[', shiftKey: true })
    expect(status.textContent).toMatch(/4.*4/)

    fireEvent.keyDown(lighttable, { key: ']' })
    expect(status.textContent).toMatch(/1.*4/)

    // Italian and French layouts type brackets with Option (macOS) or AltGr (Windows, Linux).
    fireEvent.keyDown(lighttable, { key: ']', altKey: true })
    expect(status.textContent).toMatch(/2.*4/)
    fireEvent.keyDown(lighttable, { key: '[', altKey: true, ctrlKey: true })
    expect(status.textContent).toMatch(/1.*4/)

    // Browser shortcuts such as Cmd+[ are left alone.
    fireEvent.keyDown(lighttable, { key: ']', metaKey: true })
    fireEvent.keyDown(lighttable, { key: ']', ctrlKey: true })
    expect(status.textContent).toMatch(/1.*4/)

    // Tab and Shift+Tab must still not be prevented while a vertex is active.
    const tabWhileActive = createEvent.keyDown(lighttable, { key: 'Tab' })
    fireEvent(lighttable, tabWhileActive)
    expect(tabWhileActive.defaultPrevented).toBe(false)

    const shiftTabWhileActive = createEvent.keyDown(lighttable, { key: 'Tab', shiftKey: true })
    fireEvent(lighttable, shiftTabWhileActive)
    expect(shiftTabWhileActive.defaultPrevented).toBe(false)
    expect(status.textContent).toMatch(/1.*4/)
    expect(screen.queryByRole('group', { name: /vertex|vertice|sommet/i })).toBeNull()

    // ArrowRight nudges only vertex 0 by 4px; Shift+ArrowDown nudges by 20px.
    fireEvent.keyDown(lighttable, { key: 'ArrowRight' })
    expect(onUpdateBlock).toHaveBeenLastCalledWith('p1', [
      { x: 104, y: 100 },
      { x: 200, y: 100 },
      { x: 200, y: 200 },
      { x: 100, y: 200 },
    ])

    fireEvent.keyDown(lighttable, { key: 'ArrowDown', shiftKey: true })
    expect(onUpdateBlock).toHaveBeenLastCalledWith('p1', [
      { x: 100, y: 120 },
      { x: 200, y: 100 },
      { x: 200, y: 200 },
      { x: 100, y: 200 },
    ])

    // Delete removes the active vertex instead of deleting the whole polygon.
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(onDeleteBlock).not.toHaveBeenCalled()
    expect(onUpdateBlock).toHaveBeenLastCalledWith('p1', [
      { x: 200, y: 100 },
      { x: 200, y: 200 },
      { x: 100, y: 200 },
    ])

    // Re-render with the 3-vertex polygon: Delete is blocked and announces the minimum limit.
    const triangle: DisplayBlock = {
      ...polyBlock,
      points: [
        { x: 200, y: 100 },
        { x: 200, y: 200 },
        { x: 100, y: 200 },
      ],
    }
    onUpdateBlock.mockClear()
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 800 }}
        blocks={[triangle]}
        selectedId="p1"
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#a3000e'}
        onSelect={onSelect}
        onAddBlock={vi.fn()}
        onUpdateBlock={onUpdateBlock}
        onDeleteBlock={onDeleteBlock}
      />,
    )
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(onUpdateBlock).not.toHaveBeenCalled()
    expect(onDeleteBlock).not.toHaveBeenCalled()
    expect(screen.getByRole('status').textContent).toMatch(/3/)

    // First Escape clears vertex focus without deselecting the block; second Escape deselects.
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onSelect).not.toHaveBeenCalled()

    fireEvent.keyDown(window, { key: 'Escape' })
    expect(onSelect).toHaveBeenCalledWith(null)
  })
})

describe('StudioCanvas auto-center and focus block', () => {
  const blockA: DisplayBlock = {
    id: 'b-top-left',
    serverId: 10,
    label: 'Text',
    kind: 'rect',
    points: [
      { x: 40, y: 40 },
      { x: 160, y: 120 },
    ],
    content: 'Top left',
    orderIdx: 0,
    confirmed: false,
  }
  const blockB: DisplayBlock = {
    id: 'b-bottom-right',
    serverId: 11,
    label: 'Table',
    kind: 'rect',
    points: [
      { x: 700, y: 580 },
      { x: 940, y: 740 },
    ],
    content: 'Bottom right',
    orderIdx: 1,
    confirmed: false,
  }

  function stageTransform() {
    const stage = screen.getByTestId('konva-stage')
    return {
      x: Number(stage.getAttribute('data-x')),
      y: Number(stage.getAttribute('data-y')),
      k: Number(stage.getAttribute('data-scale')),
    }
  }

  it('auto-centers on external selection, skips auto-center on canvas selection or when disabled', () => {
    const { rerender, onSelect, onAddBlock, onUpdateBlock, onDeleteBlock } = renderCanvas({
      blocks: [blockA, blockB],
      selectedId: null,
      autoCenterSelection: true,
      selectionOrigin: 'external',
    })

    // Zoom to 100% so panning is observable
    fireEvent.click(screen.getByRole('button', { name: '100%' }))
    expect(stageTransform().k).toBe(1)

    // External selection of blockB (center 820, 660) -> x = 400 - 820 = -420, y = 300 - 660 = -360
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 800 }}
        blocks={[blockA, blockB]}
        selectedId={blockB.id}
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#a3000e'}
        onSelect={onSelect}
        onAddBlock={onAddBlock}
        onUpdateBlock={onUpdateBlock}
        onDeleteBlock={onDeleteBlock}
        autoCenterSelection={true}
        selectionOrigin="external"
        selectionSeq={1}
      />,
    )
    expect(stageTransform().k).toBe(1)
    expect(stageTransform().x).toBeCloseTo(-420, 2)
    expect(stageTransform().y).toBeCloseTo(-360, 2)

    // Canvas selection of blockA should NOT pan the stage
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 800 }}
        blocks={[blockA, blockB]}
        selectedId={blockA.id}
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#a3000e'}
        onSelect={onSelect}
        onAddBlock={onAddBlock}
        onUpdateBlock={onUpdateBlock}
        onDeleteBlock={onDeleteBlock}
        autoCenterSelection={true}
        selectionOrigin="canvas"
        selectionSeq={1}
      />,
    )
    expect(stageTransform().x).toBeCloseTo(-420, 2)
    expect(stageTransform().y).toBeCloseTo(-360, 2)

    // External selection with autoCenterSelection disabled should also NOT pan
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 800 }}
        blocks={[blockA, blockB]}
        selectedId={blockB.id}
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#a3000e'}
        onSelect={onSelect}
        onAddBlock={onAddBlock}
        onUpdateBlock={onUpdateBlock}
        onDeleteBlock={onDeleteBlock}
        autoCenterSelection={false}
        selectionOrigin="external"
        selectionSeq={2}
      />,
    )
    expect(stageTransform().x).toBeCloseTo(-420, 2)
    expect(stageTransform().y).toBeCloseTo(-360, 2)
  })

  it('focuses the selected block, multi-select unionBbox, or draftPreview via Focus block button and announces it', () => {
    const { rerender, onSelect, onAddBlock, onUpdateBlock, onDeleteBlock } = renderCanvas({
      blocks: [blockA, blockB],
      selectedId: null,
    })

    const focusBtn = screen.getByRole('button', {
      name: /Focus block|Centra blocco|Centrer le bloc/i,
    })
    expect(focusBtn).toBeDisabled()

    // Select blockB and click Focus block -> fits 240x160 inside 800x600 with 48px padding
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 800 }}
        blocks={[blockA, blockB]}
        selectedId={blockB.id}
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#a3000e'}
        onSelect={onSelect}
        onAddBlock={onAddBlock}
        onUpdateBlock={onUpdateBlock}
        onDeleteBlock={onDeleteBlock}
        selectionOrigin="canvas"
      />,
    )
    expect(focusBtn).not.toBeDisabled()
    fireEvent.click(focusBtn)
    // availW = 704, availH = 504 -> k = min(704/240, 504/160) = 704/240 ≈ 2.9333
    expect(stageTransform().k).toBeCloseTo(704 / 240, 2)
    expect(screen.getByRole('status').textContent).toMatch(/Focused|inquadrato|cadré/i)

    // Multi-select focuses unionBbox (40..940 x 40..740 -> 900x700)
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 800 }}
        blocks={[blockA, blockB]}
        selectedId={blockA.id}
        selectedIds={[blockA.id, blockB.id]}
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#a3000e'}
        onSelect={onSelect}
        onAddBlock={onAddBlock}
        onUpdateBlock={onUpdateBlock}
        onDeleteBlock={onDeleteBlock}
        selectionOrigin="canvas"
      />,
    )
    fireEvent.click(focusBtn)
    // availW = 704, availH = 504 -> k = min(704/900, 504/700) = 504/700 = 0.72
    expect(stageTransform().k).toBeCloseTo(504 / 700, 2)

    // Draft preview is also focusable and auto-centered on external selection
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 800 }}
        blocks={[blockA, blockB]}
        selectedId="draft-1"
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#a3000e'}
        onSelect={onSelect}
        onAddBlock={onAddBlock}
        onUpdateBlock={onUpdateBlock}
        onDeleteBlock={onDeleteBlock}
        autoCenterSelection={true}
        selectionOrigin="external"
        selectionSeq={3}
        draftPreview={{
          points: [
            { x: 200, y: 200 },
            { x: 400, y: 300 },
          ],
          label: 'Text',
        }}
      />,
    )
    expect(focusBtn).not.toBeDisabled()
    fireEvent.click(focusBtn)
    // 200x100 -> k = min(704/200, 504/100) = 3.52
    expect(stageTransform().k).toBeCloseTo(704 / 200, 2)
  })
})
