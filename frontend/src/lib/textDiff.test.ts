import { describe, expect, it } from 'vitest'
import {
  alignBlocksForDiff,
  computeCer,
  computeTextDiff,
  computeWer,
  editDistance,
} from './textDiff'

describe('textDiff', () => {
  describe('computeCer & computeWer', () => {
    it('handles empty strings and exact matches', () => {
      expect(computeCer('', '')).toBe(0)
      expect(computeCer('', 'abc')).toBe(1)
      expect(computeCer('abc', '')).toBe(1)
      expect(computeCer('sancti', 'sancti')).toBe(0)

      expect(computeWer('', '')).toBe(0)
      expect(computeWer('   ', '')).toBe(0)
      expect(computeWer('', 'hello')).toBe(1)
      expect(computeWer('hello world', 'hello   world')).toBe(0)
    })

    it('computes exact Levenshtein ratios matching backend evaluate.py', () => {
      // 'studie' -> 'studio': 1 substitution / 6 chars
      expect(computeCer('studio', 'studie')).toBeCloseTo(1 / 6, 6)
      // 'Incipit epistola beati' vs 'Incipit epistola sancti': 1 of 3 words
      expect(computeWer('Incipit epistola sancti', 'Incipit epistola beati')).toBeCloseTo(1 / 3, 6)
    })

    it('handles Unicode code points without splitting surrogate pairs', () => {
      expect(editDistance(['a', '𐌀', 'b'], ['a', '𐌁', 'b'])).toBe(1)
      expect(computeCer('a𐌀b', 'a𐌁b')).toBeCloseTo(1 / 3, 6)
    })
  })

  describe('computeTextDiff', () => {
    it('returns empty segments when both inputs are empty', () => {
      expect(computeTextDiff('', '', 'char')).toEqual({ segments: [], fallbackUsed: false })
    })

    it('returns a single equal segment for exact matches', () => {
      expect(computeTextDiff('Frater Ambrosius', 'Frater Ambrosius', 'char')).toEqual({
        segments: [{ kind: 'equal', text: 'Frater Ambrosius' }],
        fallbackUsed: false,
      })
    })

    it('marks hypothesis-only text as del and ground-truth-only text as ins', () => {
      const onlyHyp = computeTextDiff('', 'extra', 'char')
      expect(onlyHyp.segments).toEqual([{ kind: 'del', text: 'extra' }])

      const onlyGt = computeTextDiff('missing', '', 'char')
      expect(onlyGt.segments).toEqual([{ kind: 'ins', text: 'missing' }])
    })

    it('aligns character-level substitutions with del before ins', () => {
      const { segments, fallbackUsed } = computeTextDiff('studio', 'studie', 'char')
      expect(fallbackUsed).toBe(false)
      expect(segments).toEqual([
        { kind: 'equal', text: 'studi' },
        { kind: 'del', text: 'e' },
        { kind: 'ins', text: 'o' },
      ])
    })

    it('aligns word-level substitutions while preserving whitespace', () => {
      const { segments, fallbackUsed } = computeTextDiff(
        'Incipit epistola sancti Hieronymi',
        'Incipit epistola beati Hieronymi',
        'word',
      )
      expect(fallbackUsed).toBe(false)
      expect(segments).toEqual([
        { kind: 'equal', text: 'Incipit epistola ' },
        { kind: 'del', text: 'beati' },
        { kind: 'ins', text: 'sancti' },
        { kind: 'equal', text: ' Hieronymi' },
      ])
    })

    it('bounds runtime on very long differing strings via fallback', () => {
      const gt = Array.from({ length: 600 }, (_, i) => `word${i}`).join(' ')
      const hyp = Array.from({ length: 600 }, (_, i) => `diff${i}`).join(' ')
      const res = computeTextDiff(gt, hyp, 'char')
      expect(res.fallbackUsed).toBe(true)
      // Reconstructing gt (equal + ins) and hyp (equal + del) must match originals exactly.
      const reconGt = res.segments
        .filter((s) => s.kind !== 'del')
        .map((s) => s.text)
        .join('')
      const reconHyp = res.segments
        .filter((s) => s.kind !== 'ins')
        .map((s) => s.text)
        .join('')
      expect(reconGt).toBe(gt)
      expect(reconHyp).toBe(hyp)
    })
  })

  describe('alignBlocksForDiff', () => {
    it('pairs non-empty blocks in reading order and computes per-block CER/WER', () => {
      const aligned = alignBlocksForDiff(
        [
          { label: 'Title', content: 'Capitulum primum' },
          { label: 'Text', content: '   ' },
          { label: 'Text', content: 'In principio' },
        ],
        [{ label: 'Title', content: 'Capitulum prirnum' }],
      )
      expect(aligned).toHaveLength(2)
      expect(aligned[0].label).toBe('Title')
      expect(aligned[0].cer).toBeGreaterThan(0)
      expect(aligned[0].wer).toBeCloseTo(0.5, 5)
      expect(aligned[1]).toMatchObject({
        label: 'Text',
        gt: 'In principio',
        hyp: '',
        cer: 1,
        wer: 1,
      })
    })
  })
})
