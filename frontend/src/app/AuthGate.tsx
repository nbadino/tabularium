/**
 * Authentication gate: decides what to show before the app mounts.
 *
 * On startup it queries `/auth/status` (public) and chooses:
 * - backend in local mode (`auth_enabled=false`) → the app without login;
 * - no registered user → the setup of the first administrator;
 * - user not authenticated → the login screen;
 * - user authenticated → the app.
 *
 * A 401 from any API (expired session, disabled account) resets the state through
 * `tabularium:unauthorized`: the login covers the page, which stays mounted with its unsaved work.
 */
import { lazy, Suspense, useEffect, useState } from 'react'
import { useI18n } from '../i18n'
import { bootstrap, useAuth } from './auth'

const SetupPage = lazy(() => import('../pages/SetupPage'))
const LoginPage = lazy(() => import('../pages/LoginPage'))
const AcceptInvitePage = lazy(() => import('../pages/AcceptInvitePage'))
const SetPasswordPage = lazy(() => import('../pages/SetPasswordPage'))

export default function AuthGate({ children }: { children: React.ReactNode }) {
  const { t } = useI18n()
  const { phase, enabled, needsSetup, user, expired } = useAuth()
  const [booted, setBooted] = useState(false)

  useEffect(() => {
    let alive = true
    bootstrap().then(() => alive && setBooted(true))
    return () => {
      alive = false
    }
  }, [])

  const loadingFallback = (
    <div className="flex h-screen items-center justify-center text-sm text-[color:var(--color-ink-2)]">
      {t('auth.loading')}
    </div>
  )

  if (!booted || phase === 'loading') {
    return loadingFallback
  }

  if (!enabled) return <>{children}</>

  // Accepting an invitation: it takes priority over everything, even when an old session cookie
  // is still present. Whoever comes from the link must be able to choose the password, not end up
  // in the app with the wrong account.
  if (typeof window !== 'undefined' && window.location.pathname === '/invito') {
    return (
      <Suspense fallback={loadingFallback}>
        <AcceptInvitePage />
      </Suspense>
    )
  }

  if (needsSetup) {
    return (
      <Suspense fallback={loadingFallback}>
        <SetupPage />
      </Suspense>
    )
  }
  if (!user || (expired && user.must_change_password)) {
    return (
      <Suspense fallback={loadingFallback}>
        <LoginPage />
      </Suspense>
    )
  }
  // First access (or password reset by the admin): before anything else the user chooses one of
  // their own.
  if (user.must_change_password) {
    return (
      <Suspense fallback={loadingFallback}>
        <SetPasswordPage />
      </Suspense>
    )
  }
  return (
    <>
      <div className="contents" inert={expired}>
        {children}
      </div>
      {expired && (
        <div className="fixed inset-0 z-[100] overflow-auto bg-[color:var(--color-fill)]">
          <Suspense fallback={loadingFallback}>
            <LoginPage />
          </Suspense>
        </div>
      )}
    </>
  )
}
