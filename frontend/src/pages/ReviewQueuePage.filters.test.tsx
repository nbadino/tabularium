// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { setLocale } from '../i18n'
import { TestQueryProvider } from '../test/queryWrapper'
import ReviewQueuePage from './ReviewQueuePage'

const mocks = vi.hoisted(() => ({
  auth: {
    phase: 'ready' as const,
    enabled: true,
    user: {
      id: 1,
      username: 'owner',
      role: 'admin' as const,
      active: true,
      email: null,
      must_change_password: false,
      created_at: '',
    },
  },
  canManage: true,
  confirmResult: true,
  confirmCalls: [] as Array<{ title: string; message: string }>,
  getCalls: [] as string[],
  postCalls: [] as Array<{ path: string; body: unknown }>,
  bulkWorkResponse: {
    updated: 3,
    updated_ids: [11, 12, 13],
    unchanged: 0,
    skipped_count: 0,
    skipped: [] as Array<{ page_id: number; code: string; reason: string }>,
    items: [],
  },
  approveResponse: {
    approved: 2,
    confirmed_blocks: 3,
    skipped_count: 1,
    skipped: [{ page_id: 13, reasons: ['Has unverified drafts'] }],
  },
}))

vi.mock('../app/auth', () => ({
  useAuth: () => mocks.auth,
}))

vi.mock('../app/confirm', () => ({
  useConfirm: () => async (req: { title: string; message: string }) => {
    mocks.confirmCalls.push(req)
    return mocks.confirmResult
  },
}))

const sampleQueue = {
  items: [
    {
      page_id: 11,
      rel_path: 'vol_04_p012.tif',
      pdf_page: null,
      page_no: null,
      status: 'qa',
      drafts: 2,
      doubts: 5,
      sums_failed: 2,
      digits: 3,
      text: 0,
      missing: 0,
      sums_checked: 4,
      compared: true,
      checked: true,
      collection_id: 10,
      assignee_id: 2,
      assignee_name: 'l.bianchi',
      reviewer_id: 3,
      reviewer_name: 'm.rossi',
      work_state: 'pending' as const,
      work_version: 2,
    },
    {
      page_id: 12,
      rel_path: 'vol_04_p015.tif',
      pdf_page: null,
      page_no: null,
      status: 'annotated',
      drafts: 1,
      doubts: 4,
      sums_failed: 1,
      digits: 3,
      text: 0,
      missing: 0,
      sums_checked: 2,
      compared: true,
      checked: true,
      collection_id: 10,
      assignee_id: 2,
      assignee_name: 'l.bianchi',
      reviewer_id: 3,
      reviewer_name: 'm.rossi',
      work_state: 'annotation' as const,
      work_version: 1,
    },
    {
      page_id: 13,
      rel_path: 'vol_04_p018.tif',
      pdf_page: null,
      page_no: null,
      status: 'review',
      drafts: 3,
      doubts: 4,
      sums_failed: 0,
      digits: 4,
      text: 0,
      missing: 0,
      sums_checked: 0,
      compared: true,
      checked: true,
      collection_id: 20,
      assignee_id: 4,
      assignee_name: 'g.ferrari',
      reviewer_id: 3,
      reviewer_name: 'm.rossi',
      work_state: 'changes_requested' as const,
      work_version: 3,
    },
  ],
  comparing: 0,
  unread: 12,
  done: 84,
}

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiGet: vi.fn(async (path: string) => {
    mocks.getCalls.push(path)
    if (path === '/projects/5') {
      return {
        id: 5,
        name: 'Archivio 1892',
        access: {
          role: mocks.canManage ? 'owner' : 'editor',
          source: 'member',
          can_edit: true,
          can_manage: mocks.canManage,
        },
      }
    }
    if (path === '/projects/5/collections') {
      return {
        collections: [
          {
            id: 10,
            name: 'Vol. 04 — Ledgers',
            pages: 2,
            with_drafts: 2,
            by_status: {},
            cover_page_id: null,
            created_at: '',
            updated_at: '',
          },
          {
            id: 20,
            name: 'Vol. 05 — Census',
            pages: 1,
            with_drafts: 1,
            by_status: {},
            cover_page_id: null,
            created_at: '',
            updated_at: '',
          },
        ],
        unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
        total: { pages: 3, with_drafts: 3, by_status: {} },
      }
    }
    if (path === '/projects/5/work-members') {
      return {
        items: [
          { id: 2, username: 'l.bianchi' },
          { id: 3, username: 'm.rossi' },
          { id: 4, username: 'g.ferrari' },
        ],
      }
    }
    if (path.startsWith('/projects/5/review-queue')) {
      return sampleQueue
    }
    return {}
  }),
  apiPost: vi.fn(async (path: string, body: unknown) => {
    mocks.postCalls.push({ path, body })
    if (path === '/projects/5/pages/bulk-work') return mocks.bulkWorkResponse
    if (path === '/projects/5/pages/approve') return mocks.approveResponse
    return {}
  }),
}))

function LocationProbe() {
  const { search } = useLocation()
  return <output data-testid="search">{search}</output>
}

