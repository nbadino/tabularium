/**
 * Route-aware document titles (WCAG 2.2 SC 2.4.2, W3C technique G88).
 *
 * Every authenticated route resolves to a distinct localized title via `ROUTE_TITLES` and
 * `useRouteDocumentTitle()`. Individual pages and standalone auth shells can refine the title
 * with `useDocumentTitle(section, entity?)` without requiring a Router context; page-level
 * overrides take precedence while mounted and restore the route title on unmount.
 */
import { useEffect } from 'react'
import { matchPath, useLocation } from 'react-router'
import { useI18n } from '../i18n'

export interface RouteTitleEntry {
  readonly pattern: string
  readonly titleKey: string
}

/** Ordered from most specific to least specific so `matchPath` picks the right section. */
export const ROUTE_TITLES: readonly RouteTitleEntry[] = [
  { pattern: '/tabella/:blockId', titleKey: 'table.workspaceTitle' },
  { pattern: '/progetti/:id/riconoscimenti/:runId', titleKey: 'nav.results' },
  { pattern: '/progetti/:id/riconoscimenti', titleKey: 'nav.recognitions' },
  { pattern: '/progetti/:id/studio', titleKey: 'studio.title' },
  { pattern: '/progetti/:id/revisione', titleKey: 'reviewQueue.title' },
  { pattern: '/progetti/:id/cerca', titleKey: 'search.title' },
  { pattern: '/progetti/:id/tabelle', titleKey: 'tableSeries.title' },
  { pattern: '/progetti/:id/avanzate', titleKey: 'project.advancedTitle' },
  { pattern: '/progetti/:id/fine-tuning/dati', titleKey: 'nav.dataset' },
  { pattern: '/progetti/:id/fine-tuning/addestra', titleKey: 'training.pageTitle' },
  { pattern: '/progetti/:id/fine-tuning/valuta', titleKey: 'nav.evaluation' },
  { pattern: '/progetti/:id/fine-tuning/confronta', titleKey: 'nav.benchmark' },
  { pattern: '/progetti/:id/fine-tuning', titleKey: 'nav.training' },
  { pattern: '/progetti/:id', titleKey: 'nav.pages' },
  { pattern: '/progetti', titleKey: 'projects.title' },
  { pattern: '/', titleKey: 'projects.title' },
  { pattern: '/modelli', titleKey: 'nav.models' },
  { pattern: '/playground', titleKey: 'nav.playground' },
  { pattern: '/impostazioni', titleKey: 'nav.settings' },
  { pattern: '/about', titleKey: 'nav.about' },
  { pattern: '/utenti', titleKey: 'nav.users' },
]

type Translate = (key: string, vars?: Record<string, string | number>) => string

/** Formats `<entity> — <section> — <appTitle>` while skipping empty or duplicate segments. */
export function formatDocumentTitle(
  parts: ReadonlyArray<string | null | undefined>,
  appTitle: string,
): string {
  const cleaned: string[] = []
  for (const raw of parts) {
    const part = raw?.trim()
    if (!part) continue
    if (cleaned[cleaned.length - 1] !== part) cleaned.push(part)
  }
  const app = appTitle.trim()
  if (app && cleaned[cleaned.length - 1] !== app) cleaned.push(app)
  return cleaned.join(' — ')
}

/** Resolves the localized section title for a pathname (without the app name suffix). */
export function resolveRouteTitle(pathname: string, translate: Translate): string {
  const normalized =
    pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname
  for (const entry of ROUTE_TITLES) {
    if (matchPath({ path: entry.pattern, end: true }, normalized)) {
      return translate(entry.titleKey)
    }
  }
  return translate('notFound.title')
}

const activeOverrides = new Set<symbol>()
const routeTitleSyncers = new Set<() => void>()

function notifyRouteSyncers(): void {
  if (activeOverrides.size > 0) return
  routeTitleSyncers.forEach((sync) => {
    sync()
  })
}

/**
 * Sets `document.title` for the current view using a localized section title and optional entity
 * name (for example, a project name or open page). Safe outside React Router (e.g. standalone
 * auth screens and unit tests). Passing `null`/`undefined`/empty `title` defers to the route
 * default until the entity loads.
 */
export function useDocumentTitle(title?: string | null, entity?: string | null): void {
  const { locale, t } = useI18n()
  useEffect(() => {
    const trimmed = title?.trim()
    if (!trimmed) return
    const token = Symbol('document-title')
    activeOverrides.add(token)
    document.title = formatDocumentTitle([entity, trimmed], t('app.title'))
    return () => {
      activeOverrides.delete(token)
      notifyRouteSyncers()
    }
  }, [title, entity, locale, t])
}

/** Keeps `document.title` synchronized with the active route whenever no page override is mounted. */
export function useRouteDocumentTitle(): void {
  const { pathname } = useLocation()
  const { locale, t } = useI18n()
  useEffect(() => {
    const sync = () => {
      if (activeOverrides.size > 0) return
      document.title = formatDocumentTitle([resolveRouteTitle(pathname, t)], t('app.title'))
    }
    routeTitleSyncers.add(sync)
    sync()
    return () => {
      routeTitleSyncers.delete(sync)
    }
  }, [pathname, locale, t])
}
