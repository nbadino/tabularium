/**
 * Advanced settings of a project: the methodological tools a research project
 * may need (study protocol, pilot sample), the project's region classes,
 * transcription rules and table schema, and the activity log. They used to sit
 * on the Pages tab; here they are one click away instead of in the way.
 */
import { useEffect, useState } from 'react'
import { useParams } from 'react-router'
import { ActivityFeed, type ProjectActivity } from '../app/ActivityFeed'
import { useAuth } from '../app/auth'
import { useInference } from '../app/inference'
import { useLiveAnnounce } from '../app/LiveAnnouncer'
import { projectAccess } from '../app/projectAccess'
import { projectPath } from '../app/projectPaths'
import { ErrorNotice, Field, Module, Notice, PageHeader, PageSkeleton, Select } from '../app/ui'
import { GuardedLink, useUnsavedChanges } from '../app/unsavedChanges'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost, apiPut } from '../lib/api'
import type { LabelDef, PageItem, Project } from '../lib/types'
import BibliographicMetadataEditor, {
  normalizeProjectMetadata,
  type ProjectMetadata,
} from '../studio/components/BibliographicMetadataEditor'
import ConventionsChecklist from '../studio/components/ConventionsChecklist'
import LabelsEditor from '../studio/components/LabelsEditor'
import TableGuardToggle from '../studio/components/TableGuardToggle'
import TableHintEditor from '../studio/components/TableHintEditor'

type StudyProtocol = {
  corpus_scope: string
  time_start: string | null
  time_end: string | null
  objective: string
  domain_profile: string
  model_adapter: string
  gold_pages: number[]
  version: number
  updated_at: string
}

