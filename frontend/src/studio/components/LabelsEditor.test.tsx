// @vitest-environment jsdom
/**
 * Classes editor: it shows the origin (public/custom), tells the defaults from the custom ones,
 * and saves **only** the project's custom ones.
 */

import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'

vi.mock('../../lib/api', () => ({ apiPut: vi.fn() }))
vi.mock('../../app/models/names', () => ({
  useModelNames: () => (id: string | null | undefined) => id ?? null,
}))

import { apiPut } from '../../lib/api'
import type { LabelDef } from '../../lib/types'
import LabelsEditor from './LabelsEditor'

const mockPut = vi.mocked(apiPut)

function label(patch: Partial<LabelDef>): LabelDef {
  return {
    name: 'X',
    color: '#4a5560',
    short: 'X',
    prompt_kind: 'text',
    prompt: 'p',
    origin: 'custom',
    builtin: false,
    aliases: [],
    known_models: [],
    ...patch,
  }
}

const LABELS: LabelDef[] = [
  label({ name: 'Title', origin: 'public', builtin: true, known_models: ['paddleocr-vl'] }),
  label({ name: 'Issue-date', origin: 'custom', builtin: true, known_models: [] }),
  label({ name: 'Vessel-name', origin: 'custom', builtin: false }),
]

afterEach(() => {
  cleanup()
  mockPut.mockReset()
})

describe('LabelsEditor', () => {
  it("shows the classes' origin and tells default from custom", () => {
    render(<LabelsEditor projectId={7} labels={LABELS} onSaved={() => {}} />)
    expect(screen.getByText('già nota al modello')).toBeTruthy() // Title, pubblica
    // Issue-date is custom but a default; Vessel-name is custom of the project.
    expect(screen.getAllByText('da apprendere').length).toBe(2)
    expect(screen.getAllByText('di default').length).toBe(2)
    // The custom class can be removed; the defaults cannot.
    expect(screen.getAllByRole('button', { name: 'Rimuovi' }).length).toBe(1)
  })

  it('adds a class and saves only the custom ones', async () => {
    const user = userEvent.setup()
    const onSaved = vi.fn()
    mockPut.mockResolvedValue({ labels: LABELS } as never)

    render(<LabelsEditor projectId={7} labels={LABELS} onSaved={onSaved} />)

    await user.click(screen.getByRole('button', { name: 'Aggiungi classe' }))
    await user.type(screen.getByPlaceholderText('Es. Nome-nave'), 'Port-of-call')
    await user.type(screen.getByPlaceholderText('VSL'), 'PRT')
    await user.type(
      screen.getByPlaceholderText('Es. Trascrivi il testo contenuto nell’immagine.'),
      'text',
    )
    await user.type(screen.getByPlaceholderText('tabella, Table_document, griglia'), 'port_name')
    await user.click(screen.getByRole('button', { name: 'Aggiungi classe' }))

    await user.click(screen.getByRole('button', { name: 'Salva classi' }))

    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1))
    const [path, body] = mockPut.mock.calls[0] as unknown as [
      string,
      { labels: Array<{ name: string; aliases: string[] }> },
    ]
    expect(path).toBe('/projects/7/labels')
    const names = body.labels.map((l) => l.name)
    expect(names).toEqual(['Vessel-name', 'Port-of-call'])
    // The native synonym travels in the payload: it is the project's bridge.
    expect(body.labels[1].aliases).toEqual(['port_name'])
    expect(onSaved).toHaveBeenCalled()
  })

  it('blocks saving the draft with an invalid name', async () => {
    const user = userEvent.setup()
    render(<LabelsEditor projectId={7} labels={LABELS} onSaved={() => {}} />)

    await user.click(screen.getByRole('button', { name: 'Aggiungi classe' }))
    await user.type(screen.getByPlaceholderText('Es. Nome-nave'), '1bad')
    await user.type(screen.getByPlaceholderText('VSL'), 'BAD')
    await user.type(
      screen.getByPlaceholderText('Es. Trascrivi il testo contenuto nell’immagine.'),
      'text',
    )
    // The draft's confirm button stays off as long as the name is invalid.
    expect(screen.getByRole('button', { name: 'Aggiungi classe' })).toBeDisabled()
    expect(screen.getByRole('group', { name: 'Colore' }).tagName).toBe('FIELDSET')
    expect(screen.getByRole('textbox', { name: 'Codice colore esadecimale' })).toBeInTheDocument()
  })

  it('registers beforeunload while a draft or custom list edit is unsaved', async () => {
    const user = userEvent.setup()
    render(<LabelsEditor projectId={7} labels={LABELS} onSaved={() => {}} />)

    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)

    await user.click(screen.getByRole('button', { name: 'Aggiungi classe' }))
    await user.type(screen.getByPlaceholderText('Es. Nome-nave'), 'Port-of-call')

    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)
  })
})
