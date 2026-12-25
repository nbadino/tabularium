import { Component, lazy, Suspense, useEffect } from 'react'
import type { ReactElement } from 'react'
import { Link, Navigate, Route, Routes } from 'react-router'
import AuthGate from './app/AuthGate'
import Layout from './app/Layout'
import { ConfirmProvider } from './app/confirm'
import { useAuth } from './app/auth'
import { LegacyRedirect } from './app/LegacyRedirect'
import { LEGACY_PATHS } from './app/legacyRoutes'
const RecognizePage = lazy(() => import('./pages/RecognizePage'))
const ResultsPage = lazy(() => import('./pages/ResultsPage'))
const ModelsHubPage = lazy(() => import('./pages/ModelsHubPage'))
const ProjectsPage = lazy(() => import('./pages/ProjectsPage'))
const ProjectDetailPage = lazy(() => import('./pages/ProjectDetailPage'))
const ProjectAdvancedPage = lazy(() => import('./pages/ProjectAdvancedPage'))
const AnnotationPage = lazy(() => import('./pages/AnnotationEntry'))
const TableWorkspacePage = lazy(() => import('./pages/TableEntry'))
const FineTuningPage = lazy(() => import('./pages/FineTuningPage'))
const DatasetPage = lazy(() => import('./pages/DatasetPage'))
const TrainingPage = lazy(() => import('./pages/TrainingPage'))
const EvaluationPage = lazy(() => import('./pages/EvaluationPage'))
const BenchmarkPage = lazy(() => import('./pages/BenchmarkPage'))
const PlaygroundPage = lazy(() => import('./pages/PlaygroundPage'))
const SettingsPage = lazy(() => import('./pages/settings/SettingsPage'))
const ReviewQueuePage = lazy(() => import('./pages/ReviewQueuePage'))
const SearchPage = lazy(() => import('./pages/SearchPage'))
const TableSeriesPage = lazy(() => import('./pages/TableSeriesPage'))
const AboutPage = lazy(() => import('./pages/about/AboutPage'))
const UsersPage = lazy(() => import('./pages/UsersPage'))
import { ErrorNotice, Loading } from './app/ui'
import { useI18n } from './i18n'

type ChunkLoadBoundaryProps = { children: ReactElement }
type ChunkLoadBoundaryState = { error: Error | null }

/** Recover an already open page when a build has replaced the hashed chunks. */
class ChunkLoadBoundary extends Component<ChunkLoadBoundaryProps, ChunkLoadBoundaryState> {
  state: ChunkLoadBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): ChunkLoadBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error) {
    const message = error instanceof Error ? error.message : ''
    if (!/ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed/i.test(message)) {
      return
    }
    try {
      const key = `tabularium.chunk-reload:${window.location.pathname}`
      if (window.sessionStorage.getItem(key) === '1') return
      window.sessionStorage.setItem(key, '1')
      window.location.reload()
    } catch {
      // When storage/reload are not available, the React error stays visible.
    }
  }

  render() {
    if (this.state.error) {
      return (
        <div className="mx-auto max-w-lg p-6">
          <ErrorNotice error={this.state.error} />
        </div>
      )
    }
    return this.props.children
  }
}

/** A route that does not exist is a state, not a blank screen. */
function NotFoundPage() {
  const { t } = useI18n()
  return (
    <div className="mx-auto max-w-lg px-4 py-12">
      <section className="mod" aria-labelledby="not-found-title">
        <header className="mod-head">
          <span className="mod-tab">{t('notFound.tab')}</span>
        </header>
        <div className="mod-body">
          <h1 id="not-found-title" className="text-[19px] font-bold tracking-[-0.02em]">
            {t('notFound.title')}
          </h1>
          <p className="mt-1 max-w-[60ch] text-[13px] text-[color:var(--color-ink-2)]">
            {t('notFound.body')}
          </p>
          <Link to="/" className="btn btn-primary mt-4 no-underline">
            {t('notFound.back')}
          </Link>
        </div>
      </section>
    </div>
  )
}

/** Keeps language, window title and the `lang` attribute aligned. */
function LocaleEffects() {
  const { locale, t } = useI18n()
  useEffect(() => {
    // This effect lives inside the same Suspense as the lazy routes: it runs only after the new
    // chunk has loaded correctly. Clearing the marker before that moment would allow infinite
    // reloads if the server kept serving an inconsistent manifest.
    try {
      window.sessionStorage.removeItem(`tabularium.chunk-reload:${window.location.pathname}`)
    } catch {
      // Storage not available: it does not prevent the app from starting.
    }
    document.documentElement.lang = locale
    document.title = t('app.title')
  }, [locale, t])
  return null
}

/**
 * The administration pages do not even open for those who are not admins: typing the URL by hand
 * is not enough, the backend would refuse anyway.
 */
function AdminRoute({ children }: { children: ReactElement }) {
  const { user } = useAuth()
  if (user?.role !== 'admin') return <NotFoundPage />
  return children
}

export default function App() {
  const { t } = useI18n()
  return (
    <ChunkLoadBoundary>
      <Suspense
        fallback={
          <div className="p-6">
            <Loading label={t('app.loadingModule')} />
          </div>
        }
      >
        <LocaleEffects />
        <AuthGate>
          <ConfirmProvider>
            <Routes>
              <Route path="tabella/:blockId" element={<TableWorkspacePage />} />
              <Route element={<Layout />}>
                <Route index element={<Navigate to="/progetti" replace />} />
                <Route path="progetti" element={<ProjectsPage />} />
                <Route path="progetti/:id">
                  <Route index element={<ProjectDetailPage />} />
                  <Route path="riconoscimenti" element={<RecognizePage />} />
                  <Route path="riconoscimenti/:runId" element={<ResultsPage />} />
                  <Route path="studio" element={<AnnotationPage />} />
                  <Route path="revisione" element={<ReviewQueuePage />} />
                  <Route path="cerca" element={<SearchPage />} />
                  <Route path="tabelle" element={<TableSeriesPage />} />
                  <Route path="avanzate" element={<ProjectAdvancedPage />} />
                  <Route path="fine-tuning" element={<FineTuningPage />} />
                  <Route path="fine-tuning/dati" element={<DatasetPage />} />
                  <Route path="fine-tuning/addestra" element={<TrainingPage />} />
                  <Route path="fine-tuning/valuta" element={<EvaluationPage />} />
                  <Route path="fine-tuning/confronta" element={<BenchmarkPage />} />
                </Route>
                {LEGACY_PATHS.map((path) => (
                  <Route key={path} path={path.slice(1)} element={<LegacyRedirect />} />
                ))}
                <Route path="modelli" element={<ModelsHubPage />} />
                <Route path="playground" element={<PlaygroundPage />} />
                <Route path="impostazioni" element={<SettingsPage />} />
                <Route path="about" element={<AboutPage />} />
                <Route
                  path="utenti"
                  element={
                    <AdminRoute>
                      <UsersPage />
                    </AdminRoute>
                  }
                />
                <Route path="*" element={<NotFoundPage />} />
              </Route>
            </Routes>
          </ConfirmProvider>
        </AuthGate>
      </Suspense>
    </ChunkLoadBoundary>
  )
}
