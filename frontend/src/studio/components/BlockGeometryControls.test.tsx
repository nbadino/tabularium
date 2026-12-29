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
    expect(onUpdateBlock).toHaveBeenLastCalledWith(
      'b1',
      [
        { x: 30, y: 30 },
        { x: 130, y: 90 },
      ],
      { coalesceKey: 'geom:b1:move' },
    )
    expect(onAnnounce).toHaveBeenCalled()

    fireEvent.click(
      screen.getByRole('button', {
        name: /Increase block width|Aumenta larghezza blocco|Augmenter la largeur du bloc/i,
      }),
    )
    expect(onUpdateBlock).toHaveBeenLastCalledWith(
      'b1',
      [
        { x: 20, y: 30 },
        { x: 130, y: 90 },
      ],
      { coalesceKey: 'geom:b1:resize' },
    )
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
    fireEvent.focus(widthInput)
    fireEvent.change(widthInput, { target: { value: '500' } })
    expect(onUpdateBlock).not.toHaveBeenCalled()
    fireEvent.keyDown(widthInput, { key: 'Enter' })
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
    fireEvent.focus(heightInput)
    fireEvent.change(heightInput, { target: { value: '50' } })
    expect(onUpdateBlock).not.toHaveBeenCalled()
    fireEvent.blur(heightInput)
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
    fireEvent.focus(pctInput)
    fireEvent.change(pctInput, { target: { value: '1' } })
    fireEvent.blur(pctInput)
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

  it('displays active-vertex controls, nudges/clamps only the active vertex, and enforces min 3 vertices', () => {
    const onUpdateBlock = vi.fn()
    const onSelectVertex = vi.fn()
    const onAnnounce = vi.fn()
    const quadPoly: DisplayBlock = {
      ...polyBlock,
      points: [
        { x: 10, y: 10 },
        { x: 110, y: 10 },
        { x: 110, y: 110 },
        { x: 10, y: 110 },
      ],
    }

    render(
      <BlockGeometryControls
        block={quadPoly}
        imageNatural={{ w: 200, h: 200 }}
        activeVertexIndex={1}
        step={5}
        onSelectVertex={onSelectVertex}
        onUpdateBlock={onUpdateBlock}
        onAnnounce={onAnnounce}
      />,
    )

    expect(screen.getByText(/2 \/ 4/)).toBeInTheDocument()

    // Nudge active vertex right by 5px.
    fireEvent.click(
      screen.getByRole('button', {
        name: /Nudge vertex right|Sposta vertice a destra|Déplacer le sommet à droite/i,
      }),
    )
    expect(onUpdateBlock).toHaveBeenLastCalledWith(
      'b2',
      [
        { x: 10, y: 10 },
        { x: 115, y: 10 },
        { x: 110, y: 110 },
        { x: 10, y: 110 },
      ],
      { coalesceKey: 'geom:b2:vertex:1' },
    )

    // Numeric X input buffers draft and clamps to image bounds on Enter.
    const vxInput = screen.getByRole('spinbutton', { name: /Vertex X|X vertice|X du sommet/i })
    fireEvent.focus(vxInput)
    fireEvent.change(vxInput, { target: { value: '' } })
    expect(onUpdateBlock).toHaveBeenCalledTimes(1)
    fireEvent.change(vxInput, { target: { value: '999' } })
    expect(onUpdateBlock).toHaveBeenCalledTimes(1)
    fireEvent.keyDown(vxInput, { key: 'Enter' })
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b2', [
      { x: 10, y: 10 },
      { x: 200, y: 10 },
      { x: 110, y: 110 },
      { x: 10, y: 110 },
    ])

    // Add point inserts midpoint after vertex 1 and selects vertex 2.
    fireEvent.click(
      screen.getByRole('button', { name: /Add point|Aggiungi punto|Ajouter un point/i }),
    )
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b2', [
      { x: 10, y: 10 },
      { x: 110, y: 10 },
      { x: 110, y: 60 },
      { x: 110, y: 110 },
      { x: 10, y: 110 },
    ])
    expect(onSelectVertex).toHaveBeenCalledWith(2)

    // Delete point removes vertex 1 when 4 vertices exist.
    const deleteBtn = screen.getByRole('button', {
      name: /Delete point|Elimina punto|Supprimer le point/i,
    })
    expect(deleteBtn).not.toBeDisabled()
    fireEvent.click(deleteBtn)
    expect(onUpdateBlock).toHaveBeenLastCalledWith('b2', [
      { x: 10, y: 10 },
      { x: 110, y: 110 },
      { x: 10, y: 110 },
    ])

    // With only 3 vertices, Delete point is disabled.
    cleanup()
    render(
      <BlockGeometryControls
        block={polyBlock}
        imageNatural={{ w: 200, h: 200 }}
        activeVertexIndex={0}
        onUpdateBlock={onUpdateBlock}
      />,
    )
    expect(
      screen.getByRole('button', { name: /Delete point|Elimina punto|Supprimer le point/i }),
    ).toBeDisabled()
  })

  it('enters vertex mode from Edit vertices, wraps Previous/Next vertex, and exits via Done', () => {
    const onSelectVertex = vi.fn()
    const onAnnounce = vi.fn()

    // Hidden for rectangles and when onSelectVertex is omitted (e.g., ContentPane inline mode)
    const { rerender } = render(
      <BlockGeometryControls
        block={rectBlock}
        imageNatural={{ w: 200, h: 200 }}
        onSelectVertex={onSelectVertex}
        onUpdateBlock={vi.fn()}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Edit vertices' })).toBeNull()

    rerender(
      <BlockGeometryControls
        block={polyBlock}
        imageNatural={{ w: 200, h: 200 }}
        onUpdateBlock={vi.fn()}
      />,
    )
    expect(screen.queryByRole('button', { name: 'Edit vertices' })).toBeNull()

    // Shown for polygons when onSelectVertex is provided and activeVertexIndex is null
    rerender(
      <BlockGeometryControls
        block={polyBlock}
        imageNatural={{ w: 200, h: 200 }}
        activeVertexIndex={null}
        onSelectVertex={onSelectVertex}
        onUpdateBlock={vi.fn()}
        onAnnounce={onAnnounce}
      />,
    )
    const editBtn = screen.getByRole('button', { name: 'Edit vertices' })
    expect(editBtn).toHaveClass('btn-sm')
    fireEvent.click(editBtn)
    expect(onSelectVertex).toHaveBeenLastCalledWith(0)
    expect(onAnnounce).toHaveBeenLastCalledWith('Vertex 1 of 3 selected at X 10, Y 10')

    // In vertex mode at index 0: Previous wraps to 2, Next advances to 1, Done exits to null
    rerender(
      <BlockGeometryControls
        block={polyBlock}
        imageNatural={{ w: 200, h: 200 }}
        activeVertexIndex={0}
        onSelectVertex={onSelectVertex}
        onUpdateBlock={vi.fn()}
        onAnnounce={onAnnounce}
      />,
    )
    for (const btn of screen.getAllByRole('button')) {
      expect(btn).toHaveClass('btn-sm')
    }

    fireEvent.click(screen.getByRole('button', { name: 'Previous vertex' }))
    expect(onSelectVertex).toHaveBeenLastCalledWith(2)
    expect(onAnnounce).toHaveBeenLastCalledWith('Vertex 3 of 3 selected at X 60, Y 110')

    fireEvent.click(screen.getByRole('button', { name: 'Next vertex' }))
    expect(onSelectVertex).toHaveBeenLastCalledWith(1)
    expect(onAnnounce).toHaveBeenLastCalledWith('Vertex 2 of 3 selected at X 110, Y 10')

    fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(onSelectVertex).toHaveBeenLastCalledWith(null)
    expect(onAnnounce).toHaveBeenLastCalledWith('Exited vertex editing')
  })

  it('preserves exact relative polygon vertex ratios when clearing and retyping W or H, and reverts on Escape', () => {
    const onUpdateBlock = vi.fn()
    // Asymmetric triangle: width 120 (10..130), apex at 25% of width (x = 40).
    const asymPoly: DisplayBlock = {
      ...polyBlock,
      id: 'p-asym',
      points: [
        { x: 10, y: 20 },
        { x: 130, y: 20 },
        { x: 40, y: 120 },
      ],
    }

    render(
      <BlockGeometryControls
        block={asymPoly}
        imageNatural={{ w: 400, h: 400 }}
        onUpdateBlock={onUpdateBlock}
      />,
    )

    const widthInput = screen.getByRole('spinbutton', { name: 'Width' })
    expect(widthInput).toHaveValue(120)

    // Clearing W must not collapse the polygon to 3px or call onUpdateBlock.
    fireEvent.focus(widthInput)
    fireEvent.change(widthInput, { target: { value: '' } })
    expect(widthInput).toHaveValue(null)
    expect(onUpdateBlock).not.toHaveBeenCalled()

    // Retyping 240 and pressing Enter doubles width cleanly while preserving the 25% apex ratio.
    fireEvent.change(widthInput, { target: { value: '240' } })
    expect(onUpdateBlock).not.toHaveBeenCalled()
    fireEvent.keyDown(widthInput, { key: 'Enter' })
    expect(onUpdateBlock).toHaveBeenCalledTimes(1)
    expect(onUpdateBlock).toHaveBeenLastCalledWith('p-asym', [
      { x: 10, y: 20 },
      { x: 250, y: 20 },
      { x: 70, y: 120 },
    ])

    // Escape on Y reverts to committed value without calling onUpdateBlock again.
    onUpdateBlock.mockClear()
    const yInput = screen.getByRole('spinbutton', { name: 'Y' })
    yInput.focus()
    fireEvent.change(yInput, { target: { value: '180' } })
    fireEvent.keyDown(yInput, { key: 'Escape' })
    expect(yInput).toHaveValue(20)
    expect(onUpdateBlock).not.toHaveBeenCalled()
  })
})
