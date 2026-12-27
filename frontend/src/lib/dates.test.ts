import { describe, expect, it } from 'vitest'
import { parseServerDate } from './dates'

describe('parseServerDate', () => {
  it('reads a SQLite date without a time zone as UTC', () => {
    expect(parseServerDate('2026-09-21 18:08:45')?.toISOString()).toBe('2026-09-21T18:08:45.000Z')
  })
  it('respects an explicit time zone', () => {
    expect(parseServerDate('2026-09-21T18:08:45+02:00')?.toISOString()).toBe(
      '2026-09-21T16:08:45.000Z',
    )
  })
  it('returns null for empty or unreadable values', () => {
    expect(parseServerDate('')).toBeNull()
    expect(parseServerDate('ieri')).toBeNull()
  })
})
