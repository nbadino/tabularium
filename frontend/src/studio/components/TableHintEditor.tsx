import { useEffect, useState } from 'react'
import { useInference } from '../../app/inference'
import { useLiveAnnounce } from '../../app/LiveAnnouncer'
import { ErrorNotice, Field, SkeletonLines } from '../../app/ui'
import { useUnsavedChanges } from '../../app/unsavedChanges'
import { useI18n } from '../../i18n'
import { apiGet, apiPut } from '../../lib/api'
import type { TableHintOut } from '../../lib/types'

/**
 * The project's table schema hint (see backend `services/table_hint.py`).
 *
 * Free text appended to the table recognition prompt of the models that accept it. The box at the
 * bottom says whether the active model uses it: the engines with a protocol prompt (Paddle,
 * MinerU, Qwen `qwenvl html`) ignore it, and saying so avoids attributing to the hint an
 * improvement that did not happen.
 */
export default function TableHintEditor({ projectId }: { projectId: number }) {
  const { t } = useI18n()
  const announce = useLiveAnnounce()
  const inference = useInference()
  const [state, setState] = useState<TableHintOut | null>(null)
  const [draft, setDraft] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [saved, setSaved] = useState(false)

  useUnsavedChanges(state !== null && draft !== state.hint)

  useEffect(() => {
    setState(null)
    setSaved(false)
    apiGet<TableHintOut>(`/projects/${projectId}/table-hint`)
      .then((r) => {
        setState(r)
        setDraft(r.hint)
      })
      .catch(setError)
  }, [projectId])

  const save = async () => {
    setError(null)
    try {
      const r = await apiPut<TableHintOut>(`/projects/${projectId}/table-hint`, { hint: draft })
      setState(r)
      setDraft(r.hint)
      setSaved(true)
      announce(t('tableHint.saved'))
    } catch (e) {
      setError(e)
    }
  }

  return (
    <div className="p-3">
      {error != null && (
        <div className="mb-2">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}
      {!state ? (
        <SkeletonLines lines={4} label={t('common.loading')} />
      ) : (
        <>
          <p className="mb-2 text-[11px] text-[color:var(--color-ink-3)]">{t('tableHint.intro')}</p>
          <Field label={t('tableHint.tab')}>
            <textarea
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value)
                setSaved(false)
              }}
              rows={6}
              placeholder={t('tableHint.placeholder')}
              className="fld w-full resize-y font-mono text-[12px]"
            />
          </Field>
          <div className="mt-2 flex items-center gap-2">
            <button type="button" onClick={() => void save()} className="btn btn-sm btn-primary">
              {t('tableHint.save')}
            </button>
            {saved && (
              <span role="status" className="text-[11px] text-[color:var(--color-ink-3)]">
                {t('tableHint.saved')}
              </span>
            )}
          </div>
          <p className="mt-3 text-[11px] text-[color:var(--color-ink-3)]">
            {state.active_model == null ||
            !inference.enabled ||
            (inference.configured && !inference.available)
              ? t('tableHint.noModel')
              : state.accepts_hint
                ? t('tableHint.accepts', { model: state.active_model })
                : t('tableHint.ignores', { model: state.active_model })}
          </p>
        </>
      )}
    </div>
  )
}
