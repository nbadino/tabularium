// @vitest-environment jsdom
/** A library's manifest: its rights are shown before importing, and the outcome is honest. */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { setLocale } from '../i18n'
import IiifImportDialog from './IiifImportDialog'

const h = vi.hoisted(() => ({
  posts: [] as Array<{ path: string; body: unknown }>,
  plan: {} as object,
  jobs: [] as object[],
}))
vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiPost: vi.fn(async (path: string, body: unknown) => {
    h.posts.push({ path, body })
    return path.endsWith('/inspect') ? h.plan : { job_id: 'j1' }
  }),
  apiGet: vi.fn(async () => (h.jobs.length > 1 ? h.jobs.shift() : h.jobs[0])),
}))
beforeEach(() => {
  h.posts = []
  h.plan = {
    url: 'https://lib.org/m',
    label: 'Lloyd’s 1912',
    rights: '',
    attribution: 'Example Library',
    pages: 40,
    without_image: 1,
    already_present: 3,
  }
})
beforeAll(() => setLocale('en'))
afterEach(cleanup)

const job = (more: object) => ({
  id: 'j1',
  status: 'running',
  label: 'L',
  current: 1,
  total: 11,
  report: null,
  error: null,
  ...more,
})
const report = {
  registered: 9,
  duplicates: 0,
  already_present: 0,
  failed: 1,
  reduced: 2,
  cancelled: false,
  stopped: null,
  errors: ['page 7: lib.org answered 403'],
}

async function open(props: object = {}) {
  render(
    <IiifImportDialog
      projectId={5}
      onClose={() => {}}
      onImported={() => {}}
      pollMs={1}
      {...props}
    />,
  )
  fireEvent.change(screen.getByLabelText('IIIF manifest address'), {
    target: { value: 'https://lib.org/m' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Read the manifest' }))
  await screen.findByText('Lloyd’s 1912')
}

it('shows what the manifest holds and warns when the library states no rights', async () => {
  await open()
  expect(screen.getByText('40 pages')).toBeTruthy()
  expect(screen.getByText(/check them before you publish/)).toBeTruthy()
  expect(screen.getByText(/3 are already in the project/)).toBeTruthy()
})

it('imports the chosen pages into a collection and reports small and missing pages', async () => {
  h.jobs = [job({}), job({ status: 'done', report })]
  const onImported = vi.fn()
  const onProgress = vi.fn()
  await open({ onImported, onProgress })
  fireEvent.change(screen.getByLabelText('From page'), { target: { value: '30' } })
  fireEvent.click(screen.getByRole('button', { name: 'Import 11 pages' }))
  await screen.findByText('9 pages imported.')
  expect(h.posts[1]).toEqual({
    path: '/projects/5/iiif/import',
    body: { url: 'https://lib.org/m', first: 30, last: 40, collection_name: 'Lloyd’s 1912' },
  })
  expect(screen.getByText(/2 pages arrived smaller/)).toBeTruthy()
  expect(screen.getByText('page 7: lib.org answered 403')).toBeTruthy()
  expect(onImported).toHaveBeenCalled()
  expect(onProgress).toHaveBeenLastCalledWith(null)
})

it('refuses a page range outside the manifest', async () => {
  await open()
  fireEvent.change(screen.getByLabelText('To page'), { target: { value: '41' } })
  expect((screen.getByRole('button', { name: /^Import/ }) as HTMLButtonElement).disabled).toBe(true)
})

it('stops on request', async () => {
  h.jobs = [job({})]
  await open()
  fireEvent.click(screen.getByRole('button', { name: 'Import 40 pages' }))
  const stop = await screen.findByRole('button', { name: 'Stop' })
  await waitFor(() => expect((stop as HTMLButtonElement).disabled).toBe(false))
  fireEvent.click(stop)
  await waitFor(() =>
    expect(h.posts[h.posts.length - 1].path).toBe('/projects/5/iiif/jobs/j1/cancel'),
  )
  h.jobs = [job({ status: 'done', report: { ...report, cancelled: true } })]
  await screen.findByText(/Import stopped/)
})

it('hands off a running import on unmount without clearing progress', async () => {
  h.jobs = [job({ current: 2, total: 40 })]
  const onJobStarted = vi.fn()
  const onProgress = vi.fn()
  const rendered = render(
    <IiifImportDialog
      projectId={5}
      onClose={() => {}}
      onImported={() => {}}
      onProgress={onProgress}
      onJobStarted={onJobStarted}
      pollMs={20}
    />,
  )
  fireEvent.change(screen.getByLabelText('IIIF manifest address'), {
    target: { value: 'https://lib.org/m' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Read the manifest' }))
  await screen.findByText('Lloyd’s 1912')
  fireEvent.click(screen.getByRole('button', { name: 'Import 40 pages' }))
  await waitFor(() =>
    expect(onJobStarted).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'j1', label: 'Lloyd’s 1912', status: 'running' }),
    ),
  )
  rendered.unmount()
  await new Promise((r) => setTimeout(r, 30))
  expect(onProgress).not.toHaveBeenCalledWith(null)
})

it('notifies onJobFinished with terminal errors even after unmount when parent does not take over', async () => {
  h.jobs = [job({ current: 1, total: 40 }), job({ status: 'failed', error: 'Library unreachable' })]
  const onJobFinished = vi.fn()
  const rendered = render(
    <IiifImportDialog
      projectId={5}
      onClose={() => {}}
      onImported={() => {}}
      onJobFinished={onJobFinished}
      pollMs={15}
    />,
  )
  fireEvent.change(screen.getByLabelText('IIIF manifest address'), {
    target: { value: 'https://lib.org/m' },
  })
  fireEvent.click(screen.getByRole('button', { name: 'Read the manifest' }))
  await screen.findByText('Lloyd’s 1912')
  fireEvent.click(screen.getByRole('button', { name: 'Import 40 pages' }))
  await screen.findByRole('button', { name: 'Stop' })
  rendered.unmount()
  await waitFor(() =>
    expect(onJobFinished).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'j1', status: 'failed', error: 'Library unreachable' }),
    ),
  )
})
