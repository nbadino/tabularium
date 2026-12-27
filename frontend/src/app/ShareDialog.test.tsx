import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  isAdmin: true,
  members: [
    { user_id: 1, username: 'owner', email: 'owner@x.it', role: 'owner', active: true },
    { user_id: 2, username: 'bella', email: 'bella@x.it', role: 'editor', active: true },
  ],
  candidates: [{ user_id: 3, username: 'carlo', email: null, role: 'viewer', active: true }],
  calls: [] as Array<{ url: string; body: unknown }>,
}))

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (url: string) => {
    if (url.includes('/member-candidates')) return h.candidates
    if (url.includes('/activity')) return { items: [] }
    if (url.includes('/members')) return h.members
    return {}
  }),
  apiPut: vi.fn(async (url: string, body: unknown) => {
    h.calls.push({ url, body })
    return {}
  }),
  apiPost: vi.fn(async () => ({})),
  apiDelete: vi.fn(async () => ({})),
  ApiError: class ApiError extends Error {},
}))

vi.mock('../app/confirm', () => ({ useConfirm: () => async () => true }))
vi.mock('./auth', () => ({ useCanAdminister: () => h.isAdmin }))

import ShareDialog from './ShareDialog'

const renderDialog = (props: Partial<React.ComponentProps<typeof ShareDialog>> = {}) =>
  render(
    <MemoryRouter>
      <ShareDialog projectId={1} projectName="Registro" canManage onClose={() => {}} {...props} />
    </MemoryRouter>,
  )

afterEach(() => {
  cleanup()
  h.calls.length = 0
  h.isAdmin = true
  h.members = [
    { user_id: 1, username: 'owner', email: 'owner@x.it', role: 'owner', active: true },
    { user_id: 2, username: 'bella', email: 'bella@x.it', role: 'editor', active: true },
  ]
  h.candidates = [{ user_id: 3, username: 'carlo', email: null, role: 'viewer', active: true }]
})

