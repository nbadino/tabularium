import type { ReactNode } from 'react'
import { Link } from 'react-router'
import { modelsHubPath, projectPath } from '../../app/projectPaths'
import { tn, useI18n } from '../../i18n'
import { primaryAction } from '../../lib/primaryAction'
import type { PageItem, Project } from '../../lib/types'

interface ProjectPrimaryActionBarProps {
  projectId: number
  project: Project | null
  pages: PageItem[]
  scopedPages: PageItem[]
  busy: boolean
  uploading: boolean
  hasRunningIiif: boolean
  recognizing: boolean
  engine: string
  activeModelName: string | null | undefined
  dragging: boolean
  setDragging: (value: boolean) => void
  onUploadFiles: (files: FileList) => void
  onScan: () => void
  onPickFiles: () => void
  onPickFolder: () => void
  onOpenIiif: () => void
  onRecognizeUnread: (pageIds: number[]) => void
}

export function ProjectPrimaryActionBar({
  projectId,
  project,
  pages,
  scopedPages,
  busy,
  uploading,
  hasRunningIiif,
  recognizing,
  engine,
  activeModelName,
  dragging,
  setDragging,
  onUploadFiles,
  onScan,
  onPickFiles,
  onPickFolder,
  onOpenIiif,
  onRecognizeUnread,
}: ProjectPrimaryActionBarProps) {
  const { t } = useI18n()

  const action =
    pages.length === 0 || scopedPages.length === 0
      ? primaryAction(pages)
      : primaryAction(scopedPages)

  if (action.kind === 'import') {
    return (
      <div
        onDragOver={(e) => {
          e.preventDefault()
          setDragging(true)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
        }}
        onDrop={(e) => {
          e.preventDefault()
          setDragging(false)
          onUploadFiles(e.dataTransfer.files)
        }}
        data-dragging={dragging || undefined}
        className="mb-4 flex flex-col items-center gap-2 border-2 border-dashed border-[color:var(--color-rule-strong)] px-6 py-12 text-center data-[dragging]:border-[color:var(--color-sig)] data-[dragging]:bg-[color:var(--color-fill)]"
      >
        <p className="text-[16px] font-semibold">{t('project.dropTitle')}</p>
        <p className="max-w-[60ch] text-xs text-[color:var(--color-ink-2)]">
          {t('project.dropHint')}
        </p>
        {project?.archive_dir && (
          <p className="mono max-w-[70ch] break-all text-xs text-[color:var(--color-ink-2)]">
            {t('project.sourceDirLabel', { path: project.archive_dir })}
          </p>
        )}
        <div className="mt-2 flex flex-wrap justify-center gap-2">
          {project?.archive_dir && (
            <button type="button" className="btn btn-primary" disabled={busy} onClick={onScan}>
              {busy ? t('project.scanBusy') : t('project.scan')}
            </button>
          )}
          <button
            type="button"
            className={project?.archive_dir ? 'btn' : 'btn btn-primary'}
            onClick={onPickFiles}
          >
            {uploading ? t('project.uploading') : t('project.chooseFiles')}
          </button>
          <button type="button" className="btn" onClick={onPickFolder}>
            {t('project.chooseFolder')}
          </button>
          <button type="button" className="btn" disabled={hasRunningIiif} onClick={onOpenIiif}>
            {t('iiif.menu')}
          </button>
        </div>
      </div>
    )
  }

  const bar = (button: ReactNode, hint: ReactNode) => (
    <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-[color:var(--color-rule)] py-3">
      {button}
      <span className="text-xs text-[color:var(--color-ink-2)]">{hint}</span>
    </div>
  )

  if (action.kind === 'recognize') {
    return bar(
      <button
        type="button"
        className="btn btn-primary"
        disabled={recognizing}
        onClick={() => onRecognizeUnread(action.pageIds)}
      >
        {tn('project.recognizeN', action.pageIds.length)}
      </button>,
      <>
        {t('project.recognizeHint', {
          engine:
            engine === 'model'
              ? activeModelName || t('recognition.activeModel')
              : t('recognition.localOcr'),
        })}
        {engine === 'ocr' && (
          <>
            {' · '}
            <Link
              to={modelsHubPath(projectPath(projectId))}
              className="font-semibold underline underline-offset-2"
            >
              {t('project.configureModel')}
            </Link>
          </>
        )}
      </>,
    )
  }

  if (action.kind === 'review') {
    return bar(
      <Link
        to={projectPath(projectId, 'studio', { page: action.firstPageId })}
        className="btn btn-primary no-underline"
      >
        {tn('project.reviewN', action.count)}
      </Link>,
      t('project.reviewHint'),
    )
  }

  const allApproved =
    pages.length > 0 && pages.every((p) => p.status === 'approved' || p.status === 'exported')
  return bar(
    <Link to={projectPath(projectId, 'recognitions')} className="btn btn-primary no-underline">
      {t('project.exportResults')}
    </Link>,
    t(allApproved ? 'project.exportHint' : 'project.inProgressHint'),
  )
}
