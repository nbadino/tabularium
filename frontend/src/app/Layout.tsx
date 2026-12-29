/** Global navigation by activity, with the subsections visible in their context. */

import { Suspense, useEffect, useRef, useState } from 'react'
import { Outlet, useLocation } from 'react-router'
import { useI18n } from '../i18n'
import { apiGet } from '../lib/api'
import { useInferenceSyncQuery } from '../lib/queries'
import type { HealthResponse, Project, UpdateStatus } from '../lib/types'
import { writeActiveProject } from './activeProject'
import { useAuth } from './auth'
import { CommandPalette } from './CommandPalette'
import { ErrorBoundary } from './ErrorBoundary'
import { IconCheck, IconExternal } from './icons'
import { LocaleSwitch } from './LocaleSwitch'
import { LogoMark } from './Logo'
import { projectIdOf, projectPath, switchProjectPath } from './projectPaths'
import { ActiveRunsIndicator } from './RunControls'
import { useRouteDocumentTitle } from './routeTitles'
import { Menu, PageSkeleton } from './ui'
import { GuardedLink, GuardedNavLink } from './unsavedChanges'

// The project is the container of the work (docs/UX_SIMPLIFICATION.md): the
// main navigation chooses between projects and the instance's models, and
// presents the tool itself.
const NAV = [
  { to: '/projects', labelKey: 'nav.projects' },
  { to: '/models', labelKey: 'nav.models' },
  { to: '/about', labelKey: 'nav.about' },
]

/**
 * Who is signed in and the instance's commands in a single menu: Users and Settings (for the
 * admin), help, sign-out. They are rarely needed and were all in the header. The only thing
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
    apiGet<UpdateStatus>('/system/update')
      .then((s) => alive && setUpdate(s))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [isAdmin])

  const roleKey = user
    ? `users.role${user.role.charAt(0).toUpperCase()}${user.role.slice(1)}`
    : null
  return (
    <>
      {down && (
        <span
          role="alert"
          className="badge border-[color:var(--color-sig-plate)] bg-[color:var(--color-sig-plate)] text-white"
        >
          {t('app.backendDown')}
        </span>
      )}
      {update?.update_available && update.latest && (
        <GuardedNavLink
          to="/settings?s=environment"
          className="badge no-underline"
          title={t('settings.envUpdateTitle', { version: update.latest })}
        >
          {t('app.updateAvailable', { version: update.latest })}
        </GuardedNavLink>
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
          <GuardedNavLink to="/users" className="menu-item">
            {t('nav.users')}
          </GuardedNavLink>
        )}
        <GuardedNavLink to="/settings" className="menu-item">
          {t('nav.settings')}
        </GuardedNavLink>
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
const HELP_URL = 'https://tabularium-ocr.org/'

const MODEL_PATHS = ['/models', '/playground']
function sectionOf(path: string): string {
  if (MODEL_PATHS.includes(path)) return '/models'
  if (path === '/' || path === '/projects' || path.startsWith('/projects/')) return '/projects'
  return path
}

const PROJECT_TABS = [
  { section: '', key: 'nav.pages' },
  { section: 'recognitions', key: 'nav.recognitions' },
  { section: 'review', key: 'nav.reviewQueue' },
  { section: 'search', key: 'nav.search' },
  { section: 'tables', key: 'nav.tables' },
  { section: 'fine-tuning', key: 'nav.training' },
] as const

// Three steps (docs/UX_SIMPLIFICATION.md, Fine-tuning). The overview is the tab
// itself; comparing models belongs to evaluating.
const FINE_TUNING_STEPS = [
  { section: 'fine-tuning/data', key: 'workflow.dataset', also: [] as string[] },
  { section: 'fine-tuning/train', key: 'workflow.train', also: [] as string[] },
  { section: 'fine-tuning/evaluate', key: 'workflow.evaluate', also: ['fine-tuning/compare'] },
] as const

/**
 * What remounts the page: a new section or a new project, not a new item inside
 * the same section (opening another run keeps the results page mounted).
 */
