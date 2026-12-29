/**
 * The instance's configuration: what it is called and who can enter it.
 *
 * Reading is open to anyone authenticated — knowing whether registration is open is not a secret
 * — but writing belongs to the administrator. Whoever is not one sees the fields off *and* the
 * row that explains why: a form disabled without a written reason is a dead end.
 */

import type { SubmitEvent } from 'react'
import { useEffect, useId, useState } from 'react'
import { useAuth } from '../../app/auth'
import { ErrorNotice, Field, Module, Notice, Select, SkeletonLines, WarnNotice } from '../../app/ui'
import { GuardedNavLink, useUnsavedChanges } from '../../app/unsavedChanges'
import { useI18n } from '../../i18n'
import { apiGet, apiPut } from '../../lib/api'
import type { InstanceSettings } from '../../lib/types'
import type { SectionProps } from './SettingsPage'

/** An older payload (or a test double) may predate the OIDC fields. */
function withOidcDefaults(value: InstanceSettings): InstanceSettings {
  return {
    ...value,
    oidc_enabled: value.oidc_enabled ?? false,
    oidc_issuer: value.oidc_issuer ?? '',
    oidc_client_id: value.oidc_client_id ?? '',
    oidc_scopes: value.oidc_scopes ?? 'openid profile email',
    oidc_allowed_domains: value.oidc_allowed_domains ?? [],
    oidc_button_label: value.oidc_button_label ?? '',
    oidc_client_secret_set: value.oidc_client_secret_set ?? false,
  }
}

