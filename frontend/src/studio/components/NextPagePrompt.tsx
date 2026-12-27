/**
 * Without a page the Studio proposes the next one, instead of a generic invitation to "choose
 * project and page" even when the project is chosen.
 */
import { useI18n } from '../../i18n'

export default function NextPagePrompt({
  hasProject,
  name,
  reason,
  onOpen,
}: {
  hasProject: boolean
  /** The page proposed; undefined when there is none. */
  name?: string
  /** Why this page, when the queue says so. */
  reason?: string
  onOpen: () => void
}) {
  const { t } = useI18n()
  return (
    <div className="flex h-full items-center justify-center p-6">
      {name != null ? (
        <div className="max-w-[46ch] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-4">
          <span className="lbl">{t('annotate.nextTask')}</span>
          <div className="mono truncate text-[13px] font-semibold">{name}</div>
          {reason && <p className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">{reason}</p>}
          <button type="button" className="btn btn-primary mt-3" onClick={onOpen}>
            {t('annotate.openNextTask')}
          </button>
          <p className="mt-2 text-[11px] text-[color:var(--color-ink-3)]">
            {t('annotate.pickPageHint')}
          </p>
        </div>
      ) : (
        <p className="text-sm text-[color:var(--color-ink-3)]">
          {hasProject ? t('annotate.pickPageHint') : t('annotate.selectHint')}
        </p>
      )}
    </div>
  )
}
