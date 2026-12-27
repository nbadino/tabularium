// @vitest-environment jsdom
/**
 * Quick creation of a class: it declares the project scope and writes with `POST /labels` (a
 * single class).
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'

vi.mock('../../lib/api', () => ({ apiPost: vi.fn() }))

import { apiPost } from '../../lib/api'
import type { LabelDef } from '../../lib/types'
import NewLabelDialog from './NewLabelDialog'

const mockPost = vi.mocked(apiPost)

afterEach(() => {
  cleanup()
  mockPost.mockReset()
})

const EXISTING: LabelDef[] = [
  {
    name: 'Title',
    color: '#5c4033',
    short: 'TTL',
    prompt_kind: 'text',
    prompt: 't',
    origin: 'public',
    builtin: true,
    aliases: [],
    known_models: [],
  },
]

describe('NewLabelDialog', () => {
  it('declares the project scope and creates a single class', async () => {
    const user = userEvent.setup()
    const onCreated = vi.fn()
    mockPost.mockResolvedValue({ labels: EXISTING } as never)

    render(
      <NewLabelDialog
        projectId={5}
        existingNames={EXISTING.map((l) => l.name)}
        onClose={() => {}}
        onCreated={onCreated}
      />,
    )

    // The scope note is visible before creating.
    expect(screen.getByText(/a livello di progetto/i)).toBeTruthy()

    await user.type(screen.getByPlaceholderText('Es. Nome-nave'), 'Vessel-name')
    await user.type(screen.getByPlaceholderText('VSL'), 'VSL')
    await user.type(
      screen.getByPlaceholderText('Es. Trascrivi il testo contenuto nell’immagine.'),
      'text',
    )
    await user.click(screen.getByRole('button', { name: 'Crea' }))

    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1))
    const [path, body] = mockPost.mock.calls[0] as unknown as [string, { name: string }]
    expect(path).toBe('/projects/5/labels')
    expect(body.name).toBe('Vessel-name')
    expect(onCreated).toHaveBeenCalledWith(EXISTING, 'Vessel-name')
  })

  it('does not show red errors as soon as it opens', () => {
    render(
      <NewLabelDialog
        projectId={5}
        existingNames={['Title']}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    )
    expect(screen.queryByText(/Nome non valido/)).toBeNull()
    expect(screen.queryByText(/Abbreviazione:/)).toBeNull()
    expect(screen.queryByText(/Questo tipo richiede un prompt/)).toBeNull()
  })

  it('does not create with a name that already exists', async () => {
    const user = userEvent.setup()
    render(
      <NewLabelDialog
        projectId={5}
        existingNames={['Title']}
        onClose={() => {}}
        onCreated={() => {}}
      />,
    )
    await user.type(screen.getByPlaceholderText('Es. Nome-nave'), 'Title')
    await user.type(screen.getByPlaceholderText('VSL'), 'TTL')
    await user.type(
      screen.getByPlaceholderText('Es. Trascrivi il testo contenuto nell’immagine.'),
      'text',
    )
    expect(screen.getByRole('button', { name: 'Crea' })).toBeDisabled()
  })
})
