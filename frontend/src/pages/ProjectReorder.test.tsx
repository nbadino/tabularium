// @vitest-environment jsdom
/**
 * Page reordering on ProjectDetailPage: sort_order rendering, inline drag-and-drop
 * insertion targets, Move to position modal, Reset to filename order, filtered guard,
 * viewer permissions, and preserved drag-to-collection behavior.
 */

import {
  cleanup,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { ConfirmProvider } from '../app/confirm'
import { PAGES_MIME } from '../app/PageWall'
import { setLocale } from '../i18n'
import { TestQueryProvider } from '../test/queryWrapper'
import ProjectDetailPage from './ProjectDetailPage'

const mocks = vi.hoisted(() => ({
  posted: [] as Array<{ path: string; body: unknown }>,
  canEdit: true,
  pages: [] as Array<Record<string, unknown>>,
  reorderError: null as Error | null,
  trashError: null as Error | null,
  trashedPages: [] as Array<Record<string, unknown>>,
}))

const makePage = (id: number, rel_path: string, sort_order: number, status = 'new') => ({
  id,
  project_id: 5,
  rel_path,
  source_kind: 'image',
  pdf_page: null,
  width: 800,
  height: 1000,
  issue_date: null,
  issue_no: null,
  page_no: null,
  page_type: null,
  status,
  created_at: '2026-01-01T00:00:00Z',
  blocks: 0,
  drafts: 0,
  collection_id: null,
  sort_order,
})

const overview = {
  collections: [
    {
      id: 11,
      name: 'Register A',
      cover_page_id: null,
      created_at: '',
      updated_at: '',
      pages: 0,
      with_drafts: 0,
      by_status: {},
    },
  ],
  unassigned: { key: 'none', pages: 3, with_drafts: 0, by_status: { new: 3 } },
  total: { pages: 3, with_drafts: 0, by_status: { new: 3 } },
}

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiGet: vi.fn(async (path: string) => {
    if (path === '/projects/5')
      return {
        id: 5,
        name: 'Ledger 1894',
        archive_dir: null,
        pages_count: mocks.pages.length,
        access: {
          role: mocks.canEdit ? 'editor' : 'viewer',
          source: 'member',
          can_edit: mocks.canEdit,
          can_manage: mocks.canEdit,
        },
      }
    if (path === '/projects/5/pages') return { items: mocks.pages, total: mocks.pages.length }
    if (path === '/projects/5/collections') return overview
    if (path === '/projects/5/trash/pages') {
      if (mocks.trashError) throw mocks.trashError
      return { items: mocks.trashedPages, retention_days: 14 }
    }
    if (path === '/system/prefill-engines')
      return { recommended: 'ocr', ocr: { available: true }, model: { available: false } }
    return { items: [] }
  }),
  apiPost: vi.fn(async (path: string, body: unknown) => {
    mocks.posted.push({ path, body })
    if (path === '/projects/5/pages/reorder') {
      if (mocks.reorderError) throw mocks.reorderError
      return {
        items: [
          { id: 3, sort_order: 1 },
          { id: 1, sort_order: 2 },
          { id: 2, sort_order: 3 },
        ],
        updated: 3,
      }
    }
    return { moved: 1 }
  }),
  apiPatch: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
}))

vi.mock('../app/auth', () => ({
  useAuth: () => ({
    enabled: true,
    user: { id: 1, username: 'alice', role: mocks.canEdit ? 'editor' : 'viewer' },
  }),
  useCanAdminister: () => false,
}))

vi.mock('../app/inference', () => ({
  useInference: () => ({ enabled: true, available: false }),
}))

