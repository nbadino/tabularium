/**
 * Self-service password change for the signed-in user.
 *
 * The admin reset endpoint never touches one's own account (security rule): this dialog is the
 * way to change one's own password — it asks for the current one, as it must. The current session
 * stays valid, the others lapse.
 */
import { useState } from 'react'
import { useI18n } from '../i18n'
import { apiPost } from '../lib/api'
import { useLiveAnnounce } from './LiveAnnouncer'
import { ErrorNotice, Modal, PasswordInput } from './ui'

export default function ChangePasswordModal({ onClose }: { onClose: () => void }) {
  const { t } = useI18n()
  const announce = useLiveAnnounce()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const mismatch = confirm.length > 0 && next !== confirm
  const tooShort = next.length > 0 && next.length < 8
  const valid = current.length > 0 && next.length >= 8 && next === confirm && !busy

  const submit = async () => {
    if (!valid) return
    setBusy(true)
    setError(null)
    try {
      await apiPost('/auth/change-password', {
        current_password: current,
        new_password: next,
      })
      setDone(true)
      announce(t('account.changeOk'))
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Modal
      title={t('account.changeTitle')}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn btn-sm" onClick={onClose}>
            {t('common.close')}
          </button>
          {!done && (
            <button
              type="button"
              className="btn btn-sm btn-primary"
              disabled={!valid}
              onClick={() => void submit()}
            >
              {busy ? t('account.changing') : t('account.changeApply')}
            </button>
          )}
        </>
      }
    >
      {done ? (
        <p role="status" className="text-[13px] text-[color:var(--color-ok)]">
          {t('account.changeOk')}
        </p>
      ) : (
        <div className="space-y-3">
          <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('account.changeIntro')}</p>
          <label className="block">
            <span className="lbl">{t('account.currentPassword')}</span>
            <PasswordInput
              value={current}
              onChange={(e) => setCurrent(e.target.value)}
              autoComplete="current-password"
              className="w-full"
            />
          </label>
          <label className="block">
            <span className="lbl">{t('account.newPassword')}</span>
            <PasswordInput
              value={next}
              onChange={(e) => setNext(e.target.value)}
              autoComplete="new-password"
              className="w-full"
              aria-invalid={tooShort}
            />
            {tooShort && (
              <span
                role="alert"
                className="mt-1 block text-[11px] text-[color:var(--color-sig-text)]"
              >
                {t('account.tooShort')}
              </span>
            )}
          </label>
          <label className="block">
            <span className="lbl">{t('account.confirmPassword')}</span>
            <PasswordInput
              value={confirm}
              onChange={(e) => setConfirm(e.target.value)}
              autoComplete="new-password"
              className="w-full"
              aria-invalid={mismatch}
            />
            {mismatch && (
              <span
                role="alert"
                className="mt-1 block text-[11px] text-[color:var(--color-sig-text)]"
              >
                {t('account.mismatch')}
              </span>
            )}
          </label>
          {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
        </div>
      )}
    </Modal>
  )
}
