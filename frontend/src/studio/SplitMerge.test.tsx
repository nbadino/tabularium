// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import type { LabelDef } from '../lib/types'
import ContentPane from './components/ContentPane'
import StudioToolbar from './components/StudioToolbar'
import StudioCanvas from './StudioCanvas'
import type { DisplayBlock } from './types'

const TEXT_LABEL: LabelDef = {
  name: 'Text',
  color: '#4b5d16',
  short: 'TXT',
  prompt_kind: 'text',
  prompt: '',
  origin: 'public',
  builtin: true,
  aliases: [],
  known_models: [],
}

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
  Stage: ({ children }: { children?: React.ReactNode; ref?: React.Ref<unknown> }) => (
    <div data-testid="konva-stage">{children}</div>
  ),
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
  default: ({ selectedIds }: { selectedIds?: string[] }) => (
    <div data-testid="block-layer" data-selected={(selectedIds ?? []).join(',')} />
  ),
}))

beforeEach(() => {
  setLocale('en')
})

afterEach(cleanup)

function makeBlock(id: string, orderIdx: number, label = 'Text', content = ''): DisplayBlock {
  return {
    id,
    serverId: orderIdx * 10,
    label,
    kind: 'rect',
    points: [
      { x: 10, y: orderIdx * 30 },
      { x: 110, y: orderIdx * 30 + 20 },
    ],
    content,
    orderIdx,
    confirmed: false,
  }
}

describe('StudioToolbar split and merge controls', () => {
  const baseToolbarProps = {
    pageId: 1,
    tool: 'select' as const,
    onTool: vi.fn(),
    splitAxis: 'horizontal' as const,
    onSplitAxis: vi.fn(),
    selectedCount: 0,
    canMerge: false,
    selectionHasTable: false,
    onMerge: vi.fn(),
    labels: [TEXT_LABEL],
    activeLabel: 'Text',
    onActiveLabel: vi.fn(),
    peers: [],
    navBusy: false,
    prefillBusy: false,
    transformOpen: false,
    onTransform: vi.fn(),
    onPrefill: vi.fn(),
    onStopPrefill: vi.fn(),
    consensusOn: false,
    onConsensus: vi.fn(),
    showFlow: false,
    onShowFlow: vi.fn(),
    onNewLabel: vi.fn(),
    onSave: vi.fn(),
    canClear: false,
    onClear: vi.fn(),
  }

  it('shows Horizontal/Vertical axis toggle when Split tool is active and enables Merge for 2+ non-table blocks', () => {
    const onSplitAxis = vi.fn()
    const onMerge = vi.fn()
    const { rerender } = render(
      <StudioToolbar {...baseToolbarProps} onSplitAxis={onSplitAxis} onMerge={onMerge} />,
    )

    expect(screen.queryByRole('group', { name: 'Split orientation' })).toBeNull()
    expect(screen.getByRole('button', { name: /Merge/ })).toBeDisabled()

    rerender(
      <StudioToolbar
        {...baseToolbarProps}
        tool="split"
        splitAxis="horizontal"
        onSplitAxis={onSplitAxis}
        selectedCount={2}
        canMerge={true}
        onMerge={onMerge}
      />,
    )

    const axisGroup = screen.getByRole('group', { name: 'Split orientation' })
    expect(axisGroup).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Vertical' }))
    expect(onSplitAxis).toHaveBeenCalledWith('vertical')

    const mergeBtn = screen.getByRole('button', { name: /Merge \(2\)/ })
    expect(mergeBtn).toBeEnabled()
    fireEvent.click(mergeBtn)
    expect(onMerge).toHaveBeenCalledTimes(1)

    // Table in selection disables Merge with explanatory title
    rerender(
      <StudioToolbar
        {...baseToolbarProps}
        selectedCount={2}
        canMerge={false}
        selectionHasTable={true}
        onMerge={onMerge}
      />,
    )
    const disabledMerge = screen.getByRole('button', { name: /Merge \(2\)/ })
    expect(disabledMerge).toBeDisabled()
    expect(disabledMerge.getAttribute('title')).toMatch(/Table/i)
  })
})

