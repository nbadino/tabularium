/**
 * Pages from a library: paste a IIIF manifest, see what it holds and under which rights, choose
 * the pages, import. The job runs on the server: closing the dialog does not stop it, and
 * importing the same manifest again fetches only what is missing.
 */
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { describeError } from '../lib/errors'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import { Field, Modal } from './ui'
import { Bar } from './ZipImportDialog'

export interface IiifPlan {
  url: string
  label: string
  rights: string
  attribution: string
  pages: number
  without_image: number
  already_present: number
}

export interface IiifReport {
  registered: number
  duplicates: number
  already_present: number
  failed: number
  reduced: number
  cancelled: boolean
  stopped: string | null
  errors: string[]
}

export interface IiifJob {
  id: string
  status: 'running' | 'done' | 'failed'
  label: string
  current: number
  total: number
  report: IiifReport | null
  error: string | null
}

const isWeb = (url: string) => /^https?:\/\//i.test(url)

export default function IiifImportDialog({
  projectId,
  onClose,
  onImported,
  onProgress,
  onJobStarted,
  onJobFinished,
  pollMs = 1000,
}: {
  projectId: number
  onClose: () => void
  onImported: () => void
  /** The job while it runs, null once it ends: the page shows it after the dialog closes. */
  onProgress?: (job: IiifJob | null) => void
  /** Called as soon as the server creates the background job so the page can track it after unmount. */
  onJobStarted?: (job: IiifJob) => void
  /** Called with the final done/failed job when polling finishes inside the dialog. */
  onJobFinished?: (job: IiifJob) => void
  pollMs?: number
}) {
  const { t } = useI18n()
  const [url, setUrl] = useState('')
  const [plan, setPlan] = useState<IiifPlan | null>(null)
  const [first, setFirst] = useState(1)
  const [last, setLast] = useState(1)
  const [collection, setCollection] = useState('')
  const [job, setJob] = useState<IiifJob | null>(null)
  const [activeJobId, setActiveJobId] = useState<string | null>(null)
  const [reading, setReading] = useState(false)
  const [starting, setStarting] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mounted = useRef(true)
  const missesRef = useRef(0)
  const finishedJobIdRef = useRef<string | null>(null)
  const activeMetaRef = useRef<{ label: string; total: number } | null>(null)
  const callbacksRef = useRef({ onImported, onProgress, onJobFinished })
  callbacksRef.current = { onImported, onProgress, onJobFinished }

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  const jobQuery = useQuery({
    queryKey: queryKeys.iiifImportJob(projectId, activeJobId ?? ''),
    enabled: Boolean(activeJobId),
    retry: false,
    queryFn: async ({ signal }) => {
      try {
        const now = await apiGet<IiifJob>(`/projects/${projectId}/iiif/jobs/${activeJobId}`, {
          signal,
        })
        missesRef.current = 0
        return now
      } catch (e) {
        if (signal.aborted || (e instanceof Error && e.name === 'AbortError')) throw e
        // A hiccup of the connection is not the end of the import, which runs on the server.
        missesRef.current += 1
        throw e
      }
    },
    refetchInterval: (query) => {
      if (!activeJobId) return false
      if (query.state.status === 'error') {
        return missesRef.current > 5 ? false : pollMs
      }
      if (query.state.data && query.state.data.status !== 'running') return false
      return pollMs
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    if (!activeJobId || finishedJobIdRef.current === activeJobId) return
    if (jobQuery.errorUpdatedAt > jobQuery.dataUpdatedAt && jobQuery.error) {
      if (missesRef.current <= 5) return
      finishedJobIdRef.current = activeJobId
      setActiveJobId(null)
      setStarting(false)
      const message = describeError(jobQuery.error).messaggio
      setError(message)
      callbacksRef.current.onJobFinished?.({
        id: activeJobId,
        status: 'failed',
        label: activeMetaRef.current?.label ?? '',
        current: 0,
        total: activeMetaRef.current?.total ?? 0,
        report: null,
        error: message,
      })
      callbacksRef.current.onProgress?.(null)
      callbacksRef.current.onImported()
      return
    }
    const now = jobQuery.data
    if (!now || jobQuery.dataUpdatedAt === 0) return
    setJob(now)
    setStarting(false)
    if (now.status !== 'running') {
      finishedJobIdRef.current = activeJobId
      setActiveJobId(null)
      if (now.error) setError(now.error)
      callbacksRef.current.onJobFinished?.(now)
      callbacksRef.current.onProgress?.(null)
      callbacksRef.current.onImported()
      return
    }
    callbacksRef.current.onProgress?.(now)
  }, [activeJobId, jobQuery.data, jobQuery.dataUpdatedAt, jobQuery.error, jobQuery.errorUpdatedAt])

  const running = starting || job?.status === 'running'
  const valid =
    plan != null &&
    Number.isInteger(first) &&
    Number.isInteger(last) &&
    first >= 1 &&
    first <= last &&
    last <= plan.pages

  const read = async () => {
    setReading(true)
    setError(null)
    try {
      const found = await apiPost<IiifPlan>(`/projects/${projectId}/iiif/inspect`, {
        url: url.trim(),
      })
      setPlan(found)
      setFirst(1)
      setLast(found.pages)
      setCollection(found.label.slice(0, 120))
    } catch (e) {
      setError(describeError(e).messaggio)
    } finally {
      setReading(false)
    }
  }

  const start = async () => {
    if (!plan) return
    setStarting(true)
    setError(null)
    missesRef.current = 0
    finishedJobIdRef.current = null
    const expectedTotal = last - first + 1
    try {
      const { job_id } = await apiPost<{ job_id: string }>(`/projects/${projectId}/iiif/import`, {
        url: plan.url,
        first,
        last,
        collection_name: collection.trim() || null,
      })
      const initial: IiifJob = {
        id: job_id,
        status: 'running',
        label: plan.label,
        current: 0,
        total: expectedTotal,
        report: null,
        error: null,
      }
      onJobStarted?.(initial)
      if (!mounted.current) return
      activeMetaRef.current = { label: plan.label, total: expectedTotal }
      setActiveJobId(job_id)
    } catch (e) {
      const message = describeError(e).messaggio
      if (mounted.current) {
        setError(message)
        setStarting(false)
      }
      onProgress?.(null)
      onImported()
    }
  }

  const stop = async () => {
    if (!job) return
    setStopping(true)
    try {
      await apiPost(`/projects/${projectId}/iiif/jobs/${job.id}/cancel`)
    } catch (e) {
      setStopping(false)
      setError(describeError(e).messaggio)
    }
  }

  const footer = running ? (
    <>
      <button type="button" className="btn" disabled={stopping || !job} onClick={() => void stop()}>
        {t(stopping ? 'iiif.stopping' : 'iiif.stop')}
      </button>
      <button type="button" className="btn btn-primary" onClick={onClose}>
        {t('common.close')}
      </button>
    </>
  ) : job ? (
    <button type="button" className="btn btn-primary" onClick={onClose}>
      {t('common.close')}
    </button>
  ) : (
    <>
      <button type="button" className="btn" onClick={onClose}>
        {t('common.cancel')}
      </button>
      {plan ? (
        <button
          type="button"
          className="btn btn-primary"
          disabled={!valid}
          onClick={() => void start()}
        >
          {tn('iiif.import', valid ? last - first + 1 : 0)}
        </button>
      ) : (
        <button
          type="submit"
          form="iiif-url"
          className="btn btn-primary"
          disabled={reading || !isWeb(url.trim())}
        >
          {t(reading ? 'iiif.reading' : 'iiif.read')}
        </button>
      )}
    </>
  )

  return (
    <Modal title={t('iiif.title')} onClose={onClose} closeOnBackdrop={!plan} footer={footer}>
      <div className="space-y-4 p-3 text-[13px]">
        {!running && !job && (
          <form
            id="iiif-url"
            onSubmit={(e) => {
              e.preventDefault()
              if (!plan) void read()
            }}
          >
            <Field label={t('iiif.url')} hint={t('iiif.urlHint')}>
              <input
                type="url"
                className="fld"
                data-autofocus
                value={url}
                disabled={reading}
                placeholder="https://…/manifest.json"
                onChange={(e) => {
                  setUrl(e.target.value)
                  setPlan(null)
                  setError(null)
                }}
              />
            </Field>
          </form>
        )}
        {plan && !running && !job && (
          <>
            <div>
              <p className="text-[15px] font-semibold [overflow-wrap:anywhere]">{plan.label}</p>
              <p>{tn('iiif.pages', plan.pages)}</p>
              {plan.already_present > 0 && (
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {tn('iiif.present', plan.already_present)}
                </p>
              )}
              {plan.without_image > 0 && (
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {tn('iiif.withoutImage', plan.without_image)}
                </p>
              )}
            </div>
            <dl className="space-y-2 border-y border-[color:var(--color-rule)] py-2 text-[12px]">
              {plan.attribution && (
                <div>
                  <dt className="lbl">{t('iiif.attribution')}</dt>
                  <dd className="[overflow-wrap:anywhere]">{plan.attribution}</dd>
                </div>
              )}
              <div>
                <dt className="lbl">{t('iiif.rights')}</dt>
                <dd className="[overflow-wrap:anywhere]">
                  {isWeb(plan.rights) ? (
                    <a href={plan.rights} target="_blank" rel="noreferrer">
                      {plan.rights}
                    </a>
                  ) : (
                    t('iiif.rightsUnknown')
                  )}
                </dd>
              </div>
            </dl>
            <div className="grid grid-cols-2 gap-3">
              <Field label={t('iiif.first')}>
                <input
                  type="number"
                  className="fld"
                  min={1}
                  max={plan.pages}
                  value={first || ''}
                  onChange={(e) => setFirst(Number(e.target.value))}
                />
              </Field>
              <Field label={t('iiif.last')}>
                <input
                  type="number"
                  className="fld"
                  min={1}
                  max={plan.pages}
                  value={last || ''}
                  onChange={(e) => setLast(Number(e.target.value))}
                />
              </Field>
            </div>
            <Field label={t('iiif.collection')} hint={t('iiif.collectionHint')}>
              <input
                className="fld"
                maxLength={120}
                value={collection}
                onChange={(e) => setCollection(e.target.value)}
              />
            </Field>
          </>
        )}
        {running && (
          <div role="status">
            <p>
              {t('iiif.downloading', {
                current: job?.current ?? 0,
                total: job?.total ?? (plan ? last - first + 1 : 0),
              })}
            </p>
            <Bar value={job?.total ? job.current / job.total : 0} label={t('iiif.progress')} />
            <p className="mt-2 text-[12px] text-[color:var(--color-ink-2)]">
              {t('iiif.background')}
            </p>
          </div>
        )}
        {job?.report && <IiifSummary report={job.report} />}
        {error && (
          <p role="alert" className="text-[color:var(--color-sig-text)]">
            {error}
          </p>
        )}
      </div>
    </Modal>
  )
}

export function IiifSummary({ report }: { report: IiifReport }) {
  const { t } = useI18n()
  const present = report.already_present + report.duplicates
  return (
    <div role="status" className="space-y-2">
      <p className="text-[15px] font-semibold">{tn('iiif.imported', report.registered)}</p>
      {present > 0 && <p>{tn('iiif.already', present)}</p>}
      {report.cancelled && <p>{t('iiif.cancelled')}</p>}
      {report.stopped && (
        <p role="alert" className="text-[color:var(--color-sig-text)]">
          {report.stopped}
        </p>
      )}
      {report.reduced > 0 && (
        <p className="text-[color:var(--color-warn)]">{tn('iiif.reduced', report.reduced)}</p>
      )}
      {report.failed > 0 && (
        <details open={report.failed <= 5}>
          <summary className="cursor-pointer font-semibold">
            {tn('iiif.failed', report.failed)}
          </summary>
          <ul className="mono mt-1 max-h-32 overflow-auto text-[11px]">
            {report.errors.map((e, i) => (
              <li key={i} className="break-all">
                {e}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