function renderPage(entry = '/projects/5') {
  return render(
    <TestQueryProvider>
      <ConfirmProvider>
        <MemoryRouter initialEntries={[entry]}>
          <Routes>
            <Route path="/projects/:id" element={<ProjectDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ConfirmProvider>
    </TestQueryProvider>,
  )
}

beforeEach(() => {
  setLocale('en')
  mocks.posted = []
  mocks.canEdit = true
  mocks.reorderError = null
  mocks.trashError = null
  mocks.trashedPages = []
  // Deliberately ordered by sort_order rather than filename: folio_010 (#1), folio_001 (#2), folio_002 (#3)
  mocks.pages = [
    makePage(3, 'folio_010.tif', 1, 'approved'),
    makePage(1, 'folio_001.tif', 2, 'new'),
    makePage(2, 'folio_002.tif', 3, 'new'),
  ]
})

afterEach(() => {
  cleanup()
})

describe('ProjectDetailPage page reordering', () => {
  it('renders pages in sort_order with 1-based position badges', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('folio_010.tif')).toBeInTheDocument())

    const cards = document.querySelectorAll('li[data-page-id]')
    expect([...cards].map((el) => el.getAttribute('data-page-id'))).toEqual(['3', '1', '2'])
    expect(within(cards[0] as HTMLElement).getByText('#1')).toBeInTheDocument()
    expect(within(cards[1] as HTMLElement).getByText('#2')).toBeInTheDocument()
    expect(within(cards[2] as HTMLElement).getByText('#3')).toBeInTheDocument()
  })

  it('reorders via inline left/right drag-and-drop and preserves collection drops', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('folio_010.tif')).toBeInTheDocument())

    const card1 = document.querySelector('li[data-page-id="1"]') as HTMLElement
    vi.spyOn(card1, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      width: 200,
      top: 0,
      height: 300,
      right: 300,
      bottom: 300,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    })

    const dt = {
      types: [PAGES_MIME],
      getData: (type: string) => (type === PAGES_MIME ? JSON.stringify([2]) : ''),
      setData: vi.fn(),
      effectAllowed: 'move',
      dropEffect: 'move',
    }

    // Drag over left half -> before indicator
    const overEv = createEvent.dragOver(card1)
    Object.defineProperty(overEv, 'dataTransfer', { value: dt })
    Object.defineProperty(overEv, 'clientX', { value: 120 })
    fireEvent(card1, overEv)
    expect(screen.getByTestId('drop-indicator-1-before')).toBeInTheDocument()

    // Drop on left half -> calls /pages/reorder with before_page_id
    const dropEv = createEvent.drop(card1)
    Object.defineProperty(dropEv, 'dataTransfer', { value: dt })
    Object.defineProperty(dropEv, 'clientX', { value: 120 })
    fireEvent(card1, dropEv)
    await waitFor(() =>
      expect(mocks.posted).toContainEqual({
        path: '/projects/5/pages/reorder',
        body: { page_ids: [2], before_page_id: 1, after_page_id: undefined },
      }),
    )

    // Dragging onto CollectionsPanel still assigns collection without calling reorder
    const collectionRow = screen.getByText('Register A').closest('li') as HTMLElement
    fireEvent.dragOver(collectionRow, { dataTransfer: dt })
    fireEvent.drop(collectionRow, { dataTransfer: dt })
    await waitFor(() =>
      expect(mocks.posted).toContainEqual({
        path: '/projects/5/pages/collection',
        body: { page_ids: [2], collection_id: 11 },
      }),
    )
  })

  it('disables inline drag-to-reorder when filtered and shows explanation', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('folio_010.tif')).toBeInTheDocument())

    const search = screen.getByRole('searchbox')
    fireEvent.change(search, { target: { value: 'folio_00' } })

    expect(
      screen.getByText(/Clear status and search filters to drag thumbnails into a new order/i),
    ).toBeInTheDocument()

    const card1 = document.querySelector('li[data-page-id="1"]') as HTMLElement
    const dt = {
      types: [PAGES_MIME],
      getData: (type: string) => (type === PAGES_MIME ? JSON.stringify([2]) : ''),
    }
    fireEvent.dragOver(card1, { dataTransfer: dt, clientX: 10 })
    fireEvent.drop(card1, { dataTransfer: dt, clientX: 10 })
    expect(mocks.posted.filter((p) => p.path.endsWith('/reorder'))).toHaveLength(0)
  })

  it('opens Move to position modal from selection bar and submits target_position', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByText('folio_010.tif')).toBeInTheDocument())

    const cb1 = screen.getByRole('checkbox', { name: /Select folio_001\.tif/i })
    const cb2 = screen.getByRole('checkbox', { name: /Select folio_002\.tif/i })
    fireEvent.click(cb1)
    fireEvent.click(cb2)

    const bar = screen.getByTestId('selection-bar')
    fireEvent.click(within(bar).getByRole('button', { name: 'Move to position…' }))

    const dialog = screen.getByRole('dialog', { name: 'Move 2 pages to position' })
    const input = within(dialog).getByLabelText('Target position') as HTMLInputElement
    fireEvent.change(input, { target: { value: '1' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move pages' }))

    await waitFor(() =>
      expect(mocks.posted).toContainEqual({
        path: '/projects/5/pages/reorder',
        body: { page_ids: [1, 2], target_position: 1 },
      }),
    )
  })

  it('shows position numbers and Move to position action in table view, and resets to filename order', async () => {
    renderPage('/projects/5?view=table')
    await waitFor(() => expect(screen.getByText('folio_010.tif')).toBeInTheDocument())

    expect(screen.getByText('#1')).toBeInTheDocument()
    const moveBtn = screen.getByRole('button', { name: 'Move folio_002.tif to position' })
    fireEvent.click(moveBtn)

    const dialog = screen.getByRole('dialog', { name: 'Move 1 page to position' })
    expect(within(dialog).getByText('Current position: #3')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    // Reset to filename order from project toolbar menu
    fireEvent.click(screen.getByText('More actions'))
    fireEvent.click(screen.getByRole('button', { name: 'Reset to filename order' }))
    const confirmReset = await screen.findByRole('button', { name: 'Reset order' })
    expect(mocks.posted.some((p) => p.path === '/projects/5/pages/reorder')).toBe(false)
    fireEvent.click(confirmReset)
    await waitFor(() =>
      expect(mocks.posted).toContainEqual({
        path: '/projects/5/pages/reorder',
        body: { reset_to_filename: true },
      }),
    )
  })

  it('hides drag and Move to position controls for viewer accounts', async () => {
    mocks.canEdit = false
    renderPage()
    await waitFor(() => expect(screen.getByText('folio_010.tif')).toBeInTheDocument())

    const card = document.querySelector('li[data-page-id="3"]') as HTMLElement
    expect(card.getAttribute('draggable')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Move to position…' })).not.toBeInTheDocument()
  })

  it('shows inline ErrorNotice inside MovePositionDialog on reorder failure, preserves position, and clears on close', async () => {
    mocks.reorderError = new Error('HTTP 500: reorder failed')
    renderPage()
    await waitFor(() => expect(screen.getByText('folio_010.tif')).toBeInTheDocument())

    const cb1 = screen.getByRole('checkbox', { name: /Select folio_001\.tif/i })
    fireEvent.click(cb1)

    const bar = screen.getByTestId('selection-bar')
    fireEvent.click(within(bar).getByRole('button', { name: 'Move to position…' }))

    const dialog = screen.getByRole('dialog', { name: 'Move 1 page to position' })
    const input = within(dialog).getByLabelText('Target position') as HTMLInputElement
    fireEvent.change(input, { target: { value: '3' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move page' }))

    await waitFor(() => {
      expect(within(dialog).getByRole('alert')).toBeInTheDocument()
    })
    // Modal stays open and preserves entered position
    expect(input.value).toBe('3')

    // Closing clears the error when reopened
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    fireEvent.click(within(bar).getByRole('button', { name: 'Move to position…' }))
    const reopened = screen.getByRole('dialog', { name: 'Move 1 page to position' })
    expect(within(reopened).queryByRole('alert')).not.toBeInTheDocument()
    fireEvent.click(within(reopened).getByRole('button', { name: 'Cancel' }))

    // Drag-and-drop reorder failure still routes to page-level ErrorNotice
    const card1 = document.querySelector('li[data-page-id="1"]') as HTMLElement
    vi.spyOn(card1, 'getBoundingClientRect').mockReturnValue({
      left: 100,
      width: 200,
      top: 0,
      height: 300,
      right: 300,
      bottom: 300,
      x: 100,
      y: 0,
      toJSON: () => ({}),
    })
    const dt = {
      types: [PAGES_MIME],
      getData: (type: string) => (type === PAGES_MIME ? JSON.stringify([2]) : ''),
    }
    const dropEv = createEvent.drop(card1)
    Object.defineProperty(dropEv, 'dataTransfer', { value: dt })
    Object.defineProperty(dropEv, 'clientX', { value: 120 })
    fireEvent(card1, dropEv)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
  })

  it('stores trash fetch errors on ProjectDetailPage and displays retryable ErrorNotice in PageTrashDrawer', async () => {
    mocks.trashError = new Error('Failed to fetch')
    renderPage()
    await waitFor(() => expect(screen.getByText('folio_010.tif')).toBeInTheDocument())

    // Main workspace remains accessible despite background trash error
    fireEvent.click(screen.getByRole('button', { name: 'Trash' }))
    const drawer = screen.getByRole('dialog', { name: 'Trash' })
    await waitFor(() => {
      expect(within(drawer).getByRole('alert')).toBeInTheDocument()
    })
    expect(within(drawer).queryByText('Trash is empty.')).not.toBeInTheDocument()

    // Retry recovers when backend succeeds
    mocks.trashError = null
    mocks.trashedPages = [
      {
        id: 99,
        project_id: 5,
        rel_path: 'deleted_folio.tif',
        source_kind: 'image',
        pdf_page: null,
        width: 800,
        height: 1000,
        status: 'new',
        blocks: 0,
        deleted_at: '2026-12-20T10:00:00+00:00',
        deleted_by: 1,
        deleted_by_name: 'alice',
        days_remaining: 10,
      },
    ]
    fireEvent.click(within(drawer).getByRole('button', { name: 'Retry' }))
    expect(await within(drawer).findByText('deleted_folio.tif')).toBeInTheDocument()
    expect(within(drawer).queryByRole('alert')).not.toBeInTheDocument()
  })
})
