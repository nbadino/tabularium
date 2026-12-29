import { useI18n } from '../../../i18n'
import { ChecklistItem } from '../../models/Checklist'
import { Field, Progress } from '../../ui'
import type { VastModel } from './types'
import type { VastInstancesState } from './useVastInstances'
import type { VastServerState } from './useVastServer'
import type { VastTunnelState } from './useVastTunnel'

const PHASE_LABEL: Record<string, string> = {
  absent: 'phaseAbsent',
  starting: 'phaseStarting',
  system: 'phaseSystem',
  clone: 'phaseClone',
  python: 'phasePython',
  weights: 'phaseWeights',
  serving: 'phaseServing',
  ready: 'phaseReady',
  failed: 'phaseFailed',
}

/** Minutes offered for the automatic pause; 0 is never. */
const IDLE_CHOICES = [15, 30, 60, 120, 0]

interface ServerStepProps {
  gpus: VastInstancesState
  server: VastServerState
  tunnel: VastTunnelState
  recipe: VastModel | undefined
  modelLabel: string
  gpuDone: boolean
  done: boolean
  busy: boolean
}

/** Step 3: install and start the model server on the GPU. */
export function ServerStep({
  gpus,
  server,
  tunnel,
  recipe,
  modelLabel,
  gpuDone,
  done: serverDone,
  busy,
}: ServerStepProps) {
  const { t } = useI18n()
  const preparing = Boolean(server.target)
  const phaseLabel = t(`cloud.control.${PHASE_LABEL[server.phase] ?? 'phaseStarting'}`)
  return (
    <ChecklistItem
      n={3}
      title={t('cloud.control.vastGuide.serverTitle', { model: modelLabel })}
      state={
        !gpuDone ? 'waiting' : serverDone ? 'done' : server.phase === 'failed' ? 'failed' : 'active'
      }
      stateLabel={
        !gpuDone
          ? t('cloud.control.vastGuide.waitingGpu')
          : serverDone
            ? t('cloud.control.phaseReady')
            : server.probing
              ? t('cloud.control.vastGuide.checking')
              : preparing
                ? phaseLabel
                : server.phase === 'failed'
                  ? t('cloud.control.phaseFailed')
                  : t('cloud.control.vastGuide.serverTodo')
      }
    >
      {gpuDone && gpus.selected && (
        <div className="space-y-2">
          {recipe?.needs_own_image && (
            <p className="text-2xs">
              {t('cloud.control.modelOwnImage', { image: recipe.docker_image })}
            </p>
          )}
          {preparing ? (
            <div>
              <Progress indeterminate label={phaseLabel} />
              <p className="mt-1 text-2xs">{t('cloud.control.vastGuide.preparingBody')}</p>
            </div>
          ) : serverDone ? (
            <p>{t('cloud.control.vastGuide.serverReadyBody')}</p>
          ) : (
            <div>
              {server.otherModel && (
                <p className="mb-1 text-[color:var(--color-warn)]">
                  {t(`cloud.control.vastGuide.otherModel.${server.otherModel.state}`, {
                    model: server.otherModel.adapterId,
                  })}
                </p>
              )}
              {!server.probing && (
                <p>
                  {t(
                    server.customCheckpoint
                      ? 'cloud.control.vastGuide.publishBody'
                      : 'cloud.control.vastGuide.serverBody',
                  )}
                </p>
              )}
              <button
                type="button"
                className="btn btn-primary mt-2"
                disabled={busy || tunnel.busy || server.probing}
                onClick={() =>
                  void (server.customCheckpoint
                    ? server.publish(gpus.selected)
                    : server.provision(gpus.selected))
                }
              >
                {busy
                  ? t('cloud.control.setupRunning')
                  : server.customCheckpoint
                    ? t('cloud.control.publishCheckpoint')
                    : server.phase === 'failed'
                      ? t('cloud.control.vastGuide.retry')
                      : t('cloud.control.vastGuide.prepareCta')}
              </button>
            </div>
          )}
          <div className="max-w-xl">
            <Field label={t('cloud.control.idleStopLabel')} hint={t('cloud.control.idleStopHint')}>
              <select
                className="fld"
                value={server.idleMinutes}
                disabled={busy || server.probing || preparing}
                onChange={(e) => void server.chooseIdleMinutes(Number(e.target.value))}
              >
                {IDLE_CHOICES.map((minutes) => (
                  <option key={minutes} value={minutes}>
                    {minutes
                      ? t('cloud.control.idleStopAfter', { minutes })
                      : t('cloud.control.idleStopNever')}
                  </option>
                ))}
              </select>
            </Field>
            {serverDone && server.idleStop === 'on' && (
              <p className="mt-1 text-2xs">
                {t('cloud.control.idleStopOn', { minutes: server.idleMinutes })}
              </p>
            )}
            {server.idleStop === 'off' && (serverDone || preparing) && (
              <p className="mt-1 text-2xs text-[color:var(--color-warn)]">
                {t('cloud.control.idleStopOff')}
              </p>
            )}
          </div>
          {server.log.length > 0 && (
            <details open={preparing || (server.phase === 'failed' && !server.otherModel)}>
              <summary className="cursor-pointer text-2xs font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
                {t('cloud.control.provisionLogLabel')}
              </summary>
              <pre className="mono mt-1 max-h-56 overflow-auto whitespace-pre-wrap border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-2xs leading-[1.5]">
                {server.log.join('\n')}
              </pre>
            </details>
          )}
        </div>
      )}
    </ChecklistItem>
  )
}
