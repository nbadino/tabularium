/**
 * Model benchmark (M17) — a page of its own, detached from Fine-tuning.
 *
 * One chooses **models** (target: adapter + endpoint + served name) and **pages** (with verified
 * annotation: all the blocks confirmed). The reference is the human annotation; the benchmark
 * does not write to the DB, it only produces a report on disk.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import { DataTable, Th } from '../app/DataTable'
import { useInference } from '../app/inference'
import { useModelNames } from '../app/models/names'
import type { ModelItem } from '../app/models/registry'
import type { SavedModel } from '../app/models/SavedModelsSection'
import { modelsHubPath, projectPath } from '../app/projectPaths'
import { TextDiffPanel } from '../app/TextDiffPanel'
import {
  Badge,
  ErrorNotice,
  Field,
  InfoTip,
  Module,
  Notice,
  PageHeader,
  Progress,
  Select,
  SkeletonLines,
} from '../app/ui'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { downloadCsv, formatBenchmarkCsv, pageTextSummary } from '../lib/csvExport'
import { canUseSavedModel } from '../lib/defaultEngine'
import { pageLabel } from '../lib/pageLabel'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { BenchmarkEntry, BenchmarkReport, BenchmarkTarget, BenchStatus } from '../lib/types'

const num = (v: number | null | undefined, d = 3) => (v == null ? '—' : v.toFixed(d))
const pct = (v: number | null | undefined) => (v == null ? '—' : `${v.toFixed(1)}%`)

interface BenchPage {
  page_id: number
  rel_path: string
  status: string
  blocks: number
  unconfirmed: number
  ready: boolean
}

export default function BenchmarkPage() {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const inference = useInference()
  const nameOf = useModelNames()
  const [projectId, setProjectId] = useState<number | ''>('')
  const [selectedProfileIds, setSelectedProfileIds] = useState<Set<number>>(new Set())
  const [useActiveModel, setUseActiveModel] = useState(false)
  const [targets, setTargets] = useState<BenchmarkTarget[]>([])
  const [pages, setPages] = useState<BenchPage[]>([])
  const [pagesLoading, setPagesLoading] = useState(false)
  const [showUnready, setShowUnready] = useState(false)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [limit, setLimit] = useState(10)
  const [withText, setWithText] = useState(true)
  const [tableOnly, setTableOnly] = useState(false)
  const [running, setRunning] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [report, setReport] = useState<BenchmarkReport | null>(null)
  const [status, setStatus] = useState<BenchStatus | null>(null)
  const [selectedModelKey, setSelectedModelKey] = useState<string | null>(null)
  const [selectedPageId, setSelectedPageId] = useState<number | null>(null)
  const [error, setError] = useState<unknown>(null)

  const entryKey = (entry: BenchmarkEntry) => `${entry.adapter_id}::${entry.model}`

  const onProject = (pid: number | '') => {
    setProjectId(pid)
    writeActiveProject(pid === '' ? null : pid)
    setReport(null)
    setSelectedModelKey(null)
    setSelectedPageId(null)
    setPicked(new Set())
  }
  const routeProjectId = useRouteProjectId()
  const projects = useProjects(onProject, setError)
  const modelsUrl =
    projectId !== '' ? modelsHubPath(projectPath(projectId, 'fine-tuning/compare')) : '/models'

  const modelsQuery = useQuery({
    queryKey: queryKeys.benchmarkModels,
    queryFn: async ({ signal }) => {
      const out = await apiGet<{ items?: ModelItem[] }>('/models', { signal })
      return out.items ?? []
    },
  })
  const savedModelsQuery = useQuery({
    queryKey: queryKeys.benchmarkProfiles,
    queryFn: async ({ signal }) => {
      const out = await apiGet<{ items?: SavedModel[] }>('/consensus/profiles', { signal })
      return out.items ?? []
    },
  })
  const adapters = modelsQuery.data ?? []
  const savedModels = savedModelsQuery.data ?? []
  const setupError = modelsQuery.error ?? savedModelsQuery.error
  const retrySetup = () => {
    if (modelsQuery.error) void modelsQuery.refetch()
    if (savedModelsQuery.error) void savedModelsQuery.refetch()
  }
  const retryingSetup = modelsQuery.isRefetching || savedModelsQuery.isRefetching

  const hasActiveModel = Boolean(inference.enabled && inference.configured && inference.adapterId)
  useEffect(() => {
    if (hasActiveModel && inference.available) setUseActiveModel(true)
  }, [hasActiveModel, inference.available])

  const effectiveTargets = useMemo<BenchmarkTarget[]>(() => {
    const list: BenchmarkTarget[] = []
    if (useActiveModel && hasActiveModel && inference.adapterId) {
      list.push({
        adapter_id: inference.adapterId,
        url: inference.url,
        model: inference.model,
        provider: inference.provider ?? undefined,
      })
    }
    for (const profile of savedModels) {
      if (selectedProfileIds.has(profile.id) && canUseSavedModel(profile)) {
        list.push({
          adapter_id: profile.model_adapter_id,
          url: profile.endpoint ?? '',
          model: profile.served_model_name,
          provider: profile.provider,
          profile_id: profile.id,
        })
      }
    }
    for (const custom of targets) {
      if (custom.adapter_id) list.push(custom)
    }
    return list
  }, [
    useActiveModel,
    hasActiveModel,
    inference.adapterId,
    inference.url,
    inference.model,
    inference.provider,
    savedModels,
    selectedProfileIds,
    targets,
  ])

  useEffect(() => {
    setPages([])
    setShowUnready(false)
    if (projectId === '') {
      setPagesLoading(false)
      return
    }
    let active = true
    setPagesLoading(true)
    apiGet<{ items: BenchPage[] }>(`/projects/${projectId}/benchmark/pages`)
      .then((out) => {
        if (active) setPages(out.items)
      })
      .catch((error) => {
        if (active) setError(error)
      })
      .finally(() => {
        if (active) setPagesLoading(false)
      })
    return () => {
      active = false
    }
  }, [projectId])

  const readyPages = pages.filter((p) => p.ready)

  const toggle = (id: number) =>
    setPicked((cur) => {
      const next = new Set(cur)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })

  const patch = (index: number, part: Partial<BenchmarkTarget>) =>
    setTargets((list) => list.map((x, i) => (i === index ? { ...x, ...part } : x)))

  // The benchmark runs in the background on the server side: on refresh the state is found again
  // and, when it is in progress, it keeps being followed.
  useEffect(() => {
    setReport(null)
    setStatus(null)
    setRunning(false)
    setCancelling(false)
  }, [projectId])

  const statusQuery = useQuery({
    queryKey: queryKeys.benchmarkStatus(Number(projectId) || 0),
    enabled: projectId !== '',
    queryFn: ({ signal }) =>
      apiGet<BenchStatus>(`/projects/${projectId}/benchmark/status`, { signal }),
    refetchInterval: (q) => {
      const state = q.state.data?.state
      return running || cancelling || state === 'running' || state === 'cancelling' ? 2000 : false
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    const s = statusQuery.data
    if (!s || projectId === '') return
    setStatus(s)
    if (s.state === 'running') {
      setRunning(true)
      setCancelling(false)
      return
    }
    if (s.state === 'cancelling') {
      setRunning(true)
      setCancelling(true)
      return
    }
    setRunning(false)
    setCancelling(false)
    if (s.state === 'done') {
      let active = true
      apiGet<BenchmarkReport>(`/projects/${projectId}/benchmark/latest`)
        .then((rep) => {
          if (active && rep.available) setReport(rep)
        })
        .catch((e) => {
          if (active) setError(e)
        })
      return () => {
        active = false
      }
    }
    if (s.state === 'error') {
      setError(s.error ?? 'benchmark')
    }
  }, [statusQuery.data, statusQuery.dataUpdatedAt, projectId])

  useEffect(() => {
    if (!statusQuery.error) return
    setError(statusQuery.error)
    setRunning(false)
    setCancelling(false)
  }, [statusQuery.error])

  const run = async () => {
    if (projectId === '') return
    const clean = effectiveTargets.filter((x) => x.adapter_id)
    if (clean.length === 0) return
    setError(null)
    setReport(null)
    setCancelling(false)
    try {
      await apiPost<{ started: boolean }>(`/projects/${projectId}/benchmark`, {
        targets: clean,
        page_ids: picked.size > 0 ? [...picked] : null,
        limit,
        with_text: withText,
        table_only: tableOnly,
      })
      const queryKey = queryKeys.benchmarkStatus(Number(projectId))
      await queryClient.cancelQueries({ queryKey })
      queryClient.setQueryData<BenchStatus>(queryKey, { state: 'running' })
      setRunning(true)
      setStatus({ state: 'running' })
      void queryClient.invalidateQueries({ queryKey })
    } catch (e) {
      setError(e)
    }
  }

  const cancel = async () => {
    if (projectId === '' || cancelling) return
    setCancelling(true)
    try {
      const next = await apiPost<BenchStatus>(`/projects/${projectId}/benchmark/cancel`, {})
      const queryKey = queryKeys.benchmarkStatus(Number(projectId))
      await queryClient.cancelQueries({ queryKey })
      const merged: BenchStatus = next ?? { ...(status ?? {}), state: 'cancelling' }
      queryClient.setQueryData<BenchStatus>(queryKey, merged)
      setStatus(merged)
      void queryClient.invalidateQueries({ queryKey })
    } catch (e) {
      setError(e)
      setCancelling(false)
    }
  }

  return (
    <div className="p-3">
      <PageHeader title={t('benchmark.title')} />

      {setupError != null && (
        <div className="mb-3">
          <ErrorNotice error={setupError} onRetry={retrySetup} retrying={retryingSetup} />
        </div>
      )}

      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      {routeProjectId == null && (
        <div className="mb-3">
          <Module tab={t('benchmark.run')}>
            <Field label={t('benchmark.project')}>
              <Select
                value={projectId === '' ? '' : String(projectId)}
                onChange={(v) => onProject(v === '' ? '' : Number(v))}
                ariaLabel={t('benchmark.project')}
                className="fld"
                options={[
                  { value: '', label: t('common.chooseProject') },
                  ...projects.map((p) => ({ value: String(p.id), label: p.name })),
                ]}
              />
            </Field>
          </Module>
        </div>
      )}

      {projectId !== '' && (
        <>
          <div className="mb-3">
            <Module
              tab={t('benchmark.models')}
              aux={
                <Link to={modelsUrl} className="text-[11px] font-semibold hover:underline">
                  {t('benchmark.manageModels')}
                </Link>
              }
            >
              <div className="space-y-2">
                {hasActiveModel && (
                  <label className="flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] px-3 py-2 text-[12px] cursor-pointer hover:border-[color:var(--color-rule-strong)]">
                    <span className="flex min-w-0 items-center gap-2">
                      <input
                        type="checkbox"
                        checked={useActiveModel}
                        onChange={(e) => setUseActiveModel(e.target.checked)}
                      />
                      <span className="truncate font-semibold">
                        {nameOf(inference.adapterId) ?? (inference.model || inference.adapterId)}
                      </span>
                      <Badge tone="neutral">{t('benchmark.activeModel')}</Badge>
                    </span>
                    <Badge tone={inference.available ? 'ok' : 'warn'}>
                      {inference.available
                        ? t('recognition.modelReady')
                        : t('recognition.modelUnreachable')}
                    </Badge>
                  </label>
                )}

                {savedModels.length > 0 && (
                  <div className="space-y-1.5" data-testid="benchmark-saved-models">
                    <div className="lbl">{t('benchmark.savedModels')}</div>
                    {savedModels.map((profile) => {
                      const ready = canUseSavedModel(profile)
                      return (
                        <label
                          key={profile.id}
                          className={`flex items-center justify-between gap-2 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] px-3 py-2 text-[12px] ${
                            ready
                              ? 'cursor-pointer hover:border-[color:var(--color-rule-strong)]'
                              : 'opacity-70'
                          }`}
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <input
                              type="checkbox"
                              disabled={!ready}
                              checked={selectedProfileIds.has(profile.id) && ready}
                              onChange={(e) =>
                                setSelectedProfileIds((prev) => {
                                  const next = new Set(prev)
                                  if (e.target.checked) next.add(profile.id)
                                  else next.delete(profile.id)
                                  return next
                                })
                              }
                            />
                            <span className="truncate font-semibold">{profile.name}</span>
                            <span className="mono truncate text-[11px] text-[color:var(--color-ink-3)]">
                              {profile.served_model_name}
                            </span>
                          </span>
                          <Badge tone={ready ? 'ok' : 'warn'}>
                            {ready ? t('recognition.modelReady') : t('recognition.keyMissing')}
                          </Badge>
                        </label>
                      )
                    })}
                  </div>
                )}

                {!hasActiveModel && savedModels.length === 0 && (
                  <p className="text-[12px] text-[color:var(--color-ink-2)]">
                    {t('consensus.noProfiles')}{' '}
                    <Link to={modelsUrl} className="font-semibold underline underline-offset-2">
                      {t('benchmark.manageModels')}
                    </Link>
                  </p>
                )}

                <details
                  className="pt-2 border-t border-[color:var(--color-rule)]"
                  data-testid="benchmark-custom-endpoints"
                >
                  <summary className="cursor-pointer text-[12px] font-semibold text-[color:var(--color-ink-2)]">
                    {t('benchmark.customEndpoints')}
                  </summary>
                  <div className="mt-2 space-y-1">
                    {adapters.map((m) => {
                      const ticked = targets.some((x) => x.adapter_id === m.adapter_id)
                      const local = Boolean(m.local?.runnable)
                      return (
                        <div
                          key={m.adapter_id}
                          className="border-b border-[color:var(--color-rule)] py-1.5"
                        >
                          <label className="flex items-center gap-2 text-[12px]">
                            <input
                              type="checkbox"
                              checked={ticked}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  const defModel =
                                    m.served_model_name || m.local?.mlx_repo || m.adapter_id
                                  const defUrl =
                                    m.adapter_id === inference.adapterId
                                      ? inference.url
                                      : local
                                        ? 'http://127.0.0.1:8888/v1'
                                        : ''
                                  setTargets((list) => [
                                    ...list,
                                    { adapter_id: m.adapter_id, url: defUrl, model: defModel },
                                  ])
                                } else {
                                  setTargets((list) =>
                                    list.filter((x) => x.adapter_id !== m.adapter_id),
                                  )
                                }
                              }}
                            />
                            <span className="font-semibold">{m.display_name}</span>
                            <Badge tone={local ? 'ok' : 'neutral'}>
                              {local ? t('benchmark.local') : t('benchmark.remote')}
                            </Badge>
                            {local && (
                              <span className="text-2xs text-[color:var(--color-ink-3)]">
                                {m.local?.runtime ?? ''}
                              </span>
                            )}
                          </label>
                          {ticked && (
                            <div className="mt-1 grid gap-2 pl-6 sm:grid-cols-2">
                              <Field label={t('benchmark.endpointUrl')}>
                                <input
                                  className="fld fld-mono"
                                  value={
                                    targets.find((x) => x.adapter_id === m.adapter_id)?.url ?? ''
                                  }
                                  onChange={(e) =>
                                    patch(
                                      targets.findIndex((x) => x.adapter_id === m.adapter_id),
                                      { url: e.target.value },
                                    )
                                  }
                                  placeholder="http://127.0.0.1:8888/v1"
                                />
                              </Field>
                              <Field label={t('benchmark.servedModel')}>
                                <input
                                  className="fld fld-mono"
                                  value={
                                    targets.find((x) => x.adapter_id === m.adapter_id)?.model ?? ''
                                  }
                                  onChange={(e) =>
                                    patch(
                                      targets.findIndex((x) => x.adapter_id === m.adapter_id),
                                      { model: e.target.value },
                                    )
                                  }
                                  placeholder="MonkeyOCRv2"
                                />
                              </Field>
                            </div>
                          )}
                        </div>
                      )
                    })}
                    {targets.some(
                      (x) => adapters.find((m) => m.adapter_id === x.adapter_id)?.local?.runnable,
                    ) && (
                      <p className="pt-1 text-[11px] text-[color:var(--color-ink-3)]">
                        {t('benchmark.localHint')}
                      </p>
                    )}
                  </div>
                </details>
              </div>
            </Module>
          </div>

          <div className="mb-3">
            <Module
              tab={t('benchmark.pages')}
              aux={
                <span className="flex items-center gap-2 text-[11px]">
                  <span>{tn('benchmark.readyCount', readyPages.length)}</span>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setPicked(new Set(readyPages.map((p) => p.page_id)))}
                  >
                    {t('benchmark.selectAll')}
                  </button>
                  <button type="button" className="btn btn-sm" onClick={() => setPicked(new Set())}>
                    {t('benchmark.selectNone')}
                  </button>
                </span>
              }
            >
              {pagesLoading ? (
                <SkeletonLines label={t('common.loading')} />
              ) : pages.length === 0 ? (
                <Notice>{t('benchmark.noPages')}</Notice>
              ) : (
                <div className="max-h-72 overflow-y-auto">
                  {(showUnready ? pages : readyPages).map((p) => (
                    <label
                      key={p.page_id}
                      className={`flex items-center gap-2 border-b border-[color:var(--color-rule)] py-1 text-[12px] ${p.ready ? '' : 'opacity-50'}`}
                    >
                      <input
                        type="checkbox"
                        disabled={!p.ready}
                        checked={picked.has(p.page_id)}
                        onChange={() => toggle(p.page_id)}
                      />
                      <span className="mono min-w-0 flex-1 truncate">{p.rel_path}</span>
                      <span className="text-2xs text-[color:var(--color-ink-3)]">
                        {p.ready
                          ? `${p.blocks} ${t('benchmark.blocks')}`
                          : `${p.unconfirmed} ${t('benchmark.unconfirmed')}`}
                      </span>
                    </label>
                  ))}
                </div>
              )}
              {!pagesLoading && pages.some((page) => !page.ready) && (
                <label className="mt-2 flex items-center gap-2 text-[12px] text-[color:var(--color-ink-2)]">
                  <input
                    type="checkbox"
                    checked={showUnready}
                    onChange={(e) => setShowUnready(e.target.checked)}
                  />
                  {t('benchmark.showUnready', { n: pages.length - readyPages.length })}
                </label>
              )}
              {!pagesLoading && pages.length > 0 && readyPages.length === 0 && (
                <Notice>
                  {t('benchmark.noPages')}{' '}
                  <Link to={projectPath(Number(projectId), 'studio')}>
                    {t('dataset.material.openStudio')}
                  </Link>
                </Notice>
              )}
              <div className="mt-3 flex flex-wrap items-end gap-x-4 gap-y-2 border-t border-[color:var(--color-rule)] pt-3">
                <Field label={t('benchmark.limitLabel')} hint={t('benchmark.limitHint')}>
                  <input
                    type="number"
                    min={1}
                    max={200}
                    className="fld !w-24"
                    value={limit}
                    onChange={(e) =>
                      setLimit(Math.max(1, Math.min(200, Number(e.target.value) || 1)))
                    }
                  />
                </Field>
                <div className="flex flex-wrap items-center gap-4 pb-1.5">
                  <label className="flex cursor-pointer items-center gap-2 text-[12px]">
                    <input
                      type="checkbox"
                      checked={withText}
                      onChange={(e) => setWithText(e.target.checked)}
                    />
                    {t('benchmark.withText')}
                  </label>
                  <label
                    className="flex cursor-pointer items-center gap-2 text-[12px]"
                    title={t('benchmark.tableOnlyHint')}
                  >
                    <input
                      type="checkbox"
                      checked={tableOnly}
                      onChange={(e) => setTableOnly(e.target.checked)}
                    />
                    {t('benchmark.tableOnly')}
                  </label>
                </div>
                <div className="mb-0.5 ml-auto flex items-center gap-2">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => void run()}
                    disabled={
                      running ||
                      pagesLoading ||
                      readyPages.length === 0 ||
                      !effectiveTargets.some((target) => target.adapter_id)
                    }
                  >
                    {running ? t('benchmark.running') : t('benchmark.run')}
                  </button>
                  {running && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void cancel()}
                      disabled={cancelling}
                    >
                      {cancelling ? t('benchmark.cancelling') : t('benchmark.cancel')}
                    </button>
                  )}
                </div>
              </div>
              <p className="mt-2 max-w-[80ch] text-[11px] text-[color:var(--color-ink-3)]">
                {picked.size > 0
                  ? t('benchmark.selectedHint', { n: picked.size })
                  : t('benchmark.limitUsedHint', { n: limit })}
              </p>
              {running && (
                <div className="mt-2 space-y-2">
                  <Progress indeterminate label={t('benchmark.running')} />
                  <Notice>
                    {cancelling ? (
                      t('benchmark.cancellingNote')
                    ) : (
                      <>
                        {t('benchmark.runningNow', {
                          model: status?.current_adapter ?? '…',
                          i: (status?.index ?? 0) + 1,
                          n: status?.total ?? '?',
                        })}
                        {status?.page_total
                          ? ` · ${t('benchmark.pageProgress', { i: status.page_index ?? 0, n: status.page_total })}`
                          : ''}
                      </>
                    )}
                  </Notice>
                </div>
              )}
              {status?.state === 'cancelled' && !running && (
                <div className="mt-2">
                  <Notice>{t('benchmark.cancelledNote')}</Notice>
                </div>
              )}
              {status?.state === 'error' && status.error && (
                <div className="mt-2">
                  <Notice tone="warn">{t('benchmark.failed', { error: status.error })}</Notice>
                </div>
              )}
            </Module>
          </div>

          {(() => {
            const ranked =
              report?.leaderboard ??
              (status?.results ?? []).filter((entry) => !entry.failed && !entry.error)
            const failedRows = (report?.targets ?? status?.results ?? []).filter(
              (entry) => entry.failed || Boolean(entry.error),
            )
            if (ranked.length === 0 && failedRows.length === 0) return null
            const gold = report?.gold_pages ?? status?.gold_pages
            const tip = (label: string, title: string) => <InfoTip label={label} tip={title} />
            const selectedEntry =
              selectedModelKey != null
                ? (ranked.find((e) => entryKey(e) === selectedModelKey) ?? null)
                : null
            const selectedPages = selectedEntry?.pages ?? []
            const activeDrillPage =
              selectedPages.find((p) => p.page_id === selectedPageId) ??
              selectedPages.find((p) => p.text && p.text.length > 0) ??
              selectedPages[0] ??
              null

            const handleSelectModel = (entry: BenchmarkEntry) => {
              const key = entryKey(entry)
              if (selectedModelKey === key) {
                setSelectedModelKey(null)
                setSelectedPageId(null)
                return
              }
              setSelectedModelKey(key)
              const firstWithText =
                entry.pages?.find((p) => p.text && p.text.length > 0) ?? entry.pages?.[0] ?? null
              setSelectedPageId(firstWithText?.page_id ?? null)
            }

            const handleExportCsv = () => {
              const csv = formatBenchmarkCsv(ranked)
              downloadCsv(`benchmark-project-${projectId}.csv`, csv)
            }

            return (
              <div className="space-y-3">
                <Module
                  tab={t('benchmark.results')}
                  aux={
                    <span className="flex flex-wrap items-center gap-2 text-[11px]">
                      <span>{gold != null ? tn('benchmark.goldCount', gold) : ''}</span>
                      {ranked.length > 0 && (
                        <button type="button" className="btn btn-sm" onClick={handleExportCsv}>
                          {t('benchmark.exportCsv')}
                        </button>
                      )}
                    </span>
                  }
                >
                  <DataTable caption={t('benchmark.results')} className="w-full text-[12px]">
                    <thead>
                      <tr className="border-b border-[color:var(--color-rule)] text-left">
                        <Th className="py-1 pr-3">#</Th>
                        <Th className="py-1 pr-3">{t('benchmark.model')}</Th>
                        <Th className="py-1 pr-3">{tip('F1@0.75', t('benchmark.tip.f1Strict'))}</Th>
                        <Th className="py-1 pr-3">{tip('F1@0.5', t('benchmark.tip.f1Loose'))}</Th>
                        <Th className="py-1 pr-3">
                          {tip(t('benchmark.order'), t('benchmark.tip.order'))}
                        </Th>
                        <Th className="py-1 pr-3">{t('benchmark.tables')}</Th>
                        <Th className="py-1 pr-3">{tip('TEDS', t('benchmark.tip.teds'))}</Th>
                        <Th className="py-1 pr-3">{tip('CER', t('benchmark.tip.cer'))}</Th>
                        <Th className="py-1 pr-3">{t('benchmark.seconds')}</Th>
                        <Th className="py-1 text-right">{t('evaluate.textRec')}</Th>
                      </tr>
                    </thead>
                    <tbody>
                      {ranked.map((entry, i) => {
                        const key = entryKey(entry)
                        const isSelected = selectedModelKey === key
                        const hasPages = Boolean(entry.pages && entry.pages.length > 0)
                        return (
                          <tr
                            key={`ok-${entry.adapter_id}-${entry.model}`}
                            className={`border-b border-[color:var(--color-rule)] ${
                              isSelected ? 'bg-[color:var(--color-sig-wash)]/50' : ''
                            }`}
                          >
                            <td className="mono py-1 pr-3">{i + 1}</td>
                            <td className="py-1 pr-3">
                              <span className="font-semibold">
                                {nameOf(entry.adapter_id) ?? entry.adapter_id}
                              </span>
                              <span className="mono block text-2xs text-[color:var(--color-ink-3)]">
                                {entry.model}
                              </span>
                            </td>
                            <td className="mono py-1 pr-3">
                              {num(entry.aggregates?.layout_strict?.f1)}
                            </td>
                            <td className="mono py-1 pr-3">{num(entry.aggregates?.layout?.f1)}</td>
                            <td className="mono py-1 pr-3">
                              {num(entry.aggregates?.order?.mean_levenshtein_norm)}
                            </td>
                            <td className="mono py-1 pr-3">
                              {pct(entry.aggregates?.tables?.structure_ok_pct)}
                            </td>
                            <td className="mono py-1 pr-3">
                              {num(entry.aggregates?.tables?.mean_teds)}
                            </td>
                            <td className="mono py-1 pr-3">
                              {num(entry.aggregates?.text?.mean_cer)}
                            </td>
                            <td className="mono py-1 pr-3">{entry.seconds}</td>
                            <td className="py-1 text-right">
                              <button
                                type="button"
                                className="btn btn-sm"
                                aria-expanded={isSelected}
                                disabled={!hasPages}
                                onClick={() => handleSelectModel(entry)}
                              >
                                {isSelected
                                  ? t('benchmark.hidePages')
                                  : t('benchmark.inspectPages')}
                              </button>
                            </td>
                          </tr>
                        )
                      })}
                      {failedRows.map((entry) => (
                        <tr
                          key={`err-${entry.adapter_id}-${entry.model}-${entry.url}`}
                          className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]/50"
                        >
                          <td className="mono py-1.5 pr-3 text-[color:var(--color-ink-3)]">—</td>
                          <td className="py-1.5 pr-3">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold">
                                {nameOf(entry.adapter_id) ?? entry.adapter_id}
                              </span>
                              <Badge tone="warn">{t('benchmark.unreachableBadge')}</Badge>
                            </div>
                            <span className="mono block text-2xs text-[color:var(--color-ink-3)]">
                              {entry.model || entry.url}
                            </span>
                            {entry.error && (
                              <span className="block text-[11px] text-[color:var(--color-warn)]">
                                {entry.error}
                              </span>
                            )}
                          </td>
                          <td className="mono py-1.5 pr-3 text-[color:var(--color-ink-3)]">—</td>
                          <td className="mono py-1.5 pr-3 text-[color:var(--color-ink-3)]">—</td>
                          <td className="mono py-1.5 pr-3 text-[color:var(--color-ink-3)]">—</td>
                          <td className="mono py-1.5 pr-3 text-[color:var(--color-ink-3)]">—</td>
                          <td className="mono py-1.5 pr-3 text-[color:var(--color-ink-3)]">—</td>
                          <td className="mono py-1.5 pr-3 text-[color:var(--color-ink-3)]">—</td>
                          <td className="mono py-1.5 pr-3 text-[color:var(--color-ink-3)]">
                            {entry.seconds}
                          </td>
                          <td className="py-1.5 text-right text-[color:var(--color-ink-3)]">—</td>
                        </tr>
                      ))}
                    </tbody>
                  </DataTable>
                  <p className="mt-2 text-[11px] text-[color:var(--color-ink-3)]">
                    {t('benchmark.rankHint')}
                  </p>
                </Module>

                {selectedEntry && (
                  <Module
                    tab={t('benchmark.drilldownTitle', {
                      model: nameOf(selectedEntry.adapter_id) ?? selectedEntry.model,
                    })}
                    quiet
                    aux={
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => {
                          setSelectedModelKey(null)
                          setSelectedPageId(null)
                        }}
                      >
                        {t('benchmark.hidePages')}
                      </button>
                    }
                  >
                    {selectedPages.length === 0 ? (
                      <Notice>{t('benchmark.noPageData')}</Notice>
                    ) : (
                      <div className="space-y-3">
                        <div
                          role="group"
                          aria-label={t('benchmark.selectPage')}
                          className="flex flex-wrap gap-1.5"
                        >
                          {selectedPages.map((p) => {
                            const summary = pageTextSummary(p)
                            const isActive = activeDrillPage?.page_id === p.page_id
                            return (
                              <button
                                key={p.page_id}
                                type="button"
                                aria-pressed={isActive}
                                onClick={() => setSelectedPageId(p.page_id)}
                                className={`mono inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] border px-2 py-1 text-[11px] transition-colors ${
                                  isActive
                                    ? 'border-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)] font-semibold text-[color:var(--color-ink)]'
                                    : 'border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] text-[color:var(--color-ink-2)] hover:bg-[color:var(--color-fill)]'
                                }`}
                              >
                                <span className="truncate">{pageLabel(p)}</span>
                                {summary.meanCer != null && (
                                  <span
                                    className={
                                      summary.meanCer > 0
                                        ? 'text-[color:var(--color-sig-text)]'
                                        : 'text-[color:var(--color-ok)]'
                                    }
                                  >
                                    {t('evaluate.cerShort', { n: summary.meanCer.toFixed(3) })}
                                  </span>
                                )}
                              </button>
                            )
                          })}
                        </div>

                        {activeDrillPage &&
                        activeDrillPage.text &&
                        activeDrillPage.text.length > 0 ? (
                          <TextDiffPanel blocks={activeDrillPage.text} compact />
                        ) : (
                          <Notice>{t('benchmark.noPageData')}</Notice>
                        )}
                      </div>
                    )}
                  </Module>
                )}
              </div>
            )
          })()}
        </>
      )}

      {projectId === '' && (
        <p className="text-[12px] text-[color:var(--color-ink-2)]">
          {t('benchmark.pickProject')}{' '}
          <Link to="/projects" className="font-semibold underline underline-offset-2">
            {t('nav.projects')}
          </Link>
        </p>
      )}
    </div>
  )
}
