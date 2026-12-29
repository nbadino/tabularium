/**
 * Compact modal dialog for moving one or more selected pages to a 1-based target position.
 */
import type { SubmitEvent } from 'react'
import { useId, useState } from 'react'
import { useI18n } from '../i18n'
import { ErrorNotice, Field, Modal } from './ui'

export default function MovePositionDialog({
  count,
  totalPages,
  currentPosition,
  busy,
  error,
  onDismissError,
  onSubmit,
  onClose,
}: {
  count: number
  totalPages: number
  currentPosition?: number | null
  busy: boolean
  error?: unknown
  onDismissError?: () => void
  onSubmit: (targetPosition: number) => void
  onClose: () => void
}) {
  const { t, tn } = useI18n()
  const formId = useId()
  const [value, setValue] = useState(() => String(currentPosition ?? 1))

  const parsed = Number(value)
  const valid =
    value.trim() !== '' && Number.isInteger(parsed) && parsed >= 1 && parsed <= totalPages

  const handleSubmit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!valid || busy) return
    onSubmit(parsed)
  }

  return (
    <Modal
      title={tn('reorder.dialogTitle', count)}
      onClose={() => !busy && onClose()}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="btn">
            {t('common.cancel')}
          </button>
          <button type="submit" form={formId} disabled={!valid || busy} className="btn btn-primary">
            {tn('reorder.submit', count)}
          </button>
        </>
      }
    >
      {error != null && (
        <div className="px-3 pt-3">
          <ErrorNotice error={error} onDismiss={onDismissError} />
        </div>
      )}
      <form id={formId} onSubmit={handleSubmit} className="p-3">
        {currentPosition != null && (
          <p className="mono mb-2 text-[12px] tabular-nums text-[color:var(--color-ink-2)]">
            {t('reorder.currentPosition', { position: currentPosition })}
          </p>
        )}
        <Field
          label={t('reorder.targetPosition')}
          hint={t('reorder.rangeHint', { max: totalPages })}
        >
          <input
            type="number"
            min={1}
            max={totalPages}
            step={1}
            required
            autoFocus
            value={value}
            onChange={(e) => setValue(e.target.value)}
            onFocus={(e) => e.currentTarget.select()}
            className="fld mono tabular-nums"
          />
        </Field>
      </form>
    </Modal>
  )
}