function renderQueue(initial = '/progetti/5/revisione') {
  return render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={[initial]}>
        <Routes>
          <Route
            path="/progetti/:id/revisione"
            element={
              <>
                <ReviewQueuePage />
                <LocationProbe />
              </>
            }
          />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

afterEach(() => {
  cleanup()
  mocks.canManage = true
  mocks.confirmResult = true
  mocks.confirmCalls = []
  mocks.getCalls = []
  mocks.postCalls = []
  setLocale('it')
})

async function pickSelect(name: string, value: string) {
  fireEvent.click(screen.getByRole('combobox', { name }))
  const listbox = await screen.findByRole('listbox', { name })
  const opt = listbox.querySelector<HTMLButtonElement>(`[role="option"][data-value="${value}"]`)
  expect(opt).not.toBeNull()
  fireEvent.click(opt!)
}

describe('ReviewQueuePage — filters, Shift-click selection, and batch actions', () => {
  it('syncs server filters to URL search params and queries backend with filter params', async () => {
    setLocale('en')
    renderQueue()

    expect(await screen.findByRole('link', { name: 'vol_04_p012.tif' })).toBeInTheDocument()
    // Assignment & workflow columns are rendered.
    expect(screen.getAllByText('l.bianchi').length).toBeGreaterThan(0)
    expect(screen.getAllByText('m.rossi').length).toBeGreaterThan(0)

    await pickSelect('Collection', '10')
    await pickSelect('Reviewer', '3')
    await pickSelect('State', 'pending')
    await pickSelect('What to check', 'sums_failed')

    await waitFor(() => {
      const lastQueueCall = mocks.getCalls
        .filter((u) => u.startsWith('/projects/5/review-queue'))
        .slice(-1)[0]
      expect(lastQueueCall).toContain('collection=10')
      expect(lastQueueCall).toContain('reviewer_id=3')
      expect(lastQueueCall).toContain('work_state=pending')
      expect(lastQueueCall).toContain('doubt_kind=sums_failed')
    })

    expect(screen.getByTestId('search').textContent).toContain('collection=10')

    const resetBtn = screen.getByRole('button', { name: 'Reset filters' })
    expect(resetBtn).toHaveClass('btn', 'btn-sm')
    fireEvent.click(resetBtn)
    await waitFor(() => expect(screen.getByTestId('search').textContent).toBe(''))
  })

  it('supports Shift-click range selection, batch reassign with confirm_reassign, and batch approve with confirm_drafts', async () => {
    setLocale('en')
    renderQueue()

    expect(await screen.findByRole('link', { name: 'vol_04_p012.tif' })).toBeInTheDocument()

    // The queue is read again after each action.
    const queueReads = () => mocks.getCalls.filter((c) => c.includes('/review-queue')).length
    expect(queueReads()).toBe(1)

    const cb1 = screen.getByLabelText('Select vol_04_p012.tif')
    const cb3 = screen.getByLabelText('Select vol_04_p018.tif')

    // Click row 1, then Shift-click row 3 -> all 3 rows selected.
    fireEvent.click(cb1)
    fireEvent.click(cb3, { shiftKey: true })
    expect(screen.getByText('3 pages selected')).toBeInTheDocument()

    // Batch reassign via bulk-work (row 1 is pending, row 3 is changes_requested -> triggers confirm modal).
    await pickSelect('Batch actions — Annotator', '4')
    await pickSelect('Batch actions — Reviewer', '2')
    fireEvent.click(screen.getByRole('button', { name: 'Save assignment' }))

    await waitFor(() =>
      expect(mocks.postCalls.some((c) => c.path === '/projects/5/pages/bulk-work')).toBe(true),
    )
    expect(mocks.confirmCalls).toHaveLength(1)
    const bulkCall = mocks.postCalls.find((c) => c.path === '/projects/5/pages/bulk-work')!
    expect(bulkCall.body).toEqual({
      page_ids: [11, 12, 13],
      assignee_id: 4,
      reviewer_id: 2,
      expected_versions: { 11: 2, 12: 1, 13: 3 },
      confirm_reassign: true,
    })
    expect(await screen.findByText('Assigned 3 · Unchanged 0 · Skipped 0')).toBeInTheDocument()
    await waitFor(() => expect(queueReads()).toBe(2))

    // Select all and run batch approve with confirm_drafts checked.
    fireEvent.click(screen.getByLabelText('Select all pages'))
    fireEvent.click(screen.getByLabelText('Also confirm drafts'))
    fireEvent.click(screen.getByRole('button', { name: 'Approve 3 pages' }))

    await waitFor(() =>
      expect(mocks.postCalls.some((c) => c.path === '/projects/5/pages/approve')).toBe(true),
    )
    const approveCall = mocks.postCalls.find((c) => c.path === '/projects/5/pages/approve')!
    expect(approveCall.body).toEqual({
      page_ids: [11, 12, 13],
      confirm_drafts: true,
    })
    expect(await screen.findByText(/Has unverified drafts/)).toBeInTheDocument()
    await waitFor(() => expect(queueReads()).toBe(3))
  })

  it('hides bulk assignment controls for non-managers while keeping batch approve', async () => {
    setLocale('en')
    mocks.canManage = false
    renderQueue()

    expect(await screen.findByRole('link', { name: 'vol_04_p012.tif' })).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Select vol_04_p012.tif'))
    expect(screen.getByText('1 page selected')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save assignment' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approve 1 page' })).toBeInTheDocument()
  })
})
