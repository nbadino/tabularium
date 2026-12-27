/**
 * Pause, resume and stop for a recognition run, and the header indicator that
 * finds the runs in progress from any page.
 *
 * A run started from the project page opens its results, which had no way to
 * stop it: with a paid per-page provider that meant hundreds of pages read
 * against the user's will. The controls live here once and every view that
 * shows a running session uses them.
 */

import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { apiPost } from '../lib/api'
import { isRecognitionRunActive, queryKeys, useRecognitionRunsQuery } from '../lib/queries'
import type { RecognitionRun } from '../lib/types'
import { useConfirm } from './confirm'
import { projectPath } from './projectPaths'
import { ErrorNotice, Menu } from './ui'

export const runIsActive = isRecognitionRunActive

type Action = 'pause' | 'resume' | 'cancel'

export function RecognitionRunControls({
  run,
  onChange,
  onError,
  size = '',
}: {
  run: RecognitionRun
  onChange: (run: RecognitionRun) => void
  onError?: (error: unknown) => void
  size?: '' | 'btn-sm'
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const [busy, setBusy] = useState<Action | null>(null)
  if (!runIsActive(run)) return null

  const act = async (action: Action) => {
    if (action === 'cancel') {
      const left = run.total_pages - run.completed_pages
      const ok = await confirm({
        title: t('recognition.stopTitle'),
        message: t('recognition.stopMessage', { n: left }),
        acceptLabel: t('recognition.stop'),
      })
      if (!ok) return
    }
    setBusy(action)
    try {
      const updated = await apiPost<RecognitionRun>(
        `/projects/${run.project_id}/recognition-runs/${run.id}/${action}`,
      )
      queryClient.setQueryData<RecognitionRun[]>(queryKeys.recognitionRuns, (before) =>
        before ? before.map((r) => (r.id === updated.id ? updated : r)) : undefined,
      )
      void queryClient.invalidateQueries({ queryKey: queryKeys.recognitionRuns })
      onChange(updated)
    } catch (e) {
      onError?.(e)
    } finally {
      setBusy(null)
    }
  }

  return (
    <span className="inline-flex flex-wrap gap-2">
      {run.paused ? (
        <button
          type="button"
          className={`btn btn-primary ${size}`}
          disabled={busy != null}
          onClick={() => void act('resume')}
        >
          {t('recognition.resume')}
        </button>
      ) : (
        <button
          type="button"
          className={`btn ${size}`}
          disabled={busy != null}
          onClick={() => void act('pause')}
          title={t('recognition.pauseHint')}
        >
          {t('recognition.pause')}
        </button>
      )}
      <button
        type="button"
        className={`btn btn-danger ${size}`}
        disabled={busy != null}
        onClick={() => void act('cancel')}
      >
        {busy === 'cancel' ? t('recognition.stopping') : t('recognition.stop')}
      </button>
    </span>
  )
}

/** The runs in progress across the projects this user can see, polled from the header. */
export function ActiveRunsIndicator() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [error, setError] = useState<unknown>(null)
  const { data } = useRecognitionRunsQuery()
  const runs = (data ?? []).filter(runIsActive)

  if (runs.length === 0) return null
  const update = (next: RecognitionRun) => {
    queryClient.setQueryData<RecognitionRun[]>(queryKeys.recognitionRuns, (before) =>
      before ? before.map((r) => (r.id === next.id ? next : r)) : [next],
    )
  }
  const anyRunning = runs.some((r) => !r.paused)
  const label =
    runs.length === 1
      ? t(runs[0].paused ? 'recognition.indicatorPaused' : 'recognition.indicatorOne', {
          done: runs[0].completed_pages,
          total: runs[0].total_pages,
        })
      : t('recognition.indicatorMany', { n: runs.length })

  return (
    <Menu
      label={
        <span className="inline-flex items-center gap-1.5" aria-live="polite">
          <span
            aria-hidden="true"
            className={`inline-block h-2 w-2 rounded-full ${anyRunning ? 'animate-pulse bg-[color:var(--color-sig-plate)]' : 'bg-[color:var(--color-ink-3)]'}`}
          />
          {label}
        </span>
      }
    >
      {runs.map((run) => (
        <div key={run.id} className="flex flex-col gap-1.5 px-2 py-1.5">
          <div className="flex items-baseline gap-2">
            <Link
              to={projectPath(run.project_id, `riconoscimenti/${run.id}`)}
              className="font-semibold"
            >
              {t('recognition.indicatorRun', { id: run.id })}
            </Link>
            <span className="mono text-[11px] text-[color:var(--color-ink-3)]">
              {t('recognition.progress', { done: run.completed_pages, total: run.total_pages })}
              {run.paused ? ` · ${t('recognition.statusPaused')}` : ''}
            </span>
          </div>
          <RecognitionRunControls run={run} onChange={update} onError={setError} size="btn-sm" />
        </div>
      ))}
      {error != null && (
        <div className="px-2 pb-1">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}
    </Menu>
  )
}
