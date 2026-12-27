/** Shared workspace sections, controls and feedback. */
import { cloneElement, isValidElement, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { CSSProperties, InputHTMLAttributes, MouseEvent as ReactMouseEvent, ReactElement, ReactNode, RefObject } from 'react'
import { IconAlert, IconChevron, IconClose, IconEye, IconEyeOff, IconRetry, IconWarn } from './icons'
import { describeError } from '../lib/errors'
import type { StatusTone } from '../lib/vocab'
import { useI18n } from '../i18n'

/* ---------------------------------------------------------------- Module -- */

interface ModuleProps {
  /** Accessible section title. */
  tab: string
  /** Secondary heading emphasis. */
  quiet?: boolean
  /** Content aligned to the right in the header (counts, state, actions). */
  aux?: ReactNode
  /** Removes the body's padding: for tables and lists that draw their own rules. */
  flush?: boolean
  className?: string
  children: ReactNode
}

export function Module({
  tab,
  quiet,
  aux,
  flush,
  className = '',
  children,
}: ModuleProps) {
  return (
    <section className={`mod ${className}`} aria-label={tab}>
      <header className="mod-head">
        <h2 className={`mod-tab ${quiet ? 'mod-tab-quiet' : ''}`}>{tab}</h2>
        {aux && <div className="mod-head-aux">{aux}</div>}
      </header>
      <div className={flush ? 'mod-body-flush' : 'mod-body'}>{children}</div>
    </section>
  )
}

/* ------------------------------------------------------------ PageHeader -- */

/**
 * An operative title. No folded "Guide": a screen explains itself through its
 * empty states and labels (docs/UX_SIMPLIFICATION.md, principle 5); the user
 * guide is linked from the user menu.
 */
export function PageHeader({
  title,
  aux,
  className = 'mb-3 pb-2',
}: {
  title: ReactNode
  /** Content next to the title (version, counts). */
  aux?: ReactNode
  className?: string
}) {
  return (
    <div className={`page-heading ${className}`}>
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h1 className="text-[24px] font-bold leading-tight tracking-[-0.03em]">{title}</h1>
        <div className="ml-auto flex flex-wrap items-center gap-2">{aux}</div>
      </div>
    </div>
  )
}

/* ------------------------------------------------------- modulo a soffietto */

// Duration of `.collapse-out` in index.css.
const COLLAPSE_MS = 140

export function Collapsible({
  tab,
  quiet,
  aux,
  defaultOpen = false,
  children,
}: ModuleProps & { defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen)
  // On closing, the body stays mounted for the duration of `.collapse-out` (index.css); reopening
  // in the meantime cancels the closing.
  const [closing, setClosing] = useState(false)
  const closeTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(closeTimer.current), [])
  const toggle = () => {
    window.clearTimeout(closeTimer.current)
    if (open && !closing) {
      setClosing(true)
      closeTimer.current = window.setTimeout(() => {
        setOpen(false)
        setClosing(false)
      }, COLLAPSE_MS)
    } else {
      setOpen(true)
      setClosing(false)
    }
  }
  const expanded = open && !closing
  const id = useId()
  return (
    <section className="mod" aria-label={tab}>
      <h2 className="mod-head">
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          aria-controls={id}
          className="flex flex-1 items-stretch gap-2 text-left"
        >
          <span className={`mod-tab ${quiet ? 'mod-tab-quiet' : ''}`}>{tab}</span>
          <span className="mod-head-aux !ml-0 !px-0">
            <IconChevron
              size={12}
              className="transition-transform duration-150"
              style={{ transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)' }}
            />
          </span>
          {aux && <span className="mod-head-aux">{aux}</span>}
        </button>
      </h2>
      {open && (
        <div id={id} className={`mod-body ${closing ? 'collapse-out' : 'swap'}`}>
          {children}
        </div>
      )}
    </section>
  )
}

/* ----------------------------------------------------------------- Notice -- */

/**
 * An error shown the way this product shows it: what happened, and what to do now. The
 * exception's text lives behind "technical detail", where it serves those who debug and does not
 * scare those who are annotating.
 */
export function ErrorNotice({
  error,
  onDismiss,
  onRetry,
  retrying = false,
  retryLabel,
}: {
  error: unknown
  onDismiss?: () => void
  onRetry?: () => void
  retrying?: boolean
  retryLabel?: string
}) {
  const { t } = useI18n()
  const e = describeError(error)
  return (
    <div
      role="alert"
      className="mod notice-section notice-section-error"
      aria-label={t('errors.prefix', { title: e.titolo })}
    >
      <div className="mod-head">
        <span className="mod-tab">
          <IconAlert size={12} />
          {e.titolo}
        </span>
        {(onRetry || onDismiss) && (
          <div className="mod-head-aux">
            {onRetry && (
              <button
                type="button"
                onClick={onRetry}
                disabled={retrying}
                className="btn btn-sm"
              >
                <IconRetry size={11} />
                {retrying ? t('common.retrying') : (retryLabel ?? t('common.retry'))}
              </button>
            )}
            {onDismiss && (
              <button
                type="button"
                onClick={onDismiss}
                className="btn btn-sm"
                aria-label={t('errors.close')}
              >
                <IconClose size={11} />
                {t('common.close')}
              </button>
            )}
          </div>
        )}
      </div>
      <div className="mod-body">
        <p className="text-[13px] text-[color:var(--color-ink)]">{e.messaggio}</p>
        <p className="mt-1.5 text-[12px] text-[color:var(--color-ink-2)]">
          <b className="font-semibold text-[color:var(--color-ink)]">
            {t('errors.whatToDo')}
          </b>
          {e.suggerimento}
        </p>
        <details className="mt-2">
          <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
            {t('errors.technicalDetail')}
          </summary>
          <pre className="mono mt-1.5 max-h-32 overflow-auto rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[11px] leading-relaxed whitespace-pre-wrap">
            {e.dettaglio}
          </pre>
        </details>
      </div>
    </div>
  )
}

/** Non-blocking warning: the work goes on, but there is something to know. */
export function WarnNotice({
  title,
  children,
}: {
  title: string
  children: ReactNode
}) {
  return (
    <div className="mod notice-section">
      <div className="mod-head">
        <span className="mod-tab">
          <IconWarn size={12} />
          {title}
        </span>
      </div>
      <div className="mod-body text-[12px] text-[color:var(--color-ink-2)]">{children}</div>
    </div>
  )
}

/* ------------------------------------------------------------------- Menu -- */

/**
 * The rare actions behind a named button ("More ▾"): they stay one click away, written in full,
 * but do not take up the bar. It opens on click, never on hover; it closes with a click outside,
 * Esc or by choosing.
 */
/** It closes at once: navigation does not wait for an animation. */
function closeMenu(d: HTMLDetailsElement | null) {
  if (d) d.open = false
}

/** A click outside and Escape close the menu. */
function useDismiss(
  ref: RefObject<HTMLDetailsElement | null>,
  extraRef?: RefObject<HTMLElement | null>,
  onClose?: () => void,
) {
  useEffect(() => {
    const close = () => {
      closeMenu(ref.current)
      onClose?.()
    }
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        ref.current?.open &&
        !ref.current.contains(target) &&
        !extraRef?.current?.contains(target)
      ) {
        close()
      }
    }
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !ref.current?.open) return
      const active = document.activeElement
      const inside =
        (active != null && ref.current.contains(active)) ||
        (active != null && Boolean(extraRef?.current?.contains(active)))
      if (inside) {
        e.preventDefault()
        e.stopPropagation()
        close()
        ref.current.querySelector('summary')?.focus()
      } else {
        close()
      }
    }
    const details = ref.current
    details?.addEventListener('keydown', onEscape)
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onEscape)
    return () => {
      details?.removeEventListener('keydown', onEscape)
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onEscape)
    }
  }, [ref, extraRef, onClose])
}

