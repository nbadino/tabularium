/**
 * Forced password change on first access (or after an admin reset).
 *
 * Blocking screen: until the user chooses a password of their own the backend refuses every other
 * API (see `services/auth.py::get_current_user`), so the gate shows only this. It requires the
 * current password — the temporary one just used to sign in.
 */
import { useState } from 'react'
import { useAuth } from '../app/auth'
import { LocaleSwitch } from '../app/LocaleSwitch'
import { Field, PasswordInput } from '../app/ui'
import { useI18n } from '../i18n'
import { apiPost } from '../lib/api'

export default function SetPasswordPage() {
  const { t } = useI18n()
  const { user, refresh } = useAuth()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const tooShort = next.length > 0 && next.length < 8
  const mismatch = confirm.length > 0 && next !== confirm
  const valid = current.length > 0 && next.length >= 8 && next === confirm && !busy

  const submit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!valid) return
    setBusy(true)
    setError(null)
    try {
      await apiPost('/auth/change-password', { current_password: current, new_password: next })
      // Avoid dropping a newly activated user onto an admin-only route left in the tab URL.
      if (
        window.location.pathname.startsWith('/impostazioni') ||
        window.location.pathname.startsWith('/utenti')
      ) {
        window.history.replaceState(null, '', '/progetti')
      }
      // The gate reads the user again: without the flag, they enter the app.
      await refresh()
    } catch {
      setError(t('account.wrongCurrent'))
      setBusy(false)
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-[color:var(--color-fill)] p-4">
      <div className="mod w-full max-w-sm rounded-lg p-6">
        <div className="mod-head border-b-[color:var(--color-rule-strong)]">
          <span className="mod-tab">{t('account.setTitle')}</span>
          <div className="mod-head-aux">
            <LocaleSwitch />
          </div>
        </div>
        <div className="mod-body">
          <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('account.setIntro')}</p>
          <form onSubmit={submit} className="mt-3 space-y-3">
            <Field label={t('account.currentPassword')}>
              <PasswordInput
                value={current}
                onChange={(e) => setCurrent(e.target.value)}
                autoComplete="current-password"
                autoFocus
              />
            </Field>
            <Field label={t('account.newPassword')} hint={t('auth.passwordHint')}>
              <PasswordInput
                value={next}
                onChange={(e) => setNext(e.target.value)}
                autoComplete="new-password"
                aria-invalid={tooShort}
              />
            </Field>
            <Field label={t('account.confirmPassword')}>
              <PasswordInput
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                autoComplete="new-password"
                aria-invalid={mismatch}
              />
            </Field>
            {tooShort && (
              <p className="text-[12px] text-[color:var(--color-sig-text)]">
                {t('account.tooShort')}
              </p>
            )}
            {mismatch && (
              <p className="text-[12px] text-[color:var(--color-sig-text)]">
                {t('account.mismatch')}
              </p>
            )}
            {error && (
              <p role="alert" className="text-[12px] text-[color:var(--color-sig-text)]">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={!valid}
              className="btn btn-primary w-full justify-center"
            >
              {busy ? t('account.changing') : t('account.setSubmit')}
            </button>
          </form>
          {user && (
            <p className="mt-3 text-[11px] text-[color:var(--color-ink-3)]">
              {t('account.setFor', { name: user.username })}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
