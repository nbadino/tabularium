/** What floats over the scan: the save state, someone else's changes, and the short notices. */

import type { ReactNode } from 'react'
import { useEffect } from 'react'
import { IconCheck, IconClose } from '../../app/icons'
import { useLiveAnnounce } from '../../app/LiveAnnouncer'
import { useI18n } from '../../i18n'
import type { SaveStatus } from '../types'

/**
 * The save state stays still in the corner of the sheet, not in the bar: when its word changed
 * its width changed too, and it made the bar wrap.
 */
export function SaveState({
  state,
  dirty,
  onSave,
  onReload,
}: {
  state: SaveStatus['state']
  /** Something is not on the server yet, drafts included. */
  dirty: boolean
  onSave: () => void
  /** Take the server's version, after a conflict. */
  onReload: () => void
}) {
  const { t } = useI18n()
  return (
    <div
      className="pointer-events-auto absolute right-3 top-3 z-10 flex items-center gap-1.5 rounded-full border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-2.5 py-0.5 text-[11px] empty:hidden"
      aria-live="polite"
    >
      {state === 'saving' && (
        <span className="text-[color:var(--color-ink-2)]">{t('annotate.saving')}</span>
      )}
      {state !== 'saving' && dirty && (
        <span className="text-[color:var(--color-warn)]">{t('annotate.unsaved')}</span>
      )}
      {state === 'saved' && !dirty && (
        <span className="flex items-center gap-1 text-[color:var(--color-ok)]">
          <IconCheck size={11} />
          {t('annotate.saved')}
        </span>
      )}
      {state === 'error' && (
        <span className="flex items-center gap-1.5 text-[color:var(--color-sig-text)]">
          {t('annotate.saveFailed')}
          <button type="button" onClick={onSave} className="btn btn-sm">
            {t('annotate.retry')}
          </button>
        </span>
      )}
      {state === 'conflict' && (
        <span className="flex items-center gap-1.5 text-[color:var(--color-sig-text)]">
          {t('annotate.conflictRemote')}
          <button type="button" onClick={onReload} className="btn btn-sm">
            {t('annotate.conflictReload')}
          </button>
        </span>
      )}
    </div>
  )
}

/** Someone else saved while there is unsaved work here: the person chooses. */
export function RemoteChange({
  name,
  onLoad,
  onDismiss,
}: {
  name: string
  onLoad: () => void
  onDismiss: () => void
}) {
  const { t } = useI18n()
  return (
    <div
      role="status"
      className="pointer-events-auto absolute right-3 top-12 z-10 flex items-center gap-2 rounded-full border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-2.5 py-0.5 text-[11px] text-[color:var(--color-warn)]"
    >
      <span>{t('live.remoteChanged', { name })}</span>
      <button type="button" onClick={onLoad} className="btn btn-sm">
        {t('live.loadRemote')}
      </button>
      <button type="button" onClick={onDismiss} className="btn btn-sm">
        {t('common.cancel')}
      </button>
    </div>
  )
}

/** What the prefill did to the page. */
export function PrefillNotice({ children, onClose }: { children: ReactNode; onClose: () => void }) {
  const { t } = useI18n()
  return (
    <div
      className="float-layer absolute left-3 top-3 z-20 flex max-w-md items-start gap-2 border border-[color:var(--color-ok)] bg-[color:var(--color-ok-wash)] p-2.5 text-xs text-[color:var(--color-ok)]"
      role="status"
    >
      <span className="min-w-0 flex-1">{children}</span>
      <button
        type="button"
        onClick={onClose}
        aria-label={t('common.close')}
        title={t('common.close')}
        className="btn btn-sm shrink-0 text-[color:var(--color-ok)]"
      >
        <IconClose size={12} />
        <span>{t('common.close')}</span>
      </button>
    </div>
  )
}

/** A deletion can be taken back at the user's own pace until undone, dismissed, or superseded. */
export function DeleteToast({
  label,
  count,
  onUndo,
  onDismiss,
}: {
  label: string
  count?: number
  onUndo: () => void
  onDismiss: () => void
}) {
  const { t, tn } = useI18n()
  const announce = useLiveAnnounce()
  const message =
    count != null && count > 1
      ? tn('annotate.deleteBulkToast', count)
      : t('annotate.deleteToast', { label })

  useEffect(() => {
    announce(message)
  }, [announce, message])

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      e.preventDefault()
      onDismiss()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onDismiss])

  return (
    <div className="float-layer absolute bottom-14 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 px-3 py-2 text-xs text-[color:var(--color-ink)]">
      <span>{message}</span>
      <button type="button" onClick={onUndo} className="btn btn-sm">
        {t('annotate.undo')}
      </button>
      <button
        type="button"
        onClick={onDismiss}
        aria-label={t('annotate.dismiss')}
        className="btn btn-sm"
      >
        <IconClose size={11} />
        {t('annotate.dismiss')}
      </button>
    </div>
  )
}

export function DoneToast({ children }: { children: ReactNode }) {
  return (
    <div
      role="status"
      className="float-layer absolute bottom-14 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 border border-[color:var(--color-ok)] bg-[color:var(--color-ok-wash)] px-3 py-2 text-xs text-[color:var(--color-ok)]"
    >
      <IconCheck size={12} />
      <span>{children}</span>
    </div>
  )
}
