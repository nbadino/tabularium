/**
 * Command palette: ⌘K (Ctrl+K outside the Mac) from any screen.
 *
 * It leads to a section, a project, a page of the active project, or runs a rare action
 * (language, sign-out) without going through the menus. It replaces neither the rail nor the
 * menus — every command stays reachable with the mouse too — but whoever works from the keyboard
 * on hundreds of pages should not have to take their hands off it.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router'
import { useI18n } from '../i18n'
import { apiGet } from '../lib/api'
import { pageLabel } from '../lib/pageLabel'
import type { PageItem, Project } from '../lib/types'
import { readActiveProject, writeActiveProject } from './activeProject'
import { useAuth } from './auth'
import { IconSearch } from './icons'
import { projectPath } from './projectPaths'
import { useBackdropDismiss, useModalLayer } from './ui'

// `kind` is what the command is (section, project, page, action): it sits on the right of the
// row.
type Command = { id: string; kind: string; label: string; run: () => void }

// Beyond this, the list stops being a choice: refine the search.
const MAX_RESULTS = 50

// Project sections go through the section-scoped routes, which open them in the
// current project (app/legacyRoutes.ts).
const SECTIONS = [
  { to: '/projects', key: 'nav.projects' },
  { to: '/pages', key: 'nav.pages' },
  { to: '/recognize', key: 'nav.recognize' },
  { to: '/results', key: 'nav.results' },
  { to: '/studio', key: 'nav.annotate' },
  { to: '/review', key: 'nav.reviewQueue' },
  { to: '/search', key: 'nav.search' },
  { to: '/tables', key: 'nav.tables' },
  { to: '/fine-tuning', key: 'nav.training' },
  { to: '/dataset', key: 'nav.dataset' },
  { to: '/evaluate', key: 'nav.evaluation' },
  { to: '/compare', key: 'nav.benchmark' },
  { to: '/models', key: 'nav.models' },
  { to: '/playground', key: 'nav.playground' },
  { to: '/settings', key: 'nav.settings' },
  { to: '/about', key: 'nav.about' },
] as const

const PROJECT_SCOPED_PATHS = new Set<string>([
  '/pages',
  '/recognize',
  '/results',
  '/studio',
  '/review',
  '/search',
  '/tables',
  '/fine-tuning',
  '/dataset',
  '/evaluate',
  '/compare',
])

const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement ||
    target.isContentEditable
  )
}

/** Every word of the search must appear in the label, in any order. */
export function matchesQuery(label: string, query: string): boolean {
  const l = label.toLowerCase()
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => l.includes(w))
}

