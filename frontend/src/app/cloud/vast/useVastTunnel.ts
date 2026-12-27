import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useI18n } from '../../../i18n'
import { apiGet, apiPost } from '../../../lib/api'
import { describeError } from '../../../lib/errors'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../../lib/queries'
import { saveInferenceToBackend, testInferenceConnection, useInference } from '../../inference'
import { readVastJob } from './job'
import type { TunnelState } from './types'

/** Step 4: the SSH tunnel to the rented server, active only once the endpoint has answered. */
export function useVastTunnel({
  adapter,
  notify,
  reportError,
}: {
  adapter: string
  notify: (message: string | null) => void
  reportError?: (error: unknown) => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const inf = useInference()
  const [state, setState] = useState<TunnelState>({ running: false })
  const [busy, setTunnelBusy] = useState(false)
  const [ready, setReady] = useState(false)
  const [sshHost, setSshHost] = useState('')
  const [sshPort, setSshPort] = useState('')
  const [sshUser, setSshUser] = useState('root')
  // The name to ask the endpoint for after a refresh: that of the work in progress, otherwise
  // that of the active Vast profile. The old fixed default (`MonkeyOCRv2`) made the check of any
  // other model fail.
  const [servedName, setServedName] = useState(
    () =>
      readVastJob()?.servedName ||
      (inf.provider === 'vast' && inf.model ? inf.model : 'MonkeyOCRv2'),
  )

  const refresh = async () => {
    try {
      const res = await apiGet<TunnelState>('/system/cloud/tunnel')
      setState(res)
      if (res.host) setSshHost(res.host)
      if (res.port) setSshPort(String(res.port))
      // The readiness effect below is the only writer allowed to mark a
      // tunnel active: it probes the endpoint and persists the profile as one
      // operation. A separate probe here could set ready before saving,
      // causing that effect to bail out and leave the UI checking forever.
      if (!res.running) setReady(false)
    } catch {
      /* ignore */
    }
  }

  // The tunnel can open a few seconds before /v1/models answers. We do not activate an unverified
  // configuration and do not force the user to click again: the probe goes on until the endpoint
  // is really usable, then saves the valid destination in one go.
  const localUrl = `http://127.0.0.1:${state.local_port || 8888}/v1`
  const probingTunnel = Boolean(state.running && !ready)
  const probeQuery = useQuery({
    queryKey: queryKeys.vastTunnelProbe(localUrl, servedName, adapter),
    enabled: probingTunnel,
    queryFn: ({ signal }) =>
      // Adapter and provider let the backend probe where the recipe really
      // serves: TeleOCR runs only its native sidecar, with nothing on /v1.
      // Saving the provider keeps the profile on the tunnel's sidecar too,
      // instead of re-deriving "local" from the 127.0.0.1 URL.
      testInferenceConnection(
        {
          url: localUrl,
          model: servedName,
          adapterId: adapter,
          provider: 'vast',
        },
        signal,
      ),
    refetchInterval: (q) => (probingTunnel && !q.state.data?.ok ? 5000 : false),
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    if (!probingTunnel || !probeQuery.data?.ok) return
    let stopped = false
    void (async () => {
      try {
        await saveInferenceToBackend({
          enabled: true,
          url: localUrl,
          model: servedName,
          adapterId: adapter,
          provider: 'vast',
        })
        if (!stopped) {
          setReady(true)
          notify(t('cloud.control.endpointReady', { url: localUrl }))
          void queryClient.invalidateQueries({ queryKey: queryKeys.inference })
        }
      } catch {
        /* the tunnel stays open and the next round retries */
      }
    })()
    return () => {
      stopped = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [probingTunnel, probeQuery.data?.ok, localUrl, servedName, adapter, queryClient])

  // The overrides serve "Connect": the React state is not updated yet when the connection starts
  // right after choosing the instance.
  const start = async (hostOverride?: string, portOverride?: number) => {
    const host = (hostOverride ?? sshHost).trim()
    const port = portOverride ?? parseInt(sshPort.trim(), 10)
    if (!host || !Number.isFinite(port)) {
      notify(t('cloud.control.missingHostPort'))
      return
    }
    setTunnelBusy(true)
    notify(null)
    try {
      const res = await apiPost<TunnelState>('/system/cloud/tunnel/start', {
        host,
        port,
        user: sshUser.trim() || 'root',
        // Zero = a free local port chosen by the backend. Port 8888 is often already taken by
        // local inference: it is not a cloud error.
        local_port: 0,
        remote_port: 8888,
        adapter_id: adapter,
      })
      setState(res)
      const localUrl = `http://127.0.0.1:${res.local_port || 8888}/v1`
      notify(t('cloud.control.endpointVerifying', { url: localUrl }))
      // The probe and the save go through the readiness effect above: a single writer avoids
      // double activations when React renders right after setState.
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setTunnelBusy(false)
    }
  }

  const stop = async () => {
    setTunnelBusy(true)
    try {
      await apiPost('/system/cloud/tunnel/stop', {})
      setState({ running: false })
      notify(t('cloud.control.stopped'))
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setTunnelBusy(false)
    }
  }

  useEffect(() => {
    void refresh()
  }, [])

  return {
    state,
    busy,
    setTunnelBusy,
    /** The endpoint behind the tunnel answers and is the active configuration. */
    ready,
    sshHost,
    setSshHost,
    sshPort,
    setSshPort,
    sshUser,
    setSshUser,
    servedName,
    setServedName,
    start,
    stop,
  }
}

export type VastTunnelState = ReturnType<typeof useVastTunnel>