export default function ProjectAdvancedPage() {
  const { t } = useI18n()
  const announce = useLiveAnnounce()
  const { id } = useParams()
  const projectId = Number(id)
  const auth = useAuth()
  const inference = useInference()
  const [project, setProject] = useState<Project | null>(null)
  const [loading, setLoading] = useState(true)
  const [reloadKey, setReloadKey] = useState(0)
  const [pages, setPages] = useState<PageItem[]>([])
  const [labels, setLabels] = useState<LabelDef[] | null>(null)
  const [metadata, setMetadata] = useState<ProjectMetadata | null>(null)
  const [metadataBaseline, setMetadataBaseline] = useState<ProjectMetadata | null>(null)
  const [metadataBusy, setMetadataBusy] = useState(false)
  const [metadataSaved, setMetadataSaved] = useState(false)
  const [protocol, setProtocol] = useState<StudyProtocol | null>(null)
  const [protocolBaseline, setProtocolBaseline] = useState<StudyProtocol | null>(null)
  const [protocolBusy, setProtocolBusy] = useState(false)
  const [pilot, setPilot] = useState<{
    pages: Array<{ id: number; rel_path: string }>
    target: number
  } | null>(null)
  const [pilotBusy, setPilotBusy] = useState(false)
  const [pilotSaved, setPilotSaved] = useState(false)
  const [domainProfiles, setDomainProfiles] = useState<Array<{ id: string; name: string }>>([])
  const [modelAdapters, setModelAdapters] = useState<
    Array<{ adapter_id: string; display_name: string }>
  >([])
  const [activity, setActivity] = useState<ProjectActivity[]>([])
  const [error, setError] = useState<unknown>(null)
  const canEdit = project ? projectAccess(project, auth)?.can_edit === true : false

  useEffect(() => {
    let alive = true
    const controller = new AbortController()
    const isAbort = (e: unknown) =>
      controller.signal.aborted || (e instanceof Error && e.name === 'AbortError')
    setProject(null)
    setPages([])
    setLabels(null)
    setMetadata(null)
    setMetadataBaseline(null)
    setMetadataSaved(false)
    setProtocol(null)
    setProtocolBaseline(null)
    setPilot(null)
    setPilotSaved(false)
    setActivity([])
    setLoading(true)
    setError(null)
    apiGet<Project>(`/projects/${projectId}`, { signal: controller.signal })
      .then((p) => {
        if (alive && !controller.signal.aborted) setProject(p)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setError(e)
      })
      .finally(() => {
        if (alive && !controller.signal.aborted) setLoading(false)
      })
    apiGet<{ items: PageItem[] }>(`/projects/${projectId}/pages`, { signal: controller.signal })
      .then((r) => {
        if (alive && !controller.signal.aborted) setPages(r.items)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setPages([])
      })
    apiGet<{ labels: LabelDef[] }>(`/projects/${projectId}/labels`, { signal: controller.signal })
      .then((r) => {
        if (alive && !controller.signal.aborted) setLabels(r.labels)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setLabels([])
      })
    apiGet<ProjectMetadata>(`/projects/${projectId}/metadata`, { signal: controller.signal })
      .then((m) => {
        if (alive && !controller.signal.aborted) {
          const normalized = normalizeProjectMetadata(m)
          setMetadata(normalized)
          setMetadataBaseline(normalized)
        }
      })
      .catch((e) => {
        if (alive && !isAbort(e)) {
          setMetadata(null)
          setMetadataBaseline(null)
        }
      })
    apiGet<StudyProtocol>(`/projects/${projectId}/study-protocol`, { signal: controller.signal })
      .then((p) => {
        if (alive && !controller.signal.aborted) {
          setProtocol(p)
          setProtocolBaseline(p)
        }
      })
      .catch((e) => {
        if (alive && !isAbort(e)) {
          setProtocol(null)
          setProtocolBaseline(null)
        }
      })
    apiGet<{ items: ProjectActivity[] }>(`/projects/${projectId}/activity`, {
      signal: controller.signal,
    })
      .then((r) => {
        if (alive && !controller.signal.aborted) setActivity(r.items)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setActivity([])
      })
    apiGet<{ items: Array<{ id: string; name: string }> }>('/system/domain-profiles', {
      signal: controller.signal,
    })
      .then((r) => {
        if (alive && !controller.signal.aborted) setDomainProfiles(r.items)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setDomainProfiles([])
      })
    apiGet<{ items: Array<{ adapter_id: string; display_name: string }> }>(
      '/system/model-adapters',
      { signal: controller.signal },
    )
      .then((r) => {
        if (alive && !controller.signal.aborted) setModelAdapters(r.items)
      })
      .catch((e) => {
        if (alive && !isAbort(e)) setModelAdapters([])
      })
    return () => {
      alive = false
      controller.abort()
    }
  }, [projectId, reloadKey])

  const metadataDirty =
    metadata != null &&
    metadataBaseline != null &&
    JSON.stringify(metadata) !== JSON.stringify(metadataBaseline)
  const protocolDirty =
    protocol != null &&
    protocolBaseline != null &&
    JSON.stringify(protocol) !== JSON.stringify(protocolBaseline)
  const pilotDirty = pilot != null && !pilotSaved
  useUnsavedChanges(metadataDirty || protocolDirty || pilotDirty)

  const saveMetadata = async () => {
    if (!metadata) return
    setMetadataBusy(true)
    setMetadataSaved(false)
    try {
      const saved = await apiPut<ProjectMetadata>(`/projects/${projectId}/metadata`, metadata)
      const normalized = normalizeProjectMetadata(saved)
      setMetadata(normalized)
      setMetadataBaseline(normalized)
      setMetadataSaved(true)
    } catch (e) {
      setError(e)
    } finally {
      setMetadataBusy(false)
    }
  }

  const saveProtocol = async () => {
    if (!protocol) return
    setProtocolBusy(true)
    try {
      const saved = await apiPut<StudyProtocol>(`/projects/${projectId}/study-protocol`, protocol)
      setProtocol(saved)
      setProtocolBaseline(saved)
    } catch (e) {
      setError(e)
    } finally {
      setProtocolBusy(false)
    }
  }

  const generatePilot = async () => {
    setPilotSaved(false)
    try {
      setPilot(
        await apiGet<{ pages: Array<{ id: number; rel_path: string }>; target: number }>(
          `/projects/${projectId}/pilot-sample?target=40&seed=42`,
        ),
      )
    } catch (e) {
      setError(e)
    }
  }

  const savePilot = async () => {
    if (!pilot) return
    setPilotBusy(true)
    setError(null)
    try {
      await apiPost(
        `/projects/${projectId}/pilot-sample/save`,
        pilot.pages.map((p) => p.id),
      )
      setPilotSaved(true)
      announce(t('project.pilotSaved'))
    } catch (e) {
      setError(e)
    } finally {
      setPilotBusy(false)
    }
  }

  if (!project && loading) return <PageSkeleton label={t('common.loading')} />

  return (
    <div className="p-3">
      <PageHeader
        title={t('project.advancedTitle')}
        aux={
          <GuardedLink to={projectPath(projectId)} className="btn btn-sm no-underline">
            ← {t('nav.pages')}
          </GuardedLink>
        }
      />
      {error != null && (
        <div className="mb-3">
          <ErrorNotice
            error={error}
            onRetry={!project ? () => setReloadKey((n) => n + 1) : undefined}
            retrying={loading}
            onDismiss={project ? () => setError(null) : undefined}
          />
        </div>
      )}

      <div className="space-y-6">
        {metadata && (
          <Module tab={t('project.metadata.tab')} quiet>
            <BibliographicMetadataEditor
              metadata={metadata}
              canEdit={canEdit}
              busy={metadataBusy}
              saved={metadataSaved}
              onChange={(next) => {
                setMetadata(next)
                setMetadataSaved(false)
              }}
              onSave={() => void saveMetadata()}
            />
          </Module>
        )}

        {labels && (
          <Module tab={t('labels.tab')} quiet>
            <LabelsEditor
              projectId={projectId}
              labels={labels}
              activeAdapterId={inference.adapterId}
              onSaved={setLabels}
            />
          </Module>
        )}

        {/* The checklist carries its own heading. */}
        <section>
          <ConventionsChecklist projectId={projectId} />
        </section>

        <Module tab={t('tableHint.tab')} quiet>
          <TableHintEditor projectId={projectId} />
          <TableGuardToggle projectId={projectId} />
        </Module>

        {protocol && (
          <Module
            tab={t('project.protocolTab', { version: protocol.version })}
            quiet
            aux={
              <span>
                {protocolBusy ? t('project.protocolSaving') : t('project.protocolVersioned')}
              </span>
            }
          >
            <fieldset disabled={!canEdit} className="grid min-w-0 gap-3 sm:grid-cols-2">
              <Field label={t('project.objective')}>
                <textarea
                  value={protocol.objective}
                  onChange={(e) =>
                    setProtocol((p) => (p ? { ...p, objective: e.target.value } : p))
                  }
                  className="fld min-h-16"
                  placeholder={t('project.objectivePlaceholder')}
                />
              </Field>
              <Field label={t('project.corpusScope')} hint={t('project.corpusScopeHint')}>
                <input
                  value={protocol.corpus_scope}
                  onChange={(e) =>
                    setProtocol((p) => (p ? { ...p, corpus_scope: e.target.value } : p))
                  }
                  className="fld"
                />
              </Field>
              <div className="grid grid-cols-2 gap-2">
                <Field label={t('project.from')}>
                  <input
                    type="date"
                    value={protocol.time_start ?? ''}
                    onChange={(e) =>
                      setProtocol((p) => (p ? { ...p, time_start: e.target.value || null } : p))
                    }
                    className="fld"
                  />
                </Field>
                <Field label={t('project.to')}>
                  <input
                    type="date"
                    value={protocol.time_end ?? ''}
                    onChange={(e) =>
                      setProtocol((p) => (p ? { ...p, time_end: e.target.value || null } : p))
                    }
                    className="fld"
                  />
                </Field>
              </div>
              <div className="grid items-start gap-2 sm:col-span-2 sm:grid-cols-2">
                <Field label={t('project.domainProfile')}>
                  <Select
                    value={protocol.domain_profile}
                    onChange={(v) => setProtocol((p) => (p ? { ...p, domain_profile: v } : p))}
                    ariaLabel={t('project.domainProfile')}
                    className="fld truncate"
                    options={(domainProfiles.some((d) => d.id === protocol.domain_profile) ||
                    !protocol.domain_profile
                      ? domainProfiles
                      : [
                          { id: protocol.domain_profile, name: protocol.domain_profile },
                          ...domainProfiles,
                        ]
                    ).map((d) => ({ value: d.id, label: d.name }))}
                  />
                </Field>
                <Field label={t('project.modelAdapterLabel')}>
                  <Select
                    value={protocol.model_adapter}
                    onChange={(v) => setProtocol((p) => (p ? { ...p, model_adapter: v } : p))}
                    ariaLabel={t('project.modelAdapterLabel')}
                    className="fld truncate"
                    options={(modelAdapters.some((a) => a.adapter_id === protocol.model_adapter) ||
                    !protocol.model_adapter
                      ? modelAdapters
                      : [
                          {
                            adapter_id: protocol.model_adapter,
                            display_name: protocol.model_adapter,
                          },
                          ...modelAdapters,
                        ]
                    ).map((a) => ({ value: a.adapter_id, label: a.display_name }))}
                  />
                </Field>
              </div>
              <div className="flex items-end sm:col-span-2">
                <button
                  type="button"
                  onClick={() => void saveProtocol()}
                  disabled={protocolBusy || !protocolDirty}
                  className="btn btn-sm btn-primary"
                >
                  {t('project.saveProtocol')}
                </button>
              </div>
            </fieldset>
          </Module>
        )}

        <Module tab={t('project.pilotTab')} quiet aux={<span>{t('project.pilotRange')}</span>}>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={!canEdit || pages.length < 30}
              onClick={() => void generatePilot()}
              className="btn btn-sm"
            >
              {t('project.generateSample')}
            </button>
            {pages.length < 30 && (
              <span className="text-[12px] text-[color:var(--color-ink-3)]">
                {t('project.pilotMinPages', { count: pages.length })}
              </span>
            )}
            {pilot && (
              <>
                <span className="mono text-[12px]">
                  {tn('project.pilotSelected', pilot.pages.length)}
                </span>
                <button
                  type="button"
                  disabled={!canEdit || pilotBusy}
                  onClick={() => void savePilot()}
                  className="btn btn-sm btn-primary"
                >
                  {pilotBusy ? t('common.saving') : t('project.saveToProtocol')}
                </button>
              </>
            )}
          </div>
          {pilotSaved && (
            <div className="mt-2">
              <Notice tone="ok">{t('project.pilotSaved')}</Notice>
            </div>
          )}
          {pilot && (
            <p className="mono mt-2 truncate text-[11px] text-[color:var(--color-ink-3)]">
              {pilot.pages
                .slice(0, 5)
                .map((p) => p.rel_path)
                .join(' · ')}
              {pilot.pages.length > 5 ? ' …' : ''}
            </p>
          )}
        </Module>

        <Module tab={t('project.activityTab')} quiet>
          <ActivityFeed items={activity} projectId={projectId} pages={pages} />
        </Module>
      </div>
    </div>
  )
}
