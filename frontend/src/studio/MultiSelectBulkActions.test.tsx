// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import type React from 'react'
import { useImperativeHandle } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { LiveAnnouncer } from '../app/LiveAnnouncer'
import { setLocale } from '../i18n'
import type { LabelDef, PageItem } from '../lib/types'
import { DeleteToast } from './components/CanvasNotices'
import ContentPane from './components/ContentPane'
import StudioCanvas from './StudioCanvas'
import type { DisplayBlock } from './types'
import { useTableGrids } from './useTableGrids'

const mockApiGet = vi.fn()
const mockApiPost = vi.fn()
const mockApiPut = vi.fn()

vi.mock('../lib/api', () => ({
  apiGet: (...args: unknown[]) => mockApiGet(...args),
  apiPost: (...args: unknown[]) => mockApiPost(...args),
  apiPut: (...args: unknown[]) => mockApiPut(...args),
}))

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

// Track mock Konva nodes so we can verify synchronized group drag movements and resets.
interface MockKonvaNode {
  id: string
  _x: number
  _y: number
  _opacity: number
  x: (v?: number) => number
  y: (v?: number) => number
  position: (p?: { x: number; y: number }) => { x: number; y: number }
  opacity: (v?: number) => number
  getLayer: () => { batchDraw: ReturnType<typeof vi.fn> }
}

const mockLayerDraw = vi.fn()
const mockNodes = new Map<string, MockKonvaNode>()

function makeMockNode(id: string, x: number, y: number): MockKonvaNode {
  const node: MockKonvaNode = {
    id,
    _x: x,
    _y: y,
    _opacity: 1,
    x(v?: number) {
      if (v !== undefined) this._x = v
      return this._x
    },
    y(v?: number) {
      if (v !== undefined) this._y = v
      return this._y
    },
    position(p?: { x: number; y: number }) {
      if (p) {
        this._x = p.x
        this._y = p.y
      }
      return { x: this._x, y: this._y }
    },
    opacity(v?: number) {
      if (v !== undefined) this._opacity = v
      return this._opacity
    },
    getLayer: () => ({ batchDraw: mockLayerDraw }),
  }
  mockNodes.set(id, node)
  return node
}

let capturedBlockLayerProps: {
  onDragStart?: (id: string) => void
  onDragMove?: (id: string) => void
  onDragEnd?: (id: string, kind: 'rect' | 'polygon') => void
} = {}

vi.mock('react-konva', () => ({
  Stage: ({ children, ref }: { children?: React.ReactNode; ref?: React.Ref<unknown> }) => {
    useImperativeHandle(ref, () => ({
      findOne: (selector: string) => mockNodes.get(selector.replace(/^#/, '')) ?? null,
      container: () => ({ style: { cursor: '' } }),
      getPointerPosition: () => null,
    }))
    return <div data-testid="konva-stage">{children}</div>
  },
  Layer: ({ children }: { children?: React.ReactNode; ref?: React.Ref<unknown> }) => (
    <div>{children}</div>
  ),
  Image: () => null,
  Rect: () => null,
  Line: () => null,
  Group: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Label: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  Tag: () => null,
  Text: () => null,
}))

vi.mock('./components/BlockLayer', () => ({
  default: (props: {
    selectedIds?: string[]
    onDragStart?: (id: string) => void
    onDragMove?: (id: string) => void
    onDragEnd?: (id: string, kind: 'rect' | 'polygon') => void
  }) => {
    capturedBlockLayerProps = props
    return <div data-testid="block-layer" data-selected={(props.selectedIds ?? []).join(',')} />
  },
}))

const LABELS: LabelDef[] = [
  {
    name: 'Text',
    color: '#4b5d16',
    short: 'TXT',
    prompt_kind: 'text',
    prompt: '',
    origin: 'public',
    builtin: true,
    aliases: [],
    known_models: [],
  },
  {
    name: 'Header',
    color: '#5c4033',
    short: 'HDR',
    prompt_kind: 'text',
    prompt: '',
    origin: 'public',
    builtin: true,
    aliases: [],
    known_models: [],
  },
  {
    name: 'Table',
    color: '#1f6b5e',
    short: 'TBL',
    prompt_kind: 'table',
    prompt: '',
    origin: 'public',
    builtin: true,
    aliases: [],
    known_models: [],
  },
]

function makeBlock(
  id: string,
  orderIdx: number,
  label = 'Text',
  x = 20,
  y = 20,
  confirmed = false,
): DisplayBlock {
  return {
    id,
    serverId: orderIdx * 10,
    label,
    kind: 'rect',
    points: [
      { x, y },
      { x: x + 80, y: y + 40 },
    ],
    content: `Block ${id}`,
    orderIdx,
    confirmed,
  }
}

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 1100,
  })
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get: () => 700,
  })
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
})