/** Consistent closing for summary, Escape and the choice of an entry. */
function onSummaryClick(e: ReactMouseEvent, d: HTMLDetailsElement | null, onClose?: () => void) {
  if (!d?.open) return
  e.preventDefault()
  closeMenu(d)
  onClose?.()
}

export function Menu({
  label,
  children,
  align = 'right',
  className = '',
  ariaLabel,
}: {
  label: ReactNode
  children: ReactNode
  align?: 'left' | 'right'
  className?: string
  ariaLabel?: string
}) {
  const ref = useRef<HTMLDetailsElement>(null)
  const [expanded, setExpanded] = useState(false)
  const close = () => {
    closeMenu(ref.current)
    setExpanded(false)
  }
  useDismiss(ref, undefined, () => setExpanded(false))
  const summary = () => ref.current?.querySelector('summary')
  const menuItems = () => [
    ...(ref.current?.querySelectorAll<HTMLElement>(
      'a.menu-item[href], button.menu-item:not(:disabled)',
    ) ?? []),
  ]
  return (
    <details
      ref={ref}
      className={`menu-unfold relative ${className}`}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary
        aria-expanded={expanded}
        aria-label={ariaLabel}
        className="btn btn-sm cursor-pointer list-none [&::-webkit-details-marker]:hidden"
        onClick={(e) => onSummaryClick(e, ref.current, () => setExpanded(false))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            if (!ref.current?.open) {
              ref.current!.open = true
              setExpanded(true)
            }
            menuItems()[0]?.focus()
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            if (!ref.current?.open) {
              ref.current!.open = true
              setExpanded(true)
            }
            const list = menuItems()
            list[list.length - 1]?.focus()
          } else if (e.key === 'Escape' && ref.current?.open) {
            e.preventDefault()
            e.stopPropagation()
            close()
            summary()?.focus()
          }
        }}
      >
        {label}
        <IconChevron size={11} />
      </summary>
      <div
        className={`float-layer absolute top-full z-30 mt-1 flex w-max min-w-44 max-w-[calc(100vw-1.5rem)] flex-col gap-px p-1 text-[12px] ${align === 'right' ? 'right-0' : 'left-0'}`}
        onClick={(e) => {
          // A chosen button closes the menu; fields (select, radio) do not.
          if ((e.target as HTMLElement).closest('button, a')) close()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault()
            e.stopPropagation()
            close()
            summary()?.focus()
            return
          }
          const target = e.target as HTMLElement
          if (target.matches('input, textarea, select')) return
          if (e.key === ' ' && target.matches('a.menu-item')) {
            e.preventDefault()
            target.click()
            return
          }
          const list = menuItems()
          if (list.length === 0) return
          const i = list.indexOf(document.activeElement as HTMLElement)
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            list[i < 0 ? 0 : Math.min(list.length - 1, i + 1)]?.focus()
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            list[i < 0 ? list.length - 1 : Math.max(0, i - 1)]?.focus()
          } else if (e.key === 'Home') {
            e.preventDefault()
            list[0]?.focus()
          } else if (e.key === 'End') {
            e.preventDefault()
            list[list.length - 1]?.focus()
          }
        }}
      >
        {children}
      </div>
    </details>
  )
}

