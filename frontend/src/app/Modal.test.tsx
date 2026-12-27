// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Menu, Modal } from './ui'

afterEach(cleanup)

it('filling in keeps the focus and Escape uses the current state', () => {
  function Form() {
    const [open, setOpen] = useState(false)
    const [name, setName] = useState('')
    const [closedValue, setClosedValue] = useState('')
    return (
      <>
        <button type="button" onClick={() => setOpen(true)}>
          Apri
        </button>
        <output>{closedValue}</output>
        {open && (
          <Modal
            title="Progetto"
            onClose={() => {
              setClosedValue(name)
              setOpen(false)
            }}
          >
            <label>
              Nome
              <input data-autofocus value={name} onChange={(e) => setName(e.target.value)} />
            </label>
          </Modal>
        )}
      </>
    )
  }
  render(<Form />)
  const opener = screen.getByRole('button', { name: 'Apri' })
  opener.focus()
  fireEvent.click(opener)
  const input = screen.getByRole('textbox', { name: 'Nome' })
  expect(input).toHaveFocus()
  fireEvent.change(input, { target: { value: 'Archivio 1904' } })
  expect(input).toHaveFocus()
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.getByRole('status')).toHaveTextContent('Archivio 1904')
  expect(opener).toHaveFocus()
})

it('an Escape already consumed by the nested editor does not close the modal', () => {
  render(
    <Modal title="Tabella" onClose={() => {}}>
      <input data-autofocus aria-label="Cella" onKeyDown={(event) => event.preventDefault()} />
    </Modal>,
  )
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Cella' }), { key: 'Escape' })
  expect(screen.getByRole('dialog', { name: 'Tabella' })).toBeInTheDocument()
})

it('an explicit editor ignores Esc and the click on the backdrop', () => {
  const onClose = vi.fn()
  render(
    <Modal title="Tabella" onClose={onClose} closeOnBackdrop={false} closeOnEscape={false}>
      <input data-autofocus aria-label="Cella" />
    </Modal>,
  )
  fireEvent.keyDown(screen.getByRole('textbox', { name: 'Cella' }), { key: 'Escape' })
  fireEvent.mouseDown(screen.getByRole('dialog', { name: 'Tabella' }).parentElement!)
  expect(onClose).not.toHaveBeenCalled()
  expect(screen.getByRole('dialog', { name: 'Tabella' })).toBeInTheDocument()
})

it('keeps compact status controls in the dialog title row', () => {
  render(
    <Modal
      title="Tabella"
      onClose={() => {}}
      headerAux={
        <label>
          <input type="checkbox" /> Blocco
        </label>
      }
    >
      <p>Foglio</p>
    </Modal>,
  )
  expect(screen.getByRole('dialog', { name: 'Tabella' })).toContainElement(
    screen.getByRole('checkbox', { name: 'Blocco' }),
  )
})

it('focuses the first content control instead of the header close button when no data-autofocus is set', () => {
  render(
    <Modal title="Collezione" onClose={() => {}}>
      <button type="button">Azione</button>
    </Modal>,
  )
  expect(screen.getByRole('button', { name: 'Azione' })).toHaveFocus()
})

it('shows keyboardExitHint in the header and links it via aria-describedby', () => {
  render(
    <Modal title="Tabella" onClose={() => {}} keyboardExitHint="Esc: leave grid · Esc again: close">
      <button type="button">Azione</button>
    </Modal>,
  )
  const dialog = screen.getByRole('dialog', { name: 'Tabella' })
  expect(dialog).toHaveAccessibleDescription('Esc: leave grid · Esc again: close')
  expect(screen.getByText('Esc: leave grid · Esc again: close')).toBeInTheDocument()
})

it('Escape inside an open Menu closes only the menu and keeps the modal open until a second Escape', () => {
  const onClose = vi.fn()
  render(
    <Modal title="Tabella" onClose={onClose}>
      <Menu label="Opzioni">
        <button type="button">Voce 1</button>
      </Menu>
    </Modal>,
  )
  const summary = screen.getByText('Opzioni')
  fireEvent.click(summary)
  const details = summary.closest('details')!
  details.open = true
  const item = screen.getByRole('button', { name: 'Voce 1' })
  item.focus()

  fireEvent.keyDown(item, { key: 'Escape' })
  expect(details.open).toBe(false)
  expect(onClose).not.toHaveBeenCalled()
  expect(summary).toHaveFocus()

  fireEvent.keyDown(summary, { key: 'Escape' })
  expect(onClose).toHaveBeenCalledTimes(1)
})
