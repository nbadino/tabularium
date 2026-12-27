import { Link } from 'react-router'
import { useI18n } from '../../../i18n'
import { ChecklistItem } from '../../models/Checklist'
import { Progress } from '../../ui'
import type { VastInstancesState } from './useVastInstances'
import type { VastServerState } from './useVastServer'
import type { VastTunnelState } from './useVastTunnel'

interface ConnectionStepProps {
  gpus: VastInstancesState
  server: VastServerState
  tunnel: VastTunnelState
  serverDone: boolean
}

/** Step 4: open the tunnel and check that the model answers. */
export function ConnectionStep({ gpus, server, tunnel, serverDone }: ConnectionStepProps) {
  const { t } = useI18n()
  const localUrl = `http://127.0.0.1:${tunnel.state.local_port || 8888}/v1`
  return (
    <ChecklistItem
      n={4}
      title={t('cloud.control.vastGuide.connTitle')}
      state={!serverDone ? 'waiting' : tunnel.ready ? 'done' : 'active'}
      stateLabel={
        tunnel.ready
          ? t('cloud.control.inferenceOn')
          : tunnel.state.running
            ? t('cloud.control.connectionChecking')
            : t('cloud.control.tunnelClosed')
      }
    >
      {serverDone &&
        (tunnel.ready ? (
          <div className="flex flex-wrap items-center gap-2">
            <span className="mono text-[11px]">{localUrl}</span>
            <Link to="/riconosci" className="btn btn-primary no-underline">
              {t('modelsHub.goRecognize')}
            </Link>
            <button
              type="button"
              className="btn btn-sm"
              disabled={tunnel.busy}
              onClick={() => void tunnel.stop()}
            >
              {t('cloud.control.vastGuide.disconnect')}
            </button>
          </div>
        ) : tunnel.state.running ? (
          <div>
            <Progress indeterminate label={t('cloud.control.connectionChecking')} />
            <p className="mt-1 text-[11px]">
              {t('cloud.control.endpointVerifying', { url: localUrl })}
            </p>
          </div>
        ) : (
          <div>
            <p>{t('cloud.control.vastGuide.connBody')}</p>
            <button
              type="button"
              className="btn btn-primary mt-2"
              disabled={tunnel.busy || !gpus.selected}
              onClick={() => gpus.selected && void server.connect(gpus.selected)}
            >
              {tunnel.busy ? t('cloud.control.starting') : t('cloud.control.connect')}
            </button>
          </div>
        ))}
    </ChecklistItem>
  )
}
