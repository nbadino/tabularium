import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import * as api from '../lib/api'
import { ConfirmProvider } from './confirm'
import { PageTrashDrawer, ProjectTrashDrawer } from './TrashDrawer'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(),
  apiPost: vi.fn(),
  apiDelete: vi.fn(),
}))

function wrap(node: React.ReactNode) {
  return <ConfirmProvider>{node}</ConfirmProvider>
}

describe('TrashDrawer', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setLocale('en')
  })

  afterEach(() => {
    cleanup()
  })

  it('lists trashed pages with urgency badge and restores a single page', async () => {
    vi.mocked(api.apiPost).mockResolvedValueOnce({ restored: 1, restored_ids: [10] })
    const onChanged = vi.fn()
    render(
      wrap(
        <PageTrashDrawer
          projectId={7}
          items={[
            {
              id: 10,
              project_id: 7,
              rel_path: '1848-03-15_p01.jpg',
              source_kind: 'image',
              pdf_page: null,
              width: 1000,
              height: 1400,
              status: 'annotated',
              blocks: 21,
              deleted_at: '2026-12-14T10:00:00+00:00',
              deleted_by: 1,
              deleted_by_name: 'admin',
              days_remaining: 3,
            },
          ]}
          loading={false}
          retentionDays={14}
          canEdit={true}
          onClose={vi.fn()}
          onChanged={onChanged}
        />,
      ),
    )

    expect(screen.getByText('1848-03-15_p01.jpg')).toBeTruthy()
    expect(screen.getByText('3 days left')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }))
    await waitFor(() => {
      expect(api.apiPost).toHaveBeenCalledWith('/projects/7/trash/pages/restore', {
        page_ids: [10],
      })
      expect(onChanged).toHaveBeenCalled()
    })
  })

  it('requires typing the project name before permanently purging a trashed project', async () => {
    vi.mocked(api.apiDelete).mockResolvedValueOnce({ purged: true, project: 'Gazzetta 1848' })
    const onChanged = vi.fn()
    render(
      wrap(
        <ProjectTrashDrawer
          items={[
            {
              id: 42,
              name: 'Gazzetta 1848',
              created_at: '2026-01-01T00:00:00',
              owner_id: 1,
              owner_name: 'admin',
              deleted_at: '2026-12-20T10:00:00+00:00',
              deleted_by: 1,
              deleted_by_name: 'admin',
              pages_count: 14,
              days_remaining: 10,
            },
          ]}
          loading={false}
          retentionDays={14}
          onClose={vi.fn()}
          onChanged={onChanged}
        />,
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
    const input = screen.getByPlaceholderText('Gazzetta 1848')
    const buttons = screen.getAllByRole('button', { name: 'Delete permanently' })
    const confirmBtn = buttons[buttons.length - 1]
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(true)

    fireEvent.change(input, { target: { value: 'Gazzetta 1848' } })
    expect((confirmBtn as HTMLButtonElement).disabled).toBe(false)

    fireEvent.click(confirmBtn)
    await waitFor(() => {
      expect(api.apiDelete).toHaveBeenCalledWith('/projects/42/purge?confirm=true')
      expect(onChanged).toHaveBeenCalled()
    })
  })
})
