/** Personal API tokens: created here, shown once, revoked here. */
import { useCallback, useEffect, useState } from 'react'
import { useConfirm } from '../../app/confirm'
import { ErrorNotice, Field, Module, Select } from '../../app/ui'
import { getLocale, tn, useI18n } from '../../i18n'
import { apiDelete, apiGet, apiPost } from '../../lib/api'

interface Token {
  id: number
  name: string
  scope: 'read' | 'write'
  created_at: string
  expires_at: string | null
  last_used_at: string | null
}

const GUIDE = 'https://nbadino.github.io/tabularium/guide/api/'
const DAYS = [30, 90, 365]
const day = (iso: string) => new Date(iso).toLocaleDateString(getLocale())

export default function ApiTokens() {
  const { t } = useI18n()
  const confirm = useConfirm()
  const [items, setItems] = useState<Token[]>([])
  const [name, setName] = useState('')
  const [scope, setScope] = useState<'read' | 'write'>('read')
  const [days, setDays] = useState<number | null>(90)
  const [made, setMade] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const refresh = useCallback(async () => {
    try {
      setItems((await apiGet<{ items: Token[] }>('/auth/tokens')).items)
    } catch (e) {
      setError(e)
    }
  }, [])
  useEffect(() => {
    void refresh()
  }, [refresh])

  const create = async () => {
    setBusy(true)
    setError(null)
    try {
      const token = await apiPost<Token & { token: string }>('/auth/tokens', {
        name: name.trim(),
        scope,
        expires_days: days,
      })
      setMade(token.token)
      setCopied(false)
      setName('')
      await refresh()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (token: Token) => {
    if (
      !(await confirm({
        title: t('account.tokenRevokeTitle', { name: token.name }),
        message: t('account.tokenRevokeBody'),
        acceptLabel: t('account.tokenRevoke'),
      }))
    )
      return
    try {
      await apiDelete(`/auth/tokens/${token.id}`)
      setMade(null)
      await refresh()
    } catch (e) {
      setError(e)
    }
  }

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(made ?? '')
      setCopied(true)
    } catch {
      // Without clipboard access (plain http) the field stays selectable by hand.
    }
  }

  return (
    <Module tab={t('account.tokens')}>
      <p className="mb-3 max-w-[72ch] text-[12px] text-[color:var(--color-ink-2)]">
        {t('account.tokensIntro')}{' '}
        <a href={GUIDE} target="_blank" rel="noreferrer">
          {t('account.tokensDocs')}
        </a>
      </p>
      {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
      <form
        className="grid items-end gap-3 sm:grid-cols-[minmax(160px,2fr)_minmax(140px,1fr)_minmax(110px,1fr)_auto]"
        onSubmit={(e) => {
          e.preventDefault()
          void create()
        }}
      >
        <Field label={t('account.tokenName')}>
          <input
            className="fld"
            maxLength={80}
            placeholder={t('account.tokenNamePlaceholder')}
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
        </Field>
        <Field label={t('account.tokenScope')}>
          <Select
            className="fld"
            ariaLabel={t('account.tokenScope')}
            value={scope}
            onChange={(v) => setScope(v as 'read' | 'write')}
            options={[
              { value: 'read', label: t('account.tokenRead') },
              { value: 'write', label: t('account.tokenWrite') },
            ]}
          />
        </Field>
        <Field label={t('account.tokenExpiry')}>
          <Select
            className="fld"
            ariaLabel={t('account.tokenExpiry')}
            value={days == null ? '' : String(days)}
            onChange={(v) => setDays(v ? Number(v) : null)}
            options={[
              ...DAYS.map((n) => ({ value: String(n), label: tn('account.tokenDays', n) })),
              { value: '', label: t('account.tokenNever') },
            ]}
          />
        </Field>
        <button type="submit" className="btn" disabled={busy || !name.trim()}>
          {t('account.tokenCreate')}
        </button>
      </form>
      {made && (
        <div role="status" className="mt-3 border-l-2 border-[color:var(--color-warn)] pl-2">
          <p className="text-[12px] font-semibold">{t('account.tokenCreated')}</p>
          <div className="mt-1 flex gap-2">
            <input
              className="fld mono min-w-0 flex-1"
              readOnly
              aria-label={t('account.tokens')}
              value={made}
              onFocus={(e) => e.target.select()}
            />
            <button type="button" className="btn" onClick={() => void copy()}>
              {t(copied ? 'account.tokenCopied' : 'account.tokenCopy')}
            </button>
          </div>
        </div>
      )}
      {items.length > 0 && (
        <ul className="mt-3 border-t border-[color:var(--color-rule)]">
          {items.map((token) => (
            <li
              key={token.id}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-[color:var(--color-rule)] py-2 text-[12px]"
            >
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-semibold">{token.name}</span>
                <span className="text-[color:var(--color-ink-2)]">
                  {t(token.scope === 'read' ? 'account.tokenRead' : 'account.tokenWrite')}
                  {' · '}
                  {!token.expires_at
                    ? t('account.tokenNoExpiry')
                    : new Date(token.expires_at) < new Date()
                      ? t('account.tokenExpired')
                      : t('account.tokenExpires', { date: day(token.expires_at) })}
                  {' · '}
                  {token.last_used_at
                    ? t('account.tokenUsed', { date: day(token.last_used_at) })
                    : t('account.tokenUnused')}
                </span>
              </span>
              <button type="button" className="btn btn-sm" onClick={() => void revoke(token)}>
                {t('account.tokenRevoke')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </Module>
  )
}
