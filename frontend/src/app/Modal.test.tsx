// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useRef, useState } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Drawer, Menu, Modal, Popover } from './ui'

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

it('marks sibling nodes of document.body inert, traps Tab after backdrop blur, and restores inert and focus on close', () => {
  function Demo() {
    const [open, setOpen] = useState(false)
    return (
      <>
        <main data-testid="background">
          <button type="button" onClick={() => setOpen(true)}>
            Apri
          </button>
        </main>
        {open && (
          <Modal title="Dialogo" closeOnBackdrop={false} onClose={() => setOpen(false)}>
            <button type="button">Primo</button>
            <button type="button">Secondo</button>
          </Modal>
        )}
      </>
    )
  }
  const { container } = render(<Demo />)
  const opener = screen.getByRole('button', { name: 'Apri' })
  opener.focus()
  fireEvent.click(opener)

  expect(container).toHaveAttribute('inert')
  const first = screen.getByRole('button', { name: 'Primo' })
  const second = screen.getByRole('button', { name: 'Secondo' })
  const closeBtn = screen.getByRole('button', { name: 'Chiudi la finestra' })
  expect(first).toHaveFocus()

  // Simulate clicking the backdrop (focus falls back to document.body).
  const backdrop = screen.getByRole('dialog', { name: 'Dialogo' }).parentElement!
  fireEvent.mouseDown(backdrop)
  first.blur()
  expect(document.activeElement).toBe(document.body)

  // Tab and Shift+Tab on document still pull focus back into the modal.
  fireEvent.keyDown(document, { key: 'Tab' })
  expect(closeBtn).toHaveFocus()

  second.focus()
  fireEvent.keyDown(document, { key: 'Tab' })
  expect(closeBtn).toHaveFocus()

  fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
  expect(second).toHaveFocus()

  // Document-level Escape closes the modal and restores inert + trigger focus.
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(container).not.toHaveAttribute('inert')
  expect(opener).toHaveFocus()
})

it('handles stacked modals with top-of-stack Escape and ref-counted inert', () => {
  function Stacked() {
    const [firstOpen, setFirstOpen] = useState(true)
    const [secondOpen, setSecondOpen] = useState(false)
    return (
      <>
        <button type="button">Sfondo</button>
        {firstOpen && (
          <Modal title="Primo" onClose={() => setFirstOpen(false)}>
            <button type="button" onClick={() => setSecondOpen(true)}>
              Conferma
            </button>
          </Modal>
        )}
        {secondOpen && (
          <Modal title="Secondo" onClose={() => setSecondOpen(false)}>
            <button type="button">OK</button>
          </Modal>
        )}
      </>
    )
  }
  const { container } = render(<Stacked />)
  const firstPortal = screen.getByRole('dialog', { name: 'Primo' }).parentElement!
  expect(container).toHaveAttribute('inert')
  expect(firstPortal).not.toHaveAttribute('inert')

  const confirmTrigger = screen.getByRole('button', { name: 'Conferma' })
  confirmTrigger.focus()
  fireEvent.click(confirmTrigger)

  expect(screen.getByRole('dialog', { name: 'Secondo' })).toBeInTheDocument()
  expect(firstPortal).toHaveAttribute('inert')
  expect(container).toHaveAttribute('inert')

  // First Escape closes only the top modal and keeps background inert.
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Secondo' })).not.toBeInTheDocument()
  expect(screen.getByRole('dialog', { name: 'Primo' })).toBeInTheDocument()
  expect(firstPortal).not.toHaveAttribute('inert')
  expect(container).toHaveAttribute('inert')
  expect(confirmTrigger).toHaveFocus()

  // Second Escape closes the bottom modal and clears background inert.
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(container).not.toHaveAttribute('inert')
})

