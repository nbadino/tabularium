/**
 * The project is the container of the work: every section of it lives under
 * `/projects/:id`, so the URL says which project a screen is about and no page
 * needs a project selector of its own.
 */

export type ProjectSection =
  | 'recognitions'
  | 'studio'
  | 'review'
  | 'search'
  | 'tables'
  | 'fine-tuning'
  | 'advanced'
  | `recognitions/${number}`
  | `fine-tuning/${string}`

export function projectPath(
  id: number,
  section?: ProjectSection,
  search?: Record<string, string | number | null | undefined>,
): string {
  const base = section ? `/projects/${id}/${section}` : `/projects/${id}`
  const query = new URLSearchParams()
  for (const [k, v] of Object.entries(search ?? {}))
    if (v != null && v !== '') query.set(k, String(v))
  const qs = query.toString()
  return qs ? `${base}?${qs}` : base
}

/** The same section of another project; an item id (a run) belongs to the old one and is dropped. */
export function switchProjectPath(pathname: string, id: number): string {
  const rest = pathname
    .replace(/^\/(?:projects|progetti)\/\d+\/?/, '')
    .split('/')
    .filter(Boolean)
  if (rest[0] === 'recognitions' || rest[0] === 'riconoscimenti')
    return projectPath(id, 'recognitions')
  return rest.length ? `/projects/${id}/${rest.join('/')}` : projectPath(id)
}

/** The project id in a `/projects/:id/...` path, or null outside a project. */
export function projectIdOf(pathname: string): number | null {
  const m = /^\/projects\/(\d+)(?:\/|$)/.exec(pathname)
  return m ? Number(m[1]) : null
}

/**
 * Validate a `returnTo` query value strictly as an internal `/progetti/:id...` path
 * to prevent open redirects.
 */
export function validateReturnTo(raw: string | null | undefined): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!/^\/(?:projects|progetti)\/\d+(?:\/|$|\?|#)/.test(trimmed)) return null
  if (trimmed.startsWith('//') || trimmed.includes('\\') || /[\r\n]/.test(trimmed)) return null
  const pathOnly = trimmed.split(/[?#]/, 1)[0]
  if (pathOnly.split('/').some((seg) => seg === '..')) return null
  return trimmed
}

/** Build a `/modelli` link that preserves a validated project return path. */
export function modelsHubPath(returnTo?: string | null): string {
  const safe = validateReturnTo(returnTo)
  if (!safe) return '/models'
  return `/models?returnTo=${encodeURIComponent(safe)}`
}
