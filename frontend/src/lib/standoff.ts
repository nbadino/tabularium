/**
 * Client-side standoff tag offset rebasing and highlight segmentation.
 *
 * Mirrors `backend/app/services/standoff.py` so visual highlights stay aligned on every
 * keystroke before autosave lands on the server.
 */
import type { BlockTag, BlockTagType } from './types'

export const TAG_TYPES: readonly BlockTagType[] = [
  'unclear',
  'abbreviation',
  'gap',
  'strikethrough',
  'superscript',
] as const

export interface HighlightSegment {
  start: number
  end: number
  text: string
  tags: BlockTag[]
}

/**
 * Rebase standoff tag offsets when `oldText` changes to `newText`.
 * Tags whose covered span is deleted are pruned cleanly.
 */
export function rebaseTags<T extends Pick<BlockTag, 'start_offset' | 'end_offset'>>(
  oldText: string,
  newText: string,
  tags: readonly T[],
): T[] {
  if (oldText === newText || tags.length === 0) return [...tags]

  const oldLen = oldText.length
  const newLen = newText.length
  const minLen = Math.min(oldLen, newLen)

  let prefix = 0
  while (prefix < minLen && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix += 1
  }

  let suffix = 0
  const maxSuffix = minLen - prefix
  while (
    suffix < maxSuffix &&
    oldText.charCodeAt(oldLen - 1 - suffix) === newText.charCodeAt(newLen - 1 - suffix)
  ) {
    suffix += 1
  }

  const editStart = prefix
  const oldEditEnd = oldLen - suffix
  const newEditEnd = newLen - suffix
  const delta = newLen - oldLen

  const result: T[] = []
  for (const tag of tags) {
    const s = tag.start_offset
    const e = tag.end_offset
    let nextS: number
    let nextE: number

    if (e <= editStart) {
      nextS = s
      nextE = e
    } else if (s >= oldEditEnd) {
      nextS = s + delta
      nextE = e + delta
    } else if (editStart <= s && e <= oldEditEnd) {
      continue
    } else if (s <= editStart && oldEditEnd <= e) {
      nextS = s
      nextE = e + delta
    } else if (editStart < s && s < oldEditEnd && oldEditEnd < e) {
      nextS = newEditEnd
      nextE = e + delta
    } else {
      nextS = s
      nextE = editStart
    }

    nextS = Math.max(0, Math.min(nextS, newLen))
    nextE = Math.max(0, Math.min(nextE, newLen))
    if (nextS < nextE) {
      result.push({ ...tag, start_offset: nextS, end_offset: nextE })
    }
  }
  return result
}

/**
 * Partition `text` into contiguous non-overlapping segments with their covering tags.
 */
export function buildHighlightedSegments(
  text: string,
  tags: readonly BlockTag[],
): HighlightSegment[] {
  if (!text) return []
  const valid = tags.filter(
    (t) => t.start_offset >= 0 && t.end_offset > t.start_offset && t.end_offset <= text.length,
  )
  if (valid.length === 0) {
    return [{ start: 0, end: text.length, text, tags: [] }]
  }

  const boundarySet = new Set<number>([0, text.length])
  for (const tag of valid) {
    boundarySet.add(tag.start_offset)
    boundarySet.add(tag.end_offset)
  }
  const boundaries = [...boundarySet].sort((a, b) => a - b)
  const segments: HighlightSegment[] = []
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i]
    const end = boundaries[i + 1]
    if (end <= start) continue
    const covering = valid.filter((t) => t.start_offset <= start && t.end_offset >= end)
    segments.push({
      start,
      end,
      text: text.slice(start, end),
      tags: covering,
    })
  }
  return segments
}
