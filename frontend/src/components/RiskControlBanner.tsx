/** Quiet printed-sheet banner for Selective Risk Control (LTT + Clopper-Pearson + Holm). */
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { DataTable, Th } from '../app/DataTable'
import { projectPath } from '../app/projectPaths'
import { Badge, Collapsible, ErrorNotice } from '../app/ui'
import { useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../lib/queries'
import type { RiskControlStatus, RiskLttResult } from '../lib/types'

interface Props {
  projectId: number
  canEdit: boolean
  enabled?: boolean
  onCalibrated?: () => void
}

const ALPHA_OPTIONS = [0.01, 0.02, 0.05] as const
const CONFIDENCE_OPTIONS = [
  { label: '95%', delta: 0.05 },
  { label: '99%', delta: 0.01 },
] as const

function isStatusPayload(value: unknown): value is RiskControlStatus {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Partial<RiskControlStatus>).calibrated === 'boolean' &&
    Array.isArray((value as Partial<RiskControlStatus>).closed_audits)
  )
}

function fmtPct(value: number): string {
  const pct = value * 100
  return Number.isInteger(pct) ? String(pct) : pct.toFixed(1)
}

function fmtBound(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return `${(value * 100).toFixed(1)}%`
}

function fmtThreshold(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toFixed(2)
}

