/**
 * The instance's configuration: what it is called and who can enter it.
 *
 * Reading is open to anyone authenticated — knowing whether registration is open is not a secret
 * — but writing belongs to the administrator. Whoever is not one sees the fields off *and* the
 * row that explains why: a form disabled without a written reason is a dead end.
 */

import type { SubmitEvent } from 'react'
import { useEffect, useId, useRef, useState } from 'react'
import { useAuth } from '../../app/auth'
import { ErrorNotice, Field, Module, Notice, Select, SkeletonLines, WarnNotice } from '../../app/ui'
import { GuardedNavLink, useUnsavedChanges } from '../../app/unsavedChanges'
import { useI18n } from '../../i18n'
import { apiGet, apiPost, apiPut } from '../../lib/api'
import type { InstanceSettings, OidcTestResult } from '../../lib/types'
import type { SectionProps } from './SettingsPage'

type UserRole = 'admin' | 'editor' | 'viewer'

interface GroupRoleRow {
  id: number
  group: string
  role: UserRole
}

function serializeRoleMap(map: Record<string, UserRole>): string {
  return JSON.stringify(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)))
}

function mapFromRows(rows: GroupRoleRow[]): Record<string, UserRole> {
  const out: Record<string, UserRole> = {}
  for (const row of rows) {
    const group = row.group.trim()
    if (!group) continue
    out[group] = row.role
  }
  return out
}

