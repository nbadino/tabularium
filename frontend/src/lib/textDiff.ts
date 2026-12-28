/**
 * Client-side character/word diff alignment and CER/WER computation.
 *
 * Matches backend `backend/app/services/evaluate.py` definitions for CER and WER,
 * while bounding DP runtime on very long strings so dense historical pages stay responsive.
 */

import { bboxPoints } from './coords'

export type DiffGranularity = 'char' | 'word'

export interface DiffSegment {
  /**
   * `equal`: shared by ground truth and hypothesis.
   * `del`: hypothesis-only (model error: wrong substitution or insertion).
   * `ins`: ground-truth-only (correct reference missed or substituted by the model).
   */
  kind: 'equal' | 'del' | 'ins'
  text: string
}

export interface TextDiffResult {
  segments: DiffSegment[]
  /** True when the diff fell back to a coarser or coarse-replacement strategy to stay responsive. */
  fallbackUsed: boolean
}

export interface TextDiffBlock {
  label: string
  cer: number
  wer: number
  gt: string
  hyp: string
}

export interface RawPreviewBlock {
  id?: number
  label?: string
  content?: string
  confirmed?: boolean
  /** Corners in the pixels of the page. */
  points?: number[][]
}

export interface BlockComparison {
  blocks: TextDiffBlock[]
  /** Text blocks that only one of the two readings has. */
  unpaired: number
}

/** Upper bound on DP cells (m * n) before falling back to keep rendering under ~10ms. */
const MAX_DIFF_DP_CELLS = 200_000
/** Upper bound on edit-distance DP cells before switching to banded/linear fallback. */
const MAX_METRIC_DP_CELLS = 2_000_000

/** Split into Unicode code points so surrogate pairs are never torn apart. */
function toChars(value: string): string[] {
  return Array.from(value)
}

/** Split into alternating word and whitespace tokens so exact spacing is preserved in diffs. */
function toWordTokens(value: string): string[] {
  if (!value) return []
  return value.match(/\S+|\s+/g) ?? [value]
}

/** Split into whitespace-delimited words, matching Python `str.split()`. */
function toWords(value: string): string[] {
  const trimmed = value.trim()
  if (!trimmed) return []
  return trimmed.split(/\s+/)
}

/** Strip matching prefix and suffix from two token arrays in O(min(m, n)). */
function trimCommonEnds(
  a: string[],
  b: string[],
): {
  prefix: string[]
  suffix: string[]
  midA: string[]
  midB: string[]
} {
  let start = 0
  const minLen = Math.min(a.length, b.length)
  while (start < minLen && a[start] === b[start]) {
    start += 1
  }
  let endA = a.length
  let endB = b.length
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1
    endB -= 1
  }
  return {
    prefix: a.slice(0, start),
    suffix: a.slice(endA),
    midA: a.slice(start, endA),
    midB: b.slice(start, endB),
  }
}

