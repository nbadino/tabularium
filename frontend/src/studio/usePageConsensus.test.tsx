// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { PageItem } from '../lib/types'
import { TestQueryProvider } from '../test/queryWrapper'
import type { PageConsensus } from './consensus'
import { usePageConsensus } from './usePageConsensus'

const compared = (run_id: number) =>
  ({
    run_id,
    models: [],
    outputs: {},
    comparison: { models: [], clusters: [] },
    resolved: [],
  }) as unknown as PageConsensus

vi.mock('../lib/api', () => ({
  apiGet: vi.fn(async (path: string) =>
    path.includes('/decisions') ? { items: [], resolved: [] } : compared(7),
  ),
  apiPost: vi.fn(),
}))

afterEach(cleanup)

it.each([
  ['dropped', null],
  ['read again', compared(8)],
])('keeps a comparison that was %s when the page is saved or turned', async (_what, next) => {
  const page = { id: 1, width: 10, height: 20 } as PageItem
  const { result, rerender } = renderHook(
    (props: { page: PageItem }) =>
      usePageConsensus({ page: props.page, projectId: 1, onError: () => {} }),
    { initialProps: { page }, wrapper: TestQueryProvider },
  )
  await waitFor(() => expect(result.current.consensus?.run_id).toBe(7))
  await act(async () => result.current.setConsensus(next))
  await waitFor(() => expect(result.current.consensus).toEqual(next))
  rerender({ page: { ...page, width: 20, height: 10 } })
  await act(() => new Promise((done) => setTimeout(done, 50)))
  expect(result.current.consensus).toEqual(next)
})
