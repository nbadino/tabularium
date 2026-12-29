// @vitest-environment jsdom

import '@testing-library/jest-dom/vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>()
  return {
    ...actual,
    apiGet: vi.fn(),
    apiDownloadFile: vi.fn(),
  }
})

vi.mock('../lib/saveBlob', () => ({
  saveBlob: vi.fn(),
}))

vi.mock('../app/DepositDialog', () => ({
  default: ({ projectId, onClose }: { projectId: number; onClose: () => void }) => (
    <div data-testid="deposit-dialog" data-project-id={projectId}>
      <button type="button" onClick={onClose}>
        close-deposit
      </button>
    </div>
  ),
}))

import { setLocale, t } from '../i18n'
import { apiDownloadFile, apiGet } from '../lib/api'
import { saveBlob } from '../lib/saveBlob'
import type { TableSeries, TableSeriesListResponse, TableSeriesPreview } from '../lib/types'
import TableSeriesPage from './TableSeriesPage'

const mockGet = vi.mocked(apiGet)
const mockDownload = vi.mocked(apiDownloadFile)
const mockSaveBlob = vi.mocked(saveBlob)

const SERIES_A: TableSeries = {
  id: 'series-a',
  columns: ['Vessel', 'Port'],
  titled: true,
  tables: 2,
  pages: 2,
  rows: 4,
  verified_tables: 1,
  continuations: 1,
  continuation_rows: 2,
}

const SERIES_B: TableSeries = {
  id: 'series-b',
  columns: ['Item', 'Value'],
  titled: true,
  tables: 1,
  pages: 1,
  rows: 3,
  verified_tables: 0,
  continuations: 0,
  continuation_rows: 0,
}

const PREVIEW_A_WITH_CONT: TableSeriesPreview = {
  columns: ['Vessel', 'Port'],
  rows: [
    {
      page_id: 10,
      block_id: 100,
      rel_path: 'scan-1.png',
      pdf_page: null,
      page_no: '1',
      table_row: 1,
      verified: true,
      cells: ['Pamir', 'Falmouth'],
    },
    {
      page_id: 11,
      block_id: 101,
      rel_path: 'scan-2.png',
      pdf_page: null,
      page_no: '2',
      table_row: 1,
      verified: false,
      cells: ['Passat', 'Genoa'],
    },
  ],
}

const PREVIEW_A_NO_CONT: TableSeriesPreview = {
  columns: ['Vessel', 'Port'],
  rows: [PREVIEW_A_WITH_CONT.rows[0]],
}

const PREVIEW_B: TableSeriesPreview = {
  columns: ['Item', 'Value'],
  rows: [
    {
      page_id: 12,
      block_id: 200,
      rel_path: 'scan-3.png',
      pdf_page: null,
      page_no: '3',
      table_row: 1,
      verified: false,
      cells: ['Coal', '42'],
    },
  ],
}

function renderPage(projectId = 7) {
  return render(
    <MemoryRouter initialEntries={[`/projects/${projectId}/tables`]}>
      <Routes>
        <Route path="/projects/:id/tables" element={<TableSeriesPage />} />
        <Route path="/projects/:id/studio" element={<div data-testid="studio-route" />} />
      </Routes>
    </MemoryRouter>,
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

beforeEach(async () => {
  await setLocale('en')
})

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
})

