/**
 * Saved models (compute profiles) and per-user API key management in the Models hub.
 *
 * Administrators can save the active model as a named saved model or delete saved models.
 * Editors and administrators manage their own write-only API keys (`ModelKey`) for paid
 * saved models; viewers see the list read-only.
 */
import { useCallback, useEffect, useState } from 'react'
import { useI18n } from '../../i18n'
import { apiDelete, apiGet, apiPost, apiPut } from '../../lib/api'
import { canUseSavedModel } from '../../lib/defaultEngine'
import { useConfirm } from '../confirm'
import { Badge, ErrorNotice, Module } from '../ui'

export interface SavedModel {
  id: number
  name: string
  model_adapter_id: string
  served_model_name: string
  endpoint?: string
  provider?: string
  /** The model reaches a paid API: a user needs their own key to run it. */
  key_required: boolean
  /** The current user has added their own key (its value is never sent back). */
  has_key: boolean
}

export function SavedModelsSection({
  canManage,
  canEditKeys,
  currentModel,
  hasActiveModel = false,
}: {
  /** Saving or deleting a saved model touches endpoints/keys: administrators only. */
  canManage: boolean
  /** Editors and administrators can add, replace, or remove their own API keys. */
  canEditKeys: boolean
  /** Display name of the currently active model, proposed as the saved name. */
  currentModel: string
  /** Whether an active model is currently configured and can be saved. */
  hasActiveModel?: boolean
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const [profiles, setProfiles] = useState<SavedModel[]>([])
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)

  const loadProfiles = useCallback(async () => {
    const out = await apiGet<{ items?: SavedModel[] }>('/consensus/profiles')
    setProfiles(out.items ?? [])
  }, [])

  useEffect(() => {
    void loadProfiles().catch(setError)
  }, [loadProfiles])

  const save = async () => {
    const clean = (name || currentModel).trim()
    if (!clean) return
    setBusy(true)
    setError(null)
    try {
      await apiPost<SavedModel>('/consensus/profiles', { name: clean })
      setName('')
      await loadProfiles()
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const remove = async (profile: SavedModel) => {
    if (
      !(await confirm({
        title: t('consensus.deleteTitle'),
        message: t('consensus.deleteConfirm', { name: profile.name }),
        acceptLabel: t('consensus.delete'),
      }))
    ) {
      return
    }
    setError(null)
    try {
      await apiDelete(`/consensus/profiles/${profile.id}`)
      await loadProfiles()
    } catch (e) {
      setError(e)
    }
  }

  const saveKey = async (profile: SavedModel, apiKey: string) => {
    setError(null)
    try {
      await apiPut(`/consensus/profiles/${profile.id}/key`, { api_key: apiKey })
      await loadProfiles()
      return true
    } catch (e) {
      setError(e)
      return false
    }
  }

  const removeKey = async (profile: SavedModel) => {
    if (
      !(await confirm({
        title: t('consensus.removeKeyTitle'),
        message: t('consensus.removeKeyConfirm', { name: profile.name }),
        acceptLabel: t('consensus.removeKey'),
      }))
    ) {
      return
    }
    setError(null)
    try {
      await apiDelete(`/consensus/profiles/${profile.id}/key`)
      await loadProfiles()
    } catch (e) {
      setError(e)
    }
  }

  return (
    <Module
      tab={t('consensus.profiles')}
      quiet
      aux={profiles.length > 0 ? <Badge tone="neutral">{profiles.length}</Badge> : undefined}
    >
      <p className="text-[12px] text-[color:var(--color-ink-2)]">
        {t('modelsHub.savedModelsHint')}
      </p>
      {error != null && (
        <div className="mt-2">
          <ErrorNotice error={error} onDismiss={() => setError(null)} />
        </div>
      )}

      {profiles.length === 0 ? (
        <p className="mt-2 text-[12px] text-[color:var(--color-ink-3)]">
          {t('consensus.noProfiles')}
        </p>
      ) : (
        <ul
          className="mt-3 divide-y divide-[color:var(--color-rule)] border-y border-[color:var(--color-rule)]"
          data-testid="saved-models-list"
        >
          {profiles.map((profile) => {
            const ready = canUseSavedModel(profile)
            return (
              <li key={profile.id} className="py-2.5 text-[12px]">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                  <div className="min-w-0 flex-1">
                    <span className="font-semibold text-[color:var(--color-ink)]">
                      {profile.name}
                    </span>
                    <span className="mono ml-2 text-[11px] text-[color:var(--color-ink-3)]">
                      {profile.served_model_name}
                    </span>
                  </div>
                  <Badge tone={ready ? 'ok' : 'warn'}>
                    {ready ? t('recognition.modelReady') : t('recognition.keyMissing')}
                  </Badge>
                  {canManage && (
                    <button
                      type="button"
                      className="text-[11px] text-[color:var(--color-ink-2)] underline hover:text-[color:var(--color-ink)]"
                      onClick={() => void remove(profile)}
                    >
                      {t('consensus.delete')}
                    </button>
                  )}
                </div>
                {canEditKeys && (
                  <ModelKey
                    profile={profile}
                    onSave={(key) => saveKey(profile, key)}
                    onRemove={() => void removeKey(profile)}
                  />
                )}
              </li>
            )
          })}
        </ul>
      )}

      {canManage && (
        <details
          className="mt-3 pt-1"
          data-testid="save-model"
          open={hasActiveModel && profiles.length === 0}
        >
          <summary className="cursor-pointer text-[12px] font-semibold text-[color:var(--color-ink-2)]">
            {t('consensus.saveSection')}
          </summary>
          <div className="mt-2 flex flex-wrap items-end gap-2">
            <label className="min-w-56 flex-1">
              <span className="lbl">{t('consensus.saveName')}</span>
              <input
                className="fld"
                value={name}
                placeholder={currentModel}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn"
              disabled={busy || !(name || currentModel).trim()}
              onClick={() => void save()}
            >
              {t('consensus.saveCurrent')}
            </button>
          </div>
          <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
            {t('consensus.saveHint')}
          </p>
        </details>
      )}
    </Module>
  )
}

/**
 * The current user's own key for one saved model: whether they have one, and a
 * write-only field to add or replace it. The key is never read back.
 */
export function ModelKey({
  profile,
  onSave,
  onRemove,
}: {
  profile: SavedModel
  onSave: (key: string) => Promise<boolean>
  onRemove: () => void
}) {
  const { t } = useI18n()
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState('')
  const [saving, setSaving] = useState(false)
  if (!profile.key_required && !profile.has_key && !editing) return null

  const submit = async () => {
    setSaving(true)
    const ok = await onSave(value.trim())
    setSaving(false)
    if (ok) {
      setValue('')
      setEditing(false)
    }
  }

  return (
    <div className="mt-1.5 text-[11px]">
      {!editing && (
        <div className="flex flex-wrap items-center gap-x-3">
          <span
            className={
              profile.has_key
                ? 'text-[color:var(--color-ink-2)]'
                : 'text-[color:var(--color-sig-text)]'
            }
          >
            {profile.has_key ? t('consensus.yourKey') : t('consensus.needsKey')}
          </span>
          <button type="button" className="underline" onClick={() => setEditing(true)}>
            {profile.has_key ? t('consensus.replaceKey') : t('consensus.addKey')}
          </button>
          {profile.has_key && (
            <button type="button" className="underline" onClick={onRemove}>
              {t('consensus.removeKey')}
            </button>
          )}
        </div>
      )}
      {editing && (
        <form
          className="mt-1.5 max-w-md"
          onSubmit={(e) => {
            e.preventDefault()
            void submit()
          }}
        >
          <label className="block">
            <span className="lbl">{t('consensus.keyLabel', { name: profile.name })}</span>
            <input
              className="fld mono"
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={value}
              onChange={(e) => setValue(e.target.value)}
            />
          </label>
          <div className="mt-1.5 flex gap-2">
            <button type="submit" className="btn btn-sm" disabled={saving || !value.trim()}>
              {t('consensus.saveKey')}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setValue('')
                setEditing(false)
              }}
            >
              {t('consensus.cancelKey')}
            </button>
          </div>
          <p className="mt-1 text-[color:var(--color-ink-3)]">{t('consensus.keyHint')}</p>
        </form>
      )}
    </div>
  )
}