/* ----------------------------------------------------------------- Select -- */

/**
 * Drop-down with styled options, immediate opening and closing. Keyboard like a select: arrows,
 * Home/End, Enter, Escape; Tab closes and moves on.
 */
export function Select({
  value,
  options,
  onChange,
  disabled = false,
  className = '',
  ariaLabel,
  title,
  onFocus,
}: {
  value: string
  options: { value: string; label: string }[]
  onChange: (value: string) => void
  disabled?: boolean
  /** Classes of the button (e.g. `fld`, `fld !w-auto text-xs`). */
  className?: string
  ariaLabel?: string
  title?: string
  onFocus?: () => void
}) {
  const ref = useRef<HTMLDetailsElement>(null)
  const summaryRef = useRef<HTMLElement>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const listId = useId()
  // For `aria-expanded`: the combobox role requires it, and <details> does not expose it once the
  // <summary> has a role of its own.
  const [expanded, setExpanded] = useState(false)
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({})
  const close = () => {
    closeMenu(ref.current)
    setExpanded(false)
  }
  useDismiss(ref, listRef, () => setExpanded(false))
  const current = options.find((o) => o.value === value)
  const optionButtons = () => [
    ...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role=option]') ?? []),
  ]

  useEffect(() => {
    if (!expanded) return
    const updatePosition = () => {
      const anchor = summaryRef.current
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      const viewportW = window.innerWidth || 1024
      const viewportH = window.innerHeight || 768
      const gap = 4
      const margin = 8
      const maxListH = 320
      const spaceBelow = viewportH - rect.bottom - margin
      const spaceAbove = rect.top - margin
      const openUp = spaceBelow < Math.min(maxListH, 180) && spaceAbove > spaceBelow
      const maxHeight = Math.max(80, Math.min(maxListH, (openUp ? spaceAbove : spaceBelow) - gap))
      const listWidth = listRef.current?.offsetWidth ?? rect.width
      const left = Math.max(margin, Math.min(rect.left, viewportW - Math.max(rect.width, listWidth) - margin))
      setPopoverStyle({
        left,
        minWidth: rect.width || undefined,
        maxWidth: Math.max(120, viewportW - margin * 2),
        maxHeight,
        ...(openUp
          ? { bottom: Math.max(margin, viewportH - rect.top + gap) }
          : { top: Math.max(margin, rect.bottom + gap) }),
      })
    }
    updatePosition()
    const btns = optionButtons()
    ;(btns.find((b) => b.getAttribute('aria-selected') === 'true') ?? btns[0])?.focus()
    window.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [expanded])

  const pick = (v: string) => {
    close()
    summaryRef.current?.focus()
    if (v !== value) onChange(v)
  }

  const listbox = (
    <div
      ref={listRef}
      id={listId}
      role="listbox"
      aria-label={ariaLabel}
      style={expanded ? popoverStyle : undefined}
      className={
        expanded
          ? 'float-layer fixed z-[60] flex max-h-80 w-max flex-col overflow-y-auto p-1 text-[12px]'
          : 'float-layer absolute top-full left-0 z-30 mt-1 flex max-h-80 w-max min-w-full flex-col overflow-y-auto p-1 text-[12px]'
      }
      onKeyDown={(e) => {
        const btns = optionButtons()
        const i = btns.indexOf(document.activeElement as HTMLButtonElement)
        const go = (n: number) => {
          e.preventDefault()
          btns[Math.max(0, Math.min(btns.length - 1, n))]?.focus()
        }
        // A letter leads to the next entry that begins with it, as in a native select; and it
        // does not reach the Studio's shortcuts (R, V, 1–9).
        if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
          e.stopPropagation()
          const ch = e.key.toLowerCase()
          const order = [...btns.slice(i + 1), ...btns.slice(0, i + 1)]
          const hit = order.find((b) => (b.textContent ?? '').trim().toLowerCase().startsWith(ch))
          if (hit) {
            e.preventDefault()
            hit.focus()
          }
          return
        }
        if (e.key === 'ArrowDown') go(i + 1)
        else if (e.key === 'ArrowUp') go(i - 1)
        else if (e.key === 'Home') go(0)
        else if (e.key === 'End') go(btns.length - 1)
        else if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          close()
          summaryRef.current?.focus()
        } else if (e.key === 'Tab') {
          close()
          summaryRef.current?.focus()
        }
      }}
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="option"
          aria-selected={o.value === value}
          data-value={o.value}
          onClick={() => pick(o.value)}
          className={`btn btn-sm justify-start whitespace-nowrap !border-transparent ${
            o.value === value ? 'bg-[color:var(--color-sig-wash)] font-semibold' : ''
          }`}
        >
          {o.label}
        </button>
      ))}
    </div>
  )

  return (
    <details
      ref={ref}
      className={`menu-unfold relative ${disabled ? 'pointer-events-none opacity-50' : ''}`}
      onToggle={(e) => {
        setExpanded(e.currentTarget.open)
      }}
    >
      <summary
        ref={summaryRef}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-label={ariaLabel}
        aria-disabled={disabled || undefined}
        title={title}
        tabIndex={disabled ? -1 : 0}
        onFocus={onFocus}
        className={`${className} flex cursor-pointer list-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden`}
        onClick={(e) => {
          e.preventDefault()
          if (disabled || !ref.current) return
          const next = !ref.current.open
          ref.current.open = next
          setExpanded(next)
        }}
        onKeyDown={(e) => {
          if (disabled) return
          if (ref.current?.open) {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              close()
              summaryRef.current?.focus()
            }
            return
          }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            ref.current!.open = true
            setExpanded(true)
          }
        }}
      >
        <span className="truncate">{current?.label ?? ''}</span>
        <IconChevron size={11} />
      </summary>
      {expanded ? createPortal(listbox, document.body) : listbox}
    </details>
  )
}

