// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../../i18n'
import type { DisplayBlock } from '../types'
import BlockGeometryControls from './BlockGeometryControls'

beforeEach(() => {
  setLocale('en')
})

afterEach(cleanup)

const rectBlock: DisplayBlock = {
  id: 'b1',
  serverId: 1,
  label: 'Text',
  kind: 'rect',
  points: [
    { x: 20, y: 30 },
    { x: 120, y: 90 },
  ],
  content: '',
  orderIdx: 0,
  confirmed: false,
}

const polyBlock: DisplayBlock = {
  id: 'b2',
  serverId: 2,
  label: 'Text',
  kind: 'polygon',
  points: [
    { x: 10, y: 10 },
    { x: 110, y: 10 },
    { x: 60, y: 110 },
  ],
  content: '',
  orderIdx: 1,
  confirmed: false,
}

describe('BlockGeometryControls', () => {
  it('moves and resizes a rectangle via single-pointer stepper buttons within image bounds', () => {
    const onUpdateBlock = vi.fn()
    const onAnnounce = vi.fn()

    render(
      <BlockGeometryControls
        block={rectBlock}
        imageNatural={{ w: 200, h: 200 }}
        step={10}
        onUpdateBlock={onUpdateBlock}
        onAnnounce={onAnnounce}
      />,
    )

    fireEvent.click(
      screen.getByRole('button', {
        name: /Move block right|Sposta blocco a destra|Déplacer le bloc à droite/i,
      }),
    )
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b1', [
      { x: 30, y: 30 },
      { x: 130, y: 90 },
    ])
    expect(onAnnounce).toHaveBeenCalled()

    fireEvent.click(
      screen.getByRole('button', {
        name: /Increase block width|Aumenta larghezza blocco|Augmenter la largeur du bloc/i,
      }),
    )
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b1', [
      { x: 20, y: 30 },
      { x: 130, y: 90 },
    ])
  })

  it('clamps numeric x, y, width, and height inputs for both rectangles and polygons', () => {
    const onUpdateBlock = vi.fn()

    render(
      <BlockGeometryControls
        block={rectBlock}
        imageNatural={{ w: 200, h: 150 }}
        onUpdateBlock={onUpdateBlock}
      />,
    )

    const widthInput = screen.getByRole('spinbutton', { name: /Width|Larghezza|Largeur/i })
    fireEvent.change(widthInput, { target: { value: '500' } })
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b1', [
      { x: 20, y: 30 },
      { x: 200, y: 90 },
    ])

    cleanup()
    onUpdateBlock.mockClear()

    render(
      <BlockGeometryControls
        block={polyBlock}
        imageNatural={{ w: 200, h: 200 }}
        onUpdateBlock={onUpdateBlock}
      />,
    )

    const heightInput = screen.getByRole('spinbutton', { name: /Height|Altezza|Hauteur/i })
    fireEvent.change(heightInput, { target: { value: '50' } })
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b2', [
      { x: 10, y: 10 },
      { x: 110, y: 10 },
      { x: 60, y: 60 },
    ])
  })

  it('splits a non-Table block along the selected axis with percentage clamped to MIN_SIZE', () => {
    const onSplitBlock = vi.fn(() => true)
    const onSplitAxisChange = vi.fn()
    const onAnnounce = vi.fn()

    const { rerender } = render(
      <BlockGeometryControls
        block={rectBlock}
        imageNatural={{ w: 200, h: 200 }}
        onUpdateBlock={vi.fn()}
        onAnnounce={onAnnounce}
        splitAxis="horizontal"
        onSplitAxisChange={onSplitAxisChange}
        onSplitBlock={onSplitBlock}
      />,
    )

    // Default 50% on rectBlock (y: 30..90, h: 60) -> cutCoord = 60
    fireEvent.click(screen.getByRole('button', { name: 'Split' }))
    expect(onSplitBlock).toHaveBeenLastCalledWith('b1', 'horizontal', 60)
    expect(onAnnounce).toHaveBeenLastCalledWith('Block split into two')

    // Switch axis to vertical and test MIN_SIZE clamping at 1% (x: 20..120, w: 100 -> raw 21, clamped to 20+3=23)
    fireEvent.click(screen.getByRole('button', { name: 'Vertical' }))
    expect(onSplitAxisChange).toHaveBeenCalledWith('vertical')

    rerender(
      <BlockGeometryControls
        block={rectBlock}
        imageNatural={{ w: 200, h: 200 }}
        onUpdateBlock={vi.fn()}
        onAnnounce={onAnnounce}
        splitAxis="vertical"
        onSplitAxisChange={onSplitAxisChange}
        onSplitBlock={onSplitBlock}
      />,
    )

    const pctInput = screen.getByRole('spinbutton', { name: 'Split (%)' })
    fireEvent.change(pctInput, { target: { value: '1' } })
    fireEvent.click(screen.getByRole('button', { name: 'Split' }))
    expect(onSplitBlock).toHaveBeenLastCalledWith('b1', 'vertical', 23)
  })

  it('disables split controls and exposes the blocked reason for Table blocks', () => {
    const onSplitBlock = vi.fn(() => true)
    const tableBlock: DisplayBlock = { ...rectBlock, id: 't1', label: 'Table' }

    render(
      <BlockGeometryControls
        block={tableBlock}
        imageNatural={{ w: 200, h: 200 }}
        onUpdateBlock={vi.fn()}
        splitAxis="horizontal"
        onSplitBlock={onSplitBlock}
      />,
    )

    const splitBtn = screen.getByRole('button', { name: 'Split' })
    expect(splitBtn).toBeDisabled()
    expect(splitBtn).toHaveAccessibleDescription(
      'Table blocks cannot be split to preserve their grid',
    )
    expect(screen.getByRole('button', { name: 'Horizontal' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Vertical' })).toBeDisabled()
    expect(screen.getByRole('spinbutton', { name: 'Split (%)' })).toBeDisabled()
  })
})
