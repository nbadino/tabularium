/**
 * First start: creation of the instance's administrator (self-hosted).
 *
 * The backend accepts the setup only once, as long as no users exist, and only with the token the
 * server writes in the log and in <data>/setup-token: on a public instance whoever arrives first
 * does not become administrator. `tabularium` opens the browser with the token in the URL
 * (?setup_token=). Whoever completes it becomes administrator, and the orphan sessions/projects
 * (created in local mode) are assigned to this account.
 */
import { useState } from 'react'
import type { SubmitEvent } from 'react'
import { Field, PasswordInput } from '../app/ui'
import { LogoMark } from '../app/Logo'
import { LocaleSwitch } from '../app/LocaleSwitch'
import { bootstrap, useAuth } from '../app/auth'
import { ApiError } from '../lib/api'
import { describeError } from '../lib/errors'
import { useI18n } from '../i18n'

export default function SetupPage() {
  const { t } = useI18n()
  const { setup } = useAuth()
  const [hadUrlToken] = useState(
    () => Boolean(new URLSearchParams(window.location.search).get('setup_token')),
  )
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [email, setEmail] = useState('')
  const [setupToken, setSetupToken] = useState(
    () => new URLSearchParams(window.location.search).get('setup_token') ?? '',
  )
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!setupToken.trim() || !username.trim() || !password) {
      setError(
        !setupToken.trim() && (!username.trim() || !password)
          ? t('auth.fillSetupRequired')
          : !setupToken.trim()
            ? t('auth.setupTokenRequired')
            : t('auth.fillRequired'),
      )
      return
    }
    if (password.length < 8) {
      setError(t('account.tooShort'))
      return
    }
    if (password !== confirm) {
      setError(t('auth.passwordsDiffer'))
      return
    }
    setBusy(true)
    setError(null)
    try {
      await setup(username.trim(), password, email, setupToken)
      // The gate reacts to the updated state: they enter the app.
    } catch (err) {
      // Someone else created the administrator while this tab was open: let the
      // gate re-read the state and show the login instead of a dead form.
      if (err instanceof ApiError && err.status === 409) {
        await bootstrap()
        return
      }
      setError(describeError(err).messaggio)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[color:var(--color-fill)] p-4">
      <div className="mod w-full max-w-sm rounded-lg p-6">
        <div className="mod-head border-b-[color:var(--color-rule-strong)]">
          <span className="mod-tab">{t('auth.setupTitle')}</span>
          <div className="mod-head-aux">
            <LocaleSwitch />
          </div>
        </div>
        <div className="mod-body">
          <h1 className="flex items-center gap-2.5 text-[22px] font-bold leading-tight tracking-[-0.03em]">
            <LogoMark size={24} />
            Tabularium
          </h1>
          <p className="mt-1 text-[12px] text-[color:var(--color-ink-2)]">
            {t('auth.setupSubtitle')}
          </p>

          <form onSubmit={submit} className="mt-4 space-y-3">
            <Field label={t('auth.setupToken')} hint={t('auth.setupTokenHint')}>
              <input
                type="text"
                value={setupToken}
                onChange={(e) => setSetupToken(e.target.value)}
                autoComplete="off"
                spellCheck={false}
                autoFocus={!hadUrlToken}
                className="fld font-mono"
              />
            </Field>
            <Field label={t('auth.username')}>
              <input
                type="text"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
                autoComplete="username"
                autoFocus={hadUrlToken}
                className="fld"
              />
            </Field>
            <Field label={t('auth.password')} hint={t('auth.passwordHint')}>
              <PasswordInput
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            <Field label={t('auth.confirmPassword')}>
              <PasswordInput
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
              />
            </Field>
            <Field label={t('auth.email')} hint={t('auth.emailHint')}>
              <input
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                autoComplete="email"
                className="fld"
              />
            </Field>
            {error && (
              <p role="alert" className="text-[12px] text-[color:var(--color-sig-text)]">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={busy}
              className="btn btn-primary w-full justify-center"
            >
              {busy ? t('auth.busy') : t('auth.setupSubmit')}
            </button>
            <p className="text-[11px] text-[color:var(--color-ink-3)]">{t('auth.setupKeepPassword')}</p>
          </form>
        </div>
      </div>
    </div>
  )
}
