import { describe, expect, it } from 'vitest'
import { buildHighlightedSegments, rebaseTags } from './standoff'
import type { BlockTag } from './types'

function makeTag(patch: Partial<BlockTag>): BlockTag {
  return {
    id: 1,
    block_id: 10,
    tag_type: 'abbreviation',
    start_offset: 0,
    end_offset: 3,
    attrs: {},
    author: 'local',
    created_at: '2026-01-01T00:00:00Z',
    ...patch,
  }
}

describe('standoff offset rebasing', () => {
  it('shifts offsets forward when text is inserted before a tagged span', () => {
    const oldText = 'Anno Dni 1642'
    const newText = 'In Anno Dni 1642'
    const tags = [makeTag({ id: 1, start_offset: 5, end_offset: 8 })] // 'Dni'

    const rebased = rebaseTags(oldText, newText, tags)
    expect(rebased).toHaveLength(1)
    expect(rebased[0].start_offset).toBe(8)
    expect(rebased[0].end_offset).toBe(11)
    expect(newText.slice(rebased[0].start_offset, rebased[0].end_offset)).toBe('Dni')
  })

  it('shifts offsets backward when text before a tagged span is deleted', () => {
    const oldText = 'In Anno Dni 1642'
    const newText = 'Anno Dni 1642'
    const tags = [makeTag({ id: 1, start_offset: 8, end_offset: 11 })] // 'Dni'

    const rebased = rebaseTags(oldText, newText, tags)
    expect(rebased).toHaveLength(1)
    expect(newText.slice(rebased[0].start_offset, rebased[0].end_offset)).toBe('Dni')
  })

  it('expands a tagged span when text is inserted strictly inside it', () => {
    const oldText = 'Anno Dni 1642'
    const newText = 'Anno Domini 1642'
    const tags = [makeTag({ id: 1, start_offset: 5, end_offset: 8 })] // 'Dni'

    const rebased = rebaseTags(oldText, newText, tags)
    expect(rebased).toHaveLength(1)
    expect(newText.slice(rebased[0].start_offset, rebased[0].end_offset)).toBe('Domini')
  })

  it('prunes a tag when its entire covered span is deleted', () => {
    const oldText = 'Anno Dni 1642'
    const newText = 'Anno  1642'
    const tags = [makeTag({ id: 1, start_offset: 5, end_offset: 8 })]

    const rebased = rebaseTags(oldText, newText, tags)
    expect(rebased).toEqual([])
  })

  it('prunes all tags when content becomes empty', () => {
    const tags = [makeTag({ id: 1, start_offset: 0, end_offset: 4 })]
    expect(rebaseTags('Anno', '', tags)).toEqual([])
  })
})

describe('buildHighlightedSegments', () => {
  it('splits plain text and tagged spans into contiguous segments', () => {
    const text = 'Anno Dni 1642'
    const tags = [
      makeTag({ id: 1, tag_type: 'abbreviation', start_offset: 5, end_offset: 8 }),
      makeTag({ id: 2, tag_type: 'unclear', start_offset: 9, end_offset: 13 }),
    ]

    const segments = buildHighlightedSegments(text, tags)
    expect(segments.map((s) => s.text)).toEqual(['Anno ', 'Dni', ' ', '1642'])
    expect(segments[0].tags).toHaveLength(0)
    expect(segments[1].tags.map((t) => t.tag_type)).toEqual(['abbreviation'])
    expect(segments[2].tags).toHaveLength(0)
    expect(segments[3].tags.map((t) => t.tag_type)).toEqual(['unclear'])
  })

  it('handles overlapping tags cleanly without duplicating characters', () => {
    const text = 'abcdef'
    const tags = [
      makeTag({ id: 1, tag_type: 'abbreviation', start_offset: 1, end_offset: 4 }),
      makeTag({ id: 2, tag_type: 'unclear', start_offset: 2, end_offset: 5 }),
    ]

    const segments = buildHighlightedSegments(text, tags)
    expect(segments.map((s) => s.text).join('')).toBe(text)
    expect(segments.find((s) => s.text === 'cd')?.tags).toHaveLength(2)
  })
})
