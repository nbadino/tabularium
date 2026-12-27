// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { TestQueryProvider } from '../test/queryWrapper'
import BenchmarkPage from './BenchmarkPage'

const posted = vi.hoisted(() => [] as { path: string; body: unknown }[])

vi.mock('../lib/api', () => ({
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
}))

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
})
