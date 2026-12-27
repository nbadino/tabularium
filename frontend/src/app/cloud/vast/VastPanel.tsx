import { useEffect, useState } from 'react'
import { useI18n } from '../../../i18n'
import { apiGet } from '../../../lib/api'
import { DEFAULT_MODEL_ID } from '../../../lib/constants'
import { ErrorNotice, Notice } from '../../ui'
import type { ProviderPanelProps } from '../CloudSetup'
import { ProviderSection } from '../ProviderSection'
import { AccountStep } from './AccountStep'
import { AdvancedSsh } from './AdvancedSsh'
import { ConnectionStep } from './ConnectionStep'
import { GpuStep } from './GpuStep'
import { ServerStep } from './ServerStep'
import type { VastModel } from './types'
import { useMonkeyRef } from './useMonkeyRef'
import { useVastAccount } from './useVastAccount'
import { useVastInstances } from './useVastInstances'
import { useVastOffers } from './useVastOffers'
import { useVastServer } from './useVastServer'
import { useVastTunnel } from './useVastTunnel'

/**
 * Vast.ai in four steps: account, GPU, server, connection. Each step has its own hook, and its
 * state comes from what is true on the account, the instance, the remote log and the tunnel, not
 * from what was clicked: so a refresh cannot make it go backwards.
 */
export function VastPanel({ adapterId, modelLabel }: ProviderPanelProps) {
  const { t } = useI18n()
  const [notice, setNoticeRaw] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [models, setModels] = useState<VastModel[]>([])

  const notify = (message: string | null) => {
    setNoticeRaw(message)
    if (message != null) setError(null)
  }
  const reportError = (e: unknown) => {
    setError(e)
    if (e != null) setNoticeRaw(null)
  }

  useEffect(() => {
    apiGet<{ items: VastModel[] }>('/system/cloud/vast/models')
      .then((res) => setModels(res.items))
      .catch(() => {
        /* the list stays empty: the provisioning will use the default anyway */
      })
  }, [])

  const customCheckpoint = adapterId.startsWith('custom-')
  const recipeOf = (id: string) => models.find((item) => item.adapter_id === id)
  // When the loaded recipes do not know the chosen model, the server is prepared with the default.
  const adapter = models.length === 0 || recipeOf(adapterId) ? adapterId : DEFAULT_MODEL_ID
  const wantedAdapter = customCheckpoint ? adapter : adapterId
  const recipe = recipeOf(adapter)

  const feedback = { notify, reportError, setBusy }
  const { monkeyRef, setMonkeyRef, resolveMonkeyRef } = useMonkeyRef(feedback)
  const account = useVastAccount({ ...feedback, resolveMonkeyRef, onSetup: () => gpus.load() })
  const tunnel = useVastTunnel({ adapter, notify, reportError })
  const gpus = useVastInstances({ ...feedback, account, tunnel })
  const offers = useVastOffers({
    ...feedback,
    account,
    gpus,
    recipe: recipeOf(wantedAdapter),
    wantedAdapter,
    adapter,
  })
  const server = useVastServer({
    ...feedback,
    account,
    gpus,
    tunnel,
    wantedAdapter,
    customCheckpoint,
    adapter,
    adapterId,
    recipe,
    monkeyRef,
    resolveMonkeyRef,
  })

  const accountDone = Boolean(
    account.info && account.sshKey?.exists && account.credentialReady && !account.editing,
  )
  const gpuDone = accountDone && Boolean(gpus.selectedEndpoint)
  const serverDone = gpuDone && (server.phase === 'ready' || tunnel.ready)

  return (
    <ProviderSection
      tab={t('cloud.control.tabVast')}
      aux={
        gpus.selected?.is_running && gpus.selected.dph_total != null ? (
          <span className="mono text-[11px] font-semibold">
            {t('cloud.control.vastGuide.billing', { price: gpus.selected.dph_total.toFixed(3) })}
          </span>
        ) : undefined
      }
    >
      <div className="space-y-2">
        {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
        {notice && (
          <Notice tone={tunnel.ready ? 'ok' : server.phase === 'failed' ? 'warn' : 'neutral'}>
            {notice}
          </Notice>
        )}
        <ol>
          <AccountStep account={account} done={accountDone} busy={busy} />
          <GpuStep
            gpus={gpus}
            offers={offers}
            server={server}
            accountDone={accountDone}
            done={gpuDone}
            busy={busy}
          />
          <ServerStep
            gpus={gpus}
            server={server}
            tunnel={tunnel}
            recipe={recipe}
            modelLabel={modelLabel}
            gpuDone={gpuDone}
            done={serverDone}
            busy={busy}
          />
          <ConnectionStep gpus={gpus} server={server} tunnel={tunnel} serverDone={serverDone} />
        </ol>
        {/* Reopened from scratch when the direct address becomes necessary. */}
        <AdvancedSsh
          key={gpus.needsDirect ? 'adv-open' : 'adv'}
          gpus={gpus}
          tunnel={tunnel}
          monkeyRef={monkeyRef}
          setMonkeyRef={setMonkeyRef}
          showMonkeyRunner={adapter === DEFAULT_MODEL_ID || adapter.startsWith('custom-')}
        />
      </div>
    </ProviderSection>
  )
}