beforeEach(() => {
  setLocale('en')
  mockNodes.clear()
  mockLayerDraw.mockReset()
  capturedBlockLayerProps = {}
  mockApiGet.mockReset()
  mockApiPost.mockReset()
  mockApiPut.mockReset()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

describe('StudioCanvas floating SelectionActionBar & multi-select keyboard/drag', () => {
  it('renders SelectionActionBar for 2+ selected blocks, hides Merge for Table, and announces bulk actions', () => {
    const onSelect = vi.fn()
    const onBulkLabel = vi.fn()
    const onBulkConfirmed = vi.fn()
    const onMergeBlocks = vi.fn()
    const onDeleteBlocks = vi.fn()
    const blocks = [
      makeBlock('b1', 1, 'Text', 10, 10, false),
      makeBlock('b2', 2, 'Text', 10, 70, false),
      makeBlock('b3', 3, 'Table', 10, 130, true),
    ]

    const { rerender } = render(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 1400 }}
        blocks={blocks}
        selectedId="b1"
        selectedIds={['b1']}
        tool="select"
        labels={LABELS}
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={onSelect}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onDeleteBlock={vi.fn()}
        onDeleteBlocks={onDeleteBlocks}
        onBulkLabel={onBulkLabel}
        onBulkConfirmed={onBulkConfirmed}
        canMerge={false}
        onMergeBlocks={onMergeBlocks}
      />,
    )

    // Hidden for single selection
    expect(screen.queryByTestId('selection-action-bar')).toBeNull()

    // Shown for 2 non-table blocks (includes Merge)
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 1400 }}
        blocks={blocks}
        selectedId="b2"
        selectedIds={['b1', 'b2']}
        tool="select"
        labels={LABELS}
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={onSelect}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onDeleteBlock={vi.fn()}
        onDeleteBlocks={onDeleteBlocks}
        onBulkLabel={onBulkLabel}
        onBulkConfirmed={onBulkConfirmed}
        canMerge={true}
        onMergeBlocks={onMergeBlocks}
      />,
    )

    const bar = screen.getByTestId('selection-action-bar')
    expect(bar).toHaveTextContent('2 selected')
    expect(screen.getByRole('button', { name: 'Merge' })).toBeEnabled()

    // Bulk class change via Select
    const classTrigger = screen.getByRole('combobox', { name: 'Change class for selected blocks' })
    fireEvent.click(classTrigger)
    fireEvent.click(screen.getByRole('option', { name: 'Header' }))
    expect(onBulkLabel).toHaveBeenCalledWith(['b1', 'b2'], 'Header')
    expect(screen.getByRole('status').textContent).toContain('Changed class to Header for 2 blocks')

    // Bulk confirm
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onBulkConfirmed).toHaveBeenCalledWith(['b1', 'b2'], true)
    expect(screen.getByRole('status').textContent).toContain('Confirmed 2 blocks')

    // Bulk delete & deselect
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2 selected blocks' }))
    expect(onDeleteBlocks).toHaveBeenCalledWith(['b1', 'b2'])
    fireEvent.click(screen.getByRole('button', { name: 'Deselect' }))
    expect(onSelect).toHaveBeenCalledWith(null)

    // When a Table is part of selection, Merge is hidden
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 1400 }}
        blocks={blocks}
        selectedId="b3"
        selectedIds={['b1', 'b3']}
        tool="select"
        labels={LABELS}
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={onSelect}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onDeleteBlock={vi.fn()}
        onDeleteBlocks={onDeleteBlocks}
        onBulkLabel={onBulkLabel}
        onBulkConfirmed={onBulkConfirmed}
        canMerge={false}
        onMergeBlocks={onMergeBlocks}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Merge' })).toBeNull()
  })

  it('applies Delete (not Backspace) and union-clamped arrow nudges to all selectedIds', () => {
    const onDeleteBlocks = vi.fn()
    const onDeleteBlock = vi.fn()
    const onMoveBlocks = vi.fn()
    // Image bounds 200x200; b1 at x=10..90, b2 at x=110..190 (union max +dx is +10)
    const blocks = [makeBlock('b1', 1, 'Text', 10, 10), makeBlock('b2', 2, 'Text', 110, 70)]

    const { container } = render(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 200, h: 200 }}
        blocks={blocks}
        selectedId="b2"
        selectedIds={['b1', 'b2']}
        tool="select"
        labels={LABELS}
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onMoveBlocks={onMoveBlocks}
        onDeleteBlock={onDeleteBlock}
        onDeleteBlocks={onDeleteBlocks}
      />,
    )

    const lighttable = container.querySelector('.lighttable') as HTMLElement

    // Shift+ArrowRight requests +20, clamped to +10 by union bbox right edge (190 -> 200)
    fireEvent.keyDown(lighttable, { key: 'ArrowRight', shiftKey: true })
    expect(onMoveBlocks).toHaveBeenLastCalledWith(['b1', 'b2'], 10, 0)
    expect(screen.getByRole('status').textContent).toContain('Moved 2 blocks')

    // Alt+Arrow is ignored for multi-select (no proportional resize)
    onMoveBlocks.mockClear()
    fireEvent.keyDown(lighttable, { key: 'ArrowRight', altKey: true })
    expect(onMoveBlocks).not.toHaveBeenCalled()

    // Backspace never deletes
    fireEvent.keyDown(window, { key: 'Backspace' })
    expect(onDeleteBlocks).not.toHaveBeenCalled()
    expect(onDeleteBlock).not.toHaveBeenCalled()

    // Delete deletes all selected blocks
    fireEvent.keyDown(window, { key: 'Delete' })
    expect(onDeleteBlocks).toHaveBeenCalledWith(['b1', 'b2'])
  })

  it('moves multi-selected blocks via single-pointer SelectionActionBar buttons with union clamping and polite announcement', () => {
    const onMoveBlocks = vi.fn()
    const onUpdateBlock = vi.fn()
    // Image bounds 200x200; b1 at x=10..90, b2 at x=110..190 (union max +dx is +10)
    const blocks = [makeBlock('b1', 1, 'Text', 10, 10), makeBlock('b2', 2, 'Text', 110, 70)]

    const { rerender } = render(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 200, h: 200 }}
        blocks={blocks}
        selectedId="b2"
        selectedIds={['b1', 'b2']}
        tool="select"
        labels={LABELS}
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={onUpdateBlock}
        onMoveBlocks={onMoveBlocks}
        onDeleteBlock={vi.fn()}
      />,
    )

    // Toggle step from 8px -> 20px, then click Move right -> clamped to +10
    fireEvent.click(screen.getByRole('button', { name: /Move step: 8px/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Move selected blocks right' }))
    expect(onMoveBlocks).toHaveBeenLastCalledWith(['b1', 'b2'], 10, 0)
    expect(screen.getByRole('status').textContent).toContain('Moved 2 blocks by 10, 0')

    // Fallback to onUpdateBlock when onMoveBlocks is omitted
    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 200, h: 200 }}
        blocks={blocks}
        selectedId="b2"
        selectedIds={['b1', 'b2']}
        tool="select"
        labels={LABELS}
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={onUpdateBlock}
        onDeleteBlock={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Move selected blocks down' }))
    expect(onUpdateBlock).toHaveBeenCalledWith('b1', [
      { x: 10, y: 30 },
      { x: 90, y: 70 },
    ])
    expect(onUpdateBlock).toHaveBeenCalledWith('b2', [
      { x: 110, y: 90 },
      { x: 190, y: 130 },
    ])
    expect(screen.getByRole('status').textContent).toContain('Moved 2 blocks by 0, 20')
  })

  it('synchronizes sibling Konva nodes during group drag and commits one union-clamped move', () => {
    const onMoveBlocks = vi.fn()
    const blocks = [makeBlock('b1', 1, 'Text', 10, 10), makeBlock('b2', 2, 'Text', 110, 70)]

    const n1 = makeMockNode('b1', 10, 10)
    const n2 = makeMockNode('b2', 110, 70)
    const t1 = makeMockNode('tag-b1', 10, 0)
    const t2 = makeMockNode('tag-b2', 110, 60)

    render(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 200, h: 200 }}
        blocks={blocks}
        selectedId="b2"
        selectedIds={['b1', 'b2']}
        tool="select"
        labels={LABELS}
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onMoveBlocks={onMoveBlocks}
        onDeleteBlock={vi.fn()}
      />,
    )

    // Drag b1 by (+40, +25) -> union right edge is 190 so dx clamps to +10, dy stays +25
    act(() => {
      capturedBlockLayerProps.onDragStart?.('b1')
    })
    expect(n2._opacity).toBe(0.5)

    n1.position({ x: 50, y: 35 })
    act(() => {
      capturedBlockLayerProps.onDragMove?.('b1')
    })
    // Both nodes and tags moved together by clamped (+10, +25)
    expect(n1.position()).toEqual({ x: 20, y: 35 })
    expect(n2.position()).toEqual({ x: 120, y: 95 })
    expect(t1.position()).toEqual({ x: 20, y: 25 })
    expect(t2.position()).toEqual({ x: 120, y: 85 })

    act(() => {
      capturedBlockLayerProps.onDragEnd?.('b1', 'rect')
    })
    // Nodes reset to starts before state re-render, and onMoveBlocks receives exact clamped delta
    expect(n1.position()).toEqual({ x: 10, y: 10 })
    expect(n2.position()).toEqual({ x: 110, y: 70 })
    expect(n2._opacity).toBe(1)
    expect(onMoveBlocks).toHaveBeenCalledWith(['b1', 'b2'], 10, 25)
  })
})

