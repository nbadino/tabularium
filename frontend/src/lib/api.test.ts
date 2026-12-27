import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, apiDelete, apiGet, apiPost } from './api'
import { describeError } from './errors'

afterEach(() => vi.unstubAllGlobals())

it('a 204 answer is a success without a body', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  )
  await expect(apiDelete('/x')).resolves.toBeUndefined()
})

it('advises about training only when the conflict is about training', () => {
  const hint = (path: string) =>
    describeError(new ApiError('POST', path, 409, '{"detail":"x"}')).suggerimento
  expect(hint('/projects/1/training/start')).toContain('addestramento')
  expect(hint('/pages/1/approve')).not.toContain('addestramento')
})

it('forwards AbortSignal to fetch in apiGet and apiPost and rethrows AbortError', async () => {
  const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 })
  })
  vi.stubGlobal('fetch', fetchSpy)

  const controller = new AbortController()
  await expect(apiGet<{ ok: boolean }>('/health', { signal: controller.signal })).resolves.toEqual({
    ok: true,
  })
  expect(fetchSpy).toHaveBeenLastCalledWith(
    expect.stringContaining('/health'),
    expect.objectContaining({ method: 'GET', signal: controller.signal }),
  )

  await expect(
    apiPost<{ ok: boolean }>('/ping', { a: 1 }, { signal: controller.signal }),
  ).resolves.toEqual({ ok: true })
  expect(fetchSpy).toHaveBeenLastCalledWith(
    expect.stringContaining('/ping'),
    expect.objectContaining({ method: 'POST', signal: controller.signal }),
  )

  controller.abort()
  await expect(apiGet('/health', { signal: controller.signal })).rejects.toMatchObject({
    name: 'AbortError',
  })
})
