// @vitest-environment jsdom
/**
 * The SSO button exists only when an administrator enabled a provider, and a failed
 * round trip comes back as a code that the page translates.
 */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import LoginPage from './LoginPage'

const state = vi.hoisted(() => ({
  oidcEnabled: true,
  oidcButtonLabel: 'Accedi con Unito',
}))

vi.mock('../app/auth', () => ({
  useAuth: () => ({
    instanceName: 'Archivio',
    allowRegistration: false,
    oidcEnabled: state.oidcEnabled,
    oidcButtonLabel: state.oidcButtonLabel,
    login: vi.fn(),
    register: vi.fn(),
  }),
}))

beforeEach(() => {
  state.oidcEnabled = true
  state.oidcButtonLabel = 'Accedi con Unito'
  window.history.pushState({}, '', '/')
})

afterEach(cleanup)

describe('LoginPage — identity provider', () => {
  it("offers the university's button when the administrator has enabled it", () => {
    render(<LoginPage />)
    const link = screen.getByRole('link', { name: 'Accedi con Unito' })
    expect(link).toHaveAttribute('href', '/api/auth/oidc/start')
  })

  it('does not show the button when OIDC is not configured', () => {
    state.oidcEnabled = false
    render(<LoginPage />)
    expect(screen.queryByRole('link', { name: /Unito/ })).not.toBeInTheDocument()
  })

  it('explains a refusal by domain without showing a code', () => {
    window.history.pushState({}, '', '/?auth_error=oidc_domain')
    render(<LoginPage />)
    expect(screen.getByRole('alert')).toHaveTextContent(/dominio ammesso/i)
    expect(screen.getByRole('alert')).not.toHaveTextContent('oidc_domain')
  })

  it('keeps sign-in button enabled and shows password toggle and recovery help', () => {
    render(<LoginPage />)
    expect(screen.getByRole('button', { name: 'Accedi' })).not.toBeDisabled()
    expect(screen.getByRole('button', { name: 'Mostra password' })).toBeInTheDocument()
    expect(screen.getByText(/reset-password/i)).toBeInTheDocument()
  })
})