describe('TableSeriesPage', () => {
  it('shows the loading skeleton while fetching the series list', () => {
    const pending = deferred<TableSeriesListResponse>()
    mockGet.mockReturnValueOnce(pending.promise)

    renderPage()

    expect(screen.getByRole('status', { name: t('tableSeries.loading') })).toBeInTheDocument()
  })

  it('shows the empty state and verified-empty state when toggling verifiedOnly', async () => {
    mockGet.mockResolvedValue({ items: [] })

    renderPage()

    await waitFor(() => {
      expect(screen.getByText(t('tableSeries.empty'))).toBeInTheDocument()
    })
    expect(mockGet).toHaveBeenCalledWith(
      '/projects/7/table-series?verified_only=false&include_preview=true&continuations=true',
    )

    fireEvent.click(screen.getByLabelText(t('tableSeries.verifiedOnly')))

    await waitFor(() => {
      expect(screen.getByText(t('tableSeries.emptyVerified'))).toBeInTheDocument()
    })
    expect(mockGet).toHaveBeenCalledWith(
      '/projects/7/table-series?verified_only=true&include_preview=true&continuations=true',
    )
  })

  it('renders bundled preview, switches series, and updates preview on continuations toggle', async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes('/table-series?')) {
        return { items: [SERIES_A, SERIES_B], preview: PREVIEW_A_WITH_CONT }
      }
      if (url.includes('/series-a?verified_only=false&continuations=false')) {
        return PREVIEW_A_NO_CONT
      }
      if (url.includes('/series-a?verified_only=false&continuations=true')) {
        return PREVIEW_A_WITH_CONT
      }
      if (url.includes('/series-b?')) {
        return PREVIEW_B
      }
      throw new Error(`unexpected URL: ${url}`)
    })

    renderPage()

    // Bundled preview renders immediately without an extra preview GET.
    await waitFor(() => {
      expect(screen.getByText('Pamir')).toBeInTheDocument()
      expect(screen.getByText('Passat')).toBeInTheDocument()
    })
    expect(mockGet).toHaveBeenCalledTimes(1)

    // Toggle continuations off -> fetches preview without continuations.
    const contCheckbox = screen.getByRole('checkbox', {
      name: /continuation|table without a header/i,
    })
    fireEvent.click(contCheckbox)
    await waitFor(() => {
      expect(mockGet).toHaveBeenCalledWith(
        '/projects/7/table-series/series-a?verified_only=false&continuations=false',
      )
      expect(screen.queryByText('Passat')).not.toBeInTheDocument()
    })
    expect(screen.getByText('Pamir')).toBeInTheDocument()

    // Toggle continuations back on -> fetches fresh preview rather than stale bundled cache.
    fireEvent.click(contCheckbox)
    await waitFor(() => {
      expect(mockGet).toHaveBeenCalledWith(
        '/projects/7/table-series/series-a?verified_only=false&continuations=true',
      )
      expect(screen.getByText('Passat')).toBeInTheDocument()
    })

    // Select the second series -> fetches series-b preview.
    fireEvent.click(screen.getByRole('radio', { name: /Item, Value/ }))
    await waitFor(() => {
      expect(mockGet).toHaveBeenCalledWith(
        '/projects/7/table-series/series-b?verified_only=false&continuations=true',
      )
      expect(screen.getByText('Coal')).toBeInTheDocument()
    })
  })

  it('exports Excel, Parquet, and CSV files', async () => {
    mockGet.mockResolvedValue({ items: [SERIES_A], preview: PREVIEW_A_WITH_CONT })
    mockDownload.mockImplementation(async (url: string) => {
      const fmt = new URL(url, 'http://localhost').searchParams.get('format') ?? 'xlsx'
      return {
        blob: new Blob([`data-${fmt}`]),
        filename: `project-7-tables-series-a.${fmt}`,
      }
    })

    renderPage()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: t('tableSeries.exportXlsx') })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: t('tableSeries.exportXlsx') }))
    await waitFor(() => {
      expect(mockDownload).toHaveBeenCalledWith(
        '/projects/7/table-series/series-a/export?format=xlsx&verified_only=false&continuations=true',
      )
      expect(mockSaveBlob).toHaveBeenCalledWith(expect.any(Blob), 'project-7-tables-series-a.xlsx')
    })

    fireEvent.click(screen.getByRole('button', { name: t('tableSeries.exportParquet') }))
    await waitFor(() => {
      expect(mockDownload).toHaveBeenCalledWith(
        '/projects/7/table-series/series-a/export?format=parquet&verified_only=false&continuations=true',
      )
      expect(mockSaveBlob).toHaveBeenCalledWith(
        expect.any(Blob),
        'project-7-tables-series-a.parquet',
      )
    })

    fireEvent.click(screen.getByRole('button', { name: t('tableSeries.exportCsv') }))
    await waitFor(() => {
      expect(mockDownload).toHaveBeenCalledWith(
        '/projects/7/table-series/series-a/export?format=csv&verified_only=false&continuations=true',
      )
      expect(mockSaveBlob).toHaveBeenCalledWith(expect.any(Blob), 'project-7-tables-series-a.csv')
    })
  })

  it('opens and closes DepositDialog', async () => {
    mockGet.mockResolvedValue({ items: [SERIES_A], preview: PREVIEW_A_WITH_CONT })

    renderPage()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: t('deposit.open') })).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: t('deposit.open') }))
    expect(screen.getByTestId('deposit-dialog')).toHaveAttribute('data-project-id', '7')

    fireEvent.click(screen.getByRole('button', { name: 'close-deposit' }))
    expect(screen.queryByTestId('deposit-dialog')).not.toBeInTheDocument()
  })

  it('retries after a list error and after a preview error', async () => {
    let listCalls = 0
    let previewCalls = 0
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes('/table-series?')) {
        listCalls += 1
        if (listCalls === 1) throw new Error('list boom')
        return { items: [SERIES_A, SERIES_B], preview: PREVIEW_A_WITH_CONT }
      }
      if (url.includes('/series-b?')) {
        previewCalls += 1
        if (previewCalls === 1) throw new Error('preview boom')
        return PREVIEW_B
      }
      throw new Error(`unexpected URL: ${url}`)
    })

    renderPage()

    // List error -> retry succeeds.
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }))
    await waitFor(() => {
      expect(screen.getByText('Pamir')).toBeInTheDocument()
    })
    expect(listCalls).toBe(2)

    // Switch to series-b -> preview error -> retry succeeds.
    fireEvent.click(screen.getByRole('radio', { name: /Item, Value/ }))
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument()
    })
    fireEvent.click(screen.getByRole('button', { name: t('common.retry') }))
    await waitFor(() => {
      expect(screen.getByText('Coal')).toBeInTheDocument()
    })
    expect(previewCalls).toBe(2)
  })
})
