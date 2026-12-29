import { useI18n } from '../../../i18n'
import { ChecklistItem } from '../../models/Checklist'
import { Progress, WarnNotice } from '../../ui'
import { InstanceStatus } from '../InstanceStatus'
import { OfferSearch } from './OfferSearch'
import type { VastInstancesState } from './useVastInstances'
import type { VastOffersState } from './useVastOffers'
import type { VastServerState } from './useVastServer'

interface GpuStepProps {
  gpus: VastInstancesState
  offers: VastOffersState
  server: VastServerState
  accountDone: boolean
  done: boolean
  busy: boolean
}

/** Step 2: choose or rent a GPU. */
export function GpuStep({ gpus, offers, server, accountDone, done: gpuDone, busy }: GpuStepProps) {
  const { t } = useI18n()
  return (
    <ChecklistItem
      n={2}
      title={t('cloud.control.vastGuide.gpuTitle')}
      state={!accountDone ? 'waiting' : gpuDone ? 'done' : 'active'}
      stateLabel={
        gpuDone && gpus.selected
          ? gpus.selected.label
          : gpus.waitingId !== null ||
              gpus.items.some(
                (inst) =>
                  !inst.is_running && !inst.start_failed && /load|creat|unknown/i.test(inst.status),
              )
            ? t('cloud.control.vastGuide.gpuStarting')
            : gpus.selected?.start_failed
              ? t('cloud.control.statusFailed')
              : !gpus.loaded && accountDone
                ? t('cloud.control.loading')
                : t('cloud.control.vastGuide.gpuTodo')
      }
    >
      {accountDone && (
        <div className="space-y-2">
          {!gpus.loaded && <Progress indeterminate label={t('cloud.control.loading')} />}
          {gpus.waitingId !== null && (
            <div>
              <Progress indeterminate label={t('cloud.control.vastGuide.gpuStarting')} />
              <p className="mt-1 text-2xs">
                {t('cloud.control.vastGuide.gpuStartingBody', { id: String(gpus.waitingId) })}
              </p>
            </div>
          )}
          {gpus.items.length > 0 ? (
            <div className="divide-y divide-[color:var(--color-rule)] border border-[color:var(--color-rule)]">
              {gpus.items.map((inst) => {
                const chosen = String(inst.id) === String(gpus.selected?.id)
                return (
                  <div
                    key={inst.id}
                    className={`flex flex-wrap items-center gap-3 p-2.5 ${chosen ? 'bg-[color:var(--color-sig-wash)]' : 'bg-[color:var(--color-sheet)]'}`}
                  >
                    {gpus.items.length > 1 && (
                      <input
                        type="radio"
                        name="vast-instance"
                        checked={chosen}
                        onChange={() => server.select(inst)}
                        aria-label={t('cloud.control.vastGuide.useInstance', {
                          id: String(inst.id),
                        })}
                      />
                    )}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-[color:var(--color-ink)]">
                          {inst.label}
                        </span>
                        <InstanceStatus instance={inst} />
                        {inst.dph_total != null && (
                          <span className="mono text-2xs font-semibold text-[color:var(--color-ink)]">
                            ${inst.dph_total.toFixed(3)}/h
                          </span>
                        )}
                        {inst.cost_estimate && (
                          <span className="mono text-2xs">
                            {t('cloud.control.costSoFar', {
                              cost: inst.cost_estimate.estimated_usd.toFixed(2),
                            })}
                          </span>
                        )}
                      </div>
                      <div className="mono mt-0.5 text-2xs text-[color:var(--color-ink-3)]">
                        ID {inst.id}
                        {gpus.endpointOf(inst) &&
                          ` · SSH ${gpus.endpointOf(inst)!.host}:${gpus.endpointOf(inst)!.port}`}
                        {inst.ssh_via === 'proxy' && ` · ${t('cloud.control.sshViaProxy')}`}
                      </div>
                    </div>
                    <div className="flex flex-wrap gap-2">
                      {inst.is_running ? (
                        <button
                          type="button"
                          onClick={() => void gpus.control(inst.id, 'stop')}
                          disabled={busy}
                          className="btn btn-sm"
                          title={t('cloud.control.pauseTitle')}
                        >
                          {t('cloud.control.pause')}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => void gpus.control(inst.id, 'start')}
                          disabled={busy}
                          className="btn btn-sm btn-primary"
                        >
                          {t('cloud.control.resume')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void gpus.control(inst.id, 'delete')}
                        disabled={busy}
                        className="btn btn-sm btn-danger"
                      >
                        {t('cloud.control.deleteResource')}
                      </button>
                    </div>
                    {inst.start_failed && (
                      <div className="w-full">
                        <WarnNotice title={t('cloud.control.statusFailed')} live="assertive">
                          {t('cloud.control.vastGuide.gpuFailedBody', {
                            detail: inst.status_message?.trim() ?? '',
                          })}
                        </WarnNotice>
                      </div>
                    )}
                  </div>
                )
              })}
            </div>
          ) : (
            gpus.loaded && <p>{t('cloud.control.vastGuide.noInstances')}</p>
          )}
          {gpus.items.length > 0 ? (
            <details>
              <summary className="cursor-pointer text-2xs font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                {t('cloud.control.vastGuide.rentAnother')}
              </summary>
              <OfferSearch offers={offers} busy={busy} />
            </details>
          ) : (
            gpus.loaded && <OfferSearch offers={offers} busy={busy} />
          )}
          {gpus.needsDirect && (
            <p className="text-2xs text-[color:var(--color-warn)]">
              {t('cloud.control.vastGuide.proxyHint')}
            </p>
          )}
        </div>
      )}
    </ChecklistItem>
  )
}
