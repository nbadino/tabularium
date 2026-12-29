/** Shared workspace sections, controls and feedback. */

import type {
  CSSProperties,
  HTMLAttributes,
  InputHTMLAttributes,
  ReactElement,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  PointerEvent as ReactPointerEvent,
  Ref,
  RefObject,
} from 'react'
import { cloneElement, isValidElement, useEffect, useId, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '../i18n'
import { describeError } from '../lib/errors'
import type { StatusTone } from '../lib/vocab'
import {
  IconAlert,
  IconChevron,
  IconClose,
  IconEye,
  IconEyeOff,
  IconRetry,
  IconWarn,
} from './icons'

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

export function Module({ tab, quiet, aux, flush, className = '', children }: ModuleProps) {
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
          className="flex min-h-6 flex-1 items-stretch gap-2 text-left"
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

/* ----------------------------------------------------------------- Switch -- */

/**
 * Compact boolean switch preserving the 32x18px visual track inside a 24px-tall
 * interactive button target (WCAG 2.2 SC 2.5.8 / W3C Technique C42).
 */
export function Switch({
  checked,
  label,
  onToggle,
  disabled = false,
  className = '',
}: {
  checked: boolean
  label: string
  onToggle: () => void
  disabled?: boolean
  className?: string
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={onToggle}
      className={`inline-flex min-h-6 min-w-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
    >
      <span
        aria-hidden="true"
        className={`switch-track relative inline-flex h-[18px] w-8 items-center rounded-full border p-0.5 transition-colors ${
          checked
            ? 'border-[color:var(--color-sig-plate)] bg-[color:var(--color-sig-plate)]'
            : 'border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill-2)]'
        }`}
      >
        <span
          className={`switch-thumb block h-3 w-3 rounded-full bg-[color:var(--color-sheet)] shadow-sm transition-transform ${
            checked ? 'translate-x-3.5' : 'translate-x-0'
          }`}
        />
      </span>
    </button>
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
  actions,
  children,
}: {
  error: unknown
  onDismiss?: () => void
  onRetry?: () => void
  retrying?: boolean
  retryLabel?: string
  actions?: ReactNode
  children?: ReactNode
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
        {(onRetry || onDismiss || actions) && (
          <div className="mod-head-aux">
            {onRetry && (
              <button type="button" onClick={onRetry} disabled={retrying} className="btn btn-sm">
                <IconRetry size={11} />
                {retrying ? t('common.retrying') : (retryLabel ?? t('common.retry'))}
              </button>
            )}
            {actions}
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
        {children}
        <p className="mt-1.5 text-[12px] text-[color:var(--color-ink-2)]">
          <b className="font-semibold text-[color:var(--color-ink)]">{t('errors.whatToDo')}</b>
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
  live = 'polite',
  children,
}: {
  title: string
  /** Live region politeness: `'polite'` (`role="status"`), `'assertive'` (`role="alert"`), or `'off'` for static initial-render warnings. */
  live?: 'polite' | 'assertive' | 'off'
  children: ReactNode
}) {
  const role = live === 'assertive' ? 'alert' : live === 'polite' ? 'status' : undefined
  return (
    <div role={role} className="mod notice-section">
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

/**
 * Pointer-up backdrop dismissal (WCAG 2.2 SC 2.5.2 Pointer Cancellation): closes a modal only when
 * both pointer press (primary button) and release target the backdrop itself, so dragging in from
 * the backdrop or dragging out from the dialog panel never dismisses unintentionally.
 */
export function useBackdropDismiss(onClose: () => void, enabled = true) {
  const downOnBackdrop = useRef(false)
  return {
    onPointerDown: (e: ReactPointerEvent<HTMLElement>) => {
      downOnBackdrop.current = enabled && e.button === 0 && e.target === e.currentTarget
    },
    onPointerUp: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.target !== e.currentTarget) downOnBackdrop.current = false
    },
    onPointerCancel: () => {
      downOnBackdrop.current = false
    },
    onClick: (e: ReactMouseEvent<HTMLElement>) => {
      const shouldClose = enabled && downOnBackdrop.current && e.target === e.currentTarget
      downOnBackdrop.current = false
      if (shouldClose) onClose()
    },
  }
}

/**
 * Pointer-up outside dismissal for anchored popovers and menus (WCAG 2.2 SC 2.5.2): invokes
 * `onDismiss` only when both pointer press (primary button) and release fall outside every allowed
 * container ref. Refs and callback are stored in mutable refs so inline arrays stay stable.
 */
export function useOutsidePointerDismiss(
  refs: ReadonlyArray<RefObject<Node | null> | undefined>,
  onDismiss: () => void,
  active = true,
  /** Checked at pointer-down: a layer covered by another one at that moment does not dismiss. */
  canDismiss?: () => boolean,
) {
  const refsRef = useRef(refs)
  refsRef.current = refs
  const onDismissRef = useRef(onDismiss)
  onDismissRef.current = onDismiss
  const canDismissRef = useRef(canDismiss)
  canDismissRef.current = canDismiss

  useEffect(() => {
    if (!active) return
    let downOutside = false
    const isInside = (target: EventTarget | null) =>
      target instanceof Node &&
      refsRef.current.some((ref) => ref?.current?.contains(target) ?? false)

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) {
        downOutside = false
        return
      }
      downOutside = !isInside(e.target) && (canDismissRef.current?.() ?? true)
    }
    const onPointerUp = (e: PointerEvent) => {
      if (isInside(e.target)) downOutside = false
    }
    const onPointerCancel = () => {
      downOutside = false
    }
    const onClick = (e: MouseEvent) => {
      const shouldDismiss = downOutside && !isInside(e.target)
      downOutside = false
      if (shouldDismiss) onDismissRef.current()
    }

    document.addEventListener('pointerdown', onPointerDown)
    document.addEventListener('pointerup', onPointerUp)
    document.addEventListener('pointercancel', onPointerCancel)
    document.addEventListener('click', onClick)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      document.removeEventListener('pointerup', onPointerUp)
      document.removeEventListener('pointercancel', onPointerCancel)
      document.removeEventListener('click', onClick)
    }
  }, [active])
}

/** A click outside and Escape close the menu. */
function useDismiss(
  ref: RefObject<HTMLDetailsElement | null>,
  extraRef?: RefObject<HTMLElement | null>,
  onClose?: () => void,
) {
  useOutsidePointerDismiss(
    [ref, extraRef],
    () => {
      if (!ref.current?.open) return
      closeMenu(ref.current)
      onClose?.()
    },
    true,
  )

  useEffect(() => {
    const close = () => {
      closeMenu(ref.current)
      onClose?.()
    }
    const onEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || !ref.current?.open) return
      e.preventDefault()
      e.stopPropagation()
      e.stopImmediatePropagation()
      close()
      ref.current.querySelector('summary')?.focus()
    }
    const details = ref.current
    details?.addEventListener('keydown', onEscape)
    document.addEventListener('keydown', onEscape)
    return () => {
      details?.removeEventListener('keydown', onEscape)
      document.removeEventListener('keydown', onEscape)
    }
  }, [ref, onClose])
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
  const summaryRef = useRef<HTMLElement>(null)
  const panelRef = useRef<HTMLDivElement>(null)
  const pendingFocusRef = useRef<'first' | 'last' | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties>({})
  const close = () => {
    pendingFocusRef.current = null
    closeMenu(ref.current)
    setExpanded(false)
  }
  useDismiss(ref, panelRef, () => setExpanded(false))
  const summary = () => summaryRef.current ?? ref.current?.querySelector('summary')
  const menuItems = () => [
    ...(panelRef.current?.querySelectorAll<HTMLElement>(
      'a.menu-item[href], button.menu-item:not(:disabled)',
    ) ?? []),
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
      const panelEl = panelRef.current
      const panelWidth =
        panelEl && panelEl.offsetWidth > 0 ? panelEl.offsetWidth : Math.max(rect.width, 176)
      const panelHeight = panelEl && panelEl.offsetHeight > 0 ? panelEl.offsetHeight : 180
      const spaceBelow = viewportH - rect.bottom - margin
      const spaceAbove = rect.top - margin
      const openUp = spaceBelow < panelHeight + gap && spaceAbove > spaceBelow
      const maxHeight = Math.max(
        80,
        Math.min(viewportH - margin * 2, (openUp ? spaceAbove : spaceBelow) - gap),
      )
      const desiredLeft = align === 'right' ? rect.right - panelWidth : rect.left
      const maxLeft = Math.max(margin, viewportW - panelWidth - margin)
      const left = Math.max(margin, Math.min(desiredLeft, maxLeft))
      setPopoverStyle({
        left,
        maxWidth: Math.max(120, viewportW - margin * 2),
        maxHeight,
        ...(openUp
          ? { bottom: Math.max(margin, viewportH - rect.top + gap) }
          : { top: Math.max(margin, rect.bottom + gap) }),
      })
    }
    updatePosition()
    if (pendingFocusRef.current) {
      const list = menuItems()
      const target = pendingFocusRef.current === 'first' ? list[0] : list[list.length - 1]
      pendingFocusRef.current = null
      target?.focus()
    }
    window.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [expanded, align])

  const panel = (
    <div
      ref={panelRef}
      style={expanded ? popoverStyle : undefined}
      className={
        expanded
          ? 'float-layer fixed z-[60] flex w-max min-w-44 max-w-[calc(100vw-1.5rem)] flex-col gap-px overflow-y-auto p-1 text-[12px]'
          : `float-layer absolute top-full z-30 mt-1 flex w-max min-w-44 max-w-[calc(100vw-1.5rem)] flex-col gap-px p-1 text-[12px] ${align === 'right' ? 'right-0' : 'left-0'}`
      }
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
  )

  return (
    <details
      ref={ref}
      className={`menu-unfold relative ${className}`}
      onToggle={(e) => setExpanded(e.currentTarget.open)}
    >
      <summary
        ref={summaryRef}
        aria-expanded={expanded}
        aria-label={ariaLabel}
        className="btn btn-sm cursor-pointer list-none [&::-webkit-details-marker]:hidden"
        onClick={(e) => onSummaryClick(e, ref.current, () => setExpanded(false))}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault()
            if (!expanded || !ref.current?.open) {
              pendingFocusRef.current = 'first'
              ref.current!.open = true
              setExpanded(true)
            } else {
              menuItems()[0]?.focus()
            }
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            if (!expanded || !ref.current?.open) {
              pendingFocusRef.current = 'last'
              ref.current!.open = true
              setExpanded(true)
            } else {
              const list = menuItems()
              list[list.length - 1]?.focus()
            }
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
      {expanded ? createPortal(panel, document.body) : panel}
    </details>
  )
}

/* ----------------------------------------------------------------- Select -- */

export interface SelectOption {
  value: string
  label: string
  disabled?: boolean
  group?: string
}

/**
 * Drop-down with styled options, immediate opening and closing. Keyboard like a select: arrows,
 * Home/End, Enter, Escape; Tab closes and moves on.
 */
export function Select({
  value,
  options,
  onChange,
  disabled = false,
  size = 'default',
  className = '',
  id,
  ariaLabel,
  ariaLabelledBy,
  title,
  onFocus,
}: {
  value: string
  options: SelectOption[]
  onChange: (value: string) => void
  disabled?: boolean
  /** Visual density of the trigger: `default` matches `.fld`, `compact` fits dense 24px toolbars. */
  size?: 'default' | 'compact'
  /** Classes of the button (e.g. `fld`, `fld !w-auto text-xs`). */
  className?: string
  id?: string
  ariaLabel?: string
  ariaLabelledBy?: string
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
    ...(listRef.current?.querySelectorAll<HTMLButtonElement>('[role=option]:not(:disabled)') ?? []),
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
      const left = Math.max(
        margin,
        Math.min(rect.left, viewportW - Math.max(rect.width, listWidth) - margin),
      )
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

  let lastGroup: string | undefined
  const listbox = (
    <div
      ref={listRef}
      id={listId}
      role="listbox"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      style={expanded ? popoverStyle : undefined}
      className={
        expanded
          ? 'float-layer fixed z-[60] flex max-h-80 w-max flex-col gap-0.5 overflow-y-auto p-1 text-[12px]'
          : 'float-layer absolute top-full left-0 z-30 mt-1 flex max-h-80 w-max min-w-full flex-col gap-0.5 overflow-y-auto p-1 text-[12px]'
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
      {options.map((o) => {
        const showGroup = o.group && o.group !== lastGroup
        if (o.group !== undefined) lastGroup = o.group
        return (
          <div key={`${o.group ?? ''}::${o.value}`} className="contents">
            {showGroup && (
              <div
                role="presentation"
                className="px-2 pt-1.5 pb-0.5 text-2xs font-semibold uppercase tracking-wider text-[color:var(--color-ink-3)]"
              >
                {o.group}
              </div>
            )}
            <button
              type="button"
              role="option"
              aria-selected={o.value === value}
              aria-disabled={o.disabled || undefined}
              disabled={o.disabled}
              data-value={o.value}
              onClick={() => !o.disabled && pick(o.value)}
              className={`btn btn-sm justify-start whitespace-nowrap !border-transparent ${
                o.value === value ? 'bg-[color:var(--color-sig-wash)] font-semibold' : ''
              } ${o.disabled ? 'opacity-50' : ''}`}
            >
              {o.label}
            </button>
          </div>
        )
      })}
    </div>
  )

  const sizeClass =
    size === 'compact'
      ? 'h-6 !rounded-[var(--radius-sm)] !px-1.5 !py-0 !text-[11px] gap-1.5'
      : 'gap-2'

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
        id={id}
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-label={ariaLabel}
        aria-labelledby={ariaLabelledBy}
        aria-disabled={disabled || undefined}
        data-size={size}
        title={title}
        tabIndex={disabled ? -1 : 0}
        onFocus={onFocus}
        className={`${className} ${sizeClass} flex min-h-6 cursor-pointer list-none items-center justify-between [&::-webkit-details-marker]:hidden`}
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
          if (e.key.length === 1 && e.key !== ' ' && !e.ctrlKey && !e.metaKey && !e.altKey) {
            e.stopPropagation()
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
        <IconChevron size={size === 'compact' ? 10 : 11} />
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
export function Badge({ tone = 'neutral', children }: { tone?: StatusTone; children: ReactNode }) {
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
export function Notice({ tone = 'neutral', children }: { tone?: StatusTone; children: ReactNode }) {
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
const PROGRESS_TONE = {
  sig: 'bg-[color:var(--color-sig)]',
  ok: 'bg-[color:var(--color-ok)]',
  warn: 'bg-[color:var(--color-warn)]',
  accent: 'bg-[color:var(--color-sig)]',
} as const

export type ProgressTone = keyof typeof PROGRESS_TONE

export function Progress({
  value,
  min = 0,
  max = 100,
  label,
  valueText,
  tone = 'sig',
  indeterminate,
  className = '',
}: {
  /** Current value within `[min, max]` (defaults to 0–100). Ignored when `indeterminate`. */
  value?: number
  min?: number
  max?: number
  label: string
  /** Human-readable value text exposed via `aria-valuetext`. */
  valueText?: string
  /** Visual fill tone. */
  tone?: ProgressTone
  indeterminate?: boolean
  className?: string
}) {
  const safeMax = max > min ? max : min + 1
  const clamped = Math.max(min, Math.min(safeMax, value ?? min))
  const pct = ((clamped - min) / (safeMax - min)) * 100
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={safeMax}
      {...(indeterminate ? {} : { 'aria-valuenow': Math.round(clamped) })}
      aria-valuetext={valueText}
      className={`h-1.5 w-full overflow-hidden rounded-full border border-[color:var(--color-rule-field)] bg-[color:var(--color-fill)] ${className}`.trim()}
    >
      <div
        className={`h-full ${PROGRESS_TONE[tone]} ${indeterminate ? 'prog-idle' : 'transition-[width] duration-300'}`}
        style={indeterminate ? undefined : { width: `${pct}%` }}
      />
    </div>
  )
}

/* --------------------------------------------------------- AccessibleChart -- */

export interface ChartLegendItem {
  label: string
  color: string
  strokeStyle?: 'solid' | 'dashed' | 'dotted'
}

/**
 * Accessible wrapper for data charts (WCAG 2.2 SC 1.1.1 & 1.4.1):
 * - Exposes `role="img"`, `aria-label`, and `aria-describedby` linked to a dynamic text summary.
 * - Renders a visible legend with distinct stroke patterns (solid, dashed, dotted) alongside color.
 * - Provides a collapsible HTML data table for screen reader and tabular inspection.
 */
export function AccessibleChart({
  label,
  summary,
  legend,
  columns,
  rows,
  tableLabel,
  chartClassName = 'h-52',
  className = '',
  children,
}: {
  label: string
  summary: string
  legend: ChartLegendItem[]
  columns: string[]
  rows: Array<Array<string | number>>
  tableLabel?: string
  chartClassName?: string
  className?: string
  children: ReactNode
}) {
  const { t } = useI18n()
  const summaryId = useId()
  return (
    <div className={className}>
      {legend.length > 0 && (
        <ul className="mb-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-[color:var(--color-ink-2)]">
          {legend.map((item) => {
            const dash =
              item.strokeStyle === 'dashed'
                ? '4 2.5'
                : item.strokeStyle === 'dotted'
                  ? '1.5 2'
                  : undefined
            return (
              <li key={item.label} className="inline-flex items-center gap-1.5">
                <svg
                  width="20"
                  height="8"
                  viewBox="0 0 20 8"
                  aria-hidden="true"
                  focusable="false"
                  className="shrink-0"
                >
                  <line
                    x1="0"
                    y1="4"
                    x2="20"
                    y2="4"
                    stroke={item.color}
                    strokeWidth="2"
                    strokeDasharray={dash}
                  />
                </svg>
                <span style={{ color: item.color }} className="font-medium">
                  {item.label}
                </span>
              </li>
            )
          })}
        </ul>
      )}
      <div role="img" aria-label={label} aria-describedby={summaryId} className={chartClassName}>
        {children}
      </div>
      <p id={summaryId} className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">
        {summary}
      </p>
      {columns.length > 0 && rows.length > 0 && (
        <details className="mt-1.5">
          <summary className="w-fit cursor-pointer text-[11px] font-medium text-[color:var(--color-ink-2)]">
            {tableLabel ?? t('common.chartDataTable')}
          </summary>
          <div className="mt-1.5 max-h-48 overflow-auto border border-[color:var(--color-rule)]">
            <table className="w-full border-collapse text-left text-[11px]">
              <thead>
                <tr className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] text-[color:var(--color-ink-2)]">
                  {columns.map((col) => (
                    <th key={col} scope="col" className="px-2 py-1 font-semibold">
                      {col}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row, rIdx) => (
                  <tr key={rIdx} className="border-t border-[color:var(--color-rule)]">
                    {row.map((cell, cIdx) => (
                      <td key={cIdx} className="mono px-2 py-1">
                        {cell}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </div>
  )
}

/* ---------------------------------------------------------------- StepList -- */

export type StepStatus = 'done' | 'active' | 'failed' | 'pending'

export interface StepItem {
  id: string
  label: string
  title?: string
  status: StepStatus
  statusLabel: string
  current?: boolean
}

function StepIcon({ status }: { status: StepStatus }) {
  if (status === 'done') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 14 14"
        aria-hidden="true"
        focusable="false"
        className="shrink-0 text-[color:var(--color-ok)]"
      >
        <circle
          cx="7"
          cy="7"
          r="6"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="1.3"
        />
        <path
          d="M4.2 7.2L6.2 9.2L9.8 5.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    )
  }
  if (status === 'failed') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 14 14"
        aria-hidden="true"
        focusable="false"
        className="shrink-0 text-[color:var(--color-sig)]"
      >
        <circle
          cx="7"
          cy="7"
          r="6"
          fill="currentColor"
          fillOpacity="0.14"
          stroke="currentColor"
          strokeWidth="1.3"
        />
        <path
          d="M4.8 4.8L9.2 9.2M9.2 4.8L4.8 9.2"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
      </svg>
    )
  }
  if (status === 'active') {
    return (
      <svg
        width="14"
        height="14"
        viewBox="0 0 14 14"
        aria-hidden="true"
        focusable="false"
        className="shrink-0 text-[color:var(--color-ink)]"
      >
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="7" cy="7" r="2.7" fill="currentColor" />
      </svg>
    )
  }
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      aria-hidden="true"
      focusable="false"
      className="shrink-0 text-[color:var(--color-ink-3)]"
    >
      <circle
        cx="7"
        cy="7"
        r="5.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeDasharray="2 1.5"
      />
    </svg>
  )
}

/**
 * Semantic ordered phase stepper (WCAG 2.2 SC 1.4.1 & 4.1.2):
 * pairs color with distinct geometric icons (check, cross, active dot, hollow ring),
 * `aria-current="step"`, and screen-reader status labels.
 */
export function StepList({
  label,
  steps,
  className = '',
}: {
  label: string
  steps: StepItem[]
  className?: string
}) {
  return (
    <ol aria-label={label} className={`flex flex-wrap items-center gap-0 ${className}`.trim()}>
      {steps.map((step, index) => {
        const isCurrent = step.current ?? (step.status === 'active' || step.status === 'failed')
        return (
          <li
            key={step.id}
            aria-current={isCurrent ? 'step' : undefined}
            className="flex min-w-0 flex-1 items-center"
          >
            <div className="flex min-w-0 items-center gap-1.5" title={step.title ?? step.label}>
              <StepIcon status={step.status} />
              <span
                className={`truncate text-[11px] ${
                  step.status === 'failed'
                    ? 'font-semibold text-[color:var(--color-sig-text)]'
                    : isCurrent
                      ? 'font-semibold text-[color:var(--color-ink)]'
                      : 'text-[color:var(--color-ink-2)]'
                }`}
              >
                {step.label}
              </span>
              <span className="sr-only">{`, ${step.statusLabel}`}</span>
            </div>
            {index < steps.length - 1 && (
              <span
                aria-hidden="true"
                className={`mx-2 h-px min-w-2 flex-1 ${
                  step.status === 'done'
                    ? 'bg-[color:var(--color-ok)]'
                    : 'border-t border-dashed border-[color:var(--color-rule-strong)]'
                }`}
              />
            )}
          </li>
        )
      })}
    </ol>
  )
}

/* ------------------------------------------------------------ ScrollRegion -- */

/**
 * Keyboard-focusable scroll container (WCAG 2.2 SC 2.1.1):
 * Chromium and Safari require `tabIndex={0}` on overflow containers without focusable children
 * so keyboard users can focus and scroll them with arrow keys.
 */
export function ScrollRegion({
  label,
  className = '',
  children,
  ref,
  ...rest
}: Omit<HTMLAttributes<HTMLDivElement>, 'role' | 'tabIndex' | 'aria-label'> & {
  label: string
  ref?: Ref<HTMLDivElement>
}) {
  return (
    <div ref={ref} tabIndex={0} role="region" aria-label={label} className={className} {...rest}>
      {children}
    </div>
  )
}

/* ----------------------------------------------------------------- InfoTip -- */

/**
 * Keyboard-operable definition trigger and Escape-dismissible popover (WCAG 2.2 SC 2.1.1 & 4.1.2).
 * Renders its popover in a portal so table `overflow-x-auto` wrappers never clip it.
 */
export function InfoTip({
  label,
  tip,
  className = '',
}: {
  label: string
  tip: string
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [style, setStyle] = useState<CSSProperties>({})
  const buttonRef = useRef<HTMLButtonElement>(null)
  const popoverRef = useRef<HTMLSpanElement>(null)
  const tipId = useId()

  useOutsidePointerDismiss([buttonRef, popoverRef], () => setOpen(false), open)

  useEffect(() => {
    if (!open) return
    const updatePosition = () => {
      const anchor = buttonRef.current
      if (!anchor) return
      const rect = anchor.getBoundingClientRect()
      const viewportW = window.innerWidth || 1024
      const margin = 8
      const maxWidth = Math.min(288, viewportW - margin * 2)
      const left = Math.max(margin, Math.min(rect.left, viewportW - maxWidth - margin))
      setStyle({
        top: rect.bottom + 6,
        left,
        maxWidth,
      })
    }
    updatePosition()

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      buttonRef.current?.focus()
    }
    window.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    document.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('resize', updatePosition)
      document.removeEventListener('keydown', onKey)
    }
  }, [open])

  return (
    <span className={`relative inline-flex items-center ${className}`.trim()}>
      <button
        ref={buttonRef}
        type="button"
        aria-expanded={open}
        aria-describedby={open ? tipId : undefined}
        onClick={() => setOpen((v) => !v)}
        className="inline-flex cursor-help items-center gap-0.5 rounded-xs bg-transparent p-0 text-left font-inherit text-inherit underline decoration-dotted underline-offset-2 hover:text-[color:var(--color-ink)]"
      >
        {label}
      </button>
      {open &&
        createPortal(
          <span
            ref={popoverRef}
            id={tipId}
            role="tooltip"
            style={style}
            className="float-layer fixed z-[70] rounded-md border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] px-2.5 py-1.5 text-left text-[11px] font-normal normal-case leading-snug text-[color:var(--color-ink)] shadow-sm"
          >
            {tip}
          </span>,
          document.body,
        )}
    </span>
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
          style={{
            width: `${[92, 78, 64, 85, 70][i % 5]}%`,
            ['--load-delay' as string]: `${i * 90}ms`,
          }}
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
        <span
          className="load-cell block h-40 rounded-[var(--radius-lg)]"
          style={{ ['--load-delay' as string]: '150ms' }}
        />
      </div>
    </div>
  )
}

/* ------------------------------------------------------------------ Modal -- */

interface ModalStackEntry {
  dialog: HTMLElement
}

const modalStack: ModalStackEntry[] = []
const inertCounts = new Map<HTMLElement, { count: number; hadInert: boolean }>()

function setElementInert(el: HTMLElement, value: boolean) {
  if (value) {
    el.inert = true
    el.setAttribute('inert', '')
  } else {
    el.inert = false
    el.removeAttribute('inert')
  }
}

function retainInert(el: HTMLElement) {
  const existing = inertCounts.get(el)
  if (existing) {
    existing.count += 1
    return
  }
  const hadInert = el.hasAttribute('inert') || Boolean(el.inert)
  inertCounts.set(el, { count: 1, hadInert })
  if (!hadInert) setElementInert(el, true)
}

function releaseInert(el: HTMLElement) {
  const existing = inertCounts.get(el)
  if (!existing) return
  existing.count -= 1
  if (existing.count <= 0) {
    inertCounts.delete(el)
    if (!existing.hadInert) setElementInert(el, false)
  }
}

function isFocusableVisible(el: HTMLElement): boolean {
  if (el === document.activeElement || el.offsetParent !== null) return true
  if (typeof navigator !== 'undefined' && /jsdom/i.test(navigator.userAgent)) {
    return window.getComputedStyle(el).display !== 'none'
  }
  return false
}

function getDialogFocusables(root: HTMLElement): HTMLElement[] {
  return Array.from(
    root.querySelectorAll<HTMLElement>(
      'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter(isFocusableVisible)
}

function focusDialogInitial(root: HTMLElement, initialFocusRef?: RefObject<HTMLElement | null>) {
  // Focus the explicit initial ref, `[data-autofocus]`, or the first interactive body control
  // (skipping the header close button when content controls exist), falling back to the dialog
  // container itself when it is programmatically focusable (`tabIndex={-1}`).
  const items = getDialogFocusables(root)
  const initial =
    initialFocusRef?.current ??
    root.querySelector<HTMLElement>('[data-autofocus]') ??
    items.find((el) => !el.hasAttribute('data-modal-close')) ??
    items[0] ??
    (root.hasAttribute('tabindex') ? root : undefined)
  initial?.focus()
}

export type ModalLayerMode = 'modal' | 'popover'

export interface UseModalLayerOptions {
  active?: boolean
  /** `'modal'` traps Tab and marks sibling nodes `inert`; `'popover'` dismisses on outside click without trapping or inerting. */
  mode?: ModalLayerMode
  portalRef?: RefObject<HTMLElement | null>
  dialogRef: RefObject<HTMLElement | null>
  /** Optional container whose descendants do not count as outside clicks (e.g. trigger + popover wrapper). */
  outsideClickRef?: RefObject<HTMLElement | null>
  onClose: () => void
  closeOnEscape?: boolean
  closeOnOutsideClick?: boolean
  trapFocus?: boolean
  inertBackground?: boolean
  /** Move focus into the dialog on open. Defaults to `true`. */
  moveFocusOnOpen?: boolean
  initialFocusRef?: RefObject<HTMLElement | null>
  /** Fallback element to focus on close when the original trigger was removed from the DOM or was `document.body`. */
  fallbackFocusRef?: RefObject<HTMLElement | null>
}

/**
 * Shared dialog and popover focus/Escape/inert controller used by `Modal`, `Drawer`, `Popover`,
 * and `CommandPalette`.
 *
 * Keeps a top-of-stack registry so only the topmost active layer handles document-level Escape,
 * Tab trapping (when `trapFocus` is enabled), and outside-click dismissal (when
 * `closeOnOutsideClick` is enabled). In modal mode, marks all sibling nodes of `document.body`
 * outside the active portal as `inert` with ref-counting for stacked dialogs, and restores
 * `inert` before returning focus to the trigger element (or `fallbackFocusRef`) on close.
 */
export function useModalLayer({
  active = true,
  mode = 'modal',
  portalRef,
  dialogRef,
  outsideClickRef,
  onClose,
  closeOnEscape = true,
  closeOnOutsideClick,
  trapFocus,
  inertBackground,
  moveFocusOnOpen = true,
  initialFocusRef,
  fallbackFocusRef,
}: UseModalLayerOptions) {
  const isModal = mode === 'modal'
  const shouldTrapFocus = trapFocus ?? isModal
  const shouldInertBackground = inertBackground ?? isModal
  const shouldCloseOnOutsideClick = closeOnOutsideClick ?? !isModal

  const closeRef = useRef(onClose)
  closeRef.current = onClose
  const closeOnEscapeRef = useRef(closeOnEscape)
  closeOnEscapeRef.current = closeOnEscape
  const moveFocusOnOpenRef = useRef(moveFocusOnOpen)
  moveFocusOnOpenRef.current = moveFocusOnOpen
  const prevMoveFocusRef = useRef(moveFocusOnOpen)
  const entryRef = useRef<ModalStackEntry | null>(null)
  const closedByOutsideClickRef = useRef(false)

  useOutsidePointerDismiss(
    [dialogRef, outsideClickRef],
    () => {
      closedByOutsideClickRef.current = true
      closeRef.current()
    },
    active && shouldCloseOnOutsideClick,
    () => entryRef.current !== null && modalStack[modalStack.length - 1] === entryRef.current,
  )

  useEffect(() => {
    if (!active) return
    const root = dialogRef.current
    const portal = portalRef?.current ?? null
    if (!root) return

    const returnTo = document.activeElement as HTMLElement | null
    closedByOutsideClickRef.current = false
    const entry: ModalStackEntry = { dialog: root }
    modalStack.push(entry)
    entryRef.current = entry

    const inerted: HTMLElement[] = []
    if (shouldInertBackground && portal && portal.parentElement === document.body) {
      for (const child of Array.from(document.body.children)) {
        if (child instanceof HTMLElement && child !== portal) {
          retainInert(child)
          inerted.push(child)
        }
      }
    }

    if (moveFocusOnOpenRef.current) {
      focusDialogInitial(root, initialFocusRef)
    }

    const onKey = (e: KeyboardEvent) => {
      if (modalStack[modalStack.length - 1] !== entry) return
      if (e.key === 'Escape') {
        if (!closeOnEscapeRef.current) return
        // A nested editor (for example Univer's cell) or inner popup can consume Escape. In that
        // case we do not also close the modal that contains it.
        if (e.defaultPrevented || e.isComposing) return
        e.preventDefault()
        e.stopPropagation()
        closeRef.current()
        return
      }
      if (!shouldTrapFocus || e.key !== 'Tab') return
      const focusables = getDialogFocusables(root)
      if (focusables.length === 0) {
        e.preventDefault()
        return
      }
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const activeEl = document.activeElement
      if (!activeEl || !root.contains(activeEl)) {
        e.preventDefault()
        ;(e.shiftKey ? last : first).focus()
        return
      }
      if (e.shiftKey && activeEl === first) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && activeEl === last) {
        e.preventDefault()
        first.focus()
      }
    }

    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      const idx = modalStack.lastIndexOf(entry)
      if (idx !== -1) modalStack.splice(idx, 1)
      // Restore `inert` before focusing the trigger so browsers allow focus inside the subtree.
      for (const el of inerted) releaseInert(el)
      if (!closedByOutsideClickRef.current) {
        if (returnTo && returnTo !== document.body && returnTo.isConnected) {
          returnTo.focus?.()
        } else if (fallbackFocusRef?.current && fallbackFocusRef.current.isConnected) {
          fallbackFocusRef.current.focus?.()
        } else if (returnTo && returnTo.isConnected) {
          returnTo.focus?.()
        }
      }
    }
  }, [
    active,
    dialogRef,
    portalRef,
    outsideClickRef,
    initialFocusRef,
    fallbackFocusRef,
    shouldTrapFocus,
    shouldInertBackground,
    shouldCloseOnOutsideClick,
  ])

  useEffect(() => {
    const wasMoving = prevMoveFocusRef.current
    prevMoveFocusRef.current = moveFocusOnOpen
    if (active && moveFocusOnOpen && !wasMoving && dialogRef.current) {
      focusDialogInitial(dialogRef.current, initialFocusRef)
    }
  }, [active, moveFocusOnOpen, dialogRef, initialFocusRef])
}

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
  const portalRef = useRef<HTMLDivElement>(null)
  const ref = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const exitHintId = useId()
  const { t } = useI18n()

  useModalLayer({
    portalRef,
    dialogRef: ref,
    onClose,
    closeOnEscape,
  })
  const backdropDismiss = useBackdropDismiss(onClose, closeOnBackdrop)

  // The portal on `body` is not a detail: the modal is born inside sections that animate
  // `clip-path` (`.swap`), and a clipped ancestor redefines the containing block of `fixed` — the
  // window would end up cut off at the bottom.
  return createPortal(
    <div
      ref={portalRef}
      className="modal-backdrop fixed inset-0 z-50 flex items-center justify-center bg-[rgb(17_17_17/0.55)] p-4"
      {...backdropDismiss}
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
        <div
          className={
            extraWide ? 'flex min-h-0 flex-1 overflow-hidden' : 'min-h-0 flex-1 overflow-auto'
          }
        >
          {children}
        </div>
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

/* ----------------------------------------------------------------- Drawer -- */

/**
 * Shared slide-over modal drawer built on `useModalLayer`: renders a `document.body` portal with
 * `role="dialog"`, `aria-modal="true"`, accessible labeling, `inert` background siblings, Tab
 * containment, stacked Escape handling, and trigger focus restoration on close.
 */
export function Drawer({
  title,
  ariaLabel,
  onClose,
  closeOnBackdrop = false,
  showBackdrop = closeOnBackdrop,
  closeOnEscape = true,
  closeDisabled = false,
  closeLabel,
  closeButtonContent,
  closeButtonClassName,
  headerAux,
  headerSub,
  headerClassName,
  titleClassName,
  panelClassName,
  zIndexClassName = 'z-40',
  initialFocusRef,
  fallbackFocusRef,
  footer,
  testId,
  children,
}: {
  title: string
  ariaLabel?: string
  onClose: () => void
  closeOnBackdrop?: boolean
  showBackdrop?: boolean
  closeOnEscape?: boolean
  closeDisabled?: boolean
  closeLabel?: string
  closeButtonContent?: ReactNode
  closeButtonClassName?: string
  headerAux?: ReactNode
  headerSub?: ReactNode
  headerClassName?: string
  titleClassName?: string
  panelClassName?: string
  zIndexClassName?: string
  initialFocusRef?: RefObject<HTMLElement | null>
  fallbackFocusRef?: RefObject<HTMLElement | null>
  footer?: ReactNode
  testId?: string
  children: ReactNode
}) {
  const portalRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLElement>(null)
  const titleId = useId()
  const { t } = useI18n()
  const resolvedCloseLabel = closeLabel ?? t('common.close')

  useModalLayer({
    mode: 'modal',
    portalRef,
    dialogRef,
    onClose,
    closeOnEscape,
    initialFocusRef,
    fallbackFocusRef,
  })
  const backdropDismiss = useBackdropDismiss(onClose, closeOnBackdrop && !closeDisabled)

  return createPortal(
    <div
      ref={portalRef}
      className={`fixed inset-0 ${zIndexClassName} flex justify-end ${
        showBackdrop ? '' : 'pointer-events-none'
      }`}
    >
      {showBackdrop && (
        <div className="fixed inset-0 bg-black/15" aria-hidden="true" {...backdropDismiss} />
      )}
      <aside
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={ariaLabel}
        aria-labelledby={ariaLabel ? undefined : titleId}
        data-testid={testId}
        tabIndex={-1}
        className={`pointer-events-auto relative z-10 flex h-full flex-col bg-[color:var(--color-sheet)] outline-none ${
          panelClassName ??
          'w-full max-w-[480px] border-l border-[color:var(--color-rule)] shadow-xl'
        }`}
      >
        <header
          className={
            headerClassName ?? 'shrink-0 border-b border-[color:var(--color-rule)] px-4 py-2.5'
          }
        >
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
              <h2
                id={titleId}
                className={
                  titleClassName ??
                  'text-[14px] font-semibold tracking-[-0.01em] text-[color:var(--color-ink)]'
                }
              >
                {title}
              </h2>
              {headerAux}
            </div>
            <button
              type="button"
              data-modal-close="true"
              disabled={closeDisabled}
              onClick={onClose}
              aria-label={resolvedCloseLabel}
              title={closeOnEscape ? `${resolvedCloseLabel} (Esc)` : resolvedCloseLabel}
              className={closeButtonClassName ?? 'btn btn-sm shrink-0'}
            >
              {closeButtonContent ?? <IconClose size={12} />}
            </button>
          </div>
          {headerSub}
        </header>
        {children}
        {footer}
      </aside>
    </div>,
    document.body,
  )
}

/* ---------------------------------------------------------------- Popover -- */

/**
 * Shared anchored non-modal popover built on `useModalLayer`: registers in `modalStack` for
 * stacked Escape dismissal, closes on outside clicks without `inert` or Tab trapping, optionally
 * moves initial focus inside, and restores focus to the saved trigger (or `fallbackFocusRef`) on
 * keyboard/programmatic close.
 */
export function Popover({
  ariaLabel,
  ariaLabelledBy,
  onClose,
  outsideClickRef,
  closeOnEscape = true,
  closeOnOutsideClick = true,
  moveFocusOnOpen = true,
  initialFocusRef,
  fallbackFocusRef,
  className,
  children,
}: {
  ariaLabel?: string
  ariaLabelledBy?: string
  onClose: () => void
  /** Container whose descendants do not count as outside clicks (e.g. wrapper holding trigger + popover). */
  outsideClickRef?: RefObject<HTMLElement | null>
  closeOnEscape?: boolean
  closeOnOutsideClick?: boolean
  moveFocusOnOpen?: boolean
  initialFocusRef?: RefObject<HTMLElement | null>
  fallbackFocusRef?: RefObject<HTMLElement | null>
  className?: string
  children: ReactNode
}) {
  const dialogRef = useRef<HTMLDivElement>(null)

  useModalLayer({
    mode: 'popover',
    dialogRef,
    outsideClickRef,
    onClose,
    closeOnEscape,
    closeOnOutsideClick,
    moveFocusOnOpen,
    initialFocusRef,
    fallbackFocusRef,
  })

  return (
    <div
      ref={dialogRef}
      role="dialog"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabelledBy}
      className={className}
    >
      {children}
    </div>
  )
}

/* ------------------------------------------------------- Roving selection -- */

type RovingOrientation = 'horizontal' | 'vertical' | 'both'

interface RovingItem<T extends string | number> {
  value: T
  disabled?: boolean
}

function useRovingSelection<T extends string | number>({
  items,
  value,
  onChange,
  orientation,
  selectOnSpace = false,
}: {
  items: readonly RovingItem<T>[]
  value: T | null | undefined
  onChange: (value: T) => void
  orientation: RovingOrientation
  selectOnSpace?: boolean
}) {
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([])
  const enabledIndices = items
    .map((item, index) => (item.disabled ? -1 : index))
    .filter((index) => index >= 0)
  const selectedIndex = items.findIndex((item) => item.value === value && !item.disabled)
  const activeTabStop = selectedIndex >= 0 ? selectedIndex : (enabledIndices[0] ?? -1)

  const moveTo = (targetEnabledPos: number) => {
    if (enabledIndices.length === 0) return
    const nextIdx = enabledIndices[targetEnabledPos]
    const nextItem = items[nextIdx]
    if (!nextItem) return
    onChange(nextItem.value)
    itemRefs.current[nextIdx]?.focus()
  }

  const setItemRef = (index: number) => (el: HTMLButtonElement | null) => {
    itemRefs.current[index] = el
  }

  const handleKeyDown = (index: number, e: ReactKeyboardEvent<HTMLButtonElement>) => {
    const pos = enabledIndices.indexOf(index)
    if (pos < 0) return
    const isNext =
      (orientation !== 'vertical' && e.key === 'ArrowRight') ||
      (orientation !== 'horizontal' && e.key === 'ArrowDown')
    const isPrev =
      (orientation !== 'vertical' && e.key === 'ArrowLeft') ||
      (orientation !== 'horizontal' && e.key === 'ArrowUp')
    if (isNext) {
      e.preventDefault()
      moveTo((pos + 1) % enabledIndices.length)
    } else if (isPrev) {
      e.preventDefault()
      moveTo((pos - 1 + enabledIndices.length) % enabledIndices.length)
    } else if (e.key === 'Home') {
      e.preventDefault()
      moveTo(0)
    } else if (e.key === 'End') {
      e.preventDefault()
      moveTo(enabledIndices.length - 1)
    } else if (selectOnSpace && e.key === ' ') {
      e.preventDefault()
      const item = items[index]
      if (item && !item.disabled) onChange(item.value)
    }
  }

  return {
    activeTabStop,
    setItemRef,
    handleKeyDown,
  }
}

/* ------------------------------------------------------------------- Tabs -- */

export interface TabItem<T extends string> {
  value: T
  label: ReactNode
  disabled?: boolean
  className?: string
  panel: ReactNode
}

/**
 * Accessible tab strip with roving `tabIndex`, Left/Right/Home/End keyboard navigation, and
 * `aria-controls` / `aria-labelledby` wiring to `role="tabpanel"` containers.
 */
export function Tabs<T extends string>({
  value,
  onChange,
  items,
  ariaLabel,
  className = 'flex min-h-0 flex-1 flex-col',
  headerClassName,
  listClassName = 'flex items-center gap-1 border-b border-[color:var(--color-rule)] px-3 pt-2',
  tabClassName,
  panelClassName = 'min-h-0 flex-1 overflow-auto p-3',
  listEnd,
  onTabMouseDown,
  between,
}: {
  value: T
  onChange: (value: T) => void
  items: readonly TabItem<T>[]
  ariaLabel: string
  className?: string
  /** Optional wrapper class around the tablist and `listEnd` actions. */
  headerClassName?: string
  listClassName?: string
  /** Optional custom class or callback for tab buttons (replaces default tab button styling). */
  tabClassName?: string | ((item: TabItem<T>, selected: boolean, index: number) => string)
  panelClassName?: string
  /** Optional adjacent actions rendered as a sibling of `role="tablist"` inside the header wrapper. */
  listEnd?: ReactNode
  /** Optional `mousedown` handler for tab buttons (e.g. `preventDefault()` to preserve editor focus). */
  onTabMouseDown?: (event: ReactMouseEvent<HTMLButtonElement>, item: TabItem<T>) => void
  /** Optional content rendered between the tablist and the tabpanels (e.g. shared notices). */
  between?: ReactNode
}) {
  const baseId = useId()
  const { activeTabStop, setItemRef, handleKeyDown } = useRovingSelection({
    items,
    value,
    onChange,
    orientation: 'horizontal',
  })

  const tabList = (
    <div className={listClassName} role="tablist" aria-label={ariaLabel}>
      {items.map((item, index) => {
        const selected = item.value === value
        const tabId = `${baseId}-tab-${index}`
        const panelId = `${baseId}-panel-${index}`
        const resolvedTabClass =
          tabClassName === undefined
            ? `-mb-px border-b-2 px-3 py-1.5 text-[12px] font-semibold ${
                selected
                  ? 'border-[color:var(--color-sig)] text-[color:var(--color-ink)]'
                  : 'border-transparent text-[color:var(--color-ink-3)] hover:text-[color:var(--color-ink)]'
              } disabled:opacity-40`
            : typeof tabClassName === 'function'
              ? tabClassName(item, selected, index)
              : tabClassName
        const classes = [resolvedTabClass, item.className].filter(Boolean).join(' ')
        return (
          <button
            key={item.value}
            ref={setItemRef(index)}
            id={tabId}
            type="button"
            role="tab"
            aria-selected={selected}
            aria-controls={panelId}
            disabled={item.disabled}
            tabIndex={index === activeTabStop ? 0 : -1}
            onMouseDown={onTabMouseDown ? (e) => onTabMouseDown(e, item) : undefined}
            onClick={() => !item.disabled && onChange(item.value)}
            onKeyDown={(e) => handleKeyDown(index, e)}
            className={classes}
          >
            {item.label}
          </button>
        )
      })}
    </div>
  )

  return (
    <div className={className}>
      {listEnd !== undefined || headerClassName !== undefined ? (
        <div className={headerClassName ?? 'flex flex-wrap items-center justify-between gap-2'}>
          {tabList}
          {listEnd}
        </div>
      ) : (
        tabList
      )}
      {between}
      {items.map((item, index) => {
        const selected = item.value === value
        const tabId = `${baseId}-tab-${index}`
        const panelId = `${baseId}-panel-${index}`
        return (
          <div
            key={item.value}
            id={panelId}
            role="tabpanel"
            aria-labelledby={tabId}
            hidden={!selected}
            className={panelClassName}
          >
            {selected ? item.panel : null}
          </div>
        )
      })}
    </div>
  )
}

/* ---------------------------------------------------------------- Listbox -- */

export interface ListboxOption<T extends string | number> {
  value: T
  label: ReactNode
  disabled?: boolean
  className?: string
  testId?: string
}

/**
 * Accessible single-select listbox with roving `tabIndex` and Up/Down/Home/End keyboard
 * selection. Renders `role="listbox"` only when options are present; loading, error, and
 * empty states are rendered outside any `role="listbox"` container to satisfy ARIA
 * `aria-required-children`.
 */
export function Listbox<T extends string | number>({
  value,
  onChange,
  options,
  ariaLabel,
  loading = false,
  error = null,
  loadingState,
  errorState,
  emptyState,
  className = '',
  listClassName = '',
  optionClassName,
}: {
  value: T | null | undefined
  onChange: (value: T) => void
  options: readonly ListboxOption<T>[]
  ariaLabel: string
  /** When true and `options` is empty, renders `loadingState` outside `role="listbox"`. */
  loading?: boolean
  /** When truthy, renders `errorState` outside `role="listbox"`. */
  error?: unknown
  loadingState?: ReactNode
  errorState?: ReactNode
  emptyState?: ReactNode
  /** Container classes applied in all states (loading, error, empty, and populated). */
  className?: string
  /** Additional classes applied only to the `role="listbox"` container when populated. */
  listClassName?: string
  optionClassName?:
    | string
    | ((option: ListboxOption<T>, selected: boolean, index: number) => string)
}) {
  const { activeTabStop, setItemRef, handleKeyDown } = useRovingSelection({
    items: options,
    value,
    onChange,
    orientation: 'vertical',
  })

  if (loading && options.length === 0) {
    return <div className={className || undefined}>{loadingState}</div>
  }

  if (error) {
    return <div className={className || undefined}>{errorState}</div>
  }

  if (options.length === 0) {
    return <div className={className || undefined}>{emptyState}</div>
  }

  const listboxClasses = [className, listClassName].filter(Boolean).join(' ')

  return (
    <div role="listbox" aria-label={ariaLabel} className={listboxClasses || undefined}>
      {options.map((option, index) => {
        const selected = option.value === value
        const resolvedClass =
          typeof optionClassName === 'function'
            ? optionClassName(option, selected, index)
            : (optionClassName ?? '')
        const classes = [resolvedClass, option.className].filter(Boolean).join(' ')
        return (
          <button
            key={String(option.value)}
            ref={setItemRef(index)}
            type="button"
            role="option"
            aria-selected={selected}
            disabled={option.disabled}
            tabIndex={index === activeTabStop ? 0 : -1}
            data-testid={option.testId}
            onClick={() => !option.disabled && onChange(option.value)}
            onKeyDown={(e) => handleKeyDown(index, e)}
            className={classes}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

/* ------------------------------------------------------------- RadioGroup -- */

export interface RadioOption<T extends string> {
  value: T
  label: ReactNode
  disabled?: boolean
  className?: string
}

/**
 * Accessible custom radio group with a single Tab stop (roving `tabIndex`) and Arrow/Home/End
 * keyboard selection.
 */
export function RadioGroup<T extends string>({
  value,
  onChange,
  options,
  ariaLabel,
  className = '',
  optionClassName,
}: {
  value: T
  onChange: (value: T) => void
  options: readonly RadioOption<T>[]
  ariaLabel: string
  className?: string
  optionClassName?: string | ((option: RadioOption<T>, selected: boolean, index: number) => string)
}) {
  const { activeTabStop, setItemRef, handleKeyDown } = useRovingSelection({
    items: options,
    value,
    onChange,
    orientation: 'both',
    selectOnSpace: true,
  })

  return (
    <div role="radiogroup" aria-label={ariaLabel} className={className}>
      {options.map((option, index) => {
        const selected = option.value === value
        const resolvedClass =
          typeof optionClassName === 'function'
            ? optionClassName(option, selected, index)
            : (optionClassName ?? '')
        const classes = [resolvedClass, option.className].filter(Boolean).join(' ')
        return (
          <button
            key={option.value}
            ref={setItemRef(index)}
            type="button"
            role="radio"
            aria-checked={selected}
            disabled={option.disabled}
            tabIndex={index === activeTabStop ? 0 : -1}
            onClick={() => !option.disabled && onChange(option.value)}
            onKeyDown={(e) => handleKeyDown(index, e)}
            className={classes}
          >
            {option.label}
          </button>
        )
      })}
    </div>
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
        <span
          id={errorId}
          role="alert"
          className="mt-1 block text-[11px] text-[color:var(--color-sig-text)]"
        >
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
    <fieldset aria-describedby={describedBy} className={`fld-group min-w-0 ${className}`.trim()}>
      <legend className="lbl">{legend}</legend>
      {children}
      {error ? (
        <span
          id={errorId}
          role="alert"
          className="mt-1 block text-[11px] text-[color:var(--color-sig-text)]"
        >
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
      <input {...rest} type={visible ? 'text' : 'password'} className={`fld pr-9 ${className}`} />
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
