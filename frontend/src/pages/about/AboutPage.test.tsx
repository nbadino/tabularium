// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AboutPage from './AboutPage'
import { mismatches, ROWS } from './adenTrade'

const api = vi.hoisted(() => ({ apiGet: vi.fn() }))
vi.mock('../../lib/api', async (original) => ({ ...(await original<object>()), ...api }))

const MODELS = [
  {
    adapter_id: 'a',
    display_name: 'Alpha',
    nvidia: 'vllm',
    apple: 'unavailable',
    rented: 'rented',
    training: 'verified',
  },
  {
    adapter_id: 'b',
    display_name: 'Beta',
    nvidia: 'onnxruntime',
    apple: 'onnxruntime',
    rented: 'unavailable',
    training: 'unavailable',
  },
]

describe('AboutPage', () => {
  beforeEach(() => {
    api.apiGet.mockImplementation(async (path: string) =>
      path === '/health'
        ? { status: 'ok', app: 'tabularium', version: '9.9.9' }
        : { items: MODELS },
    )
  })
  afterEach(cleanup)

  it('names the running version', async () => {
    render(<AboutPage />)
    expect(await screen.findByText('Tabularium 9.9.9')).toBeInTheDocument()
  })

  it('the transcribed example adds up, and an edited digit is reported by the sums that use it', () => {
    expect(mismatches(ROWS.map((r) => r.values))).toEqual([])
    render(<AboutPage />)
    expect(screen.getByText('15 somme corrette su 15')).toBeInTheDocument()
    const smudged = screen.getByRole('textbox', { name: 'Importazioni, Totale, 1908-09' })
    fireEvent.change(smudged, { target: { value: '3380386' } })
    // The total itself and the grand total that adds it.
    expect(screen.getByText('13 somme corrette su 15')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Ripristina' }))
    expect(screen.getByText('15 somme corrette su 15')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Ripristina' })).not.toBeInTheDocument()
  })

  it('each path lists its own steps', () => {
    render(<AboutPage />)
    expect(screen.getByRole('button', { name: /^Importa le pagine/ })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Affinare un modello' }))
    expect(screen.queryByRole('button', { name: /^Importa le pagine/ })).not.toBeInTheDocument()
    expect(
      screen.getByRole('button', { name: /^Riconosci con il tuo modello/ }),
    ).toBeInTheDocument()
  })

  it('says in words how each model runs on the chosen hardware', async () => {
    render(<AboutPage />)
    const alpha = (await screen.findByText('Alpha')).closest('li')!
    expect(within(alpha).getByText('vLLM')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Apple Silicon' }))
    expect(within(alpha).getByText('non disponibile')).toBeInTheDocument()
    expect(screen.getByText('1 modelli su 2.')).toBeInTheDocument()
  })

  it('keeps the page readable when the model list cannot be read', async () => {
    api.apiGet.mockRejectedValue(new Error('down'))
    render(<AboutPage />)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(within(screen.getByRole('contentinfo')).getByText('Tabularium')).toBeInTheDocument()
  })
})
