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
import { ROUTES } from './app/routes'
import { UnsavedChangesProvider } from './app/unsavedChanges'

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
              <UnsavedChangesProvider>
                <Routes>
                  <Route
                    path={ROUTES.tableWorkspace.routePath}
                    element={
                      <RouteErrorBoundary>
                        <TableWorkspacePage />
                      </RouteErrorBoundary>
                    }
                  />
                  <Route path="tabella/:blockId" element={<LegacyRedirect />} />
                  <Route element={<Layout />}>
                    <Route index element={<Navigate to={ROUTES.projects.pattern} replace />} />
                    <Route path={ROUTES.projects.routePath} element={<ProjectsPage />} />
                    <Route path={ROUTES.projectDetail.routePath}>
                      <Route index element={<ProjectDetailPage />} />
                      <Route
                        path={ROUTES.projectRecognitions.routePath}
                        element={<RecognizePage />}
                      />
                      <Route
                        path={ROUTES.projectRecognitionRun.routePath}
                        element={<ResultsPage />}
                      />
                      <Route path={ROUTES.projectStudio.routePath} element={<AnnotationPage />} />
                      <Route path={ROUTES.projectReview.routePath} element={<ReviewQueuePage />} />
                      <Route path={ROUTES.projectSearch.routePath} element={<SearchPage />} />
                      <Route path={ROUTES.projectTables.routePath} element={<TableSeriesPage />} />
                      <Route
                        path={ROUTES.projectAdvanced.routePath}
                        element={<ProjectAdvancedPage />}
                      />
                      <Route
                        path={ROUTES.projectFineTuning.routePath}
                        element={<FineTuningPage />}
                      />
                      <Route
                        path={ROUTES.projectFineTuningData.routePath}
                        element={<DatasetPage />}
                      />
                      <Route
                        path={ROUTES.projectFineTuningTrain.routePath}
                        element={<TrainingPage />}
                      />
                      <Route
                        path={ROUTES.projectFineTuningEvaluate.routePath}
                        element={<EvaluationPage />}
                      />
                      <Route
                        path={ROUTES.projectFineTuningCompare.routePath}
                        element={<BenchmarkPage />}
                      />
                    </Route>
                    <Route path="progetti/*" element={<LegacyRedirect />} />
                    {LEGACY_PATHS.map((path) => (
                      <Route key={path} path={path.slice(1)} element={<LegacyRedirect />} />
                    ))}
                    <Route path={ROUTES.models.routePath} element={<ModelsHubPage />} />
                    <Route path={ROUTES.playground.routePath} element={<PlaygroundPage />} />
                    <Route path={ROUTES.settings.routePath} element={<SettingsPage />} />
                    <Route path={ROUTES.about.routePath} element={<AboutPage />} />
                    <Route
                      path={ROUTES.users.routePath}
                      element={
                        <AdminRoute>
                          <UsersPage />
                        </AdminRoute>
                      }
                    />
                    <Route path="*" element={<NotFoundPage />} />
                  </Route>
                </Routes>
              </UnsavedChangesProvider>
            </ConfirmProvider>
          </AuthGate>
        </Suspense>
      </LiveAnnouncer>
    </ErrorBoundary>
  )
}
