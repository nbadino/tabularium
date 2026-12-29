/**
 * The home: the work to go back to, then every project with what is left to do in it. Before the
 * first project it is a place to drop pages.
 */

import { useQuery, useQueryClient } from '@tanstack/react-query'
import type { InputHTMLAttributes, ReactNode } from 'react'
import { useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router'
import { useAuth } from '../app/auth'
import { IconNext, IconPlus, IconTrash } from '../app/icons'
import { forgetLastPage, readLastPage } from '../app/lastPage'
import { NewProjectDialog } from '../app/NewProjectDialog'
import { accessLabel, projectAccess } from '../app/projectAccess'
import { projectPath } from '../app/projectPaths'
import { runIsActive } from '../app/RunControls'
import { ProjectTrashDrawer } from '../app/TrashDrawer'
import { Badge, ErrorNotice, Field, PageSkeleton } from '../app/ui'
import { tn, useI18n } from '../i18n'
import { apiGet, apiPost } from '../lib/api'
import { formatShortDate } from '../lib/dates'
import { API_BASE } from '../lib/endpoints'
import { POLLING_QUERY_DEFAULTS, queryKeys, useRecognitionRunsQuery } from '../lib/queries'
import type { Project, TrashedProjectItem } from '../lib/types'
import { pages } from '../lib/vocab'

/** Below this many projects the list is read at a glance and needs no search. */
const SEARCH_FROM = 7
const POLL_MS = 5000
const ACCEPT = '.jpg,.jpeg,.png,.bmp,.webp,.tif,.tiff,.pdf,.zip'

/** Pages in three amounts: approved, to check, not read. The words carry the meaning. */
function Progress({ project }: { project: Project }) {
  const total = project.pages_count
  if (total === 0) return null
  const approved = project.approved_pages ?? 0
  const toCheck = project.to_check_pages ?? 0
  const unread = Math.max(0, total - approved - toCheck)
  const parts = [
    approved > 0 && tn('projects.approvedN', approved),
    toCheck > 0 && tn('projects.toCheckN', toCheck),
    unread > 0 && tn('projects.unreadN', unread),
  ].filter(Boolean)
  return (
    <>
      <span className="home-meter" aria-hidden="true">
        <i style={{ width: `${(approved / total) * 100}%` }} />
        <i style={{ width: `${(toCheck / total) * 100}%` }} />
      </span>
      <span className="block text-xs text-[color:var(--color-ink-2)]">{parts.join(', ')}</span>
    </>
  )
}

/** One project to go back to: the page last opened here, or else the project last worked on. */
function Resume({ projects }: { projects: Project[] }) {
  const { t, locale } = useI18n()
  const userId = useAuth().user?.id
  const [last, setLast] = useState(() => readLastPage(userId))
  const [noScan, setNoScan] = useState(false)
  const remembered = last
    ? projects.find((p) => p.id === last.projectId && p.pages_count > 0)
    : undefined
  const recent = useMemo(
    () =>
      projects
        .filter((p) => p.pages_count > 0)
        .sort((a, b) =>
          (b.last_activity_at ?? b.created_at).localeCompare(a.last_activity_at ?? a.created_at),
        )[0],
    [projects],
  )
  const project = remembered ?? recent
  if (!project) return null
  const pageId = remembered && last ? last.pageId : project.cover_page_id
  const toCheck = project.to_check_pages ?? 0
  const when =
    remembered && last
      ? t('projects.lastOpened', { date: formatShortDate(last.at, locale) })
      : t('projects.lastActivity', {
          date: formatShortDate(project.last_activity_at ?? project.created_at, locale),
        })
  const target =
    remembered && last
      ? projectPath(project.id, 'studio', { page: last.pageId })
      : projectPath(project.id)
  return (
    <section aria-labelledby="resume-title" className="home-resume">
      <div className="min-w-0">
        <p className="mb-1 text-sm font-medium text-[color:var(--color-ink-2)]">
          {t('projects.resume')}
        </p>
        <h2 id="resume-title" className="home-title">
          {project.name}
        </h2>
        <p className="text-sm text-[color:var(--color-ink-2)]">
          {when}
          {toCheck > 0 && (
            <> {tn('projects.leftToCheck', toCheck, { total: project.pages_count })}</>
          )}
        </p>
        <div className="mt-6 flex flex-wrap items-center gap-2">
          <Link to={target} className="btn btn-primary btn-lg no-underline">
            <span>{t(remembered ? 'projects.continue' : 'projects.open')}</span>
            <IconNext size={13} className="btn-arrow-icon" />
          </Link>
          {remembered && (
            <Link to={projectPath(project.id)} className="btn btn-lg no-underline">
              {t('projects.open')}
            </Link>
          )}
        </div>
      </div>
      {pageId != null && !noScan && (
        <Link to={target} tabIndex={-1} aria-hidden="true" className="home-scan">
          <img
            key={pageId}
            src={`${API_BASE}/pages/${pageId}/preview`}
            alt=""
            onError={() => {
              // The page was deleted since: forget it and offer the project instead.
              if (remembered) {
                forgetLastPage(userId)
                setLast(null)
              } else setNoScan(true)
            }}
          />
        </Link>
      )}
    </section>
  )
}

/** The first thing a new instance shows: where to put the pages, and what happens to them. */
function FirstLaunch({
  dragging,
  footer,
  children,
}: {
  dragging: boolean
  footer?: ReactNode
  children: ReactNode
}) {
  const { t } = useI18n()
  return (
    <>
      <h1 className="home-title max-w-[17ch]">{t('projects.startTitle')}</h1>
      <p className="max-w-[60ch] text-[14px] text-[color:var(--color-ink-2)]">
        {t('projects.startHint')}
      </p>
      <div className="home-drop" data-dragging={dragging || undefined}>
        <p className="text-[18px] font-semibold tracking-[-0.02em]">{t('project.dropTitle')}</p>
        <p className="mb-3 text-sm text-[color:var(--color-ink-2)]">{t('projects.dropHint')}</p>
        <div className="flex flex-wrap justify-center gap-2">{children}</div>
        {footer}
      </div>
      <ol className="home-steps">
        {(['Read', 'Check', 'Export'] as const).map((step) => (
          <li key={step}>
            <h2 className="text-[14px] font-semibold">{t(`projects.step${step}`)}</h2>
            <p className="text-sm text-[color:var(--color-ink-2)]">
              {t(`projects.step${step}Hint`)}
            </p>
          </li>
        ))}
      </ol>
    </>
  )
}

export default function ProjectsPage() {
  const { t, locale } = useI18n()
  const auth = useAuth()
  const navigate = useNavigate()
  const queryClient = useQueryClient()
  const canCreate = !auth.enabled || auth.user?.role === 'admin' || auth.user?.role === 'editor'
  const [filter, setFilter] = useState<'all' | 'mine' | 'shared'>('all')
  const [params, setParams] = useSearchParams()
  const creating = params.get('nuovo') === '1'
  const [query, setQuery] = useState('')
  const [dismissedError, setDismissedError] = useState<unknown>(null)
  const [creatingSample, setCreatingSample] = useState(false)
  const [sampleError, setSampleError] = useState<unknown>(null)
  const samplePendingRef = useRef(false)
  const [files, setFiles] = useState<File[]>([])
  const [dragging, setDragging] = useState(false)
  const [trashOpen, setTrashOpen] = useState(false)
  const filesInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)

  const openSample = async () => {
    if (!canCreate || samplePendingRef.current) return
    samplePendingRef.current = true
    setCreatingSample(true)
    setSampleError(null)
    try {
      const project = await apiPost<Project>('/projects/sample', {})
      await queryClient.invalidateQueries({ queryKey: queryKeys.projects })
      navigate(
        project.cover_page_id != null
          ? projectPath(project.id, 'studio', { page: project.cover_page_id })
          : projectPath(project.id),
      )
    } catch (err) {
      setSampleError(err)
    } finally {
      samplePendingRef.current = false
      setCreatingSample(false)
    }
  }

  const openCreate = (chosen: File[] = []) => {
    if (!canCreate) return
    setFiles(chosen)
    setParams({ nuovo: '1' })
  }
  const closeCreate = () => {
    const next = new URLSearchParams(params)
    next.delete('nuovo')
    setParams(next)
    setFiles([])
  }
  const choose = (list: FileList | null) => {
    if (list?.length) openCreate(Array.from(list))
  }

  // Shared with ActiveRunsIndicator so both views consume one `/recognition-runs` request stream.
  const runsQuery = useRecognitionRunsQuery()
  const runs = useMemo(() => (runsQuery.data ?? []).filter(runIsActive), [runsQuery.data])
  // While something is being read the amounts change: follow it, and stop when it ends.
  const reading = runs.length > 0
  const projectsQuery = useQuery({
    queryKey: queryKeys.projects,
    queryFn: async ({ signal }) => {
      const r = await apiGet<{ items: Project[] }>('/projects', { signal })
      return r.items
    },
    refetchInterval: reading ? POLL_MS : false,
    ...POLLING_QUERY_DEFAULTS,
  })
  const items = projectsQuery.data ?? null
  const loading = projectsQuery.isPending
  const error =
    projectsQuery.error && projectsQuery.error !== dismissedError ? projectsQuery.error : null

  const trashedProjectsQuery = useQuery({
    queryKey: queryKeys.projectsTrash,
    queryFn: async ({ signal }) =>
      apiGet<{ items: TrashedProjectItem[]; total: number; retention_days?: number }>(
        '/projects/trash',
        { signal },
      ),
    ...POLLING_QUERY_DEFAULTS,
  })
  const trashedProjects = trashedProjectsQuery.data?.items ?? []
  const trashRetentionDays = trashedProjectsQuery.data?.retention_days ?? 14
  const trashError = trashedProjectsQuery.error ?? null

  const shared = (p: Project) =>
    auth.enabled && (p.access?.source === 'member' || (p.members_count ?? 1) > 1)
  const filtered = (items ?? []).filter(
    (p) =>
      p.name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()) &&
      (filter === 'all' ||
        (filter === 'mine' ? p.owner_id === auth.user?.id : p.access?.source === 'member')),
  )

  return (
    <div
      className="home"
      onDragOver={
        canCreate
          ? (e) => {
              if (e.dataTransfer.types.includes('Files')) {
                e.preventDefault()
                setDragging(true)
              }
            }
          : undefined
      }
      onDragLeave={
        canCreate
          ? (e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
            }
          : undefined
      }
      onDrop={
        canCreate
          ? (e) => {
              e.preventDefault()
              setDragging(false)
              choose(e.dataTransfer.files)
            }
          : undefined
      }
    >
      {error != null && (
        <div className="mb-3">
          <ErrorNotice
            error={error}
            onRetry={() => {
              setDismissedError(null)
              void projectsQuery.refetch()
              void runsQuery.refetch()
            }}
            retrying={projectsQuery.isFetching}
            onDismiss={items !== null ? () => setDismissedError(projectsQuery.error) : undefined}
          />
        </div>
      )}
      {sampleError != null && (
        <div className="mb-3">
          <ErrorNotice
            error={sampleError}
            onRetry={() => void openSample()}
            retrying={creatingSample}
            onDismiss={() => setSampleError(null)}
          />
        </div>
      )}
      {creating && canCreate && (
        <NewProjectDialog
          key={files.map((f) => f.name).join('|')}
          files={files}
          onClose={closeCreate}
        />
      )}

      {loading ? (
        <PageSkeleton label={t('common.loading')} />
      ) : items === null ? null : items.length === 0 ? (
        error == null &&
        (canCreate ? (
          <FirstLaunch
            dragging={dragging}
            footer={
              <p className="mt-3 text-sm text-[color:var(--color-ink-2)]">
                {t('projects.sampleHint')}
              </p>
            }
          >
            <input
              ref={filesInput}
              type="file"
              multiple
              accept={ACCEPT}
              className="hidden"
              onChange={(e) => choose(e.target.files)}
            />
            <input
              ref={folderInput}
              type="file"
              multiple
              className="hidden"
              onChange={(e) => choose(e.target.files)}
              {...({ webkitdirectory: '', directory: '' } as InputHTMLAttributes<HTMLInputElement>)}
            />
            <button
              type="button"
              className="btn btn-primary btn-lg"
              onClick={() => filesInput.current?.click()}
            >
              {t('project.chooseFiles')}
            </button>
            <button
              type="button"
              className="btn btn-lg"
              onClick={() => folderInput.current?.click()}
            >
              {t('project.chooseFolder')}
            </button>
            <button
              type="button"
              className="btn btn-lg"
              disabled={creatingSample}
              onClick={() => void openSample()}
            >
              {t(creatingSample ? 'projects.creatingSample' : 'projects.trySample')}
            </button>
            <button type="button" className="btn btn-lg" onClick={() => openCreate()}>
              {t('projects.emptyProject')}
            </button>
            {(trashedProjects.length > 0 || trashError != null) && (
              <button
                type="button"
                className={`btn btn-lg ${trashError != null ? 'border-[color:var(--color-sig)] text-[color:var(--color-sig-text)]' : ''}`}
                onClick={() => setTrashOpen(true)}
              >
                <IconTrash size={13} />
                {trashedProjects.length > 0
                  ? t('trash.buttonCount', { count: trashedProjects.length })
                  : t('trash.title')}
              </button>
            )}
          </FirstLaunch>
        ) : (
          <>
            <h1 className="home-title">{t('projects.title')}</h1>
            <p className="text-[14px] text-[color:var(--color-ink-2)]">
              {t('team.noAssignedProjects')}
            </p>
          </>
        ))
      ) : (
        <>
          <Resume projects={items} />
          <div className="home-list-head">
            <h1 className="text-[16px] font-semibold tracking-[-0.01em]">{t('projects.title')}</h1>
            <div className="ml-auto flex items-center gap-2">
              {(trashedProjects.length > 0 || trashError != null) && (
                <button
                  type="button"
                  className={`btn ${trashOpen || trashError != null ? 'border-[color:var(--color-sig)] text-[color:var(--color-sig-text)] font-semibold' : ''}`}
                  onClick={() => setTrashOpen(true)}
                >
                  <IconTrash size={13} />
                  {trashedProjects.length > 0
                    ? t('trash.buttonCount', { count: trashedProjects.length })
                    : t('trash.title')}
                </button>
              )}
              {canCreate && (
                <button type="button" className="btn" onClick={() => openCreate()}>
                  <IconPlus size={13} />
                  {t('projects.new')}
                </button>
              )}
            </div>
          </div>
          {/* Filters matter only once someone shared a project with you. */}
          {auth.enabled && items.some((p) => p.access?.source === 'member') && (
            <div
              className="mb-3 flex flex-wrap gap-1"
              role="group"
              aria-label={t('team.projectFilters')}
            >
              {(['all', 'mine', 'shared'] as const).map((key) => (
                <button
                  key={key}
                  type="button"
                  className="btn btn-sm"
                  aria-pressed={filter === key}
                  onClick={() => setFilter(key)}
                >
                  {t(`team.filter.${key}`)}
                </button>
              ))}
            </div>
          )}
          {items.length >= SEARCH_FROM && (
            <div className="mb-3 max-w-sm">
              <Field label={t('ux.projectsSearch')}>
                <input
                  type="search"
                  className="fld"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('ux.projectsSearchHint')}
                />
              </Field>
            </div>
          )}
          {filtered.length > 0 ? (
            <ul className="ruled border-y border-[color:var(--color-rule)]">
              {filtered.map((p) => {
                const run = runs.find((r) => r.project_id === p.id)
                return (
                  <li key={p.id}>
                    <Link to={projectPath(p.id)} className="home-row">
                      <span className="home-cover">
                        {p.cover_page_id != null && (
                          <img
                            src={`${API_BASE}/pages/${p.cover_page_id}/thumbnail`}
                            alt=""
                            loading="lazy"
                            onError={(e) => {
                              e.currentTarget.style.visibility = 'hidden'
                            }}
                          />
                        )}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-[15px] font-semibold tracking-[-0.01em]">
                          {p.name}
                        </span>
                        <span className="block text-xs text-[color:var(--color-ink-2)]">
                          {pages(p.pages_count)}
                          {/* Team details only where there is a team (docs/UX_SIMPLIFICATION.md, principle 7). */}
                          {shared(p) && (
                            <>
                              {' '}
                              · {t('team.ownerLine', { name: p.owner_name ?? t('team.noOwner') })}
                              {p.members_count != null && (
                                <> · {tn('team.peopleCount', p.members_count)}</>
                              )}
                            </>
                          )}
                        </span>
                      </span>
                      <span className="home-progress">
                        <Progress project={p} />
                      </span>
                      <span className="home-when">
                        {shared(p) && (
                          <Badge tone="neutral">{accessLabel(projectAccess(p, auth))}</Badge>
                        )}
                        {run ? (
                          <Badge tone="progress">
                            {t(
                              run.paused
                                ? 'recognition.indicatorPaused'
                                : 'recognition.indicatorOne',
                              { done: run.completed_pages, total: run.total_pages },
                            )}
                          </Badge>
                        ) : (
                          formatShortDate(p.last_activity_at ?? p.created_at, locale)
                        )}
                      </span>
                    </Link>
                  </li>
                )
              })}
            </ul>
          ) : (
            <div className="flex flex-col items-start gap-2 py-6">
              <p className="text-sm font-semibold">{t('ux.noProjectMatch')}</p>
              <p className="max-w-[60ch] text-xs text-[color:var(--color-ink-2)]">
                {t('ux.noProjectMatchHint')}
              </p>
              <button
                type="button"
                className="btn"
                onClick={() => {
                  setQuery('')
                  setFilter('all')
                }}
              >
                {t('ux.clearSearch')}
              </button>
            </div>
          )}
          {dragging && (
            <p role="status" className="home-dragging">
              {t('projects.dropNew')}
            </p>
          )}
        </>
      )}
      {trashOpen && (
        <ProjectTrashDrawer
          items={trashedProjects}
          loading={trashedProjectsQuery.isPending || trashedProjectsQuery.isFetching}
          loadError={trashError}
          onRetryLoad={() => void trashedProjectsQuery.refetch()}
          retentionDays={trashRetentionDays}
          onClose={() => setTrashOpen(false)}
          onChanged={async () => {
            await Promise.all([
              queryClient.invalidateQueries({ queryKey: queryKeys.projects }),
              queryClient.invalidateQueries({ queryKey: queryKeys.projectsTrash }),
            ])
          }}
        />
      )}
    </div>
  )
}
