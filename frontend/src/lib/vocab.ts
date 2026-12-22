/**
 * The interface's vocabulary.
 *
 * The backend speaks English (identifiers and logs); the interface speaks Italian, English or
 * French. No raw enum reaches the screen: every label goes through here — and behind the scenes
 * through the i18n dictionary (`src/i18n/`), so when the language changes everything is updated.
 */

import { t, tn } from '../i18n'

/** State of an archive page, in the product's vocabulary. */
export function statusLabel(s: string): string {
  const key = `vocab.status.${s}`
  const label = t(key)
  return label !== key ? label : s
}

/**
 * A state's rank along the page's path: it serves to sort the review and to understand which step
 * comes next. `review` is outside the progression because it is a step back, not forward.
 */
export const STATUS_RANK: Record<string, number> = {
  new: 0,
  annotated: 1,
  qa: 2,
  approved: 3,
  exported: 4,
  review: -1,
}

/**
 * How a state is read without colour. Every state has a word and a distinct sign: those who
 * cannot tell colours apart, or read with a screen reader, receive the same information as anyone
 * else.
 */
export type StatusTone = 'neutral' | 'progress' | 'ok' | 'warn' | 'sig'

export const STATUS_TONE: Record<string, StatusTone> = {
  new: 'neutral',
  annotated: 'progress',
  qa: 'warn',
  approved: 'ok',
  exported: 'ok',
  review: 'sig',
}

/** Editorial type of the page, in the newspaper's vocabulary. */
export function pageTypeLabel(type: string | null | undefined): string {
  if (!type) return '—'
  const label = t(`vocab.pageType.${type}`)
  return label !== `vocab.pageType.${type}` ? label : type
}

/** State of a training run. */
export function runStateLabel(s: string): string {
  if (s === 'error') s = 'failed'
  if (s === '—') return t('vocab.runState.none')
  const label = t(`vocab.runState.${s}`)
  return label !== `vocab.runState.${s}` ? label : s
}

/**
 * A "finished" run and a "stopped" one are not the same thing and must not look alike: the first
 * exhausted its epochs, the second was stopped by hand and the checkpoint may be partial.
 */
export const RUN_STATE_TONE: Record<string, StatusTone> = {
  error: 'sig',
  running: 'progress',
  finished: 'ok',
  failed: 'sig',
  stopped: 'warn',
  starting: 'progress',
}

/** Sample families of the ms-swift dataset. */
export function familyLabel(f: string): string {
  const label = t(`vocab.family.${f}`)
  return label !== `vocab.family.${f}` ? label : f
}

/** Unit on which the train/val split is cut. */
export function splitStrategyLabel(k: string): string {
  return t(`vocab.splitStrategy.${k}`)
}

/** Training type. */
export function trainTypeLabel(k: string): string {
  return t(`vocab.trainType.${k}`)
}

/**
 * Multilingual plural: `n=1` uses the "one" form of the i18n key. Uses keys of the form {one,
 * other}, e.g. `tn('common.pagesCount', 3)`.
 */
export function pluralN(key: string, n: number): string {
  return tn(key, n)
}

/** Convenient alias: `pages(n)` = plural form of "page". */
export function pages(n: number): string {
  return tn('common.pagesCount', n)
}

/** Convenient alias: `projects(n)` = plural form of "project". */
export function projects(n: number): string {
  return tn('common.projectsCount', n)
}

/** Convenient alias: `lines(n)` = plural form of "line". */
export function lines(n: number): string {
  return tn('common.linesCount', n)
}

/** Convenient alias: `blocks(n)` = plural form of "block". */
export function blocks(n: number): string {
  return tn('common.blocksCount', n)
}

/** Convenient alias: `warnings(n)` = plural form of "warning". */
export function warnings(n: number): string {
  return tn('common.warningsCount', n)
}
/**
 * Readable name of the local serving runtime. The backend speaks in codes (`vllm`, `mlx-vlm`,
 * `onnxruntime`): here they become the word the user sees.
 */
export function localRuntimeLabel(runtime: string | null | undefined): string {
  switch (runtime) {
    case 'vllm':
      return t('localCompute.runtimeVllm')
    case 'mlx-vlm':
      return t('localCompute.runtimeMlx')
    case 'onnxruntime':
      return t('localCompute.runtimeOnnx')
    default:
      return '—'
  }
}
