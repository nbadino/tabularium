// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { MemoryRouter, Route, Routes } from 'react-router'
import { setLocale } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { TestQueryProvider } from '../test/queryWrapper'
import ReviewQueuePage from './ReviewQueuePage'

vi.mock('../lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/api')>()),
  apiGet: vi.fn(),
  apiPost: vi.fn(),
}))

afterEach(() => {
  cleanup()
  vi.clearAllMocks()
  vi.useRealTimers()
  setLocale('it')
})

function renderQueue() {
  return render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={['/progetti/5/revisione']}>
        <Routes>
          <Route path="/progetti/:id/revisione" element={<ReviewQueuePage />} />
        </Routes>
      </MemoryRouter>
    </TestQueryProvider>,
  )
}

const sampleQueue = {
  items: [
    {
      page_id: 11,
      rel_path: 'page-11.png',
      checked: true,
      doubts: 2,
      sums_failed: 1,
      digits: 1,
      text: 0,
      missing: 0,
      drafts: 1,
    },
  ],
  comparing: 0,
  unread: 0,
  done: 1,
}

describe('ReviewQueuePage', () => {
  it('stops loading on initial failure, omits Close, and recovers on Retry', async () => {
    setLocale('en')
    let resolveRetry!: (value: typeof sampleQueue) => void
    vi.mocked(apiGet)
      .mockRejectedValueOnce(new Error('Failed to fetch'))
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRetry = resolve
          }),
      )

    renderQueue()

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Close/i })).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByRole('status')).toBeInTheDocument()

    resolveRetry(sampleQueue)
    expect(await screen.findByRole('link', { name: 'page-11.png' })).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('keeps Close on non-blocking errors after data has loaded without trapping in Loading', async () => {
    setLocale('en')
    vi.mocked(apiGet)
      .mockResolvedValueOnce({ ...sampleQueue, comparing: 1 })
      .mockRejectedValueOnce(new Error('Temporary glitch'))

    renderQueue()

    expect(await screen.findByRole('link', { name: 'page-11.png' })).toBeInTheDocument()
    expect(await screen.findByRole('alert', {}, { timeout: 2000 })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Close/i }))
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
    expect(screen.getByRole('link', { name: 'page-11.png' })).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: /Loading/i })).not.toBeInTheDocument()
  })

  it('keeps the error of a failed action while the queue is read again', async () => {
    setLocale('en')
    vi.mocked(apiGet).mockResolvedValue({ ...sampleQueue, comparing: 1 })
    vi.mocked(apiPost).mockRejectedValue(new Error('Approve failed'))
    renderQueue()

    await screen.findByRole('link', { name: 'page-11.png' })
    fireEvent.click(screen.getAllByRole('checkbox')[1])
    fireEvent.click(await screen.findByRole('button', { name: /approve/i }))
    await screen.findByRole('alert')
    const reads = vi.mocked(apiGet).mock.calls.length
    await waitFor(() => expect(vi.mocked(apiGet).mock.calls.length).toBeGreaterThan(reads + 1), {
      timeout: 4000,
    })
    expect(screen.getByRole('alert')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Close/i }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
})
