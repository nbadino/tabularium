import { useState } from 'react'
import {
  IconCheck,
  IconCopy,
  IconDown,
  IconNext,
  IconPrev,
  IconTrash,
  IconUp,
} from '../../app/icons'
import { Select } from '../../app/ui'
import { useI18n } from '../../i18n'
import { labelName } from '../../i18n/labelName'
import type { LabelDef } from '../../lib/types'
import type { DisplayBlock } from '../types'

const GROUP_MOVE_STEPS = [8, 20, 4] as const

export interface SelectionActionBarProps {
  selectedBlocks: DisplayBlock[]
  labels: LabelDef[]
  canMerge: boolean
  onMove?: (dx: number, dy: number) => void
  onBulkLabel?: (ids: string[], label: string) => void
  onBulkConfirmed?: (ids: string[], confirmed: boolean) => void
  onCopy?: (ids: string[]) => number | undefined
  onDuplicate?: (ids: string[]) => string[] | undefined
  onMerge?: () => void
  onDelete?: (ids: string[]) => void
  onDeselect: () => void
  onAnnounce?: (message: string) => void
  /** Lift above bottom-right viewport controls when canvas width is narrow (floating variant). */
  lifted?: boolean
  /** Floating overlay on canvas vs flush bar inside the docked Studio contextual sub-bar. */
  variant?: 'floating' | 'docked'
}

/**
 * Contextual action bar for the selected blocks, docked in the Studio contextual sub-bar or
 * floating. Exposes Copy and Duplicate for any selection and bulk cleanup actions (move, class,
 * confirm, merge) when two or more blocks are selected.
 */
