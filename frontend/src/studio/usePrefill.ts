/**
 * The recognition of the open page: every block the backend writes arrives as an SSE event and
 * appears at once in the panel.
 *
 * During and after the stream the canvas stays CLEAN: the native output is formatted text to
 * review, not boxes on the image. The one exception is tables, whose region must be corrected on
 * the image (see `mapCanvasBlocks`).
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useConfirm } from '../app/confirm'
import { tn, useI18n } from '../i18n'
import { apiDelete } from '../lib/api'
import type { TableGrid } from '../lib/types'
import type { PrefillMode } from './prefill'
import { type PrefillEvent, runPrelabelStream } from './prefillStream'
import type { LivePrefillOutput } from './types'
import type { OpenPage } from './useOpenPage'
import type { PageBlocks } from './usePageBlocks'
import type { PrefillEngine } from './usePrefillEngines'

const NOTICE_MS = 6000

type PrefillSummary = {
  annotation_revision?: number | null
  replaced_blocks?: number
  deskew_angle?: number
  unmapped_labels?: Record<string, number>
}
type Streamed = Extract<PrefillEvent, { type: 'block' }>['block']

export function usePrefill({
  open,
  blocks,
  engine,
  busy,
  setBusy,
  onReplaceAll,
  onError,
}: {
  open: Pick<OpenPage, 'page' | 'projectId' | 'ratio' | 'pageIdRef'>
  blocks: PageBlocks
  engine: PrefillEngine
  /** Owned by the page, because the canvas stops listening to the keyboard while it is true. */
  busy: boolean
  setBusy: (busy: boolean) => void
  /** Everything on the page was deleted to be read again. */
  onReplaceAll: () => void
  onError: (error: unknown) => void
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const { page, projectId, ratio, pageIdRef } = open
  const { ann } = blocks
  // It can delete existing work, so it never starts directly: the dialog asks first.
  const [dialogOpen, setDialogOpen] = useState(false)
  const [progress, setProgress] = useState<{ blocks: number; last: string | null } | null>(null)
  // Start instant of the current prefill (ref: it must not cause renders).
  const startedAt = useRef(Date.now())
  const [liveOutput, setLiveOutput] = useState<LivePrefillOutput | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [notice])

  /** What the replace modes have already deleted on the server must not stay drawn. */
  const dropReplaced = (mode: PrefillMode) => {
    if (mode === 'replace_all') {
      ann.reset([])
      onReplaceAll()
    } else if (mode === 'replace_drafts')
      ann.reset(ann.blocks.filter((b) => !(b.prefill && !b.confirmed)))
  }

  const showBlock = (block: Streamed) => {
    if (block.label === 'Table') {
      ann.insertServerBlock({
        id: `srv-${block.id}`,
        serverId: block.id,
        label: block.label,
        kind: 'rect',
        points: block.points.map(([x, y]) => ({ x: x * ratio, y: y * ratio })),
        content: block.content,
        orderIdx: block.order_idx,
        confirmed: false,
        prefill: block.prefill_source ?? null,
      })
    } else {
      blocks.setDrafts((d) => [
        ...d,
        {
          serverId: block.id,
          label: block.label,
          content: block.content,
          confirmed: false,
          source: block.prefill_source ?? null,
          grid: (block.grid as TableGrid | null) ?? null,
        },
      ])
    }
    setProgress((p) => (p ? { blocks: p.blocks + 1, last: block.label } : p))
  }

  /**
   * Only what the panel does not already show: how many drafts arrived can be read in the rows.
   * What remains are the things that *happened* to the page and are not visible elsewhere.
   */
  const noticeOf = (s: PrefillSummary): string | null => {
    const unmapped = Object.keys(s.unmapped_labels ?? {})
    return (
      [
        (s.replaced_blocks ?? 0) > 0
          ? tn('annotate.prefillReplaced', s.replaced_blocks ?? 0)
          : null,
        s.deskew_angle && Math.abs(s.deskew_angle) >= 0.05
          ? t('annotate.deskewApplied', { angle: s.deskew_angle.toFixed(2) })
          : null,
        unmapped.length > 0
          ? `${t('annotate.unmappedLabels', { labels: unmapped.join(', ') })} ${t('annotate.unmappedLabelsHint')}`
          : null,
      ]
        .filter(Boolean)
        .join(' ') || null
    )
  }

  const run = async (mode: PrefillMode) => {
    if (!page || !projectId) return
    // If the user changes page while it runs, the run goes on on the server (a thread independent
    // of the connection: see `apply` in usePageBlocks) but stops touching the React state —
    // otherwise its events would land on another page, mixing drafts and clearing blocks that have
    // nothing to do with it.
    const targetPageId = page.id
    const isCurrent = () => pageIdRef.current === targetPageId
    try {
      await blocks.flush()
    } catch (e) {
      onError(e)
      return
    }
    setDialogOpen(false)
    setBusy(true)
    startedAt.current = Date.now()
    setProgress({ blocks: 0, last: null })
    blocks.setDrafts([])
    setLiveOutput(null)
    onError(null)
    setNotice(null)
    const abort = new AbortController()
    abortRef.current = abort
    let summary: PrefillSummary | null = null
    let streamError: string | null = null
    const onEvent = (ev: PrefillEvent) => {
      if (ev.type === 'page_done') summary = ev.summary
      else if (ev.type === 'error') streamError = ev.message
      else if (!isCurrent()) return
      else if (ev.type === 'start') dropReplaced(mode)
      else if (ev.type === 'block') showBlock(ev.block)
      else if (ev.type === 'output')
        setLiveOutput((previous) => ({
          phase: ev.phase,
          text: `${previous?.text ?? ''}${ev.text}`,
        }))
      else if (ev.type === 'output_reset') setLiveOutput({ phase: ev.phase, text: '' })
    }
    try {
      await runPrelabelStream({
        projectId,
        body: {
          page_ids: [page.id],
          mode,
          // The dialog has already asked; the server refuses replace_all without it (R9).
          confirm: mode === 'replace_all',
          confidence: 0.5,
          min_size: 10,
          engine: engine === 'ocr' ? 'ocr' : 'model',
          // A single command: the backend resolves the active model's native workflow (which may
          // have one or more passes depending on the producer).
          model_mode: 'native',
        },
        signal: abort.signal,
        onEvent,
      })
    } catch (e) {
      if (isCurrent()) {
        if (abort.signal.aborted) setNotice(t('annotate.prefillStopped'))
        else onError(e)
        setBusy(false)
        setProgress(null)
      }
      if (abortRef.current === abort) abortRef.current = null
      return
    }
    if (abortRef.current === abort) abortRef.current = null
    if (!isCurrent()) return
    if (streamError) onError(streamError)
    const done = summary as PrefillSummary | null
    if (done) {
      // The prefill wrote to the page: adopt its revision, or the next autosave would be refused
      // as a conflict with our own prefill.
      if (done.annotation_revision != null) ann.syncRevision(done.annotation_revision)
      setNotice(noticeOf(done))
    }
    setBusy(false)
    setProgress(null)
    // The drafts STAY in the panel for the review: nothing is loaded onto the image.
  }

  /** Start the page over: every block and draft goes, after a confirmation. */
  const clearPage = async () => {
    if (!page || busy) return
    const ok = await confirm({
      title: t('annotate.clearAll'),
      message: `${t('annotate.clearAllConfirm')} ${t('annotate.clearAllCount', { n: blocks.drafts.length + ann.blocks.length })}`,
    })
    if (!ok) return
    onError(null)
    try {
      await blocks.draftEdits.flush()
      const out = await ann.runExternal(() =>
        apiDelete<{ annotation_revision: number }>(
          `/pages/${page.id}/annotations?expected_revision=${ann.getRevision()}`,
        ),
      )
      ann.reset([], out.annotation_revision)
      blocks.setDrafts([])
      setLiveOutput(null)
      setNotice(t('annotate.clearAllDone'))
    } catch (e) {
      onError(e)
    }
  }

  const clearPageRef = useRef(clearPage)
  clearPageRef.current = clearPage
  const stableClearPage = useCallback(() => clearPageRef.current(), [])
  const stop = useCallback(() => abortRef.current?.abort(), [])
  const dismissNotice = useCallback(() => setNotice(null), [])

  return {
    dialogOpen,
    setDialogOpen,
    run,
    stop,
    clearPage: stableClearPage,
    liveOutput,
    setLiveOutput,
    notice,
    dismissNotice,
    /** What the panel says while the model writes; null when it does not. */
    working:
      busy && progress
        ? {
            engine:
              engine === 'ocr'
                ? t('annotate.prefillEngineOcr')
                : t('annotate.prefillEngineModelNative'),
            startedAt: startedAt.current,
            blocks: progress.blocks,
            last: progress.last,
            output: liveOutput,
          }
        : null,
    /**
     * Another page opened: a run started on the previous one goes on on the server but no longer
     * concerns this view.
     */
    forget: () => {
      setNotice(null)
      setBusy(false)
      setProgress(null)
      setLiveOutput(null)
    },
  }
}

export type Prefill = ReturnType<typeof usePrefill>
