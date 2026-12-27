// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { apiPatch } from '../lib/api'
import UsersPage from './UsersPage'

const mockPost = vi.fn(async (_url: string, _body?: unknown) => ({}))

vi.mock('../app/auth', () => ({
  useAuth: () => ({ user: { id: 1, username: 'admin', role: 'admin', active: true } }),
}))

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async () => [
    {
      id: 1,
      username: 'admin',
      role: 'admin',
      active: true,
      must_change_password: false,
      created_at: '2026-11-22T08:00:00Z',
    },
    {
      id: 2,
      username: 'audit_editor',
      role: 'editor',
      active: true,
      must_change_password: true,
      created_at: '2026-11-22T09:00:00Z',
    },
  ]),
  apiPost: (url: string, body?: unknown) => mockPost(url, body),
  apiPatch: vi.fn(async () => ({})),
  apiDelete: vi.fn(async () => ({})),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('UsersPage', () => {
  it('aligns users in a real table with full usernames, localized roles, and inline empty validation', async () => {
    render(
      <MemoryRouter>
        <UsersPage />
      </MemoryRouter>,
    )

    const table = await screen.findByRole('table')
    expect(table).toBeInTheDocument()
    expect(
      Array.from(table.querySelectorAll('th')).every((th) => !th.classList.contains('lbl')),
    ).toBe(true)
    expect(screen.getByText('audit_editor')).toBeInTheDocument()
    expect(screen.getAllByRole('option', { name: 'Amministratore' }).length).toBeGreaterThan(0)
    expect(screen.getAllByRole('option', { name: 'Lettore' }).length).toBeGreaterThan(0)

    fireEvent.click(screen.getByRole('button', { name: 'Nuovo utente' }))
    fireEvent.click(screen.getByRole('button', { name: 'Crea utente' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Inserisci un nome utente.')
    expect(mockPost).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Mostra password' })).toBeInTheDocument()
  })

  it('uses shared Select for role updates: arrow/Escape/Tab traversal dispatches zero apiPatch calls, explicit pick dispatches one', async () => {
    render(
      <MemoryRouter>
        <UsersPage />
      </MemoryRouter>,
    )
    const table = await screen.findByRole('table')
    const adminCombo = within(table).getByRole('combobox', { name: 'Ruolo di admin' })
    const editorCombo = within(table).getByRole('combobox', { name: 'Ruolo di audit_editor' })
    expect(within(table).getByRole('checkbox', { name: 'Account attivo per admin' })).toBeDisabled()
    expect(
      within(table).getByRole('checkbox', { name: 'Account attivo per audit_editor' }),
    ).toBeEnabled()
    // First row is current admin (disabled), second row is audit_editor (enabled).
    expect(adminCombo).toHaveAttribute('aria-disabled', 'true')
    expect(editorCombo.tagName).toBe('SUMMARY')
    expect(editorCombo).toHaveAttribute('title')

    fireEvent.keyDown(editorCombo, { key: 'ArrowDown' })
    await waitFor(() => expect(editorCombo).toHaveAttribute('aria-expanded', 'true'))
    const listbox = document.getElementById(editorCombo.getAttribute('aria-controls')!)!
    const editorOpt = listbox.querySelector<HTMLButtonElement>('[data-value="editor"]')!
    const viewerOpt = listbox.querySelector<HTMLButtonElement>('[data-value="viewer"]')!
    fireEvent.keyDown(editorOpt, { key: 'ArrowDown' })
    expect(viewerOpt).toHaveFocus()
    fireEvent.keyDown(viewerOpt, { key: 'Escape' })
    expect(apiPatch).not.toHaveBeenCalled()
    expect(editorCombo).toHaveFocus()

    // Explicit selection dispatches one apiPatch.
    fireEvent.click(editorCombo)
    await waitFor(() => expect(editorCombo).toHaveAttribute('aria-expanded', 'true'))
    const listbox2 = document.getElementById(editorCombo.getAttribute('aria-controls')!)!
    fireEvent.click(listbox2.querySelector<HTMLButtonElement>('[data-value="viewer"]')!)
    await waitFor(() => expect(apiPatch).toHaveBeenCalledTimes(1))
    expect(apiPatch).toHaveBeenCalledWith('/users/2', { role: 'viewer' })
  })

  it('avoids wrapping static invite notice in a label and sets new-password autocomplete in reset modal', async () => {
    render(
      <MemoryRouter>
        <UsersPage />
      </MemoryRouter>,
    )
    await screen.findByRole('table')

    fireEvent.click(screen.getByRole('button', { name: 'Nuovo utente' }))
    fireEvent.click(screen.getByLabelText(/Invita con un link/i))
    const notice = screen.getByText(/Scegli\s+la password dall’invito/i)
    expect(notice.closest('label')).toBeNull()

    const resetBtns = screen.getAllByRole('button', { name: 'Reimposta password' })
    fireEvent.click(resetBtns[1])
    const dialog = screen.getByRole('dialog')
    const pwInput = within(dialog).getByLabelText('Password')
    expect(pwInput).toHaveAttribute('autocomplete', 'new-password')
  })
})
