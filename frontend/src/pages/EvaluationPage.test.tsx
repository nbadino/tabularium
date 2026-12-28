// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import type { EvalReport } from '../lib/types'
import { TestQueryProvider } from '../test/queryWrapper'
import EvaluationPage from './EvaluationPage'

const layout = {
  n_gt: 2,
  n_pred: 3,
  matched: 2,
  precision: 2 / 3,
  recall: 1,
  mean_iou_of_matched: 0.8,
}
const report: EvalReport = {
  project_id: 1,
  evaluated_at: '2026-10-08T00:00:00Z',
  config: {
    server_url: 'http://x',
    model: 'lightonocr-3',
    with_text: false,
    split: { ratio: 0.9, seed: 42 },
  },
  pages_evaluated: 1,
  val_pages: 1,
  aggregates: {
    layout,
    layout_strict: {
      ...layout,
      matched: 1,
      f1: 0.4,
      per_label: {
        Title: { n_gt: 1, n_pred: 1, matched: 1, precision: 1, recall: 1, f1: 1 },
        Table: { n_gt: 1, n_pred: 2, matched: 0, precision: 0, recall: 0, f1: 0 },
      },
    },
    order: { mean_levenshtein_norm: 0, exact_pct: 100 },
    text: { n: 0, mean_cer: null, mean_wer: null },
    tables: { n: 0, structure_ok_pct: null, mean_cell_cer: null },
  },
  pages: [],
  warnings: [],
  eval_dir: '/tmp/eval',
}

// The evaluation is a background job: idle before the click, running on the first
// poll after it, then done with the report.
let job: string[] = []
vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path === '/projects') return { items: [{ id: 1, name: 'P', root_dir: '/a' }] }
    if (path.endsWith('/evaluate/status')) {
      const state = job.shift() ?? 'idle'
      return state === 'done' ? { state, report, error: null } : { state }
    }
    return { items: [] }
  }),
  apiPost: vi.fn(async () => {
    job = ['running', 'done']
    return { started: true, state: 'running' }
  }),
}))
let finishedTraining = false

vi.mock('../app/pipeline', () => ({
  usePipelineState: () => ({
    workflow: { approved_pages: 1, has_finished_training: finishedTraining },
    training: { run: { state: 'stopped' } },
    dataset: finishedTraining ? { report: { pages: { val: 0 } } } : null,
  }),
  buildPipeline: () => [],
}))
vi.mock('../app/PipelineView', () => ({ PipelineStrip: () => null }))
vi.mock('../app/inference', () => ({
  useInference: () => ({
    enabled: true,
    available: true,
    url: '',
    model: 'lightonocr-3',
    adapterId: 'lightonocr-3',
    provider: null,
  }),
  setInference: vi.fn(),
  testInferenceConnection: vi.fn(async () => ({
    ok: true,
    url: '',
    model: 'lightonocr-3',
    models_available: [],
    latency_ms: 1,
  })),
}))

describe('EvaluationPage', () => {
  it('blocks evaluation after training when there are no held-out pages', async () => {
    finishedTraining = true
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <EvaluationPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    await screen.findByText(/La valutazione dopo l’addestramento richiede pagine di validazione/)
    expect(screen.getByRole('button', { name: 'Esegui valutazione' })).toBeDisabled()
  })

  afterEach(() => {
    cleanup()
    finishedTraining = false
    job = []
  })

  it('shows F1 at IoU 0.75 and the detail per label', async () => {
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <EvaluationPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    const run = await screen.findByRole('button', { name: 'Esegui valutazione' })
    await vi.waitFor(() => expect(run).toBeEnabled())
    fireEvent.click(run)
    // The plain summary comes first; the metrics open on request.
    expect(
      await screen.findByText('zone trovate', undefined, { timeout: 4000 }),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Dettagli delle metriche/ }))
    expect(await screen.findByText('40.0%')).toBeInTheDocument()
    expect(screen.getByText('1/2 trovati · 3 predetti')).toBeInTheDocument()
    const table = screen.getByRole('table')
    const tableRow = within(table).getByText('Table').closest('tr')!
    expect(within(tableRow).getByText('0/1')).toBeInTheDocument()
    expect(within(tableRow).getByText('2')).toBeInTheDocument()
  })

  it('shows a link to Compare models in the header', async () => {
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <EvaluationPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    const compare = await screen.findByRole('link', { name: 'Confronta modelli' })
    expect(compare).toHaveAttribute('href', '/projects/1/fine-tuning/compare')
  })

  it('renders all evaluated text blocks without 10-block or 90-char truncation and exports CSV', async () => {
    const longSuffix = 'TAIL_PAST_90_CHARS_VERIFIED'
    const baseText = 'A'.repeat(95)
    const blocks = Array.from({ length: 12 }, (_, i) => ({
      label: 'Text',
      cer: i === 11 ? 0.05 : 0.0,
      wer: i === 11 ? 0.1 : 0.0,
      gt: `${baseText} block_${i + 1} ${longSuffix}`,
      hyp:
        i === 11
          ? `${baseText} block_${i + 1} TAIL_PAST_90_CHARS_ERR`
          : `${baseText} block_${i + 1} ${longSuffix}`,
    }))
    report.pages = [
      {
        page_id: 42,
        rel_path: '000014_folio_014.tif',
        layout: { n_gt: 12, n_pred: 12, matched: 12, precision: 1, recall: 1, mean_iou: 0.9 },
        order: { levenshtein_norm: 0.02, exact: false, n: 12 },
        gt_items: [],
        pred_items: [],
        text: blocks,
      },
    ]
    job = ['done']
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-csv')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    try {
      render(
        <TestQueryProvider>
          <MemoryRouter>
            <EvaluationPage />
          </MemoryRouter>
        </TestQueryProvider>,
      )

      // 12th block (> 10) and text beyond 90 characters must both be rendered.
      expect(await screen.findByText(/block_12/)).toBeInTheDocument()
      expect(screen.getAllByText(/TAIL_PAST_90_CHARS_VERIFIED/).length).toBeGreaterThan(0)
      expect(screen.getByText('CER 0.050')).toBeInTheDocument()

      // Switch to side-by-side view
      fireEvent.click(screen.getByRole('button', { name: 'Affiancato' }))
      expect(screen.getAllByText('Riferimento').length).toBeGreaterThan(0)

      // Export CSV triggers client-side Blob download
      fireEvent.click(screen.getByRole('button', { name: 'Esporta CSV' }))
      expect(createUrlSpy).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
    } finally {
      report.pages = []
      createUrlSpy.mockRestore()
      revokeUrlSpy.mockRestore()
      clickSpy.mockRestore()
    }
  })
})
