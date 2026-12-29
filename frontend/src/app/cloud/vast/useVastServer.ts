import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { useI18n } from '../../../i18n'
import { apiPost } from '../../../lib/api'
import { describeError } from '../../../lib/errors'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../../lib/queries'
import type { RentedInstance } from '../types'
import type { Feedback } from './feedback'
import { readVastJob, writeVastJob } from './job'
import type { VastModel, VastSetupLog } from './types'
import type { VastAccountState } from './useVastAccount'
import type { VastInstancesState } from './useVastInstances'
import type { VastTunnelState } from './useVastTunnel'

interface Options extends Feedback {
  account: VastAccountState
  gpus: VastInstancesState
  tunnel: VastTunnelState
  /** Model chosen in the hub, whose state is looked for on the GPU. */
  wantedAdapter: string
  /** A checkpoint of the user's own, to be uploaded instead of downloaded. */
  customCheckpoint: boolean
  /** Model the server is prepared with: the chosen one, or the default when no recipe serves it. */
  adapter: string
  adapterId: string
  recipe: VastModel | undefined
  monkeyRef: string
  resolveMonkeyRef: () => Promise<string>
}

const DEFAULT_IDLE_MINUTES = 30

/** Step 3: prepare the chosen instance and follow what happens on it, also after a refresh. */
export function useVastServer({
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
  notify,
  reportError,
  setBusy,
}: Options) {
  const { t } = useI18n()
  const [target, setTarget] = useState<{ host: string; port: number } | null>(null)
  const [log, setLog] = useState<string[]>([])
  const [phase, setPhase] = useState<string>('')
  /** Instance whose server state has already been read: one probe per instance. */
  const [probedId, setProbedId] = useState<string | null>(null)
  const [probing, setProbing] = useState(false)
  /** Minutes chosen for the automatic pause (0: never), and what the instance answers. */
  const [idleMinutes, setIdleMinutes] = useState(DEFAULT_IDLE_MINUTES)
  const [idleStop, setIdleStop] = useState<'unknown' | 'on' | 'off'>('unknown')
  /** Another model found on the GPU (the remote log is one per instance). */
  const [otherModel, setOtherModel] = useState<{
    adapterId: string
    state: 'ready' | 'failed' | 'preparing'
  } | null>(null)

  /** Pin of the host key: idempotent, required before every use of SSH. */
  const pinHostKey = async (endpoint: { host: string; port: number }) => {
    const pin = await apiPost<{ host: string; port: number; key_types: string[] }>(
      '/system/cloud/vast/hostkey',
      { host: endpoint.host, port: endpoint.port },
    )
    notify(
      t('cloud.control.hostKeyPinned', {
        host: pin.host,
        port: String(pin.port),
        types: pin.key_types.join(', '),
      }),
    )
  }

  /** The instance watches itself: it pauses also when this computer is closed. */
  const applyIdleStop = async (endpoint: { host: string; port: number }, minutes: number) => {
    const res = await apiPost<{ idle_stop_minutes: number | null }>(
      '/system/cloud/vast/idle-stop',
      { host: endpoint.host, port: endpoint.port, minutes },
    )
    setIdleStop(res.idle_stop_minutes ? 'on' : 'off')
  }

  /** A new choice: applied at once on a GPU already prepared, with the preparation otherwise. */
  const chooseIdleMinutes = async (minutes: number) => {
    const endpoint = gpus.selectedEndpoint
    if (!endpoint || (phase !== 'ready' && !tunnel.ready)) {
      setIdleMinutes(minutes)
      return
    }
    setBusy(true)
    try {
      await applyIdleStop(endpoint, minutes)
      setIdleMinutes(minutes)
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setBusy(false)
    }
  }

  // The remote setup lasts minutes: the log is followed until vLLM is listening, then the tunnel
  // starts by itself. No command to copy by hand.
  const consecutiveFailuresRef = useRef(0)
  useEffect(() => {
    consecutiveFailuresRef.current = 0
  }, [target])

  const logQuery = useQuery({
    queryKey: queryKeys.vastProvisionLog(target?.host ?? '', target?.port ?? 0),
    enabled: Boolean(target),
    queryFn: ({ signal }) =>
      apiPost<VastSetupLog>(
        '/system/cloud/vast/provision/log',
        { host: target!.host, port: target!.port, lines: 60 },
        { signal },
      ),
    refetchInterval: target ? 10000 : false,
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    const res = logQuery.data
    if (!res || !target) return
    consecutiveFailuresRef.current = 0
    setLog(res.lines)
    setPhase(res.phase)
    setIdleStop(res.idle_stop_minutes ? 'on' : 'off')
    if (res.idle_stop_minutes) setIdleMinutes(res.idle_stop_minutes)
    if (!res.present) {
      // A running instance does not imply that Tabularium has already started the
      // provisioning. Without this reset the target hung on "not prepared" and the button
      // stayed grey forever.
      setTarget(null)
      setPhase('absent')
      writeVastJob(null)
      return
    }
    if (res.failed) {
      setPhase('failed')
      // The script is dead: continuing to query it changes nothing and would hide the error
      // behind a bar that spins forever.
      setTarget(null)
      writeVastJob(null)
      notify(t('cloud.control.provisionFailed', { error: res.error }))
      return
    }
    if (res.ready) {
      const finishedTarget = target
      setTarget(null)
      setPhase('ready')
      notify(t('cloud.control.provisionReady'))
      void tunnel.start(finishedTarget.host, finishedTarget.port)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logQuery.data, logQuery.dataUpdatedAt])

  useEffect(() => {
    if (!logQuery.error || !target) return
    // A single SSH gap during the start is normal. Three in a row, instead, deserve to be
    // visible: the polling continues, so "Retry" is implicit and the machine's return
    // recovers without another click.
    consecutiveFailuresRef.current += 1
    if (consecutiveFailuresRef.current >= 3) {
      if (reportError) reportError(logQuery.error)
      else notify(describeError(logQuery.error).messaggio)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logQuery.error, logQuery.errorUpdatedAt])

  // Resume after a refresh: when a preparation was in progress it is followed again, and when the
  // server is ready the tunnel starts by itself as if the page had never been closed.
  useEffect(() => {
    const job = readVastJob()
    if (!job) return
    // Work left halfway for another model is not resumed here: the log probe tells about it, as
    // "there is another model on the GPU".
    if (job.adapterId && job.adapterId !== wantedAdapter) return
    if (job.servedName) tunnel.setServedName(job.servedName)
    gpus.setSelectedId(job.instanceId)
    tunnel.setSshHost(job.host)
    tunnel.setSshPort(String(job.port))
    setTarget({ host: job.host, port: job.port })
    notify(t('cloud.control.vastGuide.resumed', { id: job.instanceId }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // A remembered setup is only a hint: once the account's instances are known,
  // one whose instance is gone (destroyed, paused) is forgotten, and one whose
  // instance moved to another SSH endpoint follows it. Otherwise the wizard kept
  // reading the log of a destroyed GPU and said "starting setup" forever, while
  // the new instance was never prepared.
  useEffect(() => {
    if (!gpus.loaded) return
    const job = readVastJob()
    if (!job) return
    const inst = gpus.items.find((item) => String(item.id) === job.instanceId)
    const endpoint = inst?.is_running ? gpus.endpointOf(inst) : null
    const followed = target?.host === job.host && target?.port === job.port
    if (!endpoint) {
      writeVastJob(null)
      if (followed) {
        setTarget(null)
        setPhase('absent')
        notify(null)
      }
      return
    }
    if (endpoint.host !== job.host || endpoint.port !== job.port) {
      writeVastJob({ ...job, host: endpoint.host, port: endpoint.port })
      if (followed) setTarget({ host: endpoint.host, port: endpoint.port })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpus.loaded, gpus.items])

  // The work is finished when the endpoint answers: from then on the true state is the active
  // profile, not a reminder in the browser.
  useEffect(() => {
    if (tunnel.ready) writeVastJob(null)
  }, [tunnel.ready])

  // The served name follows the recipe of the chosen model, as long as no preparation in progress
  // has already fixed one.
  useEffect(() => {
    if (target || readVastJob()) return
    if (recipe?.served_model_name) tunnel.setServedName(recipe.served_model_name)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recipe?.served_model_name])

  // A single read of the remote log per instance: it says whether the server is already ready,
  // whether it is being prepared (and then it is followed again) or whether it was never touched.
  // It is what makes the state true after a refresh even without a reminder in the browser
  // (another tab, another computer).
  useEffect(() => {
    if (!gpus.selected || !gpus.selectedEndpoint || target) return
    const id = String(gpus.selected.id)
    if (probedId === id) return
    setProbedId(id)
    setProbing(true)
    void (async () => {
      try {
        await apiPost('/system/cloud/vast/hostkey', gpus.selectedEndpoint)
        const res = await apiPost<VastSetupLog>('/system/cloud/vast/provision/log', {
          ...gpus.selectedEndpoint,
          lines: 60,
        })
        setLog(res.lines)
        if (res.present) {
          setIdleStop(res.idle_stop_minutes ? 'on' : 'off')
          setIdleMinutes(res.idle_stop_minutes ?? (res.ready ? 0 : DEFAULT_IDLE_MINUTES))
        }
        if (
          res.present &&
          res.adapter_id &&
          res.adapter_id !== wantedAdapter &&
          !customCheckpoint
        ) {
          // The state belongs to another model: for the chosen one the GPU is still to be
          // prepared, and preparing it replaces the other.
          setOtherModel({
            adapterId: res.adapter_id,
            state: res.ready ? 'ready' : res.failed ? 'failed' : 'preparing',
          })
          setPhase('absent')
        } else if (!res.present) setPhase('absent')
        else if (res.ready) setPhase('ready')
        else if (res.failed) {
          setPhase('failed')
          notify(t('cloud.control.provisionFailed', { error: res.error }))
        } else {
          setPhase(res.phase || 'starting')
          setTarget(gpus.selectedEndpoint)
        }
      } catch {
        // SSH not reachable yet: the state stays "to be verified" and the preparation button
        // stays available.
        setPhase('')
      } finally {
        setProbing(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gpus.selected?.id, gpus.selectedEndpoint?.host, gpus.selectedEndpoint?.port, target])

  /** Prepare the GPU: script delivered over SSH from the local checkout. */
  const provision = async (inst: RentedInstance) => {
    const endpoint = gpus.endpointOf(inst)
    if (!endpoint) {
      notify(t('cloud.control.noSsh'))
      return
    }
    setBusy(true)
    try {
      const credential = account.getCredential()
      if (!credential) {
        notify(t('cloud.control.missingKey'))
        return
      }
      const ref = await resolveMonkeyRef()
      if (!ref) return
      notify(t('cloud.control.attachingKey'))
      // The keys registered on the account are inherited by new instances, not necessarily by
      // those that already exist. Attaching it here makes "Prepare and connect" really
      // self-sufficient in both cases.
      await apiPost('/system/cloud/vast/ssh-key', { ...credential, instance_id: inst.id })
      await account.refreshSshKey()
      await pinHostKey(endpoint)
      await applyIdleStop(endpoint, idleMinutes)
      const res = await apiPost<{ served_model_name: string; already_ready?: boolean }>(
        '/system/cloud/vast/provision',
        {
          host: endpoint.host,
          port: endpoint.port,
          monkeyocr_ref: ref,
          adapter_id: adapter,
          // Empty = the recipe's official checkpoint.
          model: '',
          remote_port: 8888,
        },
      )
      tunnel.setServedName(res.served_model_name)
      tunnel.setSshHost(endpoint.host)
      tunnel.setSshPort(String(endpoint.port))
      setLog([])
      setOtherModel(null)
      gpus.setSelectedId(String(inst.id))
      setTarget({ host: endpoint.host, port: endpoint.port })
      writeVastJob({
        instanceId: String(inst.id),
        host: endpoint.host,
        port: endpoint.port,
        servedName: res.served_model_name,
        adapterId: adapter,
      })
      if (res.already_ready) {
        // The remote server is already ready: no need to wait for the setup log; we open only the
        // tunnel at once and then the probe will show the confirmation.
        notify(t('cloud.control.serverAlreadyReady'))
        await tunnel.start(endpoint.host, endpoint.port)
      } else {
        notify(t('cloud.control.provisionStarted'))
      }
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setBusy(false)
    }
  }

  const publish = async (inst: RentedInstance) => {
    if (!customCheckpoint) return
    const endpoint = gpus.endpointOf(inst)
    if (!endpoint) {
      notify(t('cloud.control.noSsh'))
      return
    }
    const credential = account.getCredential()
    if (!credential) {
      notify(t('cloud.control.missingKey'))
      return
    }
    setBusy(true)
    try {
      await applyIdleStop(endpoint, idleMinutes)
      notify(t('cloud.control.checkpointUploading'))
      const res = await apiPost<{ served_model_name: string }>(
        '/system/cloud/vast/publish-checkpoint',
        {
          ...credential,
          host: endpoint.host,
          port: endpoint.port,
          adapter_id: adapterId,
          // The backend requires the ref only when the base model uses the MonkeyOCRv2 recipe. For
          // the other runtimes the checkpoint must not depend on an extra GitHub call.
          monkeyocr_ref: monkeyRef.trim(),
          remote_port: 8888,
        },
      )
      tunnel.setServedName(res.served_model_name)
      notify(t('cloud.control.checkpointUploaded'))
      await tunnel.start(endpoint.host, endpoint.port)
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setBusy(false)
    }
  }

  const connect = async (inst: RentedInstance) => {
    const endpoint = gpus.endpointOf(inst)
    if (!endpoint) {
      notify(t('cloud.control.noSsh'))
      return
    }
    tunnel.setSshHost(endpoint.host)
    tunnel.setSshPort(String(endpoint.port))
    // The host key must be pinned before the tunnel: the backend uses StrictHostKeyChecking=yes
    // and without pinning the connection would fail.
    tunnel.setTunnelBusy(true)
    try {
      await pinHostKey(endpoint)
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
      return
    } finally {
      tunnel.setTunnelBusy(false)
    }
    await tunnel.start(endpoint.host, endpoint.port)
  }

  /** Work on another instance: what was read about the previous one no longer holds. */
  const select = (inst: RentedInstance) => {
    if (String(inst.id) === String(gpus.selected?.id)) return
    gpus.setSelectedId(String(inst.id))
    setPhase('')
    setLog([])
    setOtherModel(null)
    setIdleStop('unknown')
    setIdleMinutes(DEFAULT_IDLE_MINUTES)
  }

  return {
    target,
    log,
    phase,
    probing,
    otherModel,
    customCheckpoint,
    idleMinutes,
    idleStop,
    chooseIdleMinutes,
    select,
    provision,
    publish,
    connect,
  }
}

export type VastServerState = ReturnType<typeof useVastServer>
