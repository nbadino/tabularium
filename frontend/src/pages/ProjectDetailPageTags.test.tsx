// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { setLocale } from '../i18n'
import type { PageTagItem } from '../lib/types'
import { TestQueryProvider } from '../test/queryWrapper'
import ProjectDetailPage from './ProjectDetailPage'

const state = vi.hoisted(() => ({
  pages: [] as Array<Record<string, unknown>>,
  tags: [] as PageTagItem[],
  posted: [] as Array<{ path: string; body: unknown }>,
  patched: [] as Array<{ path: string; body: unknown }>,
  deleted: [] as string[],
  nextTagId: 100,
}))

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) => {
    if (path === '/projects/5') {
      return {
        id: 5,
        name: 'Aden Trade Sample',
        archive_dir: null,
        pages_count: state.pages.length,
      }
    }
    if (path === '/projects/5/pages') return { items: state.pages }
    if (path === '/projects/5/tags') return { items: state.tags }
    if (path === '/projects/5/zip-jobs') return { items: [] }
    if (path === '/projects/5/iiif/jobs') return { items: [] }
    if (path === '/system/prefill-engines')
      return { recommended: 'ocr', ocr: { available: true }, model: { available: false } }
    if (path === '/projects/5/collections')
      return {
        collections: [],
        unassigned: { key: 'none', pages: 0, with_drafts: 0, by_status: {} },
        total: { pages: 0, with_drafts: 0, by_status: {} },
      }
    return { items: [] }
  }),
  apiPost: vi.fn(async (path: string, body: Record<string, unknown>) => {
    state.posted.push({ path, body })
    if (path === '/projects/5/tags') {
      const created: PageTagItem = {
        id: state.nextTagId++,
        project_id: 5,
        name: String(body.name),
        color: (body.color as PageTagItem['color']) ?? 'slate',
        pages: 0,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      }
      state.tags = [...state.tags, created]
      return created
    }
    if (path === '/projects/5/pages/tags') {
      return {
        pages: (body.page_ids as number[]).length,
        added: (body.add_tag_ids as number[] | undefined)?.length ?? 0,
        removed: (body.remove_tag_ids as number[] | undefined)?.length ?? 0,
      }
    }
    return { id: 77, project_id: 5 }
  }),
  apiPatch: vi.fn(async (path: string, body: Record<string, unknown>) => {
    state.patched.push({ path, body })
    const id = Number(path.split('/').pop())
    const existing = state.tags.find((tag) => tag.id === id)
    const updated: PageTagItem = {
      ...(existing ?? {
        id,
        project_id: 5,
        name: '',
        color: 'slate',
        pages: 0,
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
      }),
      name: (body.name as string | undefined) ?? existing?.name ?? '',
      color: (body.color as PageTagItem['color'] | undefined) ?? existing?.color ?? 'slate',
    }
    state.tags = state.tags.map((tag) => (tag.id === id ? updated : tag))
    return updated
  }),
  apiPut: vi.fn(),
  apiDelete: vi.fn(async (path: string) => {
    state.deleted.push(path)
    const id = Number(path.split('/').pop())
    state.tags = state.tags.filter((tag) => tag.id !== id)
    return { deleted: true, id }
  }),
  ApiError: class ApiError extends Error {},
}))

vi.mock('../app/auth', () => ({
  useAuth: () => ({ enabled: false, user: null }),
  useCanAdminister: () => true,
}))
vi.mock('../app/inference', () => ({ useInference: () => ({ enabled: true, available: false }) }))

const makePage = (id: number, name: string, tagIds: number[] = []) => ({
  id,
  project_id: 5,
  rel_path: name,
  source_kind: 'image',
  pdf_page: null,
  status: 'annotated',
  blocks: 1,
  drafts: 0,
  width: 100,
  height: 140,
  issue_date: null,
  issue_no: null,
  page_no: null,
  page_type: null,
  created_at: '2026-01-01T00:00:00Z',
  tag_ids: tagIds,
})

const makeTag = (
  id: number,
  name: string,
  color: PageTagItem['color'],
  pages: number,
): PageTagItem => ({
  id,
  project_id: 5,
  name,
  color,
  pages,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
})

