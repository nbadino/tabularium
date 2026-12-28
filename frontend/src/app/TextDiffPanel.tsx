import { useEffect, useMemo, useState } from 'react'
import { tn, useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import {
  computeTextDiff,
  type DiffGranularity,
  type DiffSegment,
  type TextDiffBlock,
} from '../lib/textDiff'
import { Module } from './ui'

export type DiffViewMode = 'inline' | 'side-by-side'
export type DiffSortBy = 'order' | 'worst-cer'

export interface TextDiffPanelProps {
  blocks: TextDiffBlock[]
  title?: string
  gtLabel?: string
  hypLabel?: string
  /** Initial number of blocks rendered before pagination kicks in (default 50). */
  pageSize?: number
  /** Compact framing for inline panels inside BenchmarkPage or ResultsPage. */
  compact?: boolean
}

const DEFAULT_PAGE_SIZE = 50

function formatMetric(value: number, digits: number): string {
  return Number.isFinite(value) ? value.toFixed(digits) : '—'
}

function InlineDiffView({ segments, emptyLabel }: { segments: DiffSegment[]; emptyLabel: string }) {
  if (segments.length === 0) {
    return <span className="italic text-[color:var(--color-ink-3)]">{emptyLabel}</span>
  }
  return (
    <span className="whitespace-pre-wrap break-words leading-relaxed">
      {segments.map((seg, idx) => {
        if (seg.kind === 'del') {
          return (
            <del
              key={idx}
              className="rounded-[2px] bg-[color:var(--color-sig-wash)] px-0.5 text-[color:var(--color-sig-text)] line-through decoration-[1.5px]"
            >
              {seg.text}
            </del>
          )
        }
        if (seg.kind === 'ins') {
          return (
            <ins
              key={idx}
              className="rounded-[2px] bg-[color:var(--color-ok-wash)] px-0.5 text-[color:var(--color-ok)] no-underline"
            >
              {seg.text}
            </ins>
          )
        }
        return <span key={idx}>{seg.text}</span>
      })}
    </span>
  )
}

function SideBySideView({
  segments,
  gtLabel,
  hypLabel,
  emptyLabel,
}: {
  segments: DiffSegment[]
  gtLabel: string
  hypLabel: string
  emptyLabel: string
}) {
  const gtParts = segments.filter((s) => s.kind !== 'del')
  const hypParts = segments.filter((s) => s.kind !== 'ins')

  return (
    <div className="grid gap-3 md:grid-cols-2">
      <div className="min-w-0 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-2.5 py-2">
        <div className="mb-1 text-[11px] font-semibold text-[color:var(--color-ink-2)]">
          {gtLabel}
        </div>
        <div className="mono whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[color:var(--color-ink)]">
          {gtParts.length === 0 ? (
            <span className="italic text-[color:var(--color-ink-3)]">{emptyLabel}</span>
          ) : (
            gtParts.map((seg, idx) =>
              seg.kind === 'ins' ? (
                <ins
                  key={idx}
                  className="rounded-[2px] bg-[color:var(--color-ok-wash)] px-0.5 text-[color:var(--color-ok)] no-underline"
                >
                  {seg.text}
                </ins>
              ) : (
                <span key={idx}>{seg.text}</span>
              ),
            )
          )}
        </div>
      </div>
      <div className="min-w-0 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-2.5 py-2">
        <div className="mb-1 text-[11px] font-semibold text-[color:var(--color-ink-2)]">
          {hypLabel}
        </div>
        <div className="mono whitespace-pre-wrap break-words text-[12px] leading-relaxed text-[color:var(--color-ink)]">
          {hypParts.length === 0 ? (
            <span className="italic text-[color:var(--color-ink-3)]">{emptyLabel}</span>
          ) : (
            hypParts.map((seg, idx) =>
              seg.kind === 'del' ? (
                <del
                  key={idx}
                  className="rounded-[2px] bg-[color:var(--color-sig-wash)] px-0.5 text-[color:var(--color-sig-text)] line-through decoration-[1.5px]"
                >
                  {seg.text}
                </del>
              ) : (
                <span key={idx}>{seg.text}</span>
              ),
            )
          )}
        </div>
      </div>
    </div>
  )
}

export function TextDiffPanel({
  blocks,
  title,
  gtLabel,
  hypLabel,
  pageSize = DEFAULT_PAGE_SIZE,
  compact = false,
}: TextDiffPanelProps) {
  const { t } = useI18n()
  const [viewMode, setViewMode] = useState<DiffViewMode>('inline')
  const [granularity, setGranularity] = useState<DiffGranularity>('char')
  const [errorsOnly, setErrorsOnly] = useState(false)
  const [minCer, setMinCer] = useState<number>(0)
  const [sortBy, setSortBy] = useState<DiffSortBy>('order')
  const [visibleCount, setVisibleCount] = useState<number>(pageSize)

  useEffect(() => {
    setVisibleCount(pageSize)
  }, [blocks, pageSize])

  const indexed = useMemo(() => blocks.map((block, index) => ({ block, index })), [blocks])

  const filteredAndSorted = useMemo(() => {
    const filtered = indexed.filter(({ block }) => {
      if (!errorsOnly) return true
      if (minCer === 0) return block.cer > 0
      return block.cer >= minCer
    })
    if (sortBy === 'worst-cer') {
      return [...filtered].sort((a, b) => b.block.cer - a.block.cer || a.index - b.index)
    }
    return filtered
  }, [indexed, errorsOnly, minCer, sortBy])

  const shown = filteredAndSorted.slice(0, visibleCount)
  const remaining = filteredAndSorted.length - shown.length

  const computedRows = useMemo(
    () =>
      shown.map(({ block, index }) => ({
        block,
        index,
        diff: computeTextDiff(block.gt, block.hyp, granularity),
      })),
    [shown, granularity],
  )

  const resolvedGtLabel = gtLabel ?? t('diff.groundTruthCol')
  const resolvedHypLabel = hypLabel ?? t('diff.hypothesisCol')

  const countLabel =
    filteredAndSorted.length === blocks.length
      ? tn('diff.blocksCount', blocks.length)
      : t('diff.filteredCount', { shown: filteredAndSorted.length, total: blocks.length })

  const controls = (
    <div className="flex flex-wrap items-center gap-2 text-[12px]">
      <span className="mono rounded-[var(--radius-sm)] bg-[color:var(--color-fill)] px-2 py-0.5 text-[11px] text-[color:var(--color-ink-2)]">
        {countLabel}
      </span>

      <div
        role="group"
        aria-label={t('diff.viewModeLabel')}
        className="inline-flex rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] p-0.5"
      >
        <button
          type="button"
          aria-pressed={viewMode === 'inline'}
          onClick={() => setViewMode('inline')}
          className={`rounded-[3px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
            viewMode === 'inline'
              ? 'bg-[color:var(--color-fill-2)] text-[color:var(--color-ink)]'
              : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
          }`}
        >
          {t('diff.inline')}
        </button>
        <button
          type="button"
          aria-pressed={viewMode === 'side-by-side'}
          onClick={() => setViewMode('side-by-side')}
          className={`rounded-[3px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
            viewMode === 'side-by-side'
              ? 'bg-[color:var(--color-fill-2)] text-[color:var(--color-ink)]'
              : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
          }`}
        >
          {t('diff.sideBySide')}
        </button>
      </div>

      <div
        role="group"
        aria-label={t('diff.granularityLabel')}
        className="inline-flex rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] p-0.5"
      >
        <button
          type="button"
          aria-pressed={granularity === 'char'}
          onClick={() => setGranularity('char')}
          className={`rounded-[3px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
            granularity === 'char'
              ? 'bg-[color:var(--color-fill-2)] text-[color:var(--color-ink)]'
              : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
          }`}
        >
          {t('diff.granularityChar')}
        </button>
        <button
          type="button"
          aria-pressed={granularity === 'word'}
          onClick={() => setGranularity('word')}
          className={`rounded-[3px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
            granularity === 'word'
              ? 'bg-[color:var(--color-fill-2)] text-[color:var(--color-ink)]'
              : 'text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]'
          }`}
        >
          {t('diff.granularityWord')}
        </button>
      </div>

      <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[color:var(--color-ink)]">
        <input
          type="checkbox"
          checked={errorsOnly}
          onChange={(e) => setErrorsOnly(e.target.checked)}
        />
        <span>{t('diff.errorsOnly')}</span>
      </label>

      {errorsOnly && (
        <select
          aria-label={t('diff.minCerLabel')}
          value={String(minCer)}
          onChange={(e) => setMinCer(Number(e.target.value))}
          className="h-7 rounded-[var(--radius-sm)] border border-[color:var(--color-rule-field)] bg-[color:var(--color-sheet)] px-2 text-[11px] text-[color:var(--color-ink)]"
        >
          <option value="0">{t('diff.minCerAny')}</option>
          <option value="0.05">{t('diff.minCer5')}</option>
          <option value="0.1">{t('diff.minCer10')}</option>
          <option value="0.2">{t('diff.minCer20')}</option>
        </select>
      )}

      <select
        aria-label={t('diff.sortLabel')}
        value={sortBy}
        onChange={(e) => setSortBy(e.target.value as DiffSortBy)}
        className="h-7 rounded-[var(--radius-sm)] border border-[color:var(--color-rule-field)] bg-[color:var(--color-sheet)] px-2 text-[11px] text-[color:var(--color-ink)]"
      >
        <option value="order">{t('diff.sortReadingOrder')}</option>
        <option value="worst-cer">{t('diff.sortWorstCer')}</option>
      </select>
    </div>
  )

  const body = (
    <div className="rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-1.5 text-[11px] text-[color:var(--color-ink-2)]">
        <div className="flex flex-wrap items-center gap-3">
          <span className="inline-flex items-center gap-1.5">
            <del className="rounded-[2px] bg-[color:var(--color-sig-wash)] px-1 text-[color:var(--color-sig-text)] line-through">
              abc
            </del>
            <span>{t('diff.legendError')}</span>
          </span>
          <span className="inline-flex items-center gap-1.5">
            <ins className="rounded-[2px] bg-[color:var(--color-ok-wash)] px-1 text-[color:var(--color-ok)] no-underline">
              abc
            </ins>
            <span>{t('diff.legendGroundTruth')}</span>
          </span>
        </div>
        {compact && controls}
      </div>

      {computedRows.length === 0 ? (
        <p className="px-3 py-4 text-[12px] text-[color:var(--color-ink-2)]">
          {t('diff.noMatches')}
        </p>
      ) : (
        <ul className="divide-y divide-[color:var(--color-rule)]">
          {computedRows.map(({ block, index, diff }) => {
            const hasError = block.cer > 0
            return (
              <li
                key={index}
                className="grid gap-3 px-3.5 py-3 text-[12px] hover:bg-[color:var(--color-fill)]/50 lg:grid-cols-12 lg:items-start"
              >
                <div className="flex flex-wrap items-center gap-1.5 lg:col-span-3">
                  <span className="font-semibold text-[color:var(--color-ink)]">
                    {labelName(block.label || 'Text')}
                  </span>
                  <span
                    className={`mono rounded-[var(--radius-sm)] px-1.5 py-0.5 text-[11px] font-medium ${
                      hasError
                        ? 'bg-[color:var(--color-sig-wash)] text-[color:var(--color-sig-text)]'
                        : 'bg-[color:var(--color-ok-wash)] text-[color:var(--color-ok)]'
                    }`}
                  >
                    CER {formatMetric(block.cer, 3)}
                  </span>
                  <span className="mono rounded-[var(--radius-sm)] bg-[color:var(--color-fill)] px-1.5 py-0.5 text-[11px] text-[color:var(--color-ink-2)]">
                    WER {formatMetric(block.wer, 2)}
                  </span>
                </div>
                <div className="min-w-0 lg:col-span-9">
                  {viewMode === 'inline' ? (
                    <div className="mono text-[13px] text-[color:var(--color-ink)]">
                      <InlineDiffView segments={diff.segments} emptyLabel={t('diff.emptyText')} />
                    </div>
                  ) : (
                    <SideBySideView
                      segments={diff.segments}
                      gtLabel={resolvedGtLabel}
                      hypLabel={resolvedHypLabel}
                      emptyLabel={t('diff.emptyText')}
                    />
                  )}
                  {diff.fallbackUsed && (
                    <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
                      {t('diff.fallbackNotice')}
                    </p>
                  )}
                </div>
              </li>
            )
          })}
        </ul>
      )}

      {remaining > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3.5 py-2">
          <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
            {t('diff.filteredCount', {
              shown: shown.length,
              total: filteredAndSorted.length,
            })}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setVisibleCount((c) => c + pageSize)}
            >
              {t('diff.showMore', { n: Math.min(pageSize, remaining) })}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setVisibleCount(filteredAndSorted.length)}
            >
              {t('diff.showAll', { n: filteredAndSorted.length })}
            </button>
          </div>
        </div>
      )}
    </div>
  )

  if (compact) {
    return body
  }

  return (
    <Module tab={title ?? t('evaluate.textRec')} quiet aux={controls} flush>
      {body}
    </Module>
  )
}
