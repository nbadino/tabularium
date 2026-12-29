// @vitest-environment jsdom
/** Project-wide Find & Replace inside SearchPage: permissions, preview diffs, selection, apply, and 409 conflicts. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ApiError } from '../lib/api'
import SearchPage from './SearchPage'

const h = vi.hoisted(() => ({
  auth: {
    phase: 'ready' as const,
    enabled: false,
    user: null as { id: number; role: 'admin' | 'editor' | 'viewer' } | null,
  },
  getAnswer: (_url: string): unknown => ({
    collections: [],
    unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
    total: { pages: 0, with_drafts: 0, by_status: {} },
  }),
  posts: [] as Array<{ url: string; body: unknown }>,
  postAnswer: (_url: string, _body: unknown): unknown => ({}),
}))

vi.mock('../app/auth', () => ({
  useAuth: () => h.auth,
}))

vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(async (url: string) => h.getAnswer(url)),
  apiPost: vi.fn(async (url: string, body: unknown) => {
    h.posts.push({ url, body })
    return h.postAnswer(url, body)
  }),
}))

beforeEach(() => {
  h.auth = { phase: 'ready', enabled: false, user: null }
  h.posts = []
  h.getAnswer = (url: string) => {
    if (url.endsWith('/collections')) {
      return {
        collections: [
          { id: 10, name: 'Cronaca Cittadina', pages: 3, with_drafts: 1, by_status: {} },
        ],
        unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
        total: { pages: 3, with_drafts: 1, by_status: {} },
      }
    }
    return {}
  }
})

afterEach(() => {
  cleanup()
})

function openSearch() {
  render(
    <MemoryRouter initialEntries={['/progetti/3/cerca']}>
      <Routes>
        <Route path="/progetti/:id/cerca" element={<SearchPage />} />
      </Routes>
    </MemoryRouter>,
  )
}

const previewResponse = {
  dry_run: true,
  blocks: 2,
  pages: 2,
  replacements: 3,
  truncated: false,
  items: [
    {
      block_id: 101,
      page_id: 11,
      annotation_revision: 4,
      label: 'Text',
      confirmed: false,
      draft: true,
      is_table: false,
      rel_path: 'p01.tif',
      pdf_page: null,
      page_no: '1',
      status: 'annotated',
      width: 1000,
      height: 2000,
      replacement_count: 2,
      passage_count: 1,
      passages: [
        {
          row: null,
          box: [100, 200, 500, 400],
          segments: [
            { text: 'Camera di ', hit: false, replacement: null },
            { text: 'comrnercio', hit: true, replacement: 'commercio' },
            { text: ' locale', hit: false, replacement: null },
          ],
        },
      ],
    },
    {
      block_id: 102,
      page_id: 12,
      annotation_revision: 7,
      label: 'Text',
      confirmed: true,
      draft: false,
      is_table: false,
      rel_path: 'p02.tif',
      pdf_page: null,
      page_no: '2',
      status: 'approved',
      width: 1000,
      height: 2000,
      replacement_count: 1,
      passage_count: 1,
      passages: [
        {
          row: null,
          box: [120, 240, 520, 440],
          segments: [
            { text: 'Ufficio del ', hit: false, replacement: null },
            { text: 'comrnercio', hit: true, replacement: 'commercio' },
          ],
        },
      ],
    },
  ],
}

it('hides Find & Replace toggle for read-only viewers', async () => {
  h.auth = { phase: 'ready', enabled: true, user: { id: 5, role: 'viewer' } }
  h.getAnswer = (url: string) => {
    if (url === '/projects/3') {
      return {
        id: 3,
        name: 'Test',
        access: { role: 'viewer', source: 'member', can_edit: false, can_manage: false },
      }
    }
    return {}
  }
  openSearch()
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Trova e sostituisci' })).toBeNull(),
  )
})

it('previews inline diffs with scan highlight, allows deselecting a block, and applies remaining with expected_revisions', async () => {
  h.postAnswer = (_url, body) => {
    const req = body as { dry_run: boolean }
    if (req.dry_run) return previewResponse
    return {
      dry_run: false,
      blocks: 1,
      pages: 1,
      replacements: 2,
      truncated: false,
      items: [previewResponse.items[0]],
    }
  }
  openSearch()
  fireEvent.click(screen.getByRole('button', { name: 'Trova e sostituisci' }))

  fireEvent.change(screen.getByLabelText('Parole da cercare'), { target: { value: 'comrnercio' } })
  fireEvent.change(screen.getByLabelText('Sostituisci con'), { target: { value: 'commercio' } })
  fireEvent.click(screen.getByRole('checkbox', { name: 'Parola intera' }))
  fireEvent.click(screen.getByRole('button', { name: 'Anteprima sostituzioni' }))

  expect(await screen.findByText('2 blocchi trovati')).toBeInTheDocument()
  expect(screen.getAllByText('comrnercio')[0].tagName).toBe('DEL')
  expect(screen.getAllByText('comrnercio')[0].className).toContain('diff-del')
  expect(screen.getAllByText('commercio')[0].tagName).toBe('INS')
  expect(screen.getAllByText('commercio')[0].className).toContain('diff-ins')
  expect(screen.getAllByText('commercio')[0].className).not.toContain('no-underline')
  expect(screen.getByTestId('passage-box')).toBeInTheDocument()

  // Deselect block 102
  fireEvent.click(screen.getByLabelText('Seleziona blocco 102 per la sostituzione'))
  fireEvent.click(screen.getByRole('button', { name: 'Applica 1 sostituzione' }))

  expect(await screen.findByText(/Applicata 1 sostituzione/)).toBeInTheDocument()
  expect(h.posts).toHaveLength(2)
  expect(h.posts[1]).toEqual({
    url: '/projects/3/search/replace',
    body: {
      find: 'comrnercio',
      replace: 'commercio',
      case_sensitive: false,
      whole_word: true,
      collection_id: null,
      status: 'all',
      include_tables: false,
      dry_run: false,
      block_ids: [101],
      expected_revisions: { 11: 4 },
    },
  })
})

it('renders a 409 conflict through ErrorNotice with refresh-preview guidance', async () => {
  h.postAnswer = (_url, body) => {
    const req = body as { dry_run: boolean }
    if (req.dry_run) return previewResponse
    throw new ApiError(
      'POST',
      '/projects/3/search/replace',
      409,
      JSON.stringify({ code: 'search_replace_conflict', detail: 'conflict' }),
    )
  }
  openSearch()
  fireEvent.click(screen.getByRole('button', { name: 'Trova e sostituisci' }))
  fireEvent.change(screen.getByLabelText('Parole da cercare'), { target: { value: 'comrnercio' } })
  fireEvent.change(screen.getByLabelText('Sostituisci con'), { target: { value: 'commercio' } })
  fireEvent.click(screen.getByRole('button', { name: 'Anteprima sostituzioni' }))

  await screen.findByText('2 blocchi trovati')
  fireEvent.click(screen.getByRole('button', { name: 'Applica 2 sostituzioni' }))

  expect(await screen.findByText(/Aggiorna l'anteprima prima di applicare/)).toBeInTheDocument()
  expect(screen.getByText(/Anteprima sostituzioni.*per ricaricare/)).toBeInTheDocument()
})
