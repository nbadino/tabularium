// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import { ConfirmProvider } from '../app/confirm'
import { setLocale } from '../i18n'
import DatasetPage from './DatasetPage'

const mockDelete = vi.fn(async (_url: string) => ({ deleted: true }))
const mockPost = vi.fn(async (_url: string, _body?: unknown) => ({
  dataset_dir: '/tmp/ds',
  built_at: '2026-11-22T10:00:00Z',
  split: { mode: 'manual', ratio: 0.8, seed: 42 },
  pages: { with_blocks: 3, train: 2, val: 1, train_ids: [10, 11], val_ids: [12] },
  crops_generated: 2,
  counts: { text: { train: 2, val: 1 } },
  files: [],
  warnings: [],
  sample_lines: {},
}))

let mockApiGetImpl: (path: string) => Promise<unknown>

const defaultApiGet = async (path: string) => {
  if (path === '/projects') return { items: [{ id: 1, name: 'Registro' }] }
  if (path === '/system/model-adapters') return { items: [] }
  if (path.endsWith('/datasets')) {
    return {
      built: true,
      report: {
        dataset_dir: '/tmp/ds',
        built_at: '2026-11-22T09:00:00Z',
        split: { ratio: 0.9, seed: 42 },
        pages: { with_blocks: 1, train: 1, val: 0 },
        crops_generated: 1,
        counts: {},
        files: [],
        warnings: [],
        sample_lines: {},
      },
    }
  }
  if (path.endsWith('/workflow'))
    return { total_pages: 1, approved_pages: 1, counts: { approved: 1 }, next_page: { id: 2 } }
  if (path.endsWith('/pages')) return { items: [] }
  if (path.endsWith('/collections')) return { collections: [], unassigned: { pages: 0 } }
  return {}
}

mockApiGetImpl = defaultApiGet

vi.mock('../lib/api', () => ({
  apiGet: vi.fn((path: string) => mockApiGetImpl(path)),
  apiPost: (url: string, body?: unknown) => mockPost(url, body),
  apiDelete: (url: string) => mockDelete(url),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  mockApiGetImpl = defaultApiGet
  setLocale('it')
})

describe('DatasetPage', () => {
  it('uses singular Italian "1 pagina approvata", Confirm modal for overwrite, and guarded delete', async () => {
    render(
      <MemoryRouter>
        <ConfirmProvider>
          <DatasetPage />
        </ConfirmProvider>
      </MemoryRouter>,
    )

    expect(await screen.findByText('pagina approvata')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Apri lo Studio' })).toHaveAttribute(
      'href',
      '/projects/1/studio?page=2',
    )

    fireEvent.click(screen.getByRole('button', { name: 'Costruisci dataset' }))
    expect(
      await screen.findByRole('dialog', { name: 'Sovrascrivere il dataset esistente?' }),
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Annulla' }))
    expect(mockPost).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Elimina dataset' }))
    const delDialog = await screen.findByRole('dialog', { name: 'Eliminare il dataset costruito?' })
    fireEvent.click(within(delDialog).getByRole('button', { name: 'Elimina dataset' }))
    await waitFor(() => expect(mockDelete).toHaveBeenCalledWith('/projects/1/datasets'))
  })

  it('supports manual validation page transfer, collection assignment, gold exclusion, and manual build payload', async () => {
    setLocale('en')
    mockApiGetImpl = async (path: string) => {
      if (path === '/projects') {
        return {
          items: [
            {
              id: 1,
              name: 'Aden Trade Sample',
              settings_json: { study_protocol: { gold_pages: [14] } },
            },
          ],
        }
      }
      if (path === '/system/model-adapters') return { items: [] }
      if (path.endsWith('/datasets')) return { built: false, report: null }
      if (path.endsWith('/workflow')) {
        return { total_pages: 4, approved_pages: 4, counts: { approved: 4 }, next_page: { id: 10 } }
      }
      if (path.endsWith('/collections')) {
        return {
          collections: [
            {
              id: 100,
              name: 'Vol. 1',
              pages: 2,
              with_drafts: 0,
              by_status: { approved: 2 },
              cover_page_id: null,
              created_at: '',
              updated_at: '',
            },
            {
              id: 101,
              name: 'Vol. 2',
              pages: 1,
              with_drafts: 0,
              by_status: { approved: 1 },
              cover_page_id: null,
              created_at: '',
              updated_at: '',
            },
          ],
          unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
          total: { pages: 3, with_drafts: 0, by_status: { approved: 3 } },
        }
      }
      if (path.endsWith('/pages')) {
        return {
          items: [
            {
              id: 10,
              project_id: 1,
              rel_path: 'p001.png',
              page_no: '001',
              issue_no: '1908 Trade Ledger',
              status: 'approved',
              blocks: 3,
              collection_id: 100,
            },
            {
              id: 11,
              project_id: 1,
              rel_path: 'p002.png',
              page_no: '002',
              issue_no: '1908 Trade Ledger',
              status: 'approved',
              blocks: 2,
              collection_id: 100,
            },
            {
              id: 12,
              project_id: 1,
              rel_path: 'p005.png',
              page_no: '005',
              issue_no: '1910 Port Returns',
              status: 'approved',
              blocks: 4,
              collection_id: 101,
            },
            {
              id: 14,
              project_id: 1,
              rel_path: 'p099.png',
              page_no: '099',
              issue_no: 'Gold Holdout',
              status: 'approved',
              blocks: 2,
              collection_id: 101,
            },
          ],
        }
      }
      return {}
    }

    render(
      <MemoryRouter>
        <ConfirmProvider>
          <DatasetPage />
        </ConfirmProvider>
      </MemoryRouter>,
    )

    // Switch to Manual validation set mode
    const manualBtn = await screen.findByRole('button', { name: 'Manual validation set' })
    fireEvent.click(manualBtn)

    // Gold page 14 is excluded; 3 eligible pages start in Training set
    expect(await screen.findByText(/3 training · 0 validation/)).toBeInTheDocument()
    expect(screen.getByText(/1 gold excluded/)).toBeInTheDocument()
    expect(screen.queryByText(/Gold Holdout/)).not.toBeInTheDocument()

    // Build button is disabled while Validation set is empty
    const buildBtn = screen.getByRole('button', { name: 'Build dataset' })
    expect(buildBtn).toBeDisabled()

    // Assign Vol. 2 collection to validation via dropdown
    const assignSelect = screen.getByRole('combobox', { name: 'Assign collection to validation:' })
    fireEvent.click(assignSelect)
    const vol2Option = await screen.findByRole('option', { name: 'Vol. 2' })
    fireEvent.click(vol2Option)

    expect(screen.getByText(/2 training · 1 validation/)).toBeInTheDocument()
    expect(buildBtn).toBeEnabled()

    // Move p.001 to validation individually, then move it back to training
    fireEvent.click(
      screen.getByRole('button', {
        name: 'Move p.001 · 1908 Trade Ledger · Vol. 1 to validation',
      }),
    )
    expect(screen.getByText(/1 training · 2 validation/)).toBeInTheDocument()

    fireEvent.click(
      screen.getByRole('button', {
        name: 'Move p.001 · 1908 Trade Ledger · Vol. 1 to training',
      }),
    )
    expect(screen.getByText(/2 training · 1 validation/)).toBeInTheDocument()

    // Submit build and verify manual payload
    fireEvent.click(buildBtn)
    await waitFor(() =>
      expect(mockPost).toHaveBeenCalledWith(
        '/projects/1/datasets/build',
        expect.objectContaining({
          split_mode: 'manual',
          validation_page_ids: [12],
        }),
      ),
    )
  })
})
