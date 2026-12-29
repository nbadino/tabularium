import { useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { useI18n } from '../../../i18n'
import { apiPost } from '../../../lib/api'
import { describeError } from '../../../lib/errors'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../../lib/queries'
import { useConfirm } from '../../confirm'
import type { RentedInstance } from '../types'
import { resolveSshEndpoint } from './endpoint'
import type { Feedback } from './feedback'
import { readVastJob } from './job'
import type { VastAccountState } from './useVastAccount'
import type { VastTunnelState } from './useVastTunnel'

interface Options extends Feedback {
  account: VastAccountState
  tunnel: VastTunnelState
}

/** Step 2: the account's instances, the one being worked on and how to reach it. */
export function useVastInstances({ account, tunnel, notify, reportError, setBusy }: Options) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const [items, setItems] = useState<RentedInstance[]>([])
  // "Not queried yet" is not "no instance": without telling them apart the UI states things about
  // the account it has not verified.
  const [loaded, setLoaded] = useState(false)
  /** Instance the guided path works on (with several instances in the account). */
  const [selectedId, setSelectedId] = useState<string | null>(
    () => readVastJob()?.instanceId ?? null,
  )
  const [waitingId, setWaitingId] = useState<number | string | null>(null)
  // Override of the SSH endpoint: when Vast.ai does not publish `public_ipaddr` the only place
  // where the direct address exists is the provider's console. The port, instead, comes from the
  // API, so it is prefilled.
  const [directHost, setDirectHost] = useState('')
  const [directPort, setDirectPort] = useState('')
  const [directChecking, setDirectChecking] = useState(false)

  /** Endpoint to work on: the override wins, otherwise the API's. */
  const endpointOf = (inst: RentedInstance) => resolveSshEndpoint(inst, directHost, directPort)

  // An instance that is on and that Vast.ai publishes only through the forwarder: it is the
  // scenario in which the key may be refused and the override becomes the only way.
  const needsDirect = items.some((inst) => inst.is_running && inst.ssh_via === 'proxy')

  /**
   * Prefill the override with the mapping of port 22 published by the API.
   *
   * When `public_ipaddr` is missing the direct port is there anyway: the user only has to paste
   * the host, which is the only half that cannot be obtained. It never overwrites what they have
   * already written.
   */
  const prefillDirectEndpoint = (items: RentedInstance[]) => {
    const candidate = items.find((inst) => inst.is_running && inst.ssh_direct_port)
    if (!candidate) return
    setDirectPort((current) => current.trim() || String(candidate.ssh_direct_port))
    if (candidate.ssh_direct_host) {
      setDirectHost((current) => current.trim() || String(candidate.ssh_direct_host))
    }
  }

  const load = async (quiet = false) => {
    const credential = account.getCredential()
    if (!credential) {
      if (!quiet) notify(t('cloud.control.missingKey'))
      return
    }
    if (!quiet) {
      setBusy(true)
      notify(null)
    }
    try {
      const res = await apiPost<{ items: RentedInstance[] }>(
        '/system/cloud/vast/instances',
        credential,
      )
      setItems(res.items)
      setLoaded(true)
      prefillDirectEndpoint(res.items)
      if (!quiet) {
        notify(
          res.items.length === 0
            ? t('cloud.control.noneFound')
            : t('cloud.control.found', { count: res.items.length }),
        )
      }
    } catch (e) {
      if (!quiet) {
        if (reportError) reportError(e)
        else notify(describeError(e).messaggio)
      }
    } finally {
      if (!quiet) setBusy(false)
    }
  }

  useEffect(() => {
    if (!account.credentialReady) return
    void load(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.credentialReady])

  const [instancesPollStart] = useState(() => Date.now())

  // After the rental the instance takes minutes to turn on: it is polled until Vast.ai publishes
  // the SSH host and port (`ssh_ready`).
  const waitingQuery = useQuery({
    queryKey: queryKeys.vastInstanceWait(waitingId ?? ''),
    enabled: waitingId !== null && account.credentialReady,
    queryFn: async ({ signal }) => {
      const credential = account.getCredential()
      if (!credential) return null
      return apiPost<RentedInstance & { ssh_ready: boolean }>(
        '/system/cloud/vast/instance',
        { ...credential, instance_id: waitingId },
        { signal },
      )
    },
    refetchInterval: (q) => (waitingId !== null && !q.state.data?.ssh_ready ? 8000 : false),
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    const inst = waitingQuery.data
    if (!inst || waitingId === null) return
    setItems((prev) =>
      prev.some((item) => String(item.id) === String(inst.id))
        ? prev.map((item) => (String(item.id) === String(inst.id) ? { ...item, ...inst } : item))
        : [...prev, inst],
    )
    if (inst.start_failed) {
      // The row of the instance says why and what to do: no longer "starting".
      setWaitingId(null)
      notify(null)
    } else if (inst.ssh_ready) {
      setWaitingId(null)
      notify(
        t('cloud.control.instanceReady', {
          id: String(inst.id),
          host: String(inst.ssh_host),
          port: String(inst.ssh_port),
        }),
      )
    } else {
      notify(t('cloud.control.waitingInstance', { id: String(inst.id), status: inst.status }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [waitingQuery.data, waitingQuery.dataUpdatedAt])

  // A freshly rented instance goes through `loading`/`unknown` before being `running`: the list
  // refreshes by itself until one is ready, otherwise the user is left pressing "Load instances".
  const starting = items.some((inst) => !inst.is_running)

  const startingPollQuery = useQuery({
    queryKey: queryKeys.vastInstancesPoll,
    enabled: starting && account.credentialReady,
    queryFn: async ({ signal }) => {
      const credential = account.getCredential()
      if (!credential) return null
      const res = await apiPost<{ items: RentedInstance[] }>(
        '/system/cloud/vast/instances',
        credential,
        { signal },
      )
      return res.items
    },
    initialData: null,
    initialDataUpdatedAt: instancesPollStart,
    refetchInterval: starting ? 10000 : false,
    ...POLLING_QUERY_DEFAULTS,
    staleTime: 10000,
  })

  useEffect(() => {
    if (!startingPollQuery.data) return
    setItems(startingPollQuery.data)
    setLoaded(true)
    prefillDirectEndpoint(startingPollQuery.data)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [startingPollQuery.data, startingPollQuery.dataUpdatedAt])

  const control = async (instanceId: number | string, action: 'start' | 'stop' | 'delete') => {
    if (action === 'delete') {
      const ok = await confirm({
        title: t('cloud.control.deleteResourceTitle'),
        message: t('cloud.control.deleteResourceConfirm', { id: String(instanceId) }),
        acceptLabel: t('cloud.control.deleteResourceTitle'),
      })
      if (!ok) return
    }
    const credential = account.getCredential()
    if (!credential) {
      notify(t('cloud.control.missingKey'))
      return
    }
    setBusy(true)
    try {
      await apiPost('/system/cloud/vast/control', {
        ...credential,
        instance_id: instanceId,
        action,
      })
      notify(
        t('cloud.control.commandSent', {
          action:
            action === 'start'
              ? t('cloud.control.actionStart')
              : action === 'stop'
                ? t('cloud.control.actionPause')
                : t('cloud.control.actionDelete'),
        }),
      )
      await load()
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setBusy(false)
    }
  }

  /** Try the endpoint before spending a preparation (or a rental) on it. */
  const checkDirect = async () => {
    const host = directHost.trim()
    const port = parseInt(directPort.trim(), 10)
    if (!host || !Number.isFinite(port) || port <= 0) {
      notify(t('cloud.control.missingHostPort'))
      return
    }
    setDirectChecking(true)
    try {
      // The host key must be pinned first: without it, the preflight would fail on the
      // verification instead of saying something about the access.
      await apiPost('/system/cloud/vast/hostkey', { host, port })
      const res = await apiPost<{ ok: boolean; reason: string; message?: string }>(
        '/system/cloud/vast/ssh-check',
        { host, port, user: tunnel.sshUser.trim() || 'root', attempts: 2 },
      )
      notify(
        res.ok
          ? t('cloud.control.sshCheckOk', { host, port: String(port) })
          : res.message || t('cloud.control.sshCheckFailed', { host, port: String(port) }),
      )
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setDirectChecking(false)
    }
  }

  const selected =
    items.find((inst) => String(inst.id) === selectedId) ??
    items.find((inst) => tunnel.state.running && endpointOf(inst)?.host === tunnel.state.host) ??
    items.find((inst) => inst.is_running) ??
    items[0] ??
    null

  const selectedEndpoint = selected?.is_running ? endpointOf(selected) : null

  return {
    items,
    loaded,
    selected,
    selectedEndpoint,
    setSelectedId,
    waitingId,
    setWaitingId,
    endpointOf,
    needsDirect,
    directHost,
    setDirectHost,
    directPort,
    setDirectPort,
    directChecking,
    checkDirect,
    load,
    control,
  }
}

export type VastInstancesState = ReturnType<typeof useVastInstances>