function pageKey(pathname: string): string {
  const m = /^\/projects\/(\d+)\/?([^/]*)/.exec(pathname)
  return m ? `/projects/${m[1]}/${m[2]}` : pathname
}

/** The project's own bar: which project (switchable) and its three sections. */
function ProjectNav({ id, pathname }: { id: number; pathname: string }) {
  const { t } = useI18n()
  const [projects, setProjects] = useState<Project[] | null>(null)
  useEffect(() => {
    writeActiveProject(id)
  }, [id])
  useEffect(() => {
    let alive = true
    apiGet<{ items: Project[] }>('/projects')
      .then((r) => alive && setProjects(r.items))
      .catch(() => {})
    return () => {
      alive = false
    }
  }, [])
  const rest = pathname.replace(/^\/projects\/\d+\/?/, '')
  const current = rest.startsWith('recognitions')
    ? 'recognitions'
    : rest.startsWith('fine-tuning')
      ? 'fine-tuning'
      : rest.split('/')[0]
  const currentProject = projects?.find((p) => p.id === id)
  return (
    <>
      <nav aria-label={t('nav.projectNav')} className="section-nav items-center">
        {projects && projects.length > 1 ? (
          <Menu
            align="left"
            className="mr-2"
            ariaLabel={t('nav.switchProject')}
            label={
              <span className="max-w-[28ch] truncate text-[13px] font-semibold">
                {currentProject?.name ?? '—'}
              </span>
            }
          >
            {projects.map((p) => (
              <GuardedLink
                key={p.id}
                to={switchProjectPath(pathname, p.id)}
                aria-current={p.id === id ? 'page' : undefined}
                className={`menu-item ${p.id === id ? 'active' : ''}`}
              >
                <span className="truncate">{p.name}</span>
                {p.id === id && <IconCheck size={12} className="ml-auto shrink-0" />}
              </GuardedLink>
            ))}
          </Menu>
        ) : (
          <span className="mr-2 max-w-[28ch] truncate text-[13px] font-semibold">
            {currentProject?.name ?? ''}
          </span>
        )}
        {PROJECT_TABS.map(({ section, key }) => (
          <GuardedLink
            key={key}
            to={section ? projectPath(id, section) : projectPath(id)}
            aria-current={current === section ? 'page' : undefined}
            className="section-link"
          >
            {t(key)}
          </GuardedLink>
        ))}
      </nav>
      {current === 'fine-tuning' && (
        <nav aria-label={t('workflow.refineNav')} className="section-nav">
          {FINE_TUNING_STEPS.map(({ section, key, also }) => (
            <GuardedLink
              key={section}
              to={projectPath(id, section)}
              aria-current={
                rest === section || (also as readonly string[]).includes(rest) ? 'page' : undefined
              }
              className="section-link"
            >
              {t(key)}
            </GuardedLink>
          ))}
        </nav>
      )}
    </>
  )
}

