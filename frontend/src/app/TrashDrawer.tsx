/**
 * 14-day soft-delete Trash drawers for pages (ProjectDetailPage) and projects (ProjectsPage).
 *
 * Keeps destructive purge behind explicit confirmations (R9) while allowing one-click restore
 * with clear conflict feedback when a path was re-uploaded.
 */
import { useState } from 'react'
import { tn, useI18n } from '../i18n'
import { apiDelete, apiPost } from '../lib/api'
import { formatShortDate } from '../lib/dates'
import { API_BASE } from '../lib/endpoints'
import type { TrashedPageItem, TrashedProjectItem } from '../lib/types'
import { useConfirm } from './confirm'
import { IconTrash } from './icons'
import { Drawer, ErrorNotice, Field, Loading, Modal } from './ui'

const URGENT_DAYS = 3

function DrawerShell({
  title,
  countLabel,
  retentionNote,
  onClose,
  bulkBar,
  error,
  onDismissError,
  children,
}: {
  title: string
  countLabel: string
  retentionNote: string
  onClose: () => void
  bulkBar?: React.ReactNode
  error: unknown
  onDismissError: () => void
  children: React.ReactNode
}) {
  const { t } = useI18n()

  return (
    <Drawer
      title={title}
      onClose={onClose}
      closeOnBackdrop
      showBackdrop
      closeLabel={t('trash.close')}
      closeButtonClassName="flex items-center gap-1 px-2 py-1 text-[13px] font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]"
      closeButtonContent={
        <>
          <span aria-hidden="true">×</span>
          <span>{t('trash.close')}</span>
        </>
      }
      headerClassName="shrink-0 border-b border-[color:var(--color-rule)] px-6 pt-5 pb-4"
      titleClassName="text-[18px] font-semibold tracking-[-0.01em] text-[color:var(--color-ink)]"
      headerAux={<span className="text-[13px] text-[color:var(--color-ink-2)]">{countLabel}</span>}
      headerSub={
        <p className="mt-2 text-[13px] text-[color:var(--color-ink-2)]">{retentionNote}</p>
      }
      panelClassName="w-full max-w-[480px] border-l border-[color:var(--color-rule)] shadow-xl"
    >
      {bulkBar}

      {error != null && (
        <div className="border-b border-[color:var(--color-rule)] px-6 py-3">
          <ErrorNotice error={error} onDismiss={onDismissError} />
        </div>
      )}

      <div className="flex-1 overflow-y-auto">{children}</div>
    </Drawer>
  )
}