export default function RiskControlBanner({
  projectId,
  canEdit,
  enabled = true,
  onCalibrated,
}: Props) {
  const { t } = useI18n()
  const queryClient = useQueryClient()

  const [selectedAuditId, setSelectedAuditId] = useState<string>('')
  const [alpha, setAlpha] = useState<number>(0.02)
  const [delta, setDelta] = useState<number>(0.05)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<unknown>(null)
  const [copied, setCopied] = useState(false)

  const statusQuery = useQuery({
    queryKey: queryKeys.riskControl(projectId),
    queryFn: ({ signal }) =>
      apiGet<RiskControlStatus>(`/projects/${projectId}/risk-control`, { signal }),
    enabled,
    retry: false,
    ...POLLING_QUERY_DEFAULTS,
  })

  const rawData = statusQuery.data
  const status = isStatusPayload(rawData) ? rawData : null
  const closedAudits = status?.closed_audits ?? []

  useEffect(() => {
    if (closedAudits.length === 0) {
      setSelectedAuditId('')
      return
    }
    const stillValid = closedAudits.some((a) => String(a.id) === selectedAuditId)
    if (!stillValid) {
      setSelectedAuditId(String(closedAudits[0].id))
    }
  }, [closedAudits, selectedAuditId])

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), 1800)
    return () => window.clearTimeout(timer)
  }, [copied])

  if (!enabled || (statusQuery.isLoading && !status)) {
    return null
  }
  if (!status && !statusQuery.isError) {
    return null
  }

  const reasonText = (reason: string | null | undefined): string | null => {
    switch (reason) {
      case 'not_calibrated':
        return t('riskControl.reasonNotCalibrated')
      case 'no_observations':
        return t('riskControl.reasonNoObservations')
      case 'no_threshold_certified':
        return t('riskControl.reasonNoThreshold')
      case 'no_nonempty_strata':
        return t('riskControl.reasonNoNonemptyStrata')
      case 'some_strata_uncertified':
        return t('riskControl.reasonSomeStrata')
      case 'no_common_threshold':
        return t('riskControl.reasonNoCommonThreshold')
      case 'outdated_calibration':
        return t('riskControl.reasonOutdated')
      default:
        return null
    }
  }

  const runCalibrate = async () => {
    if (!canEdit || busy || closedAudits.length === 0) return
    setBusy(true)
    setActionError(null)
    try {
      const payload: { alpha: number; delta: number; audit_id?: number } = { alpha, delta }
      if (selectedAuditId) {
        payload.audit_id = Number(selectedAuditId)
      }
      const next = await apiPost<RiskControlStatus>(
        `/projects/${projectId}/risk-control/calibrate`,
        payload,
      )
      queryClient.setQueryData(queryKeys.riskControl(projectId), next)
      onCalibrated?.()
    } catch (err) {
      setActionError(err)
    } finally {
      setBusy(false)
    }
  }

  const copyCitation = async () => {
    const sentence = status?.citable_sentence
    if (!sentence) return
    try {
      await navigator.clipboard.writeText(sentence)
      setCopied(true)
    } catch {
      setCopied(false)
    }
  }

  const cal = status?.calibration ?? null
  const displayAlpha = cal ? cal.alpha : alpha
  const displayDelta = cal ? cal.delta : delta
  const displayConfidence = Math.round((1 - displayDelta) * 100)

  const strataEntries: Array<{ key: string; label: string; result: RiskLttResult }> = []
  if (cal) {
    for (const [name, result] of Object.entries(cal.strata ?? {})) {
      strataEntries.push({ key: name, label: name, result })
    }
    if (cal.summary?.empty_stratum) {
      strataEntries.push({
        key: '__empty__',
        label: t('riskControl.emptyStratumLabel'),
        result: cal.summary.empty_stratum,
      })
    }
  }

  const error = actionError ?? (statusQuery.isError ? statusQuery.error : null)

  return (
    <section
      aria-label={t('riskControl.title')}
      className="border-y border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] py-3"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-sm font-semibold text-[color:var(--color-ink)]">
              {t('riskControl.title')}
            </h2>
            {status?.certified ? (
              <Badge tone="ok">{t('riskControl.certified')}</Badge>
            ) : status?.calibrated ? (
              <Badge tone="warn">{t('riskControl.uncertified')}</Badge>
            ) : (
              <Badge tone="neutral">{t('riskControl.notCalibrated')}</Badge>
            )}
          </div>

          {status && (
            <p className="text-xs text-[color:var(--color-ink-2)]">
              {status.certified && cal
                ? t('riskControl.certifiedSummary', {
                    lowRisk: status.low_risk_pages,
                    population: status.population_pages,
                    alpha: fmtPct(displayAlpha),
                    confidence: displayConfidence,
                  })
                : status.calibrated && cal
                  ? t('riskControl.uncertifiedSummary', {
                      alpha: fmtPct(displayAlpha),
                      confidence: displayConfidence,
                    })
                  : closedAudits.length === 0
                    ? t('riskControl.promptCloseAudit')
                    : t('riskControl.promptCalibrate')}
              {!status.certified && reasonText(status.reason) && (
                <span> {reasonText(status.reason)}</span>
              )}
              {!status.certified && closedAudits.length === 0 && (
                <>
                  {' '}
                  <Link
                    to={projectPath(projectId, 'tables')}
                    className="font-medium text-[color:var(--color-ink)] underline underline-offset-2"
                  >
                    {t('riskControl.openTables')}
                  </Link>
                </>
              )}
            </p>
          )}

          {status && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-0.5 text-2xs text-[color:var(--color-ink-3)]">
              <span>{t('riskControl.advisoryNote')}</span>
              {!status.has_logprobs && <span>{t('riskControl.noLogprobs')}</span>}
            </div>
          )}
        </div>

        {canEdit && closedAudits.length > 0 && (
          <div className="flex flex-wrap items-center gap-2">
            {closedAudits.length > 1 && (
              <label className="inline-flex items-center gap-1.5 text-xs text-[color:var(--color-ink-2)]">
                <span className="font-medium">{t('riskControl.auditLabel')}</span>
                <select
                  className="fld !w-auto !py-1 !text-xs"
                  value={selectedAuditId}
                  onChange={(e) => setSelectedAuditId(e.target.value)}
                  disabled={busy}
                >
                  {closedAudits.map((a) => (
                    <option key={a.id} value={String(a.id)}>
                      {t('riskControl.auditOption', {
                        id: a.id,
                        series: a.series_key,
                        size: a.size,
                      })}
                    </option>
                  ))}
                </select>
              </label>
            )}

            <label className="inline-flex items-center gap-1.5 text-xs text-[color:var(--color-ink-2)]">
              <span className="font-medium">{t('riskControl.alphaLabel')}</span>
              <select
                className="fld !w-auto !py-1 !text-xs"
                value={String(alpha)}
                onChange={(e) => setAlpha(Number(e.target.value))}
                disabled={busy}
              >
                {ALPHA_OPTIONS.map((opt) => (
                  <option key={opt} value={String(opt)}>
                    {fmtPct(opt)}%
                  </option>
                ))}
              </select>
            </label>

            <label className="inline-flex items-center gap-1.5 text-xs text-[color:var(--color-ink-2)]">
              <span className="font-medium">{t('riskControl.confidenceLabel')}</span>
              <select
                className="fld !w-auto !py-1 !text-xs"
                value={String(delta)}
                onChange={(e) => setDelta(Number(e.target.value))}
                disabled={busy}
              >
                {CONFIDENCE_OPTIONS.map((opt) => (
                  <option key={opt.delta} value={String(opt.delta)}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => void runCalibrate()}
            >
              {busy ? t('riskControl.calibrating') : t('riskControl.calibrate')}
            </button>
          </div>
        )}
      </div>

      {error != null && (
        <div className="mt-2">
          <ErrorNotice
            error={error}
            onRetry={() => {
              setActionError(null)
              void statusQuery.refetch()
            }}
            onDismiss={actionError ? () => setActionError(null) : undefined}
          />
        </div>
      )}

      {status?.certified && status.citable_sentence && (
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-[color:var(--color-rule)] pt-2">
          <p className="min-w-0 max-w-[78ch] flex-1 text-xs leading-relaxed text-[color:var(--color-ink)]">
            <span className="font-semibold text-[color:var(--color-ink)]">
              {t('riskControl.citationLabel')}:
            </span>{' '}
            {status.citable_sentence}
          </p>
          <button
            type="button"
            className="btn btn-sm"
            aria-live="polite"
            onClick={() => void copyCitation()}
          >
            {copied ? t('riskControl.copied') : t('riskControl.copyCitation')}
          </button>
        </div>
      )}

      {strataEntries.length > 0 && (
        <div className="mt-2 border-t border-[color:var(--color-rule)] pt-2">
          <Collapsible tab={t('riskControl.detailsToggle')} quiet defaultOpen={false}>
            <DataTable
              caption={t('riskControl.detailsToggle')}
              className="w-full border-collapse text-left text-xs"
            >
              <thead>
                <tr className="border-b border-[color:var(--color-rule-strong)] text-2xs text-[color:var(--color-ink-2)]">
                  <Th className="py-1.5 pr-4 font-semibold">{t('riskControl.colStratum')}</Th>
                  <Th className="py-1.5 pr-4 text-right font-semibold">
                    {t('riskControl.colAudited')}
                  </Th>
                  <Th className="py-1.5 pr-4 text-right font-semibold">
                    {t('riskControl.colErrors')}
                  </Th>
                  <Th className="py-1.5 pr-4 text-right font-semibold">
                    {t('riskControl.colThreshold')}
                  </Th>
                  <Th className="py-1.5 pr-4 text-right font-semibold">
                    {t('riskControl.colUpperBound')}
                  </Th>
                  <Th className="py-1.5 font-semibold">{t('riskControl.colStatus')}</Th>
                </tr>
              </thead>
              <tbody>
                {strataEntries.map(({ key, label, result }) => {
                  const auditedCount =
                    result.selected_n > 0
                      ? result.selected_n
                      : (result.grid[result.grid.length - 1]?.n ?? 0)
                  const errorCount =
                    result.selected_n > 0
                      ? result.selected_k
                      : (result.grid[result.grid.length - 1]?.k ?? 0)
                  const upper =
                    result.upper_bound ?? result.grid[result.grid.length - 1]?.upper_bound ?? null
                  return (
                    <tr key={key} className="border-b border-[color:var(--color-rule)]">
                      <td className="py-1.5 pr-4 text-[color:var(--color-ink)]">{label}</td>
                      <td className="mono py-1.5 pr-4 text-right">{auditedCount}</td>
                      <td className="mono py-1.5 pr-4 text-right">{errorCount}</td>
                      <td className="mono py-1.5 pr-4 text-right">
                        {fmtThreshold(result.threshold)}
                      </td>
                      <td className="mono py-1.5 pr-4 text-right">{fmtBound(upper)}</td>
                      <td className="py-1.5">
                        <Badge tone={result.certified ? 'ok' : 'warn'}>
                          {result.certified
                            ? t('riskControl.certified')
                            : t('riskControl.uncertified')}
                        </Badge>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </DataTable>
          </Collapsible>
        </div>
      )}
    </section>
  )
}
