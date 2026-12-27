// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { CommandPalette, matchesQuery } from './CommandPalette'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) =>
    path === '/projects'
      ? { items: [{ id: 7, name: 'Registers 1940', pages_count: 3 }] }
      : { items: [] },
  ),
}))
vi.mock('./auth', () => ({
  useAuth: () => ({ user: { username: 'a', role: 'editor' }, logout: vi.fn() }),
}))

afterEach(cleanup)

function Where() {
  const loc = useLocation()
  return <output data-testid="where">{loc.pathname + loc.search}</output>
}

function setup() {
  render(
    <MemoryRouter initialEntries={['/']}>
      <CommandPalette />
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
}

describe('CommandPalette', () => {
  it('every word must appear, in any order', () => {
    expect(matchesQuery('Registers 1940 apri in Annotazione', '1940 registers')).toBe(true)
    expect(matchesQuery('Archivio', 'arch x')).toBe(false)
  })

  it('Ctrl+K opens, the search filters, Enter goes to the section', async () => {
    setup()
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    const input = screen.getByRole('combobox', { name: 'Cerca comandi, progetti o pagine' })
    expect(screen.getByRole('listbox', { name: 'Risultati comandi' })).toBeInTheDocument()
    expect(input).toHaveFocus()
    fireEvent.change(input, { target: { value: 'impostaz' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent('/settings')
  })

  it('language and logout are not commands', () => {
    setup()
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'lingua' } })
    expect(screen.queryByRole('option', { name: /Lingua/ })).toBeNull()
    fireEvent.change(input, { target: { value: 'esci' } })
    expect(screen.queryByRole('option', { name: /Esci/ })).toBeNull()
  })

  it('the arrows choose a project and open it in Annotation', async () => {
    setup()
    fireEvent.click(screen.getByRole('button', { name: /Cerca/ }))
    const input = screen.getByRole('combobox')
    fireEvent.change(input, { target: { value: 'registers' } })
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Registers 1940/ })).toBeInTheDocument(),
    )
    expect(screen.getByRole('option', { name: /Registers 1940/ })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/7')
  })

  it('Escape closes without navigating', () => {
    setup()
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true })
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(screen.getByTestId('where')).toHaveTextContent(/^\/$/)
  })

  it('hides project-scoped sections when zero projects exist', async () => {
    const { apiGet } = await import('../lib/api')
    vi.mocked(apiGet).mockResolvedValueOnce({ items: [] })
    setup()
    fireEvent.click(screen.getByRole('button', { name: /Cerca/ }))
    await waitFor(() => expect(apiGet).toHaveBeenCalledWith('/projects'))
    expect(screen.queryByRole('option', { name: /Riconosci/ })).not.toBeInTheDocument()
    expect(screen.getByRole('option', { name: /Progetti/ })).toBeInTheDocument()
  })

  it('keeps global focus-visible outline, labels combobox and listbox, marks background inert, and traps Tab/Escape at document level', () => {
    const { container } = render(
      <MemoryRouter initialEntries={['/']}>
        <CommandPalette />
        <Routes>
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    )
    const trigger = screen.getByRole('button', { name: /Cerca/ })
    trigger.focus()
    fireEvent.click(trigger)

    const input = screen.getByRole('combobox')
    const listbox = screen.getByRole('listbox')
    expect(input.className).not.toContain('outline-none')
    expect(input).toHaveAccessibleName()
    expect(listbox).toHaveAccessibleName()
    expect(container).toHaveAttribute('inert')

    // Even if focus leaves the input (e.g. clicking non-focusable panel area), Tab traps back to the input.
    input.blur()
    expect(document.activeElement).toBe(document.body)
    fireEvent.keyDown(document, { key: 'Tab' })
    expect(input).toHaveFocus()
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true })
    expect(input).toHaveFocus()

    // Document-level Escape closes the palette, restores inert, and returns focus to trigger.
    input.blur()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(container).not.toHaveAttribute('inert')
    expect(trigger).toHaveFocus()
  })
})
