// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { TestQueryProvider } from '../test/queryWrapper'
import BenchmarkPage from './BenchmarkPage'

const posted = vi.hoisted(() => [] as { path: string; body: unknown }[])

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>()
  return {
    ...actual,
    apiGet: vi.fn(async (path: string) => {
      if (path === '/projects') return { items: [{ id: 1, name: 'Registro' }] }
      if (path === '/models')
        return {
          items: [
            {
              adapter_id: 'monkeyocrv2-parsing',
              display_name: 'MonkeyOCRv2',
              local: { runnable: false },
            },
          ],
        }
      if (path === '/consensus/profiles') {
        return {
          items: [
            {
              id: 7,
              name: 'PaddleOCR-VL-1.8',
              model_adapter_id: 'paddleocr-vl',
              served_model_name: 'PaddleOCR-VL-1.8',
              endpoint: 'http://127.0.0.1:8888/v1',
              provider: 'local',
              key_required: false,
              has_key: true,
            },
          ],
        }
      }
      if (path.endsWith('/benchmark/pages'))
        return {
          items: [
            {
              page_id: 1,
              rel_path: '001.png',
              status: 'approved',
              blocks: 2,
              unconfirmed: 0,
              ready: true,
            },
          ],
        }
      if (path.endsWith('/benchmark/status')) return { state: 'done', gold_pages: 1, results: [] }
      if (path.endsWith('/benchmark/latest')) {
        return {
          available: true,
          project_id: 1,
          gold_pages: 1,
          scope: 'gold',
          config: { with_text: true, limit: 10, use_cache: true },
          leaderboard: [],
          targets: [
            {
              adapter_id: 'monkeyocrv2-parsing',
              model: 'MonkeyOCRv2',
              url: 'http://127.0.0.1:8888/v1',
              reachable: false,
              failed: true,
              error: 'Endpoint non raggiungibile',
              pages_evaluated: 0,
              seconds: 0.1,
              aggregates: {
                layout: { f1: 0 },
                layout_strict: { f1: 0 },
                order: { mean_levenshtein_norm: null },
                text: { n: 0, mean_cer: null },
                tables: { n: 0, structure_ok_pct: null, mean_teds: null },
              },
            },
          ],
        }
      }
      return {}
    }),
    apiPost: vi.fn(async (path: string, body: unknown) => {
      posted.push({ path, body })
      return { started: true }
    }),
  }
})

afterEach(() => {
  cleanup()
  posted.length = 0
})