/** Exact Levenshtein distance in O(min(m, n)) space; bounded for extreme inputs. */
export function editDistance(a: string[], b: string[]): number {
  const { midA, midB } = trimCommonEnds(a, b)
  let short = midA
  let long = midB
  if (short.length === 0) return long.length
  if (long.length === 0) return short.length
  if (short.length > long.length) {
    short = midB
    long = midA
  }
  const m = short.length
  const n = long.length

  if (m * n > MAX_METRIC_DP_CELLS) {
    // Banded Levenshtein around the diagonal to avoid O(m*n) freezes on huge strings.
    const band = Math.max(64, Math.abs(n - m) + 64)
    let prev = new Int32Array(m + 1)
    let curr = new Int32Array(m + 1)
    const INF = m + n + 1
    for (let j = 0; j <= m; j += 1) prev[j] = j
    for (let i = 1; i <= n; i += 1) {
      curr.fill(INF)
      const jMin = Math.max(1, i - band)
      const jMax = Math.min(m, i + band)
      if (i <= band) curr[0] = i
      for (let j = jMin; j <= jMax; j += 1) {
        const cost = long[i - 1] === short[j - 1] ? 0 : 1
        curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost)
      }
      const tmp = prev
      prev = curr
      curr = tmp
    }
    return prev[m] >= INF ? Math.max(m, n) : prev[m]
  }

  let prev = new Int32Array(m + 1)
  let curr = new Int32Array(m + 1)
  for (let j = 0; j <= m; j += 1) prev[j] = j
  for (let i = 1; i <= n; i += 1) {
    curr[0] = i
    const li = long[i - 1]
    for (let j = 1; j <= m; j += 1) {
      const cost = li === short[j - 1] ? 0 : 1
      const delCost = prev[j] + 1
      const insCost = curr[j - 1] + 1
      const subCost = prev[j - 1] + cost
      curr[j] =
        delCost < insCost
          ? delCost < subCost
            ? delCost
            : subCost
          : insCost < subCost
            ? insCost
            : subCost
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[m]
}

/** Character Error Rate matching `backend/app/services/evaluate.py::cer`. */
export function computeCer(ref: string, hyp: string): number {
  const refChars = toChars(ref)
  const hypChars = toChars(hyp)
  if (refChars.length === 0) return hypChars.length === 0 ? 0 : 1
  return editDistance(refChars, hypChars) / refChars.length
}

/** Word Error Rate matching `backend/app/services/evaluate.py::wer`. */
export function computeWer(ref: string, hyp: string): number {
  const rw = toWords(ref)
  const hw = toWords(hyp)
  if (rw.length === 0) return hw.length === 0 ? 0 : 1
  return editDistance(rw, hw) / rw.length
}

/** Coalesce adjacent segments with the same kind and drop empty segments. */
function coalesce(segments: DiffSegment[]): DiffSegment[] {
  const out: DiffSegment[] = []
  for (const seg of segments) {
    if (!seg.text) continue
    const last = out.length > 0 ? out[out.length - 1] : null
    if (last && last.kind === seg.kind) {
      last.text += seg.text
    } else {
      out.push({ kind: seg.kind, text: seg.text })
    }
  }
  return out
}

/**
 * Exact LCS-based token diff producing `del` (hyp-only) before `ins` (gt-only)
 * for substitutions, matching natural reading of corrections (`<del>wrong</del><ins>right</ins>`).
 */
function lcsDiff(gtTokens: string[], hypTokens: string[]): DiffSegment[] {
  const m = gtTokens.length
  const n = hypTokens.length
  if (m === 0 && n === 0) return []
  if (m === 0) return [{ kind: 'del', text: hypTokens.join('') }]
  if (n === 0) return [{ kind: 'ins', text: gtTokens.join('') }]

  // dp[i * (n + 1) + j] = LCS length of gtTokens[i..] and hypTokens[j..]
  const cols = n + 1
  const dp = new Int32Array((m + 1) * cols)
  for (let i = m - 1; i >= 0; i -= 1) {
    const row = i * cols
    const nextRow = (i + 1) * cols
    const g = gtTokens[i]
    for (let j = n - 1; j >= 0; j -= 1) {
      if (g === hypTokens[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1
      } else {
        const down = dp[nextRow + j]
        const right = dp[row + j + 1]
        dp[row + j] = down >= right ? down : right
      }
    }
  }

  const raw: DiffSegment[] = []
  let i = 0
  let j = 0
  while (i < m && j < n) {
    if (gtTokens[i] === hypTokens[j]) {
      raw.push({ kind: 'equal', text: gtTokens[i] })
      i += 1
      j += 1
    } else if (dp[i * cols + (j + 1)] >= dp[(i + 1) * cols + j]) {
      // Emit hypothesis deletion/error before ground-truth insertion.
      raw.push({ kind: 'del', text: hypTokens[j] })
      j += 1
    } else {
      raw.push({ kind: 'ins', text: gtTokens[i] })
      i += 1
    }
  }
  while (j < n) {
    raw.push({ kind: 'del', text: hypTokens[j] })
    j += 1
  }
  while (i < m) {
    raw.push({ kind: 'ins', text: gtTokens[i] })
    i += 1
  }
  return coalesce(raw)
}

/**
 * Compute an inline diff between ground truth (`gt`) and model hypothesis (`hyp`).
 *
 * - `equal`: unchanged text
 * - `del`: text present in `hyp` that should be removed/replaced (red + strikethrough)
 * - `ins`: text present in `gt` that the model missed or misread (green)
 */
export function computeTextDiff(
  gt: string,
  hyp: string,
  granularity: DiffGranularity = 'char',
): TextDiffResult {
  if (gt === hyp) {
    return {
      segments: gt ? [{ kind: 'equal', text: gt }] : [],
      fallbackUsed: false,
    }
  }
  if (!gt) {
    return { segments: [{ kind: 'del', text: hyp }], fallbackUsed: false }
  }
  if (!hyp) {
    return { segments: [{ kind: 'ins', text: gt }], fallbackUsed: false }
  }

  const gtTokens = granularity === 'char' ? toChars(gt) : toWordTokens(gt)
  const hypTokens = granularity === 'char' ? toChars(hyp) : toWordTokens(hyp)
  const { prefix, suffix, midA: midGt, midB: midHyp } = trimCommonEnds(gtTokens, hypTokens)

  const segments: DiffSegment[] = []
  let fallbackUsed = false

  if (prefix.length > 0) {
    segments.push({ kind: 'equal', text: prefix.join('') })
  }

  if (midGt.length === 0 && midHyp.length > 0) {
    segments.push({ kind: 'del', text: midHyp.join('') })
  } else if (midHyp.length === 0 && midGt.length > 0) {
    segments.push({ kind: 'ins', text: midGt.join('') })
  } else if (midGt.length * midHyp.length <= MAX_DIFF_DP_CELLS) {
    segments.push(...lcsDiff(midGt, midHyp))
  } else if (granularity === 'char') {
    // Fall back to word-level diff on the differing middle span to bound runtime.
    fallbackUsed = true
    const midGtWords = toWordTokens(midGt.join(''))
    const midHypWords = toWordTokens(midHyp.join(''))
    if (midGtWords.length * midHypWords.length <= MAX_DIFF_DP_CELLS) {
      segments.push(...lcsDiff(midGtWords, midHypWords))
    } else {
      segments.push({ kind: 'del', text: midHyp.join('') })
      segments.push({ kind: 'ins', text: midGt.join('') })
    }
  } else {
    fallbackUsed = true
    segments.push({ kind: 'del', text: midHyp.join('') })
    segments.push({ kind: 'ins', text: midGt.join('') })
  }

  if (suffix.length > 0) {
    segments.push({ kind: 'equal', text: suffix.join('') })
  }

  return { segments: coalesce(segments), fallbackUsed }
}

/** Overlap a pair needs, as in the backend's `layout_match`. */
const PAIR_IOU = 0.5

function iou(a: number[][], b: number[][]): number {
  const p = bboxPoints(a.map(([x, y]) => ({ x, y })))
  const q = bboxPoints(b.map(([x, y]) => ({ x, y })))
  const w = Math.max(0, Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x))
  const h = Math.max(0, Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y))
  const union = p.w * p.h + q.w * q.h - w * h
  return union > 0 ? (w * h) / union : 0
}

