/** The permission comes from the requested block, never from the `page` passed in the query. */

import { lazy, Suspense, useEffect, useState } from 'react'
import { Link, useParams } from 'react-router'
import { useAuth } from '../app/auth'
import { projectAccess } from '../app/projectAccess'
import { projectPath } from '../app/projectPaths'
import { ErrorNotice, Notice, PageSkeleton } from '../app/ui'
import { useI18n } from '../i18n'
import { apiGet } from '../lib/api'
import type { BlockOut, Project } from '../lib/types'

const Editor = lazy(() => import('./TableWorkspacePage'))

export default function TableEntry() {
  const { blockId } = useParams()
  const auth = useAuth()
  const { t } = useI18n()
  const [context, setContext] = useState<{ block: BlockOut; project: Project } | null>(null)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    let alive = true
    setContext(null)
    setError(null)
    void apiGet<BlockOut>(`/blocks/${blockId}`)
      .then(async (block) => {
        const project = await apiGet<Project>(`/projects/${block.project_id}`)
        if (alive) setContext({ block, project })
      })
      .catch((e) => {
        if (alive) setError(e)
      })
    return () => {
      alive = false
    }
  }, [blockId, auth.user?.id])
  if (error)
    return (
      <div className="p-3">
        <ErrorNotice error={error} />
      </div>
    )
  if (!context || String(context.block.id) !== blockId)
    return <PageSkeleton label={t('team.loadingAccess')} />
  const access = projectAccess(context.project, auth)
  if (!access?.can_edit)
    return (
      <div className="p-3">
        <Notice>{t('team.readerNotice')}</Notice>
        <Link
          className="btn mt-3"
          to={projectPath(context.project.id, 'studio', { page: context.block.page_id })}
        >
          {t('team.openReader')}
        </Link>
      </div>
    )
  return (
    <Suspense fallback={<PageSkeleton label={t('common.loading')} />}>
      <Editor key={blockId} block={context.block} />
    </Suspense>
  )
}