describe('ContentPane bulk actions bar and multi-select Delete key', () => {
  it('mirrors bulk Class, Confirm, Merge, and Delete controls and deletes all selectedIds on Delete key', () => {
    const onBulkLabel = vi.fn()
    const onBulkConfirmed = vi.fn()
    const onDeleteBlocks = vi.fn()
    const onMergeBlocks = vi.fn()
    const blocks = [
      makeBlock('b1', 1, 'Text', 10, 10, false),
      makeBlock('b2', 2, 'Header', 10, 70, false),
    ]

    render(
      <LiveAnnouncer>
        <ContentPane
          blocks={blocks}
          drafts={[]}
          labels={LABELS}
          selectedId="b2"
          selectedIds={['b1', 'b2']}
          onSelect={vi.fn()}
          canMerge={true}
          onMergeBlocks={onMergeBlocks}
          onContent={vi.fn()}
          onLabel={vi.fn()}
          onBulkLabel={onBulkLabel}
          onConfirmed={vi.fn()}
          onBulkConfirmed={onBulkConfirmed}
          onDelete={vi.fn()}
          onDeleteBlocks={onDeleteBlocks}
          onSaveTable={vi.fn()}
          onDraftContent={vi.fn()}
          onDraftGrid={vi.fn()}
          onSaveDraftGrid={vi.fn()}
          onDraftConfirmed={vi.fn()}
          onDraftReject={vi.fn()}
          working={null}
        />
      </LiveAnnouncer>,
    )

    const bulkBar = screen.getByTestId('content-bulk-bar')
    expect(bulkBar).toHaveTextContent('2 selected')

    // Bulk class change
    fireEvent.click(
      within(bulkBar).getByRole('combobox', { name: 'Change class for selected blocks' }),
    )
    const bulkListbox = screen.getByRole('listbox', { name: 'Change class for selected blocks' })
    fireEvent.click(within(bulkListbox).getByRole('option', { name: 'Header' }))
    expect(onBulkLabel).toHaveBeenCalledWith(['b1', 'b2'], 'Header')

    // Bulk confirm
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onBulkConfirmed).toHaveBeenCalledWith(['b1', 'b2'], true)

    // Bulk delete button
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2 selected blocks' }))
    expect(onDeleteBlocks).toHaveBeenCalledWith(['b1', 'b2'])

    // Keyboard Delete on a selected row's order button deletes all selected blocks
    onDeleteBlocks.mockClear()
    const row1Btn = document.querySelector(
      '#content-row-b1 button[aria-pressed]',
    ) as HTMLButtonElement
    fireEvent.keyDown(row1Btn, { key: 'Delete' })
    expect(onDeleteBlocks).toHaveBeenCalledWith(['b1', 'b2'])

    // LiveAnnouncer received polite announcement
    const politeRegion = document.querySelector('[data-live-announcer="polite"]')
    expect(politeRegion?.textContent).toContain('Confirmed 2 blocks')
  })
})

