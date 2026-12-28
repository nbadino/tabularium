/** Collapsible Value Layer panel: per-column parsing rules and unread cell overrides. */
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPut } from '../lib/api'
import type {
  ColumnValueRule,
  DateYearSource,
  NilMeaning,
  Project,
  SeriesValueRules,
  ThousandsSep,
  UnreadCellSample,
  ValueRuleType,
} from '../lib/types'
import { useAuth } from './auth'
import { projectAccess } from './projectAccess'
import { projectPath } from './projectPaths'
import { Badge, Collapsible, ErrorNotice, Field, Select, SkeletonLines } from './ui'

interface Props {
  projectId: number
  seriesId: string
  verifiedOnly: boolean
  continuations: boolean
  defaultOpen?: boolean
  canEditOverride?: boolean
  refreshKey?: number
  onChanged: () => void
}

type DraftRule = ColumnValueRule

function blankRule(type: ValueRuleType): DraftRule {
  return {
    type,
    nil_meaning: null,
    thousands_sep: 'comma',
    ditto: false,
    ditto_across_continuations: false,
    unit: type === 'money' ? 'gbp' : null,
    date_year_source: 'none',
    calendar: 'gregorian',
  }
}

export default function ValueRulesPanel({
  projectId,
  seriesId,
  verifiedOnly,
  continuations,
  defaultOpen = false,
  canEditOverride,
  refreshKey = 0,
  onChanged,
}: Props) {
  const { t } = useI18n()
  return (
    <div className="mb-4">
      <Collapsible tab={t('valueRules.title')} quiet defaultOpen={defaultOpen}>
        <ValueRulesBody
          projectId={projectId}
          seriesId={seriesId}
          verifiedOnly={verifiedOnly}
          continuations={continuations}
          canEditOverride={canEditOverride}
          refreshKey={refreshKey}
          onChanged={onChanged}
        />
      </Collapsible>
    </div>
  )
}

