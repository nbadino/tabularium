// @vitest-environment jsdom
/** The list of pages says where the sums do not add up, without opening the tables. */

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter } from 'react-router'
import type { PageItem } from '../../lib/types'
import PageSidebar from './PageSidebar'

afterEach(() => cleanup())

const page = (id: number, pdfPage: number): PageItem => ({
  id,
  project_id: 1,
  rel_path: 'annual.pdf',
  abs_path: '/a/annual.pdf',
  source_kind: 'pdf',
  pdf_page: pdfPage,
  width: 1800,
  height: 2600,
  issue_date: null,
  issue_no: null,
  page_no: null,
  page_type: null,
  status: 'annotated',
  created_at: '',
})

describe('PageSidebar', () => {
  it('shows the sums that do not add up, the right ones, and nothing where there are none', () => {
    render(
      <MemoryRouter>
        <PageSidebar
          projects={[]}
          projectId={1}
          pages={[page(4, 3), page(5, 4), page(6, 5)]}
          currentPage={null}
          onProjectChange={vi.fn()}
          onPageSelect={vi.fn()}
          sums={{
            4: { checks: 118, failed: 0, rows: 50, cols: 68 },
            5: { checks: 114, failed: 6, rows: 0, cols: 114 },
          }}
        />
      </MemoryRouter>,
    )
    // p. 5 has only column sums, p. 4 both kinds: the label says so.
    expect(screen.getByText('6 somme di colonna ≠')).toHaveAttribute(
      'class',
      expect.stringContaining('warn'),
    )
    expect(screen.getByTitle('6 somme su 114 non tornano in questa pagina')).toBeTruthy()
    // The correct sums are not an alarm: a quiet sign, not a badge.
    expect(screen.getByLabelText('Row and column sums ok')).toHaveTextContent('✓')
    expect(screen.getAllByText(/≠|✓/)).toHaveLength(2) // the third page has no tables
  })

  it('shows search and state filters even with fewer than 20 pages', () => {
    const pages: PageItem[] = [
      { ...page(1, 1), drafts: 2 },
      { ...page(2, 2), status: 'approved' },
    ]
    render(
      <MemoryRouter>
        <PageSidebar
          projects={[]}
          projectId={1}
          pages={pages}
          currentPage={pages[0]}
          onProjectChange={vi.fn()}
          onPageSelect={vi.fn()}
        />
      </MemoryRouter>,
    )
    expect(screen.getByPlaceholderText('Nome, numero o file…')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Con bozze' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Approvate' })).toBeInTheDocument()
  })

  it('uses the full width in stacked mode when width is not given', () => {
    const { container } = render(
      <MemoryRouter>
        <PageSidebar
          projects={[]}
          projectId={1}
          pages={[page(1, 1)]}
          currentPage={null}
          onProjectChange={vi.fn()}
          onPageSelect={vi.fn()}
        />
      </MemoryRouter>,
    )
    const aside = container.querySelector('aside')
    expect(aside).toHaveClass('w-full')
    expect(aside?.getAttribute('style')).toBeNull()
  })
})
