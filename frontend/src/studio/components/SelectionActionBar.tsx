import { IconCheck, IconTrash } from '../../app/icons'
import { Select } from '../../app/ui'
import { useI18n } from '../../i18n'
import { labelName } from '../../i18n/labelName'
import type { LabelDef } from '../../lib/types'
import type { DisplayBlock } from '../types'

export interface SelectionActionBarProps {
  selectedBlocks: DisplayBlock[]
  labels: LabelDef[]
  canMerge: boolean
  onBulkLabel?: (ids: string[], label: string) => void
  onBulkConfirmed?: (ids: string[], confirmed: boolean) => void
  onMerge?: () => void
  onDelete?: (ids: string[]) => void
  onDeselect: () => void
  onAnnounce?: (message: string) => void
  /** Lift above bottom-right viewport controls when canvas width is narrow. */
  lifted?: boolean
}

/**
 * Floating contextual action bar anchored at the bottom-center of the Studio canvas whenever two
 * or more blocks are selected. Keeps bulk cleanup actions one click away without crowding the
 * single-row top toolbar.
 */
export default function SelectionActionBar({
  selectedBlocks,
  labels,
  canMerge,
  onBulkLabel,
  onBulkConfirmed,
  onMerge,
  onDelete,
  onDeselect,
  onAnnounce,
  lifted = false,
}: SelectionActionBarProps) {
  const { t } = useI18n()
  if (selectedBlocks.length < 2) return null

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

  return (
    <div
      role="toolbar"
      aria-label={t('annotate.selectionBarAria')}
      data-testid="selection-action-bar"
      className={`float-layer absolute left-1/2 z-20 flex w-max max-w-[calc(100%-1rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1.5 px-2.5 py-1.5 ${
        lifted ? 'bottom-12' : 'bottom-3'
      }`}
    >
      <span className="mono whitespace-nowrap px-1 text-[11px] font-medium text-[color:var(--color-ink)]">
        {t('annotate.selectedCount', { n: count })}
      </span>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-[color:var(--color-rule)]" />
      {onBulkLabel && labels.length > 0 && (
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
      {onBulkConfirmed && (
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
      {canMerge && onMerge && (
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
