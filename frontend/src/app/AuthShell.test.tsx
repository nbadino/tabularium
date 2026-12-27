// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../i18n'
import AcceptInvitePage from '../pages/AcceptInvitePage'
import LoginPage from '../pages/LoginPage'
import SetPasswordPage from '../pages/SetPasswordPage'
import SetupPage from '../pages/SetupPage'
import { AuthShell } from './AuthShell'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(() => new Promise(() => {})),
  apiPost: vi.fn(),
  ApiError: class extends Error {},
}))

vi.mock('./auth', () => ({
  useAuth: () => ({
    user: {
      id: 1,
      username: 'alice',
      role: 'editor',
      active: true,
      must_change_password: true,
      created_at: '2026-01-01',
    },
    instanceName: 'Tabularium',
    allowRegistration: false,
    oidcEnabled: false,
    oidcButtonLabel: '',
    login: vi.fn(),
    register: vi.fn(),
    setup: vi.fn(),
    acceptInvite: vi.fn(),
    refresh: vi.fn(),
  }),
  bootstrap: vi.fn(async () => {}),
}))

afterEach(() => {
  cleanup()
  setLocale('it')
  document.title = ''
})

describe('AuthShell and standalone auth pages', () => {
  it('renders a focusable main landmark, one h1, LocaleSwitch, and sets document.title', () => {
    render(
      <AuthShell title="Accedi" subtitle="Inserisci le credenziali">
        <p>Form</p>
      </AuthShell>,
    )
    const main = screen.getByRole('main')
    expect(main).toHaveAttribute('id', 'contenuto')
    expect(main).toHaveAttribute('tabindex', '-1')
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
    expect(screen.getByRole('heading', { level: 1, name: 'Accedi' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Lingua' })).toBeInTheDocument()
    expect(document.title).toBe('Accedi — Tabularium')
  })

  it.each([
    ['AcceptInvitePage', () => <AcceptInvitePage />, 'Invito'],
    ['SetPasswordPage', () => <SetPasswordPage />, 'Scegli una nuova password'],
    ['LoginPage', () => <LoginPage />, 'Accesso'],
    ['SetupPage', () => <SetupPage />, 'Prima configurazione'],
  ])(
    '%s wraps content in main#contenuto with one h1 and a descriptive title',
    (_name, renderPage, expectedTitle) => {
      render(renderPage())
      const main = screen.getByRole('main')
      expect(main).toHaveAttribute('id', 'contenuto')
      expect(main).toHaveAttribute('tabindex', '-1')
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1)
      expect(screen.getByRole('group', { name: 'Lingua' })).toBeInTheDocument()
      expect(document.title).toBe(`${expectedTitle} — Tabularium`)
    },
  )
})
