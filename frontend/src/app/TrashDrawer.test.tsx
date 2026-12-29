// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../i18n'
import * as api from '../lib/api'
import { ConfirmProvider } from './confirm'
import { PageTrashDrawer, ProjectTrashDrawer } from './TrashDrawer'

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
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

  it('PageTrashDrawer traps focus, marks background inert, and Escape closes stacked useConfirm before the drawer', async () => {
    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <ConfirmProvider>
          <main>
            <button type="button" onClick={() => setOpen(true)}>
              Open trash
            </button>
          </main>
          {open && (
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
              onClose={() => setOpen(false)}
              onChanged={vi.fn()}
            />
          )}
        </ConfirmProvider>
      )
    }

    const { container } = render(<Host />)
    const trigger = screen.getByRole('button', { name: 'Open trash' })
    trigger.focus()
    fireEvent.click(trigger)

    const drawer = screen.getByRole('dialog', { name: 'Trash' })
    expect(drawer).toHaveAttribute('aria-modal', 'true')
    expect(container).toHaveAttribute('inert')
    expect(screen.getByRole('button', { name: 'Restore all' })).toHaveFocus()

    // Trigger useConfirm modal from inside the drawer.
    const purgeBtn = screen.getByRole('button', { name: 'Delete permanently' })
    purgeBtn.focus()
    fireEvent.click(purgeBtn)

    const confirmDialog = screen.getByRole('dialog', { name: 'Delete page permanently' })
    expect(confirmDialog).toBeInTheDocument()

    // First Escape closes only the confirmation modal and returns focus inside the drawer.
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => {
      expect(
        screen.queryByRole('dialog', { name: 'Delete page permanently' }),
      ).not.toBeInTheDocument()
    })
    expect(screen.getByRole('dialog', { name: 'Trash' })).toBeInTheDocument()
    expect(container).toHaveAttribute('inert')
    expect(purgeBtn).toHaveFocus()

    // Second Escape closes the drawer, clears inert, and restores trigger focus.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(container).not.toHaveAttribute('inert')
    expect(trigger).toHaveFocus()
  })

  it('ProjectTrashDrawer Escape closes stacked purge Modal before closing the drawer', () => {
    function Host() {
      const [open, setOpen] = useState(false)
      return (
        <ConfirmProvider>
          <button type="button" onClick={() => setOpen(true)}>
            Open project trash
          </button>
          {open && (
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
              onClose={() => setOpen(false)}
              onChanged={vi.fn()}
            />
          )}
        </ConfirmProvider>
      )
    }

    const { container } = render(<Host />)
    const trigger = screen.getByRole('button', { name: 'Open project trash' })
    trigger.focus()
    fireEvent.click(trigger)

    expect(container).toHaveAttribute('inert')
    const purgeBtn = screen.getByRole('button', { name: 'Delete permanently' })
    purgeBtn.focus()
    fireEvent.click(purgeBtn)

    expect(screen.getByPlaceholderText('Gazzetta 1848')).toBeInTheDocument()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByPlaceholderText('Gazzetta 1848')).not.toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Trash' })).toBeInTheDocument()
    expect(purgeBtn).toHaveFocus()

    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(container).not.toHaveAttribute('inert')
    expect(trigger).toHaveFocus()
  })

  it('shows inline ErrorNotice inside ProjectTrashDrawer purge modal on failure, preserves typedName, and clears on close', async () => {
    vi.mocked(api.apiDelete).mockRejectedValueOnce(new Error('HTTP 500: purge failed'))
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
          onChanged={vi.fn()}
        />,
      ),
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
    const modal = screen.getByRole('dialog', { name: 'Delete project permanently' })
    const input = screen.getByPlaceholderText('Gazzetta 1848') as HTMLInputElement
    fireEvent.change(input, { target: { value: 'Gazzetta 1848' } })

    const buttons = screen.getAllByRole('button', { name: 'Delete permanently' })
    fireEvent.click(buttons[buttons.length - 1])

    await waitFor(() => {
      expect(modal.querySelector('[role="alert"]')).toBeInTheDocument()
    })
    // Modal stays open and preserves typedName
    expect(screen.getByRole('dialog', { name: 'Delete project permanently' })).toBeInTheDocument()
    expect(input.value).toBe('Gazzetta 1848')

    // Closing and reopening clears stale purgeError
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(
      screen.queryByRole('dialog', { name: 'Delete project permanently' }),
    ).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
    const reopenedModal = screen.getByRole('dialog', { name: 'Delete project permanently' })
    expect(reopenedModal.querySelector('[role="alert"]')).not.toBeInTheDocument()
  })

  it('PageTrashDrawer shows ErrorNotice with Retry button instead of empty state when loadError is set', () => {
    const onRetryLoad = vi.fn()
    render(
      wrap(
        <PageTrashDrawer
          projectId={7}
          items={[]}
          loading={false}
          loadError={new Error('Failed to fetch')}
          onRetryLoad={onRetryLoad}
          retentionDays={14}
          canEdit={true}
          onClose={vi.fn()}
          onChanged={vi.fn()}
        />,
      ),
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('Trash is empty.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetryLoad).toHaveBeenCalledTimes(1)
  })

  it('ProjectTrashDrawer shows ErrorNotice with Retry button instead of empty state when loadError is set', () => {
    const onRetryLoad = vi.fn()
    render(
      wrap(
        <ProjectTrashDrawer
          items={[]}
          loading={false}
          loadError={new Error('Failed to fetch')}
          onRetryLoad={onRetryLoad}
          retentionDays={14}
          onClose={vi.fn()}
          onChanged={vi.fn()}
        />,
      ),
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.queryByText('No projects in Trash.')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetryLoad).toHaveBeenCalledTimes(1)
  })
})
