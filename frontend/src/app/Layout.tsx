/** Global navigation by activity, with the subsections visible in their context. */
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router'
import { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { apiGet } from '../lib/api'
import { syncInferenceFromBackend } from './inference'
import type { HealthResponse, Project, UpdateStatus } from '../lib/types'
import { projectIdOf, projectPath, switchProjectPath } from './projectPaths'
import { writeActiveProject } from './activeProject'
import { useI18n } from '../i18n'
import { useAuth } from './auth'
import { CommandPalette } from './CommandPalette'
import { LocaleSwitch } from './LocaleSwitch'
import { ActiveRunsIndicator } from './RunControls'
import { Menu, PageSkeleton } from './ui'
import { IconArchive, IconExternal, IconModels } from './icons'

interface NavItem {
  to: string
  labelKey: string
  Icon: (p: { size?: number }) => React.ReactElement
}

// The project is the container of the work (docs/UX_SIMPLIFICATION.md): the
// main navigation only chooses between projects and the instance's models.
const NAV: NavItem[] = [
  { to: '/progetti', labelKey: 'nav.projects', Icon: IconArchive },
  { to: '/modelli', labelKey: 'nav.models', Icon: IconModels },
]

/**
 * Who is signed in and the instance's commands in a single menu: Users and Settings (for the
 * admin), language, sign-out. They are rarely needed and were all in the header. The only thing
 * left outside is the "backend unreachable" alarm, which cannot wait for a click.
 */
function AccountMenu() {
  const { t } = useI18n()
  const { user, logout } = useAuth()
  const [down, setDown] = useState(false)

  const [update, setUpdate] = useState<UpdateStatus | null>(null)

  // Only the alarm: the version is in Settings.
  useEffect(() => {
    apiGet<HealthResponse>('/health').catch(() => setDown(true))
  }, [])

  // A newer release, for whoever can install it. The server asks GitHub (cached),
  // so the page never calls a third party; a failure just shows nothing.
  const isAdmin = user?.role === 'admin'
  useEffect(() => {
    if (!isAdmin) return
    let alive = true
    apiGet<UpdateStatus>('/system/update').then((s) => alive && setUpdate(s)).catch(() => {})
    return () => { alive = false }
  }, [isAdmin])

  const roleKey = user ? `users.role${user.role.charAt(0).toUpperCase()}${user.role.slice(1)}` : null
  return (
    <>
      {down && (
        <span className="badge border-[color:var(--color-sig-plate)] bg-[color:var(--color-sig-plate)] text-white">
          {t('app.backendDown')}
        </span>
      )}
      {update?.update_available && update.latest && (
        <NavLink to="/impostazioni?s=ambiente" className="badge no-underline" title={t('settings.envUpdateTitle', { version: update.latest })}>
          {t('app.updateAvailable', { version: update.latest })}
        </NavLink>
      )}
      <Menu
        label={<span className="max-w-[14ch] truncate">{user?.username ?? t('layout.menu')}</span>}
      >
        {user && roleKey && (
          <>
            <div className="px-2 pt-1 pb-1.5">
              <div className="max-w-[24ch] truncate text-[13px] font-semibold">{user.username}</div>
              <div className="text-[11px] text-[color:var(--color-ink-3)]">{t(roleKey)}</div>
            </div>
            <hr className="menu-sep" />
          </>
        )}
        {user?.role === 'admin' && (
          <NavLink to="/utenti" className="menu-item">
            {t('nav.users')}
          </NavLink>
        )}
        <NavLink to="/impostazioni" className="menu-item">
          {t('nav.settings')}
        </NavLink>
        <a
          href={HELP_URL}
          target="_blank"
          rel="noreferrer"
          title={t('nav.helpExternal')}
          className="menu-item no-underline"
        >
          <span>{t('nav.help')}</span>
          <IconExternal size={11} className="ml-auto text-[color:var(--color-ink-3)]" />
        </a>
        <LocaleSwitch />
        {user && (
          <>
            <hr className="menu-sep" />
            <button type="button" onClick={() => void logout()} className="menu-item">
              {t('layout.logout')}
            </button>
          </>
        )}
      </Menu>
    </>
  )
}

/** The user guide (mkdocs site_url): the interface explains itself, the guide goes deeper. */
const HELP_URL = 'https://nbadino.github.io/tabularium/'

const MODEL_PATHS = ['/modelli', '/playground']
function sectionOf(path: string): string {
  if (MODEL_PATHS.includes(path)) return '/modelli'
  if (path === '/' || path === '/progetti' || path.startsWith('/progetti/')) return '/progetti'
  return path
}

const PROJECT_TABS = [
  { section: '', key: 'nav.pages' },
  { section: 'riconoscimenti', key: 'nav.recognitions' },
  { section: 'fine-tuning', key: 'nav.training' },
] as const

// Three steps (docs/UX_SIMPLIFICATION.md, Fine-tuning). The overview is the tab
// itself; comparing models belongs to evaluating.
const FINE_TUNING_STEPS = [
  { section: 'fine-tuning/dati', key: 'workflow.dataset', also: [] as string[] },
  { section: 'fine-tuning/addestra', key: 'workflow.train', also: [] as string[] },
  { section: 'fine-tuning/valuta', key: 'workflow.evaluate', also: ['fine-tuning/confronta'] },
] as const

/**
 * What remounts the page: a new section or a new project, not a new item inside
 * the same section (opening another run keeps the results page mounted).
 */
function pageKey(pathname: string): string {
  const m = /^\/progetti\/(\d+)\/?([^/]*)/.exec(pathname)
  return m ? `/progetti/${m[1]}/${m[2]}` : pathname
}

/** The project's own bar: which project (switchable) and its three sections. */
function ProjectNav({ id, pathname }: { id: number; pathname: string }) {
  const { t } = useI18n()
  const navigate = useNavigate()
  const [projects, setProjects] = useState<Project[] | null>(null)
  useEffect(() => {
    writeActiveProject(id)
  }, [id])
  useEffect(() => {
    let alive = true
    apiGet<{ items: Project[] }>('/projects').then((r) => alive && setProjects(r.items)).catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  const rest = pathname.replace(/^\/progetti\/\d+\/?/, '')
  const current = rest.startsWith('riconoscimenti') ? 'riconoscimenti' : rest.startsWith('fine-tuning') ? 'fine-tuning' : rest.startsWith('studio') ? 'studio' : ''
  return (
    <>
      <nav aria-label={t('nav.projectNav')} className="section-nav items-center">
        {projects && projects.length > 1 ? (
          <select
            aria-label={t('nav.switchProject')}
            value={id}
            onChange={(e) => navigate(switchProjectPath(pathname, Number(e.target.value)))}
            className="fld mr-2 w-auto max-w-[28ch] py-0.5 text-[13px] font-semibold"
          >
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        ) : (
          <span className="mr-2 max-w-[28ch] truncate text-[13px] font-semibold">
            {projects?.find((p) => p.id === id)?.name ?? ''}
          </span>
        )}
        {PROJECT_TABS.map(({ section, key }) => (
          <Link
            key={key}
            to={section ? projectPath(id, section) : projectPath(id)}
            aria-current={current === section ? 'page' : undefined}
            className="section-link"
          >
            {t(key)}
          </Link>
        ))}
      </nav>
      {current === 'fine-tuning' && (
        <nav aria-label={t('workflow.refineNav')} className="section-nav">
          {FINE_TUNING_STEPS.map(({ section, key, also }) => (
            <Link
              key={section}
              to={projectPath(id, section)}
              aria-current={rest === section || (also as readonly string[]).includes(rest) ? 'page' : undefined}
              className="section-link"
            >
              {t(key)}
            </Link>
          ))}
        </nav>
      )}
    </>
  )
}

/**
 * The red plate under the live tab. A single one for the whole rail: when the section changes it
 * slides from the old tab to the new one instead of jumping. The position is measured after the
 * render (and at every change of width: language, window); the transition is switched on only
 * after the first measurement, so on startup the plate does not come sliding in from the left.
 */
function NavMark({ pathname }: { pathname: string }) {
  // The rail is found by going up from the plate: a ref on the <nav> would arrive after this
  // effect (React attaches the parent's refs after the children's).
  const ref = useRef<HTMLSpanElement>(null)
  const [box, setBox] = useState<{ x: number; w: number } | null>(null)
  const [ready, setReady] = useState(false)
  useLayoutEffect(() => {
    const root = ref.current?.parentElement
    if (!root) return
    const measure = () => {
      const el = root.querySelector<HTMLElement>('.navtab[data-active="true"]')
      setBox(el ? { x: el.offsetLeft, w: el.offsetWidth } : null)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure)
    ro.observe(root)
    root.querySelectorAll('.navtab').forEach((el) => ro.observe(el))
    return () => ro.disconnect()
  }, [pathname])
  // A timer and not requestAnimationFrame: in a background tab the frames are suspended and the
  // plate would never slide.
  useEffect(() => {
    if (!box || ready) return
    const id = window.setTimeout(() => setReady(true), 50)
    return () => window.clearTimeout(id)
  }, [box, ready])
  return (
    <span
      ref={ref}
      aria-hidden="true"
      className="navtab-mark"
      data-ready={ready || undefined}
      style={box ? { width: box.w, transform: `translateX(${box.x}px)` } : { display: 'none' }}
    />
  )
}

export default function Layout() {
  const { t } = useI18n()
  const location = useLocation()
  // The content has scrolled under the header: the header says so with a shadow.
  const [scrolled, setScrolled] = useState(false)
  const projectId = projectIdOf(location.pathname)
  // Every page reads the inference state (GPU chip, banner, prefill engines): the sync on startup
  // avoids showing stale availability/latency from localStorage, which before were updated only
  // by opening the Home.
  useEffect(() => {
    void syncInferenceFromBackend().catch(() => {})
    const id = setInterval(() => void syncInferenceFromBackend().catch(() => {}), 30_000)
    return () => clearInterval(id)
  }, [])
  return (
    <div className="flex h-screen min-w-0 flex-col overflow-hidden bg-[color:var(--color-sheet)]">
      <a
        href="#contenuto"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:bg-[color:var(--color-ink)] focus:px-3 focus:py-1.5 focus:text-white"
      >
        {t('app.skipToContent')}
      </a>

      <header className="app-header relative z-40 shrink-0 border-b border-[color:var(--color-rule-strong)]" data-scrolled={scrolled || undefined}>
        {/* row 1 — identity and global state */}
        <div className="flex min-w-0 flex-wrap items-center gap-3 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] py-1.5 pl-4 pr-3">
          <Link
            to="/progetti"
            className="text-[13px] font-bold tracking-[-0.02em] text-[color:var(--color-ink)] no-underline hover:opacity-80"
          >
            Tabularium
          </Link>
          <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <ActiveRunsIndicator />
            <CommandPalette />
            <AccountMenu />
          </div>
        </div>

        {/* row 2 — the sections, tabs edge to edge */}
        <nav aria-label={t('app.navSections')} className="nav-rail relative flex min-w-0 max-w-full flex-wrap md:flex-nowrap md:overflow-x-auto">

          {NAV.map(({ to, labelKey, Icon }) => (
            <Link key={to} to={to} aria-current={sectionOf(location.pathname) === to ? 'page' : undefined} className="shrink-0">
                <span className="navtab" data-active={sectionOf(location.pathname) === to}>
                  <Icon size={13} />
                  {t(labelKey)}
                </span>
            </Link>
          ))}
          <NavMark pathname={location.pathname} />
        </nav>
        {projectId != null && <ProjectNav id={projectId} pathname={location.pathname} />}
      </header>

      <main
        id="contenuto"
        className="min-h-0 flex-1 overflow-y-auto"
        onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 4)}
      >
        {/* When the section changes the content enters (it does not appear abruptly), and while
            its code arrives its shape stays — the header and the tabs remain where they are. */}
        <Suspense fallback={<PageSkeleton label={t('app.loadingModule')} />}>
          <div key={pageKey(location.pathname)} className={`h-full ${/^\/progetti\/\d+\/studio/.test(location.pathname) || location.pathname.startsWith('/tabella') ? '' : 'workspace-page'}`}>
            <Outlet />
          </div>
        </Suspense>
      </main>
    </div>
  )
}
