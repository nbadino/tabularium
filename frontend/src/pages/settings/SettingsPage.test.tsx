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

const role = { current: 'admin' as 'admin' | 'editor' }

vi.mock('../../app/auth', () => ({
  useCanAdminister: () => role.current === 'admin',
  useAuth: () => ({
    user: { id: 1, username: 'nicolo', role: role.current, email: 'x@y.z', active: true },
    ready: true,
    mode: 'on',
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

const renderPage = () =>
  render(
    <MemoryRouter initialEntries={['/impostazioni']}>
      <SettingsPage />
      <LocationProbe />
    </MemoryRouter>,
  )

const renderLegacyComputeLink = () =>
  render(
    <MemoryRouter initialEntries={['/impostazioni?s=calcolo']}>
      <SettingsPage />
      <LocationProbe />
    </MemoryRouter>,
  )

beforeEach(() => {
  role.current = 'admin'
})
afterEach(() => cleanup())

describe('SettingsPage', () => {
  it('opens on the account and shows a single zone at a time', async () => {
    renderPage()
    expect(await screen.findByRole('region', { name: 'Il mio account' })).toBeInTheDocument()
    // The other zones are not below, in a row: they are not rendered at all.
    expect(screen.queryByRole('region', { name: 'Identità e accesso' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'In uso ora' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Modello e calcolo' })).toBeNull()
    // The version is here, not in the user menu.
    expect(await screen.findByText('Tabularium v0.1.0')).toBeInTheDocument()
  })

  it('model parameters live in Models, the language in the user menu, the email once', async () => {
    renderPage()
    await screen.findByRole('region', { name: 'Il mio account' })
    expect(screen.queryByRole('button', { name: 'Modelli' })).toBeNull()
    expect(screen.queryByRole('combobox', { name: /Lingua/ })).toBeNull()
    expect(screen.queryByText('x@y.z')).toBeNull()
    expect(screen.getByDisplayValue('x@y.z')).toBeInTheDocument()
  })

  it('sends the old compute links to the Models hub', async () => {
    renderLegacyComputeLink()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/modelli'))
  })

  it('the tab changes zone and the choice stays in the URL', async () => {
    const user = userEvent.setup()
    renderPage()
    await user.click(screen.getByRole('button', { name: 'Dati e backup' }))

    expect(await screen.findByRole('region', { name: 'Backup del database' })).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Il mio account' })).toBeNull()
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('s=dati'))
  })

  it('hides admin-only tabs from non-admin users even when requested in URL', async () => {
    role.current = 'editor'
    render(
      <MemoryRouter initialEntries={['/impostazioni?s=istanza']}>
        <SettingsPage />
        <LocationProbe />
      </MemoryRouter>,
    )

    expect(await screen.findByRole('region', { name: 'Il mio account' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Istanza' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Dati e backup' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Ambiente' })).toBeNull()
    expect(screen.queryByRole('region', { name: 'Identità e accesso' })).toBeNull()
  })
})
