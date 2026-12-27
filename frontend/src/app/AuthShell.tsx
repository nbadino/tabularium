/**
 * Shared shell for standalone authentication screens rendered outside `Layout`.
 *
 * Guarantees a `<main id="contenuto" tabIndex={-1}>` landmark, a single descriptive `<h1>`,
 * the language switcher (`LocaleSwitch`), and a localized `document.title` (WCAG 2.2 SC 1.3.1,
 * SC 2.4.2, SC 2.4.6).
 */
import type { ReactNode } from 'react'
import { LocaleSwitch } from './LocaleSwitch'
import { useDocumentTitle } from './routeTitles'

export interface AuthShellProps {
  /** Localized page title used for `document.title`, the card header tab, and fallback `<h1>`. */
  title: string
  /** Optional custom `<h1>` content (e.g. brand mark + instance name on login/setup). */
  heading?: ReactNode
  /** Optional class override for the `<h1>` element. */
  headingClassName?: string
  /** Optional subtitle rendered immediately below the `<h1>`. */
  subtitle?: ReactNode
  children: ReactNode
}

export function AuthShell({
  title,
  heading,
  headingClassName,
  subtitle,
  children,
}: AuthShellProps) {
  useDocumentTitle(title)
  return (
    <main
      id="contenuto"
      tabIndex={-1}
      className="flex min-h-screen items-center justify-center bg-[color:var(--color-fill)] p-4"
    >
      <div className="mod w-full max-w-sm rounded-lg p-6">
        <div className="mod-head border-b-[color:var(--color-rule-strong)]">
          <span className="mod-tab">{title}</span>
          <div className="mod-head-aux">
            <LocaleSwitch />
          </div>
        </div>
        <div className="mod-body">
          <h1
            className={
              headingClassName ??
              (heading
                ? 'flex items-center gap-2.5 text-[22px] font-bold leading-tight tracking-[-0.03em]'
                : 'mb-2 text-[18px] font-bold leading-tight tracking-[-0.02em]')
            }
          >
            {heading ?? title}
          </h1>
          {subtitle && (
            <p className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">{subtitle}</p>
          )}
          {children}
        </div>
      </div>
    </main>
  )
}