describe('useTableGrids.moveBoxes', () => {
  it('triggers table grid re-detection for every moved Table block after a group move', async () => {
    vi.useFakeTimers()
    const table1 = makeBlock('t1', 1, 'Table', 10, 10)
    const table2 = makeBlock('t2', 2, 'Table', 10, 100)
    const text1 = makeBlock('x1', 3, 'Text', 10, 200)
    const translateBlocks = vi.fn(() => ({ dx: 12, dy: 8, movedIds: ['t1', 't2', 'x1'] }))
    const syncRevision = vi.fn()
    const flush = vi.fn().mockResolvedValue(undefined)
    const bumpTable = vi.fn()

    mockApiGet.mockResolvedValue({ grid: { rows: 1, cols: 1, cells: [] } })
    mockApiPost.mockResolvedValue({ grid: { rows: 2, cols: 2, cells: [] }, ocr: { engine: 'ocr' } })
    mockApiPut.mockResolvedValue({ annotation_revision: 5 })

    const pageItem = { id: 1 } as PageItem
    const { result } = renderHook(() =>
      useTableGrids({
        page: pageItem,
        blocks: {
          ann: {
            blocks: [table1, table2, text1],
            translateBlocks,
            syncRevision,
          },
          flush,
          bumpTable,
        } as unknown as Parameters<typeof useTableGrids>[0]['blocks'],
        remote: { expectOwnRevision: vi.fn() },
        engines: {
          model: { available: false },
          ocr: { available: true },
        } as unknown as Parameters<typeof useTableGrids>[0]['engines'],
        onSaved: vi.fn(),
      }),
    )

    act(() => {
      result.current.moveBoxes(['t1', 't2', 'x1'], 12, 8, { w: 1000, h: 1000 })
    })
    expect(translateBlocks).toHaveBeenCalledWith(['t1', 't2', 'x1'], 12, 8, { w: 1000, h: 1000 })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000)
    })

    expect(mockApiPost).toHaveBeenCalledWith(`/blocks/${table1.serverId}/table/detect`, {
      fill: 'ocr',
    })
    expect(mockApiPost).toHaveBeenCalledWith(`/blocks/${table2.serverId}/table/detect`, {
      fill: 'ocr',
    })
    expect(mockApiPost).toHaveBeenCalledTimes(2)
  })
})

describe('DeleteToast bulk deletion message', () => {
  it('displays and announces bulk deleted count when count > 1', () => {
    render(
      <LiveAnnouncer>
        <DeleteToast label="Layers" count={3} onUndo={vi.fn()} onDismiss={vi.fn()} />
      </LiveAnnouncer>,
    )
    expect(screen.getAllByText(/Deleted 3 blocks/i).length).toBeGreaterThanOrEqual(2)
    const politeRegion = document.querySelector('[data-live-announcer="polite"]')
    expect(politeRegion).toHaveTextContent(/Deleted 3 blocks/i)
  })
})