export function PageTrashDrawer({
  projectId,
  items,
  loading,
  loadError,
  onRetryLoad,
  retentionDays,
  canEdit,
  onClose,
  onChanged,
}: {
  projectId: number
  items: TrashedPageItem[]
  loading: boolean
  loadError?: unknown
  onRetryLoad?: () => void
  retentionDays: number
  canEdit: boolean
  onClose: () => void
  onChanged: () => void | Promise<void>
}) {
  const { t, locale } = useI18n()
  const confirm = useConfirm()
  const [busyId, setBusyId] = useState<number | 'all' | null>(null)
  const [error, setError] = useState<unknown>(null)

  const restoreIds = async (pageIds: number[], key: number | 'all') => {
    if (pageIds.length === 0) return
    setBusyId(key)
    setError(null)
    try {
      await apiPost(`/projects/${projectId}/trash/pages/restore`, { page_ids: pageIds })
      await onChanged()
    } catch (e) {
      setError(e)
    } finally {
      setBusyId(null)
    }
  }

  const purgeOne = async (item: TrashedPageItem) => {
    const ok = await confirm({
      title: t('trash.confirmPurgePageTitle'),
      message: t('trash.confirmPurgePageBody', { name: item.rel_path }),
      acceptLabel: t('trash.deletePermanently'),
    })
    if (!ok) return
    setBusyId(item.id)
    setError(null)
    try {
      await apiPost(`/projects/${projectId}/trash/pages/purge`, { page_ids: [item.id] })
      await onChanged()
    } catch (e) {
      setError(e)
    } finally {
      setBusyId(null)
    }
  }

  const emptyAll = async () => {
    if (items.length === 0) return
    const ok = await confirm({
      title: t('trash.confirmEmptyTitle'),
      message: tn('trash.confirmEmptyBody', items.length),
      acceptLabel: t('trash.emptyTrash'),
    })
    if (!ok) return
    setBusyId('all')
    setError(null)
    try {
      await apiPost(`/projects/${projectId}/trash/pages/purge`, {
        page_ids: items.map((i) => i.id),
      })
      await onChanged()
    } catch (e) {
      setError(e)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <DrawerShell
      title={t('trash.title')}
      countLabel={tn('trash.pagesCount', items.length)}
      retentionNote={t('trash.pagesRetention', { days: retentionDays })}
      onClose={onClose}
      error={error}
      onDismissError={() => setError(null)}
      bulkBar={
        canEdit && items.length > 0 ? (
          <div className="flex items-center justify-between border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-6 py-3">
            <button
              type="button"
              className="btn"
              disabled={busyId !== null}
              onClick={() =>
                void restoreIds(
                  items.map((i) => i.id),
                  'all',
                )
              }
            >
              {t('trash.restoreAll')}
            </button>
            <button
              type="button"
              disabled={busyId !== null}
              onClick={() => void emptyAll()}
              className="px-2 py-1 text-[13px] font-medium text-[color:var(--color-sig-text)] hover:underline disabled:opacity-50"
            >
              {t('trash.emptyTrash')}
            </button>
          </div>
        ) : undefined
      }
    >
      {loadError != null && items.length === 0 ? (
        <div className="px-6 py-4">
          <ErrorNotice error={loadError} onRetry={onRetryLoad} retrying={loading} />
        </div>
      ) : loading && items.length === 0 ? (
        <div className="px-6 py-8">
          <Loading label={t('common.loading')} />
        </div>
      ) : items.length === 0 ? (
        <p className="px-6 py-8 text-[13px] text-[color:var(--color-ink-2)]">
          {t('trash.emptyPages')}
        </p>
      ) : (
        <>
          {loadError != null && (
            <div className="border-b border-[color:var(--color-rule)] px-6 py-3">
              <ErrorNotice error={loadError} onRetry={onRetryLoad} retrying={loading} />
            </div>
          )}
          <ul className="divide-y divide-[color:var(--color-rule)]">
            {items.map((item) => {
              const urgent = item.days_remaining <= URGENT_DAYS
              const metaParts = [
                t('trash.deletedOn', { date: formatShortDate(item.deleted_at, locale) }),
                tn('trash.daysLeft', item.days_remaining),
                item.blocks > 0 ? tn('trash.blocksCount', item.blocks) : null,
              ].filter(Boolean)
              return (
                <li key={item.id} className="flex items-start gap-4 px-6 py-4">
                  <div className="h-14 w-14 shrink-0 overflow-hidden border border-[color:var(--color-rule)] bg-[color:var(--color-fill)]">
                    <img
                      src={`${API_BASE}/pages/${item.id}/thumbnail`}
                      alt=""
                      loading="lazy"
                      className="h-full w-full object-cover"
                      onError={(e) => {
                        e.currentTarget.style.visibility = 'hidden'
                      }}
                    />
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-mono text-[13px] text-[color:var(--color-ink)]">
                        {item.rel_path}
                      </span>
                      {urgent && (
                        <span className="shrink-0 bg-[color:var(--color-warn-wash)] px-1.5 py-0.5 text-[11px] font-medium text-[color:var(--color-warn)]">
                          {tn('trash.daysLeft', item.days_remaining)}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[13px] text-[color:var(--color-ink-2)]">
                      {metaParts.join(' · ')}
                    </div>
                    {canEdit && (
                      <div className="mt-3 flex items-center gap-3">
                        <button
                          type="button"
                          className="btn btn-sm"
                          disabled={busyId !== null}
                          onClick={() => void restoreIds([item.id], item.id)}
                        >
                          {t('trash.restore')}
                        </button>
                        <button
                          type="button"
                          disabled={busyId !== null}
                          onClick={() => void purgeOne(item)}
                          className="px-2 py-1 text-[12px] font-medium text-[color:var(--color-sig-text)] hover:underline disabled:opacity-50"
                        >
                          {t('trash.deletePermanently')}
                        </button>
                      </div>
                    )}
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}
    </DrawerShell>
  )
}

export function ProjectTrashDrawer({
  items,
  loading,
  loadError,
  onRetryLoad,
  retentionDays,
  onClose,
  onChanged,
}: {
  items: TrashedProjectItem[]
  loading: boolean
  loadError?: unknown
  onRetryLoad?: () => void
  retentionDays: number
  onClose: () => void
  onChanged: () => void | Promise<void>
}) {
  const { t, locale } = useI18n()
  const [busyId, setBusyId] = useState<number | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [purgingTarget, setPurgingTarget] = useState<TrashedProjectItem | null>(null)
  const [typedName, setTypedName] = useState('')
  const [purgeError, setPurgeError] = useState<unknown>(null)

  const closePurgeModal = () => {
    if (busyId !== null) return
    setPurgingTarget(null)
    setPurgeError(null)
  }

  const restoreProject = async (project: TrashedProjectItem) => {
    setBusyId(project.id)
    setError(null)
    try {
      await apiPost(`/projects/${project.id}/restore`)
      await onChanged()
    } catch (e) {
      setError(e)
    } finally {
      setBusyId(null)
    }
  }

  const confirmPurgeProject = async () => {
    if (!purgingTarget || typedName !== purgingTarget.name) return
    setBusyId(purgingTarget.id)
    setPurgeError(null)
    try {
      await apiDelete(`/projects/${purgingTarget.id}/purge?confirm=true`)
      setPurgingTarget(null)
      setTypedName('')
      setPurgeError(null)
      await onChanged()
    } catch (e) {
      setPurgeError(e)
    } finally {
      setBusyId(null)
    }
  }

  return (
    <>
      <DrawerShell
        title={t('trash.title')}
        countLabel={tn('trash.projectsCount', items.length)}
        retentionNote={t('trash.projectsRetention', { days: retentionDays })}
        onClose={onClose}
        error={error}
        onDismissError={() => setError(null)}
      >
        {loadError != null && items.length === 0 ? (
          <div className="px-6 py-4">
            <ErrorNotice error={loadError} onRetry={onRetryLoad} retrying={loading} />
          </div>
        ) : loading && items.length === 0 ? (
          <div className="px-6 py-8">
            <Loading label={t('common.loading')} />
          </div>
        ) : items.length === 0 ? (
          <p className="px-6 py-8 text-[13px] text-[color:var(--color-ink-2)]">
            {t('trash.emptyProjects')}
          </p>
        ) : (
          <>
            {loadError != null && (
              <div className="border-b border-[color:var(--color-rule)] px-6 py-3">
                <ErrorNotice error={loadError} onRetry={onRetryLoad} retrying={loading} />
              </div>
            )}
            <ul className="divide-y divide-[color:var(--color-rule)]">
              {items.map((project) => {
                const urgent = project.days_remaining <= URGENT_DAYS
                const metaParts = [
                  t('trash.projectDeletedOn', {
                    date: formatShortDate(project.deleted_at, locale),
                  }),
                  tn('trash.daysLeft', project.days_remaining),
                  tn('trash.pagesCount', project.pages_count),
                ]
                return (
                  <li key={project.id} className="px-6 py-4">
                    <div className="flex items-center gap-2">
                      <span className="truncate text-[14px] font-semibold text-[color:var(--color-ink)]">
                        {project.name}
                      </span>
                      {urgent && (
                        <span className="shrink-0 bg-[color:var(--color-warn-wash)] px-1.5 py-0.5 text-[11px] font-medium text-[color:var(--color-warn)]">
                          {tn('trash.daysLeft', project.days_remaining)}
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[13px] text-[color:var(--color-ink-2)]">
                      {metaParts.join(' · ')}
                    </div>
                    <div className="mt-3 flex items-center gap-3">
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busyId !== null}
                        onClick={() => void restoreProject(project)}
                      >
                        {t('trash.restore')}
                      </button>
                      <button
                        type="button"
                        disabled={busyId !== null}
                        onClick={() => {
                          setTypedName('')
                          setPurgeError(null)
                          setPurgingTarget(project)
                        }}
                        className="px-2 py-1 text-[12px] font-medium text-[color:var(--color-sig-text)] hover:underline disabled:opacity-50"
                      >
                        {t('trash.deletePermanently')}
                      </button>
                    </div>
                  </li>
                )
              })}
            </ul>
          </>
        )}
      </DrawerShell>

      {purgingTarget && (
        <Modal
          title={t('trash.confirmPurgeProjectTitle')}
          onClose={closePurgeModal}
          footer={
            <>
              <button
                type="button"
                className="btn"
                disabled={busyId !== null}
                onClick={closePurgeModal}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={typedName !== purgingTarget.name || busyId !== null}
                onClick={() => void confirmPurgeProject()}
              >
                <IconTrash size={13} />
                {busyId === purgingTarget.id ? t('trash.purging') : t('trash.deletePermanently')}
              </button>
            </>
          }
        >
          <div className="p-3">
            {purgeError != null && (
              <div className="mb-3">
                <ErrorNotice error={purgeError} onDismiss={() => setPurgeError(null)} />
              </div>
            )}
            <p className="text-[13px]">
              {t('trash.confirmPurgeProjectBody', { name: purgingTarget.name })}
            </p>
            <div className="mt-3">
              <Field
                label={t('project.typeName')}
                hint={t('project.typeNameHint', { name: purgingTarget.name })}
              >
                <input
                  data-autofocus
                  value={typedName}
                  onChange={(e) => setTypedName(e.target.value)}
                  placeholder={purgingTarget.name}
                  className="fld"
                />
              </Field>
            </div>
          </div>
        </Modal>
      )}
    </>
  )
}
