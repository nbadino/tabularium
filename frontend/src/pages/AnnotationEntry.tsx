/** The choice of view follows the project's permission, even when entering from a direct URL. */
import { lazy, Suspense, useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { pickActive } from '../app/activeProject'
import { useAuth } from '../app/auth'
import { writeLastPage } from '../app/lastPage'
import { projectAccess } from '../app/projectAccess'
import { ErrorNotice, PageSkeleton } from '../app/ui'
import { useI18n } from '../i18n'
import { apiGet } from '../lib/api'
import type { Project } from '../lib/types'

const Editor = lazy(() => import('./AnnotationPage'))
const Reader = lazy(() => import('./ProjectReader'))

export default function AnnotationEntry() {
  const { t } = useI18n()
  const auth = useAuth()
  const [params] = useSearchParams()
  const requested = params.get('project') ?? ''
  const requestKey = `${auth.enabled}:${auth.user?.id ?? ''}:${requested}`
  const [state, setState] = useState<{
    key: string
    project: Project | null
    projects: Project[]
  } | null>(null)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    let alive = true
    setError(null)
    apiGet<{ items: Project[] }>('/projects')
      .then(async ({ items }) => {
        const id = requested ? Number(requested) : pickActive(items)
        const project =
          items.find((p) => p.id === id) ??
          (requested ? await apiGet<Project>(`/projects/${requested}`) : null)
        if (alive) setState({ key: requestKey, project, projects: items })
      })
      .catch((e) => {
        if (alive) setError(e)
      })
    return () => {
      alive = false
    }
  }, [requested, requestKey])
  // Editor and reader both keep the open page in the URL: the home goes back to it.
  const openProject = state?.key === requestKey ? state.project?.id : undefined
  const openPage = Number(params.get('page')) || null
  const userId = auth.user?.id
  useEffect(() => {
    if (openProject && openPage) writeLastPage(userId, { projectId: openProject, pageId: openPage })
  }, [openProject, openPage, userId])
  if (error)
    return (
      <div className="p-3">
        <ErrorNotice error={error} />
      </div>
    )
  if (!state || state.key !== requestKey)
    return (
      <div className="p-3">
        <PageSkeleton label={t('team.loadingAccess')} />
      </div>
    )
  const access = state.project ? projectAccess(state.project, auth) : null
  if (!state.project)
    return (
      <div className="p-3">
        <p className="mb-3">{t('team.noAssignedProjects')}</p>
        <Link className="btn" to="/projects">
          {t('nav.projects')}
        </Link>
      </div>
    )
  if (!access) return <p className="p-3">{t('team.accessUnknownHint')}</p>
  return (
    <Suspense fallback={<PageSkeleton label={t('common.loading')} />}>
      {access.can_edit ? (
        <Editor key={state.project.id} />
      ) : (
        <Reader key={state.project.id} project={state.project} projects={state.projects} />
      )}
    </Suspense>
  )
}
