import { useI18n } from '../../i18n'

interface ProjectToolbarProps {
  view: 'thumbs' | 'table'
  onViewChange: (next: 'thumbs' | 'table') => void
  pageQuery: string
  onPageQueryChange: (query: string) => void
  showWorkUi: boolean
  assigneeFilter: string
  assigneeOptions: Array<[number, string]>
  onAssigneeFilterChange: (value: string) => void
  canEdit: boolean
  pagesCount: number
  approveNotice: string | null
  approveDrafts: boolean
  onApproveDraftsChange: (checked: boolean) => void
  approveBusy: boolean
  onApproveAll: () => void
  showCreateCollection: boolean
  onCreateCollection: () => void
}

export function ProjectToolbar({
  view,
  onViewChange,
  pageQuery,
  onPageQueryChange,
  showWorkUi,
  assigneeFilter,
  assigneeOptions,
  onAssigneeFilterChange,
  canEdit,
  pagesCount,
  approveNotice,
  approveDrafts,
  onApproveDraftsChange,
  approveBusy,
  onApproveAll,
  showCreateCollection,
  onCreateCollection,
}: ProjectToolbarProps) {
  const { t } = useI18n()

  return (
    <div className="mb-3 flex flex-wrap items-center gap-2">
      <div className="flex items-center gap-1" role="group" aria-label={t('project.viewLabel')}>
        {(['thumbs', 'table'] as const).map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={view === v}
            onClick={() => onViewChange(v)}
            className={`btn btn-sm ${view === v ? 'btn-active' : ''}`}
          >
            {t(v === 'thumbs' ? 'project.viewThumbs' : 'project.viewTable')}
          </button>
        ))}
      </div>
      <div className="min-w-[12rem] max-w-xs flex-1">
        <input
          type="search"
          className="fld !py-1 !text-xs"
          aria-label={t('recognition.filterPages')}
          value={pageQuery}
          onChange={(e) => onPageQueryChange(e.target.value)}
          placeholder={t('recognition.filterPagesHint')}
        />
      </div>
      {showWorkUi && (
        <label className="inline-flex items-center gap-1.5 text-xs text-[color:var(--color-ink-2)]">
          <span>{t('work.filterAssignee')}</span>
          <select
            aria-label={t('work.filterAssignee')}
            className="fld !w-auto !py-1 !text-xs"
            value={assigneeFilter}
            onChange={(e) => onAssigneeFilterChange(e.target.value)}
          >
            <option value="">{t('work.filterAll')}</option>
            <option value="__unassigned">{t('work.unassigned')}</option>
            {assigneeOptions.map(([uid, uname]) => (
              <option key={uid} value={String(uid)}>
                {uname}
              </option>
            ))}
          </select>
        </label>
      )}
      <div className="ml-auto flex flex-wrap items-center gap-2">
        {canEdit && (
          <>
            {approveNotice && (
              <span className="text-2xs text-[color:var(--color-ink-2)]">{approveNotice}</span>
            )}
            <label
              className="flex items-center gap-1 text-2xs"
              title={t('project.approveConfirmDraftsHint')}
            >
              <input
                type="checkbox"
                checked={approveDrafts}
                onChange={(e) => onApproveDraftsChange(e.target.checked)}
              />
              {t('project.approveConfirmDrafts')}
            </label>
            <button
              type="button"
              className="btn btn-sm"
              disabled={approveBusy || pagesCount === 0}
              onClick={onApproveAll}
            >
              {t('project.approveAll')}
            </button>
          </>
        )}
        {/* A project that does not use collections looks as before: one quiet link. */}
        {showCreateCollection && (
          <button
            type="button"
            className="text-xs text-[color:var(--color-sig-text)] underline-offset-2 hover:underline"
            onClick={onCreateCollection}
          >
            + {t('collections.createFirst')}
          </button>
        )}
      </div>
    </div>
  )
}
