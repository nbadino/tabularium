import { useI18n } from '../../../i18n'
import { Collapsible, Field } from '../../ui'
import type { VastInstancesState } from './useVastInstances'
import type { VastTunnelState } from './useVastTunnel'

interface AdvancedSshProps {
  gpus: VastInstancesState
  tunnel: VastTunnelState
  monkeyRef: string
  setMonkeyRef: (ref: string) => void
  /** The model runs on MonkeyOCR's own runner, whose commit can be pinned. */
  showMonkeyRunner: boolean
}

/** The ways out for when the automatic path is not enough: direct endpoint (Vast.ai does not
 * publish the IP), manual tunnel, runner pinned to another commit. */
export function AdvancedSsh({
  gpus,
  tunnel,
  monkeyRef,
  setMonkeyRef,
  showMonkeyRunner,
}: AdvancedSshProps) {
  const { t } = useI18n()
  return (
    <Collapsible tab={t('cloud.control.vastGuide.advanced')} quiet defaultOpen={gpus.needsDirect}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <p className="text-[12px] font-semibold sm:col-span-2">
            {t('cloud.control.directSshTitle')}
          </p>
          <p className="text-[12px] text-[color:var(--color-ink-2)] sm:col-span-2">
            {t('cloud.control.directSshHint')}
          </p>
          <Field
            label={t('cloud.control.directHostLabel')}
            hint={t('cloud.control.directHostHint')}
          >
            <input
              value={gpus.directHost}
              onChange={(e) => gpus.setDirectHost(e.target.value)}
              placeholder="173.239.92.155"
              className="fld fld-mono"
            />
          </Field>
          <Field
            label={t('cloud.control.directPortLabel')}
            hint={t('cloud.control.directPortHint')}
          >
            <input
              value={gpus.directPort}
              onChange={(e) => gpus.setDirectPort(e.target.value)}
              placeholder="41934"
              className="fld fld-mono"
            />
          </Field>
          <div className="flex items-end gap-2 sm:col-span-2">
            <button
              type="button"
              onClick={() => void gpus.checkDirect()}
              disabled={gpus.directChecking || !gpus.directHost.trim() || !gpus.directPort.trim()}
              className="btn btn-sm"
            >
              {gpus.directChecking
                ? t('cloud.control.sshChecking')
                : t('cloud.control.sshCheckRun')}
            </button>
            <button
              type="button"
              onClick={() => {
                gpus.setDirectHost('')
                gpus.setDirectPort('')
              }}
              disabled={gpus.directChecking || (!gpus.directHost.trim() && !gpus.directPort.trim())}
              className="btn btn-sm"
            >
              {t('cloud.control.directSshClear')}
            </button>
          </div>
        </div>
        <div className="grid gap-3 border-t border-[color:var(--color-rule)] pt-3 sm:grid-cols-2">
          <p className="text-[12px] font-semibold sm:col-span-2">
            {t('cloud.control.manualTunnelTitle')}
          </p>
          <p className="text-[12px] text-[color:var(--color-ink-2)] sm:col-span-2">
            {t('cloud.control.manualTunnelHint')}
          </p>
          <Field label={t('cloud.control.hostLabel')} hint={t('cloud.control.hostHint')}>
            <input
              value={tunnel.sshHost}
              onChange={(e) => tunnel.setSshHost(e.target.value)}
              placeholder="ssh5.vast.ai"
              disabled={tunnel.state.running}
              className="fld fld-mono"
            />
          </Field>
          <Field label={t('cloud.control.portLabel')} hint={t('cloud.control.portHint')}>
            <input
              value={tunnel.sshPort}
              onChange={(e) => tunnel.setSshPort(e.target.value)}
              placeholder="38291"
              disabled={tunnel.state.running}
              className="fld fld-mono"
            />
          </Field>
          <Field label={t('cloud.control.userLabel')} hint={t('cloud.control.userHint')}>
            <input
              value={tunnel.sshUser}
              onChange={(e) => tunnel.setSshUser(e.target.value)}
              placeholder="root"
              disabled={tunnel.state.running}
              className="fld fld-mono"
            />
          </Field>
          <div className="flex items-end">
            {tunnel.state.running ? (
              <button
                type="button"
                onClick={() => void tunnel.stop()}
                disabled={tunnel.busy}
                className="btn btn-danger w-full"
              >
                {tunnel.busy ? t('cloud.control.stopping') : t('cloud.control.stop')}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void tunnel.start()}
                disabled={tunnel.busy}
                className="btn btn-primary w-full"
              >
                {tunnel.busy ? t('cloud.control.starting') : t('cloud.control.start')}
              </button>
            )}
          </div>
        </div>
        {showMonkeyRunner && (
          <div className="border-t border-[color:var(--color-rule)] pt-3">
            <Field
              label={t('cloud.control.monkeyRefLabel')}
              hint={t('cloud.control.monkeyRefHint')}
            >
              <input
                value={monkeyRef}
                onChange={(e) => setMonkeyRef(e.target.value)}
                className="fld fld-mono"
              />
            </Field>
          </div>
        )}
      </div>
    </Collapsible>
  )
}
