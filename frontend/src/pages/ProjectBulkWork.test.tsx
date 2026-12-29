// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { setLocale } from '../i18n'
import { TestQueryProvider } from '../test/queryWrapper'
import ProjectDetailPage from './ProjectDetailPage'

const mocks = vi.hoisted(() => ({
  authEnabled: true,
  canManage: true,
  pages: [] as Array<Record<string, unknown>>,
  posted: [] as Array<{ path: string; body: unknown }>,
  bulkWorkResult: {
    updated: 3,
    updated_ids: [1, 2, 3],
    unchanged: 0,
    skipped_count: 0,
    skipped: [] as Array<{ page_id: number; code: string; reason: string }>,
    items: [] as Array<Record<string, unknown>>,
  },
}))

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path === '/projects/5') {
      return {
        id: 5,
        name: 'Registri',
        archive_dir: null,
        pages_count: mocks.pages.length,
        access: {
          role: mocks.canManage ? 'owner' : 'editor',
          source: 'member',
          can_edit: true,
          can_manage: mocks.canManage,
        },
      }
    }
    if (path === '/projects/5/pages') return { items: mocks.pages }
    if (path === '/projects/5/work-members') {
      return {
        items: [
          { id: 2, username: 'l.bianchi' },
          { id: 3, username: 'm.rossi' },
        ],
      }
    }
    if (path === '/system/prefill-engines')
      return { recommended: 'ocr', ocr: { available: true }, model: { available: false } }
    if (path === '/projects/5/collections') {
      return {
        collections: [],
        unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
        total: { pages: 0, with_drafts: 0, by_status: {} },
      }
    }
    return { items: [] }
  }),
  apiPost: vi.fn(async (path: string, body: unknown) => {
    mocks.posted.push({ path, body })
    if (path === '/projects/5/pages/bulk-work') return mocks.bulkWorkResult
    return { id: 77, project_id: 5 }
  }),
  apiPatch: vi.fn(),
  apiPut: vi.fn(),
  apiDelete: vi.fn(),
  ApiError: class ApiError extends Error {},
}))

vi.mock('../app/auth', () => ({
  useAuth: () => ({
    phase: 'ready',
    enabled: mocks.authEnabled,
    user: mocks.authEnabled ? { id: 1, username: 'owner', role: 'admin', active: true } : null,
  }),
  useCanAdminister: () => mocks.canManage,
}))
vi.mock('../app/inference', () => ({ useInference: () => ({ enabled: true, available: false }) }))

const makePage = (id: number, work?: Record<string, unknown>) => ({
  id,
  project_id: 5,
  rel_path: `p0${id}.png`,
  status: 'annotated',
  blocks: 2,
  drafts: 0,
  width: 100,
  height: 100,
  work: work ?? null,
})

