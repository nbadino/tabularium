// @vitest-environment jsdom
/** A token is read-only and expires unless chosen otherwise, and is shown only when created. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, expect, it, vi } from 'vitest'
import { setLocale } from '../../i18n'
import ApiTokens from './ApiTokens'

const h = vi.hoisted(() => ({ items: [] as object[], posted: null as unknown, deleted: '' }))
vi.mock('../../app/confirm', () => ({ useConfirm: () => async () => true }))
vi.mock('../../lib/api', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(async () => ({ items: h.items })),
  apiPost: vi.fn(async (_: string, body: unknown) => {
    h.posted = body
    const token = {
      id: 3,
      name: 'R',
      scope: 'read',
      created_at: '2026-12-01T00:00:00+00:00',
      expires_at: null,
      last_used_at: null,
    }
    h.items = [token]
    return { ...token, token: 'tab_secret' }
  }),
  apiDelete: vi.fn(async (path: string) => {
    h.deleted = path
    h.items = []
  }),
}))
beforeAll(() => setLocale('en'))
afterEach(cleanup)

it('creates with safe defaults, shows the token once, revokes it', async () => {
  render(<ApiTokens />)
  fireEvent.change(screen.getByLabelText('Token name'), { target: { value: ' R ' } })
  fireEvent.click(screen.getByRole('button', { name: 'Create the token' }))
  expect(await screen.findByDisplayValue('tab_secret')).toBeTruthy()
  expect(h.posted).toEqual({ name: 'R', scope: 'read', expires_days: 90 })
  fireEvent.click(await screen.findByRole('button', { name: 'Revoke' }))
  await waitFor(() => expect(h.deleted).toBe('/auth/tokens/3'))
  await waitFor(() => expect(screen.queryByDisplayValue('tab_secret')).toBeNull())
})
