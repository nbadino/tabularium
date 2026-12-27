// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { SavedModelsSection } from '../app/models/SavedModelsSection'
import { setLocale } from '../i18n'
import { TestQueryProvider } from '../test/queryWrapper'

// An editor on the Lloyd's instance: the admin saved OCRia-1 and Gemini 4 Argon with
// their own keys. The editor has added a key for Argon only.
const state = { ocriaKey: false }
const puts: { path: string; body: unknown }[] = []
const deletes: string[] = []
vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path === '/consensus/profiles') {
      return {
        items: [
          {
            id: 1,
            name: 'Gemini 4 Argon',
            model_adapter_id: 'gemini-argon',
            served_model_name: 'gemini-4-argon',
            key_required: true,
            has_key: true,
          },
          {
            id: 3,
            name: 'OCRia-1',
            model_adapter_id: 'llamaindex-ocria-1',
            served_model_name: 'ocria-1',
            key_required: true,
            has_key: state.ocriaKey,
          },
        ],
      }
    }
    return {}
  }),
  apiPost: vi.fn(),
  apiPut: vi.fn(async (path: string, body: unknown) => {
    puts.push({ path, body })
    state.ocriaKey = true
    return { id: 3, key_required: true, has_key: true }
  }),
  apiDelete: vi.fn(async (path: string) => {
    deletes.push(path)
    return undefined
  }),
}))
vi.mock('../app/confirm', () => ({ useConfirm: () => async () => true }))

afterEach(() => {
  cleanup()
  state.ocriaKey = false
  puts.length = 0
  deletes.length = 0
})

describe('SavedModelsSection: each user adds their own key in Models hub', () => {
  it('shows key status per saved model, lets editors add/remove their own key, and never displays the key', async () => {
    setLocale('it')
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <SavedModelsSection canManage={false} canEditKeys={true} currentModel="" />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    const ocria = (await screen.findByText('OCRia-1')).closest('li')!
    const argon = screen.getByText('Gemini 4 Argon').closest('li')!
    expect(within(argon).getByText('La tua chiave: aggiunta')).toBeInTheDocument()
    expect(within(ocria).getByText('Aggiungi la tua chiave API per usarlo')).toBeInTheDocument()
    // Non-admin editors cannot save or delete models
    expect(screen.queryByTestId('save-model')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Elimina' })).toBeNull()

    await userEvent.click(within(ocria).getByRole('button', { name: 'Aggiungi la tua chiave' }))
    const input = within(ocria).getByLabelText('La tua chiave API per OCRia-1')
    expect(input).toHaveAttribute('type', 'password')
    await userEvent.type(input, 'llx-mine')
    await userEvent.click(within(ocria).getByRole('button', { name: 'Salva la chiave' }))

    expect(puts).toEqual([{ path: '/consensus/profiles/3/key', body: { api_key: 'llx-mine' } }])
    const updated = (await screen.findAllByText('La tua chiave: aggiunta')).map((el) =>
      el.closest('li'),
    )
    expect(updated).toHaveLength(2)
    expect(document.body.textContent).not.toContain('llx-mine')

    await userEvent.click(
      within(screen.getByText('OCRia-1').closest('li')!).getByRole('button', { name: 'Rimuovi' }),
    )
    expect(deletes).toEqual(['/consensus/profiles/3/key'])
  })
})
