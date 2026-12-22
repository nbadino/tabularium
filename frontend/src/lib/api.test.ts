import { afterEach, expect, it, vi } from 'vitest'
import { ApiError, apiDelete } from './api'
import { describeError } from './errors'

afterEach(() => vi.unstubAllGlobals())

it('a 204 answer is a success without a body', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 204 })))
  await expect(apiDelete('/x')).resolves.toBeUndefined()
})

it('advises about training only when the conflict is about training', () => {
  const hint = (path: string) => describeError(new ApiError('POST', path, 409, '{"detail":"x"}')).suggerimento
  expect(hint('/projects/1/training/start')).toContain('addestramento')
  expect(hint('/pages/1/approve')).not.toContain('addestramento')
})
