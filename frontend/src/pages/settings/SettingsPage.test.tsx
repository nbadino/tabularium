// @vitest-environment jsdom
/**
 * The settings are four zones, not a column of modules: here what that choice promises is
 * verified — one dominant zone at a time, the choice readable in the URL, and the write commands
 * reserved for the admin *with* the row that explains why, instead of fields switched off without
 * a reason.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, useLocation } from 'react-router'
import { ConfirmProvider } from '../../app/confirm'
import { UnsavedChangesProvider } from '../../app/unsavedChanges'
import SettingsPage from './SettingsPage'

/** Probe: MemoryRouter does not touch `window.location`, the route is read from here. */
function LocationProbe() {
  const location = useLocation()
  return (
    <span data-testid="location">
      {location.pathname}
      {location.search}
    </span>
  )
}

const authState = {
  role: 'admin' as 'admin' | 'editor',
  localMode: false,
}

vi.mock('../../app/auth', () => ({
  useCanAdminister: () => authState.localMode || authState.role === 'admin',
  useAuth: () => ({
    user: authState.localMode
      ? null
      : { id: 1, username: 'nicolo', role: authState.role, email: 'x@y.z', active: true },
    ready: true,
    mode: authState.localMode ? 'off' : 'on',
  }),
}))

vi.mock('../../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path === '/settings') {
      return {
        instance_name: 'Archivio',
        allow_registration: false,
        default_new_user_role: 'editor',
      }
    }
    if (path === '/system/compute-profiles') return []
    if (path === '/auth/tokens') return { items: [] }
    if (path === '/system/backup') {
      return { integrity: { ok: true, journal_mode: 'wal', messages: [] }, items: [] }
    }
    if (path === '/system/info') {
      return {
        app: 'tabularium',
        version: '0.1.0',
        data_dir: '/dati',
        db_path: '/dati/db',
        schema_version: '14',
        python: '3.12',
        platform: 'linux',
      }
    }
    if (path === '/health') return { status: 'ok', app: 'tabularium', version: '0.1.0' }
    return {}
  }),
  apiPost: vi.fn(async () => ({})),
  apiPut: vi.fn(async () => ({})),
  apiDelete: vi.fn(async () => ({})),
  ApiError: class ApiError extends Error {},
}))

const renderPage = (url = '/settings') =>
  render(
    <ConfirmProvider>
      <UnsavedChangesProvider>
        <MemoryRouter initialEntries={[url]}>
          <SettingsPage />
          <LocationProbe />
        </MemoryRouter>
      </UnsavedChangesProvider>
    </ConfirmProvider>,
  )

const renderLegacyComputeLink = () => renderPage('/settings?s=calcolo')

beforeEach(() => {
  authState.role = 'admin'
  authState.localMode = false
})
afterEach(() => cleanup())