/**
 * Pair the blocks of two readings of the same page and compute per-block CER/WER, with the rule of
 * the backend evaluation (`evaluate.py::layout_match`): same label, highest overlap, at least 0.5.
 * Never by position, or one missed block would shift every pair after it. A block found in only
 * one reading has nothing to be measured against: it is counted, not scored. Tables are left out,
 * since their content is a structure and not a transcription.
 */
export function alignBlocksForDiff(
  refBlocks: RawPreviewBlock[],
  hypBlocks: RawPreviewBlock[],
): BlockComparison {
  const refs = refBlocks.filter((b) => b.label !== 'Table' && (b.content ?? '').trim())
  const free = hypBlocks.filter((b) => b.label !== 'Table')
  const blocks: TextDiffBlock[] = []
  for (const ref of refs) {
    let best = -1
    let bestIou = PAIR_IOU
    for (const [i, hyp] of free.entries()) {
      if (hyp.label !== ref.label) continue
      const overlap = iou(ref.points ?? [], hyp.points ?? [])
      if (overlap >= bestIou) {
        best = i
        bestIou = overlap
      }
    }
    if (best < 0) continue
    const [match] = free.splice(best, 1)
    const gt = (ref.content ?? '').trim()
    const hyp = (match.content ?? '').trim()
    blocks.push({
      label: ref.label || 'Text',
      gt,
      hyp,
      cer: computeCer(gt, hyp),
      wer: computeWer(gt, hyp),
    })
  }
  const extra = free.filter((b) => (b.content ?? '').trim()).length
  return { blocks, unpaired: refs.length - blocks.length + extra }
}
