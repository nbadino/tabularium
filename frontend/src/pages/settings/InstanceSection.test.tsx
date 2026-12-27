// @vitest-environment jsdom
/**
 * OIDC is configured by the administrator from this panel, and the client secret is
 * write-only: it is sent when typed, never rendered back.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { apiGet, apiPut } from '../../lib/api'
import InstanceSection from './InstanceSection'

vi.mock('../../app/auth', () => ({
  useAuth: () => ({ enabled: true }),
}))

const baseSettings = {
  instance_name: 'Archivio',
  allow_registration: false,
  default_new_user_role: 'editor',
  oidc_enabled: true,
  oidc_issuer: 'https://idp.unito.it',
  oidc_client_id: 'client-1',
  oidc_scopes: 'openid profile email',
  oidc_allowed_domains: ['unito.it'],
  oidc_button_label: 'Accedi con Unito',
  oidc_client_secret_set: true,
}

vi.mock('../../lib/api', () => ({
  apiGet: vi.fn(async () => baseSettings),
  apiPut: vi.fn(async (_path: string, payload: Record<string, unknown>) => ({
    ...baseSettings,
    ...payload,
    oidc_client_secret_set: true,
  })),
}))

const renderSection = () =>
  render(
    <MemoryRouter>
      <InstanceSection isAdmin />
    </MemoryRouter>,
  )

beforeEach(() => vi.clearAllMocks())
afterEach(cleanup)

describe('InstanceSection — OIDC', () => {
  it('saves the secret only once and the domains as a list', async () => {
    const user = userEvent.setup()
    renderSection()
    await screen.findByLabelText(/^Issuer/)

    await user.type(await screen.findByLabelText(/^Client secret/), 'nuovo-secret')
    const domains = screen.getByLabelText(/^Domini ammessi/)
    await user.clear(domains)
    await user.type(domains, 'unito.it, ateneo.it')
    await user.click(screen.getByRole('button', { name: /Salva impostazioni/i }))

    await waitFor(() => expect(apiPut).toHaveBeenCalled())
    const payload = vi.mocked(apiPut).mock.calls[0][1] as Record<string, unknown>
    expect(payload.oidc_client_secret).toBe('nuovo-secret')
    expect(payload.oidc_allowed_domains).toEqual(['unito.it', 'ateneo.it'])
    expect(payload).not.toHaveProperty('oidc_client_secret_set')
  })

  it('does not let an active OIDC be saved without an issuer', async () => {
    const user = userEvent.setup()
    vi.mocked(apiGet).mockResolvedValueOnce({ ...baseSettings, oidc_issuer: '' })
    renderSection()
    const issuer = await screen.findByLabelText(/^Issuer/)
    await user.clear(issuer)
    const oidcAlert = await screen.findByRole('alert')
    expect(oidcAlert).toHaveTextContent(/servono issuer e client ID/i)
    expect(issuer).toHaveAttribute('aria-invalid', 'true')
    expect((issuer.getAttribute('aria-describedby') ?? '').split(/\s+/)).toContain(oidcAlert.id)
    // instance_name remains valid when only OIDC is incomplete
    const instanceName = screen.getByLabelText(/^Nome dell’istanza/i)
    expect(instanceName).not.toHaveAttribute('aria-invalid', 'true')
    expect(screen.getByRole('button', { name: /Salva impostazioni/i })).toBeDisabled()
  })

  it('marks instance_name invalid only when blank and keeps clear-secret checkbox outside password label', async () => {
    const user = userEvent.setup()
    renderSection()
    const instanceName = await screen.findByLabelText(/^Nome dell’istanza/i)
    const secretInput = screen.getByLabelText(/^Client secret/i)
    const clearCheckbox = screen.getByLabelText(/Rimuovi il secret salvato/i)
    expect(secretInput.closest('label')).toBeNull()
    expect(clearCheckbox.closest('label')).not.toContainElement(secretInput)

    await user.clear(instanceName)
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent(/Inserisci un nome per l’istanza/i)
    expect(instanceName).toHaveAttribute('aria-invalid', 'true')
    expect(instanceName).toHaveAttribute('aria-describedby', alert.id)
  })
})