function hasDuplicateGroups(rows: GroupRoleRow[]): boolean {
  const seen = new Set<string>()
  for (const row of rows) {
    const lowered = row.group.trim().toLowerCase()
    if (!lowered) continue
    if (seen.has(lowered)) return true
    seen.add(lowered)
  }
  return false
}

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
    oidc_groups_claim: value.oidc_groups_claim ?? 'groups',
    oidc_group_role_map: value.oidc_group_role_map ?? {},
    oidc_sync_roles_on_login: value.oidc_sync_roles_on_login ?? false,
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
  const nextRowId = useRef(0)
  const [roleRows, setRoleRows] = useState<GroupRoleRow[]>([])
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<OidcTestResult | null>(null)
  const [testError, setTestError] = useState<unknown>(null)
  const testGenRef = useRef(0)
  const oidcErrorId = useId()

  const rowsFromMap = (map: Record<string, UserRole>): GroupRoleRow[] =>
    Object.entries(map).map(([group, role]) => {
      nextRowId.current += 1
      return { id: nextRowId.current, group, role }
    })

  const clearTestOutcome = () => {
    testGenRef.current += 1
    setTesting(false)
    setTestResult(null)
    setTestError(null)
  }

  useEffect(
    () => () => {
      testGenRef.current += 1
    },
    [],
  )

  useEffect(() => {
    apiGet<InstanceSettings>('/settings')
      .then((raw) => {
        const value = withOidcDefaults(raw)
        setSettings(value)
        setBaseline(value)
        setDomains(value.oidc_allowed_domains.join(', '))
        setRoleRows(
          Object.entries(value.oidc_group_role_map).map(([group, role]) => {
            nextRowId.current += 1
            return { id: nextRowId.current, group, role }
          }),
        )
      })
      .catch(setError)
  }, [])

  const runOidcTest = async () => {
    if (!settings || !settings.oidc_issuer.trim()) return
    const gen = testGenRef.current + 1
    testGenRef.current = gen
    setTesting(true)
    setTestResult(null)
    setTestError(null)
    try {
      const result = await apiPost<OidcTestResult>('/settings/oidc/test', {
        issuer: settings.oidc_issuer.trim(),
        client_id: settings.oidc_client_id.trim(),
        scopes: settings.oidc_scopes,
      })
      if (gen !== testGenRef.current) return
      setTestResult(result)
    } catch (err) {
      if (gen !== testGenRef.current) return
      setTestError(err)
    } finally {
      if (gen === testGenRef.current) {
        setTesting(false)
      }
    }
  }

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
        oidc_groups_claim: settings.oidc_groups_claim.trim() || 'groups',
        oidc_group_role_map: mapFromRows(roleRows),
        oidc_sync_roles_on_login: settings.oidc_sync_roles_on_login,
      }
      if (secret.trim()) payload.oidc_client_secret = secret.trim()
      if (clearSecret) payload.oidc_client_secret_clear = true
      const next = withOidcDefaults(await apiPut<InstanceSettings>('/settings', payload))
      setSettings(next)
      setBaseline(next)
      setDomains(next.oidc_allowed_domains.join(', '))
      setRoleRows(rowsFromMap(next.oidc_group_role_map))
      setSecret('')
      setClearSecret(false)
      setSaved(true)
    } catch (err) {
      setError(err)
    } finally {
      setBusy(false)
    }
  }

  const currentRoleMap = mapFromRows(roleRows)
  const duplicateGroups = hasDuplicateGroups(roleRows)
  const changed =
    settings != null &&
    baseline != null &&
    (JSON.stringify({ ...settings, oidc_group_role_map: undefined }) !==
      JSON.stringify({ ...baseline, oidc_group_role_map: undefined }) ||
      serializeRoleMap(currentRoleMap) !== serializeRoleMap(baseline.oidc_group_role_map) ||
      domains !== baseline.oidc_allowed_domains.join(', ') ||
      secret.trim() !== '' ||
      clearSecret)
  useUnsavedChanges(changed)
  const instanceNameMissing = settings != null && !settings.instance_name.trim()
  const oidcIssuerMissing = Boolean(settings?.oidc_enabled && !settings.oidc_issuer.trim())
  const oidcClientIdMissing = Boolean(settings?.oidc_enabled && !settings.oidc_client_id.trim())
  const oidcReady = !settings?.oidc_enabled || (!oidcIssuerMissing && !oidcClientIdMissing)
  const valid = !instanceNameMissing && oidcReady && !duplicateGroups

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
                        clearTestOutcome()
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
                        clearTestOutcome()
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
                        clearTestOutcome()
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

                {isAdmin && (
                  <div className="mt-3 space-y-2">
                    <button
                      type="button"
                      className="btn"
                      disabled={testing || !settings.oidc_issuer.trim()}
                      onClick={runOidcTest}
                    >
                      {testing ? t('settings.oidcTesting') : t('settings.oidcTest')}
                    </button>

                    {testError != null && (
                      <ErrorNotice error={testError} onDismiss={() => setTestError(null)} />
                    )}

                    {testResult != null && <OidcTestSummary result={testResult} />}
                  </div>
                )}

                <div className="mt-4 border-t border-[color:var(--color-rule)] pt-3">
                  <h3 className="text-[12px] font-bold uppercase tracking-wide">
                    {t('settings.oidcGroupsTitle')}
                  </h3>
                  <div className="mt-2 max-w-sm">
                    <Field
                      label={t('settings.oidcGroupsClaim')}
                      hint={t('settings.oidcGroupsClaimHint')}
                    >
                      <input
                        className="fld"
                        value={settings.oidc_groups_claim}
                        placeholder="groups"
                        maxLength={120}
                        disabled={!isAdmin}
                        onChange={(e) => {
                          setSaved(false)
                          setSettings({ ...settings, oidc_groups_claim: e.target.value })
                        }}
                      />
                    </Field>
                  </div>

                  <div className="mt-3 space-y-2">
                    {roleRows.length === 0 ? (
                      <p className="text-[11px] text-[color:var(--color-ink-3)]">
                        {t('settings.oidcGroupsEmpty')}
                      </p>
                    ) : (
                      roleRows.map((row) => (
                        <div
                          key={row.id}
                          className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_12rem_auto] sm:items-end"
                        >
                          <Field label={t('settings.oidcGroupsGroupLabel')}>
                            <input
                              className="fld"
                              value={row.group}
                              placeholder={t('settings.oidcGroupsGroupPlaceholder')}
                              maxLength={200}
                              disabled={!isAdmin}
                              onChange={(e) => {
                                setSaved(false)
                                setRoleRows((prev) =>
                                  prev.map((item) =>
                                    item.id === row.id ? { ...item, group: e.target.value } : item,
                                  ),
                                )
                              }}
                            />
                          </Field>
                          <Field label={t('settings.oidcGroupsRoleLabel')}>
                            <Select
                              className="fld"
                              ariaLabel={t('settings.oidcGroupsRoleLabel')}
                              value={row.role}
                              disabled={!isAdmin}
                              onChange={(v) => {
                                setSaved(false)
                                setRoleRows((prev) =>
                                  prev.map((item) =>
                                    item.id === row.id ? { ...item, role: v as UserRole } : item,
                                  ),
                                )
                              }}
                              options={[
                                { value: 'admin', label: t('users.roleAdmin') },
                                { value: 'editor', label: t('users.roleEditor') },
                                { value: 'viewer', label: t('users.roleViewer') },
                              ]}
                            />
                          </Field>
                          {isAdmin && (
                            <button
                              type="button"
                              className="btn"
                              onClick={() => {
                                setSaved(false)
                                setRoleRows((prev) => prev.filter((item) => item.id !== row.id))
                              }}
                            >
                              {t('settings.oidcGroupsRemove')}
                            </button>
                          )}
                        </div>
                      ))
                    )}

                    {duplicateGroups && (
                      <p role="alert" className="text-[11px] text-[color:var(--color-sig-text)]">
                        {t('settings.oidcGroupsDuplicate')}
                      </p>
                    )}

                    {isAdmin && (
                      <button
                        type="button"
                        className="btn"
                        onClick={() => {
                          setSaved(false)
                          nextRowId.current += 1
                          setRoleRows((prev) => [
                            ...prev,
                            { id: nextRowId.current, group: '', role: 'editor' },
                          ])
                        }}
                      >
                        {t('settings.oidcGroupsAdd')}
                      </button>
                    )}
                  </div>

                  <label className="mt-3 flex items-center gap-2 text-[13px]">
                    <input
                      type="checkbox"
                      className="h-4 w-4 accent-[color:var(--color-sig)]"
                      checked={settings.oidc_sync_roles_on_login}
                      disabled={!isAdmin}
                      onChange={(e) => {
                        setSaved(false)
                        setSettings({ ...settings, oidc_sync_roles_on_login: e.target.checked })
                      }}
                    />
                    {t('settings.oidcSyncRoles')}
                  </label>
                  <p className="mt-1 max-w-[75ch] text-[11px] text-[color:var(--color-ink-3)]">
                    {t('settings.oidcSyncRolesHint')}
                  </p>
                </div>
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

