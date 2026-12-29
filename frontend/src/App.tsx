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
                    path="table/:blockId"
                    element={
                      <RouteErrorBoundary>
                        <TableWorkspacePage />
                      </RouteErrorBoundary>
                    }
                  />
                  <Route path="tabella/:blockId" element={<LegacyRedirect />} />
                  <Route element={<Layout />}>
                    <Route index element={<Navigate to="/projects" replace />} />
                    <Route path="projects" element={<ProjectsPage />} />
                    <Route path="projects/:id">
                      <Route index element={<ProjectDetailPage />} />
                      <Route path="recognitions" element={<RecognizePage />} />
                      <Route path="recognitions/:runId" element={<ResultsPage />} />
                      <Route path="studio" element={<AnnotationPage />} />
                      <Route path="review" element={<ReviewQueuePage />} />
                      <Route path="search" element={<SearchPage />} />
                      <Route path="tables" element={<TableSeriesPage />} />
                      <Route path="advanced" element={<ProjectAdvancedPage />} />
                      <Route path="fine-tuning" element={<FineTuningPage />} />
                      <Route path="fine-tuning/data" element={<DatasetPage />} />
                      <Route path="fine-tuning/train" element={<TrainingPage />} />
                      <Route path="fine-tuning/evaluate" element={<EvaluationPage />} />
                      <Route path="fine-tuning/compare" element={<BenchmarkPage />} />
                    </Route>
                    <Route path="progetti/*" element={<LegacyRedirect />} />
                    {LEGACY_PATHS.map((path) => (
                      <Route key={path} path={path.slice(1)} element={<LegacyRedirect />} />
                    ))}
                    <Route path="models" element={<ModelsHubPage />} />
                    <Route path="playground" element={<PlaygroundPage />} />
                    <Route path="settings" element={<SettingsPage />} />
                    <Route path="about" element={<AboutPage />} />
                    <Route
                      path="users"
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
