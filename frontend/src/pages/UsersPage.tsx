/**
 * Management of the instance's users (self-hosted, administrator only).
 *
 * Creation, role change/activation, password reset (invalidates the user's existing sessions) and
 * deletion. The backend protects the sensitive rules (no self-demotion, no deleting the last
 * admin); here the controls disable the commands that would end in a 400.
 */

import type { SubmitEvent } from 'react'
import { useEffect, useState } from 'react'
import { useAuth } from '../app/auth'
import { DataTable, Th } from '../app/DataTable'
import { IconCopy } from '../app/icons'
import { useLiveAnnounce } from '../app/LiveAnnouncer'
import {
  Collapsible,
  ErrorNotice,
  Field,
  Modal,
  Module,
  PageHeader,
  PasswordInput,
  Select,
} from '../app/ui'
import { useI18n } from '../i18n'
import { apiDelete, apiGet, apiPatch, apiPost } from '../lib/api'
import type { User, UserCreated } from '../lib/types'

const ROLES: Array<User['role']> = ['admin', 'editor', 'viewer']

export default function UsersPage() {
  const { t } = useI18n()
  const announce = useLiveAnnounce()
  const { user: me } = useAuth()
  const [users, setUsers] = useState<User[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)

  // "new user" form
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [email, setEmail] = useState('')
  const [role, setRole] = useState<User['role']>('editor')
  const [active, setActive] = useState(true)
  // Invitation by link: the user chooses the password themselves, the admin does not know it.
  const [inviteMode, setInviteMode] = useState(false)
  const [formError, setFormError] = useState<string | null>(null)

  // modali
  const [resetTarget, setResetTarget] = useState<User | null>(null)
  const [resetPassword, setResetPassword] = useState('')
  const [deleteTarget, setDeleteTarget] = useState<User | null>(null)
  const [inviteLink, setInviteLink] = useState<{ username: string; url: string } | null>(null)
  const [copied, setCopied] = useState(false)

  const load = () =>
    apiGet<User[]>('/users')
      .then(setUsers)
      .catch(setError)
      .finally(() => setLoading(false))

  useEffect(() => {
    void load()
  }, [])

  const create = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    const cleanUser = username.trim()
    if (!cleanUser) {
      setFormError(t('users.usernameRequired'))
      return
    }
    if (!inviteMode && password.length < 8) {
      setFormError(t('account.tooShort'))
      return
    }
    setFormError(null)
    setBusy(true)
    setError(null)
    try {
      const created = await apiPost<UserCreated>('/users', {
        username: cleanUser,
        // With the invitation the user chooses the password: we do not send one.
        password: inviteMode ? undefined : password,
        email: email.trim() || undefined,
        role,
        active,
        invite: inviteMode,
      })
      if (created.invite_url) {
        setInviteLink({ username: created.username, url: created.invite_url })
      }
      setUsername('')
      setPassword('')
      setEmail('')
      setRole('editor')
      setActive(true)
      setInviteMode(false)
      await load()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const regenerateInvite = async (u: User) => {
    setBusy(true)
    setError(null)
    try {
      const out = await apiPost<UserCreated>(`/users/${u.id}/invite`)
      if (out.invite_url) setInviteLink({ username: out.username, url: out.invite_url })
      await load()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const copyInvite = async () => {
    if (!inviteLink) return
    try {
      await navigator.clipboard.writeText(`${window.location.origin}${inviteLink.url}`)
      setCopied(true)
      announce(t('users.copied'))
      window.setTimeout(() => setCopied(false), 2000)
    } catch {
      // Clipboard not available: the link can still be selected by hand.
    }
  }

  const patch = (id: number, body: Record<string, unknown>) =>
    apiPatch<User>(`/users/${id}`, body)
      .then(() => load())
      .catch(setError)

  const doReset = async () => {
    if (!resetTarget || !resetPassword) return
    setBusy(true)
    setError(null)
    try {
      await apiPost(`/users/${resetTarget.id}/reset-password`, {
        password: resetPassword,
      })
      setResetTarget(null)
      setResetPassword('')
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const doDelete = async () => {
    if (!deleteTarget) return
    setBusy(true)
    setError(null)
    try {
      await apiDelete(`/users/${deleteTarget.id}`)
      setDeleteTarget(null)
      await load()
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="p-3">
      <PageHeader title={t('users.title')} />

      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      <div className="mb-3">
        <Collapsible tab={t('users.newUser')}>
          <form onSubmit={create} noValidate>
            {formError && (
              <p
                role="alert"
                className="mb-2 text-[12px] font-medium text-[color:var(--color-sig-text)]"
              >
                {formError}
              </p>
            )}
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label={t('auth.username')}>
                <input
                  value={username}
                  onChange={(e) => {
                    setUsername(e.target.value)
                    if (formError) setFormError(null)
                  }}
                  required
                  autoComplete="off"
                  className="fld"
                />
              </Field>
              {inviteMode ? (
                <div className="block min-w-0">
                  <span className="lbl">{t('users.inviteModeLabel')}</span>
                  <div className="fld flex items-center text-[12px] text-[color:var(--color-ink-2)]">
                    {t('users.invitePasswordChosen')}
                  </div>
                  <span className="mt-1 block text-[11px] text-[color:var(--color-ink-3)]">
                    {t('users.inviteModeHint')}
                  </span>
                </div>
              ) : (
                <Field label={t('auth.password')} hint={t('users.tempPasswordHint')}>
                  <PasswordInput
                    value={password}
                    onChange={(e) => {
                      setPassword(e.target.value)
                      if (formError) setFormError(null)
                    }}
                    required={!inviteMode}
                    autoComplete="new-password"
                  />
                </Field>
              )}
              <Field label={t('auth.email')}>
                <input
                  type="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="off"
                  className="fld"
                />
              </Field>
            </div>
            <div className="mt-3 flex flex-wrap items-start gap-4">
              <Field label={t('users.role')} hint={t(`users.roleHelp.${role}`)}>
                <Select
                  ariaLabel={t('users.role')}
                  value={role}
                  onChange={(v) => setRole(v as User['role'])}
                  options={ROLES.map((r) => ({
                    value: r,
                    label: t(`users.role${r.charAt(0).toUpperCase()}${r.slice(1)}`),
                  }))}
                />
              </Field>
              <label className="mt-6 flex items-center gap-2 text-[13px]">
                <input
                  type="checkbox"
                  checked={active}
                  onChange={(e) => setActive(e.target.checked)}
                  className="h-4 w-4 accent-[color:var(--color-sig)]"
                />
                {t('users.active')}
              </label>
              <label className="mt-6 flex items-center gap-2 text-[13px]">
                <input
                  type="checkbox"
                  checked={inviteMode}
                  onChange={(e) => {
                    setInviteMode(e.target.checked)
                    if (formError) setFormError(null)
                  }}
                  className="h-4 w-4 accent-[color:var(--color-sig)]"
                />
                {t('users.inviteByLink')}
              </label>
              <button type="submit" disabled={busy} className="btn btn-primary mt-5">
                {busy ? t('common.loading') : t('users.create')}
              </button>
            </div>
          </form>
        </Collapsible>
      </div>

      <Module tab={t('users.list')} quiet flush aux={<span>{users.length}</span>}>
        {users.length > 0 ? (
          <DataTable caption={t('users.list')} className="w-full border-collapse text-[13px]">
            <thead className="border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] text-left">
              <tr>
                <Th className="px-3 py-2">
                  <span className="lbl !mb-0">{t('users.username')}</span>
                </Th>
                <Th className="px-3 py-2">
                  <span className="lbl !mb-0">{t('users.role')}</span>
                </Th>
                <Th className="px-3 py-2 text-center">
                  <span className="lbl !mb-0">{t('users.active')}</span>
                </Th>
                <Th className="px-3 py-2">
                  <span className="lbl !mb-0">{t('users.createdAt')}</span>
                </Th>
                <Th className="px-3 py-2">
                  <span className="sr-only">{t('users.actionsHeader')}</span>
                </Th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[color:var(--color-rule)]">
              {users.map((u) => {
                const isMe = me?.id === u.id
                const isLastAdmin =
                  u.role === 'admin' && users.filter((x) => x.role === 'admin').length === 1
                return (
                  <tr key={u.id}>
                    <td className="px-3 py-2">
                      <div className="min-w-0">
                        <span className="font-semibold">{u.username}</span>
                        {(isMe || u.must_change_password) && (
                          <div className="mt-0.5 flex flex-wrap gap-1">
                            {isMe && (
                              <span className="badge text-[color:var(--color-sig-text)] bg-[color:var(--color-sig-wash)]">
                                {t('users.me')}
                              </span>
                            )}
                            {u.must_change_password && (
                              <span className="badge text-[color:var(--color-warn)]">
                                {t('users.mustChange')}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </td>
                    <td className="px-3 py-2">
                      <Select
                        ariaLabel={t('users.roleFor', { name: u.username })}
                        value={u.role}
                        options={ROLES.map((r) => ({
                          value: r,
                          label: t(`users.role${r.charAt(0).toUpperCase()}${r.slice(1)}`),
                        }))}
                        onChange={(v) => void patch(u.id, { role: v as User['role'] })}
                        disabled={isMe || isLastAdmin}
                        title={
                          isLastAdmin && u.role === 'admin'
                            ? t('users.lastAdminTitle')
                            : t(`users.roleHelp.${u.role}`)
                        }
                        className="fld !w-auto"
                      />
                    </td>
                    <td className="px-3 py-2 text-center">
                      <input
                        type="checkbox"
                        checked={u.active}
                        onChange={(e) => void patch(u.id, { active: e.target.checked })}
                        disabled={isMe}
                        aria-label={t('users.activeFor', { name: u.username })}
                        className="h-4 w-4 accent-[color:var(--color-sig)]"
                      />
                    </td>
                    <td className="mono whitespace-nowrap px-3 py-2 text-[11px] text-[color:var(--color-ink-3)]">
                      {u.created_at.slice(0, 10)}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => void regenerateInvite(u)}
                          disabled={busy || isMe || !u.active}
                          className="btn btn-sm"
                        >
                          {t('users.invite')}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setResetTarget(u)
                            setResetPassword('')
                          }}
                          disabled={isMe}
                          className="btn btn-sm"
                        >
                          {t('users.resetPassword')}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(u)}
                          disabled={isMe || isLastAdmin}
                          title={
                            isLastAdmin && u.role === 'admin'
                              ? t('users.lastAdminTitle')
                              : undefined
                          }
                          className="btn btn-sm btn-danger"
                        >
                          {t('users.delete')}
                        </button>
                      </div>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </DataTable>
        ) : (
          <p className="p-6 text-[13px] text-[color:var(--color-ink-2)]">
            {loading ? t('common.loading') : t('users.empty')}
          </p>
        )}
      </Module>

      {/* reset password */}
      {resetTarget && (
        <Modal
          title={t('users.resetPasswordFor', { name: resetTarget.username })}
          onClose={() => setResetTarget(null)}
          footer={
            <>
              <button
                type="button"
                className="btn"
                data-autofocus
                onClick={() => setResetTarget(null)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || !resetPassword}
                onClick={() => void doReset()}
              >
                {t('users.resetPassword')}
              </button>
            </>
          }
        >
          <div className="p-3">
            <p className="mb-3 max-w-[60ch] text-[12px] text-[color:var(--color-ink-2)]">
              {t('users.resetPasswordHint')}
            </p>
            <Field label={t('auth.password')} hint={t('auth.passwordHint')}>
              <PasswordInput
                value={resetPassword}
                onChange={(e) => setResetPassword(e.target.value)}
                autoComplete="new-password"
                autoFocus
              />
            </Field>
          </div>
        </Modal>
      )}

      {/* conferma eliminazione */}
      {deleteTarget && (
        <Modal
          title={t('users.deleteTitle')}
          onClose={() => setDeleteTarget(null)}
          footer={
            <>
              <button
                type="button"
                className="btn"
                data-autofocus
                onClick={() => setDeleteTarget(null)}
              >
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => void doDelete()}
              >
                {t('users.delete')}
              </button>
            </>
          }
        >
          <div className="p-3">
            <p className="text-[13px]">{t('users.deleteBody', { name: deleteTarget.username })}</p>
          </div>
        </Modal>
      )}

      {/* invitation link: visible only once, to be given to the user */}
      {inviteLink && (
        <Modal
          title={t('users.inviteLinkTitle', { name: inviteLink.username })}
          onClose={() => setInviteLink(null)}
          footer={
            <button type="button" className="btn btn-primary" onClick={() => setInviteLink(null)}>
              {t('common.close')}
            </button>
          }
        >
          <div className="p-3">
            <p className="mb-3 max-w-[60ch] text-[12px] text-[color:var(--color-ink-2)]">
              {t('users.inviteLinkBody')}
            </p>
            <div className="flex items-center gap-2">
              <input
                readOnly
                value={`${window.location.origin}${inviteLink.url}`}
                onFocus={(e) => e.target.select()}
                className="fld mono !text-[12px]"
                aria-label={t('users.inviteLinkLabel')}
              />
              <button
                type="button"
                data-autofocus
                className="btn btn-sm shrink-0"
                onClick={() => void copyInvite()}
              >
                <IconCopy size={12} />
                {copied ? t('users.copied') : t('users.copy')}
              </button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
