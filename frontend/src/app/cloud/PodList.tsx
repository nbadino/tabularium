import { useI18n } from '../../i18n'
import { Module } from '../ui'
import { InstanceStatus } from './InstanceStatus'
import type { RentedInstance } from './types'

export type PodAction = 'start' | 'stop' | 'delete'

interface PodListProps {
  pods: RentedInstance[]
  busy: boolean
  onUse: (pod: RentedInstance) => void
  onControl: (id: number | string, action: PodAction) => void
}

export function PodList({ pods, busy, onUse, onControl }: PodListProps) {
  const { t } = useI18n()
  return (
    <Module tab={t('cloud.control.instancesLabel')} quiet flush>
      <div className="divide-y divide-[color:var(--color-rule)]">
        {pods.map((pod) => (
          <div key={pod.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold">{pod.label}</span>
                <InstanceStatus instance={pod} />
                {pod.dph_total != null && (
                  <span className="mono text-[11px] font-semibold text-[color:var(--color-sig)]">
                    ${pod.dph_total.toFixed(3)}/h
                  </span>
                )}
                {pod.cost_estimate && (
                  <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                    {t('cloud.control.costSoFar', {
                      cost: pod.cost_estimate.estimated_usd.toFixed(2),
                    })}
                  </span>
                )}
              </div>
              <div className="mono mt-0.5 text-[11px] text-[color:var(--color-ink-3)]">
                ID: {pod.id} {pod.ssh_host && `· SSH: ${pod.ssh_host}:${pod.ssh_port}`}
                {pod.ssh_via === 'proxy' && ` · ${t('cloud.control.sshViaProxy')}`}
                {pod.ssh_via === 'direct' && ` · ${t('cloud.control.sshViaDirect')}`}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {pod.is_running ? (
                <>
                  <button
                    type="button"
                    onClick={() => onUse(pod)}
                    disabled={busy}
                    className="btn btn-sm"
                  >
                    {t('cloud.control.runpodUseProxy')}
                  </button>
                  <button
                    type="button"
                    onClick={() => onControl(pod.id, 'stop')}
                    disabled={busy}
                    className="btn btn-sm"
                    title={t('cloud.control.pauseTitle')}
                  >
                    {t('cloud.control.pause')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => onControl(pod.id, 'start')}
                  disabled={busy}
                  className="btn btn-sm btn-primary"
                >
                  {t('cloud.control.resume')}
                </button>
              )}
              <button
                type="button"
                onClick={() => onControl(pod.id, 'delete')}
                disabled={busy}
                className="btn btn-sm btn-danger"
                title={t('cloud.control.deleteResource')}
              >
                {t('cloud.control.deleteResource')}
              </button>
            </div>
          </div>
        ))}
      </div>
    </Module>
  )
}
