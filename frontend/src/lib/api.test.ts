import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, apiDelete, apiDownloadFile, apiGet, apiPost } from './api'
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

it('forwards AbortSignal in apiDownloadFile and rethrows AbortError on fetch and stream aborts', async () => {
  const fetchSpy = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.signal?.aborted) {
      throw new DOMException('Aborted', 'AbortError')
    }
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (init?.signal?.aborted) {
          controller.error(new DOMException('Aborted', 'AbortError'))
          return
        }
        controller.enqueue(new Uint8Array([1, 2, 3]))
      },
    })
    return new Response(stream, {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream' },
    })
  })
  vi.stubGlobal('fetch', fetchSpy)

  // Already aborted before fetch
  const preAborted = new AbortController()
  preAborted.abort()
  await expect(
    apiDownloadFile('/projects/1/export', undefined, preAborted.signal),
  ).rejects.toMatchObject({
    name: 'AbortError',
  })
  expect(fetchSpy).toHaveBeenLastCalledWith(
    expect.stringContaining('/projects/1/export'),
    expect.objectContaining({ signal: preAborted.signal }),
  )

  // Aborted mid-stream during reader.read()
  const midStream = new AbortController()
  const onProgress = vi.fn(() => {
    midStream.abort()
  })
  const promise = apiDownloadFile('/projects/1/export', onProgress, midStream.signal)
  await expect(promise).rejects.toMatchObject({ name: 'AbortError' })
  await expect(promise).rejects.not.toBeInstanceOf(ApiError)
  expect(onProgress).toHaveBeenCalledWith(3)
})
