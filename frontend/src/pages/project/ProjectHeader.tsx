import { Link } from 'react-router'
import { IconEnv, IconScan, IconTrash, IconUsers } from '../../app/icons'
import { accessLabel } from '../../app/projectAccess'
import { projectPath } from '../../app/projectPaths'
import { Menu } from '../../app/ui'
import { useI18n } from '../../i18n'
import type { Project, ProjectAccess } from '../../lib/types'
import { pages as pagesN } from '../../lib/vocab'

interface ProjectHeaderProps {
  projectId: number
  project: Project | null
  pagesCount: number
  pagesLoading: boolean
  authEnabled: boolean
  access: ProjectAccess | null
  canEdit: boolean
  canManage: boolean
  uploading: boolean
  busy: boolean
  hasRunningIiif: boolean
  trashCount: number
  trashFailed: boolean
  trashOpen: boolean
  reorderBusy: boolean
  onPickFiles: () => void
  onPickFolder: () => void
  onCheckFolder: () => void
  onOpenIiif: () => void
  onOpenXmlImport: () => void
  onScan: () => void
  onOpenExport: () => void
  onOpenTrash: () => void
  onOpenShare: () => void
  onResetPageOrder: () => void
  onRequestDeleteProject: () => void
}

export function ProjectHeader({
  projectId,
  project,
  pagesCount,
  pagesLoading,
  authEnabled,
  access,
  canEdit,
  canManage,
  uploading,
  busy,
  hasRunningIiif,
  trashCount,
  trashFailed,
  trashOpen,
  reorderBusy,
  onPickFiles,
  onPickFolder,
  onCheckFolder,
  onOpenIiif,
  onOpenXmlImport,
  onScan,
  onOpenExport,
  onOpenTrash,
  onOpenShare,
  onResetPageOrder,
  onRequestDeleteProject,
}: ProjectHeaderProps) {
  const { t } = useI18n()

  return (
    <div className="mb-3 flex flex-wrap items-end gap-x-4 gap-y-2">
      <div className="min-w-0">
        <h1 className="truncate text-[26px] font-bold leading-tight tracking-[-0.03em]">
          {project?.name ?? t('project.fallback')}
        </h1>
        <p className="mt-0.5 text-xs text-[color:var(--color-ink-2)]">
          {pagesLoading ? t('common.loading') : pagesN(pagesCount)}
          {authEnabled &&
            project &&
            (project.access?.source === 'member' || (project.members_count ?? 1) > 1) && (
              <>
                {' '}
                · {accessLabel(access)} ·{' '}
                {t('team.ownerLine', { name: project.owner_name ?? t('team.noOwner') })}
              </>
            )}
        </p>
      </div>
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {canEdit && pagesCount > 0 && (
          <Menu
            label={
              uploading
                ? t('project.uploading')
                : busy
                  ? t('project.scanBusy')
                  : t('project.addPages')
            }
          >
            <button type="button" className="menu-item" onClick={onPickFiles}>
              {t('workflow.importFiles')}
            </button>
            <button type="button" className="menu-item" onClick={onPickFolder}>
              {t('project.chooseFolder')}
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={uploading}
              onClick={onCheckFolder}
            >
              {t('project.checkFolder')}
            </button>
            <button
              type="button"
              className="menu-item"
              disabled={hasRunningIiif}
              onClick={onOpenIiif}
            >
              {t('iiif.menu')}
            </button>
            <button type="button" className="menu-item" onClick={onOpenXmlImport}>
              {t('xmlImport.menu')}
            </button>
            {project?.archive_dir && (
              <button type="button" className="menu-item" disabled={busy} onClick={onScan}>
                <IconScan size={13} />
                {t('project.scan')}
              </button>
            )}
          </Menu>
        )}
        {pagesCount > 0 && (
          <button type="button" className="btn" onClick={onOpenExport}>
            {t('project.export.button')}
          </button>
        )}
        {(trashCount > 0 || canEdit || trashFailed) && (
          <button
            type="button"
            className={`btn ${trashOpen ? 'border-[color:var(--color-sig)] text-[color:var(--color-sig-text)] font-semibold' : ''}`}
            onClick={onOpenTrash}
          >
            <IconTrash size={13} />
            {trashCount > 0 ? t('trash.buttonCount', { count: trashCount }) : t('trash.title')}
          </button>
        )}
        <Menu label={t('ux.projectActions')}>
          <button type="button" onClick={onOpenShare} className="menu-item">
            <IconUsers size={13} />
            {t(canManage ? 'share.button' : 'team.peopleAccess')}
          </button>
          <Link to={projectPath(projectId, 'advanced')} className="menu-item no-underline">
            <IconEnv size={13} />
            {t('project.advanced')}
          </Link>
          {canEdit && pagesCount > 1 && (
            <button
              type="button"
              disabled={reorderBusy}
              onClick={onResetPageOrder}
              className="menu-item"
            >
              {t('reorder.resetToFilename')}
            </button>
          )}
          {canManage && (
            <>
              <hr className="menu-sep" />
              <button
                type="button"
                onClick={onRequestDeleteProject}
                className="menu-item text-[color:var(--color-sig-text)]"
              >
                <IconTrash size={13} />
                {t('project.delete')}
              </button>
            </>
          )}
        </Menu>
      </div>
    </div>
  )
}
