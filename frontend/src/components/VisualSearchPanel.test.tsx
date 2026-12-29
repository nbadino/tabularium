// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import type { VisualSearchQueryResponse, VisualSearchStatus } from '../lib/types'
import { TestQueryProvider } from '../test/queryWrapper'
import VisualSearchPanel from './VisualSearchPanel'

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  setLocale('it')
})

function renderPanel(canEdit: boolean) {
  return render(
    <TestQueryProvider>
      <MemoryRouter>
        <VisualSearchPanel projectId={7} canEdit={canEdit} />
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

const pagesPayload = {
  total: 2,
  items: [
    {
      id: 101,
      project_id: 7,
      rel_path: '001_table.png',
      source_kind: 'image' as const,
      pdf_page: null,
      width: 240,
      height: 320,
      issue_date: null,
      issue_no: null,
      page_no: null,
      page_type: null,
      status: 'new',
      created_at: '2026-01-01T00:00:00Z',
      blocks: 0,
      drafts: 0,
    },
    {
      id: 102,
      project_id: 7,
      rel_path: '002_unread.png',
      source_kind: 'image' as const,
      pdf_page: null,
      width: 240,
      height: 320,
      issue_date: null,
      issue_no: null,
      page_no: null,
      page_type: null,
      status: 'new',
      created_at: '2026-01-01T00:00:00Z',
      blocks: 0,
      drafts: 0,
    },
  ],
}

const unindexedStatus: VisualSearchStatus = {
  total_pages: 2,
  unread_pages: 2,
  indexed_pages: 0,
  sidecar_configured: false,
  sidecar_model: null,
  providers: [],
}

const indexedStatus: VisualSearchStatus = {
  total_pages: 2,
  unread_pages: 2,
  indexed_pages: 2,
  sidecar_configured: false,
  sidecar_model: null,
  providers: [
    {
      provider: 'local_layout',
      model_name: 'local-layout-6d',
      indexed_pages: 2,
      last_indexed_at: '2026-01-01T00:00:00Z',
    },
  ],
}

const similarResult: VisualSearchQueryResponse = {
  provider: 'local_layout',
  query_kind: 'similar_page',
  sidecar_configured: false,
  items: [
    {
      page_id: 102,
      rel_path: '002_unread.png',
      pdf_page: null,
      page_no: null,
      status: 'new',
      is_unread: true,
      score: 42.5,
      boxes: [{ bbox: [100, 200, 500, 400], score: 0.92 }],
      lexical_rank: null,
    },
  ],
}

describe('VisualSearchPanel', () => {
  it('renders unindexed status, explicit unconfigured sidecar hint, and zero middots', async () => {
    setLocale('en')
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.endsWith('/visual-search/status')) return unindexedStatus
      if (url.endsWith('/pages')) return pagesPayload
      throw new Error(`unexpected GET ${url}`)
    })

    const { container } = renderPanel(true)
    expect(await screen.findByText('0 of 2 pages indexed')).toBeInTheDocument()
    expect(screen.getByText('2 unread')).toBeInTheDocument()
    expect(screen.getByText('Sidecar not configured')).toBeInTheDocument()
    expect(screen.getByText(/TABULARIUM_VISUAL_SEARCH_URL/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Index pages' })).toBeInTheDocument()
    expect(container.textContent).not.toContain('·')
  })

  it('indexes pages and runs CPU similarity search rendering heatmap box and unread badge', async () => {
    setLocale('en')
    let statusCalls = 0
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.endsWith('/visual-search/status')) {
        statusCalls += 1
        return statusCalls === 1 ? unindexedStatus : indexedStatus
      }
      if (url.endsWith('/pages')) return pagesPayload
      throw new Error(`unexpected GET ${url}`)
    })
    vi.mocked(apiPost).mockImplementation(async (url: string) => {
      if (url.endsWith('/visual-search/index')) {
        return { provider: 'local_layout', indexed: 2, skipped: 0, failed: 0, errors: [] }
      }
      if (url.endsWith('/visual-search/query')) {
        return similarResult
      }
      throw new Error(`unexpected POST ${url}`)
    })

    const { container } = renderPanel(true)
    expect(await screen.findByRole('button', { name: 'Index pages' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Index pages' }))
    expect(await screen.findByText('Indexed 2, skipped 0, failed 0.')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Search similar' }))
    await waitFor(() =>
      expect(vi.mocked(apiPost)).toHaveBeenCalledWith('/projects/7/visual-search/query', {
        source_page_id: 101,
        include_unread: true,
      }),
    )

    expect(await screen.findByText('1 matching pages')).toBeInTheDocument()
    expect(screen.getByText('unread')).toBeInTheDocument()
    expect(screen.getByTestId('visual-heatmap-box')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open in Studio' })).toBeInTheDocument()
    expect(container.textContent).not.toContain('·')
  })

  it('hides index action for read-only viewers while keeping similarity search available', async () => {
    setLocale('en')
    vi.mocked(apiGet).mockImplementation(async (url: string) => {
      if (url.endsWith('/visual-search/status')) return indexedStatus
      if (url.endsWith('/pages')) return pagesPayload
      throw new Error(`unexpected GET ${url}`)
    })

    renderPanel(false)
    expect(await screen.findByText('2 of 2 pages indexed')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Index pages' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Search similar' })).toBeInTheDocument()
  })
})