describe('StudioCanvas M shortcut and multi-select wiring', () => {
  it('merges on M when canMerge is true and falls back to onToggleOverlays otherwise', () => {
    const onMergeBlocks = vi.fn()
    const onToggleOverlays = vi.fn()
    const blocks = [makeBlock('b1', 1, 'Text', 'A'), makeBlock('b2', 2, 'Text', 'B')]

    const { rerender } = render(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 1400 }}
        blocks={blocks}
        selectedId="b2"
        selectedIds={['b1', 'b2']}
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onDeleteBlock={vi.fn()}
        canMerge={true}
        onMergeBlocks={onMergeBlocks}
        onToggleOverlays={onToggleOverlays}
      />,
    )

    expect(screen.getByTestId('block-layer').getAttribute('data-selected')).toBe('b1,b2')
    fireEvent.keyDown(window, { key: 'm' })
    expect(onMergeBlocks).toHaveBeenCalledTimes(1)
    expect(onToggleOverlays).not.toHaveBeenCalled()

    rerender(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 1400 }}
        blocks={blocks}
        selectedId="b1"
        selectedIds={['b1']}
        tool="select"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onDeleteBlock={vi.fn()}
        canMerge={false}
        onMergeBlocks={onMergeBlocks}
        onToggleOverlays={onToggleOverlays}
      />,
    )

    fireEvent.keyDown(window, { key: 'm' })
    expect(onToggleOverlays).toHaveBeenCalledTimes(1)
  })
})

describe('ContentPane multi-select and keyboard merge parity', () => {
  it('highlights all selectedIds, forwards Ctrl/Shift selection, and exposes Merge via button and keyboard M', () => {
    const onSelect = vi.fn()
    const onMergeBlocks = vi.fn()
    const blocks = [makeBlock('b1', 1, 'Text', 'Alpha'), makeBlock('b2', 2, 'Text', 'Beta')]

    render(
      <ContentPane
        blocks={blocks}
        drafts={[]}
        labels={[TEXT_LABEL]}
        selectedId="b2"
        selectedIds={['b1', 'b2']}
        onSelect={onSelect}
        canMerge={true}
        onMergeBlocks={onMergeBlocks}
        onContent={vi.fn()}
        onLabel={vi.fn()}
        onConfirmed={vi.fn()}
        onDelete={vi.fn()}
        onSaveTable={vi.fn()}
        onDraftContent={vi.fn()}
        onDraftGrid={vi.fn()}
        onSaveDraftGrid={vi.fn()}
        onDraftConfirmed={vi.fn()}
        onDraftReject={vi.fn()}
        working={null}
      />,
    )

    const row1Btn = document.querySelector(
      '#content-row-b1 button[aria-pressed]',
    ) as HTMLButtonElement
    const row2Btn = document.querySelector(
      '#content-row-b2 button[aria-pressed]',
    ) as HTMLButtonElement
    expect(row1Btn.getAttribute('aria-pressed')).toBe('true')
    expect(row2Btn.getAttribute('aria-pressed')).toBe('true')

    fireEvent.click(row2Btn, { ctrlKey: true })
    expect(onSelect).toHaveBeenCalledWith('b2', {
      toggle: true,
      range: false,
      orderedIds: ['b1', 'b2'],
    })

    fireEvent.keyDown(row1Btn, { key: 'm' })
    expect(onMergeBlocks).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: /Merge \(2\)/ }))
    expect(onMergeBlocks).toHaveBeenCalledTimes(2)
  })

  it('splits a selected non-Table block via BlockGeometryControls inside ContentPane and disables split for Table blocks', () => {
    const onSplitBlock = vi.fn(() => true)
    const onSplitAxisChange = vi.fn()
    const textBlock = makeBlock('b1', 1, 'Text', 'Line 1\nLine 2')
    const tableBlock = makeBlock('b2', 2, 'Table', '')

    const { rerender } = render(
      <ContentPane
        blocks={[textBlock, tableBlock]}
        drafts={[]}
        labels={[TEXT_LABEL]}
        selectedId="b1"
        onSelect={vi.fn()}
        onUpdateBlock={vi.fn()}
        splitAxis="horizontal"
        onSplitAxisChange={onSplitAxisChange}
        onSplitBlock={onSplitBlock}
        canvasImageSize={{ w: 1000, h: 1400 }}
        onContent={vi.fn()}
        onLabel={vi.fn()}
        onConfirmed={vi.fn()}
        onDelete={vi.fn()}
        onSaveTable={vi.fn()}
        onDraftContent={vi.fn()}
        onDraftGrid={vi.fn()}
        onSaveDraftGrid={vi.fn()}
        onDraftConfirmed={vi.fn()}
        onDraftReject={vi.fn()}
        working={null}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Vertical' }))
    expect(onSplitAxisChange).toHaveBeenCalledWith('vertical')

    const splitPctInput = screen.getByRole('spinbutton', { name: 'Split (%)' })
    fireEvent.focus(splitPctInput)
    fireEvent.change(splitPctInput, { target: { value: '40' } })
    fireEvent.blur(splitPctInput)
    fireEvent.click(screen.getByRole('button', { name: 'Split' }))
    // b1 has y in [30, 50], span=20, 40% -> 30 + 8 = 38
    expect(onSplitBlock).toHaveBeenCalledWith('b1', 'horizontal', 38)
    expect(screen.getByRole('status')).toHaveTextContent('Block split into two')

    rerender(
      <ContentPane
        blocks={[textBlock, tableBlock]}
        drafts={[]}
        labels={[TEXT_LABEL]}
        selectedId="b2"
        onSelect={vi.fn()}
        onUpdateBlock={vi.fn()}
        splitAxis="horizontal"
        onSplitAxisChange={onSplitAxisChange}
        onSplitBlock={onSplitBlock}
        canvasImageSize={{ w: 1000, h: 1400 }}
        onContent={vi.fn()}
        onLabel={vi.fn()}
        onConfirmed={vi.fn()}
        onDelete={vi.fn()}
        onSaveTable={vi.fn()}
        onDraftContent={vi.fn()}
        onDraftGrid={vi.fn()}
        onSaveDraftGrid={vi.fn()}
        onDraftConfirmed={vi.fn()}
        onDraftReject={vi.fn()}
        working={null}
      />,
    )

    const disabledSplit = screen.getByRole('button', { name: 'Split' })
    expect(disabledSplit).toBeDisabled()
    expect(disabledSplit.getAttribute('title')).toMatch(/Table/i)
  })
})