describe('ShareDialog', () => {
  it('shows the members and, for whoever manages, the field to add one', async () => {
    renderDialog()
    await waitFor(() => expect(screen.getByText('owner')).toBeInTheDocument())
    expect(screen.getByText('bella')).toBeInTheDocument()
    const input = screen.getByLabelText('Aggiungi persone')
    expect(input).toBeInTheDocument()
    expect(input).toHaveAttribute('placeholder', 'Nome o email…')

    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'car' } })
    const option = await screen.findByText('carlo')
    fireEvent.click(option)
    expect(h.calls).toHaveLength(0)
    const roleSelect = screen.getByRole('combobox', { name: 'Accesso da assegnare' })
    fireEvent.click(roleSelect)
    const addListbox = screen.getByRole('listbox', { name: 'Accesso da assegnare' })
    fireEvent.click(addListbox.querySelector<HTMLButtonElement>('[data-value="editor"]')!)
    fireEvent.click(screen.getByRole('button', { name: 'Aggiungi al progetto' }))
    await waitFor(() => expect(h.calls.some((c) => c.url.endsWith('/members/3'))).toBe(true))
    expect(h.calls[h.calls.length - 1]?.body).toMatchObject({ user_id: 3, role: 'editor' })
    // Remove button has a visible localized label, not just an icon.
    expect(screen.getByRole('button', { name: /Rimuovi/ })).toHaveTextContent(/Elimina/)
  })

  it('read-only offers neither adding nor changing roles', async () => {
    renderDialog({ canManage: false })
    await waitFor(() => expect(screen.getByText('bella')).toBeInTheDocument())
    expect(screen.queryByLabelText('Aggiungi persone')).not.toBeInTheDocument()
    // The roles are text, not drop-down menus.
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
  })
  it('assigns read-only by default and does not write when a person is chosen', async () => {
    renderDialog()
    const input = await screen.findByLabelText('Aggiungi persone')
    expect(input).toHaveAttribute('placeholder', 'Nome o email…')
    await waitFor(() => expect(input).toBeEnabled())
    fireEvent.focus(input)
    fireEvent.change(input, { target: { value: 'car' } })
    fireEvent.click(await screen.findByText('carlo'))
    expect(h.calls).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: 'Aggiungi al progetto' }))
    await waitFor(() => expect(h.calls).toHaveLength(1))
    expect(h.calls[0].body).toMatchObject({ user_id: 3, role: 'viewer' })
  })

  it('shows an explicit message and an admin link when there are no other users', async () => {
    h.members = [
      { user_id: 1, username: 'owner', email: 'owner@x.it', role: 'owner', active: true },
    ]
    h.candidates = []
    renderDialog()
    await waitFor(() =>
      expect(screen.getByText(/Nessun altro utente disponibile/i)).toBeInTheDocument(),
    )
    expect(screen.getByRole('link', { name: /Gestisci utenti/i })).toHaveAttribute('href', '/users')
  })

  it('uses shared Select for member roles: arrow/Escape traversal does not call apiPut or close modal, explicit pick calls apiPut once', async () => {
    const onClose = vi.fn()
    renderDialog({ onClose })
    const roleCombo = await screen.findByRole('combobox', { name: 'Ruolo di bella' })
    expect(roleCombo.tagName).toBe('SUMMARY')

    // Arrow traversal and Escape dispatch zero apiPut calls and do not close the ShareDialog modal.
    fireEvent.keyDown(roleCombo, { key: 'ArrowDown' })
    const listbox = await screen.findByRole('listbox', { name: 'Ruolo di bella' })
    const editorOpt = listbox.querySelector<HTMLButtonElement>('[data-value="editor"]')!
    const viewerOpt = listbox.querySelector<HTMLButtonElement>('[data-value="viewer"]')!
    fireEvent.keyDown(editorOpt, { key: 'ArrowDown' })
    expect(viewerOpt).toHaveFocus()
    fireEvent.keyDown(viewerOpt, { key: 'Escape' })
    expect(h.calls).toHaveLength(0)
    expect(onClose).not.toHaveBeenCalled()
    expect(roleCombo).toHaveFocus()

    // Explicitly activating viewer dispatches one apiPut.
    fireEvent.click(roleCombo)
    const listbox2 = await screen.findByRole('listbox', { name: 'Ruolo di bella' })
    fireEvent.click(listbox2.querySelector<HTMLButtonElement>('[data-value="viewer"]')!)
    await waitFor(() => expect(h.calls).toHaveLength(1))
    expect(h.calls[0]).toMatchObject({
      url: '/projects/1/members/2',
      body: { user_id: 2, role: 'viewer' },
    })
  })

  it('exposes labeled Tabs with aria-controls, roving tabIndex, arrow-key switching, and tabpanels', async () => {
    renderDialog()
    await waitFor(() => expect(screen.getByText('owner')).toBeInTheDocument())

    const tablist = screen.getByRole('tablist', { name: /Condividi/ })
    expect(tablist).toBeInTheDocument()
    const peopleTab = screen.getByRole('tab', { name: /Persone/ })
    const activityTab = screen.getByRole('tab', { name: 'Attività' })

    expect(peopleTab).toHaveAttribute('aria-selected', 'true')
    expect(peopleTab).toHaveAttribute('tabindex', '0')
    expect(activityTab).toHaveAttribute('aria-selected', 'false')
    expect(activityTab).toHaveAttribute('tabindex', '-1')

    const peoplePanel = screen.getByRole('tabpanel', { name: /Persone/ })
    expect(peopleTab.getAttribute('aria-controls')).toBe(peoplePanel.id)

    peopleTab.focus()
    fireEvent.keyDown(peopleTab, { key: 'ArrowRight' })
    expect(activityTab).toHaveFocus()
    expect(activityTab).toHaveAttribute('aria-selected', 'true')
    expect(activityTab).toHaveAttribute('tabindex', '0')
    expect(peopleTab).toHaveAttribute('tabindex', '-1')

    const activityPanel = screen.getByRole('tabpanel', { name: 'Attività' })
    expect(activityTab.getAttribute('aria-controls')).toBe(activityPanel.id)
  })

  it('operates the candidate picker as an ARIA combobox where Escape closes only the picker', async () => {
    const onClose = vi.fn()
    h.candidates = [
      { user_id: 3, username: 'carlo', email: null, role: 'viewer', active: true },
      { user_id: 4, username: 'dario', email: null, role: 'viewer', active: true },
    ]
    renderDialog({ onClose })
    const input = await screen.findByRole('combobox', { name: 'Aggiungi persone' })
    await waitFor(() => expect(input).toBeEnabled())

    expect(input).toHaveAttribute('aria-expanded', 'false')
    fireEvent.focus(input)
    expect(input).toHaveAttribute('aria-expanded', 'true')

    const listbox = screen.getByRole('listbox', { name: 'Aggiungi persone' })
    expect(input.getAttribute('aria-controls')).toBe(listbox.id)
    const options = within(listbox).getAllByRole('option')
    expect(options).toHaveLength(2)
    expect(options[0]).toHaveAttribute('aria-selected', 'true')
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].id)

    // ArrowDown moves active descendant to the second candidate.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    expect(options[1]).toHaveAttribute('aria-selected', 'true')
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id)

    // Escape closes only the candidate picker, keeping ShareDialog open.
    fireEvent.keyDown(input, { key: 'Escape' })
    expect(input).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('listbox', { name: 'Aggiungi persone' })).not.toBeInTheDocument()
    expect(onClose).not.toHaveBeenCalled()

    // Reopen with ArrowDown and select the second candidate with Enter.
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'ArrowDown' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(input).toHaveValue('dario')
    expect(input).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByRole('button', { name: 'Aggiungi al progetto' })).toBeEnabled()
  })
})
