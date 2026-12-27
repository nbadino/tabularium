import { Component, Fragment } from 'react'
import type { ErrorInfo, ReactNode } from 'react'
import { Link, useLocation } from 'react-router'
import { useI18n } from '../i18n'
import { IconChevron } from './icons'

export type ErrorBoundaryTier = 'root' | 'route' | 'canvas' | 'editor'

export interface ErrorBoundaryProps {
  tier: ErrorBoundaryTier
  children: ReactNode
  /** When any value in this array changes while in an error state, the boundary resets automatically. */
  resetKeys?: readonly unknown[]
  /** Optional override for page reload (useful in tests). */
  onReload?: () => void
  /** Optional callback invoked when the user clicks the in-place retry action. */
  onRetry?: () => void
}

interface ErrorBoundaryState {
  error: Error | null
  isChunkError: boolean
  reloadExhausted: boolean
  attempt: number
}

const CHUNK_ERROR_RE =
  /ChunkLoadError|Failed to fetch dynamically imported module|Importing a module script failed/i

export function isChunkLoadError(error: unknown): boolean {
  const message =
    error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? '')
  return CHUNK_ERROR_RE.test(message)
}

export function chunkReloadKey(pathname = typeof window !== 'undefined' ? window.location.pathname : ''): string {
  return `tabularium.chunk-reload:${pathname}`
}

function resetKeysChanged(
  prev?: readonly unknown[],
  next?: readonly unknown[],
): boolean {
  if (!prev && !next) return false
  if (!prev || !next || prev.length !== next.length) return true
  for (let i = 0; i < prev.length; i++) {
    if (!Object.is(prev[i], next[i])) return true
  }
  return false
}

function projectsHref(): string {
  const base = (import.meta.env.BASE_URL ?? '/').replace(/\/$/, '')
  return `${base}/progetti`
}

function formatTechnicalDetails(error: Error): string {
  const name = error.name && error.name !== 'Error' ? `${error.name}: ` : ''
  const msg = error.message || String(error)
  return `${name}${msg}`
}

interface ErrorFallbackProps {
  tier: ErrorBoundaryTier
  error: Error
  isChunkError: boolean
  reloadExhausted: boolean
  onRetry: () => void
  onReload: () => void
}

function ErrorFallback({
  tier,
  error,
  isChunkError,
  reloadExhausted,
  onRetry,
  onReload,
}: ErrorFallbackProps) {
  const { t } = useI18n()

  const containerClass =
    tier === 'root'
      ? 'flex min-h-screen w-full items-center justify-center bg-[color:var(--color-fill)] p-6'
      : tier === 'route'
        ? 'flex h-full min-h-[320px] w-full items-center justify-center bg-[color:var(--color-fill)] p-6'
        : 'flex h-full min-h-[260px] w-full flex-1 items-center justify-center overflow-auto bg-[color:var(--color-fill)] p-6'

  if (isChunkError && !reloadExhausted) {
    return (
      <div className={containerClass} role="status">
        <section
          className="mod w-full max-w-[440px] overflow-hidden rounded-[var(--radius-lg)] border border-[color:var(--color-rule)] shadow-sm"
          aria-labelledby={`error-boundary-title-${tier}`}
        >
          <header className="mod-head mb-0 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]/60 px-5 py-2.5">
            <span className="text-[11px] font-semibold tracking-wider text-[color:var(--color-ink-3)] uppercase">
              {t('errorBoundary.updatingTab')}
            </span>
          </header>
          <div className="mod-body p-6">
            <h2
              id={`error-boundary-title-${tier}`}
              className="text-[16px] font-semibold tracking-[-0.015em] text-[color:var(--color-ink)]"
            >
              {t('errorBoundary.updatingTitle')}
            </h2>
            <p className="mt-2 text-[13px] leading-relaxed text-[color:var(--color-ink-2)]">
              {t('errorBoundary.updatingBody')}
            </p>
          </div>
        </section>
      </div>
    )
  }

  const tabKey = isChunkError
    ? 'errorBoundary.updatingTab'
    : tier === 'root'
      ? 'errorBoundary.rootTab'
      : tier === 'route'
        ? 'errorBoundary.routeTab'
        : tier === 'canvas'
          ? 'errorBoundary.canvasTab'
          : 'errorBoundary.editorTab'

  const titleKey = isChunkError
    ? 'errorBoundary.updatingTitle'
    : tier === 'root'
      ? 'errorBoundary.rootTitle'
      : tier === 'route'
        ? 'errorBoundary.routeTitle'
        : tier === 'canvas'
          ? 'errorBoundary.canvasTitle'
          : 'errorBoundary.editorTitle'

  const bodyKey = isChunkError
    ? 'errorBoundary.updatingManualBody'
    : tier === 'root'
      ? 'errorBoundary.rootBody'
      : tier === 'route'
        ? 'errorBoundary.routeBody'
        : tier === 'canvas'
          ? 'errorBoundary.canvasBody'
          : 'errorBoundary.editorBody'

  const retryLabel =
    tier === 'canvas'
      ? t('errorBoundary.retryCanvas')
      : tier === 'editor'
        ? t('errorBoundary.retryEditor')
        : t('errorBoundary.retry')

  const showRetry = !isChunkError && tier !== 'root'

  return (
    <div className={containerClass} role="alert">
      <section
        className="mod w-full max-w-[440px] overflow-hidden rounded-[var(--radius-lg)] border border-[color:var(--color-rule)] shadow-sm"
        aria-labelledby={`error-boundary-title-${tier}`}
      >
        <header className="mod-head mb-0 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)]/60 px-5 py-2.5">
          <span className="text-[11px] font-semibold tracking-wider text-[color:var(--color-ink-3)] uppercase">
            {t(tabKey)}
          </span>
        </header>
        <div className="mod-body p-6">
          <h2
            id={`error-boundary-title-${tier}`}
            className="text-[16px] font-semibold tracking-[-0.015em] text-[color:var(--color-ink)]"
          >
            {t(titleKey)}
          </h2>
          <p className="mt-2 text-[13px] leading-relaxed text-[color:var(--color-ink-2)]">
            {t(bodyKey)}
          </p>

          <div className="mt-5 flex flex-wrap items-center gap-2.5">
            {showRetry ? (
              <>
                <button type="button" onClick={onRetry} className="btn btn-primary">
                  {retryLabel}
                </button>
                <button type="button" onClick={onReload} className="btn">
                  {t('errorBoundary.reloadPage')}
                </button>
                {tier === 'route' && (
                  <Link to="/progetti" className="btn no-underline">
                    {t('errorBoundary.returnProjects')}
                  </Link>
                )}
              </>
            ) : (
              <>
                <button type="button" onClick={onReload} className="btn btn-primary">
                  {t('errorBoundary.reloadPage')}
                </button>
                {tier === 'root' ? (
                  <a href={projectsHref()} className="btn no-underline">
                    {t('errorBoundary.returnProjects')}
                  </a>
                ) : tier === 'route' ? (
                  <Link to="/progetti" className="btn no-underline">
                    {t('errorBoundary.returnProjects')}
                  </Link>
                ) : null}
              </>
            )}
          </div>

          <div className="mt-5 border-t border-[color:var(--color-rule)] pt-4">
            <details className="group">
              <summary className="inline-flex cursor-pointer list-none items-center gap-1.5 text-[12px] font-medium text-[color:var(--color-ink-3)] transition-colors hover:text-[color:var(--color-ink)] [&::-webkit-details-marker]:hidden">
                <span>{t('errorBoundary.technicalDetails')}</span>
                <IconChevron
                  size={12}
                  className="text-[color:var(--color-ink-3)] transition-transform group-open:rotate-180"
                />
              </summary>
              <pre className="mt-2.5 max-h-40 overflow-auto rounded-[var(--radius-md)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2.5 text-[11px] leading-relaxed whitespace-pre-wrap break-words text-[color:var(--color-ink-2)]">
                {formatTechnicalDetails(error)}
              </pre>
            </details>
          </div>
        </div>
      </section>
    </div>
  )
}