/* ------------------------------------------------------------------ Badge -- */

const TONE_STYLE: Record<StatusTone, string> = {
  neutral: 'text-[color:var(--color-ink-3)]',
  progress: 'text-[color:var(--color-ink)]',
  ok: 'text-[color:var(--color-ok)] bg-[color:var(--color-ok-wash)]',
  warn: 'text-[color:var(--color-warn)] bg-[color:var(--color-warn-wash)]',
  sig: 'text-[color:var(--color-sig-text)] bg-[color:var(--color-sig-wash)]',
}

/**
 * A state reads as a word, not as a dot: the colour reinforces, it does not inform. Those who
 * cannot tell it apart still receive the full information.
 */
export function Badge({
  tone = 'neutral',
  children,
}: {
  tone?: StatusTone
  children: ReactNode
}) {
  return <span className={`badge ${TONE_STYLE[tone]}`}>{children}</span>
}

/* ----------------------------------------------------------------- Notice -- */

const NOTICE_TONE: Record<StatusTone, string> = {
  neutral: 'text-[color:var(--color-ink)]',
  progress: 'text-[color:var(--color-ink)]',
  ok: 'text-[color:var(--color-ok)]',
  warn: 'text-[color:var(--color-warn)]',
  sig: 'text-[color:var(--color-sig-text)]',
}

