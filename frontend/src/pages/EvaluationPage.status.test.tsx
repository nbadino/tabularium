// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { TestQueryProvider } from '../test/queryWrapper'
import EvaluationPage from './EvaluationPage'

const layout = { n_gt: 2, n_pred: 3, matched: 2, precision: 1, recall: 1, mean_iou_of_matched: 0.8 }
const evalPage = (page_id: number) => ({
  page_id,
  rel_path: `p${page_id}.png`,
  pdf_page: null,
  layout,
  order: { levenshtein_norm: 0 },
  text: [],
  tables: [],
  actions: [],
})
const done = {
  state: 'done',
  report: {
    project_id: 1,
    evaluated_at: '2026-10-08T00:00:00Z',
    config: { server_url: 'x', model: 'm', with_text: false, split: { ratio: 0.9, seed: 42 } },
    pages_evaluated: 2,
    val_pages: 2,
    aggregates: {
      layout,
      layout_strict: { ...layout, f1: 0.4, per_label: {} },
      order: { mean_levenshtein_norm: 0, exact_pct: 100 },
      text: { n: 0, mean_cer: null, mean_wer: null },
      tables: { n: 0, structure_ok_pct: null, mean_cell_cer: null },
    },
    pages: [evalPage(1), evalPage(2)],
    warnings: [],
    eval_dir: '/tmp',
  },
}

const server = vi.hoisted(() => ({
  status: null as unknown,
  /** What the status becomes once an evaluation is started. */
  started: null as unknown,
  available: true,
  check: async (): Promise<unknown> => ({ ok: true }),
}))

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiGet: vi.fn(async (path: string) => {
    if (path === '/projects') return { items: [{ id: 1, name: 'P', root_dir: '/a' }] }
    if (path === '/models') return { items: [{ adapter_id: 'm', local: { runnable: true } }] }
    if (!path.endsWith('/evaluate/status')) return { items: [] }
    await pause(150)
    return structuredClone(server.status)
  }),
  apiPost: vi.fn(async (path: string) => {
    if (path.endsWith('/evaluate')) server.status = server.started
    if (path.endsWith('/evaluate/cancel')) {
      server.status = { state: 'cancelling' }
      return { state: 'cancelling' }
    }
    return {}
  }),
}))
vi.mock('../app/pipeline', () => ({
  usePipelineState: () => ({
    workflow: { approved_pages: 1, has_finished_training: false },
    training: null,
    dataset: null,
  }),
  buildPipeline: () => [],
}))
vi.mock('../app/PipelineView', () => ({ PipelineStrip: () => null }))
vi.mock('../app/inference', () => ({
  useInference: () => ({
    enabled: true,
    available: server.available,
    url: '',
    model: 'm',
    adapterId: 'm',
    provider: 'local',
  }),
  setInference: vi.fn(),
  testInferenceConnection: vi.fn(() => server.check()),
}))

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** Real time outside `act`, which would hold back the renders these tests are about. */
async function letRun(ms: number) {
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
  env.IS_REACT_ACT_ENVIRONMENT = false
  await pause(ms)
  env.IS_REACT_ACT_ENVIRONMENT = true
}

const mount = () =>
  render(
    <TestQueryProvider>
      <MemoryRouter>
        <EvaluationPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )

async function start() {
  const button = await screen.findByRole('button', { name: 'Esegui valutazione' })
  await vi.waitFor(() => expect(button).toBeEnabled())
  await letRun(400)
  fireEvent.click(button)
  await letRun(500)
}

beforeEach(() => {
  server.status = { state: 'idle' }
  server.available = true
  server.check = async () => ({ ok: true, models_available: [], latency_ms: 1 })
})
afterEach(cleanup)

it('does not bring the previous report back while a new evaluation runs', async () => {
  server.status = done
  server.started = { state: 'running' }
  mount()
  await screen.findByText('zone trovate')
  await start()
  expect(screen.queryByText('zone trovate')).not.toBeInTheDocument()
})

it('shows the error of an evaluation that fails before the first poll', async () => {
  server.started = { state: 'error', error: 'Model crashed' }
  mount()
  await start()
  expect(await screen.findByText(/Model crashed/)).toBeInTheDocument()
})

it('keeps the page being looked at when the status is read again on focus', async () => {
  server.status = done
  mount()
  fireEvent.click(await screen.findByRole('button', { name: /p2/ }))
  // Another evaluation of the same pages: the report is new, not only read again.
  server.status = { ...done, report: { ...done.report, evaluated_at: '2026-10-09T00:00:00Z' } }
  window.dispatchEvent(new Event('visibilitychange'))
  await letRun(400)
  expect(screen.getByRole('button', { name: /p2/ })).toHaveAttribute('aria-pressed', 'true')
})

it('waits for the model when it is started again after an earlier start succeeded', async () => {
  server.available = false
  mount()
  const button = await screen.findByRole('button', { name: 'Avvia il modello locale' })
  await vi.waitFor(() => expect(button).toBeEnabled())
  fireEvent.click(button)
  await letRun(300)
  expect(button).toHaveTextContent('Avvia il modello locale')
  // The model has stopped since, and does not answer yet.
  server.check = () => new Promise(() => {})
  fireEvent.click(button)
  await letRun(300)
  expect(button).not.toHaveTextContent('Avvia il modello locale')
})

it('cancels a running evaluation and transitions through cancelling to cancelled', async () => {
  const { apiPost } = await import('../lib/api')
  server.status = { state: 'running' }
  mount()

  const cancelBtn = await screen.findByRole('button', { name: 'Annulla' })
  expect(cancelBtn).toBeEnabled()
  expect(screen.getByRole('progressbar', { name: 'Valutazione in corso…' })).toBeInTheDocument()

  fireEvent.click(cancelBtn)
  await vi.waitFor(() => expect(apiPost).toHaveBeenCalledWith('/projects/1/evaluate/cancel', {}))
  await vi.waitFor(() => {
    const cancellingBtn = screen.getByRole('button', { name: 'Annullamento…' })
    expect(cancellingBtn).toBeDisabled()
  })
  expect(
    screen.getByText(
      'Annullamento in corso: la valutazione si fermerà al termine della pagina corrente.',
    ),
  ).toBeInTheDocument()

  server.status = { state: 'cancelled' }
  await vi.waitFor(
    () => {
      expect(screen.getByText('Valutazione annullata.')).toBeInTheDocument()
    },
    { timeout: 4000 },
  )
  expect(screen.queryByRole('button', { name: 'Annulla' })).not.toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Esegui valutazione' })).toBeEnabled()
})
