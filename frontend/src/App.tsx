import type { ReactElement } from 'react'
import { lazy, Suspense, useEffect } from 'react'
import { Link, Navigate, Route, Routes } from 'react-router'
import AuthGate from './app/AuthGate'
import { useAuth } from './app/auth'
import { ConfirmProvider } from './app/confirm'
import { ErrorBoundary, RouteErrorBoundary } from './app/ErrorBoundary'
import Layout from './app/Layout'
import { LegacyRedirect } from './app/LegacyRedirect'
import { LiveAnnouncer } from './app/LiveAnnouncer'
import { LEGACY_PATHS } from './app/legacyRoutes'
import { ROUTE_PATHS } from './app/routeMetadata'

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

import { useDocumentTitle } from './app/routeTitles'
import { PageSkeleton } from './app/ui'
import { useI18n } from './i18n'

/** A route that does not exist is a state, not a blank screen. */
function NotFoundPage() {
  const { t } = useI18n()
  useDocumentTitle(t('notFound.title'))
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

/** Keeps the document `lang` attribute aligned and clears chunk-reload markers. */
function LocaleEffects() {
  const { locale } = useI18n()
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
  }, [locale])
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
    <ErrorBoundary tier="root">
      <LiveAnnouncer>
        <Suspense
          fallback={
            <div className="p-3">
              <PageSkeleton label={t('app.loadingModule')} />
            </div>
          }
        >
          <LocaleEffects />
          <AuthGate>
            <ConfirmProvider>
              <Routes>
                <Route
                  path={ROUTE_PATHS.tableWorkspace}
                  element={
                    <RouteErrorBoundary>
                      <TableWorkspacePage />
                    </RouteErrorBoundary>
                  }
                />
                <Route path="tabella/:blockId" element={<LegacyRedirect />} />
                <Route element={<Layout />}>
                  <Route index element={<Navigate to={ROUTE_PATHS.projects} replace />} />
                  <Route path={ROUTE_PATHS.projects} element={<ProjectsPage />} />
                  <Route path={ROUTE_PATHS.projectDetail} element={<ProjectDetailPage />} />
                  <Route path={ROUTE_PATHS.projectRecognitions} element={<RecognizePage />} />
                  <Route path={ROUTE_PATHS.projectResults} element={<ResultsPage />} />
                  <Route path={ROUTE_PATHS.projectStudio} element={<AnnotationPage />} />
                  <Route path={ROUTE_PATHS.projectReview} element={<ReviewQueuePage />} />
                  <Route path={ROUTE_PATHS.projectSearch} element={<SearchPage />} />
                  <Route path={ROUTE_PATHS.projectTables} element={<TableSeriesPage />} />
                  <Route path={ROUTE_PATHS.projectAdvanced} element={<ProjectAdvancedPage />} />
                  <Route path={ROUTE_PATHS.projectFineTuning} element={<FineTuningPage />} />
                  <Route path={ROUTE_PATHS.projectDataset} element={<DatasetPage />} />
                  <Route path={ROUTE_PATHS.projectTraining} element={<TrainingPage />} />
                  <Route path={ROUTE_PATHS.projectEvaluation} element={<EvaluationPage />} />
                  <Route path={ROUTE_PATHS.projectBenchmark} element={<BenchmarkPage />} />
                  <Route path="progetti/*" element={<LegacyRedirect />} />
                  {LEGACY_PATHS.map((path) => (
                    <Route key={path} path={path.slice(1)} element={<LegacyRedirect />} />
                  ))}
                  <Route path={ROUTE_PATHS.models} element={<ModelsHubPage />} />
                  <Route path={ROUTE_PATHS.playground} element={<PlaygroundPage />} />
                  <Route path={ROUTE_PATHS.settings} element={<SettingsPage />} />
                  <Route path={ROUTE_PATHS.about} element={<AboutPage />} />
                  <Route
                    path={ROUTE_PATHS.users}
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
      </LiveAnnouncer>
    </ErrorBoundary>
  )
}