/**
 * The outcome of an action, told in one row inside a plate.
 *
 * It serves to avoid having five different feedback channels on the same page — one for the save,
 * one for the backup, one for the profiles — each rendered in its own way. For real errors there
 * is still `ErrorNotice`, which also explains what to do now: this is for "done", not for
 * "broken".
 */
export function Notice({
  tone = 'neutral',
  children,
}: {
  tone?: StatusTone
  children: ReactNode
}) {
  return (
    <p
      role="status"
      className={`mt-3 rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2.5 py-1.5 text-[12px] ${NOTICE_TONE[tone]}`}
    >
      {children}
    </p>
  )
}

/* --------------------------------------------------------------- Progress -- */

/**
 * Progress: a rule that fills up, without corners or shadows.
 *
 * It never carries the figure alone — next to it there is always the written measure (`123 MB of
 * ~1.8 GB`), as for the `Badge`s: the sign reinforces, it does not inform. Without a reliable
 * total the bar becomes indeterminate: it says "it is progressing", which is the only true thing
 * that can be said in that case.
 */
export function Progress({
  value,
  label,
  indeterminate,
}: {
  /** 0–100. Ignored when `indeterminate`. */
  value?: number
  label: string
  indeterminate?: boolean
}) {
  const pct = Math.max(0, Math.min(100, value ?? 0))
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      {...(indeterminate ? {} : { 'aria-valuenow': Math.round(pct) })}
      className="h-1.5 w-full overflow-hidden rounded-full border border-[color:var(--color-rule)] bg-[color:var(--color-fill)]"
    >
      <div
        className={`h-full bg-[color:var(--color-sig)] ${indeterminate ? 'prog-idle' : ''}`}
        style={indeterminate ? undefined : { width: `${pct}%` }}
      />
    </div>
  )
}

