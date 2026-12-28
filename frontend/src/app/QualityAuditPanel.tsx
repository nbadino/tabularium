/** Collapsible Quality Audit panel: draw, blind reading, settling, and Wilson CI report. */
import { useEffect, useRef, useState } from 'react'
import { tn, useI18n } from '../i18n'
import { apiFetchBlob, apiGet, apiPost } from '../lib/api'
import type {
  Project,
  QualityAuditBreakdownRow,
  QualityAuditDetail,
  QualityAuditListResponse,
  QualityAuditSettlement,
  QualityAuditStratify,
} from '../lib/types'
import { useAuth } from './auth'
import { projectAccess } from './projectAccess'
import { Badge, Collapsible, ErrorNotice, Field, Select, SkeletonLines } from './ui'

interface Props {
  projectId: number
  seriesId: string
  verifiedOnly: boolean
  continuations: boolean
  defaultOpen?: boolean
  canEditOverride?: boolean
  onCorrected?: () => void
}

type AuditStep = 'read' | 'settle' | 'report'

const SIZE_PRESETS = [100, 300, 750] as const

function fmtPct(value: number): string {
  return (value * 100).toFixed(1)
}

function fmtCi(ci: [number, number] | null): string {
  if (!ci) return '—'
  return `${fmtPct(ci[0])}–${fmtPct(ci[1])}%`
}

export default function QualityAuditPanel({
  projectId,
  seriesId,
  verifiedOnly,
  continuations,
  defaultOpen = false,
  canEditOverride,
  onCorrected,
}: Props) {
  const { t } = useI18n()
  return (
    <div className="mb-4">
      <Collapsible tab={t('qualityAudit.title')} quiet defaultOpen={defaultOpen}>
        <QualityAuditBody
          projectId={projectId}
          seriesId={seriesId}
          verifiedOnly={verifiedOnly}
          continuations={continuations}
          canEditOverride={canEditOverride}
          onCorrected={onCorrected}
        />
      </Collapsible>
    </div>
  )
}

function AuditCrop({
  projectId,
  auditId,
  cellId,
}: {
  projectId: number
  auditId: number
  cellId: number
}) {
  const { t } = useI18n()
  const [url, setUrl] = useState<string | null>(null)
  const [scope, setScope] = useState<'row' | 'table' | null>(null)
  const [loading, setLoading] = useState(true)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    let objectUrl: string | null = null
    setLoading(true)
    setFailed(false)
    setUrl(null)
    setScope(null)
    apiFetchBlob(`/projects/${projectId}/quality-audits/${auditId}/cells/${cellId}/crop`, {
      signal: controller.signal,
    })
      .then(({ blob, headers }) => {
        if (controller.signal.aborted) return
        const hdr = headers.get('X-Tabularium-Crop-Scope')
        setScope(hdr === 'row' ? 'row' : 'table')
        if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          objectUrl = URL.createObjectURL(blob)
          setUrl(objectUrl)
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true)
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    return () => {
      controller.abort()
      if (objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(objectUrl)
      }
    }
  }, [projectId, auditId, cellId])

  if (loading) {
    return (
      <p className="text-[12px] text-[color:var(--color-ink-3)]">{t('qualityAudit.cropLoading')}</p>
    )
  }
  if (failed || !url) {
    return (
      <p className="rounded border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2.5 py-2 text-[12px] text-[color:var(--color-ink-2)]">
        {t('qualityAudit.cropUnavailable')}
      </p>
    )
  }
  return (
    <div className="space-y-1">
      <div className="max-h-56 overflow-auto rounded border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-1">
        <img src={url} alt={t('qualityAudit.cropAlt')} className="max-w-full" />
      </div>
      {scope != null && (
        <p className="text-[11px] text-[color:var(--color-ink-3)]">
          {scope === 'row' ? t('qualityAudit.cropScopeRow') : t('qualityAudit.cropScopeTable')}
        </p>
      )}
    </div>
  )
}