it('Drawer moves focus inside, traps Tab, marks siblings inert, and supports stacked Modal Escape', () => {
  function Demo() {
    const [drawerOpen, setDrawerOpen] = useState(false)
    const [confirmOpen, setConfirmOpen] = useState(false)
    return (
      <>
        <main>
          <button type="button" onClick={() => setDrawerOpen(true)}>
            Apri cassetto
          </button>
        </main>
        {drawerOpen && (
          <Drawer title="Cassetto" onClose={() => setDrawerOpen(false)}>
            <button type="button" onClick={() => setConfirmOpen(true)}>
              Elimina
            </button>
            <button type="button">Altro</button>
          </Drawer>
        )}
        {confirmOpen && (
          <Modal title="Conferma" onClose={() => setConfirmOpen(false)}>
            <button type="button">Procedi</button>
          </Modal>
        )}
      </>
    )
  }
  const { container } = render(<Demo />)
  const opener = screen.getByRole('button', { name: 'Apri cassetto' })
  opener.focus()
  fireEvent.click(opener)

  const drawer = screen.getByRole('dialog', { name: 'Cassetto' })
  expect(drawer).toHaveAttribute('aria-modal', 'true')
  expect(container).toHaveAttribute('inert')

  const deleteBtn = screen.getByRole('button', { name: 'Elimina' })
  const otherBtn = screen.getByRole('button', { name: 'Altro' })
  const closeBtn = screen.getByRole('button', { name: 'Chiudi' })
  expect(deleteBtn).toHaveFocus()

  // Tab cycles within the drawer without escaping to background.
  otherBtn.focus()
  fireEvent.keyDown(document, { key: 'Tab' })
  expect(closeBtn).toHaveFocus()
  fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
  expect(otherBtn).toHaveFocus()

  // Open stacked Modal over Drawer; first Escape closes only the Modal.
  deleteBtn.focus()
  fireEvent.click(deleteBtn)
  expect(screen.getByRole('dialog', { name: 'Conferma' })).toBeInTheDocument()
  expect(drawer.parentElement).toHaveAttribute('inert')

  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog', { name: 'Conferma' })).not.toBeInTheDocument()
  expect(screen.getByRole('dialog', { name: 'Cassetto' })).toBeInTheDocument()
  expect(drawer.parentElement).not.toHaveAttribute('inert')
  expect(container).toHaveAttribute('inert')
  expect(deleteBtn).toHaveFocus()

  // Second Escape closes the Drawer and restores inert + trigger focus.
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(container).not.toHaveAttribute('inert')
  expect(opener).toHaveFocus()
})

it('Popover stays non-modal, closes on outside click without hijacking focus, and uses fallbackFocusRef when trigger unmounts', () => {
  function Demo() {
    const [open, setOpen] = useState(false)
    const [showTrigger, setShowTrigger] = useState(true)
    const wrapperRef = useRef<HTMLDivElement>(null)
    const fallbackRef = useRef<HTMLButtonElement>(null)
    return (
      <>
        <button ref={fallbackRef} type="button">
          Fallback
        </button>
        <button type="button">Fuori</button>
        <div ref={wrapperRef}>
          {showTrigger && (
            <button type="button" onClick={() => setOpen(true)}>
              Apri popover
            </button>
          )}
          {open && (
            <Popover
              ariaLabel="Opzioni rapide"
              onClose={() => setOpen(false)}
              outsideClickRef={wrapperRef}
              fallbackFocusRef={fallbackRef}
            >
              <button type="button">Voce A</button>
              <button
                type="button"
                onClick={() => {
                  setShowTrigger(false)
                  setOpen(false)
                }}
              >
                Rimuovi trigger
              </button>
            </Popover>
          )}
        </div>
      </>
    )
  }
  const { container } = render(<Demo />)
  const opener = screen.getByRole('button', { name: 'Apri popover' })
  opener.focus()
  fireEvent.click(opener)

  expect(screen.getByRole('dialog', { name: 'Opzioni rapide' })).toBeInTheDocument()
  expect(container).not.toHaveAttribute('inert')
  expect(screen.getByRole('button', { name: 'Voce A' })).toHaveFocus()

  // Outside click closes popover without stealing focus back to opener.
  const outside = screen.getByRole('button', { name: 'Fuori' })
  fireEvent.mouseDown(outside)
  expect(screen.getByRole('dialog', { name: 'Opzioni rapide' })).toBeInTheDocument()
  fireEvent.pointerDown(outside, { button: 0 })
  fireEvent.pointerUp(outside, { button: 0 })
  fireEvent.click(outside)
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(opener).not.toHaveFocus()

  // Reopen, remove trigger while closing -> focus falls back to fallbackRef.
  opener.focus()
  fireEvent.click(opener)
  fireEvent.click(screen.getByRole('button', { name: 'Rimuovi trigger' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Fallback' })).toHaveFocus()
})
