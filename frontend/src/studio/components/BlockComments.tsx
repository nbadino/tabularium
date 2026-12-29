/**
 * Collapsible per-block editorial comment thread.
 *
 * Works both with authentication enabled (showing the logged-in username) and in
 * single-user local mode (server defaults author to `local`).
 */
import { useState } from 'react'
import { ErrorNotice } from '../../app/ui'
import { useI18n } from '../../i18n'
import { formatDateTime } from '../../lib/dates'
import type { BlockComment } from '../../lib/types'

export interface BlockCommentsProps {
  comments: BlockComment[]
  open: boolean
  onToggleOpen: () => void
  onCreateComment: (body: string) => Promise<unknown>
  onToggleResolved: (commentId: number, resolved: boolean) => Promise<unknown>
  onDeleteComment?: (commentId: number) => Promise<unknown>
}

export default function BlockComments({
  comments,
  open,
  onToggleOpen,
  onCreateComment,
  onToggleResolved,
  onDeleteComment,
}: BlockCommentsProps) {
  const { t, locale } = useI18n()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const openCount = comments.filter((c) => !c.resolved).length

  const submit = async () => {
    const body = draft.trim()
    if (!body || busy) return
    setBusy(true)
    setError(null)
    try {
      await onCreateComment(body)
      setDraft('')
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const toggleResolved = async (comment: BlockComment) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await onToggleResolved(comment.id, !comment.resolved)
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (commentId: number) => {
    if (!onDeleteComment || busy) return
    setBusy(true)
    setError(null)
    try {
      await onDeleteComment(commentId)
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="mt-2.5 border-t border-[color:var(--color-rule)] pt-2">
      <button
        type="button"
        onClick={onToggleOpen}
        aria-expanded={open}
        className="flex w-full items-center gap-1.5 text-left text-[11px] font-medium text-[color:var(--color-ink-2)] hover:text-[color:var(--color-ink)]"
      >
        <span aria-hidden="true" className="mono text-2xs">
          {open ? '▾' : '▸'}
        </span>
        <span>{t('comments.heading', { count: openCount > 0 ? openCount : comments.length })}</span>
      </button>

      {open && (
        <div className="mt-2 space-y-2">
          {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
          {comments.map((comment) => (
            <div
              key={comment.id}
              className={`rounded border px-2.5 py-2 text-[12px] ${
                comment.resolved
                  ? 'border-[color:var(--color-rule)] bg-[color:var(--color-fill)] opacity-70'
                  : 'border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)]'
              }`}
            >
              <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[color:var(--color-ink-2)]">
                <span className="truncate font-medium">
                  {comment.author} · {formatDateTime(comment.created_at, locale)}
                  {comment.resolved && (
                    <span className="ml-1.5 rounded bg-[color:var(--color-fill)] px-1 py-0.5 text-2xs text-[color:var(--color-ok)]">
                      {t('comments.resolvedBadge')}
                    </span>
                  )}
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => void toggleResolved(comment)}
                    className="font-medium text-[color:var(--color-sig)] hover:underline"
                  >
                    {comment.resolved ? t('comments.reopen') : t('comments.resolve')}
                  </button>
                  {onDeleteComment && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void remove(comment.id)}
                      aria-label={t('comments.delete')}
                      className="text-[color:var(--color-ink-3)] hover:text-[color:var(--color-sig-text)]"
                    >
                      ×
                    </button>
                  )}
                </span>
              </div>
              <p className="whitespace-pre-wrap break-words text-[12px] text-[color:var(--color-ink)]">
                {comment.body}
              </p>
            </div>
          ))}

          <form
            onSubmit={(e) => {
              e.preventDefault()
              void submit()
            }}
            className="flex items-center gap-1.5"
          >
            <input
              type="text"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              disabled={busy}
              placeholder={t('comments.placeholder')}
              aria-label={t('comments.inputAria')}
              className="fld min-w-0 flex-1 !py-1 text-[12px]"
            />
            {draft.trim().length > 0 && (
              <button type="submit" disabled={busy} className="btn btn-sm btn-primary shrink-0">
                {t('comments.post')}
              </button>
            )}
          </form>
        </div>
      )}
    </div>
  )
}
