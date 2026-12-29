// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Select } from './ui'

afterEach(() => {
  cleanup()
  vi.useRealTimers()
})

const OPTIONS = [
  { value: 'Text', label: 'Text' },
  { value: 'Table', label: 'Table' },
]

describe('Select', () => {
  it('chooses an entry and closes at once, giving the focus back', () => {
    const onChange = vi.fn()
    render(<Select value="Text" options={OPTIONS} onChange={onChange} ariaLabel="Classe" />)
    const details = screen.getByRole('combobox').closest('details')!
    fireEvent.click(screen.getByRole('combobox'))
    expect(details.open).toBe(true)

    fireEvent.click(screen.getByRole('option', { name: 'Table' }))
    expect(onChange).toHaveBeenCalledWith('Table')
    expect(details.open).toBe(false)
    expect(screen.getByRole('combobox')).toHaveFocus()
  })

  it('the arrow opens, the entry already chosen does not fire onChange again', () => {
    const onChange = vi.fn()
    render(<Select value="Text" options={OPTIONS} onChange={onChange} />)
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' })
    expect(screen.getByRole('combobox').closest('details')!.open).toBe(true)
    expect(screen.getByRole('option', { name: 'Text' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('option', { name: 'Text' }))
    expect(onChange).not.toHaveBeenCalled()
  })

  it('a letter goes to the entry that begins with it, and does not leave the list', async () => {
    const onWindowKey = vi.fn()
    window.addEventListener('keydown', onWindowKey)
    render(
      <Select
        value="Text"
        options={[...OPTIONS, { value: 'Title', label: 'Title' }]}
        onChange={() => {}}
      />,
    )
    const combo = screen.getByRole('combobox')
    fireEvent.click(combo)
    // `toggle` arrives after the opening, in a separate task (in the browser too).
    await waitFor(() => expect(combo).toHaveAttribute('aria-expanded', 'true'))
    screen.getByRole('option', { name: 'Text' }).focus()
    fireEvent.keyDown(screen.getByRole('option', { name: 'Text' }), { key: 't' })
    expect(screen.getByRole('option', { name: 'Table' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('option', { name: 'Table' }), { key: 't' })
    expect(screen.getByRole('option', { name: 'Title' })).toHaveFocus()
    expect(onWindowKey).not.toHaveBeenCalled()
    window.removeEventListener('keydown', onWindowKey)
  })

  it('disabled does not open', () => {
    render(<Select value="Text" options={OPTIONS} onChange={() => {}} disabled />)
    fireEvent.click(screen.getByRole('combobox'))
    expect(screen.getByRole('combobox').closest('details')!.open).toBe(false)
  })

  it('supports title, portals the open listbox to document.body, and does not fire onChange on Arrow/Escape/Tab traversal', async () => {
    const onChange = vi.fn()
    render(
      <div className="overflow-x-auto" data-testid="scroll-wrapper">
        <Select
          value="Text"
          options={OPTIONS}
          onChange={onChange}
          ariaLabel="Classe"
          title="Scegli classe"
        />
      </div>,
    )
    const combo = screen.getByRole('combobox', { name: 'Classe' })
    expect(combo).toHaveAttribute('title', 'Scegli classe')

    fireEvent.keyDown(combo, { key: 'ArrowDown' })
    await waitFor(() => expect(combo).toHaveAttribute('aria-expanded', 'true'))

    // When open, the listbox is portaled directly under document.body with fixed positioning
    // so overflow-x-auto wrappers cannot clip it.
    const listbox = screen.getByRole('listbox', { name: 'Classe' })
    expect(listbox.parentElement).toBe(document.body)
    expect(listbox.className).toContain('fixed')
    expect(listbox).toHaveClass('gap-0.5')

    const optText = screen.getByRole('option', { name: 'Text' })
    const optTable = screen.getByRole('option', { name: 'Table' })
    expect(optText).toHaveClass('btn', 'btn-sm')
    expect(optTable).toHaveClass('btn', 'btn-sm')
    expect(optText).toHaveFocus()

    fireEvent.keyDown(optText, { key: 'ArrowDown' })
    expect(optTable).toHaveFocus()
    fireEvent.keyDown(optTable, { key: 'ArrowUp' })
    expect(optText).toHaveFocus()
    fireEvent.keyDown(optText, { key: 'Escape' })
    expect(combo.closest('details')!.open).toBe(false)
    expect(combo).toHaveFocus()
    expect(onChange).not.toHaveBeenCalled()

    // Opening again and pressing Tab closes without firing onChange.
    fireEvent.keyDown(combo, { key: 'ArrowDown' })
    await waitFor(() => expect(combo).toHaveAttribute('aria-expanded', 'true'))
    fireEvent.keyDown(screen.getByRole('option', { name: 'Text' }), { key: 'Tab' })
    expect(combo.closest('details')!.open).toBe(false)
    expect(onChange).not.toHaveBeenCalled()
  })

  it('Escape closes only the Select listbox and not an enclosing Modal', async () => {
    const onCloseModal = vi.fn()
    const onChange = vi.fn()
    const { Modal } = await import('./ui')
    render(
      <Modal title="Test modal" onClose={onCloseModal}>
        <Select value="Text" options={OPTIONS} onChange={onChange} ariaLabel="Classe" />
      </Modal>,
    )
    const combo = screen.getByRole('combobox', { name: 'Classe' })
    fireEvent.keyDown(combo, { key: 'ArrowDown' })
    await waitFor(() => expect(combo).toHaveAttribute('aria-expanded', 'true'))

    fireEvent.keyDown(screen.getByRole('option', { name: 'Text' }), { key: 'Escape' })
    expect(combo.closest('details')!.open).toBe(false)
    expect(combo).toHaveFocus()
    expect(onCloseModal).not.toHaveBeenCalled()
    expect(onChange).not.toHaveBeenCalled()
  })

  it('supports disabled options and group headers', async () => {
    const onChange = vi.fn()
    render(
      <Select
        value="a"
        ariaLabel="Grouped"
        onChange={onChange}
        options={[
          { value: 'a', label: 'Alpha', group: 'First' },
          { value: 'b', label: 'Beta', group: 'First', disabled: true },
          { value: 'c', label: 'Gamma', group: 'Second' },
        ]}
      />,
    )
    const combo = screen.getByRole('combobox', { name: 'Grouped' })
    fireEvent.click(combo)
    await waitFor(() => expect(combo).toHaveAttribute('aria-expanded', 'true'))

    expect(screen.getByText('First')).toBeInTheDocument()
    expect(screen.getByText('Second')).toBeInTheDocument()

    const disabledOpt = screen.getByRole('option', { name: 'Beta' })
    expect(disabledOpt).toBeDisabled()
    fireEvent.click(disabledOpt)
    expect(onChange).not.toHaveBeenCalled()

    const alphaOpt = screen.getByRole('option', { name: 'Alpha' })
    alphaOpt.focus()
    fireEvent.keyDown(alphaOpt, { key: 'ArrowDown' })
    // Skips disabled Beta and moves directly to Gamma.
    expect(screen.getByRole('option', { name: 'Gamma' })).toHaveFocus()
  })

  it('supports compact sizing for dense toolbars without affecting default size', () => {
    const { rerender } = render(
      <Select
        value="Text"
        options={OPTIONS}
        onChange={() => {}}
        ariaLabel="Toolbar select"
        className="fld !w-auto"
      />,
    )
    const defaultCombo = screen.getByRole('combobox', { name: 'Toolbar select' })
    expect(defaultCombo).toHaveAttribute('data-size', 'default')
    expect(defaultCombo).not.toHaveClass('h-6')

    rerender(
      <Select
        size="compact"
        value="Text"
        options={OPTIONS}
        onChange={() => {}}
        ariaLabel="Toolbar select"
        className="fld !w-auto"
      />,
    )
    const compactCombo = screen.getByRole('combobox', { name: 'Toolbar select' })
    expect(compactCombo).toHaveAttribute('data-size', 'compact')
    expect(compactCombo).toHaveClass('h-6', '!text-[11px]', '!px-1.5', '!py-0')
  })

  it('stops single-key shortcut propagation when focused while closed', () => {
    const onWindowKey = vi.fn()
    window.addEventListener('keydown', onWindowKey)
    render(
      <Select
        size="compact"
        value="Text"
        options={OPTIONS}
        onChange={() => {}}
        ariaLabel="Point"
      />,
    )
    const combo = screen.getByRole('combobox', { name: 'Point' })
    combo.focus()
    fireEvent.keyDown(combo, { key: 'r' })
    expect(onWindowKey).not.toHaveBeenCalled()
    window.removeEventListener('keydown', onWindowKey)
  })
})
