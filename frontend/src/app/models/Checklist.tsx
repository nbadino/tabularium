/**
 * Checklist of the configuration steps (local, Vast.ai).
 *
 * An entry = number, title, written state, body. The state is never colour alone: the badge says
 * it in words and the number becomes ✓ when the entry is done. The waiting entries stay visible
 * but dimmed, so one can see what comes next without being able to touch it ahead of time.
 */
import type { ReactNode } from 'react'
import { Badge } from '../ui'

export type ChecklistState = 'done' | 'active' | 'waiting' | 'failed'

const TONE: Record<ChecklistState, 'ok' | 'progress' | 'neutral' | 'warn'> = {
  done: 'ok',
  active: 'progress',
  waiting: 'neutral',
  failed: 'warn',
}

export function ChecklistItem({
  n,
  title,
  state,
  stateLabel,
  aux,
  children,
}: {
  n: number
  title: string
  state: ChecklistState
  stateLabel: string
  /** Secondary action in the header (e.g. "Change" on an entry that is done). */
  aux?: ReactNode
  children?: ReactNode
}) {
  return (
    <li
      className="grid grid-cols-[2rem_1fr] gap-x-3 border-b border-[color:var(--color-rule)] py-3 last:border-b-0"
      aria-current={state === 'active' ? 'step' : undefined}
    >
      <span
        className={`flex h-7 w-7 items-center justify-center text-[13px] font-bold ${
          state === 'done'
            ? 'text-[color:var(--color-ok)]'
            : state === 'active'
              ? 'text-[color:var(--color-sig)]'
              : state === 'failed'
                ? 'text-[color:var(--color-warn)]'
                : 'text-[color:var(--color-ink-3)]'
        }`}
        aria-hidden
      >
        {state === 'done' ? '✓' : n}
      </span>
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`text-[14px] font-bold ${state === 'waiting' ? 'text-[color:var(--color-ink-3)]' : ''}`}
          >
            {title}
          </span>
          <Badge tone={TONE[state]}>{stateLabel}</Badge>
          {aux && <span className="ml-auto">{aux}</span>}
        </div>
        {children && (
          <div
            className={`mt-1 text-[12px] ${state === 'waiting' ? 'text-[color:var(--color-ink-3)]' : 'text-[color:var(--color-ink-2)]'}`}
          >
            {children}
          </div>
        )}
      </div>
    </li>
  )
}
