/**
 * Model comparison on the Recognition page:
 * - `useConsensusState`: loads saved models and the latest comparison run, polls while active,
 *   and handles starting, retrying, cancelling, and adopting a run.
 * - `ConsensusLauncher`: focused Compare models control for the right rail (model checklist,
 *   link to manage saved models & API keys in `/modelli`, and start button).
 * - `ConsensusRunTray`: full-width active comparison module rendered below the page grid so
 *   file names, agreement percentages, open counts, and base-model adoption never truncate.
 */

import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useConfirm } from '../app/confirm'
import type { SavedModel } from '../app/models/SavedModelsSection'
import { projectPath } from '../app/projectPaths'
import { Badge, ErrorNotice } from '../app/ui'
import { useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { canUseSavedModel } from '../lib/defaultEngine'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { AdoptResult } from '../studio/consensus'

export type { SavedModel }

export interface ConsensusRun {
  id: number
  project_id: number
  state: 'queued' | 'running' | 'finished' | 'finished_with_errors' | 'failed' | 'cancelled'
  models: { key: string; profile_id: number | null; name: string }[]
  total: number
  succeeded: number
  failed: number
  pending: number
  error: string | null
}

/** One page of a run (`GET …/consensus-runs/{id}/pages`). */
export interface ConsensusRunPage {
  page_id: number
  name: string
  states: Record<string, 'queued' | 'running' | 'finished' | 'failed' | 'cancelled'>
  errors: Record<string, string>
  /** Null until two models have read the page. */
  agreement: number | null
  open: { digits: number; text: number; missing: number } | null
}

const ACTIVE = new Set(['queued', 'running'])

const STATE_MARK: Record<string, string> = {
  queued: '·',
  running: '…',
  finished: '✓',
  failed: '✕',
  cancelled: '–',
}

export interface ConsensusState {
  profiles: SavedModel[]
  chosen: Set<number>
  setChosen: React.Dispatch<React.SetStateAction<Set<number>>>
  run: ConsensusRun | null
  runPages: ConsensusRunPage[]
  busy: boolean
  base: string
  setBase: (value: string) => void
  adopted: { written: number; human: number; missing: number } | null
  clearAdopted: () => void
  error: unknown
  clearError: () => void
  start: (pageIds: number[]) => Promise<void>
  retry: () => Promise<void>
  cancel: () => Promise<void>
  adopt: () => Promise<void>
}

export function useConsensusState(
  projectId: number | '',
  onProfilesChange?: (items: SavedModel[]) => void,
): ConsensusState {
  const { t } = useI18n()
  const confirm = useConfirm()
  const [profiles, setProfiles] = useState<SavedModel[]>([])
  const [chosen, setChosen] = useState<Set<number>>(new Set())
  const [run, setRun] = useState<ConsensusRun | null>(null)
  const [runFetchedAt, setRunFetchedAt] = useState(0)
  const [runPages, setRunPages] = useState<ConsensusRunPage[]>([])
  const [busy, setBusy] = useState(false)
  const [base, setBase] = useState('')
  const [adopted, setAdopted] = useState<{
    written: number
    human: number
    missing: number
  } | null>(null)
  const [error, setError] = useState<unknown>(null)

  const loadProfiles = useCallback(async () => {
    const out = await apiGet<{ items?: SavedModel[] }>('/consensus/profiles')
    const items = out.items ?? []
    setProfiles(items)
    onProfilesChange?.(items)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    void loadProfiles().catch(setError)
  }, [loadProfiles])

  useEffect(() => {
    setRun(null)
    setRunPages([])
    setAdopted(null)
    setBase('')
    if (projectId === '') return
    void apiGet<{ items?: ConsensusRun[] }>(`/projects/${projectId}/consensus-runs`)
      .then((out) => {
        setRunFetchedAt(Date.now())
        setRun(out.items?.[0] ?? null)
      })
      .catch(setError)
  }, [projectId])

  const activeRun = run && ACTIVE.has(run.state) ? run : null
  const runPollQuery = useQuery({
    queryKey: queryKeys.consensusRun(activeRun?.project_id ?? 0, activeRun?.id ?? 0),
    enabled: activeRun != null,
    queryFn: ({ signal }) =>
      apiGet<ConsensusRun>(`/projects/${activeRun!.project_id}/consensus-runs/${activeRun!.id}`, {
        signal,
      }),
    initialData: activeRun ?? undefined,
    initialDataUpdatedAt: runFetchedAt,
    refetchInterval: (q) => {
      const latest = q.state.data ?? activeRun
      return latest && ACTIVE.has(latest.state) ? 2000 : false
    },
    ...POLLING_QUERY_DEFAULTS,
    staleTime: 2000,
  })

  useEffect(() => {
    if (runPollQuery.data && runPollQuery.dataUpdatedAt > runFetchedAt) setRun(runPollQuery.data)
  }, [runPollQuery.data, runPollQuery.dataUpdatedAt, runFetchedAt])

  useEffect(() => {
    if (runPollQuery.error) setError(runPollQuery.error)
  }, [runPollQuery.error])

  const runKey = run ? `${run.id}:${run.state}:${run.succeeded}:${run.failed}` : ''
  useEffect(() => {
    if (!run) {
      setRunPages([])
      return
    }
    let stale = false
    void apiGet<{ items?: ConsensusRunPage[] }>(
      `/projects/${run.project_id}/consensus-runs/${run.id}/pages`,
    )
      .then((out) => {
        if (!stale) setRunPages(out.items ?? [])
      })
      .catch(() => {
        if (!stale) setRunPages([])
      })
    return () => {
      stale = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runKey])

  const start = async (pageIds: number[]) => {
    if (projectId === '') return
    setBusy(true)
    setError(null)
    try {
      const created = await apiPost<ConsensusRun>(`/projects/${projectId}/consensus-runs`, {
        page_ids: pageIds,
        profile_ids: profiles
          .filter((p) => chosen.has(p.id) && canUseSavedModel(p))
          .map((p) => p.id),
      })
      setRunFetchedAt(Date.now())
      setRun(created)
      setAdopted(null)
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const retry = async () => {
    if (!run) return
    setError(null)
    try {
      setRun(
        await apiPost<ConsensusRun>(`/projects/${run.project_id}/consensus-runs/${run.id}/retry`),
      )
    } catch (e) {
      setError(e)
    }
  }

  const cancel = async () => {
    if (!run) return
    setError(null)
    try {
      setRun(
        await apiPost<ConsensusRun>(`/projects/${run.project_id}/consensus-runs/${run.id}/cancel`),
      )
    } catch (e) {
      setError(e)
    }
  }

  const adopt = async () => {
    if (!run) return
    const model = run.models.find((m) => m.key === (base || run.models[0]?.key))
    if (!model) return
    if (
      !(await confirm({
        title: t('consensus.adoptTitle'),
        message: t('consensus.adoptRunConfirm', { name: model.name }),
        acceptLabel: t('consensus.adoptAccept'),
      }))
    ) {
      return
    }
    setBusy(true)
    setError(null)
    try {
      const out = await apiPost<AdoptResult>(
        `/projects/${run.project_id}/consensus-runs/${run.id}/adopt`,
        {
          model_key: model.key,
        },
      )
      setAdopted({
        written: out.written.length,
        human: out.skipped.filter((item) => item.reason === 'human_work').length,
        missing: out.skipped.filter((item) => item.reason === 'no_result').length,
      })
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  return {
    profiles,
    chosen,
    setChosen,
    run,
    runPages,
    busy,
    base,
    setBase,
    adopted,
    clearAdopted: () => setAdopted(null),
    error,
    clearError: () => setError(null),
    start,
    retry,
    cancel,
    adopt,
  }
}

export function ConsensusLauncher({
  consensus,
  projectId,
  pageIds,
  canEdit = true,
  modelsUrl,
}: {
  consensus: ConsensusState
  projectId: number | ''
  pageIds: number[]
  canEdit?: boolean
  modelsUrl: string
}) {
  const { t } = useI18n()
  const { profiles, chosen, setChosen, run, busy, error, clearError, start } = consensus
  const usableChosen = profiles.filter((p) => chosen.has(p.id) && canUseSavedModel(p)).length
  const isRunActive = Boolean(run && ACTIVE.has(run.state))
  const canStart =
    canEdit && usableChosen >= 2 && pageIds.length > 0 && projectId !== '' && !busy && !isRunActive

  return (
    <div className="space-y-3" data-testid="compare-launcher">
      {error != null && <ErrorNotice error={error} onDismiss={clearError} />}

      {profiles.length === 0 ? (
        <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('consensus.noProfiles')}</p>
      ) : (
        <ul className="space-y-2" data-testid="compare-model-list">
          {profiles.map((profile) => {
            const ready = canUseSavedModel(profile)
            return (
              <li key={profile.id}>
                <label
                  className={`flex items-center justify-between gap-2.5 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-3 py-2 text-[13px] transition-colors ${
                    ready
                      ? 'cursor-pointer hover:border-[color:var(--color-rule-strong)]'
                      : 'opacity-70'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2.5">
                    <input
                      type="checkbox"
                      disabled={!ready || !canEdit}
                      checked={chosen.has(profile.id) && ready}
                      onChange={(e) =>
                        setChosen((prev) => {
                          const next = new Set(prev)
                          if (e.target.checked) next.add(profile.id)
                          else next.delete(profile.id)
                          return next
                        })
                      }
                    />
                    <span className="min-w-0 truncate font-medium text-[color:var(--color-ink)]">
                      {profile.name}
                    </span>
                  </span>
                  <Badge tone={ready ? 'ok' : 'warn'}>
                    {ready ? t('recognition.modelReady') : t('recognition.keyMissing')}
                  </Badge>
                </label>
              </li>
            )
          })}
        </ul>
      )}

      <div>
        <Link to={modelsUrl} className="text-[12px] font-medium hover:underline">
          {t('recognition.manageModelsAndKeys')}
        </Link>
      </div>

      <div>
        <button
          type="button"
          className="btn btn-primary w-full justify-center"
          disabled={!canStart}
          onClick={() => void start(pageIds)}
        >
          {t('consensus.start', { n: pageIds.length })}
        </button>
        {!canStart && !isRunActive && (
          <p className="mt-1.5 text-[11px] text-[color:var(--color-ink-3)]">
            {t('consensus.pickTwo')}
          </p>
        )}
      </div>
    </div>
  )
}

export function ConsensusRunTray({
  consensus,
  fallbackPageId,
  canEdit = true,
}: {
  consensus: ConsensusState
  fallbackPageId?: number
  canEdit?: boolean
}) {
  const { t, tn } = useI18n()
  const { run, runPages, busy, base, setBase, adopted, clearAdopted, retry, cancel, adopt } =
    consensus
  if (!run) return null

  const compared = runPages.filter((page) => page.agreement != null)
  const openCount = (page: ConsensusRunPage) =>
    page.open ? page.open.digits + page.open.text + page.open.missing : 0
  const target = compared.find((page) => openCount(page) > 0) ?? compared[0] ?? null
  const targetId = target?.page_id ?? fallbackPageId
  const tone =
    run.state === 'finished'
      ? 'ok'
      : run.state === 'failed' || run.state === 'finished_with_errors'
        ? 'warn'
        : 'neutral'

  return (
    <section
      aria-labelledby="active-comparison-heading"
      className="rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
      data-testid="consensus-run"
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[color:var(--color-rule)] px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2
              id="active-comparison-heading"
              className="text-[14px] font-semibold text-[color:var(--color-ink)]"
            >
              {t('consensus.activeComparison', { id: run.id })}
            </h2>
            <Badge tone={tone}>{t(`consensus.state.${run.state}`)}</Badge>
          </div>
          <p className="mt-0.5 text-[12px] text-[color:var(--color-ink-2)]">
            {run.models.map((m) => m.name).join(' · ')}
          </p>
          {(ACTIVE.has(run.state) || run.failed > 0 || runPages.length > 0) && (
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-[color:var(--color-ink-2)]">
              <span>
                {t('consensus.progress', { done: run.succeeded + run.failed, total: run.total })}
              </span>
              {run.failed > 0 && (
                <span className="text-[color:var(--color-sig-text)]">
                  {t('consensus.failedCount', { n: run.failed })}
                </span>
              )}
              {runPages.length > 0 && (
                <span className="flex flex-wrap gap-x-3" data-testid="model-progress">
                  {run.models.map((m) => {
                    const done = runPages.filter((page) => page.states[m.key] === 'finished').length
                    const failed = runPages.filter((page) => page.states[m.key] === 'failed').length
                    return (
                      <span key={m.key}>
                        {t('consensus.modelProgress', {
                          name: m.name,
                          done,
                          total: runPages.length,
                        })}
                        {failed > 0 && (
                          <span className="ml-1 text-[color:var(--color-sig-text)]">
                            {tn('consensus.modelFailedPages', failed)}
                          </span>
                        )}
                      </span>
                    )
                  })}
                </span>
              )}
            </div>
          )}
          {run.error && (
            <p className="mt-1 text-[11px] text-[color:var(--color-sig-text)]">{run.error}</p>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canEdit && ACTIVE.has(run.state) && (
            <button type="button" className="btn btn-sm" onClick={() => void cancel()}>
              {t('consensus.cancel')}
            </button>
          )}
          {canEdit && !ACTIVE.has(run.state) && run.failed > 0 && (
            <button type="button" className="btn btn-sm" onClick={() => void retry()}>
              {t('consensus.retry')}
            </button>
          )}
          {targetId != null && (
            <Link
              to={projectPath(run.project_id, 'studio', { consensus: 1, page: targetId })}
              className="btn btn-primary btn-sm no-underline"
              data-testid="check-in-studio"
            >
              {t('consensus.checkInStudio')}
            </Link>
          )}
        </div>
      </div>

      {target && (
        <p className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]/50 px-4 py-1.5 text-[11px] text-[color:var(--color-ink-2)]">
          {t(
            openCount(target) > 0 ? 'consensus.checkInStudioHint' : 'consensus.checkInStudioDone',
            {
              name: target.name.split('/').pop() ?? target.name,
            },
          )}
        </p>
      )}

      {runPages.length > 0 && (
        <ul
          className="divide-y divide-[color:var(--color-rule)]"
          data-testid="run-pages"
          aria-label={t('consensus.runPages')}
        >
          {runPages.map((page) => {
            const left = openCount(page)
            const fileName = page.name.split('/').pop() ?? page.name
            return (
              <li
                key={page.page_id}
                className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 px-4 py-2.5 text-[13px] transition-colors hover:bg-[color:var(--color-fill)]/60"
              >
                <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1">
                  <Link
                    to={projectPath(run.project_id, 'studio', { consensus: 1, page: page.page_id })}
                    className="mono font-medium text-[color:var(--color-ink)] no-underline hover:underline"
                    title={page.name}
                  >
                    {fileName}
                  </Link>
                  <span
                    className="mono text-[12px] text-[color:var(--color-ink-3)]"
                    title={run.models
                      .map(
                        (m) =>
                          `${m.name}: ${t(`consensus.state.${page.states[m.key] ?? 'queued'}`)}`,
                      )
                      .join(' · ')}
                  >
                    {run.models.map((m) => STATE_MARK[page.states[m.key] ?? 'queued']).join(' ')}
                  </span>
                  {page.agreement == null ? (
                    <span className="text-[12px] text-[color:var(--color-ink-3)]">
                      {Object.values(page.states).some((state) => state === 'failed')
                        ? t('consensus.pageFailed')
                        : t('consensus.pageWaiting')}
                    </span>
                  ) : (
                    <>
                      <span className="text-[12px] text-[color:var(--color-ink-2)]">
                        {t('consensus.agreement', { pct: Math.round(page.agreement * 100) })}
                      </span>
                      <span
                        className={`text-[12px] ${
                          left > 0
                            ? 'font-medium text-[color:var(--color-warn)]'
                            : 'text-[color:var(--color-ink-3)]'
                        }`}
                      >
                        {left > 0
                          ? t('consensus.pageLeft', {
                              digits: page.open!.digits,
                              text: page.open!.text,
                              missing: page.open!.missing,
                            })
                          : t('consensus.allSettled')}
                      </span>
                    </>
                  )}
                </div>
                <Link
                  to={projectPath(run.project_id, 'studio', { consensus: 1, page: page.page_id })}
                  className="text-[12px] font-medium no-underline hover:underline"
                >
                  {t('consensus.openPage')}
                </Link>
                {Object.entries(page.errors).map(([key, message]) => (
                  <span key={key} className="w-full text-[11px] text-[color:var(--color-sig-text)]">
                    {`${run.models.find((m) => m.key === key)?.name ?? key}: ${message}`}
                  </span>
                ))}
              </li>
            )
          })}
        </ul>
      )}

      {run.succeeded > 0 && (
        <div
          className="border-t border-[color:var(--color-rule)] bg-[color:var(--color-fill)]/70 px-4 py-2.5"
          data-testid="adopt-run"
        >
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label={t('consensus.adoptRunLabel')}
              className="fld !w-auto min-w-44"
              value={base || run.models[0]?.key}
              onChange={(e) => {
                setBase(e.target.value)
                clearAdopted()
              }}
            >
              {run.models.map((m) => (
                <option key={m.key} value={m.key}>
                  {m.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="btn btn-sm"
              disabled={!canEdit || busy}
              onClick={() => void adopt()}
            >
              {t('consensus.adoptAccept')}
            </button>
            <span className="text-[11px] text-[color:var(--color-ink-3)]">
              {t('consensus.adoptRunHint')}
            </span>
          </div>
          {ACTIVE.has(run.state) && (
            <p className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">
              {t('consensus.adoptWhileRunning')}
            </p>
          )}
          {adopted && (
            <p
              className="mt-1 text-[11px] text-[color:var(--color-ink-2)]"
              data-testid="adopt-result"
            >
              {tn('consensus.adoptWritten', adopted.written)}
              {adopted.human > 0 && ` · ${tn('consensus.adoptSkippedHuman', adopted.human)}`}
              {adopted.missing > 0 && ` · ${tn('consensus.adoptSkippedMissing', adopted.missing)}`}
            </p>
          )}
        </div>
      )}
    </section>
  )
}
