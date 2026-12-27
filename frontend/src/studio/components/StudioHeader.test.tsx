// @vitest-environment jsdom
/** The Studio header: where am I, one way to finish the page, J/K to move. */

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { SHORTCUTS_STORAGE_KEY, StudioShortcutsProvider } from '../useStudioShortcuts'
import StudioHeader, { isTeamWork } from './StudioHeader'

afterEach(() => {
  cleanup()
  localStorage.removeItem(SHORTCUTS_STORAGE_KEY)
})

function setup(over: Partial<Parameters<typeof StudioHeader>[0]> = {}) {
  const props = {
    backTo: '/progetti/5',
    pageName: 'p2.png',
    index: 1,
    total: 5,
    finish: { kind: 'verify' as const, onClick: vi.fn(), disabled: false },
    onPrev: vi.fn(),
    onNext: vi.fn(),
    sidebarOpen: true,
    onToggleSidebar: vi.fn(),
    ...over,
  }
  render(
    <MemoryRouter>
      <StudioHeader {...props} />
    </MemoryRouter>,
  )
  return props
}

describe('StudioHeader', () => {
  it('says where you are and leads back to the pages', () => {
    setup()
    expect(screen.getByRole('link', { name: /Pagine/ })).toHaveAttribute('href', '/progetti/5')
    expect(screen.getByRole('heading', { level: 1, name: 'p2.png' })).toBeInTheDocument()
    expect(screen.getByText('Pagina 2 di 5')).toBeInTheDocument()
  })

  it('renders a localized Studio h1 fallback when no page is open', () => {
    setup({ pageName: null, index: -1, total: 0 })
    expect(screen.getByRole('heading', { level: 1, name: 'Studio' })).toBeInTheDocument()
  })

  it('finishes the page with one action, also from the keyboard', () => {
    const props = setup()
    fireEvent.click(screen.getByRole('button', { name: /Verifica e vai alla successiva/ }))
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })
    expect(props.finish?.onClick).toHaveBeenCalledTimes(2)
  })

  it('an approved page only moves on', () => {
    setup({ finish: { kind: 'next', onClick: vi.fn(), disabled: false } })
    expect(screen.getByRole('button', { name: /Vai alla successiva/ })).toBeInTheDocument()
  })

  it('J and K move between pages, but not while typing', () => {
    const props = setup()
    fireEvent.keyDown(window, { key: 'j' })
    fireEvent.keyDown(window, { key: 'k' })
    const input = document.createElement('textarea')
    document.body.appendChild(input)
    fireEvent.keyDown(input, { key: 'j' })
    expect(props.onNext).toHaveBeenCalledTimes(1)
    expect(props.onPrev).toHaveBeenCalledTimes(1)
    input.remove()
  })

  it('switches view mode, triggers undo/redo, and opens the shortcuts modal', () => {
    const onMode = vi.fn()
    const onUndo = vi.fn()
    const onRedo = vi.fn()
    setup({
      mode: 'all',
      onMode,
      undo: { canUndo: true, canRedo: true, onUndo, onRedo },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Solo trascrizione' }))
    expect(onMode).toHaveBeenCalledWith('transcription')
    fireEvent.click(screen.getByRole('button', { name: /Annulla/ }))
    expect(onUndo).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: /Ripeti/ }))
    expect(onRedo).toHaveBeenCalledTimes(1)
    fireEvent.click(screen.getByRole('button', { name: 'Scorciatoie da tastiera' }))
    expect(screen.getByRole('dialog', { name: 'Scorciatoie da tastiera' })).toBeInTheDocument()
  })

  it('toggles the History drawer button when wired', () => {
    const onToggle = vi.fn()
    setup({ history: { open: true, onToggle } })
    const btn = screen.getByRole('button', { name: /Cronologia/ })
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(btn)
    expect(onToggle).toHaveBeenCalledTimes(1)
  })

  it('switches shortcut mode in the modal, persists across remounts, and updates the legend and listeners', () => {
    const props = setup()
    fireEvent.click(screen.getByRole('button', { name: 'Scorciatoie da tastiera' }))
    const dialog = screen.getByRole('dialog', { name: 'Scorciatoie da tastiera' })

    // Default single-key legend includes tools, pages, and Alt+Shift canvas zoom
    expect(within(dialog).getByText('V / R / P / H')).toBeInTheDocument()
    expect(within(dialog).getByText('J / K')).toBeInTheDocument()
    expect(within(dialog).getByText('Alt+Shift++ / - / 0')).toBeInTheDocument()

    // Switch to modifier mode and close the modal before testing page navigation shortcuts
    fireEvent.click(within(dialog).getByRole('radio', { name: 'Richiedi il tasto Alt' }))
    expect(localStorage.getItem(SHORTCUTS_STORAGE_KEY)).toBe('modifier')
    expect(within(dialog).getByText('Alt+V / Alt+R / Alt+P / Alt+H')).toBeInTheDocument()
    expect(within(dialog).getByText('Alt+J / Alt+K')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Chiudi la finestra' }))

    // Bare j/k/? do nothing in modifier mode
    fireEvent.keyDown(window, { key: 'j' })
    fireEvent.keyDown(window, { key: 'k' })
    expect(props.onNext).not.toHaveBeenCalled()
    expect(props.onPrev).not.toHaveBeenCalled()

    // Alt+J / Alt+K work (including macOS Option dead-key output via code)
    fireEvent.keyDown(window, { key: '∆', code: 'KeyJ', altKey: true })
    fireEvent.keyDown(window, { key: '˚', code: 'KeyK', altKey: true })
    expect(props.onNext).toHaveBeenCalledTimes(1)
    expect(props.onPrev).toHaveBeenCalledTimes(1)

    // Reopen modal, switch to disabled mode, then close
    fireEvent.click(screen.getByRole('button', { name: 'Scorciatoie da tastiera' }))
    const dialog2 = screen.getByRole('dialog', { name: 'Scorciatoie da tastiera' })
    fireEvent.click(within(dialog2).getByRole('radio', { name: 'Disattivate' }))
    expect(localStorage.getItem(SHORTCUTS_STORAGE_KEY)).toBe('disabled')
    expect(within(dialog2).getAllByText('Disattivata').length).toBeGreaterThanOrEqual(3)

    // Close modal and verify bare j, k, ? do nothing while Ctrl+Enter still works
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Chiudi la finestra' }))
    fireEvent.keyDown(window, { key: 'j' })
    fireEvent.keyDown(window, { key: 'k' })
    fireEvent.keyDown(window, { key: '?' })
    expect(props.onNext).toHaveBeenCalledTimes(1)
    expect(props.onPrev).toHaveBeenCalledTimes(1)
    expect(
      screen.queryByRole('dialog', { name: 'Scorciatoie da tastiera' }),
    ).not.toBeInTheDocument()
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })
    expect(props.finish?.onClick).toHaveBeenCalledTimes(1)

    // Remount inside StudioShortcutsProvider: disabled preference persists from localStorage
    cleanup()
    const props2 = {
      backTo: '/progetti/5',
      pageName: 'p2.png',
      index: 1,
      total: 5,
      finish: { kind: 'verify' as const, onClick: vi.fn(), disabled: false },
      onPrev: vi.fn(),
      onNext: vi.fn(),
      sidebarOpen: true,
      onToggleSidebar: vi.fn(),
    }
    render(
      <MemoryRouter>
        <StudioShortcutsProvider>
          <StudioHeader {...props2} />
        </StudioShortcutsProvider>
      </MemoryRouter>,
    )
    fireEvent.keyDown(window, { key: 'j' })
    expect(props2.onNext).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Scorciatoie da tastiera' }))
    expect(screen.getByRole('radio', { name: 'Disattivate' })).toBeChecked()
  })

  it('suppresses j, k, ?, and Ctrl+Enter while any [role="dialog"] modal is open', () => {
    const props = setup()
    const externalDialog = document.createElement('div')
    externalDialog.setAttribute('role', 'dialog')
    document.body.appendChild(externalDialog)

    fireEvent.keyDown(window, { key: 'j' })
    fireEvent.keyDown(window, { key: 'k' })
    fireEvent.keyDown(window, { key: '?' })
    fireEvent.keyDown(window, { key: 'Enter', ctrlKey: true })

    expect(props.onNext).not.toHaveBeenCalled()
    expect(props.onPrev).not.toHaveBeenCalled()
    expect(props.finish?.onClick).not.toHaveBeenCalled()
    expect(
      screen.queryByRole('dialog', { name: 'Scorciatoie da tastiera' }),
    ).not.toBeInTheDocument()

    externalDialog.remove()
  })
})

describe('isTeamWork', () => {
  it('is off for a project of one person with unassigned pages', () => {
    expect(isTeamWork({ members_count: 1 }, { work: null })).toBe(false)
    expect(isTeamWork(undefined, undefined)).toBe(false)
  })
  it('is on with more members or an assigned page', () => {
    expect(isTeamWork({ members_count: 3 }, { work: null })).toBe(true)
    expect(isTeamWork({ members_count: 1 }, { work: { assignee_id: 4, reviewer_id: null } })).toBe(
      true,
    )
  })
})
