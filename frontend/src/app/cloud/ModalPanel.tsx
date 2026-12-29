import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { useI18n } from '../../i18n'
import { apiGet, apiPost } from '../../lib/api'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../lib/queries'
import { useConfirm } from '../confirm'
import { requireInferenceConnection, saveInferenceToBackend } from '../inference'
import { Badge, ErrorNotice, Field, Module } from '../ui'
import type { ProviderPanelProps } from './CloudSetup'
import { MODAL_TEMPLATE_TARGET, MODAL_TEMPLATES, TEMPLATE_BY_ADAPTER } from './modalTemplates'
import { ProviderSection } from './ProviderSection'

interface ModalStatus {
  cli: boolean
  token: boolean
  templates: { id: string; label: string }[]
  template: string
  endpoint: string | null
  task: { kind: string; done: boolean; ok: boolean | null; log: string[] } | null
}

const KEEP_WARM_KEY = 'tabularium.modal.keep_warm'

/** Storage may be unavailable (private mode, blocked site data). */
function readKeepWarm(): boolean {
  try {
    return localStorage.getItem(KEEP_WARM_KEY) === '1'
  } catch {
    return false
  }
}

/** Modal: a serverless GPU that Tabularium deploys and that turns itself off when idle. */
export function ModalPanel({ adapterId, modelLabel, onSaved }: ProviderPanelProps) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const queryClient = useQueryClient()
  const customCheckpoint = adapterId.startsWith('custom-')
  // A custom checkpoint can be served only with the complete Monkey runner.
  const template = TEMPLATE_BY_ADAPTER[adapterId] ?? 'monkeyocrv2'
  const [apiKey, setApiKey] = useState('')
  const [keepWarm, setKeepWarm] = useState(readKeepWarm)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)

  // Every template has its own state/endpoint. Poll every 2s only while a Modal task is active;
  // stop rapid polling when idle or when the tab is hidden.
  const statusQuery = useQuery({
    queryKey: queryKeys.modalStatus(template),
    queryFn: ({ signal }) =>
      apiGet<ModalStatus>(`/system/cloud/modal?template=${template}`, { signal }),
    refetchInterval: (q) => (q.state.data?.task && !q.state.data.task.done ? 2000 : false),
    ...POLLING_QUERY_DEFAULTS,
  })
  const status = statusQuery.data ?? null
  const runningTask = status?.task && !status.task.done ? status.task : null

  const connect = async () => {
    setBusy(true)
    setNotice(null)
    setError(null)
    try {
      await apiPost('/system/cloud/modal/setup', {})
      setNotice(t('cloud.control.modalSetupStarted'))
      void queryClient.invalidateQueries({ queryKey: queryKeys.modalStatus(template) })
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const deploy = async () => {
    setBusy(true)
    setNotice(null)
    setError(null)
    try {
      await apiPost('/system/cloud/modal/deploy', {
        template,
        api_key: apiKey.trim() || null,
        keep_warm: keepWarm,
      })
      setNotice(t('cloud.control.modalDeployStarted'))
      void queryClient.invalidateQueries({ queryKey: queryKeys.modalStatus(template) })
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const publish = async () => {
    setBusy(true)
    setNotice(null)
    setError(null)
    try {
      await apiPost('/system/cloud/modal/publish-checkpoint', {
        adapter_id: adapterId,
        api_key: apiKey.trim() || null,
        keep_warm: keepWarm,
      })
      setNotice(t('cloud.control.modalCheckpointStarted'))
      void queryClient.invalidateQueries({ queryKey: queryKeys.modalStatus(template) })
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const stop = async () => {
    const ok = await confirm({
      title: t('cloud.control.modalStopTitle'),
      message: t('cloud.control.modalStopConfirm'),
    })
    if (!ok) return
    setBusy(true)
    setNotice(null)
    setError(null)
    try {
      await apiPost('/system/cloud/modal/stop', { template })
      setNotice(t('cloud.control.modalStopStarted'))
      void queryClient.invalidateQueries({ queryKey: queryKeys.modalStatus(template) })
    } catch (e) {
      setError(e)
    } finally {
      setBusy(false)
    }
  }

  const activate = async () => {
    const endpoint = status?.endpoint
    if (!endpoint) return
    const url = endpoint.replace(/\/$/, '') + '/v1'
    const target = MODAL_TEMPLATE_TARGET[template] ?? MODAL_TEMPLATE_TARGET.monkeyocrv2
    setError(null)
    try {
      const connection = {
        enabled: true,
        url,
        // The name to ask the endpoint for is the one the template serves (`MonkeyOCRv2`), not
        // the name shown in the library (`MonkeyOCRv2-Parsing`): only a published checkpoint has
        // no template of its own and stays on the chosen name.
        model: customCheckpoint ? modelLabel : target.model,
        adapterId,
        apiKey: apiKey.trim() || undefined,
      }
      // First verify the real endpoint and the model name exposed by /v1/models: a deploy still
      // starting or a different template must not overwrite a working configuration.
      await requireInferenceConnection(connection)
      await saveInferenceToBackend(connection)
      onSaved()
    } catch (e) {
      setError(e)
    }
  }

  return (
    <ProviderSection
      tab={t('cloud.control.tabModal')}
      aux={
        <Badge tone={status?.token ? 'ok' : 'neutral'}>
          {status?.token ? t('cloud.control.modalTokenOk') : t('cloud.control.modalTokenMissing')}
        </Badge>
      }
    >
      <div className="space-y-3">
        <p className="text-xs text-[color:var(--color-ink-2)]">{t('cloud.control.modalBody')}</p>

        <div>
          <span className="lbl !mb-1">{t('cloud.control.modalModelLabel')}</span>
          <div className="flex flex-wrap gap-1.5">
            <Badge tone="neutral">
              {MODAL_TEMPLATES.find((item) => item.id === template)?.label}
            </Badge>
          </div>
        </div>

        {template === 'paddleocr-vl' && (
          <p className="border border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] p-2 text-xs text-[color:var(--color-warn)]">
            {t('cloud.control.modalPaddleCaveat')}
          </p>
        )}
        {template === 'monkeyocrv2' && (
          <p className="border border-[color:var(--color-ok)] bg-[color:var(--color-ok-wash)] p-2 text-xs text-[color:var(--color-ok)]">
            {t('cloud.control.modalMonkeyPerformance')}
          </p>
        )}
        {['mineru', 'glm-ocr', 'teleocr'].includes(template) && (
          <p className="border border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] p-2 text-xs text-[color:var(--color-warn)]">
            {t('cloud.control.modalNoPageReading')}
          </p>
        )}
        {template === 'qwen3-vl' && (
          <p className="border border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] p-2 text-xs text-[color:var(--color-warn)]">
            {t('cloud.control.modalQwenGpu')}
          </p>
        )}

        <label className="flex cursor-pointer items-start gap-2 border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-xs">
          <input
            type="checkbox"
            checked={keepWarm}
            onChange={(event) => {
              const value = event.target.checked
              setKeepWarm(value)
              try {
                localStorage.setItem(KEEP_WARM_KEY, value ? '1' : '0')
              } catch {
                /* storage not available: the choice holds for the session */
              }
            }}
          />
          <span>
            <span className="block font-semibold">{t('cloud.control.modalKeepWarm')}</span>
            <span className="block text-[color:var(--color-ink-3)]">
              {t('cloud.control.modalKeepWarmHint')}
            </span>
          </span>
        </label>

        {error != null && <ErrorNotice error={error} onDismiss={() => setError(null)} />}
        {notice && (
          <div className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-xs">
            {notice}
          </div>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {!status?.token && !runningTask && (
            <button
              type="button"
              onClick={() => void connect()}
              disabled={busy || !status?.cli}
              className="btn btn-primary"
            >
              {t('cloud.control.modalConnect')}
            </button>
          )}
          {status?.token && !runningTask && (
            <div>
              <button
                type="button"
                onClick={() => void (customCheckpoint ? publish() : deploy())}
                disabled={busy || !apiKey.trim()}
                className={`btn ${status.endpoint ? '' : 'btn-primary'}`}
              >
                {customCheckpoint
                  ? t('cloud.control.modalPublishCheckpoint')
                  : status.endpoint
                    ? t('cloud.control.modalRedeploy')
                    : t('cloud.control.modalDeploy')}
              </button>
              {!status.endpoint && !customCheckpoint && (
                <p className="mt-1 text-2xs text-[color:var(--color-ink-3)]">
                  {t('cloud.control.modalDeployHint')}
                </p>
              )}
              {customCheckpoint && (
                <p className="mt-1 text-2xs text-[color:var(--color-ink-3)]">
                  {t('cloud.control.modalPublishCheckpointHint')}
                </p>
              )}
            </div>
          )}
          {status?.token && status?.endpoint && !runningTask && (
            <button
              type="button"
              onClick={() => void stop()}
              disabled={busy}
              className="btn btn-sm btn-danger"
            >
              {t('cloud.control.modalStop')}
            </button>
          )}
          {runningTask && (
            <Badge tone="progress">
              {runningTask.kind === 'setup'
                ? t('cloud.control.modalWaitingBrowser')
                : t('cloud.control.modalDeploying')}
            </Badge>
          )}
          {status?.task?.done && (
            <Badge tone={status.task.ok ? 'ok' : 'warn'}>
              {status.task.ok
                ? t('cloud.control.modalTaskDone')
                : t('cloud.control.modalTaskFailed')}
            </Badge>
          )}
          {!status?.cli && (
            <span className="text-xs text-[color:var(--color-warn)]">
              {t('cloud.control.modalCliMissing')}
            </span>
          )}
        </div>

        {status?.endpoint && (
          <div className="space-y-2 border border-[color:var(--color-rule)] p-3">
            <span className="lbl">{t('cloud.control.modalEndpoint')}</span>
            <div className="mono overflow-x-auto text-2xs text-[color:var(--color-ink)]">
              {status.endpoint.replace(/\/$/, '') + '/v1'}
            </div>
            <button
              type="button"
              onClick={() => void activate()}
              className={`btn btn-sm ${!status?.token && !runningTask ? '' : 'btn-primary'}`}
            >
              {t('cloud.control.modalUseEndpoint')}
            </button>
          </div>
        )}

        <Field label={t('cloud.control.modalKeyLabel')} hint={t('cloud.control.modalKeyHint')}>
          <input
            type="password"
            value={apiKey}
            onChange={(e) => setApiKey(e.target.value)}
            className="fld fld-mono"
          />
        </Field>

        {status?.task && status.task.log.length > 0 && (
          <Module tab={t('cloud.control.modalLog')} quiet flush>
            <pre className="mono max-h-48 overflow-auto p-2 text-2xs leading-relaxed">
              {status.task.log.join('\n')}
            </pre>
          </Module>
        )}

        <details>
          <summary className="cursor-pointer text-2xs font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
            {t('cloud.control.modalSetupTitle')}
          </summary>
          <p className="mt-2 text-xs text-[color:var(--color-ink-2)]">
            {t('cloud.control.modalSetupBody')}
          </p>
        </details>
      </div>
    </ProviderSection>
  )
}