export default function Layout() {
  const { t } = useI18n()
  const location = useLocation()
  const headerRef = useRef<HTMLElement | null>(null)
  // The content has scrolled under the header: the header says so with a shadow.
  const [scrolled, setScrolled] = useState(false)
  const projectId = projectIdOf(location.pathname)
  const isCanvasWorkspace =
    /^\/progetti\/\d+\/studio/.test(location.pathname) || location.pathname.startsWith('/tabella')
  useRouteDocumentTitle()
  // Every page reads the inference state (GPU chip, banner, prefill engines): the sync on startup
  // avoids showing stale availability/latency from localStorage, which before were updated only
  // by opening the Home.
  useInferenceSyncQuery()
  useEffect(() => {
    const el = headerRef.current
    if (!el || isCanvasWorkspace) {
      document.documentElement.style.removeProperty('--sticky-header-h')
      return
    }
    let lastHeight: number | null = null
    const syncHeaderHeight = (entry?: ResizeObserverEntry) => {
      const rectHeight = el.getBoundingClientRect().height
      const rawHeight =
        rectHeight > 0
          ? rectHeight
          : (entry?.borderBoxSize?.[0]?.blockSize ?? entry?.contentRect.height ?? 0)
      const nextHeight = Math.round(rawHeight)
      if (nextHeight > 0 && nextHeight !== lastHeight) {
        lastHeight = nextHeight
        document.documentElement.style.setProperty('--sticky-header-h', `${nextHeight}px`)
      }
    }
    syncHeaderHeight()
    if (typeof ResizeObserver === 'undefined') {
      return () => {
        document.documentElement.style.removeProperty('--sticky-header-h')
      }
    }
    const observer = new ResizeObserver((entries) => {
      syncHeaderHeight(entries[entries.length - 1])
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      document.documentElement.style.removeProperty('--sticky-header-h')
    }
  }, [isCanvasWorkspace])
  useEffect(() => {
    if (isCanvasWorkspace) {
      setScrolled(false)
      return
    }
    const onScroll = () => setScrolled(window.scrollY > 4)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [isCanvasWorkspace, location.pathname])
  return (
    <div
      className={
        isCanvasWorkspace
          ? 'app-shell-canvas flex min-w-0 flex-col bg-[color:var(--color-sheet)]'
          : 'flex min-h-screen min-w-0 flex-col bg-[color:var(--color-sheet)]'
      }
    >
      <a
        href="#contenuto"
        className="sr-only focus:not-sr-only focus:absolute focus:left-2 focus:top-2 focus:z-50 focus:bg-[color:var(--color-ink)] focus:px-3 focus:py-1.5 focus:text-white"
      >
        {t('app.skipToContent')}
      </a>

      <header
        ref={headerRef}
        className={`app-header relative z-40 shrink-0 border-b border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] ${
          isCanvasWorkspace ? '' : 'app-header-sticky'
        }`}
        data-scrolled={scrolled || undefined}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-1 px-5 py-2.5">
          <GuardedLink
            to="/projects"
            className="flex min-h-[24px] items-center gap-2 text-[16px] font-semibold tracking-[-0.025em] text-[color:var(--color-ink)] no-underline hover:opacity-80"
          >
            <LogoMark size={20} />
            <span>Tabularium</span>
          </GuardedLink>
          <nav aria-label={t('app.navSections')} className="flex gap-4">
            {NAV.map(({ to, labelKey }) => (
              <GuardedLink
                key={to}
                to={to}
                aria-current={sectionOf(location.pathname) === to ? 'page' : undefined}
                className="top-link"
              >
                {t(labelKey)}
              </GuardedLink>
            ))}
          </nav>
          <div className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <ActiveRunsIndicator />
            <CommandPalette />
            <LocaleSwitch />
            <AccountMenu />
          </div>
        </div>
        {projectId != null && <ProjectNav id={projectId} pathname={location.pathname} />}
      </header>

      <main
        id="contenuto"
        tabIndex={-1}
        className={isCanvasWorkspace ? 'app-main-canvas flex-1' : 'min-w-0 flex-1'}
        onScroll={isCanvasWorkspace ? (e) => setScrolled(e.currentTarget.scrollTop > 4) : undefined}
      >
        {/* When the section changes the content enters (it does not appear abruptly), and while
            its code arrives its shape stays — the header and the tabs remain where they are. */}
        <ErrorBoundary tier="route" resetKeys={[location.pathname]}>
          <Suspense fallback={<PageSkeleton label={t('app.loadingModule')} />}>
            <div
              key={pageKey(location.pathname)}
              className={isCanvasWorkspace ? 'h-full' : 'workspace-page'}
            >
              <Outlet />
            </div>
          </Suspense>
        </ErrorBoundary>
      </main>
    </div>
  )
}
