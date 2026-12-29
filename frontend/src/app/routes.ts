/**
 * Single source of truth for canonical English application route metadata.
 *
 * Intentionally free of React component imports so pure unit tests, layout helpers,
 * and document-title resolvers can import route definitions without pulling in page bundles.
 */
import { matchPath } from 'react-router'

export interface CanonicalRoute {
  /** Absolute canonical URL pattern (e.g. `/projects/:id/studio`). */
  readonly pattern: string
  /** Relative path segment passed to React Router `<Route path={...} />`. */
  readonly routePath: string
  /** Localization key used for the default document title. */
  readonly titleKey: string
  /** Whether the route uses the full-viewport canvas workspace shell. */
  readonly canvasWorkspace: boolean
}

export const ROUTES = {
  tableWorkspace: {
    pattern: '/table/:blockId',
    routePath: 'table/:blockId',
    titleKey: 'table.workspaceTitle',
    canvasWorkspace: true,
  },
  projectRecognitionRun: {
    pattern: '/projects/:id/recognitions/:runId',
    routePath: 'recognitions/:runId',
    titleKey: 'nav.results',
    canvasWorkspace: false,
  },
  projectRecognitions: {
    pattern: '/projects/:id/recognitions',
    routePath: 'recognitions',
    titleKey: 'nav.recognitions',
    canvasWorkspace: false,
  },
  projectStudio: {
    pattern: '/projects/:id/studio',
    routePath: 'studio',
    titleKey: 'studio.title',
    canvasWorkspace: true,
  },
  projectReview: {
    pattern: '/projects/:id/review',
    routePath: 'review',
    titleKey: 'reviewQueue.title',
    canvasWorkspace: false,
  },
  projectSearch: {
    pattern: '/projects/:id/search',
    routePath: 'search',
    titleKey: 'search.title',
    canvasWorkspace: false,
  },
  projectTables: {
    pattern: '/projects/:id/tables',
    routePath: 'tables',
    titleKey: 'tableSeries.title',
    canvasWorkspace: false,
  },
  projectAdvanced: {
    pattern: '/projects/:id/advanced',
    routePath: 'advanced',
    titleKey: 'project.advancedTitle',
    canvasWorkspace: false,
  },
  projectFineTuningData: {
    pattern: '/projects/:id/fine-tuning/data',
    routePath: 'fine-tuning/data',
    titleKey: 'nav.dataset',
    canvasWorkspace: false,
  },
  projectFineTuningTrain: {
    pattern: '/projects/:id/fine-tuning/train',
    routePath: 'fine-tuning/train',
    titleKey: 'training.pageTitle',
    canvasWorkspace: false,
  },
  projectFineTuningEvaluate: {
    pattern: '/projects/:id/fine-tuning/evaluate',
    routePath: 'fine-tuning/evaluate',
    titleKey: 'nav.evaluation',
    canvasWorkspace: false,
  },
  projectFineTuningCompare: {
    pattern: '/projects/:id/fine-tuning/compare',
    routePath: 'fine-tuning/compare',
    titleKey: 'nav.benchmark',
    canvasWorkspace: false,
  },
  projectFineTuning: {
    pattern: '/projects/:id/fine-tuning',
    routePath: 'fine-tuning',
    titleKey: 'nav.training',
    canvasWorkspace: false,
  },
  projectDetail: {
    pattern: '/projects/:id',
    routePath: 'projects/:id',
    titleKey: 'nav.pages',
    canvasWorkspace: false,
  },
  projects: {
    pattern: '/projects',
    routePath: 'projects',
    titleKey: 'projects.title',
    canvasWorkspace: false,
  },
  models: {
    pattern: '/models',
    routePath: 'models',
    titleKey: 'nav.models',
    canvasWorkspace: false,
  },
  playground: {
    pattern: '/playground',
    routePath: 'playground',
    titleKey: 'nav.playground',
    canvasWorkspace: false,
  },
  settings: {
    pattern: '/settings',
    routePath: 'settings',
    titleKey: 'nav.settings',
    canvasWorkspace: false,
  },
  about: {
    pattern: '/about',
    routePath: 'about',
    titleKey: 'nav.about',
    canvasWorkspace: false,
  },
  users: {
    pattern: '/users',
    routePath: 'users',
    titleKey: 'nav.users',
    canvasWorkspace: false,
  },
} as const satisfies Record<string, CanonicalRoute>

/** Ordered from most specific to least specific so `matchPath` picks the right section. */
export const CANONICAL_ROUTES: readonly CanonicalRoute[] = [
  ROUTES.tableWorkspace,
  ROUTES.projectRecognitionRun,
  ROUTES.projectRecognitions,
  ROUTES.projectStudio,
  ROUTES.projectReview,
  ROUTES.projectSearch,
  ROUTES.projectTables,
  ROUTES.projectAdvanced,
  ROUTES.projectFineTuningData,
  ROUTES.projectFineTuningTrain,
  ROUTES.projectFineTuningEvaluate,
  ROUTES.projectFineTuningCompare,
  ROUTES.projectFineTuning,
  ROUTES.projectDetail,
  ROUTES.projects,
  ROUTES.models,
  ROUTES.playground,
  ROUTES.settings,
  ROUTES.about,
  ROUTES.users,
]

export function normalizePathname(pathname: string): string {
  if (pathname.length <= 1) return pathname
  return pathname.replace(/\/+$/, '') || '/'
}

export function matchCanonicalRoute(pathname: string): CanonicalRoute | null {
  const normalized = normalizePathname(pathname)
  for (const route of CANONICAL_ROUTES) {
    if (matchPath({ path: route.pattern, end: true }, normalized)) {
      return route
    }
  }
  return null
}

/** Returns true when `pathname` corresponds to a full-viewport canvas workspace route. */
export function isCanvasWorkspacePath(pathname: string): boolean {
  return matchCanonicalRoute(pathname)?.canvasWorkspace ?? false
}

/** Canonical and legacy Italian admin-protected route prefixes. */
export const ADMIN_PROTECTED_PREFIXES = [
  ROUTES.settings.pattern,
  ROUTES.users.pattern,
  '/impostazioni',
  '/utenti',
] as const

/** True on canonical or legacy Italian admin-protected paths (`/settings`, `/users`, `/impostazioni`, `/utenti`). */
export function isAdminProtectedPath(pathname: string): boolean {
  const normalized = normalizePathname(pathname)
  return ADMIN_PROTECTED_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`),
  )
}

/** Instantiates dynamic route parameters with concrete sample IDs for tests. */
export function samplePathForPattern(pattern: string): string {
  return pattern.replace(':id', '3').replace(':runId', '42').replace(':blockId', '9')
}