/* ---------------------------------------------------------------- Loading -- */

/**
 * "Loading", said still and alive at once: the sentence stays readable (also by a screen reader)
 * and below it runs the thread of the indeterminate bar. It does not promise a percentage we do
 * not know.
 */
export function Loading({ label }: { label: string }) {
  return (
    <span className="inline-flex flex-col gap-1">
      <span className="text-[12px] text-[color:var(--color-ink-2)]">{label}</span>
      <span role="status" aria-label={label} className="load-rail">
        <i />
      </span>
    </span>
  )
}

/**
 * The skeleton of a grid that is arriving: the shape of what will appear, instead of a lone
 * sentence and then a layout jump. `label` stays for those who read with a screen reader, who get
 * nothing from the skeleton.
 */
export function LoadingGrid({ label, rows = 6 }: { label: string; rows?: number }) {
  const cols = 4
  return (
    <div
      role="status"
      aria-label={label}
      className="grid grid-cols-[2fr_1fr_1fr_1fr] gap-px border border-[color:var(--color-rule)] bg-[color:var(--color-rule)]"
    >
      {Array.from({ length: rows * cols }, (_, i) => (
        <span
          key={i}
          className="load-cell h-[18px]"
          style={{ '--load-delay': `${(i % cols) * 80}ms` } as CSSProperties}
        />
      ))}
    </div>
  )
}

/* -------------------------------------------------------------- Skeleton -- */

/**
 * The shape of what is arriving, in place of "Loading…": grey rows the real content replaces
 * without making the page jump. The sentence stays for screen readers.
 */
export function SkeletonLines({ lines = 3, label }: { lines?: number; label: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-2 py-1">
      <span className="sr-only">{label}</span>
      {Array.from({ length: lines }, (_, i) => (
        <span
          key={i}
          aria-hidden
          className="load-cell block h-3 rounded-sm"
          style={{ width: `${[92, 78, 64, 85, 70][i % 5]}%`, ['--load-delay' as string]: `${i * 90}ms` }}
        />
      ))}
    </div>
  )
}

/** A section that is loading: title and two modules, in their shape. */
export function PageSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-label={label} className="flex flex-col gap-3 p-3">
      <span className="sr-only">{label}</span>
      <span aria-hidden className="load-cell block h-7 w-56 rounded-md" />
      <span aria-hidden className="load-cell block h-3 w-[min(36rem,80%)] rounded-sm" />
      <div aria-hidden className="mt-2 grid gap-3 md:grid-cols-2">
        <span className="load-cell block h-40 rounded-[var(--radius-lg)]" />
        <span className="load-cell block h-40 rounded-[var(--radius-lg)]" style={{ ['--load-delay' as string]: '150ms' }} />
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ Modal -- */

/**
 * Keyboard-operable modal window: Escape closes, the focus goes inside, Tab stays trapped, and on
 * closing the focus returns exactly where it was. No modal of the product is written without
 * going through here.
 */