export function CommandPalette() {
  const { t } = useI18n()
  const { user } = useAuth()
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [active, setActive] = useState(0)
  const [projects, setProjects] = useState<Project[]>([])
  const [pages, setPages] = useState<{ project: Project; items: PageItem[] } | null>(null)
  const portalRef = useRef<HTMLDivElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const listRef = useRef<HTMLUListElement>(null)
  const listId = useId()

  useModalLayer({
    active: open,
    portalRef,
    dialogRef,
    initialFocusRef: inputRef,
    onClose: () => setOpen(false),
  })

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // Allow Cmd+K everywhere, and Ctrl+K outside text fields on Mac so Emacs Ctrl+K keeps working while typing.
      if (e.altKey || e.key.toLowerCase() !== 'k') return
      const isCmd = e.metaKey
      const isCtrl = e.ctrlKey && (!IS_MAC || !isEditableTarget(e.target))
      if (isCmd || isCtrl) {
        e.preventDefault()
        setOpen((v) => !v)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  // On opening: empty search and fetch fresh data. Focus and inert are managed by `useModalLayer`.
  useEffect(() => {
    if (!open) return
    setQuery('')
    setActive(0)
    let alive = true
    apiGet<{ items: Project[] }>('/projects')
      .then((r) => {
        if (!alive) return
        setProjects(r.items)
        const pid = readActiveProject()
        const project = r.items.find((p) => p.id === pid)
        if (project)
          apiGet<{ items: PageItem[] }>(`/projects/${project.id}/pages`)
            .then((p) => alive && setPages({ project, items: p.items }))
            .catch(() => {})
      })
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [open])

  const commands = useMemo<Command[]>(() => {
    const go = (to: string) => () => navigate(to)
    const hasProjects = projects.length > 0
    const out: Command[] = SECTIONS.filter(
      (s) => hasProjects || !PROJECT_SCOPED_PATHS.has(s.to),
    ).map((s) => ({
      id: `go:${s.to}`,
      kind: t('commands.groupGo'),
      label: t(s.key),
      run: go(s.to),
    }))
    if (user?.role === 'admin')
      out.push({
        id: 'go:/users',
        kind: t('commands.groupGo'),
        label: t('nav.users'),
        run: go('/users'),
      })
    for (const p of projects)
      out.push({
        id: `project:${p.id}`,
        kind: t('commands.kindProject'),
        label: p.name,
        run: () => {
          writeActiveProject(p.id)
          go(projectPath(p.id))()
        },
      })
    // There are hundreds of pages: they come in only when something is searched for.
    if (pages && query.trim())
      for (const pg of pages.items)
        out.push({
          id: `page:${pg.id}`,
          kind: `${t('commands.kindPage')} · ${pages.project.name}`,
          label: pageLabel(pg),
          run: go(projectPath(pages.project.id, 'studio', { page: pg.id })),
        })
    return out
  }, [t, user, projects, pages, query, navigate])

  const results = useMemo(
    () => commands.filter((c) => matchesQuery(`${c.label} ${c.kind}`, query)).slice(0, MAX_RESULTS),
    [commands, query],
  )
  const current = Math.min(active, Math.max(0, results.length - 1))

  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${current}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [current])

  const backdropDismiss = useBackdropDismiss(() => setOpen(false), open)

  const runAt = (i: number) => {
    const cmd = results[i]
    if (!cmd) return
    setOpen(false)
    cmd.run()
  }

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="btn btn-sm justify-start sm:w-48 text-[color:var(--color-ink-2)]"
        aria-keyshortcuts={IS_MAC ? 'Meta+K' : 'Control+K'}
      >
        <IconSearch size={12} />
        {t('commands.open')}
        <kbd className="mono ml-auto hidden sm:inline rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] px-1 text-[11px] text-[color:var(--color-ink-3)]">
          {IS_MAC ? '⌘K' : 'Ctrl K'}
        </kbd>
      </button>
      {open &&
        createPortal(
          <div
            ref={portalRef}
            className="modal-backdrop fixed inset-0 z-50 flex items-start justify-center bg-[rgb(17_17_17/0.3)] px-4 pt-[10vh]"
            {...backdropDismiss}
          >
            {/* A wide, low bar, like Spotlight: the field on top, the results in a short list
                below, what each entry is on the right. */}
            <div
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-label={t('commands.title')}
              className="modal-panel float-layer flex w-full max-w-3xl flex-col overflow-hidden"
            >
              <div className="flex items-center gap-3 px-4 py-1">
                <IconSearch size={16} className="shrink-0 text-[color:var(--color-ink-3)]" />
                <input
                  ref={inputRef}
                  value={query}
                  onChange={(e) => {
                    setQuery(e.target.value)
                    setActive(0)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowDown') {
                      e.preventDefault()
                      setActive((current + 1) % Math.max(1, results.length))
                    } else if (e.key === 'ArrowUp') {
                      e.preventDefault()
                      setActive((current - 1 + results.length) % Math.max(1, results.length))
                    } else if (e.key === 'Enter') {
                      e.preventDefault()
                      runAt(current)
                    }
                  }}
                  role="combobox"
                  aria-label={t('commands.searchLabel')}
                  aria-expanded="true"
                  aria-controls={listId}
                  aria-activedescendant={results[current] ? `${listId}-${current}` : undefined}
                  aria-autocomplete="list"
                  placeholder={t('commands.placeholder')}
                  className="h-12 min-w-0 flex-1 rounded-[var(--radius-sm)] bg-transparent text-[15px] placeholder:text-[color:var(--color-ink-3)]"
                />
                <kbd className="mono shrink-0 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] px-1.5 text-[11px] text-[color:var(--color-ink-3)]">
                  Esc
                </kbd>
              </div>
              <ul
                ref={listRef}
                id={listId}
                role="listbox"
                aria-label={t('commands.resultsLabel')}
                className="max-h-[min(14.5rem,45vh)] overflow-y-auto border-t border-[color:var(--color-rule)] p-1.5"
              >
                {results.length === 0 && (
                  <li
                    role="status"
                    className="px-3 py-5 text-center text-[12px] text-[color:var(--color-ink-3)]"
                  >
                    {t('commands.empty')}
                  </li>
                )}
                {results.map((c, i) => (
                  <li
                    key={c.id}
                    id={`${listId}-${i}`}
                    data-index={i}
                    role="option"
                    aria-selected={i === current}
                    onMouseMove={() => i !== current && setActive(i)}
                    onClick={() => runAt(i)}
                    className={`flex cursor-pointer items-baseline justify-between gap-4 rounded-[var(--radius-md)] px-3 py-2 text-[13px] ${
                      i === current ? 'bg-[color:var(--color-sig-wash)]' : ''
                    }`}
                  >
                    <span className="truncate">{c.label}</span>
                    <span className="shrink-0 truncate text-[11px] text-[color:var(--color-ink-3)]">
                      {c.kind}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          </div>,
          document.body,
        )}
    </>
  )
}