describe('StudioCanvas keyboard split mode and geometry split controls', () => {
  it('moves the split cut guide with Arrow keys and commits on Enter with status announcements', () => {
    const onSplitBlock = vi.fn(() => true)
    const block: DisplayBlock = {
      id: 'b1',
      serverId: 1,
      label: 'Text',
      kind: 'rect',
      points: [
        { x: 100, y: 100 },
        { x: 300, y: 200 },
      ],
      content: 'Row 1\nRow 2',
      orderIdx: 0,
      confirmed: false,
    }

    render(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 1400 }}
        blocks={[block]}
        selectedId="b1"
        tool="split"
        splitAxis="horizontal"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onDeleteBlock={vi.fn()}
        onSplitBlock={onSplitBlock}
      />,
    )

    const region = screen.getByRole('region', { name: /Scan workspace/i })
    // Midpoint is y=150; Shift+ArrowDown moves by +20 -> y=170 (70%)
    fireEvent.keyDown(region, { key: 'ArrowDown', shiftKey: true })
    expect(screen.getByRole('status')).toHaveTextContent('Split guide at 70%')

    fireEvent.keyDown(region, { key: 'Enter' })
    expect(onSplitBlock).toHaveBeenCalledWith('b1', 'horizontal', 170)
    expect(screen.getByRole('status')).toHaveTextContent('Block split into two')
  })

  it('blocks keyboard split on Table blocks and announces the blocked reason', () => {
    const onSplitBlock = vi.fn(() => true)
    const tableBlock = makeBlock('t1', 1, 'Table', '')

    render(
      <StudioCanvas
        imageUrl="/scan.jpg"
        imageNatural={{ w: 1000, h: 1400 }}
        blocks={[tableBlock]}
        selectedId="t1"
        tool="split"
        splitAxis="horizontal"
        activeLabel="Text"
        showFlow={false}
        colorFor={() => '#4b5d16'}
        onSelect={vi.fn()}
        onAddBlock={vi.fn()}
        onUpdateBlock={vi.fn()}
        onDeleteBlock={vi.fn()}
        onSplitBlock={onSplitBlock}
      />,
    )

    const region = screen.getByRole('region', { name: /Scan workspace/i })
    fireEvent.keyDown(region, { key: 'Enter' })
    expect(onSplitBlock).not.toHaveBeenCalled()
    expect(screen.getByRole('status')).toHaveTextContent(
      'Table blocks cannot be split to preserve their grid',
    )
    expect(screen.getByRole('button', { name: 'Split' })).toBeDisabled()
  })
})