export function Modal({
  title,
  onClose,
  wide,
  extraWide,
  maxWidth,
  closeOnBackdrop = true,
  closeOnEscape = true,
  keyboardExitHint,
  headerAux,
  footer,
  children,
}: {
  title: string
  onClose: () => void
  wide?: boolean
  /** Almost full-screen window for dense work tools. */
  extraWide?: boolean
  /** Optional explicit max-width class (e.g. `max-w-[680px]`). */
  maxWidth?: string
  /**
   * A dense editor can require an explicit close, without losing the work to an accidental click
   * outside the window.
   */
  closeOnBackdrop?: boolean
  /** Disables Esc when the inner surface already owns many gestures. */
  closeOnEscape?: boolean
  /** Explicit keyboard exit instruction for embedded surfaces (WCAG G21), shown in the header and linked via aria-describedby. */
  keyboardExitHint?: string
  /** Compact status or controls that belong in the title row. */
  headerAux?: ReactNode
  footer?: ReactNode
  children: ReactNode
}) {
  const ref = useRef<HTMLDivElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const closeOnEscapeRef = useRef(closeOnEscape)
  closeOnEscapeRef.current = closeOnEscape
  const titleId = useId()
  const exitHintId = useId()
  const returnTo = useRef<HTMLElement | null>(null)
  const { t } = useI18n()

  useEffect(() => {
    returnTo.current = document.activeElement as HTMLElement | null
    const root = ref.current
    if (!root) return

    const isVisible = (el: HTMLElement) => {
      if (el === document.activeElement || el.offsetParent !== null) return true
      if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
        return window.getComputedStyle(el).display !== 'none'
      }
      return false
    }
    const focusables = () =>
      Array.from(
        root.querySelectorAll<HTMLElement>(
          'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(isVisible)

    // Focus the first explicit autofocus control, or the first interactive body control (never the [X] close button).
    const initial =
      root.querySelector<HTMLElement>('[data-autofocus]') ??
      focusables().find((el) => !el.hasAttribute('data-modal-close')) ??
      focusables()[0]
    initial?.focus()

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (!closeOnEscapeRef.current) return
        // A nested editor (for example Univer's cell) can consume Escape to cancel the edit. In
        // that case we do not also close the modal that contains it.
        if (e.defaultPrevented || e.isComposing) return
        e.stopPropagation()
        closeRef.current()
        return
      }
      if (e.key !== 'Tab') return
      const items = focusables()
      if (items.length === 0) return
      const first = items[0]
      const last = items[items.length - 1]
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }

    root.addEventListener('keydown', onKey)
    return () => {
      root.removeEventListener('keydown', onKey)
      returnTo.current?.focus?.()
    }
  }, [])

  // The portal on `body` is not a detail: the modal is born inside sections that animate
  // `clip-path` (`.swap`), and a clipped ancestor redefines the containing block of `fixed` — the
  // window would end up cut off at the bottom.
  return createPortal(
    <div
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-[rgb(17_17_17/0.55)] p-4"
      onMouseDown={(e) => {
        if (closeOnBackdrop && e.target === e.currentTarget) onClose()
      }}
    >
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={keyboardExitHint ? exitHintId : undefined}
        className={`modal-panel float-layer flex w-full flex-col overflow-hidden ${
          extraWide
            ? 'h-[96vh] max-h-[96vh] max-w-[96vw]'
            : `max-h-[92vh] ${maxWidth ?? (wide ? 'max-w-[1150px]' : 'max-w-md')}`
        }`}
      >
        <div className="mod-head">
          <h2 id={titleId} className="mod-tab">
            {title}
          </h2>
          <div className="mod-head-aux">
            {keyboardExitHint && (
              <span id={exitHintId} className="text-[11px] text-[color:var(--color-ink-3)]">
                {keyboardExitHint}
              </span>
            )}
            {headerAux}
            <button
              type="button"
              data-modal-close="true"
              onClick={onClose}
              className="btn btn-sm !px-2"
              aria-label={t('errors.closeModal')}
              title={closeOnEscape ? `${t('errors.closeModal')} (Esc)` : t('errors.closeModal')}
            >
              <IconClose size={11} />
            </button>
          </div>
        </div>
        <div className={extraWide ? 'flex min-h-0 flex-1 overflow-hidden' : 'min-h-0 flex-1 overflow-auto'}>{children}</div>
        {footer && (
          <div className="flex items-center justify-end gap-2 border-t border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  )
}

/* ------------------------------------------------------------------ campi -- */

export interface FieldControlProps {
  id: string
  'aria-describedby'?: string
  'aria-invalid'?: boolean
}

function mergeDescribedBy(existing?: string, extra?: string): string | undefined {
  const tokens = [existing, extra].filter((v): v is string => Boolean(v && v.trim()))
  if (tokens.length === 0) return undefined
  return Array.from(new Set(tokens.join(' ').split(/\s+/))).join(' ')
}

export function Field({
  label,
  hint,
  error,
  children,
}: {
  label: string
  hint?: string
  error?: string | null
  children: ReactNode | ((props: FieldControlProps) => ReactNode)
}) {
  const generatedId = useId()
  const hintId = `${generatedId}-hint`
  const errorId = `${generatedId}-error`
  const fieldDescribedBy = error ? errorId : hint ? hintId : undefined

  let controlId = generatedId
  let renderedChild: ReactNode

  if (typeof children === 'function') {
    renderedChild = children({
      id: controlId,
      'aria-describedby': fieldDescribedBy,
      'aria-invalid': error ? true : undefined,
    })
  } else if (isValidElement(children)) {
    const child = children as ReactElement<{
      id?: string
      'aria-describedby'?: string
      'aria-invalid'?: boolean | 'true' | 'false'
    }>
    if (typeof child.props.id === 'string' && child.props.id.length > 0) {
      controlId = child.props.id
    }
    const describedBy = mergeDescribedBy(child.props['aria-describedby'], fieldDescribedBy)
    const invalid = error ? true : child.props['aria-invalid']
    renderedChild = cloneElement(child, {
      id: controlId,
      ...(describedBy ? { 'aria-describedby': describedBy } : {}),
      ...(invalid !== undefined ? { 'aria-invalid': invalid } : {}),
    })
  } else {
    renderedChild = children
  }

  return (
    <div className="block min-w-0">
      <label htmlFor={controlId} className="lbl">
        {label}
      </label>
      {renderedChild}
      {error ? (
        <span id={errorId} role="alert" className="mt-1 block text-[11px] text-[color:var(--color-sig-text)]">
          {error}
        </span>
      ) : (
        hint && (
          <span id={hintId} className="mt-1 block text-[11px] text-[color:var(--color-ink-3)]">
            {hint}
          </span>
        )
      )}
    </div>
  )
}

/** Semantic group for multiple related controls using native fieldset and legend. */
export function FieldGroup({
  legend,
  hint,
  error,
  className = '',
  children,
}: {
  legend: string
  hint?: string
  error?: string | null
  className?: string
  children: ReactNode
}) {
  const baseId = useId()
  const hintId = `${baseId}-hint`
  const errorId = `${baseId}-error`
  const describedBy = error ? errorId : hint ? hintId : undefined

  return (
    <fieldset
      aria-describedby={describedBy}
      className={`fld-group min-w-0 ${className}`.trim()}
    >
      <legend className="lbl">{legend}</legend>
      {children}
      {error ? (
        <span id={errorId} role="alert" className="mt-1 block text-[11px] text-[color:var(--color-sig-text)]">
          {error}
        </span>
      ) : (
        hint && (
          <span id={hintId} className="mt-1 block text-[11px] text-[color:var(--color-ink-3)]">
            {hint}
          </span>
        )
      )}
    </fieldset>
  )
}

/** Password input with an accessible visibility toggle. */
export function PasswordInput({
  className = '',
  ...rest
}: Omit<InputHTMLAttributes<HTMLInputElement>, 'type'>) {
  const { t } = useI18n()
  const [visible, setVisible] = useState(false)
  const toggleLabel = visible ? t('auth.hidePassword') : t('auth.showPassword')
  return (
    <div className="relative flex items-center">
      <input
        {...rest}
        type={visible ? 'text' : 'password'}
        className={`fld pr-9 ${className}`}
      />
      <button
        type="button"
        onClick={(e) => {
          e.preventDefault()
          e.stopPropagation()
          setVisible((v) => !v)
        }}
        aria-label={toggleLabel}
        aria-pressed={visible}
        title={toggleLabel}
        className="absolute right-1.5 inline-flex h-6 w-6 items-center justify-center rounded text-[color:var(--color-ink-3)] hover:text-[color:var(--color-ink)]"
      >
        {visible ? <IconEyeOff size={14} /> : <IconEye size={14} />}
      </button>
    </div>
  )
}
