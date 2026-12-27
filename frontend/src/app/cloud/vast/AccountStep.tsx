import { useI18n } from '../../../i18n'
import { ChecklistItem } from '../../models/Checklist'
import { Badge, Field, Progress } from '../../ui'
import type { VastAccountState } from './useVastAccount'

/** Step 1: account and keys. */
export function AccountStep({
  account,
  done: accountDone,
  busy,
}: {
  account: VastAccountState
  done: boolean
  busy: boolean
}) {
  const { t } = useI18n()
  const accountChecking = account.loading && account.keySaved && !account.info
  return (
    <ChecklistItem
      n={1}
      title={t('cloud.control.vastGuide.accountTitle')}
      state={accountDone ? 'done' : 'active'}
      stateLabel={
        accountDone
          ? t('cloud.control.vastGuide.accountOk')
          : accountChecking
            ? t('cloud.control.vastGuide.checking')
            : t('cloud.control.vastGuide.accountTodo')
      }
      aux={
        accountDone ? (
          <button type="button" className="btn btn-sm" onClick={() => account.setEditing(true)}>
            {t('cloud.control.vastGuide.change')}
          </button>
        ) : undefined
      }
    >
      {accountDone ? (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={account.info!.balance_ok ? 'ok' : 'warn'}>
            {t('cloud.control.setupAccountOk', {
              email: account.info!.email || '—',
              balance: account.info!.balance.toFixed(2),
            })}
          </Badge>
          <Badge tone="ok">
            {t('cloud.control.setupKeyReady', {
              fingerprint: `${account.sshKey!.fingerprint.slice(0, 18)}…`,
            })}
          </Badge>
        </div>
      ) : accountChecking ? (
        <Progress indeterminate label={t('cloud.control.vastGuide.checking')} />
      ) : (
        <div className="space-y-2">
          <p>
            {t('cloud.control.vastGuide.accountBody')}{' '}
            <a href="https://cloud.vast.ai/manage-keys/" target="_blank" rel="noopener noreferrer">
              {t('cloud.control.vastGuide.openConsole')}
            </a>
          </p>
          <div className="flex flex-wrap items-end gap-2">
            <div className="min-w-[16rem] flex-1">
              <Field
                label={t('cloud.control.apiKeyLabel')}
                hint={
                  account.keySaved ? t('cloud.control.keySavedHint') : t('cloud.control.apiKeyHint')
                }
              >
                <input
                  type="password"
                  value={account.apiKey}
                  onChange={(e) => account.setApiKey(e.target.value)}
                  placeholder={t('cloud.control.apiKeyPlaceholder')}
                  className="fld fld-mono"
                />
              </Field>
            </div>
            <button
              type="button"
              onClick={() => void account.setup().then(() => account.setEditing(false))}
              disabled={busy || (!account.apiKey.trim() && !account.keySaved)}
              className="btn btn-primary"
            >
              {busy ? t('cloud.control.setupRunning') : t('cloud.control.setupRun')}
            </button>
          </div>
          {account.keySaved && (
            <div className="flex items-center gap-2">
              <Badge tone="ok">{t('cloud.control.keySaved')}</Badge>
              <button type="button" className="btn btn-sm" onClick={() => void account.forget()}>
                {t('cloud.control.forgetKey')}
              </button>
              {account.editing && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => account.setEditing(false)}
                >
                  {t('cloud.control.vastGuide.keepKey')}
                </button>
              )}
            </div>
          )}
        </div>
      )}
      {account.info && !account.info.balance_ok && (
        <p className="mt-1 text-[color:var(--color-warn)]">{t('cloud.control.setupNoCredit')}</p>
      )}
    </ChecklistItem>
  )
}
