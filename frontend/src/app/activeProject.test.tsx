// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { apiGet } from '../lib/api'
import type { Project } from '../lib/types'
import { useProjects, writeActiveProject } from './activeProject'

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(),
}))

const makeProject = (id: number, pages_count: number, name = `Project ${id}`): Project => ({
  id,
  name,
  owner_id: 1,
  root_dir: '/data',
  archive_dir: null,
  settings_json: {},
  pages_count,
  approved_pages: 0,
  to_check_pages: 0,
  cover_page_id: null,
  last_activity_at: '2026-01-01T00:00:00Z',
  created_at: '2026-01-01T00:00:00Z',
  owner_name: 'admin',
  members_count: 1,
})

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('useProjects', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
    window.localStorage.clear()
  })

  it('calls onPick(routeId) immediately on mount and fetches single-project metadata', async () => {
    const req = deferred<Project>()
    vi.mocked(apiGet).mockReturnValueOnce(req.promise)
    const onPick = vi.fn()
    const onError = vi.fn()
    let latest: Project[] = []

    function Probe() {
      latest = useProjects(onPick, onError)
      return null
    }

    render(
      <MemoryRouter initialEntries={['/progetti/7/studio']}>
        <Routes>
          <Route path="/progetti/:id/studio" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

    // onPick runs on mount before GET /projects/7 resolves.
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(7)
    expect(apiGet).toHaveBeenCalledTimes(1)
    expect(apiGet).toHaveBeenCalledWith('/projects/7')
    expect(latest).toEqual([])

    const project = makeProject(7, 12, 'Shipping Register')
    await act(async () => {
      req.resolve(project)
      await req.promise
    })

    await waitFor(() => expect(latest).toEqual([project]))
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onError).not.toHaveBeenCalled()
  })

  it('forwards single-project fetch errors to onError when mounted on a project route', async () => {
    const req = deferred<Project>()
    vi.mocked(apiGet).mockReturnValueOnce(req.promise)
    const onPick = vi.fn()
    const onError = vi.fn()

    function Probe() {
      useProjects(onPick, onError)
      return null
    }

    render(
      <MemoryRouter initialEntries={['/progetti/9/studio']}>
        <Routes>
          <Route path="/progetti/:id/studio" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(onPick).toHaveBeenCalledWith(9)
    const err = new Error('not found')
    await act(async () => {
      req.reject(err)
      await Promise.resolve()
    })

    await waitFor(() => expect(onError).toHaveBeenCalledWith(err))
  })

  it('falls back to GET /projects and pickActive when no route project id is present', async () => {
    const items = [makeProject(1, 3), makeProject(2, 15)]
    writeActiveProject(1)
    const req = deferred<{ items: Project[] }>()
    vi.mocked(apiGet).mockReturnValueOnce(req.promise)
    const onPick = vi.fn()
    let latest: Project[] = []

    function Probe() {
      latest = useProjects(onPick)
      return null
    }

    render(
      <MemoryRouter initialEntries={['/playground']}>
        <Routes>
          <Route path="/playground" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    )

    expect(onPick).not.toHaveBeenCalled()
    expect(apiGet).toHaveBeenCalledWith('/projects')

    await act(async () => {
      req.resolve({ items })
      await req.promise
    })

    await waitFor(() => expect(latest).toEqual(items))
    expect(onPick).toHaveBeenCalledTimes(1)
    expect(onPick).toHaveBeenCalledWith(1)
  })
})
