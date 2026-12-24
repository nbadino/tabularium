// @vitest-environment jsdom
/**
 * Test of the P0 risk reported by the review: the prefill must no longer be able to delete
 * existing work with a single click. The dialog shows the counts, distinguishes the three modes
 * and passes the choice to the action.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import '@testing-library/jest-dom/vitest'
import PrefillDialog from './PrefillDialog'
import type { PrefillPageSummary } from '../prefill'

afterEach(() => cleanup())

function renderDialog(summary: PrefillPageSummary, onRun = vi.fn(), onClose = vi.fn()) {
  render(
    <PrefillDialog summary={summary} busy={false} onRun={onRun} onClose={onClose} />,
  )
  return { onRun, onClose }
}

describe('PrefillDialog', () => {
  it('page with drafts: proposes "Replace the drafts" and shows the counts', () => {
    renderDialog({ blocks: 6, drafts: 3, tables: 1 })
    const drafts = screen.getByRole('radio', { name: /Sostituisci le bozze/ })
    expect(drafts).toBeChecked()
    expect(screen.getByText(/6 blocchi sulla pagina/)).toBeTruthy()
    expect(screen.getByText(/3 di questi sono bozze/)).toBeTruthy()
  })

  it('page with human work only: the default is "Add", not the deletion', () => {
    renderDialog({ blocks: 4, drafts: 0, tables: 1 })
    expect(screen.getByRole('radio', { name: /Aggiungi/ })).toBeChecked()
  })

  it('"Replace everything" also declares the destruction of the grids', () => {
    renderDialog({ blocks: 5, drafts: 2, tables: 2 })
    fireEvent.click(screen.getByRole('radio', { name: /Sostituisci tutto/ }))
    // 5 blocks removed, 2 table grids with them.
    expect(screen.getByText(/rimuoverà 5 blocchi/)).toBeTruthy()
    expect(screen.getByText(/griglie di 2 tabelle/)).toBeTruthy()
    // And it warns that it touches human work.
    expect(screen.getByText(/Attenzione/)).toBeTruthy()
  })

  it('"Add" does not promise to remove anything', () => {
    renderDialog({ blocks: 5, drafts: 2, tables: 1 })
    fireEvent.click(screen.getByRole('radio', { name: /Aggiungi/ }))
    // The replacement plan is not shown: merge does not delete.
    expect(screen.queryByText(/rimuoverà/)).toBeNull()
  })

  it('confirm passes on the chosen mode', () => {
    const { onRun } = renderDialog({ blocks: 5, drafts: 2, tables: 1 })
    fireEvent.click(screen.getByRole('radio', { name: /Sostituisci tutto/ }))
    fireEvent.click(screen.getByRole('button', { name: /Riconosci pagina/ }))
    expect(onRun).toHaveBeenCalledWith('replace_all')
  })

  it('cancel closes without running anything', () => {
    const { onClose, onRun } = renderDialog({ blocks: 5, drafts: 2, tables: 1 })
    fireEvent.click(screen.getByRole('button', { name: /Annulla/ }))
    expect(onClose).toHaveBeenCalled()
    expect(onRun).not.toHaveBeenCalled()
  })
})