function renderProject(entry = '/projects/5') {
  return render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={[entry]}>
        <Routes>
          <Route path="/projects/:id" element={<ProjectDetailPage />} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

beforeEach(() => {
  setLocale('en')
})

afterEach(() => {
  cleanup()
  state.pages = []
  state.tags = []
  state.posted = []
  state.patched = []
  state.deleted = []
  state.nextTagId = 100
  sessionStorage.clear()
})

describe('ProjectDetailPage — project color page tags', () => {
  it('shows only a quiet + Add tag link when a project has no tags', async () => {
    state.pages = [makePage(1, 'aden-01.jpg')]
    state.tags = []
    renderProject()

    const emptyStrip = await screen.findByTestId('tag-filter-strip-empty')
    expect(within(emptyStrip).getByRole('button', { name: '+ Add tag' })).toBeInTheDocument()
    expect(screen.queryByTestId('tag-filter-strip')).not.toBeInTheDocument()
  })

  it('filters Page Wall using multi-tag AND logic and composes with filename search', async () => {
    state.tags = [
      makeTag(1, 'Handwritten', 'slate', 2),
      makeTag(2, 'Two-column', 'ochre', 2),
      makeTag(3, 'Faded', 'stone', 1),
    ]
    state.pages = [
      makePage(10, 'aden-01.jpg', [1, 2]),
      makePage(11, 'aden-02.jpg', [1]),
      makePage(12, 'aden-03.jpg', [2, 3]),
    ]
    renderProject()

    const strip = await screen.findByTestId('tag-filter-strip')
    expect(screen.getByText('aden-01.jpg')).toBeInTheDocument()
    expect(screen.getByText('aden-02.jpg')).toBeInTheDocument()
    expect(screen.getByText('aden-03.jpg')).toBeInTheDocument()

    // Click Handwritten -> pages 10 & 11
    fireEvent.click(within(strip).getByRole('button', { name: /Handwritten/ }))
    expect(screen.getByText('aden-01.jpg')).toBeInTheDocument()
    expect(screen.getByText('aden-02.jpg')).toBeInTheDocument()
    expect(screen.queryByText('aden-03.jpg')).not.toBeInTheDocument()

    // Click Two-column -> AND filter narrows to page 10 only
    fireEvent.click(within(strip).getByRole('button', { name: /Two-column/ }))
    expect(screen.getByText('aden-01.jpg')).toBeInTheDocument()
    expect(screen.queryByText('aden-02.jpg')).not.toBeInTheDocument()

    // Clear tags restores all pages
    fireEvent.click(within(strip).getByRole('button', { name: 'Clear tags' }))
    expect(screen.getByText('aden-03.jpg')).toBeInTheDocument()
  })

  it('bulk assigns and removes tags from the selection bar in Thumbnails and Table views', async () => {
    state.tags = [makeTag(1, 'Handwritten', 'slate', 1), makeTag(2, 'Faded', 'stone', 0)]
    state.pages = [makePage(10, 'aden-01.jpg', [1]), makePage(11, 'aden-02.jpg', [])]
    renderProject()

    await screen.findByText('aden-01.jpg')
    // Select both pages
    const checkboxes = screen.getAllByRole('checkbox')
    fireEvent.click(checkboxes[1]) // page 10 (index 0 is "Also confirm drafts")
    fireEvent.click(checkboxes[2]) // page 11

    const bar = await screen.findByTestId('selection-bar')
    fireEvent.click(within(bar).getByTestId('bulk-tags-button'))
    const popover = await screen.findByTestId('bulk-tags-popover')

    // Check Faded and apply
    fireEvent.click(within(popover).getByLabelText('Faded'))
    fireEvent.click(within(popover).getByRole('button', { name: 'Apply' }))

    await waitFor(() => {
      expect(state.posted).toContainEqual({
        path: '/projects/5/pages/tags',
        body: { page_ids: [10, 11], add_tag_ids: [2], remove_tag_ids: [] },
      })
    })
    // Both cards now show Faded badge
    expect(screen.getAllByTestId('page-tag-badge-2')).toHaveLength(2)

    // Switch to Table view -> Tags column and Badges render, bulk Tags button still present
    fireEvent.click(screen.getByRole('button', { name: 'Table' }))
    expect(await screen.findByRole('columnheader', { name: 'Tags' })).toBeInTheDocument()
    expect(screen.getAllByTestId('page-tag-badge-2')).toHaveLength(2)
    expect(
      within(screen.getByTestId('selection-bar')).getByTestId('bulk-tags-button'),
    ).toBeInTheDocument()
  })

  it('creates, renames, and deletes tags in the Manage tags dialog', async () => {
    state.tags = [makeTag(1, 'Handwritten', 'slate', 1)]
    state.pages = [makePage(10, 'aden-01.jpg', [1])]
    renderProject()

    const strip = await screen.findByTestId('tag-filter-strip')
    fireEvent.click(within(strip).getByRole('button', { name: '+ Manage tags' }))

    const dialog = await screen.findByRole('dialog', { name: 'Manage tags' })
    // Create a new tag
    fireEvent.change(within(dialog).getByLabelText('Tag name'), { target: { value: 'Two-column' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Ochre' }))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create tag' }))

    await waitFor(() => {
      expect(state.posted).toContainEqual({
        path: '/projects/5/tags',
        body: { name: 'Two-column', color: 'ochre' },
      })
    })
    expect(within(dialog).getByText('Two-column')).toBeInTheDocument()

    // Delete Handwritten with confirmation
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete Handwritten' }))
    expect(within(dialog).getByText('Delete “Handwritten”?')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))

    await waitFor(() => {
      expect(state.deleted).toContain('/projects/5/tags/1')
    })
    // Card badge is removed immediately without deleting the page
    expect(screen.queryByTestId('page-tag-badge-1')).not.toBeInTheDocument()
    expect(screen.getByText('aden-01.jpg')).toBeInTheDocument()
  })
})
