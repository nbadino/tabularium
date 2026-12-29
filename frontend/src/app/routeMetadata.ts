/**
 * Canonical English route metadata shared across routing, document titles, canvas workspace
 * layout detection, and admin-route guards.
 *
 * Adding a new canonical route in `App.tsx` requires registering it here so page titles
 * (WCAG 2.2 SC 2.4.2) and shell layout flags (WCAG 2.2 SC 2.4.11 / SC 1.4.10) stay in sync.
 */
import { matchPath } from 'react-router'

export const ROUTE_PATHS = {
  root: '/',
  tableWorkspace: '/table/:blockId',
  projects: '/projects',
  projectDetail: '/projects/:id',
  projectRecognitions: '/projects/:id/recognitions',
  projectResults: '/projects/:id/recognitions/:runId',
  projectStudio: '/projects/:id/studio',
  projectReview: '/projects/:id/review',
  projectSearch: '/projects/:id/search',
  projectTables: '/projects/:id/tables',
  projectAdvanced: '/projects/:id/advanced',
  projectFineTuning: '/projects/:id/fine-tuning',
  projectDataset: '/projects/:id/fine-tuning/data',
  projectTraining: '/projects/:id/fine-tuning/train',
  projectEvaluation: '/projects/:id/fine-tuning/evaluate',
  projectBenchmark: '/projects/:id/fine-tuning/compare',
  models: '/models',
  playground: '/playground',
  settings: '/settings',
  about: '/about',
  users: '/users',
} as const

export type RoutePath = (typeof ROUTE_PATHS)[keyof typeof ROUTE_PATHS]

export interface RouteMetadataEntry {
  readonly pattern: RoutePath
  readonly titleKey: string
  readonly canvas: boolean
}

/** Ordered from most specific to least specific so `matchPath` picks the right section. */
export const ROUTE_METADATA: readonly RouteMetadataEntry[] = [
  { pattern: ROUTE_PATHS.tableWorkspace, titleKey: 'table.workspaceTitle', canvas: true },
  { pattern: ROUTE_PATHS.projectResults, titleKey: 'nav.results', canvas: false },
  { pattern: ROUTE_PATHS.projectRecognitions, titleKey: 'nav.recognitions', canvas: false },
  { pattern: ROUTE_PATHS.projectStudio, titleKey: 'studio.title', canvas: true },
  { pattern: ROUTE_PATHS.projectReview, titleKey: 'reviewQueue.title', canvas: false },
  { pattern: ROUTE_PATHS.projectSearch, titleKey: 'search.title', canvas: false },
  { pattern: ROUTE_PATHS.projectTables, titleKey: 'tableSeries.title', canvas: false },
  { pattern: ROUTE_PATHS.projectAdvanced, titleKey: 'project.advancedTitle', canvas: false },
  { pattern: ROUTE_PATHS.projectDataset, titleKey: 'nav.dataset', canvas: false },
  { pattern: ROUTE_PATHS.projectTraining, titleKey: 'training.pageTitle', canvas: false },
  { pattern: ROUTE_PATHS.projectEvaluation, titleKey: 'nav.evaluation', canvas: false },
  { pattern: ROUTE_PATHS.projectBenchmark, titleKey: 'nav.benchmark', canvas: false },
  { pattern: ROUTE_PATHS.projectFineTuning, titleKey: 'nav.training', canvas: false },
  { pattern: ROUTE_PATHS.projectDetail, titleKey: 'nav.pages', canvas: false },
  { pattern: ROUTE_PATHS.projects, titleKey: 'projects.title', canvas: false },
  { pattern: ROUTE_PATHS.root, titleKey: 'projects.title', canvas: false },
  { pattern: ROUTE_PATHS.models, titleKey: 'nav.models', canvas: false },
  { pattern: ROUTE_PATHS.playground, titleKey: 'nav.playground', canvas: false },
  { pattern: ROUTE_PATHS.settings, titleKey: 'nav.settings', canvas: false },
  { pattern: ROUTE_PATHS.about, titleKey: 'nav.about', canvas: false },
  { pattern: ROUTE_PATHS.users, titleKey: 'nav.users', canvas: false },
]

/** Canonical and legacy Italian admin-protected route prefixes. */
export const ADMIN_PROTECTED_PREFIXES = [
  ROUTE_PATHS.settings,
  ROUTE_PATHS.users,
  '/impostazioni',
  '/utenti',
] as const

export function normalizePathname(pathname: string): string {
  if (pathname.length <= 1) return pathname
  return pathname.replace(/\/+$/, '') || '/'
}

export function matchRouteMetadata(pathname: string): RouteMetadataEntry | null {
  const normalized = normalizePathname(pathname)
  for (const entry of ROUTE_METADATA) {
    if (matchPath({ path: entry.pattern, end: true }, normalized)) {
      return entry
    }
  }
  return null
}

/** True on full-viewport canvas workspace routes (`/projects/:id/studio`, `/table/:blockId`). */
export function isCanvasWorkspacePath(pathname: string): boolean {
  return matchRouteMetadata(pathname)?.canvas === true
}

/** True on canonical or legacy Italian admin-protected paths (`/settings`, `/users`, `/impostazioni`, `/utenti`). */
export function isAdminProtectedPath(pathname: string): boolean {
  const normalized = normalizePathname(pathname)
  return ADMIN_PROTECTED_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  )
}