function BreakdownTable({
  heading,
  rows,
  labelKey,
}: {
  heading: string
  rows: QualityAuditBreakdownRow[]
  labelKey: 'column' | 'period'
}) {
  const { t } = useI18n()
  if (rows.length === 0) return null
  return (
    <div>
      <h4 className="lbl mb-1.5">{heading}</h4>
      <div className="overflow-x-auto border border-[color:var(--color-rule)]">
        <table className="w-full border-collapse text-left text-[12px]">
          <thead className="bg-[color:var(--color-fill)]">
            <tr>
              <th className="border-b border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                {t('qualityAudit.colGroup')}
              </th>
              <th className="border-b border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                {t('qualityAudit.colChecked')}
              </th>
              <th className="border-b border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                {t('qualityAudit.colWrong')}
              </th>
              <th className="border-b border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                {t('qualityAudit.colRate')}
              </th>
              <th className="border-b border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                {t('qualityAudit.colCi')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const label = (labelKey === 'column' ? row.column : row.period) ?? ''
              return (
                <tr
                  key={label}
                  className="border-b border-[color:var(--color-rule)] last:border-b-0"
                >
                  <td className="px-2 py-1 font-medium">{label}</td>
                  <td className="px-2 py-1">{row.checked}</td>
                  <td className="px-2 py-1">{row.wrong}</td>
                  <td className="px-2 py-1">{row.rate != null ? `${fmtPct(row.rate)}%` : '—'}</td>
                  <td className="px-2 py-1">{fmtCi(row.ci_95)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function QualityAuditBody({
  projectId,
  seriesId,
  verifiedOnly,
  continuations,
  canEditOverride,
  onCorrected,
}: Omit<Props, 'defaultOpen'>) {
  const { t } = useI18n()
  const auth = useAuth()
  const [listData, setListData] = useState<QualityAuditListResponse | null>(null)
  const [active, setActive] = useState<QualityAuditDetail | null>(null)
  const [step, setStep] = useState<AuditStep>('read')
  const [canEdit, setCanEdit] = useState<boolean>(canEditOverride ?? false)
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState<unknown>(null)

  // Draw controls
  const [scopeVerified, setScopeVerified] = useState<boolean>(verifiedOnly)
  const [sizeChoice, setSizeChoice] = useState<number>(300)
  const [customSize, setCustomSize] = useState<string>('300')
  const [stratify, setStratify] = useState<QualityAuditStratify>('none')
  const [seedInput, setSeedInput] = useState<string>('')

  // Blind reading controls
  const [readingText, setReadingText] = useState<string>('')
  const [illegible, setIllegible] = useState<boolean>(false)

  // Settle controls
  const [applyCorrection, setApplyCorrection] = useState<boolean>(false)

  const genRef = useRef(0)
  const prevSeriesKeyRef = useRef<string | null>(null)
  const seriesKey = `${projectId}:${seriesId}`

  useEffect(() => {
    setScopeVerified(verifiedOnly)
  }, [verifiedOnly])

  useEffect(() => {
    genRef.current += 1
    const reqGen = genRef.current
    const seriesChanged = prevSeriesKeyRef.current !== seriesKey
    prevSeriesKeyRef.current = seriesKey
    if (seriesChanged) {
      setListData(null)
      setReadingText('')
      setIllegible(false)
      setApplyCorrection(false)
      setBusy(false)
      setStep('read')
    }
    setLoading(true)
    setError(null)
    setActive(null)
    const listPromise = apiGet<QualityAuditListResponse>(
      `/projects/${projectId}/quality-audits?series_id=${encodeURIComponent(seriesId)}`,
    )
    const accessPromise =
      canEditOverride !== undefined
        ? Promise.resolve<boolean>(canEditOverride)
        : apiGet<Project>(`/projects/${projectId}`).then(
            (project) => projectAccess(project, auth)?.can_edit === true,
          )
    Promise.all([listPromise, accessPromise])
      .then(([res, editable]) => {
        if (genRef.current !== reqGen) return
        setListData(res)
        setCanEdit(editable)
      })
      .catch((e) => {
        if (genRef.current === reqGen) setError(e)
      })
      .finally(() => {
        if (genRef.current === reqGen) setLoading(false)
      })
    return () => {
      genRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, seriesId, seriesKey, canEditOverride, retry])

  const openExisting = async (auditId: number) => {
    const reqGen = genRef.current
    setBusy(true)
    setError(null)
    try {
      const detail = await apiGet<QualityAuditDetail>(
        `/projects/${projectId}/quality-audits/${auditId}`,
      )
      if (genRef.current !== reqGen) return
      setActive(detail)
      setStep(detail.closed ? 'report' : detail.cells.some((c) => !c.is_read) ? 'read' : 'settle')
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (genRef.current === reqGen) setBusy(false)
    }
  }

  const refreshList = async () => {
    const reqGen = genRef.current
    try {
      const res = await apiGet<QualityAuditListResponse>(
        `/projects/${projectId}/quality-audits?series_id=${encodeURIComponent(seriesId)}`,
      )
      if (genRef.current !== reqGen) return
      setListData(res)
    } catch {
      // Keep active view visible if background list refresh fails.
    }
  }

  const handleDraw = async () => {
    const reqGen = genRef.current
    const parsedSize = Math.max(1, Math.min(50000, Number.parseInt(customSize, 10) || sizeChoice))
    const parsedSeed =
      seedInput.trim() === ''
        ? null
        : Math.max(0, Math.min(2147483647, Number.parseInt(seedInput.trim(), 10) || 0))
    setBusy(true)
    setError(null)
    try {
      const detail = await apiPost<QualityAuditDetail>(`/projects/${projectId}/quality-audits`, {
        series_id: seriesId,
        verified_only: scopeVerified,
        continuations,
        size: parsedSize,
        seed: parsedSeed,
        stratify,
      })
      if (genRef.current !== reqGen) return
      setActive(detail)
      setReadingText('')
      setIllegible(false)
      setStep('read')
      void refreshList()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (genRef.current === reqGen) setBusy(false)
    }
  }

  const unreadCells = active ? active.cells.filter((c) => !c.is_read) : []
  const currentBlindCell = unreadCells[0] ?? null
  const readCount = active ? active.cells.length - unreadCells.length : 0
  const totalCount = active ? active.cells.length : 0

  const disagreements = active
    ? active.cells.filter((c) => c.is_read && !c.illegible && c.disagreement === true)
    : []
  const settledCount = disagreements.filter((c) => c.verdict != null).length
  const canClose = Boolean(
    active &&
      !active.closed &&
      unreadCells.length === 0 &&
      disagreements.every((c) => c.verdict != null),
  )

  const handleSubmitReading = async () => {
    if (!active || !currentBlindCell) return
    const reqGen = genRef.current
    setBusy(true)
    setError(null)
    try {
      const updated = await apiPost<QualityAuditDetail>(
        `/projects/${projectId}/quality-audits/${active.id}/cells/${currentBlindCell.id}/read`,
        {
          reading: illegible ? null : readingText,
          illegible,
        },
      )
      if (genRef.current !== reqGen) return
      setActive(updated)
      setReadingText('')
      setIllegible(false)
      if (!updated.cells.some((c) => !c.is_read)) {
        setStep('settle')
      }
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (genRef.current === reqGen) setBusy(false)
    }
  }

  const handleSettle = async (cellId: number, verdict: QualityAuditSettlement) => {
    if (!active) return
    const reqGen = genRef.current
    setBusy(true)
    setError(null)
    const shouldApply = verdict === 'dataset_wrong' && applyCorrection
    try {
      const updated = await apiPost<QualityAuditDetail>(
        `/projects/${projectId}/quality-audits/${active.id}/cells/${cellId}/settle`,
        {
          verdict,
          apply_correction: shouldApply,
        },
      )
      if (genRef.current !== reqGen) return
      setActive(updated)
      if (shouldApply && onCorrected) onCorrected()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (genRef.current === reqGen) setBusy(false)
    }
  }

  const handleClose = async () => {
    if (!active) return
    const reqGen = genRef.current
    setBusy(true)
    setError(null)
    try {
      const updated = await apiPost<QualityAuditDetail>(
        `/projects/${projectId}/quality-audits/${active.id}/close`,
      )
      if (genRef.current !== reqGen) return
      setActive(updated)
      setStep('report')
      void refreshList()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (genRef.current === reqGen) setBusy(false)
    }
  }

  const scopeOptions = [
    { value: 'all', label: t('qualityAudit.scopeAll') },
    { value: 'verified', label: t('qualityAudit.scopeVerified') },
  ]
  const stratifyOptions = [
    { value: 'none', label: t('qualityAudit.stratifyNone') },
    { value: 'column', label: t('qualityAudit.stratifyColumn') },
    { value: 'decade', label: t('qualityAudit.stratifyDecade') },
  ]

  return (
    <div className="space-y-4">
      <p className="max-w-[75ch] text-[12px] text-[color:var(--color-ink-2)]">
        {t('qualityAudit.intro')}
      </p>
      {error != null && (
        <ErrorNotice error={error} onRetry={() => setRetry((n) => n + 1)} retrying={loading} />
      )}
      {loading && !listData ? (
        <SkeletonLines lines={3} label={t('qualityAudit.loading')} />
      ) : active ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[color:var(--color-rule)] pb-2">
            <div className="flex flex-wrap items-center gap-2 text-[12px]">
              <button
                type="button"
                className={`btn btn-sm ${step === 'read' ? 'btn-primary' : ''}`}
                onClick={() => setStep('read')}
              >
                {t('qualityAudit.stepRead', { done: readCount, total: totalCount })}
              </button>
              <button
                type="button"
                className={`btn btn-sm ${step === 'settle' ? 'btn-primary' : ''}`}
                onClick={() => setStep('settle')}
              >
                {t('qualityAudit.stepSettle', {
                  done: settledCount,
                  total: disagreements.length,
                })}
              </button>
              <button
                type="button"
                className={`btn btn-sm ${step === 'report' ? 'btn-primary' : ''}`}
                onClick={() => setStep('report')}
              >
                {t('qualityAudit.stepReport')}
              </button>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => {
                setActive(null)
                void refreshList()
              }}
            >
              {t('qualityAudit.backToList')}
            </button>
          </div>

          {active.self_annotated_pages > 0 && (
            <div
              role="alert"
              className="rounded border border-[color:var(--color-warn)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px]"
            >
              {tn('qualityAudit.selfAnnotatedWarning', active.self_annotated_pages)}
            </div>
          )}

          {step === 'read' && (
            <div className="space-y-3">
              <div className="space-y-1">
                <div className="text-[12px] text-[color:var(--color-ink-2)]">
                  {t('qualityAudit.readProgress', { done: readCount, total: totalCount })}
                </div>
                <progress className="h-2 w-full" max={Math.max(1, totalCount)} value={readCount} />
              </div>
              {currentBlindCell ? (
                <div className="space-y-3 rounded border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-3">
                  <div className="flex flex-wrap items-center gap-2 text-[12px]">
                    <span className="font-semibold">
                      {t('qualityAudit.contextRow', {
                        r: currentBlindCell.r + 1,
                        col: currentBlindCell.column_name,
                      })}
                    </span>
                    {currentBlindCell.issue_date && (
                      <span className="text-[color:var(--color-ink-2)]">
                        {t('qualityAudit.contextDate', { date: currentBlindCell.issue_date })}
                      </span>
                    )}
                  </div>
                  <AuditCrop
                    projectId={projectId}
                    auditId={active.id}
                    cellId={currentBlindCell.id}
                  />
                  {canEdit ? (
                    <div className="space-y-2">
                      <Field label={t('qualityAudit.readingLabel')}>
                        <input
                          type="text"
                          className="fld w-full text-[13px]"
                          placeholder={t('qualityAudit.readingPlaceholder')}
                          value={readingText}
                          disabled={busy || illegible || active.closed}
                          onChange={(e) => setReadingText(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' && !busy && !active.closed) {
                              e.preventDefault()
                              void handleSubmitReading()
                            }
                          }}
                        />
                      </Field>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <label className="flex items-center gap-1.5 text-[12px]">
                          <input
                            type="checkbox"
                            checked={illegible}
                            disabled={busy || active.closed}
                            onChange={(e) => setIllegible(e.target.checked)}
                          />
                          {t('qualityAudit.illegibleToggle')}
                        </label>
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busy || active.closed}
                          onClick={() => void handleSubmitReading()}
                        >
                          {busy ? t('qualityAudit.submitting') : t('qualityAudit.submitReading')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <p className="text-[12px] text-[color:var(--color-ink-3)]">
                      {t('qualityAudit.readOnlyHint')}
                    </p>
                  )}
                </div>
              ) : (
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {t('qualityAudit.allReadHint')}
                </p>
              )}
            </div>
          )}

          {step === 'settle' && (
            <div className="space-y-3">
              {canEdit && !active.closed && disagreements.length > 0 && (
                <label className="flex items-center gap-1.5 text-[12px]">
                  <input
                    type="checkbox"
                    checked={applyCorrection}
                    disabled={busy}
                    onChange={(e) => setApplyCorrection(e.target.checked)}
                  />
                  {t('qualityAudit.settleApplyCorrection')}
                </label>
              )}
              {disagreements.length === 0 ? (
                <p className="text-[12px] text-[color:var(--color-ink-2)]">
                  {t('qualityAudit.noDisagreements')}
                </p>
              ) : (
                <ul className="space-y-3">
                  {disagreements.map((cell) => (
                    <li
                      key={cell.id}
                      className="space-y-2 rounded border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-3 text-[12px]"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold">
                          {t('qualityAudit.contextRow', { r: cell.r + 1, col: cell.column_name })}
                        </span>
                        {cell.verdict && <Badge tone="neutral">{cell.verdict}</Badge>}
                      </div>
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div className="rounded border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2">
                          <div className="text-[11px] text-[color:var(--color-ink-3)]">
                            {t('qualityAudit.settleDataset')}
                          </div>
                          <code className="mono">{cell.text_at_draw || '∅'}</code>
                        </div>
                        <div className="rounded border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2">
                          <div className="text-[11px] text-[color:var(--color-ink-3)]">
                            {t('qualityAudit.settleBlind')}
                          </div>
                          <code className="mono">{cell.reading || '∅'}</code>
                        </div>
                      </div>
                      <AuditCrop projectId={projectId} auditId={active.id} cellId={cell.id} />
                      {canEdit && !active.closed && (
                        <div className="flex flex-wrap items-center gap-2">
                          <button
                            type="button"
                            className={`btn btn-sm ${cell.verdict === 'dataset_wrong' ? 'btn-primary' : ''}`}
                            disabled={busy}
                            onClick={() => void handleSettle(cell.id, 'dataset_wrong')}
                          >
                            {t('qualityAudit.verdictWrong')}
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm ${cell.verdict === 'auditor_misread' ? 'btn-primary' : ''}`}
                            disabled={busy}
                            onClick={() => void handleSettle(cell.id, 'auditor_misread')}
                          >
                            {t('qualityAudit.verdictMisread')}
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm ${cell.verdict === 'ambiguous' ? 'btn-primary' : ''}`}
                            disabled={busy}
                            onClick={() => void handleSettle(cell.id, 'ambiguous')}
                          >
                            {t('qualityAudit.verdictAmbiguous')}
                          </button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          {step === 'report' && (
            <div className="space-y-4">
              {!active.closed ? (
                <div className="space-y-3 rounded border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-3 text-[12px]">
                  <p>{t('qualityAudit.closedGateHint')}</p>
                  {canEdit && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={busy || !canClose}
                      onClick={() => void handleClose()}
                    >
                      {busy ? t('qualityAudit.closing') : t('qualityAudit.closeAudit')}
                    </button>
                  )}
                </div>
              ) : (
                <>
                  {active.stale && (
                    <div
                      role="alert"
                      className="rounded border border-[color:var(--color-warn)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px]"
                    >
                      {tn('qualityAudit.staleWarning', active.changed_since_draw)}
                    </div>
                  )}
                  <div className="rounded border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-3">
                    {active.report.performed && active.report.headline ? (
                      <p className="text-[14px] font-semibold">{active.report.headline}</p>
                    ) : (
                      <p className="text-[13px] text-[color:var(--color-ink-2)]">
                        {t('qualityAudit.noReadableCells')}
                      </p>
                    )}
                    <div className="mt-3 grid gap-2 text-[12px] sm:grid-cols-2 lg:grid-cols-5">
                      <div className="rounded bg-[color:var(--color-fill)] p-2">
                        <div className="text-[color:var(--color-ink-3)]">
                          {t('qualityAudit.metricRate')}
                        </div>
                        <div className="font-semibold">
                          {active.report.rate != null ? `${fmtPct(active.report.rate)}%` : '—'}{' '}
                          <span className="font-normal text-[color:var(--color-ink-2)]">
                            {fmtCi(active.report.ci_95)}
                          </span>
                        </div>
                      </div>
                      <div className="rounded bg-[color:var(--color-fill)] p-2">
                        <div className="text-[color:var(--color-ink-3)]">
                          {t('qualityAudit.metricDigits')}
                        </div>
                        <div className="font-semibold">
                          {active.report.digits_error_rate != null
                            ? `${fmtPct(active.report.digits_error_rate)}%`
                            : '—'}{' '}
                          <span className="font-normal text-[color:var(--color-ink-2)]">
                            {fmtCi(active.report.digits_ci_95)}
                          </span>
                        </div>
                      </div>
                      <div className="rounded bg-[color:var(--color-fill)] p-2">
                        <div className="text-[color:var(--color-ink-3)]">
                          {t('qualityAudit.metricIllegible')}
                        </div>
                        <div className="font-semibold">
                          {active.report.illegible_count}
                          {active.report.illegible_share != null
                            ? ` (${fmtPct(active.report.illegible_share)}%)`
                            : ''}
                        </div>
                      </div>
                      <div className="rounded bg-[color:var(--color-fill)] p-2">
                        <div className="text-[color:var(--color-ink-3)]">
                          {t('qualityAudit.metricAmbiguous')}
                        </div>
                        <div className="font-semibold">{active.report.ambiguous_count}</div>
                      </div>
                      <div className="rounded bg-[color:var(--color-fill)] p-2">
                        <div className="text-[color:var(--color-ink-3)]">
                          {t('qualityAudit.metricEmpty')}
                        </div>
                        <div className="font-semibold">
                          {active.report.empty_missed}/{active.report.empty_checked}
                          {active.report.empty_missed_rate != null
                            ? ` (${fmtPct(active.report.empty_missed_rate)}%)`
                            : ''}
                        </div>
                      </div>
                    </div>
                    <p className="mt-2 text-[11px] text-[color:var(--color-ink-3)]">
                      {active.unrecognized_rows_note}
                    </p>
                  </div>

                  <BreakdownTable
                    heading={t('qualityAudit.byColumnHeading')}
                    rows={active.report.by_column}
                    labelKey="column"
                  />
                  <BreakdownTable
                    heading={t('qualityAudit.byPeriodHeading')}
                    rows={active.report.by_period}
                    labelKey="period"
                  />

                  {active.report.errors.length > 0 && (
                    <div>
                      <h4 className="lbl mb-1.5">
                        {t('qualityAudit.errorsHeading', { count: active.report.errors.length })}
                      </h4>
                      <ul className="space-y-1 text-[12px]">
                        {active.report.errors.map((err) => (
                          <li
                            key={err.id}
                            className="flex flex-wrap items-center gap-2 rounded border border-[color:var(--color-rule)] px-2.5 py-1.5"
                          >
                            <span className="font-medium">
                              {t('qualityAudit.contextRow', { r: err.r + 1, col: err.column_name })}
                            </span>
                            <code className="mono">{err.text_at_draw}</code>
                            <span>→</span>
                            <code className="mono">{err.reading}</code>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      ) : (
        listData && (
          <div className="space-y-4">
            {!canEdit && (
              <p className="text-[12px] text-[color:var(--color-ink-3)]">
                {t('qualityAudit.readOnlyHint')}
              </p>
            )}

            <div>
              <h3 className="lbl mb-1.5">{t('qualityAudit.precisionHeading')}</h3>
              <div className="overflow-x-auto border border-[color:var(--color-rule)]">
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead className="bg-[color:var(--color-fill)]">
                    <tr>
                      <th className="border-b border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                        {t('qualityAudit.precisionSize')}
                      </th>
                      <th className="border-b border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                        {t('qualityAudit.precisionZero')}
                      </th>
                      <th className="border-b border-[color:var(--color-rule)] px-2 py-1 font-semibold">
                        {t('qualityAudit.precisionTwo')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {listData.what_size_buys.map((row) => (
                      <tr
                        key={row.size}
                        className="border-b border-[color:var(--color-rule)] last:border-b-0"
                      >
                        <td className="px-2 py-1 font-medium">{row.size}</td>
                        <td className="px-2 py-1">
                          {t('qualityAudit.belowPct', { hi: fmtPct(row.zero_errors_ci_95[1]) })}
                        </td>
                        <td className="px-2 py-1">
                          {t('qualityAudit.rangePct', {
                            lo: fmtPct(row.two_pct_ci_95[0]),
                            hi: fmtPct(row.two_pct_ci_95[1]),
                          })}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {canEdit && (
              <div className="flex flex-wrap items-end gap-3 rounded border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-3">
                <Field label={t('qualityAudit.scopeLabel')}>
                  <Select
                    value={scopeVerified ? 'verified' : 'all'}
                    options={scopeOptions}
                    disabled={busy}
                    onChange={(v) => setScopeVerified(v === 'verified')}
                    className="fld !w-auto text-[12px]"
                  />
                </Field>
                <div className="space-y-1">
                  <div className="text-[11px] font-medium text-[color:var(--color-ink-2)]">
                    {t('qualityAudit.sizeLabel')}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {SIZE_PRESETS.map((n) => (
                      <button
                        key={n}
                        type="button"
                        className={`btn btn-sm ${sizeChoice === n ? 'btn-primary' : ''}`}
                        disabled={busy}
                        onClick={() => {
                          setSizeChoice(n)
                          setCustomSize(String(n))
                        }}
                      >
                        {n}
                      </button>
                    ))}
                    <input
                      type="number"
                      min={1}
                      max={50000}
                      className="fld !w-20 text-[12px]"
                      aria-label={t('qualityAudit.sizeCustom')}
                      value={customSize}
                      disabled={busy}
                      onChange={(e) => {
                        setCustomSize(e.target.value)
                        const val = Number.parseInt(e.target.value, 10)
                        if (!Number.isNaN(val)) setSizeChoice(val)
                      }}
                    />
                  </div>
                </div>
                <Field label={t('qualityAudit.stratifyLabel')}>
                  <Select
                    value={stratify}
                    options={stratifyOptions}
                    disabled={busy}
                    onChange={(v) => setStratify(v as QualityAuditStratify)}
                    className="fld !w-auto text-[12px]"
                  />
                </Field>
                <Field label={t('qualityAudit.seedLabel')}>
                  <input
                    type="number"
                    min={0}
                    max={2147483647}
                    className="fld !w-28 text-[12px]"
                    placeholder={t('qualityAudit.seedPlaceholder')}
                    value={seedInput}
                    disabled={busy}
                    onChange={(e) => setSeedInput(e.target.value)}
                  />
                </Field>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={busy}
                  onClick={() => void handleDraw()}
                >
                  {busy ? t('qualityAudit.drawing') : t('qualityAudit.drawStart')}
                </button>
              </div>
            )}

            {listData.items.length > 0 && (
              <div>
                <h3 className="lbl mb-1.5">{t('qualityAudit.existingHeading')}</h3>
                <ul className="space-y-1.5 text-[12px]">
                  {listData.items.map((item) => (
                    <li
                      key={item.id}
                      className="flex flex-wrap items-center justify-between gap-2 rounded border border-[color:var(--color-rule)] px-2.5 py-2"
                    >
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold">#{item.id}</span>
                        <Badge tone={item.closed ? 'neutral' : 'warn'}>
                          {item.closed
                            ? t('qualityAudit.statusClosed')
                            : t('qualityAudit.statusOpen')}
                        </Badge>
                        <span>
                          {item.read_count}/{item.total_drawn}
                        </span>
                        {item.closed && item.report.headline && (
                          <span className="text-[color:var(--color-ink-2)]">
                            {item.report.headline}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy}
                        onClick={() => void openExisting(item.id)}
                      >
                        {t('qualityAudit.openAudit')}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )
      )}
    </div>
  )
}