describe('BenchmarkPage', () => {
  it('renders unreachable targets with "—" rank and explicit error badge instead of ranking #1', async () => {
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <BenchmarkPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    expect(await screen.findByText('Non raggiungibile')).toBeInTheDocument()
    expect(screen.getByText('Endpoint non raggiungibile')).toBeInTheDocument()
    const row = screen.getByText('Non raggiungibile').closest('tr')!
    expect(row.querySelector('td')?.textContent).toBe('—')
  })

  it('opens and dismisses metric definitions with keyboard using InfoTip buttons', async () => {
    const user = userEvent.setup()
    render(
      <TestQueryProvider>
        <MemoryRouter>
          <BenchmarkPage />
        </MemoryRouter>
      </TestQueryProvider>,
    )
    const tedsBtn = await screen.findByRole('button', { name: 'TEDS' })
    tedsBtn.focus()
    await user.keyboard('{Enter}')
    const tooltip = screen.getByRole('tooltip')
    expect(tedsBtn).toHaveAttribute('aria-describedby', tooltip.id)
    expect(tedsBtn).toHaveAttribute('aria-expanded', 'true')

    await user.keyboard('{Escape}')
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(tedsBtn).toHaveFocus()
  })

  it('omits the empty project module on project routes and lets users benchmark saved models without raw URL entry', async () => {
    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={['/projects/1/fine-tuning/compare']}>
          <Routes>
            <Route path="/projects/:id/fine-tuning/compare" element={<BenchmarkPage />} />
          </Routes>
        </MemoryRouter>
      </TestQueryProvider>,
    )

    const saved = await screen.findByTestId('benchmark-saved-models')
    expect(screen.queryByRole('region', { name: 'Esegui benchmark' })).toBeNull()
    expect(
      screen.getByRole('link', { name: 'Gestisci modelli e chiavi in Modelli' }),
    ).toHaveAttribute('href', '/models?returnTo=%2Fprojects%2F1%2Ffine-tuning%2Fcompare')

    const checkbox = within(saved).getByRole('checkbox')
    await userEvent.click(checkbox)
    await userEvent.click(screen.getByRole('button', { name: 'Esegui benchmark' }))

    await waitFor(() => expect(posted).toHaveLength(1))
    expect(posted[0]).toMatchObject({
      path: '/projects/1/benchmark',
      body: {
        targets: [
          {
            adapter_id: 'paddleocr-vl',
            model: 'PaddleOCR-VL-1.8',
            url: 'http://127.0.0.1:8888/v1',
            provider: 'local',
            profile_id: 7,
          },
        ],
      },
    })
  })

  it('reveals per-page text diffs for a ranked model without re-running inference and exports CSV', async () => {
    const { apiGet } = await import('../lib/api')
    const origImpl = vi.mocked(apiGet).getMockImplementation()
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:bench-csv')
    const revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})

    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path.endsWith('/benchmark/latest')) {
        return {
          available: true,
          project_id: 1,
          gold_pages: 1,
          scope: 'gold',
          config: { with_text: true, limit: 10, use_cache: true },
          leaderboard: [
            {
              adapter_id: 'paddleocr-vl',
              model: 'PaddleOCR-VL-1.8',
              url: 'http://127.0.0.1:8888/v1',
              reachable: true,
              pages_evaluated: 1,
              seconds: 2.4,
              aggregates: {
                layout: {
                  n_gt: 2,
                  n_pred: 2,
                  matched: 2,
                  precision: 1,
                  recall: 1,
                  f1: 1,
                  mean_iou_of_matched: 0.9,
                },
                layout_strict: {
                  n_gt: 2,
                  n_pred: 2,
                  matched: 2,
                  precision: 1,
                  recall: 1,
                  f1: 1,
                  mean_iou_of_matched: 0.9,
                },
                order: { mean_levenshtein_norm: 0, exact_pct: 100 },
                text: { n: 1, mean_cer: 0.084, mean_wer: 0.2 },
                tables: { n: 0, structure_ok_pct: null, mean_cell_cer: null, mean_teds: null },
              },
              pages: [
                {
                  page_id: 1,
                  rel_path: '000001_folio_001.png',
                  layout: {
                    n_gt: 2,
                    n_pred: 2,
                    matched: 2,
                    precision: 1,
                    recall: 1,
                    mean_iou: 0.9,
                  },
                  order: { levenshtein_norm: 0, exact: true, n: 2 },
                  gt_items: [],
                  pred_items: [],
                  text: [
                    {
                      label: 'Title',
                      cer: 0.084,
                      wer: 0.2,
                      gt: 'Incipit epistola sancti',
                      hyp: 'Incipit epistola beati',
                    },
                  ],
                },
              ],
            },
          ],
          targets: [],
        }
      }
      return origImpl ? origImpl(path) : {}
    })

    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/projects/1/fine-tuning/compare']}>
            <Routes>
              <Route path="/projects/:id/fine-tuning/compare" element={<BenchmarkPage />} />
            </Routes>
          </MemoryRouter>
        </TestQueryProvider>,
      )

      const inspectBtn = await screen.findByRole('button', { name: 'Ispeziona testo' })
      await userEvent.click(inspectBtn)

      expect((await screen.findAllByText('CER 0.084')).length).toBeGreaterThanOrEqual(2)
      expect(screen.getByText(/folio_001\.png/)).toBeInTheDocument()
      expect(document.querySelectorAll('li del').length).toBeGreaterThan(0)
      expect(document.querySelectorAll('li ins').length).toBeGreaterThan(0)
      expect(posted).toHaveLength(0)

      await userEvent.click(screen.getByRole('button', { name: 'Esporta CSV' }))
      expect(createUrlSpy).toHaveBeenCalledTimes(1)
      expect(clickSpy).toHaveBeenCalledTimes(1)
    } finally {
      if (origImpl) vi.mocked(apiGet).mockImplementation(origImpl)
      createUrlSpy.mockRestore()
      revokeUrlSpy.mockRestore()
      clickSpy.mockRestore()
    }
  })

  it('cancels a running benchmark and transitions through cancelling to cancelled', async () => {
    const { apiGet, apiPost } = await import('../lib/api')
    const origGet = vi.mocked(apiGet).getMockImplementation()
    const origPost = vi.mocked(apiPost).getMockImplementation()
    let benchState: Record<string, unknown> = {
      state: 'running',
      current_adapter: 'paddleocr-vl',
      index: 0,
      total: 2,
      page_index: 1,
      page_total: 4,
      results: [],
    }

    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path.endsWith('/benchmark/status')) return structuredClone(benchState)
      return origGet ? origGet(path) : {}
    })
    vi.mocked(apiPost).mockImplementation(async (path: string, body: unknown) => {
      posted.push({ path, body })
      if (path.endsWith('/benchmark/cancel')) {
        benchState = { ...benchState, state: 'cancelling' }
        return structuredClone(benchState)
      }
      return origPost ? origPost(path, body) : { started: true }
    })

    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/projects/1/fine-tuning/compare']}>
            <Routes>
              <Route path="/projects/:id/fine-tuning/compare" element={<BenchmarkPage />} />
            </Routes>
          </MemoryRouter>
        </TestQueryProvider>,
      )

      const cancelBtn = await screen.findByRole('button', { name: 'Annulla' })
      expect(cancelBtn).toBeEnabled()
      expect(screen.getByRole('progressbar', { name: 'In corso…' })).toBeInTheDocument()

      await userEvent.click(cancelBtn)
      await waitFor(() =>
        expect(posted).toContainEqual({ path: '/projects/1/benchmark/cancel', body: {} }),
      )
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Annullamento…' })).toBeDisabled()
      })
      expect(
        screen.getByText(
          'Annullamento in corso: il benchmark si fermerà al termine della pagina corrente e chiuderà l’eventuale server locale.',
        ),
      ).toBeInTheDocument()

      benchState = {
        ...benchState,
        state: 'cancelled',
        results: [
          {
            adapter_id: 'paddleocr-vl',
            model: 'PaddleOCR-VL-1.8',
            url: 'http://127.0.0.1:8888/v1',
            reachable: true,
            pages_evaluated: 1,
            seconds: 1.2,
            aggregates: {
              layout: { f1: 0.9 },
              layout_strict: { f1: 0.85 },
              order: { mean_levenshtein_norm: 0.1 },
              text: { n: 1, mean_cer: 0.05 },
              tables: { n: 0, structure_ok_pct: null, mean_teds: null },
            },
          },
        ],
      }

      await waitFor(
        () => {
          expect(
            screen.getByText(
              'Benchmark annullato. I modelli già completati restano visibili qui sotto.',
            ),
          ).toBeInTheDocument()
        },
        { timeout: 4000 },
      )
      expect(screen.queryByRole('button', { name: 'Annulla' })).not.toBeInTheDocument()
      expect(screen.getAllByText('PaddleOCR-VL-1.8').length).toBeGreaterThan(0)
    } finally {
      if (origGet) vi.mocked(apiGet).mockImplementation(origGet)
      if (origPost) vi.mocked(apiPost).mockImplementation(origPost)
    }
  })

  it('exposes accessible labels on custom endpoint inputs before and after text entry', async () => {
    render(
      <TestQueryProvider>
        <MemoryRouter initialEntries={['/projects/1/fine-tuning/compare']}>
          <Routes>
            <Route path="/projects/:id/fine-tuning/compare" element={<BenchmarkPage />} />
          </Routes>
        </MemoryRouter>
      </TestQueryProvider>,
    )

    const customSection = await screen.findByTestId('benchmark-custom-endpoints')
    await userEvent.click(within(customSection).getByText('Endpoint personalizzati'))
    const adapterCheckbox = await within(customSection).findByRole('checkbox', {
      name: /MonkeyOCRv2/,
    })
    await userEvent.click(adapterCheckbox)

    const urlInput = within(customSection).getByLabelText('URL endpoint')
    const modelInput = within(customSection).getByLabelText('Nome modello servito')
    expect(urlInput).toBeInTheDocument()
    expect(modelInput).toBeInTheDocument()

    await userEvent.clear(urlInput)
    await userEvent.type(urlInput, 'https://custom.example/v1')
    await userEvent.clear(modelInput)
    await userEvent.type(modelInput, 'MyServedModel')

    expect(within(customSection).getByLabelText('URL endpoint')).toHaveValue(
      'https://custom.example/v1',
    )
    expect(within(customSection).getByLabelText('Nome modello servito')).toHaveValue(
      'MyServedModel',
    )
  })

  it('renders an ErrorNotice with Retry when /consensus/profiles fails and recovers on retry', async () => {
    const { apiGet } = await import('../lib/api')
    const origGet = vi.mocked(apiGet).getMockImplementation()
    let failOnce = true

    vi.mocked(apiGet).mockImplementation(async (path: string) => {
      if (path === '/consensus/profiles' && failOnce) {
        failOnce = false
        throw new Error('backend unavailable')
      }
      return origGet ? origGet(path) : {}
    })

    try {
      render(
        <TestQueryProvider>
          <MemoryRouter initialEntries={['/projects/1/fine-tuning/compare']}>
            <Routes>
              <Route path="/projects/:id/fine-tuning/compare" element={<BenchmarkPage />} />
            </Routes>
          </MemoryRouter>
        </TestQueryProvider>,
      )

      const alert = await screen.findByRole('alert')
      const retryBtn = within(alert).getByRole('button', { name: 'Riprova' })
      await userEvent.click(retryBtn)

      expect(await screen.findByTestId('benchmark-saved-models')).toBeInTheDocument()
      await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
    } finally {
      if (origGet) vi.mocked(apiGet).mockImplementation(origGet)
    }
  })
})
