// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import type { PageItem } from '../lib/types'
import { PageWall } from './PageWall'

afterEach(cleanup)

const SAMPLE_PAGE: PageItem = {
  id: 42,
  project_id: 7,
  rel_path: 'folder/page-001.jpg',
  source_kind: 'image',
  pdf_page: null,
  width: 1200,
  height: 1600,
  issue_date: null,
  issue_no: null,
  page_no: null,
  page_type: null,
  status: 'new',
  created_at: '2026-01-01T00:00:00Z',
  drafts: 0,
}

function Where() {
  const { pathname, search } = useLocation()
  return <output data-testid="where">{pathname + search}</output>
}

describe('PageWall', () => {
  it('renders a 24px check-target checkbox that toggles selection without triggering the card link', () => {
    const onToggle = vi.fn()
    const onSelect = vi.fn()

    render(
      <MemoryRouter initialEntries={['/progetti/7']}>
        <Routes>
          <Route
            path="/progetti/7"
            element={
              <>
                <Where />
                <PageWall
                  pages={[SAMPLE_PAGE]}
                  loading={false}
                  selection={{ selected: new Set(), onToggle, onSelect }}
                />
              </>
            }
          />
          <Route path="*" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    )

    const checkbox = screen.getByRole('checkbox')
    expect(checkbox).toHaveClass('check-target')
    expect(checkbox.closest('a')).toBeNull()

    fireEvent.click(checkbox)
    expect(onToggle).toHaveBeenCalledWith(42, false, [42])
    expect(screen.getByTestId('where')).toHaveTextContent('/progetti/7')
  })

  it('renders color-coded tag badges on page cards when tagsById is provided', () => {
    const taggedPage: PageItem = { ...SAMPLE_PAGE, tag_ids: [10, 11] }
    const tagsById = new Map([
      [
        10,
        {
          id: 10,
          project_id: 7,
          name: 'Handwritten',
          color: 'slate' as const,
          pages: 1,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
      [
        11,
        {
          id: 11,
          project_id: 7,
          name: 'Two-column',
          color: 'ochre' as const,
          pages: 1,
          created_at: '2026-01-01T00:00:00Z',
          updated_at: '2026-01-01T00:00:00Z',
        },
      ],
    ])

    render(
      <MemoryRouter initialEntries={['/projects/7']}>
        <Routes>
          <Route
            path="/projects/7"
            element={<PageWall pages={[taggedPage]} loading={false} tagsById={tagsById} />}
          />
        </Routes>
      </MemoryRouter>,
    )

    expect(screen.getByTestId('page-tag-badge-10')).toHaveTextContent('Handwritten')
    expect(screen.getByTestId('page-tag-badge-11')).toHaveTextContent('Two-column')
  })
})
