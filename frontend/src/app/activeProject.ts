/**
 * The active project, a single one for the whole app.
 *
 * Six pages asked "choose a project" and all six opened empty: the same decision, repeated. Here
 * the choice is remembered and every page starts from where you were. The selector stays
 * everywhere — switching archive halfway through the work must remain possible — but it is no
 * longer an entrance toll.
 */
import { useEffect, useRef, useState } from 'react'
import { useParams } from 'react-router'
import { apiGet } from '../lib/api'
import type { Project } from '../lib/types'

const KEY = 'tabularium.activeProject'

export function readActiveProject(): number | null {
  try {
    const raw = Number(localStorage.getItem(KEY))
    return Number.isInteger(raw) && raw > 0 ? raw : null
  } catch {
    return null
  }
}

export function writeActiveProject(id: number | null): void {
  try {
    if (id == null) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, String(id))
  } catch {
    /* storage not available: we go without memory, nothing breaks */
  }
}

/**
 * Which project to open: the remembered one when it still exists, otherwise the one with the most
 * pages — the corpus really being worked on.
 */
export function pickActive(items: Project[]): number | null {
  const remembered = readActiveProject()
  const chosen =
    items.find((p) => p.id === remembered) ??
    [...items].sort((a, b) => b.pages_count - a.pages_count)[0]
  return chosen?.id ?? null
}

/**
 * The project of a `/progetti/:id/...` route, or null outside a project. Inside
 * a project the URL decides, so pages hide their own project selector.
 */
export function useRouteProjectId(): number | null {
  const { id } = useParams()
  const n = Number(id)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * Load the list of projects and open the active one at once.
 *
 * `onPick` receives the initial choice exactly as if the user had made it: the page's side
 * effects stay written in one place, its selection handler.
 */
export function useProjects(
  onPick: (pid: number) => void,
  onError?: (e: unknown) => void,
): Project[] {
  const [projects, setProjects] = useState<Project[]>([])
  const routeId = useRouteProjectId()
  const pick = useRef(onPick)
  const fail = useRef(onError)
  pick.current = onPick
  fail.current = onError

  useEffect(() => {
    let alive = true
    if (routeId != null) {
      pick.current(routeId)
      apiGet<Project>(`/projects/${routeId}`)
        .then((project) => {
          if (alive) setProjects([project])
        })
        .catch((e) => {
          if (alive) fail.current?.(e)
        })
    } else {
      apiGet<{ items: Project[] }>('/projects')
        .then((r) => {
          if (!alive) return
          setProjects(r.items)
          const id = pickActive(r.items)
          if (id != null) pick.current(id)
        })
        .catch((e) => {
          if (alive) fail.current?.(e)
        })
    }
    return () => {
      alive = false
    }
    // The route project never changes for a mounted page: Layout remounts the
    // page when the path (and so the project) changes.
  }, [])

  return projects
}
