import { useRef } from 'react'
import { Link } from 'react-router'
import { DataTable, Th } from '../../app/DataTable'
import { IconCheck, IconScan, IconTrash } from '../../app/icons'
import { PageTagBadge } from '../../app/PageTagComponents'
import { projectPath } from '../../app/projectPaths'
import { Badge, LoadingGrid, Module, Select } from '../../app/ui'
import { useI18n } from '../../i18n'
import { API_BASE } from '../../lib/endpoints'
import { pageLabel } from '../../lib/pageLabel'
import type { PageItem, PageTagItem, Project } from '../../lib/types'
import { MANUAL_PAGE_STATUSES, PAGE_TYPES } from '../../lib/types'
import { pages as pagesN, pageTypeLabel, STATUS_TONE, statusLabel } from '../../lib/vocab'

interface ProjectPagesTableProps {
  projectId: number
  project: Project | null
  totalPages: number
  pagesLoading: boolean
  filteredPages: PageItem[]
  pageLimit: number
  onShowMore: () => void
  pageQuery: string
  canEdit: boolean
  showWorkUi: boolean
  selected: Set<number>
  allSelected: boolean
  positionById: Map<number, number>
  tagsById: Map<number, PageTagItem>
  thumbVersions: Record<number, number>
  onToggleAll: () => void
  onToggleOne: (pageId: number, shiftKey: boolean) => void
  onUpdateField: (pageId: number, field: string, value: string) => void
  onApprovePage: (pageId: number) => void
  onOpenMovePosition: (pageIds: number[]) => void
  onDeletePage: (pageId: number) => void
}

const th =
  'px-2 py-1 text-left text-2xs font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]'
const td = 'px-2 py-1 align-middle'

