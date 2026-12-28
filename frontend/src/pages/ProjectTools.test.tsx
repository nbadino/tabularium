// @vitest-environment jsdom
/** The three reading sections of a project: review queue, search, assembled tables. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'
import { TestQueryProvider } from '../test/queryWrapper'
import ReviewQueuePage from './ReviewQueuePage'
import SearchPage from './SearchPage'
import TableSeriesPage from './TableSeriesPage'

const h = vi.hoisted(() => ({
  urls: [] as string[],
  answer: (_: string): unknown => ({}),
  saved: [] as string[],
}))
vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(async (url: string) => {
    h.urls.push(url)
    return h.answer(url)
  }),
  apiDownloadFile: vi.fn(async (url: string) => {
    h.urls.push(url)
    return { blob: new Blob(), filename: 'f.xlsx' }
  }),
}))
vi.mock('../lib/saveBlob', () => ({ saveBlob: (_: Blob, name: string) => h.saved.push(name) }))
afterEach(() => {
  cleanup()
  h.urls = []
  h.saved = []
})

let search = ''
function Address() {
  search = useLocation().search
  return null
}
function open(path: string) {
  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={[path]}>
        <Address />
        <Routes>
          <Route path="/projects/:id/review" element={<ReviewQueuePage />} />
          <Route path="/projects/:id/search" element={<SearchPage />} />
          <Route path="/projects/:id/tables" element={<TableSeriesPage />} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

const queued = (page_id: number, more: object) => ({
  page_id,
  rel_path: `p${page_id}.png`,
  pdf_page: null,
  page_no: null,
  status: 'new',
  drafts: 1,
  doubts: 0,
  sums_failed: 0,
  digits: 0,
  text: 0,
  missing: 0,
  sums_checked: 0,
  compared: false,
  checked: false,
  ...more,
})

it('the queue says why a page comes first, and tells an unchecked page from a clean one', async () => {
  let turn = 0
  h.answer = () => ({
    items: [
      queued(7, { doubts: 3, sums_failed: 2, digits: 1, checked: true }),
      queued(8, {}),
      queued(9, { checked: true }),
    ],
    unread: 4,
    done: 5,
    comparing: turn++ === 0 ? 1 : 0,
  })
  open('/projects/3/review')
  expect(
    await screen.findByText('2 somme che non tornano · 1 numero letto diversamente'),
  ).toBeInTheDocument()
  expect(
    within(screen.getByRole('row', { name: /p8/ })).getByText(/Nessun controllo possibile/),
  ).toBeInTheDocument()
  expect(
    within(screen.getByRole('row', { name: /p9/ })).getByText(/non segnalano nulla/),
  ).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'Inizia dalla prima' })).toHaveAttribute(
    'href',
    '/projects/3/studio?page=7&order=doubt',
  )
  // Comparisons still to compute: it asks again, then stops.
  await waitFor(() => expect(screen.queryByText(/Confronto in corso/)).toBeNull(), {
    timeout: 2000,
  })
  expect(h.urls).toHaveLength(2)
})

const hit = {
  block_id: 12,
  page_id: 7,
  label: 'Table',
  confirmed: false,
  draft: true,
  rel_path: 'p7.png',
  pdf_page: null,
  page_no: null,
  status: 'new',
  width: 1000,
  height: 2000,
  passage_count: 5,
  passages: [
    {
      row: 1,
      segments: [
        { text: 'Dunkirk · ', hit: false },
        { text: 'Oregon', hit: true },
      ],
      box: [100, 200, 600, 300],
    },
  ],
}

it('search marks the words, their place on the scan and the way to the Studio', async () => {
  h.answer = () => ({ items: [hit], blocks: 1, pages: 1 })
  open('/projects/3/search?q=oregon')
  expect((await screen.findByText('Oregon')).tagName).toBe('MARK')
  expect(screen.getByText('riga 2')).toBeInTheDocument()
  expect(screen.getByText('e altri 4 passaggi nel blocco')).toBeInTheDocument()
  expect(screen.getByTestId('passage-box')).toHaveStyle({
    left: '10%',
    top: '10%',
    width: '50%',
    height: '5%',
  })
  expect(screen.getByRole('link', { name: 'Apri nello Studio' })).toHaveAttribute(
    'href',
    '/projects/3/studio?page=7&block=12',
  )
})

it('an empty search offers the tolerance to reading errors', async () => {
  h.answer = (url) =>
    url.includes('fuzzy=true')
      ? { items: [hit], blocks: 1, pages: 1 }
      : { items: [], blocks: 0, pages: 0 }
  open('/projects/3/search')
  expect(h.urls.filter((u) => u.includes('/search'))).toEqual([])
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'oregom' } })
  fireEvent.click(screen.getByRole('button', { name: 'Cerca' }))
  fireEvent.click(
    await screen.findByRole('button', { name: 'Cerca tollerando gli errori di lettura' }),
  )
  await screen.findByText('Oregon')
  expect(search).toBe('?q=oregom&fuzzy=1')
})

it('assembled tables: the choices made on screen are those of the exported file', async () => {
  h.answer = (url) =>
    url.includes('/table-series?')
      ? {
          items: [
            {
              id: 'abc',
              columns: ['Port', 'Ship'],
              titled: true,
              tables: 2,
              pages: 2,
              rows: 9,
              verified_tables: 1,
              continuations: 1,
              continuation_rows: 4,
            },
          ],
        }
      : {
          columns: ['Port', 'Ship'],
          rows: [
            {
              page_id: 7,
              block_id: 12,
              rel_path: 'p7.png',
              pdf_page: null,
              page_no: null,
              table_row: 2,
              verified: true,
              cells: ['Havre', 'Oregon'],
            },
          ],
        }
  open('/projects/3/tables')
  expect(await screen.findByRole('cell', { name: 'Oregon' })).toBeInTheDocument()
  expect(screen.getByRole('link', { name: 'p7.png' })).toHaveAttribute(
    'href',
    '/projects/3/studio?page=7&block=12',
  )
  fireEvent.click(screen.getByRole('checkbox', { name: /Includi 1 tabella/ }))
  fireEvent.click(screen.getByRole('button', { name: 'Esporta in Excel' }))
  await waitFor(() => expect(h.saved).toEqual(['f.xlsx']))
  expect(h.urls[h.urls.length - 1]).toBe(
    '/projects/3/table-series/abc/export?format=xlsx&verified_only=false&continuations=false',
  )
})

it('assembled tables: initial load uses bundled preview in one request, switching fetches targeted preview', async () => {
  const firstPreview = {
    columns: ['Port', 'Ship'],
    rows: [
      {
        page_id: 7,
        block_id: 12,
        rel_path: 'p7.png',
        pdf_page: null,
        page_no: null,
        table_row: 2,
        verified: true,
        cells: ['Havre', 'Oregon'],
      },
    ],
  }
  const secondPreview = {
    columns: ['Name', 'Rank'],
    rows: [
      {
        page_id: 9,
        block_id: 21,
        rel_path: 'p9.png',
        pdf_page: null,
        page_no: null,
        table_row: 2,
        verified: true,
        cells: ['Smith', 'Mate'],
      },
    ],
  }
  h.answer = (url) => {
    if (url.includes('/table-series?')) {
      return {
        items: [
          {
            id: 'abc',
            columns: ['Port', 'Ship'],
            titled: true,
            tables: 2,
            pages: 2,
            rows: 9,
            verified_tables: 1,
            continuations: 1,
            continuation_rows: 4,
          },
          {
            id: 'def',
            columns: ['Name', 'Rank'],
            titled: true,
            tables: 1,
            pages: 1,
            rows: 3,
            verified_tables: 1,
            continuations: 0,
            continuation_rows: 0,
          },
        ],
        preview: firstPreview,
      }
    }
    return secondPreview
  }
  open('/projects/3/tables')
  expect(await screen.findByRole('cell', { name: 'Oregon' })).toBeInTheDocument()
  expect(h.urls).toEqual([
    '/projects/3/table-series?verified_only=false&include_preview=true&continuations=true',
  ])

  fireEvent.click(screen.getByRole('radio', { name: /Name, Rank/ }))
  expect(await screen.findByRole('cell', { name: 'Smith' })).toBeInTheDocument()
  expect(h.urls).toEqual([
    '/projects/3/table-series?verified_only=false&include_preview=true&continuations=true',
    '/projects/3/table-series/def?verified_only=false&continuations=true',
  ])
})
