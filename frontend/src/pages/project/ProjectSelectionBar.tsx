import type { Dispatch, SetStateAction, SubmitEvent } from 'react'
import { BulkAssignControls } from '../../app/BulkWorkAssign'
import {
  IconReset,
  IconRotate180,
  IconRotateCcw,
  IconRotateCw,
  IconSliders,
  IconTrash,
} from '../../app/icons'
import { BulkTagsMenu } from '../../app/PageTagComponents'
import { Field, Menu, Select } from '../../app/ui'
import { tn, useI18n } from '../../i18n'
import type {
  BatchTransformAngle,
  BatchTransformOperation,
  CollectionItem,
  CollectionsOverview,
  PageItem,
  PageTagItem,
  WorkMember,
} from '../../lib/types'
import { MANUAL_PAGE_STATUSES, PAGE_TYPES } from '../../lib/types'
import { pageTypeLabel, statusLabel } from '../../lib/vocab'

export interface BulkDraft {
  issue_date: string
  issue_no: string
  page_type: string
  status: string
}

interface ProjectSelectionBarProps {
  selected: Set<number>
  totalPages: number
  view: 'thumbs' | 'table'
  collections: CollectionsOverview | null
  hasCollections: boolean
  reorderBusy: boolean
  coverCandidate: PageItem | null
  coverCollection: CollectionItem | null
  showBulkAssign: boolean
  workMembers: WorkMember[]
  bulkAssignee: string
  bulkReviewer: string
  onBulkAssigneeChange: (value: string) => void
  onBulkReviewerChange: (value: string) => void
  bulkAssignBusy: boolean
  onBulkAssignApply: () => void
  approveBusy: boolean
  bulkDraft: BulkDraft
  setBulkDraft: Dispatch<SetStateAction<BulkDraft>>
  bulkBusy: boolean
  hasBulkDraft: boolean
  onMovePages: (pageIds: number[], target: number | null) => void
  onCreateCollection: () => void
  onOpenMovePosition: (pageIds: number[]) => void
  tags: PageTagItem[]
  selectedPages: PageItem[]
  tagBusy: boolean
  onApplyTags: (addTagIds: number[], removeTagIds: number[]) => Promise<void>
  onManageTags: () => void
  transformRunning: boolean
  selectedAnnotatedCount: number
  onTransform: (operation: BatchTransformOperation, angle?: BatchTransformAngle | null) => void
  onSetCover: (collectionId: number, pageId: number) => void
  onApproveSelected: (pageIds: number[]) => void
  onSetGoldSet: () => void
  onDeleteSelected: (pageIds: number[]) => void
  onClearSelection: () => void
  onApplyBulk: (e: SubmitEvent<HTMLFormElement>) => void
}

