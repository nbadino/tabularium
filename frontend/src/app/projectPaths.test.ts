import { describe, expect, it } from 'vitest'
import { modelsHubPath, validateReturnTo } from './projectPaths'

describe('validateReturnTo & modelsHubPath', () => {
  it('accepts internal project routes with optional subpaths and query strings', () => {
    expect(validateReturnTo('/progetti/4')).toBe('/progetti/4')
    expect(validateReturnTo('/progetti/4/riconoscimenti')).toBe('/progetti/4/riconoscimenti')
    expect(validateReturnTo('/progetti/4/fine-tuning/confronta')).toBe('/progetti/4/fine-tuning/confronta')
    expect(validateReturnTo('/progetti/4?collezione=2')).toBe('/progetti/4?collezione=2')
  })

  it('rejects open redirects, non-project paths, and traversal attempts', () => {
    expect(validateReturnTo(null)).toBeNull()
    expect(validateReturnTo('')).toBeNull()
    expect(validateReturnTo('https://evil.example/progetti/4')).toBeNull()
    expect(validateReturnTo('//evil.example/progetti/4')).toBeNull()
    expect(validateReturnTo('/modelli')).toBeNull()
    expect(validateReturnTo('/progetti/')).toBeNull()
    expect(validateReturnTo('/progetti/4/../../evil')).toBeNull()
    expect(validateReturnTo('/progetti/4\\evil')).toBeNull()
    expect(validateReturnTo('/progetti/4\r\nLocation: https://evil.example')).toBeNull()
  })

  it('builds /modelli links with encoded returnTo only for valid project routes', () => {
    expect(modelsHubPath('/progetti/4/riconoscimenti')).toBe('/modelli?returnTo=%2Fprogetti%2F4%2Friconoscimenti')
    expect(modelsHubPath('https://evil.example')).toBe('/modelli')
    expect(modelsHubPath(null)).toBe('/modelli')
  })
})
