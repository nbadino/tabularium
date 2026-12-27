// @vitest-environment jsdom
/** An expired session asks to sign in again without throwing away the page and what was typed. */

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import AuthGate from './AuthGate'

const user = { id: 1, username: 'anna', role: 'editor', must_change_password: false }
vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async () => ({
    auth_enabled: true,
    needs_setup: false,
    allow_registration: false,
    instance_name: '',
    user,
    oidc_enabled: false,
    oidc_button_label: '',
  })),
  apiPost: vi.fn(async () => user),
  apiPatch: vi.fn(),
  ApiError: class ApiError extends Error {},
}))
afterEach(cleanup)

it('keeps the typed text under the login and gives it back', async () => {
  render(
    <AuthGate>
      <textarea aria-label="work" />
    </AuthGate>,
  )
  const work = await screen.findByLabelText<HTMLTextAreaElement>('work')
  fireEvent.change(work, { target: { value: 'typed' } })
  window.dispatchEvent(new Event('tabularium:unauthorized'))
  const password = await screen.findByLabelText(/^Password/)
  expect(work.closest('[inert]')).not.toBeNull()
  fireEvent.change(screen.getByLabelText(/Nome utente|Utente/), { target: { value: 'anna' } })
  fireEvent.change(password, { target: { value: 'secret-123' } })
  fireEvent.submit(password.closest('form')!)
  await waitFor(() => expect(screen.queryByLabelText(/^Password/)).not.toBeInTheDocument())
  expect(screen.getByLabelText('work')).toBe(work)
  expect(work).toHaveValue('typed')
  expect(work.closest('[inert]')).toBeNull()
})