function renderProject(initial = '/progetti/5?vista=tabella') {
  return render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={[initial]}>
        <Routes>
          <Route path="/progetti/:id" element={<ProjectDetailPage />} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

afterEach(() => {
  cleanup()
  mocks.authEnabled = true
  mocks.canManage = true
  mocks.pages = []
  mocks.posted = []
  setLocale('it')
})

describe('ProjectDetailPage — Shift-click range selection, assignee filter, and bulk assignment', () => {
  it('Shift-clicks a range in table view and assigns annotator and reviewer in one request', async () => {
    setLocale('en')
    mocks.pages = [makePage(1), makePage(2), makePage(3), makePage(4)]
    mocks.bulkWorkResult = {
      updated: 3,
      updated_ids: [1, 2, 3],
      unchanged: 0,
      skipped_count: 0,
      skipped: [],
      items: [1, 2, 3].map((id) => ({
        page_id: id,
        assignee_id: 2,
        reviewer_id: 3,
        assignee_name: 'l.bianchi',
        reviewer_name: 'm.rossi',
        state: 'annotation',
        version: 1,
        note: '',
        annotation_revision: 0,
        submitted_revision: null,
        changed_since_submission: false,
        can_assign: true,
        can_submit: false,
        can_review: false,
        can_reopen: false,
      })),
    }

    renderProject('/progetti/5?vista=tabella')
    expect(await screen.findByRole('link', { name: 'p01.png' })).toBeInTheDocument()

    // Select p01 then Shift-click p03 -> selects p01, p02, p03.
    fireEvent.click(screen.getByLabelText('Select p01.png'))
    fireEvent.click(screen.getByLabelText('Select p03.png'), { shiftKey: true })
    expect(screen.getByText('3 pages selected')).toBeInTheDocument()

    // Pick annotator & reviewer in bulk toolbar and save.
    const annotatorSelects = screen.getAllByRole('combobox', { name: 'Annotator' })
    const bulkAnnotator = annotatorSelects[annotatorSelects.length - 1]
    fireEvent.click(bulkAnnotator)
    const annotatorListId = bulkAnnotator.getAttribute('aria-controls')!
    fireEvent.click(
      document
        .getElementById(annotatorListId)!
        .querySelector<HTMLButtonElement>('[role="option"][data-value="2"]')!,
    )

    const reviewerSelect = screen.getByRole('combobox', { name: 'Reviewer' })
    fireEvent.click(reviewerSelect)
    const reviewerListId = reviewerSelect.getAttribute('aria-controls')!
    fireEvent.click(
      document
        .getElementById(reviewerListId)!
        .querySelector<HTMLButtonElement>('[role="option"][data-value="3"]')!,
    )
    fireEvent.click(screen.getByRole('button', { name: 'Save assignment' }))

    await waitFor(() =>
      expect(mocks.posted.some((p) => p.path === '/projects/5/pages/bulk-work')).toBe(true),
    )
    const call = mocks.posted.find((p) => p.path === '/projects/5/pages/bulk-work')!
    expect(call.body).toEqual({
      page_ids: [1, 2, 3],
      assignee_id: 2,
      reviewer_id: 3,
      expected_versions: { 1: 0, 2: 0, 3: 0 },
      confirm_reassign: false,
    })

    // Rows update immediately and show assignment + workflow state.
    expect(await screen.findByText('Assigned 3 · Unchanged 0 · Skipped 0')).toBeInTheDocument()
    expect(screen.getAllByText('l.bianchi → m.rossi')).toHaveLength(3)
  })

  it('supports Shift-click range selection on the thumbnail wall and filters by assignee', async () => {
    setLocale('en')
    mocks.pages = [
      makePage(1, {
        page_id: 1,
        assignee_id: 2,
        assignee_name: 'l.bianchi',
        reviewer_id: 3,
        reviewer_name: 'm.rossi',
        state: 'pending',
        version: 2,
      }),
      makePage(2, {
        page_id: 2,
        assignee_id: 2,
        assignee_name: 'l.bianchi',
        reviewer_id: 3,
        reviewer_name: 'm.rossi',
        state: 'annotation',
        version: 1,
      }),
      makePage(3),
    ]

    renderProject('/progetti/5')
    expect(await screen.findByLabelText('Select p01.png')).toBeInTheDocument()

    // Shift-click range on thumbnail wall.
    fireEvent.click(screen.getByLabelText('Select p01.png'))
    fireEvent.click(screen.getByLabelText('Select p03.png'), { shiftKey: true })
    expect(screen.getByText('3 pages selected')).toBeInTheDocument()

    // Filter by assignee -> only p01 and p02 remain.
    const filterSelect = screen.getAllByRole('combobox', { name: 'Annotator' })[0]
    fireEvent.click(filterSelect)
    const filterListId = filterSelect.getAttribute('aria-controls')!
    fireEvent.click(
      document
        .getElementById(filterListId)!
        .querySelector<HTMLButtonElement>('[role="option"][data-value="2"]')!,
    )
    await waitFor(() => expect(screen.queryByLabelText('Select p03.png')).not.toBeInTheDocument())
    expect(screen.getByLabelText('Select p01.png')).toBeInTheDocument()
    expect(screen.getByLabelText('Select p02.png')).toBeInTheDocument()
  })

  it('hides bulk assignment controls for non-managers', async () => {
    setLocale('en')
    mocks.canManage = false
    mocks.pages = [makePage(1), makePage(2)]

    renderProject('/progetti/5?vista=tabella')
    expect(await screen.findByRole('link', { name: 'p01.png' })).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Select p01.png'))
    expect(screen.getByText('1 page selected')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Save assignment' })).not.toBeInTheDocument()
  })
})