export default function SelectionActionBar({
  selectedBlocks,
  labels,
  canMerge,
  onMove,
  onBulkLabel,
  onBulkConfirmed,
  onCopy,
  onDuplicate,
  onMerge,
  onDelete,
  onDeselect,
  onAnnounce,
  lifted = false,
  variant = 'floating',
}: SelectionActionBarProps) {
  const { t, tn } = useI18n()
  const [stepIdx, setStepIdx] = useState(0)
  const isMulti = selectedBlocks.length >= 2
  const hasSingleActions = selectedBlocks.length === 1 && Boolean(onCopy || onDuplicate)
  if (!isMulti && !hasSingleActions) return null

  const moveStep = GROUP_MOVE_STEPS[stepIdx]

  const ids = selectedBlocks.map((b) => b.id)
  const count = ids.length
  const uniqueLabels = new Set(selectedBlocks.map((b) => b.label))
  const sharedLabel = uniqueLabels.size === 1 ? selectedBlocks[0].label : ''
  const allConfirmed = selectedBlocks.every((b) => b.confirmed)

  const classOptions = [
    ...(sharedLabel ? [] : [{ value: '', label: t('annotate.bulkClassMixed'), disabled: true }]),
    ...labels.map((l) => ({
      value: l.name,
      label:
        sharedLabel === l.name
          ? t('annotate.bulkClassLabel', { label: labelName(l.name) })
          : labelName(l.name),
    })),
  ]

  const containerClass =
    variant === 'docked'
      ? 'flex flex-wrap items-center gap-1.5'
      : `float-layer absolute left-1/2 z-20 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1.5 px-2.5 py-1.5 ${
          lifted ? 'bottom-12' : 'bottom-3'
        }`

  return (
    <div
      role="toolbar"
      aria-label={t('annotate.selectionBarAria')}
      data-testid="selection-action-bar"
      className={containerClass}
    >
      <span className="mono whitespace-nowrap px-1 text-[11px] font-medium text-[color:var(--color-ink)]">
        {t('annotate.selectedCount', { n: count })}
      </span>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[color:var(--color-rule)]" />
      {isMulti && onMove && (
        <>
          <div
            role="group"
            aria-label={t('annotate.bulkMoveGroupAria')}
            className="inline-flex items-center gap-0.5"
          >
            <button
              type="button"
              className="btn btn-sm"
              aria-label={t('annotate.bulkMoveLeft')}
              title={t('annotate.bulkMoveLeft')}
              onClick={() => onMove(-moveStep, 0)}
            >
              <IconPrev size={11} />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              aria-label={t('annotate.bulkMoveUp')}
              title={t('annotate.bulkMoveUp')}
              onClick={() => onMove(0, -moveStep)}
            >
              <IconUp size={11} />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              aria-label={t('annotate.bulkMoveDown')}
              title={t('annotate.bulkMoveDown')}
              onClick={() => onMove(0, moveStep)}
            >
              <IconDown size={11} />
            </button>
            <button
              type="button"
              className="btn btn-sm"
              aria-label={t('annotate.bulkMoveRight')}
              title={t('annotate.bulkMoveRight')}
              onClick={() => onMove(moveStep, 0)}
            >
              <IconNext size={11} />
            </button>
            <button
              type="button"
              className="btn btn-sm mono whitespace-nowrap"
              aria-label={t('annotate.bulkMoveStepAria', { step: moveStep })}
              title={t('annotate.bulkMoveStepAria', { step: moveStep })}
              onClick={() => setStepIdx((i) => (i + 1) % GROUP_MOVE_STEPS.length)}
            >
              {moveStep}px
            </button>
          </div>
          <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[color:var(--color-rule)]" />
        </>
      )}
      {isMulti && onBulkLabel && labels.length > 0 && (
        <Select
          value={sharedLabel}
          onChange={(nextLabel) => {
            if (!nextLabel) return
            onBulkLabel(ids, nextLabel)
            onAnnounce?.(
              t('canvas.announceBlocksLabelChanged', {
                label: labelName(nextLabel),
                n: count,
              }),
            )
          }}
          ariaLabel={t('annotate.bulkClassAria')}
          title={t('annotate.bulkClassAria')}
          className="fld !h-7 !w-auto !py-0 text-[12px]"
          options={classOptions}
        />
      )}
      {isMulti && onBulkConfirmed && (
        <button
          type="button"
          onClick={() => {
            const nextConfirmed = !allConfirmed
            onBulkConfirmed(ids, nextConfirmed)
            onAnnounce?.(
              t(
                nextConfirmed
                  ? 'canvas.announceBlocksConfirmed'
                  : 'canvas.announceBlocksUnconfirmed',
                { n: count },
              ),
            )
          }}
          aria-pressed={allConfirmed}
          className={`btn btn-sm whitespace-nowrap ${allConfirmed ? '' : 'btn-primary'}`}
        >
          <IconCheck size={12} />
          <span>{allConfirmed ? t('annotate.bulkUnconfirm') : t('annotate.bulkConfirm')}</span>
        </button>
      )}
      {onCopy && (
        <button
          type="button"
          onClick={() => {
            const copied = onCopy(ids)
            const total = typeof copied === 'number' ? copied : count
            if (total > 0) onAnnounce?.(tn('canvas.announceBlocksCopied', total))
          }}
          title={t('annotate.copyBlocksTitle')}
          className="btn btn-sm whitespace-nowrap"
        >
          <IconCopy size={12} />
          <span>{t('annotate.copyBlocks')}</span>
        </button>
      )}
      {onDuplicate && (
        <button
          type="button"
          onClick={() => {
            const created = onDuplicate(ids)
            const total = Array.isArray(created) ? created.length : count
            if (total > 0) onAnnounce?.(tn('canvas.announceBlocksDuplicated', total))
          }}
          title={t('annotate.duplicateBlocksTitle')}
          className="btn btn-sm whitespace-nowrap"
        >
          <span>{t('annotate.duplicateBlocks')}</span>
        </button>
      )}
      {isMulti && canMerge && onMerge && (
        <button
          type="button"
          onClick={() => {
            onMerge()
            onAnnounce?.(t('canvas.announceBlocksMerged', { n: count }))
          }}
          className="btn btn-sm whitespace-nowrap"
        >
          {t('annotate.merge')}
        </button>
      )}
      {onDelete && (
        <button
          type="button"
          onClick={() => onDelete(ids)}
          aria-label={t('annotate.bulkDeleteAria', { n: count })}
          title={t('annotate.bulkDeleteAria', { n: count })}
          className="btn btn-sm whitespace-nowrap text-[color:var(--color-sig-text)]"
        >
          <IconTrash size={12} />
          <span>{t('common.delete')}</span>
        </button>
      )}
      <button
        type="button"
        onClick={onDeselect}
        className="btn btn-sm whitespace-nowrap text-[color:var(--color-ink-2)]"
      >
        {t('annotate.deselect')}
      </button>
    </div>
  )
}