function ValueRulesBody({
  projectId,
  seriesId,
  verifiedOnly,
  continuations,
  canEditOverride,
  refreshKey = 0,
  onChanged,
}: Omit<Props, 'defaultOpen'>) {
  const { t } = useI18n()
  const auth = useAuth()
  const [data, setData] = useState<SeriesValueRules | null>(null)
  const [drafts, setDrafts] = useState<Record<string, DraftRule>>({})
  const [canEdit, setCanEdit] = useState<boolean>(canEditOverride ?? false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState<unknown>(null)
  const [manualInputs, setManualInputs] = useState<Record<string, string>>({})
  const [manualBusy, setManualBusy] = useState<Record<string, boolean>>({})
  const [manualSaved, setManualSaved] = useState<Record<string, boolean>>({})

  const query = `verified_only=${verifiedOnly}&continuations=${continuations}`
  const rulesPath = `/projects/${projectId}/table-series/${seriesId}/value-rules?${query}`
  const scopeKey = `${projectId}:${rulesPath}`
  const genRef = useRef(0)
  const prevScopeRef = useRef<string | null>(null)

  useEffect(() => {
    genRef.current += 1
    const reqGen = genRef.current
    const scopeChanged = prevScopeRef.current !== scopeKey
    prevScopeRef.current = scopeKey
    if (scopeChanged) {
      setData(null)
      setDrafts({})
      setSaving(false)
    }
    setManualInputs({})
    setManualSaved({})
    setManualBusy({})
    setLoading(true)
    setError(null)
    const rulesPromise = apiGet<SeriesValueRules>(rulesPath)
    const accessPromise =
      canEditOverride !== undefined
        ? Promise.resolve<boolean>(canEditOverride)
        : apiGet<Project>(`/projects/${projectId}`).then(
            (project) => projectAccess(project, auth)?.can_edit === true,
          )
    Promise.all([rulesPromise, accessPromise])
      .then(([res, editable]) => {
        if (genRef.current !== reqGen) return
        setData(res)
        setDrafts(res.rules)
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
  }, [projectId, rulesPath, scopeKey, canEditOverride, retry, refreshKey])

  const typeLabel = (value: ValueRuleType) => {
    if (value === 'text') return t('valueRules.typeText')
    if (value === 'number') return t('valueRules.typeNumber')
    if (value === 'money') return t('valueRules.typeMoney')
    if (value === 'quantity') return t('valueRules.typeQuantity')
    return t('valueRules.typeDate')
  }

  const updateDraft = (col: string, next: DraftRule | null) => {
    setDrafts((prev) => {
      const copy = { ...prev }
      if (next === null) delete copy[col]
      else copy[col] = next
      return copy
    })
  }

  const saveRules = async (nextRules: Record<string, DraftRule>) => {
    const reqGen = genRef.current
    setSaving(true)
    setError(null)
    try {
      const res = await apiPut<SeriesValueRules>(rulesPath, { rules: nextRules })
      if (genRef.current !== reqGen) return
      setData(res)
      setDrafts(res.rules)
      onChanged()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (genRef.current === reqGen) setSaving(false)
    }
  }

  const sampleKey = (sample: UnreadCellSample) => `${sample.block_id}:${sample.r}:${sample.c}`

  const saveManual = async (sample: UnreadCellSample, rawText: string) => {
    const key = sampleKey(sample)
    const val = (manualInputs[key] ?? '').trim()
    if (!val) return
    const reqGen = genRef.current
    setManualBusy((prev) => ({ ...prev, [key]: true }))
    setError(null)
    try {
      await apiPut(`/projects/${projectId}/blocks/${sample.block_id}/cell-values`, {
        r: sample.r,
        c: sample.c,
        value: val,
        text_at_decision: rawText,
      })
      if (genRef.current !== reqGen) return
      setManualSaved((prev) => ({ ...prev, [key]: true }))
      const refreshed = await apiGet<SeriesValueRules>(rulesPath)
      if (genRef.current !== reqGen) return
      setData(refreshed)
      onChanged()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (genRef.current === reqGen) {
        setManualBusy((prev) => ({ ...prev, [key]: false }))
      }
    }
  }

  const typeOptions = [
    { value: '', label: t('valueRules.typeNone') },
    { value: 'text', label: t('valueRules.typeText') },
    { value: 'number', label: t('valueRules.typeNumber') },
    { value: 'money', label: t('valueRules.typeMoney') },
    { value: 'quantity', label: t('valueRules.typeQuantity') },
    { value: 'date', label: t('valueRules.typeDate') },
  ]
  const nilOptions = [
    { value: '', label: t('valueRules.nilUnset') },
    { value: 'zero', label: t('valueRules.nilZero') },
    { value: 'missing', label: t('valueRules.nilMissing') },
  ]
  const sepOptions = [
    { value: 'comma', label: t('valueRules.sepComma') },
    { value: 'dot', label: t('valueRules.sepDot') },
    { value: 'auto', label: t('valueRules.sepAuto') },
  ]
  const moneyUnitOptions = [
    { value: 'gbp', label: t('valueRules.unitGbp') },
    { value: 's', label: t('valueRules.unitShilling') },
    { value: 'd', label: t('valueRules.unitPenny') },
  ]
  const qtyUnitOptions = [
    { value: '', label: t('valueRules.unitUnset') },
    { value: 'cwt', label: t('valueRules.unitCwt') },
    { value: 'lb', label: t('valueRules.unitLb') },
    { value: 'qr', label: t('valueRules.unitQr') },
    { value: 'ton', label: t('valueRules.unitTon') },
  ]
  const yearOptions = [
    { value: 'none', label: t('valueRules.yearNone') },
    { value: 'issue_date', label: t('valueRules.yearIssueDate') },
  ]

  return (
    <div className="space-y-4">
      <p className="max-w-[75ch] text-[12px] text-[color:var(--color-ink-2)]">
        {t('valueRules.intro')}
      </p>
      {error != null && (
        <ErrorNotice error={error} onRetry={() => setRetry((n) => n + 1)} retrying={loading} />
      )}
      {loading && !data ? (
        <SkeletonLines lines={3} label={t('valueRules.loading')} />
      ) : (
        data && (
          <>
            {!canEdit && (
              <p className="text-[12px] text-[color:var(--color-ink-3)]">
                {t('valueRules.readOnlyHint')}
              </p>
            )}
            <div className="overflow-x-auto border border-[color:var(--color-rule)]">
              <table className="w-full border-collapse text-left text-[12px]">
                <thead className="bg-[color:var(--color-fill)]">
                  <tr>
                    <th className="border-b border-[color:var(--color-rule)] px-2 py-1.5 font-semibold">
                      {t('valueRules.colColumn')}
                    </th>
                    <th className="border-b border-[color:var(--color-rule)] px-2 py-1.5 font-semibold">
                      {t('valueRules.colType')}
                    </th>
                    <th className="border-b border-[color:var(--color-rule)] px-2 py-1.5 font-semibold">
                      {t('valueRules.colNil')}
                    </th>
                    <th className="border-b border-[color:var(--color-rule)] px-2 py-1.5 font-semibold">
                      {t('valueRules.colExtra')}
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {data.columns.map((col) => {
                    const rule = drafts[col] ?? null
                    const suggestion = data.suggestions[col]
                    return (
                      <tr
                        key={col}
                        className="border-b border-[color:var(--color-rule)] last:border-b-0"
                      >
                        <td className="align-top px-2 py-2 font-medium">
                          <div>{col}</div>
                          {suggestion && rule?.type !== suggestion && (
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                              <Badge tone="neutral">
                                {t('valueRules.suggestionLabel', { type: typeLabel(suggestion) })}
                              </Badge>
                              {canEdit && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={saving}
                                  onClick={() => updateDraft(col, blankRule(suggestion))}
                                >
                                  {t('valueRules.applySuggestion')}
                                </button>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="align-top px-2 py-2 min-w-[10rem]">
                          <Select
                            value={rule?.type ?? ''}
                            options={typeOptions}
                            disabled={!canEdit || saving}
                            ariaLabel={`${col}: ${t('valueRules.colType')}`}
                            onChange={(next) =>
                              updateDraft(col, next ? blankRule(next as ValueRuleType) : null)
                            }
                            className="fld text-[12px]"
                          />
                        </td>
                        <td className="align-top px-2 py-2 min-w-[10rem]">
                          {rule && (
                            <Select
                              value={rule.nil_meaning ?? ''}
                              options={nilOptions}
                              disabled={!canEdit || saving}
                              ariaLabel={`${col}: ${t('valueRules.colNil')}`}
                              onChange={(next) =>
                                updateDraft(col, {
                                  ...rule,
                                  nil_meaning: (next || null) as NilMeaning | null,
                                })
                              }
                              className="fld text-[12px]"
                            />
                          )}
                        </td>
                        <td className="align-top px-2 py-2">
                          {rule && (
                            <div className="flex flex-wrap items-end gap-3">
                              {(rule.type === 'number' ||
                                rule.type === 'money' ||
                                rule.type === 'quantity') && (
                                <Field label={t('valueRules.sepLabel')}>
                                  <Select
                                    value={rule.thousands_sep}
                                    options={sepOptions}
                                    disabled={!canEdit || saving}
                                    onChange={(next) =>
                                      updateDraft(col, {
                                        ...rule,
                                        thousands_sep: next as ThousandsSep,
                                      })
                                    }
                                    className="fld !w-auto text-[12px]"
                                  />
                                </Field>
                              )}
                              {rule.type === 'money' && (
                                <Field label={t('valueRules.unitLabel')}>
                                  <Select
                                    value={rule.unit ?? 'gbp'}
                                    options={moneyUnitOptions}
                                    disabled={!canEdit || saving}
                                    onChange={(next) =>
                                      updateDraft(col, { ...rule, unit: next || 'gbp' })
                                    }
                                    className="fld !w-auto text-[12px]"
                                  />
                                </Field>
                              )}
                              {rule.type === 'quantity' && (
                                <Field label={t('valueRules.unitLabel')}>
                                  <Select
                                    value={rule.unit ?? ''}
                                    options={qtyUnitOptions}
                                    disabled={!canEdit || saving}
                                    onChange={(next) =>
                                      updateDraft(col, { ...rule, unit: next || null })
                                    }
                                    className="fld !w-auto text-[12px]"
                                  />
                                </Field>
                              )}
                              {rule.type === 'date' && (
                                <Field label={t('valueRules.yearLabel')}>
                                  <Select
                                    value={rule.date_year_source}
                                    options={yearOptions}
                                    disabled={!canEdit || saving}
                                    onChange={(next) =>
                                      updateDraft(col, {
                                        ...rule,
                                        date_year_source: next as DateYearSource,
                                      })
                                    }
                                    className="fld !w-auto text-[12px]"
                                  />
                                </Field>
                              )}
                              <label className="flex items-center gap-1.5 text-[12px] pb-1">
                                <input
                                  type="checkbox"
                                  checked={rule.ditto}
                                  disabled={!canEdit || saving}
                                  onChange={(e) =>
                                    updateDraft(col, {
                                      ...rule,
                                      ditto: e.target.checked,
                                      ditto_across_continuations: e.target.checked
                                        ? rule.ditto_across_continuations
                                        : false,
                                    })
                                  }
                                />
                                {t('valueRules.dittoLabel')}
                              </label>
                              {rule.ditto && (
                                <label className="flex items-center gap-1.5 text-[12px] pb-1">
                                  <input
                                    type="checkbox"
                                    checked={rule.ditto_across_continuations}
                                    disabled={!canEdit || saving}
                                    onChange={(e) =>
                                      updateDraft(col, {
                                        ...rule,
                                        ditto_across_continuations: e.target.checked,
                                      })
                                    }
                                  />
                                  {t('valueRules.dittoContinuationsLabel')}
                                </label>
                              )}
                            </div>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            {canEdit && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={saving}
                  onClick={() => void saveRules(drafts)}
                >
                  {saving ? t('valueRules.saving') : t('valueRules.save')}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={
                    saving ||
                    (Object.keys(drafts).length === 0 && Object.keys(data.rules).length === 0)
                  }
                  onClick={() => void saveRules({})}
                >
                  {t('valueRules.clear')}
                </button>
              </div>
            )}

            {Object.keys(data.rules).length > 0 && (
              <div className="border-t border-[color:var(--color-rule)] pt-3">
                <h3 className="lbl mb-2">
                  {t('valueRules.unreadHeading', { count: data.unread_total })}
                </h3>
                {data.unread.length === 0 ? (
                  <p className="text-[12px] text-[color:var(--color-ink-2)]">
                    {t('valueRules.unreadEmpty')}
                  </p>
                ) : (
                  <ul className="space-y-3">
                    {data.unread.map((group) => (
                      <li
                        key={group.text}
                        className="rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-2.5 text-[12px]"
                      >
                        <div className="mb-1.5 flex flex-wrap items-center gap-2">
                          <code className="mono rounded bg-[color:var(--color-fill)] px-1.5 py-0.5 font-semibold">
                            {group.text || '∅'}
                          </code>
                          <Badge tone="warn">{tn('valueRules.unreadCount', group.count)}</Badge>
                          <span className="text-[color:var(--color-ink-3)]">
                            {group.columns.join(', ')}
                          </span>
                        </div>
                        <ul className="space-y-1.5">
                          {group.samples.map((sample) => {
                            const key = sampleKey(sample)
                            const busy = Boolean(manualBusy[key])
                            const saved = Boolean(manualSaved[key])
                            return (
                              <li key={key} className="flex flex-wrap items-center gap-2">
                                {sample.page_id != null && (
                                  <Link
                                    className="text-[color:var(--color-sig-text)] underline"
                                    to={projectPath(projectId, 'studio', {
                                      page: sample.page_id,
                                      block: sample.block_id,
                                    })}
                                  >
                                    {t('valueRules.openInStudio')}
                                  </Link>
                                )}
                                <span className="text-[color:var(--color-ink-2)]">
                                  #{sample.block_id} · r{sample.table_row} · {sample.column}
                                </span>
                                {sample.stale_manual && (
                                  <Badge tone="warn">{t('valueRules.unreadStale')}</Badge>
                                )}
                                {canEdit && (
                                  <div className="flex items-center gap-1.5">
                                    <input
                                      type="text"
                                      className="fld !w-32 text-[12px]"
                                      placeholder={t('valueRules.manualPlaceholder')}
                                      aria-label={`${t('valueRules.manualPlaceholder')} ${group.text}`}
                                      value={manualInputs[key] ?? ''}
                                      disabled={busy}
                                      onChange={(e) =>
                                        setManualInputs((prev) => ({
                                          ...prev,
                                          [key]: e.target.value,
                                        }))
                                      }
                                    />
                                    <button
                                      type="button"
                                      className="btn btn-sm"
                                      disabled={busy || !(manualInputs[key] ?? '').trim()}
                                      onClick={() => void saveManual(sample, group.text)}
                                    >
                                      {busy
                                        ? t('valueRules.manualSaving')
                                        : saved
                                          ? t('valueRules.manualSaved')
                                          : t('valueRules.manualSave')}
                                    </button>
                                  </div>
                                )}
                              </li>
                            )
                          })}
                        </ul>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </>
        )
      )}
    </div>
  )
}