/**
 * Tiered React error boundary with localized recovery UI and single-reload
 * protection for stale hashed chunks after a deployment.
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = {
    error: null,
    isChunkError: false,
    reloadExhausted: false,
    attempt: 0,
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    const chunkError = isChunkLoadError(error)
    let reloadExhausted = false
    if (chunkError) {
      try {
        reloadExhausted = window.sessionStorage.getItem(chunkReloadKey()) === '1'
      } catch {
        reloadExhausted = true
      }
    }
    return {
      error,
      isChunkError: chunkError,
      reloadExhausted,
    }
  }

  componentDidCatch(error: Error, _info: ErrorInfo) {
    if (!isChunkLoadError(error)) return
    try {
      const key = chunkReloadKey()
      if (window.sessionStorage.getItem(key) === '1') {
        if (!this.state.reloadExhausted) {
          this.setState({ reloadExhausted: true })
        }
        return
      }
      window.sessionStorage.setItem(key, '1')
      this.triggerReload()
    } catch {
      if (!this.state.reloadExhausted) {
        this.setState({ reloadExhausted: true })
      }
    }
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps) {
    if (this.state.error && resetKeysChanged(prevProps.resetKeys, this.props.resetKeys)) {
      this.setState((prev) => ({
        error: null,
        isChunkError: false,
        reloadExhausted: false,
        attempt: prev.attempt + 1,
      }))
    }
  }

  private triggerReload = () => {
    if (this.props.onReload) {
      this.props.onReload()
      return
    }
    try {
      window.location.reload()
    } catch {
      this.setState({ reloadExhausted: true })
    }
  }

  private handleRetry = () => {
    this.props.onRetry?.()
    this.setState((prev) => ({
      error: null,
      isChunkError: false,
      reloadExhausted: false,
      attempt: prev.attempt + 1,
    }))
  }

  render() {
    if (this.state.error) {
      return (
        <ErrorFallback
          tier={this.props.tier}
          error={this.state.error}
          isChunkError={this.state.isChunkError}
          reloadExhausted={this.state.reloadExhausted}
          onRetry={this.handleRetry}
          onReload={this.triggerReload}
        />
      )
    }
    return <Fragment key={this.state.attempt}>{this.props.children}</Fragment>
  }
}

/** Route-level boundary that resets automatically whenever `location.pathname` changes. */
export function RouteErrorBoundary({
  children,
  onReload,
}: {
  children: ReactNode
  onReload?: () => void
}) {
  const { pathname } = useLocation()
  return (
    <ErrorBoundary tier="route" resetKeys={[pathname]} onReload={onReload}>
      {children}
    </ErrorBoundary>
  )
}