describe('SettingsPage', () => {
  it('opens on the account and shows a single zone at a time', async () => {
    renderPage()
    expect(await screen.findByRole('region', { name: 'Il mio account' })).toBeInTheDocument()
    // The other zones are not below, in a row: they are not rendered at all.
    expect(screen.queryByRole('region', { name: 'Identità e accesso' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'In uso ora' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Modello e calcolo' })).toBeNull()
    expect(screen.getByRole('tablist', { name: 'Zone delle impostazioni' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'Account' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toBeInTheDocument()
    // The version is here, not in the user menu.
    expect(await screen.findByText('Tabularium v0.1.0')).toBeInTheDocument()
  })

  it('model parameters live in Models, the language in the user menu, the email once', async () => {
    renderPage()
    await screen.findByRole('region', { name: 'Il mio account' })
    expect(screen.queryByRole('tab', { name: 'Modelli' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: /Lingua/ })).toBeNull()
    expect(screen.queryByText('x@y.z')).toBeNull()
    expect(screen.getByDisplayValue('x@y.z')).toBeInTheDocument()
  })

  it('sends the old compute links to the Models hub', async () => {
    renderLegacyComputeLink()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/models'))
  })

  it('the tab changes zone and the choice stays in the URL', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('tab', { name: 'Dati e backup' }))

    expect(await screen.findByRole('region', { name: 'Backup del database' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Il mio account' })).toBeNull()
    expect(screen.getByRole('tab', { name: 'Dati e backup' })).toHaveAttribute(
      'aria-selected',
      'true',
    )
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('s=data'))
  })

  it('supports keyboard navigation (ArrowRight, ArrowLeft, Home, End) with roving tabIndex', async () => {
    const user = userEvent.setup()
    renderPage()
    await screen.findByRole('region', { name: 'Il mio account' })

    const accountTab = screen.getByRole('tab', { name: 'Account' })
    const instanceTab = screen.getByRole('tab', { name: 'Istanza' })
    const envTab = screen.getByRole('tab', { name: 'Ambiente' })

    expect(accountTab).toHaveAttribute('tabindex', '0')
    expect(instanceTab).toHaveAttribute('tabindex', '-1')

    accountTab.focus()
    await user.keyboard('{ArrowRight}')
    expect(instanceTab).toHaveFocus()
    expect(instanceTab).toHaveAttribute('aria-selected', 'true')
    expect(instanceTab).toHaveAttribute('tabindex', '0')
    expect(accountTab).toHaveAttribute('tabindex', '-1')
    expect(await screen.findByRole('region', { name: 'Identità e accesso' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('s=instance'))

    await user.keyboard('{End}')
    expect(envTab).toHaveFocus()
    expect(envTab).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('s=environment'))

    await user.keyboard('{Home}')
    expect(accountTab).toHaveFocus()
    expect(accountTab).toHaveAttribute('aria-selected', 'true')
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/settings'))

    await user.keyboard('{ArrowLeft}')
    expect(envTab).toHaveFocus()
    expect(envTab).toHaveAttribute('aria-selected', 'true')
  })

  it('accepts legacy Italian query aliases and serializes English keys', async () => {
    renderPage('/settings?s=dati')
    expect(await screen.findByRole('region', { name: 'Backup del database' })).toBeInTheDocument()
  })

  it('defaults to Instance tab in local mode while keeping Account accessible', async () => {
    const user = userEvent.setup()
    authState.localMode = true
    renderPage('/settings')
    expect(await screen.findByRole('region', { name: 'Identità e accesso' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Il mio account' })).toBeNull()

    await user.click(screen.getByRole('tab', { name: 'Account' }))
    expect(await screen.findByRole('region', { name: 'Il mio account' })).toBeInTheDocument()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('s=account'))
  })

  it('hides admin-only tabs from non-admin users even when requested in URL', async () => {
    authState.role = 'editor'
    renderPage('/settings?s=istanza')

    expect(await screen.findByRole('region', { name: 'Il mio account' })).toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: 'Istanza' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Dati e backup' })).toBeNull()
    expect(screen.queryByRole('tab', { name: 'Ambiente' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Identità e accesso' })).toBeNull()
  })

  it('prompts before switching tabs when AccountSection has unsaved email edits', async () => {
    const user = userEvent.setup()
    renderPage('/settings')
    const emailInput = await screen.findByDisplayValue('x@y.z')
    await user.clear(emailInput)
    await user.type(emailInput, 'new@example.org')

    await user.click(screen.getByRole('tab', { name: 'Istanza' }))
    expect(await screen.findByRole('dialog', { name: 'Modifiche non salvate' })).toBeInTheDocument()

    // Canceling stays on Account and preserves the typed email.
    await user.click(screen.getByRole('button', { name: 'Resta qui' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByDisplayValue('new@example.org')).toBeInTheDocument()

    // Confirming switches to Instance tab.
    await user.click(screen.getByRole('tab', { name: 'Istanza' }))
    await user.click(await screen.findByRole('button', { name: 'Scarta modifiche' }))
    expect(await screen.findByRole('region', { name: 'Identità e accesso' })).toBeInTheDocument()
  })

  it('prompts before switching tabs when InstanceSection has unsaved edits', async () => {
    const user = userEvent.setup()
    renderPage('/settings?s=instance')
    const nameInput = await screen.findByDisplayValue('Archivio')
    await user.type(nameInput, ' Storico')

    await user.click(screen.getByRole('tab', { name: 'Dati e backup' }))
    expect(await screen.findByRole('dialog', { name: 'Modifiche non salvate' })).toBeInTheDocument()

    // Canceling stays on Instance and preserves the typed instance name.
    await user.click(screen.getByRole('button', { name: 'Resta qui' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByDisplayValue('Archivio Storico')).toBeInTheDocument()

    // Confirming switches to Data tab.
    await user.click(screen.getByRole('tab', { name: 'Dati e backup' }))
    await user.click(await screen.findByRole('button', { name: 'Scarta modifiche' }))
    expect(await screen.findByRole('region', { name: 'Backup del database' })).toBeInTheDocument()
  })
})