function OidcTestSummary({ result }: { result: OidcTestResult }) {
  const { t } = useI18n()
  const pkceLabel =
    result.pkce_s256_supported === true
      ? t('settings.oidcTestPkceYes')
      : result.pkce_s256_supported === false
        ? t('settings.oidcTestPkceNo')
        : t('settings.oidcTestPkceUnknown')
  const details = (
    <dl className="mt-2 grid gap-x-4 gap-y-1 text-[11px] sm:grid-cols-[auto_minmax(0,1fr)]">
      <dt className="font-semibold text-[color:var(--color-ink)]">
        {t('settings.oidcTestAuthEndpoint')}
      </dt>
      <dd className="mono break-all text-[color:var(--color-ink-2)]">
        {result.authorization_endpoint ?? t('settings.oidcTestMissing')}
      </dd>
      <dt className="font-semibold text-[color:var(--color-ink)]">
        {t('settings.oidcTestTokenEndpoint')}
      </dt>
      <dd className="mono break-all text-[color:var(--color-ink-2)]">
        {result.token_endpoint ?? t('settings.oidcTestMissing')}
      </dd>
      <dt className="font-semibold text-[color:var(--color-ink)]">
        {t('settings.oidcTestUserinfoEndpoint')}
      </dt>
      <dd className="mono break-all text-[color:var(--color-ink-2)]">
        {result.userinfo_endpoint ?? t('settings.oidcTestMissing')}
      </dd>
      <dt className="font-semibold text-[color:var(--color-ink)]">{t('settings.oidcTestPkce')}</dt>
      <dd className="text-[color:var(--color-ink-2)]">{pkceLabel}</dd>
      {result.scopes_supported.length > 0 && (
        <>
          <dt className="font-semibold text-[color:var(--color-ink)]">
            {t('settings.oidcTestScopes')}
          </dt>
          <dd className="mono break-words text-[color:var(--color-ink-2)]">
            {result.scopes_supported.join(' ')}
          </dd>
        </>
      )}
    </dl>
  )

  if (!result.ok) {
    return (
      <WarnNotice title={t('settings.oidcTestFailed')} live="assertive">
        {(result.detail || result.error_code) && (
          <p className="text-[12px] text-[color:var(--color-ink)]">
            {result.detail || result.error_code}
          </p>
        )}
        {(result.authorization_endpoint || result.token_endpoint || result.userinfo_endpoint) &&
          details}
      </WarnNotice>
    )
  }

  if (result.warnings.length > 0) {
    return (
      <WarnNotice title={t('settings.oidcTestOkWithWarnings')} live="polite">
        {details}
        <p className="mt-2 font-semibold text-[color:var(--color-ink)]">
          {t('settings.oidcTestWarnings')}
        </p>
        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[11px] text-[color:var(--color-ink-2)]">
          {result.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      </WarnNotice>
    )
  }

  return (
    <div className="space-y-2">
      <Notice tone="ok">{t('settings.oidcTestOk')}</Notice>
      <div className="rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2.5 py-2">
        {details}
      </div>
    </div>
  )
}
