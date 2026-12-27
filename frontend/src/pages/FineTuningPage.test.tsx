// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { apiGet } from '../lib/api'
import FineTuningPage from './FineTuningPage'

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiGet: vi.fn(),
}))
let built = false
let fail = false
let training: Record<string, unknown> = { active: false, run: null }
beforeEach(() => {
  built = false
  fail = false
  training = { active: false, run: null }
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/projects') return { items: [{ id: 1, name: 'Registro', pages_count: 3 }] }
    if (path.endsWith('/workflow'))
      return { total_pages: 3, approved_pages: 0, counts: { new: 3 }, next_page: { id: 4 } }
    if (path.endsWith('/datasets')) {
      if (fail) throw new Error('Network unavailable')
      return { built, report: built ? { pages: { with_blocks: 1 } } : null }
    }
    return training
  })
})
afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

it('with drafts only it proposes a corrected sample and keeps all the tools visible', async () => {
  render(
    <MemoryRouter>
      <FineTuningPage />
    </MemoryRouter>,
  )
  await screen.findByRole('heading', { name: 'Prepara un campione corretto' })
  expect(screen.getByRole('link', { name: 'Apri lo Studio' })).toHaveAttribute(
    'href',
    '/progetti/1/studio?page=4',
  )
  expect(screen.getByRole('link', { name: /2 · Addestra/ })).toHaveAttribute(
    'href',
    '/progetti/1/fine-tuning/addestra',
  )
  expect(screen.getByRole('link', { name: /3 · Valuta la qualità/ })).toBeInTheDocument()
  expect(screen.getByText('0 pagine approvate')).toBeInTheDocument()
})

it('with useful data it proposes the training configuration without requiring the whole corpus approved', async () => {
  built = true
  render(
    <MemoryRouter>
      <FineTuningPage />
    </MemoryRouter>,
  )
  await screen.findByRole('heading', { name: 'Configura l’addestramento' })
  expect(screen.getByText('Dataset disponibile')).toBeInTheDocument()
})

it('a loading error is not described as missing data', async () => {
  fail = true
  render(
    <MemoryRouter>
      <FineTuningPage />
    </MemoryRouter>,
  )
  await screen.findByRole('button', { name: 'Riprova a caricare lo stato' })
  expect(
    screen.queryByRole('heading', { name: 'Prepara un campione corretto' }),
  ).not.toBeInTheDocument()
  expect(screen.queryByText('Nessuna run registrata')).not.toBeInTheDocument()
})

it('a finished run with failed preparation goes back to the checkpoint instead of proposing evaluation', async () => {
  built = true
  training = { active: false, run: { state: 'finished', prepare_job: { state: 'failed' } } }
  render(
    <MemoryRouter>
      <FineTuningPage />
    </MemoryRouter>,
  )
  await screen.findByRole('heading', { name: 'Prepara il modello addestrato' })
  expect(screen.getByRole('link', { name: 'Prepara e registra il modello' })).toHaveAttribute(
    'href',
    '/progetti/1/fine-tuning/addestra',
  )
})

it('a registered checkpoint points to its own inference setup before evaluation', async () => {
  built = true
  training = {
    active: false,
    run: { state: 'finished', prepare_job: { state: 'finished', model_id: 'custom-trained-42' } },
  }
  render(
    <MemoryRouter>
      <FineTuningPage />
    </MemoryRouter>,
  )
  await screen.findByRole('heading', { name: 'Scegli dove eseguire il modello addestrato' })
  expect(screen.getByRole('link', { name: 'Servi il modello' })).toHaveAttribute(
    'href',
    '/modelli?modello=custom-trained-42&passo=dove',
  )
})

it('shows the Compare models step and tells the state of dataset and evaluation with approved pages', async () => {
  vi.mocked(apiGet).mockImplementation(async (path) => {
    if (path === '/projects') return { items: [{ id: 1, name: 'Registro', pages_count: 3 }] }
    if (path.endsWith('/workflow'))
      return { total_pages: 3, approved_pages: 1, counts: { approved: 1 }, next_page: { id: 4 } }
    if (path.endsWith('/datasets')) return { built: false, report: null }
    return { active: false, run: null }
  })
  render(
    <MemoryRouter>
      <FineTuningPage />
    </MemoryRouter>,
  )
  expect(await screen.findByRole('link', { name: /Confronta modelli/ })).toHaveAttribute(
    'href',
    '/progetti/1/fine-tuning/confronta',
  )
  expect(screen.getByText('Dataset non costruito · 1 pagina approvata')).toBeInTheDocument()
  expect(screen.getByText('Nessuna valutazione · 1 pagina approvata')).toBeInTheDocument()
})
