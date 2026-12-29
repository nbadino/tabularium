import { useI18n } from '../../i18n'
import { Badge } from '../ui'
import type { RentedInstance } from './types'

/** Translated vocabulary of the providers: `unknown` says nothing to the user. */
const STATUS_LABEL: Record<string, string> = {
  running: 'statusRunning',
  loading: 'statusLoading',
  created: 'statusProvisioning',
  stopped: 'statusStopped',
  paused: 'statusStopped',
  exited: 'statusExited',
  terminated: 'statusExited',
  frozen: 'statusFrozen',
  rebooting: 'statusRebooting',
  unknown: 'statusNoContact',
  offline: 'statusNoContact',
}

export function InstanceStatus({ instance }: { instance: RentedInstance }) {
  const { t } = useI18n()
  const { is_running: running, status } = instance
  if (instance.start_failed) return <Badge tone="warn">{t('cloud.control.statusFailed')}</Badge>
  const key = STATUS_LABEL[String(status || '').toLowerCase()]
  return (
    <Badge tone={running ? 'ok' : /fail|error/i.test(status) ? 'warn' : 'neutral'}>
      {key ? t(`cloud.control.${key}`) : status}
    </Badge>
  )
}
