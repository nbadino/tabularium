import { useEffect, useRef, useState } from 'react'

export interface NumericDraftInputProps {
  /** Committed numeric value displayed when the field is not actively being edited. */
  value: number
  /** Called only on Enter or blur when the draft parses to a finite number different from `value`. */
  onCommit: (next: number) => void
  /**
   * Optional entity identity key (e.g. block id, vertex index, point id).
   * Changing `resetKey` or `value` discards any in-progress draft.
   */
  resetKey?: string | number
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  'aria-label': string
  title?: string
  className?: string
  id?: string
}

/**
 * Reusable numeric input that buffers keystrokes in local string draft state and commits
 * a parsed finite number only on `Enter` or `blur`. Pressing `Escape` or committing an
 * empty/invalid draft reverts cleanly to the last committed value without invoking `onCommit`.
 */
export default function NumericDraftInput({
  value,
  onCommit,
  resetKey,
  min,
  max,
  step,
  disabled = false,
  'aria-label': ariaLabel,
  title,
  className,
  id,
}: NumericDraftInputProps) {
  const [draft, setDraft] = useState<string | null>(null)
  const draftRef = useRef<string | null>(null)
  const skipNextBlurCommitRef = useRef(false)

  const updateDraft = (next: string | null) => {
    draftRef.current = next
    setDraft(next)
  }

  useEffect(() => {
    draftRef.current = null
    setDraft(null)
  }, [value, resetKey, disabled])

  const commit = () => {
    const current = draftRef.current
    if (current === null) return
    updateDraft(null)
    const trimmed = current.trim()
    if (trimmed === '') return
    const parsed = Number(trimmed)
    if (!Number.isFinite(parsed)) return
    if (parsed !== value) {
      onCommit(parsed)
    }
  }

  return (
    <input
      id={id}
      type="number"
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      value={draft ?? String(value)}
      onFocus={() => {
        if (draftRef.current === null) {
          updateDraft(String(value))
        }
      }}
      onChange={(e) => updateDraft(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          commit()
        } else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          skipNextBlurCommitRef.current = true
          updateDraft(null)
          e.currentTarget.blur()
        }
      }}
      onBlur={() => {
        if (skipNextBlurCommitRef.current) {
          skipNextBlurCommitRef.current = false
          updateDraft(null)
          return
        }
        commit()
      }}
      aria-label={ariaLabel}
      title={title}
      className={className}
    />
  )
}
