// @vitest-environment jsdom
/**
 * DEPRECATED: it verifies `TableGridOverlay`, which is not mounted anywhere (see the component's
 * header). The test stays so as not to lose the check, but it accompanies code on its way out: do
 * not extend it.
 *
 * Overlay of the boundaries: selecting a rule is what enables "Reject boundary". A click that
 * bubbled up to the surface would clear it at once, and the button would stay disabled forever —
 * verified on screen as well as here.
 */

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import TableGridOverlay from './TableGridOverlay'

afterEach(() => cleanup())

function renderOverlay() {
  const onMove = vi.fn()
  const onInsert = vi.fn()
  const onDrop = vi.fn()
  render(
    <TableGridOverlay
      cropUrl="/api/blocks/1/crop"
      vlines={[0, 0.25, 0.5, 0.75, 1]}
      hlines={[0, 0.5, 1]}
      rows={2}
      onMove={onMove}
      onInsert={onInsert}
      onDrop={onDrop}
    />,
  )
  return { onMove, onInsert, onDrop }
}

const line = (n: number) => screen.getByLabelText(`Filetto verticale ${n}`)
const reject = () => screen.getByRole('button', { name: 'Rifiuta confine' })

describe('TableGridOverlay', () => {
  it('the click on a rule keeps it selected and enables refusing it', () => {
    const { onDrop } = renderOverlay()
    expect(reject()).toBeDisabled()

    fireEvent.pointerDown(line(2), { pointerId: 1 })
    // The click always follows the pointerdown: it is what used to clear the selection by
    // bubbling up to the surface.
    fireEvent.click(line(2))

    expect(reject()).toBeEnabled()
    fireEvent.click(reject())
    expect(onDrop).toHaveBeenCalledWith('v', 1)
  })

  it('the edges of the content move but cannot be refused', () => {
    const { onDrop } = renderOverlay()
    fireEvent.pointerDown(line(1), { pointerId: 1 })
    fireEvent.click(line(1))
    expect(reject()).toBeDisabled()
    expect(onDrop).not.toHaveBeenCalled()
  })

  it('a click on the void deselects', () => {
    renderOverlay()
    fireEvent.pointerDown(line(2), { pointerId: 1 })
    fireEvent.click(line(2))
    expect(reject()).toBeEnabled()

    fireEvent.click(screen.getByAltText('Ritaglio della tabella sulla pagina'))
    expect(reject()).toBeDisabled()
  })

  it('the arrow moves the selected rule', () => {
    const { onMove } = renderOverlay()
    fireEvent.pointerDown(line(2), { pointerId: 1 })
    fireEvent.click(line(2))
    onMove.mockClear()
    // "Filetto verticale 2" is the boundary at index 1: 0.25 on the crop. An arrow moves it by a
    // thousandth, with Shift by a hundredth.
    fireEvent.keyDown(line(2), { key: 'ArrowRight' })
    expect(onMove).toHaveBeenCalledWith('v', 1, 0.251)
    onMove.mockClear()
    fireEvent.keyDown(line(2), { key: 'ArrowLeft', shiftKey: true })
    expect(onMove).toHaveBeenCalledWith('v', 1, 0.24)
  })
})
