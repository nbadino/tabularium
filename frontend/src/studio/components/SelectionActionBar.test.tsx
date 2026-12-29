// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../../i18n'
import type { LabelDef } from '../../lib/types'
import type { DisplayBlock } from '../types'
import SelectionActionBar from './SelectionActionBar'

beforeEach(() => {
  setLocale('en')
})

afterEach(cleanup)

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
]

const blocks: DisplayBlock[] = [
  {
    id: 'b1',
    serverId: 1,
    label: 'Text',
    kind: 'rect',
    points: [
      { x: 10, y: 10 },
      { x: 90, y: 50 },
    ],
    content: '',
    orderIdx: 0,
    confirmed: false,
  },
  {
    id: 'b2',
    serverId: 2,
    label: 'Text',
    kind: 'rect',
    points: [
      { x: 110, y: 70 },
      { x: 190, y: 110 },
    ],
    content: '',
    orderIdx: 1,
    confirmed: false,
  },
]

describe('SelectionActionBar', () => {
  it('renders directional group-move buttons and cycles the move step (8px -> 20px -> 4px -> 8px)', () => {
    const onMove = vi.fn()

    render(
      <SelectionActionBar
        selectedBlocks={blocks}
        labels={LABELS}
        canMerge={true}
        onMove={onMove}
        onBulkLabel={vi.fn()}
        onBulkConfirmed={vi.fn()}
        onMerge={vi.fn()}
        onDelete={vi.fn()}
        onDeselect={vi.fn()}
      />,
    )

    // Default step is 8px
    const stepBtn = screen.getByRole('button', { name: /Move step: 8px/i })
    expect(stepBtn).toHaveTextContent('8px')

    fireEvent.click(screen.getByRole('button', { name: 'Move selected blocks left' }))
    expect(onMove).toHaveBeenLastCalledWith(-8, 0)
    fireEvent.click(screen.getByRole('button', { name: 'Move selected blocks up' }))
    expect(onMove).toHaveBeenLastCalledWith(0, -8)
    fireEvent.click(screen.getByRole('button', { name: 'Move selected blocks down' }))
    expect(onMove).toHaveBeenLastCalledWith(0, 8)
    fireEvent.click(screen.getByRole('button', { name: 'Move selected blocks right' }))
    expect(onMove).toHaveBeenLastCalledWith(8, 0)

    // Toggle to coarse 20px
    fireEvent.click(stepBtn)
    expect(stepBtn).toHaveTextContent('20px')
    fireEvent.click(screen.getByRole('button', { name: 'Move selected blocks right' }))
    expect(onMove).toHaveBeenLastCalledWith(20, 0)

    // Toggle to fine 4px
    fireEvent.click(stepBtn)
    expect(stepBtn).toHaveTextContent('4px')
    fireEvent.click(screen.getByRole('button', { name: 'Move selected blocks up' }))
    expect(onMove).toHaveBeenLastCalledWith(0, -4)

    // Wrap back to 8px
    fireEvent.click(stepBtn)
    expect(stepBtn).toHaveTextContent('8px')

    // Every toolbar button inherits .btn-sm (>=24x24 CSS px target size)
    for (const btn of screen.getAllByRole('button')) {
      expect(btn).toHaveClass('btn-sm')
    }
  })

  it('omits group-move controls when onMove is not provided and returns null for < 2 blocks', () => {
    const { rerender } = render(
      <SelectionActionBar
        selectedBlocks={blocks}
        labels={LABELS}
        canMerge={false}
        onDeselect={vi.fn()}
      />,
    )
    expect(screen.queryByRole('group', { name: 'Move selected blocks' })).toBeNull()

    rerender(
      <SelectionActionBar
        selectedBlocks={[blocks[0]]}
        labels={LABELS}
        canMerge={false}
        onMove={vi.fn()}
        onDeselect={vi.fn()}
      />,
    )
    expect(screen.queryByTestId('selection-action-bar')).toBeNull()
  })
})
