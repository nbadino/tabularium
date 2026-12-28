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
import { apiGet, apiPost, apiPut } from '../../lib/api'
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
  oidc_groups_claim: 'groups',
  oidc_group_role_map: {},
  oidc_sync_roles_on_login: false,
  oidc_client_secret_set: true,
}

vi.mock('../../lib/api', () => ({
  apiGet: vi.fn(async () => baseSettings),
  apiPost: vi.fn(async () => ({
    ok: true,
    issuer: 'https://idp.unito.it',
    authorization_endpoint: 'https://idp.unito.it/authorize',
    token_endpoint: 'https://idp.unito.it/token',
    userinfo_endpoint: 'https://idp.unito.it/userinfo',
    pkce_s256_supported: true,
    scopes_supported: ['openid', 'profile', 'email'],
    warnings: [],
    error_code: null,
    detail: null,
  })),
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

  it('tests the draft OIDC connection and renders success and failure results', async () => {
    const user = userEvent.setup()
    renderSection()
    const issuer = await screen.findByLabelText(/^Issuer/)
    await user.clear(issuer)
    await user.type(issuer, 'https://draft.unito.it')

    await user.click(screen.getByRole('button', { name: /Verifica connessione/i }))
    await waitFor(() =>
      expect(apiPost).toHaveBeenCalledWith('/settings/oidc/test', {
        issuer: 'https://draft.unito.it',
        client_id: 'client-1',
        scopes: 'openid profile email',
      }),
    )
    expect(await screen.findByRole('status')).toHaveTextContent(/Connessione al provider riuscita/i)
    expect(screen.getByText('https://idp.unito.it/userinfo')).toBeInTheDocument()
    expect(screen.getByText('Supportato')).toBeInTheDocument()

    vi.mocked(apiPost).mockResolvedValueOnce({
      ok: false,
      issuer: 'https://draft.unito.it',
      authorization_endpoint: 'https://draft.unito.it/authorize',
      token_endpoint: 'https://draft.unito.it/token',
      userinfo_endpoint: null,
      pkce_s256_supported: false,
      scopes_supported: ['openid'],
      warnings: [],
      error_code: 'oidc_discovery',
      detail: 'discovery document without userinfo_endpoint',
    })
    await user.click(screen.getByRole('button', { name: /Verifica connessione/i }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(/Verifica della connessione non riuscita/i)
    expect(alert).toHaveTextContent(/userinfo_endpoint/i)
  })

  it('adds, removes, and saves group-to-role mapping rows and sync checkbox', async () => {
    const user = userEvent.setup()
    vi.mocked(apiGet).mockResolvedValueOnce({
      ...baseSettings,
      oidc_groups_claim: 'groups',
      oidc_group_role_map: { obsolete: 'viewer' },
    })
    renderSection()
    const claimInput = await screen.findByLabelText(/^Claim dei gruppi/i)
    await user.clear(claimInput)
    await user.type(claimInput, 'roles')

    // Remove the pre-existing row
    await user.click(screen.getByRole('button', { name: /^Rimuovi$/i }))
    expect(screen.queryByDisplayValue('obsolete')).not.toBeInTheDocument()

    // Add a new row and set group + role
    await user.click(screen.getByRole('button', { name: /Aggiungi regola/i }))
    const groupInput = screen.getByLabelText(/^Nome del gruppo/i)
    await user.type(groupInput, 'team-admins')
    await user.click(screen.getByRole('combobox', { name: /^Ruolo Tabularium/i }))
    await user.click(screen.getByRole('option', { name: /^Amministratore$/i }))

    // Opt into role sync on login
    await user.click(screen.getByLabelText(/Sincronizza il ruolo ad ogni accesso SSO/i))
    await user.click(screen.getByRole('button', { name: /Salva impostazioni/i }))

    await waitFor(() => expect(apiPut).toHaveBeenCalled())
    const payload = vi.mocked(apiPut).mock.calls[0][1] as Record<string, unknown>
    expect(payload.oidc_groups_claim).toBe('roles')
    expect(payload.oidc_group_role_map).toEqual({ 'team-admins': 'admin' })
    expect(payload.oidc_sync_roles_on_login).toBe(true)
  })

  it('ignores an in-flight OIDC test response after the issuer is edited', async () => {
    const user = userEvent.setup()
    let resolveTest!: (value: unknown) => void
    vi.mocked(apiPost).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTest = resolve
        }),
    )

    renderSection()
    const issuer = await screen.findByLabelText(/^Issuer/)
    const testButton = screen.getByRole('button', { name: /Verifica connessione/i })
    await user.click(testButton)
    expect(testButton).toBeDisabled()

    await user.type(issuer, '/v2')
    expect(testButton).toBeEnabled()

    resolveTest({
      ok: true,
      issuer: 'https://idp.unito.it',
      authorization_endpoint: 'https://idp.unito.it/authorize',
      token_endpoint: 'https://idp.unito.it/token',
      userinfo_endpoint: 'https://idp.unito.it/userinfo',
      pkce_s256_supported: true,
      scopes_supported: ['openid'],
      warnings: [],
      error_code: null,
      detail: null,
    })

    await new Promise((r) => setTimeout(r, 0))
    expect(screen.queryByText(/Connessione al provider riuscita/i)).not.toBeInTheDocument()
  })

  it('falls back to error_code when failure detail is an empty string', async () => {
    const user = userEvent.setup()
    vi.mocked(apiPost).mockResolvedValueOnce({
      ok: false,
      issuer: 'https://idp.unito.it',
      authorization_endpoint: null,
      token_endpoint: null,
      userinfo_endpoint: null,
      pkce_s256_supported: null,
      scopes_supported: [],
      warnings: [],
      error_code: 'oidc_discovery',
      detail: '',
    })

    renderSection()
    await screen.findByLabelText(/^Issuer/)
    await user.click(screen.getByRole('button', { name: /Verifica connessione/i }))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('oidc_discovery')
  })
})