export function ProjectSelectionBar({
  selected,
  totalPages,
  view,
  collections,
  hasCollections,
  reorderBusy,
  coverCandidate,
  coverCollection,
  showBulkAssign,
  workMembers,
  bulkAssignee,
  bulkReviewer,
  onBulkAssigneeChange,
  onBulkReviewerChange,
  bulkAssignBusy,
  onBulkAssignApply,
  approveBusy,
  bulkDraft,
  setBulkDraft,
  bulkBusy,
  hasBulkDraft,
  onMovePages,
  onCreateCollection,
  onOpenMovePosition,
  tags,
  selectedPages,
  tagBusy,
  onApplyTags,
  onManageTags,
  transformRunning,
  selectedAnnotatedCount,
  onTransform,
  onSetCover,
  onApproveSelected,
  onSetGoldSet,
  onDeleteSelected,
  onClearSelection,
  onApplyBulk,
}: ProjectSelectionBarProps) {
  const { t } = useI18n()
  const ids = [...selected]

  return (
    <div
      data-testid="selection-bar"
      className="mb-3 rounded-[var(--radius-lg)] border border-[color:var(--color-ink)] bg-[color:var(--color-sheet)] px-3 py-2 text-sm"
    >
      <div className="flex flex-wrap items-center gap-2">
        <b className="font-semibold">{tn('collections.selected', selected.size)}</b>
        <Menu label={t('collections.moveTo')} align="left">
          {collections?.collections.map((c) => (
            <button
              key={c.id}
              type="button"
              className="menu-item"
              onClick={() => onMovePages(ids, c.id)}
            >
              {c.name}
            </button>
          ))}
          <button type="button" className="menu-item italic" onClick={() => onMovePages(ids, null)}>
            {t('collections.none')}
          </button>
          <button
            type="button"
            className="menu-item text-[color:var(--color-sig-text)]"
            onClick={onCreateCollection}
          >
            + {tn('collections.createWithSelection', selected.size)}
          </button>
        </Menu>
        <BulkTagsMenu
          tags={tags}
          selectedPages={selectedPages}
          busy={tagBusy}
          onApply={onApplyTags}
          onManageTags={onManageTags}
        />
        <button
          type="button"
          className="btn btn-sm border-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)] text-[color:var(--color-sig-text)]"
          disabled={reorderBusy || totalPages < 2}
          onClick={() => onOpenMovePosition(ids)}
        >
          {t('reorder.moveToPosition')}
        </button>
        <Menu
          align="left"
          label={
            <span className="inline-flex items-center gap-1.5">
              <IconRotate180 size={12} />
              <span>{t('batchTransform.menu')}</span>
            </span>
          }
        >
          <button
            type="button"
            className="menu-item flex items-center gap-2"
            disabled={transformRunning}
            onClick={() => onTransform('rotate', 270)}
          >
            <IconRotateCcw size={13} />
            <span>{t('batchTransform.rotate90Ccw')}</span>
          </button>
          <button
            type="button"
            className="menu-item flex items-center gap-2"
            disabled={transformRunning}
            onClick={() => onTransform('rotate', 90)}
          >
            <IconRotateCw size={13} />
            <span>{t('batchTransform.rotate90Cw')}</span>
          </button>
          <button
            type="button"
            className="menu-item flex items-center gap-2"
            disabled={transformRunning}
            onClick={() => onTransform('rotate', 180)}
          >
            <IconRotate180 size={13} />
            <span>{t('batchTransform.rotate180')}</span>
          </button>
          <div className="my-1 border-t border-[color:var(--color-rule)]" role="separator" />
          <button
            type="button"
            className="menu-item flex items-center gap-2"
            disabled={transformRunning}
            onClick={() => onTransform('deskew', null)}
          >
            <IconSliders size={13} />
            <span>{t('batchTransform.autoDeskew')}</span>
          </button>
          <button
            type="button"
            className="menu-item flex items-center gap-2"
            disabled={transformRunning}
            onClick={() => onTransform('reset', null)}
          >
            <IconReset size={13} />
            <span>{t('batchTransform.reset')}</span>
          </button>
          {selectedAnnotatedCount > 0 && (
            <div className="mt-1 border-t border-[color:var(--color-rule)] px-2.5 py-1.5 text-2xs text-[color:var(--color-ink-2)]">
              {tn('batchTransform.annotatedSkipHint', selectedAnnotatedCount)}
            </div>
          )}
        </Menu>
        {coverCandidate &&
          coverCollection &&
          coverCollection.cover_page_id !== coverCandidate.id && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onSetCover(coverCollection.id, coverCandidate.id)}
            >
              {t('collections.useAsCover', { name: coverCollection.name })}
            </button>
          )}
        {showBulkAssign && (
          <BulkAssignControls
            className="flex flex-wrap items-center gap-1.5 border-l border-[color:var(--color-rule)] pl-2"
            members={workMembers}
            assignee={bulkAssignee}
            reviewer={bulkReviewer}
            onAssigneeChange={onBulkAssigneeChange}
            onReviewerChange={onBulkReviewerChange}
            busy={bulkAssignBusy}
            onApply={onBulkAssignApply}
            annotatorAriaLabel={t('work.annotator')}
            reviewerAriaLabel={t('work.reviewer')}
          />
        )}
        <button
          type="button"
          className="btn btn-sm"
          disabled={approveBusy}
          onClick={() => onApproveSelected(ids)}
        >
          {tn('project.approveSelected', selected.size)}
        </button>
        <button type="button" onClick={onSetGoldSet} className="btn btn-sm">
          {t('project.protectGold')}
        </button>
        {hasCollections && view === 'thumbs' && (
          <span className="text-xs text-[color:var(--color-ink-2)]">
            {tn('collections.dragHint', selected.size)}
          </span>
        )}
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button
            type="button"
            className="btn btn-sm btn-danger"
            onClick={() => onDeleteSelected(ids)}
          >
            <IconTrash size={12} />
            {tn('project.deletePages', selected.size)}
          </button>
          <button type="button" className="btn btn-sm" onClick={onClearSelection}>
            {t('project.deselect')}
          </button>
        </div>
      </div>
      {view === 'table' && (
        <form
          onSubmit={onApplyBulk}
          className="mt-2 border-t border-[color:var(--color-rule)] pt-2"
        >
          <div className="grid gap-2 sm:grid-cols-5 sm:items-end">
            <Field label={t('project.issueDate')}>
              <input
                type="date"
                value={bulkDraft.issue_date}
                onChange={(e) => setBulkDraft((d) => ({ ...d, issue_date: e.target.value }))}
                className="fld !py-1 !text-xs"
              />
            </Field>
            <Field label={t('project.issueYear')}>
              <input
                value={bulkDraft.issue_no}
                placeholder={t('project.issueNoPlaceholder')}
                onChange={(e) => setBulkDraft((d) => ({ ...d, issue_no: e.target.value }))}
                className="fld !py-1 !text-xs"
              />
            </Field>
            <Field label={t('project.pageType')}>
              <Select
                value={bulkDraft.page_type}
                onChange={(v) => setBulkDraft((d) => ({ ...d, page_type: v }))}
                ariaLabel={t('project.pageType')}
                className="fld"
                options={[
                  { value: '', label: t('project.noChange') },
                  ...PAGE_TYPES.map((type) => ({
                    value: type,
                    label: pageTypeLabel(type),
                  })),
                ]}
              />
            </Field>
            <Field label={t('project.status')}>
              <Select
                value={bulkDraft.status}
                onChange={(v) => setBulkDraft((d) => ({ ...d, status: v }))}
                ariaLabel={t('project.status')}
                className="fld"
                options={[
                  { value: '', label: t('project.noChange') },
                  ...MANUAL_PAGE_STATUSES.map((s) => ({ value: s, label: statusLabel(s) })),
                ]}
              />
            </Field>
            <div>
              <button type="submit" disabled={bulkBusy || !hasBulkDraft} className="btn btn-sm">
                {t('project.applyBulk')}
              </button>
            </div>
          </div>
        </form>
      )}
    </div>
  )
}
