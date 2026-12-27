/**
 * Where the routes of the old section-based navigation and Italian paths now live.
 * Links, bookmarks and e-mails pointing at `/annotazione?project=2&page=9` or
 * `/progetti/2/riconoscimenti/24` keep working: they land in the same place
 * under the canonical English routes.
 */
import { projectPath } from './projectPaths'

const FINE_TUNING: Record<string, string> = {
  '/fine-tuning': 'fine-tuning',
  '/dataset': 'fine-tuning/data',
  '/training': 'fine-tuning/train',
  '/train': 'fine-tuning/train',
  '/valutazione': 'fine-tuning/evaluate',
  '/evaluate': 'fine-tuning/evaluate',
  '/benchmark': 'fine-tuning/compare',
  '/compare': 'fine-tuning/compare',
}

// The project sections the command palette and legacy bookmarks open in the current project.
const SECTIONS: Record<string, string> = {
  ...FINE_TUNING,
  '/revisione': 'review',
  '/review': 'review',
  '/cerca': 'search',
  '/search': 'search',
  '/tabelle': 'tables',
  '/tables': 'tables',
}

// Top-level Italian routes that redirect directly to their English canonical equivalents.
const TOP_LEVEL_ALIASES: Record<string, string> = {
  '/progetti': '/projects',
  '/modelli': '/models',
  '/impostazioni': '/settings',
  '/utenti': '/users',
}

// Sub-route translations under `/progetti/:id/...`.
const ITALIAN_PROJECT_SUBROUTES: Record<string, string> = {
  riconoscimenti: 'recognitions',
  revisione: 'review',
  cerca: 'search',
  tabelle: 'tables',
  avanzate: 'advanced',
  studio: 'studio',
  'fine-tuning': 'fine-tuning',
  'fine-tuning/dati': 'fine-tuning/data',
  'fine-tuning/addestra': 'fine-tuning/train',
  'fine-tuning/valuta': 'fine-tuning/evaluate',
  'fine-tuning/confronta': 'fine-tuning/compare',
}

export const LEGACY_PATHS = [
  '/archivio',
  '/pages',
  '/riconosci',
  '/recognize',
  '/annotazione',
  '/studio',
  '/risultati',
  '/results',
  ...Object.keys(SECTIONS),
  ...Object.keys(TOP_LEVEL_ALIASES),
]

export function legacyTarget(pathname: string, search: string, activeId: number | null): string {
  // Direct top-level Italian aliases preserve all query parameters untouched.
  const topAlias = TOP_LEVEL_ALIASES[pathname]
  if (topAlias) return `${topAlias}${search}`

  // Legacy Italian table workspace route: `/tabella/:blockId` -> `/table/:blockId`.
  const tableMatch = /^\/tabella\/([^/]+)$/.exec(pathname)
  if (tableMatch) return `/table/${tableMatch[1]}${search}`

  // Legacy Italian project routes: `/progetti/:id/...` -> `/projects/:id/...`.
  const projMatch = /^\/progetti\/(\d+)(?:\/(.*))?$/.exec(pathname)
  if (projMatch) {
    const pid = Number(projMatch[1])
    const sub = (projMatch[2] ?? '').replace(/\/+$/, '')
    if (!sub) return `${projectPath(pid)}${search}`
    const runMatch = /^riconoscimenti\/(\d+)$/.exec(sub)
    if (runMatch) return `${projectPath(pid, `recognitions/${Number(runMatch[1])}`)}${search}`
    const mapped = ITALIAN_PROJECT_SUBROUTES[sub]
    if (mapped) return `/projects/${pid}/${mapped}${search}`
    return `/projects/${pid}/${sub}${search}`
  }

  const params = new URLSearchParams(search)
  const id = Number(params.get('project')) || activeId
  params.delete('project')
  if (!id) return '/projects'
  const rest = () => {
    const qs = params.toString()
    return qs ? `?${qs}` : ''
  }
  if (pathname === '/archivio' || pathname === '/pages') return `${projectPath(id)}${rest()}`
  if (pathname === '/riconosci' || pathname === '/recognize')
    return `${projectPath(id, 'recognitions')}${rest()}`
  if (pathname === '/annotazione' || pathname === '/studio')
    return `${projectPath(id, 'studio')}${rest()}`
  if (pathname === '/risultati' || pathname === '/results') {
    const run = Number(params.get('run'))
    params.delete('run')
    return `${run ? projectPath(id, `recognitions/${run}`) : projectPath(id, 'recognitions')}${rest()}`
  }
  const section = SECTIONS[pathname]
  if (section) return `/projects/${id}/${section}${rest()}`
  return '/projects'
}
