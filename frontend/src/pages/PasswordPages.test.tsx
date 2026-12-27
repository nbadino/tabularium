// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import AcceptInvitePage from './AcceptInvitePage'
import SetPasswordPage from './SetPasswordPage'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async () => ({
    valid: true,
    username: 'mario',
    email: 'mario@example.com',
    expires_at: '2026-12-31T00:00:00Z',
  })),
  apiPost: vi.fn(async () => ({})),
}))

vi.mock('../app/auth', () => ({
  useAuth: () => ({
    user: { id: 2, username: 'mario', role: 'editor', active: true },
    acceptInvite: vi.fn(async () => {}),
    refresh: vi.fn(async () => {}),
  }),
}))

afterEach(() => {
  cleanup()
  window.history.replaceState(null, '', '/')
})

describe('AcceptInvitePage accessibility', () => {
  it('links short-password and mismatch errors via aria-describedby and role="alert"', async () => {
    const user = userEvent.setup()
    window.history.replaceState(null, '', '/invito?token=abc123')
    render(<AcceptInvitePage />)

    const newPw = await screen.findByLabelText('Nuova password')
    const confirmPw = screen.getByLabelText('Conferma password')
    expect(newPw).toHaveAttribute('autocomplete', 'new-password')
    expect(confirmPw).toHaveAttribute('autocomplete', 'new-password')

    await user.type(newPw, 'short')
    const shortAlert = screen.getByRole('alert')
    expect(shortAlert).toHaveTextContent(/8 caratteri/i)
    expect(newPw).toHaveAttribute('aria-invalid', 'true')
    expect(newPw).toHaveAttribute('aria-describedby', shortAlert.id)

    await user.type(confirmPw, 'different')
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(confirmPw).toHaveAttribute('aria-invalid', 'true')
    expect(confirmPw).toHaveAttribute('aria-describedby', alerts[1].id)
  })
})

describe('SetPasswordPage accessibility', () => {
  it('links short-password and mismatch errors via aria-describedby and role="alert"', async () => {
    const user = userEvent.setup()
    render(<SetPasswordPage />)

    const newPw = screen.getByLabelText('Nuova password')
    const confirmPw = screen.getByLabelText('Conferma nuova password')
    expect(newPw).toHaveAttribute('autocomplete', 'new-password')
    expect(confirmPw).toHaveAttribute('autocomplete', 'new-password')

    await user.type(newPw, 'abc')
    const shortAlert = screen.getByRole('alert')
    expect(shortAlert).toHaveTextContent(/8 caratteri/i)
    expect(newPw).toHaveAttribute('aria-invalid', 'true')
    expect(newPw).toHaveAttribute('aria-describedby', shortAlert.id)

    await user.type(confirmPw, 'xyz')
    const alerts = screen.getAllByRole('alert')
    expect(alerts).toHaveLength(2)
    expect(confirmPw).toHaveAttribute('aria-invalid', 'true')
    expect(confirmPw).toHaveAttribute('aria-describedby', alerts[1].id)
  })
})
