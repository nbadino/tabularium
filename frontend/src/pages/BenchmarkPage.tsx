/**
 * Model benchmark (M17) — a page of its own, detached from Fine-tuning.
 *
 * One chooses **models** (target: adapter + endpoint + served name) and **pages** (with verified
 * annotation: all the blocks confirmed). The reference is the human annotation; the benchmark
 * does not write to the DB, it only produces a report on disk.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import { useInference } from '../app/inference'
import { useModelNames } from '../app/models/names'
import type { ModelItem } from '../app/models/registry'
import { projectPath } from '../app/projectPaths'
import { Badge, ErrorNotice, Field, Loading, Module, Notice, PageHeader } from '../app/ui'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { BenchmarkReport, BenchmarkTarget, BenchStatus } from '../lib/types'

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
  const [adapters, setAdapters] = useState<ModelItem[]>([])
  const [targets, setTargets] = useState<BenchmarkTarget[]>([])
  const [pages, setPages] = useState<BenchPage[]>([])
  const [pagesLoading, setPagesLoading] = useState(false)
  const [showUnready, setShowUnready] = useState(false)
  const [picked, setPicked] = useState<Set<number>>(new Set())
  const [limit, setLimit] = useState(10)
  const [withText, setWithText] = useState(true)
  const [tableOnly, setTableOnly] = useState(false)
  const [running, setRunning] = useState(false)
  const [report, setReport] = useState<BenchmarkReport | null>(null)
  const [status, setStatus] = useState<BenchStatus | null>(null)
  const [error, setError] = useState<unknown>(null)

  const onProject = (pid: number | '') => {
    setProjectId(pid)
    writeActiveProject(pid === '' ? null : pid)
    setReport(null)
    setPicked(new Set())
  }
  const routeProjectId = useRouteProjectId()
  const projects = useProjects(onProject, setError)

  useEffect(() => {
    apiGet<{ items: ModelItem[] }>('/models')
      .then((out) => setAdapters(out.items))
      .catch(() => {})
  }, [])

  useEffect(() => {
    setTargets((current) =>
      current.length > 0
        ? current
        : [{ adapter_id: inference.adapterId ?? '', url: inference.url, model: inference.model }],
    )
  }, [inference.adapterId, inference.url, inference.model])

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
  }, [projectId])

  const statusQuery = useQuery({
    queryKey: queryKeys.benchmarkStatus(Number(projectId) || 0),
    enabled: projectId !== '',
    queryFn: ({ signal }) =>
      apiGet<BenchStatus>(`/projects/${projectId}/benchmark/status`, { signal }),
    refetchInterval: (q) => (running || q.state.data?.state === 'running' ? 2000 : false),
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    const s = statusQuery.data
    if (!s || projectId === '') return
    setStatus(s)
    if (s.state === 'running') {
      setRunning(true)
      return
    }
    setRunning(false)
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
  }, [statusQuery.error])

  const run = async () => {
    if (projectId === '') return
    const clean = targets.filter((x) => x.adapter_id)
    if (clean.length === 0) return
    setError(null)
    setReport(null)
    try {
      await apiPost<{ started: boolean }>(`/projects/${projectId}/benchmark`, {
        targets: clean,
        page_ids: picked.size > 0 ? [...picked] : null,
        limit,
        with_text: withText,
        table_only: tableOnly,
      })
      setRunning(true)
      setStatus({ state: 'running' })
      void queryClient.invalidateQueries({ queryKey: queryKeys.benchmarkStatus(Number(projectId)) })
    } catch (e) {
      setError(e)
    }
  }

  return (
    <div className="p-3">
      <PageHeader title={t('benchmark.title')} />

      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      <Module tab={t('benchmark.run')}>
        {routeProjectId == null && (
          <Field label={t('benchmark.project')}>
            <select
              value={projectId}
              onChange={(e) => onProject(e.target.value === '' ? '' : Number(e.target.value))}
              className="fld"
            >
              <option value="">{t('common.chooseProject')}</option>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </Field>
        )}
      </Module>

      {projectId !== '' && (
        <>
          <div className="mb-3">
            <Module tab={t('benchmark.models')}>
              <div className="space-y-1">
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
                          <span className="text-[10px] text-[color:var(--color-ink-3)]">
                            {m.local?.runtime ?? ''}
                          </span>
                        )}
                      </label>
                      {ticked && (
                        <div className="mt-1 grid gap-2 pl-6 sm:grid-cols-2">
                          <input
                            className="fld fld-mono"
                            value={targets.find((x) => x.adapter_id === m.adapter_id)?.url ?? ''}
                            onChange={(e) =>
                              patch(
                                targets.findIndex((x) => x.adapter_id === m.adapter_id),
                                { url: e.target.value },
                              )
                            }
                            placeholder="http://127.0.0.1:8888/v1"
                          />
                          <input
                            className="fld fld-mono"
                            value={targets.find((x) => x.adapter_id === m.adapter_id)?.model ?? ''}
                            onChange={(e) =>
                              patch(
                                targets.findIndex((x) => x.adapter_id === m.adapter_id),
                                { model: e.target.value },
                              )
                            }
                            placeholder="MonkeyOCRv2"
                          />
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
                <Loading label={t('common.loading')} />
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
                      <span className="text-[10px] text-[color:var(--color-ink-3)]">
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
                <button
                  type="button"
                  className="btn btn-primary btn-sm mb-0.5 ml-auto"
                  onClick={() => void run()}
                  disabled={
                    running ||
                    pagesLoading ||
                    readyPages.length === 0 ||
                    !targets.some((target) => target.adapter_id)
                  }
                >
                  {running ? t('benchmark.running') : t('benchmark.run')}
                </button>
              </div>
              <p className="mt-2 max-w-[80ch] text-[11px] text-[color:var(--color-ink-3)]">
                {picked.size > 0
                  ? t('benchmark.selectedHint', { n: picked.size })
                  : t('benchmark.limitUsedHint', { n: limit })}
              </p>
              {running && (
                <div className="mt-2">
                  <Notice>
                    {t('benchmark.runningNow', {
                      model: status?.current_adapter ?? '…',
                      i: (status?.index ?? 0) + 1,
                      n: status?.total ?? '?',
                    })}
                    {status?.page_total
                      ? ` · ${t('benchmark.pageProgress', { i: status.page_index ?? 0, n: status.page_total })}`
                      : ''}
                  </Notice>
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
            const tip = (label: string, title: string) => (
              <span
                className="cursor-help underline decoration-dotted underline-offset-2"
                title={title}
              >
                {label}
              </span>
            )
            return (
              <Module
                tab={t('benchmark.results')}
                aux={
                  <span className="text-[11px]">
                    {gold != null ? tn('benchmark.goldCount', gold) : ''}
                  </span>
                }
              >
                <div className="overflow-x-auto">
                  <table className="w-full text-[12px]">
                    <thead>
                      <tr className="border-b border-[color:var(--color-rule)] text-left">
                        <th className="py-1 pr-3">#</th>
                        <th className="py-1 pr-3">{t('benchmark.model')}</th>
                        <th className="py-1 pr-3">{tip('F1@0.75', t('benchmark.tip.f1Strict'))}</th>
                        <th className="py-1 pr-3">{tip('F1@0.5', t('benchmark.tip.f1Loose'))}</th>
                        <th className="py-1 pr-3">
                          {tip(t('benchmark.order'), t('benchmark.tip.order'))}
                        </th>
                        <th className="py-1 pr-3">{t('benchmark.tables')}</th>
                        <th className="py-1 pr-3">{tip('TEDS', t('benchmark.tip.teds'))}</th>
                        <th className="py-1 pr-3">{tip('CER', t('benchmark.tip.cer'))}</th>
                        <th className="py-1">{t('benchmark.seconds')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ranked.map((entry, i) => (
                        <tr
                          key={`ok-${entry.adapter_id}-${entry.model}`}
                          className="border-b border-[color:var(--color-rule)]"
                        >
                          <td className="mono py-1 pr-3">{i + 1}</td>
                          <td className="py-1 pr-3">
                            <span className="font-semibold">
                              {nameOf(entry.adapter_id) ?? entry.adapter_id}
                            </span>
                            <span className="mono block text-[10px] text-[color:var(--color-ink-3)]">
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
                          <td className="mono py-1">{entry.seconds}</td>
                        </tr>
                      ))}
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
                            <span className="mono block text-[10px] text-[color:var(--color-ink-3)]">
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
                          <td className="mono py-1.5 text-[color:var(--color-ink-3)]">
                            {entry.seconds}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <p className="mt-2 text-[11px] text-[color:var(--color-ink-3)]">
                  {t('benchmark.rankHint')}
                </p>
              </Module>
            )
          })()}
        </>
      )}

      {projectId === '' && (
        <p className="text-[12px] text-[color:var(--color-ink-2)]">
          {t('benchmark.pickProject')}{' '}
          <Link to="/progetti" className="font-semibold underline underline-offset-2">
            {t('nav.projects')}
          </Link>
        </p>
      )}
    </div>
  )
}