export default function InstanceSection({ isAdmin }: SectionProps) {
  // Without accounts (local mode) registration, default role and user management concern nobody:
  // only the name is shown.
  const accounts = useAuth().enabled
  const { t } = useI18n()
  const [settings, setSettings] = useState<InstanceSettings | null>(null)
  const [baseline, setBaseline] = useState<InstanceSettings | null>(null)
  const [busy, setBusy] = useState(false)
  const [saved, setSaved] = useState(false)
  const [error, setError] = useState<unknown>(null)
  // The secret is write-only and the domains are edited as text: neither is part of
  // the settings object the API returns.
  const [secret, setSecret] = useState('')
  const [clearSecret, setClearSecret] = useState(false)
  const [domains, setDomains] = useState('')
  const oidcErrorId = useId()

  useEffect(() => {
    apiGet<InstanceSettings>('/settings')
      .then((raw) => {
        const value = withOidcDefaults(raw)
        setSettings(value)
        setBaseline(value)
        setDomains(value.oidc_allowed_domains.join(', '))
      })
      .catch(setError)
  }, [])

  const save = async (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (!settings) return
    setBusy(true)
    setError(null)
    setSaved(false)
    try {
      const payload: Record<string, unknown> = {
        instance_name: settings.instance_name.trim(),
        allow_registration: settings.allow_registration,
        default_new_user_role: settings.default_new_user_role,
        oidc_enabled: settings.oidc_enabled,
        oidc_issuer: settings.oidc_issuer.trim(),
        oidc_client_id: settings.oidc_client_id.trim(),
        oidc_scopes: settings.oidc_scopes,
        oidc_button_label: settings.oidc_button_label,
        oidc_allowed_domains: domains
          .split(',')
          .map((item) => item.trim())
          .filter(Boolean),
      }
      if (secret.trim()) payload.oidc_client_secret = secret.trim()
      if (clearSecret) payload.oidc_client_secret_clear = true
      const next = await apiPut<InstanceSettings>('/settings', payload)
      setSettings(next)
      setBaseline(next)
      setDomains(next.oidc_allowed_domains.join(', '))
      setSecret('')
      setClearSecret(false)
      setSaved(true)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const changed =
    settings != null &&
    baseline != null &&
    (JSON.stringify(settings) !== JSON.stringify(baseline) ||
      domains !== baseline.oidc_allowed_domains.join(', ') ||
      secret.trim() !== '' ||
      clearSecret)
  useUnsavedChanges(changed)
  const instanceNameMissing = settings != null && !settings.instance_name.trim()
  const oidcIssuerMissing = Boolean(settings?.oidc_enabled && !settings.oidc_issuer.trim())
  const oidcClientIdMissing = Boolean(settings?.oidc_enabled && !settings.oidc_client_id.trim())
  const oidcReady = !settings?.oidc_enabled || (!oidcIssuerMissing && !oidcClientIdMissing)
  const valid = !instanceNameMissing && oidcReady

  return (
    <div className="space-y-3">
      {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}

      {!isAdmin && (
        <WarnNotice title={t('settings.tabInstance')} live="off">
          {t('settings.readOnly')}
        </WarnNotice>
      )}

      <Module tab={t('settings.instance')}>
        {settings == null ? (
          <SkeletonLines lines={4} label={t('common.loading')} />
        ) : (
          <form onSubmit={save}>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field
                label={t('settings.instanceName')}
                hint={t('settings.instanceNameHint')}
                error={instanceNameMissing ? t('settings.instanceNameRequired') : null}
              >
                <input
                  className="fld"
                  value={settings.instance_name}
                  maxLength={100}
                  required
                  disabled={!isAdmin}
                  onChange={(e) => {
                    setSaved(false)
                    setSettings({ ...settings, instance_name: e.target.value })
                  }}
                />
              </Field>
              {accounts && (
                <Field label={t('settings.defaultRole')} hint={t('settings.defaultRoleHint')}>
                  <Select
                    className="fld"
                    ariaLabel={t('settings.defaultRole')}
                    value={settings.default_new_user_role}
                    disabled={!isAdmin}
                    onChange={(v) => {
                      setSaved(false)
                      setSettings({
                        ...settings,
                        default_new_user_role: v as 'editor' | 'viewer',
                      })
                    }}
                    options={[
                      { value: 'editor', label: t('users.roleEditor') },
                      { value: 'viewer', label: t('users.roleViewer') },
                    ]}
                  />
                </Field>
              )}
            </div>

            {accounts ? (
              <>
                <label className="mt-3 flex items-center gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-[color:var(--color-sig)]"
                    checked={settings.allow_registration}
                    disabled={!isAdmin}
                    onChange={(e) => {
                      setSaved(false)
                      setSettings({ ...settings, allow_registration: e.target.checked })
                    }}
                  />
                  {t('settings.allowRegistration')}
                </label>
                <p className="mt-1 max-w-[70ch] text-[11px] text-[color:var(--color-ink-3)]">
                  {t('settings.allowRegistrationHint')}
                </p>
              </>
            ) : (
              <p className="mt-3 max-w-[70ch] text-[12px] text-[color:var(--color-ink-2)]">
                {t('settings.localNoAccounts')}
              </p>
            )}

            {accounts && (
              <fieldset className="mt-4 border-t border-[color:var(--color-rule)] pt-3">
                <legend className="text-[12px] font-bold uppercase tracking-wide">
                  {t('settings.oidcTitle')}
                </legend>
                <p className="mb-3 mt-1 max-w-[75ch] text-[11px] text-[color:var(--color-ink-2)]">
                  {t('settings.oidcIntro')}
                </p>
                <label className="flex items-center gap-2 text-[13px]">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-[color:var(--color-sig)]"
                    checked={settings.oidc_enabled}
                    disabled={!isAdmin}
                    onChange={(e) => {
                      setSaved(false)
                      setSettings({ ...settings, oidc_enabled: e.target.checked })
                    }}
                  />
                  {t('settings.oidcEnabled')}
                </label>
                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <Field label={t('settings.oidcIssuer')} hint={t('settings.oidcIssuerHint')}>
                    <input
                      className="fld"
                      value={settings.oidc_issuer}
                      placeholder="https://idp.universita.it"
                      aria-invalid={oidcIssuerMissing || undefined}
                      aria-describedby={oidcIssuerMissing ? oidcErrorId : undefined}
                      disabled={!isAdmin}
                      onChange={(e) => {
                        setSaved(false)
                        setSettings({ ...settings, oidc_issuer: e.target.value })
                      }}
                    />
                  </Field>
                  <Field label={t('settings.oidcClientId')}>
                    <input
                      className="fld"
                      value={settings.oidc_client_id}
                      aria-invalid={oidcClientIdMissing || undefined}
                      aria-describedby={oidcClientIdMissing ? oidcErrorId : undefined}
                      disabled={!isAdmin}
                      onChange={(e) => {
                        setSaved(false)
                        setSettings({ ...settings, oidc_client_id: e.target.value })
                      }}
                    />
                  </Field>
                  <div className="min-w-0">
                    <Field
                      label={t('settings.oidcClientSecret')}
                      hint={t('settings.oidcClientSecretHint')}
                    >
                      <input
                        className="fld"
                        type="password"
                        autoComplete="new-password"
                        value={secret}
                        placeholder={settings.oidc_client_secret_set ? '••••••••' : ''}
                        disabled={!isAdmin}
                        onChange={(e) => {
                          setSaved(false)
                          setSecret(e.target.value)
                        }}
                      />
                    </Field>
                    {settings.oidc_client_secret_set && (
                      <label className="mt-1.5 flex items-center gap-2 text-[12px]">
                        <input
                          type="checkbox"
                          className="h-4 w-4 accent-[color:var(--color-sig)]"
                          checked={clearSecret}
                          disabled={!isAdmin}
                          onChange={(e) => {
                            setSaved(false)
                            setClearSecret(e.target.checked)
                          }}
                        />
                        {t('settings.oidcSecretClear')}
                      </label>
                    )}
                  </div>
                  <Field label={t('settings.oidcScopes')} hint={t('settings.oidcScopesHint')}>
                    <input
                      className="fld"
                      value={settings.oidc_scopes}
                      disabled={!isAdmin}
                      onChange={(e) => {
                        setSaved(false)
                        setSettings({ ...settings, oidc_scopes: e.target.value })
                      }}
                    />
                  </Field>
                  <Field label={t('settings.oidcDomains')} hint={t('settings.oidcDomainsHint')}>
                    <input
                      className="fld"
                      value={domains}
                      placeholder="uni.it, ateneo.it"
                      disabled={!isAdmin}
                      onChange={(e) => {
                        setSaved(false)
                        setDomains(e.target.value)
                      }}
                    />
                  </Field>
                  <Field
                    label={t('settings.oidcButtonLabel')}
                    hint={t('settings.oidcButtonLabelHint')}
                  >
                    <input
                      className="fld"
                      value={settings.oidc_button_label}
                      placeholder="SSO"
                      maxLength={40}
                      disabled={!isAdmin}
                      onChange={(e) => {
                        setSaved(false)
                        setSettings({ ...settings, oidc_button_label: e.target.value })
                      }}
                    />
                  </Field>
                </div>
                {!oidcReady && (
                  <p
                    id={oidcErrorId}
                    role="alert"
                    className="mt-2 text-[11px] text-[color:var(--color-sig-text)]"
                  >
                    {t('settings.oidcIncomplete')}
                  </p>
                )}
              </fieldset>
            )}

            {saved && <Notice tone="ok">{t('settings.saved')}</Notice>}

            {isAdmin && (
              <button
                type="submit"
                disabled={busy || !changed || !valid}
                className="btn btn-primary mt-3"
              >
                {busy ? t('settings.saving') : t('settings.save')}
              </button>
            )}
          </form>
        )}
      </Module>

      {isAdmin && accounts && (
        <Module tab={t('settings.accounts')} quiet>
          <p className="max-w-[70ch] text-[12px] text-[color:var(--color-ink-2)]">
            {t('settings.accountsHint')}
          </p>
          <GuardedNavLink to="/users" className="btn mt-3">
            {t('settings.manageUsers')}
          </GuardedNavLink>
        </Module>
      )}
    </div>
  )
}