export function ProjectPagesTable({
  projectId,
  project,
  totalPages,
  pagesLoading,
  filteredPages,
  pageLimit,
  onShowMore,
  pageQuery,
  canEdit,
  showWorkUi,
  selected,
  allSelected,
  positionById,
  tagsById,
  thumbVersions,
  onToggleAll,
  onToggleOne,
  onUpdateField,
  onApprovePage,
  onOpenMovePosition,
  onDeletePage,
}: ProjectPagesTableProps) {
  const { t } = useI18n()
  const shiftClickRef = useRef(false)

  return (
    <fieldset disabled={!canEdit} className="min-w-0">
      <Module
        tab={t('project.registry')}
        quiet
        flush
        aux={<span>{pagesLoading ? t('common.loading') : pagesN(totalPages)}</span>}
      >
        {pagesLoading ? (
          <LoadingGrid label={t('common.loading')} />
        ) : filteredPages.length > 0 ? (
          <DataTable
            caption={project ? `${t('project.registry')} — ${project.name}` : t('nav.pages')}
            className="w-full border-collapse text-xs"
          >
            <thead className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]">
              <tr>
                <Th className={`${th} w-8`}>
                  <input
                    type="checkbox"
                    checked={allSelected}
                    onChange={onToggleAll}
                    aria-label={t('project.selectAll')}
                  />
                </Th>
                <Th className={`${th} w-10`}>{t('reorder.colPosition')}</Th>
                <Th className={`${th} w-12`}>{t('project.colPage')}</Th>
                <Th className={th}>{t('project.colFile')}</Th>
                <Th className={`${th} w-32 min-w-32`}>{t('project.colDate')}</Th>
                <Th className={`${th} w-28 min-w-28`}>{t('project.colIssue')}</Th>
                <Th className={`${th} w-16 min-w-16`}>{t('project.colNumber')}</Th>
                <Th className={`${th} w-36`}>{t('project.colType')}</Th>
                <Th className={`${th} w-32`}>{t('project.colStatus')}</Th>
                <Th className={`${th} w-44`}>{t('pageTags.colTags')}</Th>
                {showWorkUi && <Th className={`${th} w-44`}>{t('work.colWork')}</Th>}
                <Th className={`${th} w-32`}>{t('project.colAction')}</Th>
              </tr>
            </thead>
            <tbody className="ruled">
              {filteredPages.slice(0, pageLimit).map((p) => {
                const label = pageLabel(p)
                return (
                  <tr
                    key={p.id}
                    className={
                      selected.has(p.id)
                        ? 'bg-[color:var(--color-sig-wash)]'
                        : 'hover:bg-[color:var(--color-fill)]'
                    }
                  >
                    <td className={td}>
                      <input
                        type="checkbox"
                        checked={selected.has(p.id)}
                        onClick={(e) => {
                          shiftClickRef.current = e.shiftKey
                        }}
                        onChange={() => {
                          const shift = shiftClickRef.current
                          shiftClickRef.current = false
                          onToggleOne(p.id, shift)
                        }}
                        aria-label={t('project.selectPage', { path: label })}
                      />
                    </td>
                    <td
                      className={`${td} mono text-2xs tabular-nums text-[color:var(--color-ink-2)]`}
                    >
                      #{positionById.get(p.id) ?? ''}
                    </td>
                    <td className={td}>
                      <Link
                        to={projectPath(projectId, 'studio', { page: p.id })}
                        tabIndex={-1}
                        aria-hidden="true"
                        className="block w-8"
                      >
                        <img
                          data-fade
                          src={`${API_BASE}/pages/${p.id}/thumbnail${thumbVersions[p.id] ? `?v=${thumbVersions[p.id]}` : ''}`}
                          alt={t('project.thumbnailAlt', { path: label })}
                          loading="lazy"
                          className="h-10 w-8 border border-[color:var(--color-rule)] bg-white object-cover object-top"
                        />
                      </Link>
                    </td>
                    <td className={`${td} min-w-0`}>
                      <Link
                        to={projectPath(projectId, 'studio', { page: p.id })}
                        className="mono block max-w-[24rem] truncate underline-offset-2 hover:underline"
                        title={label}
                      >
                        {label}
                      </Link>
                      <span className="mono text-2xs text-[color:var(--color-ink-3)]">
                        {p.width}×{p.height}
                      </span>
                    </td>
                    <td className={`${td} min-w-32`}>
                      <input
                        type="date"
                        value={p.issue_date ?? ''}
                        onChange={(e) => onUpdateField(p.id, 'issue_date', e.target.value)}
                        aria-label={t('project.dateOf', { path: label })}
                        className="fld !py-0.5 !text-xs"
                      />
                    </td>
                    <td className={`${td} min-w-28`}>
                      <input
                        value={p.issue_no ?? ''}
                        onChange={(e) => onUpdateField(p.id, 'issue_no', e.target.value)}
                        placeholder={t('project.issueNoPlaceholder')}
                        aria-label={t('project.issueOf', { path: label })}
                        className="fld !py-0.5 !text-xs"
                      />
                    </td>
                    <td className={`${td} min-w-16`}>
                      <input
                        value={p.page_no ?? ''}
                        onChange={(e) => onUpdateField(p.id, 'page_no', e.target.value)}
                        placeholder="1"
                        aria-label={t('project.pageNumOf', { path: label })}
                        className="fld !py-0.5 !text-xs"
                      />
                    </td>
                    <td className={td}>
                      <Select
                        value={p.page_type ?? ''}
                        options={[
                          { value: '', label: '—' },
                          ...PAGE_TYPES.map((type) => ({
                            value: type,
                            label: pageTypeLabel(type),
                          })),
                        ]}
                        onChange={(v) => onUpdateField(p.id, 'page_type', v)}
                        disabled={!canEdit}
                        ariaLabel={t('project.typeOf', { path: label })}
                        className="fld !py-0.5 !text-xs"
                      />
                    </td>
                    <td className={td}>
                      <Select
                        value={p.status}
                        options={[...new Set([p.status, ...MANUAL_PAGE_STATUSES])].map((s) => ({
                          value: s,
                          label: statusLabel(s),
                        }))}
                        onChange={(v) => onUpdateField(p.id, 'status', v)}
                        disabled={!canEdit}
                        ariaLabel={t('project.statusOf', { path: label })}
                        className="fld !py-0.5 !text-xs"
                      />
                    </td>
                    <td className={td}>
                      {p.tag_ids && p.tag_ids.length > 0 ? (
                        <div className="flex flex-wrap items-center gap-1">
                          {p.tag_ids.map((tid) => {
                            const tag = tagsById.get(tid)
                            return tag ? <PageTagBadge key={tid} tag={tag} /> : null
                          })}
                        </div>
                      ) : (
                        <span className="text-2xs text-[color:var(--color-ink-3)]">—</span>
                      )}
                    </td>
                    {showWorkUi && (
                      <td className={td}>
                        {p.work && (p.work.assignee_name || p.work.reviewer_name) ? (
                          <div className="flex flex-col gap-0.5">
                            <span className="truncate text-2xs text-[color:var(--color-ink)]">
                              {p.work.assignee_name ?? t('work.unassigned')}
                              {p.work.reviewer_name ? ` → ${p.work.reviewer_name}` : ''}
                            </span>
                            <div>
                              <Badge
                                tone={
                                  p.work.state === 'approved'
                                    ? 'ok'
                                    : p.work.state === 'changes_requested'
                                      ? 'warn'
                                      : 'neutral'
                                }
                              >
                                {t(`work.state.${p.work.state}`)}
                              </Badge>
                            </div>
                          </div>
                        ) : (
                          <span className="text-2xs text-[color:var(--color-ink-3)]">
                            {t('work.unassigned')}
                          </span>
                        )}
                      </td>
                    )}
                    <td className={td}>
                      <div className="flex items-center gap-1.5">
                        {p.status !== 'approved' && p.status !== 'exported' ? (
                          <button
                            type="button"
                            onClick={() => onApprovePage(p.id)}
                            className="btn btn-sm"
                            title={t('project.approveTitle')}
                          >
                            <IconCheck size={11} />
                            {t('project.approve')}
                          </button>
                        ) : (
                          <Badge tone={STATUS_TONE[p.status] ?? 'ok'}>
                            {statusLabel(p.status)}
                          </Badge>
                        )}
                        {canEdit && totalPages > 1 && (
                          <button
                            type="button"
                            onClick={() => onOpenMovePosition([p.id])}
                            className="btn btn-sm whitespace-nowrap"
                            aria-label={t('reorder.moveToPositionFor', { page: label })}
                            title={t('reorder.moveToPosition')}
                          >
                            {t('reorder.moveToPosition')}
                          </button>
                        )}
                        {canEdit && (
                          <button
                            type="button"
                            onClick={() => onDeletePage(p.id)}
                            className="btn btn-sm text-[color:var(--color-sig-text)]"
                            aria-label={t('project.deletePageLabel', { path: label })}
                            title={t('common.delete')}
                          >
                            <IconTrash size={11} />
                            <span>{t('common.delete')}</span>
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </DataTable>
        ) : (
          <div className="flex flex-col items-start gap-2 p-6">
            <IconScan size={22} />
            <p className="text-sm font-semibold">
              {t(pageQuery ? 'recognition.noFilteredPages' : 'project.emptyTitle')}
            </p>
          </div>
        )}
        {filteredPages.length > pageLimit && (
          <button type="button" className="btn m-3" onClick={onShowMore}>
            {t('recognition.showMorePages', { n: filteredPages.length - pageLimit })}
          </button>
        )}
      </Module>
    </fieldset>
  )
}
