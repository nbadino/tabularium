// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
})
