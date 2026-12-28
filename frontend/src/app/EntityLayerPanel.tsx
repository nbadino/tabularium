/** Collapsible Entity Layer panel: column kinds, project entities, and explicit mention linking. */
import { useEffect, useRef, useState } from 'react'
import { tn, useI18n } from '../i18n'
import { apiDelete, apiGet, apiPost, apiPut } from '../lib/api'
import type {
  EntityAuthority,
  EntityKind,
  EntityMentionStatus,
  EntityMentionSummary,
  Project,
  ProjectEntity,
  SeriesEntities,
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
  refreshKey?: number
  onChanged: () => void
}

export default function EntityLayerPanel({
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
      <Collapsible tab={t('entityLayer.title')} quiet defaultOpen={defaultOpen}>
        <EntityLayerBody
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

function EntityLayerBody({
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
  const [data, setData] = useState<SeriesEntities | null>(null)
  const [draftCols, setDraftCols] = useState<Record<string, EntityKind>>({})
  const [canEdit, setCanEdit] = useState<boolean>(canEditOverride ?? false)
  const [loading, setLoading] = useState(true)
  const [savingCols, setSavingCols] = useState(false)
  const [retry, setRetry] = useState(0)
  const [error, setError] = useState<unknown>(null)

  // New entity form state
  const [newName, setNewName] = useState('')
  const [newKind, setNewKind] = useState<EntityKind>('place')
  const [newAuthority, setNewAuthority] = useState<string>('')
  const [newExternalId, setNewExternalId] = useState('')
  const [newNotes, setNewNotes] = useState('')
  const [creatingEntity, setCreatingEntity] = useState(false)
  const [pendingDeleteId, setPendingDeleteId] = useState<number | null>(null)
  const [deletingId, setDeletingId] = useState<number | null>(null)

  // Mention review state
  const [pickByMention, setPickByMention] = useState<Record<string, string>>({})
  const [createKey, setCreateKey] = useState<string | null>(null)
  const [createName, setCreateName] = useState('')
  const [mentionBusy, setMentionBusy] = useState<Record<string, boolean>>({})

  const query = `verified_only=${verifiedOnly}&continuations=${continuations}`
  const basePath = `/projects/${projectId}/table-series/${seriesId}/entities`
  const loadPath = `${basePath}?${query}`
  const scopeKey = `${projectId}:${loadPath}`
  const genRef = useRef(0)
  const loadGenRef = useRef(0)
  const scopeIdRef = useRef(0)
  const mountedRef = useRef(true)
  const prevScopeRef = useRef<string | null>(null)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    genRef.current += 1
    loadGenRef.current += 1
    const reqGen = genRef.current
    const reqLoadGen = loadGenRef.current
    const scopeChanged = prevScopeRef.current !== scopeKey
    prevScopeRef.current = scopeKey
    if (scopeChanged) {
      scopeIdRef.current += 1
      setData(null)
      setDraftCols({})
      setSavingCols(false)
      setCreatingEntity(false)
      setPendingDeleteId(null)
      setDeletingId(null)
      setCreateKey(null)
      setCreateName('')
      setPickByMention({})
      setMentionBusy({})
    }
    setLoading(true)
    setError(null)
    const dataPromise = apiGet<SeriesEntities>(loadPath)
    const accessPromise =
      canEditOverride !== undefined
        ? Promise.resolve<boolean>(canEditOverride)
        : apiGet<Project>(`/projects/${projectId}`).then(
            (project) => projectAccess(project, auth)?.can_edit === true,
          )
    Promise.all([dataPromise, accessPromise])
      .then(([res, editable]) => {
        if (genRef.current !== reqGen) return
        setData(res)
        setDraftCols(res.entity_columns)
        setCanEdit(editable)
      })
      .catch((e) => {
        if (genRef.current === reqGen) setError(e)
      })
      .finally(() => {
        if (loadGenRef.current === reqLoadGen) setLoading(false)
      })
    return () => {
      genRef.current += 1
      loadGenRef.current += 1
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, loadPath, scopeKey, canEditOverride, retry, refreshKey])

  const kindLabel = (value: EntityKind | string) => {
    if (value === 'place') return t('entityLayer.kindPlace')
    if (value === 'person') return t('entityLayer.kindPerson')
    if (value === 'vessel') return t('entityLayer.kindVessel')
    if (value === 'organization') return t('entityLayer.kindOrganization')
    if (value === 'commodity') return t('entityLayer.kindCommodity')
    return t('entityLayer.kindOther')
  }

  const statusBadge = (status: EntityMentionStatus) => {
    if (status === 'confirmed')
      return { tone: 'ok' as const, label: t('entityLayer.statusConfirmed') }
    if (status === 'suggested')
      return { tone: 'warn' as const, label: t('entityLayer.statusSuggested') }
    if (status === 'rejected')
      return { tone: 'neutral' as const, label: t('entityLayer.statusRejected') }
    return { tone: 'neutral' as const, label: t('entityLayer.statusUnresolved') }
  }

  const kindOptions = [
    { value: '', label: t('entityLayer.kindNone') },
    { value: 'place', label: t('entityLayer.kindPlace') },
    { value: 'person', label: t('entityLayer.kindPerson') },
    { value: 'vessel', label: t('entityLayer.kindVessel') },
    { value: 'organization', label: t('entityLayer.kindOrganization') },
    { value: 'commodity', label: t('entityLayer.kindCommodity') },
    { value: 'other', label: t('entityLayer.kindOther') },
  ]

  const entityKindOnlyOptions = kindOptions.slice(1)

  const authorityOptions = [
    { value: '', label: t('entityLayer.authorityNone') },
    { value: 'wikidata', label: t('entityLayer.authorityWikidata') },
    { value: 'geonames', label: t('entityLayer.authorityGeonames') },
    { value: 'viaf', label: t('entityLayer.authorityViaf') },
    { value: 'custom', label: t('entityLayer.authorityCustom') },
  ]

  const updateDraftCol = (col: string, next: string) => {
    setDraftCols((prev) => {
      const copy = { ...prev }
      if (!next) delete copy[col]
      else copy[col] = next as EntityKind
      return copy
    })
  }

  const saveColumns = async (nextCols: Record<string, EntityKind>) => {
    const reqScope = scopeIdRef.current
    const reqGen = ++genRef.current
    setSavingCols(true)
    setError(null)
    try {
      const res = await apiPut<SeriesEntities>(`${basePath}/columns?${query}`, {
        columns: nextCols,
      })
      if (genRef.current !== reqGen) return
      setData(res)
      setDraftCols(res.entity_columns)
      onChanged()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (mountedRef.current && scopeIdRef.current === reqScope) setSavingCols(false)
    }
  }

  const addEntity = async () => {
    const trimmed = newName.trim()
    if (!trimmed) return
    const reqScope = scopeIdRef.current
    const reqGen = ++genRef.current
    setCreatingEntity(true)
    setError(null)
    try {
      await apiPost<ProjectEntity>(`/projects/${projectId}/entities`, {
        kind: newKind,
        canonical_name: trimmed,
        authority: (newAuthority || null) as EntityAuthority | null,
        external_id: newExternalId.trim() || null,
        notes: newNotes.trim() || null,
      })
      if (genRef.current !== reqGen) return
      setNewName('')
      setNewAuthority('')
      setNewExternalId('')
      setNewNotes('')
      const refreshed = await apiGet<SeriesEntities>(loadPath)
      if (genRef.current !== reqGen) return
      setData(refreshed)
      setDraftCols(refreshed.entity_columns)
      onChanged()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (mountedRef.current && scopeIdRef.current === reqScope) setCreatingEntity(false)
    }
  }

  const confirmDeleteEntity = async (entityId: number) => {
    const reqScope = scopeIdRef.current
    const reqGen = ++genRef.current
    setDeletingId(entityId)
    setError(null)
    try {
      await apiDelete(`/projects/${projectId}/entities/${entityId}`)
      if (!mountedRef.current || scopeIdRef.current !== reqScope) return
      const deletedValue = String(entityId)
      setPickByMention((prev) => {
        let changed = false
        const next: Record<string, string> = {}
        for (const [k, v] of Object.entries(prev)) {
          if (v === deletedValue) {
            changed = true
          } else {
            next[k] = v
          }
        }
        return changed ? next : prev
      })
      if (genRef.current !== reqGen) return
      setPendingDeleteId((prev) => (prev === entityId ? null : prev))
      const refreshed = await apiGet<SeriesEntities>(loadPath)
      if (genRef.current !== reqGen) return
      setData(refreshed)
      setDraftCols(refreshed.entity_columns)
      onChanged()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (mountedRef.current && scopeIdRef.current === reqScope) {
        setDeletingId((prev) => (prev === entityId ? null : prev))
      }
    }
  }

  const mentionKey = (m: EntityMentionSummary) => `${m.column_name}::${m.mention_norm}`

  const decideMention = async (
    mention: EntityMentionSummary,
    action: 'confirm' | 'reject' | 'clear',
    entityId?: number,
  ) => {
    const key = mentionKey(mention)
    const reqScope = scopeIdRef.current
    const reqGen = ++genRef.current
    setMentionBusy((prev) => ({ ...prev, [key]: true }))
    setError(null)
    try {
      const res = await apiPut<SeriesEntities>(`${basePath}/confirm?${query}`, {
        column_name: mention.column_name,
        mention_raw: mention.mention_raw,
        action,
        entity_id: action === 'confirm' ? (entityId ?? null) : null,
      })
      if (genRef.current !== reqGen) return
      setData(res)
      setDraftCols(res.entity_columns)
      if (createKey === key) {
        setCreateKey(null)
        setCreateName('')
      }
      onChanged()
    } catch (e) {
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (mountedRef.current && scopeIdRef.current === reqScope) {
        setMentionBusy((prev) => ({ ...prev, [key]: false }))
      }
    }
  }

  const createAndConfirm = async (mention: EntityMentionSummary) => {
    const key = mentionKey(mention)
    const name = createName.trim() || mention.mention_raw.trim()
    if (!name) return
    const reqScope = scopeIdRef.current
    const reqGen = ++genRef.current
    setMentionBusy((prev) => ({ ...prev, [key]: true }))
    setError(null)
    let created: ProjectEntity | null = null
    try {
      created = await apiPost<ProjectEntity>(`/projects/${projectId}/entities`, {
        kind: mention.kind,
        canonical_name: name,
      })
      if (genRef.current !== reqGen) return
      const res = await apiPut<SeriesEntities>(`${basePath}/confirm?${query}`, {
        column_name: mention.column_name,
        mention_raw: mention.mention_raw,
        action: 'confirm',
        entity_id: created.id,
      })
      if (genRef.current !== reqGen) return
      setData(res)
      setDraftCols(res.entity_columns)
      setCreateKey(null)
      setCreateName('')
      onChanged()
    } catch (e) {
      if (created && genRef.current === reqGen) {
        try {
          const refreshed = await apiGet<SeriesEntities>(loadPath)
          if (genRef.current === reqGen) {
            setData(refreshed)
            setDraftCols(refreshed.entity_columns)
          }
        } catch {
          // Keep the original confirm error visible if the refresh also fails.
        }
      }
      if (genRef.current === reqGen) setError(e)
    } finally {
      if (mountedRef.current && scopeIdRef.current === reqScope) {
        setMentionBusy((prev) => ({ ...prev, [key]: false }))
      }
    }
  }

  return (
    <div className="space-y-4">
      <p className="max-w-[75ch] text-[12px] text-[color:var(--color-ink-2)]">
        {t('entityLayer.intro')}
      </p>
      {error != null && (
        <ErrorNotice error={error} onRetry={() => setRetry((n) => n + 1)} retrying={loading} />
      )}
      {loading && !data ? (
        <SkeletonLines lines={3} label={t('entityLayer.loading')} />
      ) : (
        data && (
          <>
            {!canEdit && (
              <p className="text-[12px] text-[color:var(--color-ink-3)]">
                {t('entityLayer.readOnlyHint')}
              </p>
            )}

            <div>
              <h3 className="lbl mb-2">{t('entityLayer.columnsHeading')}</h3>
              <div className="overflow-x-auto border border-[color:var(--color-rule)]">
                <table className="w-full border-collapse text-left text-[12px]">
                  <thead className="bg-[color:var(--color-fill)]">
                    <tr>
                      <th className="border-b border-[color:var(--color-rule)] px-2 py-1.5 font-semibold">
                        {t('entityLayer.colColumn')}
                      </th>
                      <th className="border-b border-[color:var(--color-rule)] px-2 py-1.5 font-semibold">
                        {t('entityLayer.colKind')}
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.columns.map((col) => (
                      <tr
                        key={col}
                        className="border-b border-[color:var(--color-rule)] last:border-b-0"
                      >
                        <td className="px-2 py-2 font-medium">{col}</td>
                        <td className="px-2 py-2 min-w-[12rem]">
                          <Select
                            value={draftCols[col] ?? ''}
                            options={kindOptions}
                            disabled={!canEdit || savingCols}
                            ariaLabel={`${col}: ${t('entityLayer.colKind')}`}
                            onChange={(next) => updateDraftCol(col, next)}
                            className="fld text-[12px]"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {canEdit && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={savingCols}
                    onClick={() => void saveColumns(draftCols)}
                  >
                    {savingCols ? t('entityLayer.saving') : t('entityLayer.saveColumns')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={
                      savingCols ||
                      (Object.keys(draftCols).length === 0 &&
                        Object.keys(data.entity_columns).length === 0)
                    }
                    onClick={() => void saveColumns({})}
                  >
                    {t('entityLayer.clearColumns')}
                  </button>
                </div>
              )}
            </div>

            <div className="border-t border-[color:var(--color-rule)] pt-3">
              <h3 className="lbl mb-2">
                {t('entityLayer.entitiesHeading', { count: data.entities.length })}
              </h3>
              {data.entities.length === 0 ? (
                <p className="mb-2 text-[12px] text-[color:var(--color-ink-2)]">
                  {t('entityLayer.entitiesEmpty')}
                </p>
              ) : (
                <ul className="mb-3 space-y-1.5">
                  {data.entities.map((entity) => (
                    <li
                      key={entity.id}
                      className="flex flex-wrap items-center gap-2 rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-2.5 py-1.5 text-[12px]"
                    >
                      <span className="font-semibold">{entity.canonical_name}</span>
                      <Badge tone="neutral">{kindLabel(entity.kind)}</Badge>
                      <code className="mono rounded bg-[color:var(--color-fill)] px-1.5 py-0.5 text-[11px] text-[color:var(--color-sig-text)]">
                        {entity.entity_ref}
                      </code>
                      {entity.notes && (
                        <span className="text-[color:var(--color-ink-3)]">{entity.notes}</span>
                      )}
                      {canEdit && (
                        <span className="ml-auto flex items-center gap-1.5">
                          {pendingDeleteId === entity.id ? (
                            <>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={deletingId === entity.id}
                                onClick={() => void confirmDeleteEntity(entity.id)}
                              >
                                {t('entityLayer.confirmDelete')}
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm"
                                disabled={deletingId === entity.id}
                                onClick={() => setPendingDeleteId(null)}
                              >
                                {t('entityLayer.cancel')}
                              </button>
                            </>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={deletingId != null}
                              onClick={() => setPendingDeleteId(entity.id)}
                            >
                              {t('entityLayer.deleteEntity')}
                            </button>
                          )}
                        </span>
                      )}
                    </li>
                  ))}
                </ul>
              )}

              {canEdit && (
                <div className="flex flex-wrap items-end gap-2">
                  <Field label={t('entityLayer.namePlaceholder')}>
                    <input
                      type="text"
                      className="fld !w-44 text-[12px]"
                      placeholder={t('entityLayer.namePlaceholder')}
                      aria-label={t('entityLayer.namePlaceholder')}
                      value={newName}
                      disabled={creatingEntity}
                      onChange={(e) => setNewName(e.target.value)}
                    />
                  </Field>
                  <Field label={t('entityLayer.colKind')}>
                    <Select
                      value={newKind}
                      options={entityKindOnlyOptions}
                      disabled={creatingEntity}
                      ariaLabel={t('entityLayer.colKind')}
                      onChange={(next) => setNewKind((next || 'place') as EntityKind)}
                      className="fld !w-auto text-[12px]"
                    />
                  </Field>
                  <Field label={t('entityLayer.authorityNone')}>
                    <Select
                      value={newAuthority}
                      options={authorityOptions}
                      disabled={creatingEntity}
                      ariaLabel={t('entityLayer.authorityNone')}
                      onChange={(next) => setNewAuthority(next)}
                      className="fld !w-auto text-[12px]"
                    />
                  </Field>
                  <Field label={t('entityLayer.externalIdPlaceholder')}>
                    <input
                      type="text"
                      className="fld !w-40 text-[12px]"
                      placeholder={t('entityLayer.externalIdPlaceholder')}
                      aria-label={t('entityLayer.externalIdPlaceholder')}
                      value={newExternalId}
                      disabled={creatingEntity}
                      onChange={(e) => setNewExternalId(e.target.value)}
                    />
                  </Field>
                  <Field label={t('entityLayer.notesPlaceholder')}>
                    <input
                      type="text"
                      className="fld !w-44 text-[12px]"
                      placeholder={t('entityLayer.notesPlaceholder')}
                      aria-label={t('entityLayer.notesPlaceholder')}
                      value={newNotes}
                      disabled={creatingEntity}
                      onChange={(e) => setNewNotes(e.target.value)}
                    />
                  </Field>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={creatingEntity || !newName.trim()}
                    onClick={() => void addEntity()}
                  >
                    {creatingEntity ? t('entityLayer.saving') : t('entityLayer.addEntity')}
                  </button>
                </div>
              )}
            </div>

            {Object.keys(data.entity_columns).length > 0 && (
              <div className="border-t border-[color:var(--color-rule)] pt-3">
                <h3 className="lbl mb-2">
                  {t('entityLayer.mentionsHeading', {
                    confirmed: data.confirmed_count,
                    pending: data.pending_count,
                  })}
                </h3>
                {data.mentions.length === 0 ? (
                  <p className="text-[12px] text-[color:var(--color-ink-2)]">
                    {t('entityLayer.mentionsEmpty')}
                  </p>
                ) : (
                  <ul className="space-y-2.5">
                    {data.mentions.map((mention) => {
                      const key = mentionKey(mention)
                      const busy = Boolean(mentionBusy[key])
                      const badge = statusBadge(mention.status)
                      const topCandidate = mention.candidates[0] ?? null
                      const entityOptions = [
                        { value: '', label: t('entityLayer.pickEntityPlaceholder') },
                        ...data.entities
                          .slice()
                          .sort((a, b) => {
                            const aMatch = a.kind === mention.kind ? 0 : 1
                            const bMatch = b.kind === mention.kind ? 0 : 1
                            if (aMatch !== bMatch) return aMatch - bMatch
                            return a.canonical_name.localeCompare(b.canonical_name)
                          })
                          .map((ent) => ({
                            value: String(ent.id),
                            label: `${ent.canonical_name} (${ent.entity_ref})`,
                          })),
                      ]
                      const pickedId = pickByMention[key] ?? ''
                      return (
                        <li
                          key={key}
                          className="rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-2.5 text-[12px]"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <code className="mono rounded bg-[color:var(--color-fill)] px-1.5 py-0.5 font-semibold">
                              {mention.mention_raw}
                            </code>
                            <Badge tone="neutral">
                              {tn('entityLayer.mentionCount', mention.count)}
                            </Badge>
                            <Badge tone={badge.tone}>{badge.label}</Badge>
                            <span className="text-[color:var(--color-ink-3)]">
                              {mention.column_name} · {kindLabel(mention.kind)}
                            </span>
                            {mention.status === 'confirmed' && mention.canonical_name && (
                              <span className="font-medium text-[color:var(--color-sig-text)]">
                                → {mention.canonical_name} ({mention.entity_ref})
                              </span>
                            )}
                          </div>
                          {canEdit && (
                            <div className="mt-2 flex flex-wrap items-center gap-2">
                              {mention.status === 'suggested' && topCandidate && (
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={busy}
                                  onClick={() =>
                                    void decideMention(mention, 'confirm', topCandidate.entity_id)
                                  }
                                >
                                  {t('entityLayer.confirmSuggestion', {
                                    name: topCandidate.canonical_name,
                                    score: Math.round(topCandidate.score * 100),
                                  })}
                                </button>
                              )}
                              {data.entities.length > 0 && (
                                <div className="flex items-center gap-1.5">
                                  <Select
                                    value={pickedId}
                                    options={entityOptions}
                                    disabled={busy}
                                    ariaLabel={`${mention.mention_raw}: ${t('entityLayer.pickEntityPlaceholder')}`}
                                    onChange={(next) =>
                                      setPickByMention((prev) => ({ ...prev, [key]: next }))
                                    }
                                    className="fld !w-auto min-w-[11rem] text-[12px]"
                                  />
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    disabled={busy || !pickedId}
                                    onClick={() =>
                                      void decideMention(mention, 'confirm', Number(pickedId))
                                    }
                                  >
                                    {t('entityLayer.confirm')}
                                  </button>
                                </div>
                              )}
                              {createKey === key ? (
                                <div className="flex items-center gap-1.5">
                                  <input
                                    type="text"
                                    className="fld !w-40 text-[12px]"
                                    placeholder={t('entityLayer.namePlaceholder')}
                                    aria-label={`${mention.mention_raw}: ${t('entityLayer.namePlaceholder')}`}
                                    value={createName}
                                    disabled={busy}
                                    onChange={(e) => setCreateName(e.target.value)}
                                  />
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    disabled={busy || !createName.trim()}
                                    onClick={() => void createAndConfirm(mention)}
                                  >
                                    {t('entityLayer.confirm')}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn btn-sm"
                                    disabled={busy}
                                    onClick={() => {
                                      setCreateKey(null)
                                      setCreateName('')
                                    }}
                                  >
                                    {t('entityLayer.cancel')}
                                  </button>
                                </div>
                              ) : (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={busy}
                                  onClick={() => {
                                    setCreateKey(key)
                                    setCreateName(mention.mention_raw)
                                  }}
                                >
                                  {t('entityLayer.createAndConfirm')}
                                </button>
                              )}
                              {mention.status !== 'rejected' && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={busy}
                                  onClick={() => void decideMention(mention, 'reject')}
                                >
                                  {t('entityLayer.reject')}
                                </button>
                              )}
                              {(mention.status === 'confirmed' ||
                                mention.status === 'rejected') && (
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  disabled={busy}
                                  onClick={() => void decideMention(mention, 'clear')}
                                >
                                  {t('entityLayer.clear')}
                                </button>
                              )}
                            </div>
                          )}
                        </li>
                      )
                    })}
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
