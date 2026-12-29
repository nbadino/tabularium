import { useEffect, useState } from 'react'
import { useI18n } from '../../../i18n'
import { apiPost } from '../../../lib/api'
import { describeError } from '../../../lib/errors'
import { useConfirm } from '../../confirm'
import type { Feedback } from './feedback'
import { vastRequirements } from './requirements'
import type { VastModel, VastOffer, VastOffers } from './types'
import type { VastAccountState } from './useVastAccount'
import type { VastInstancesState } from './useVastInstances'

interface Options extends Feedback {
  account: VastAccountState
  gpus: VastInstancesState
  /** Recipe of the chosen model: until it has loaded, nothing can be searched. */
  recipe: VastModel | undefined
  /** Model the recipe is looked up for. */
  wantedAdapter: string
  /** Model the machine is rented for: it decides the container's image. */
  adapter: string
}

/** Offers that can serve the chosen model, and the rental of one of them. */
export function useVastOffers({
  account,
  gpus,
  recipe,
  wantedAdapter,
  adapter,
  notify,
  reportError,
  setBusy,
}: Options) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const needs = vastRequirements(recipe)
  const [found, setFound] = useState<VastOffers | null>(null)
  const [gpu, setGpu] = useState('')
  const [maxPrice, setMaxPrice] = useState('')
  const [diskGb, setDiskGb] = useState('80')
  const [vram, setVram] = useState('24')
  const [net, setNet] = useState('')
  // The pinned vLLM recipes require the CUDA 12.9 driver; the filter is realigned automatically
  // to the model when the selection changes.
  const [cuda, setCuda] = useState('12.9')
  const [verified, setVerified] = useState(true)
  const [datacenter, setDatacenter] = useState(false)

  useEffect(() => {
    setDiskGb(String(needs.diskGb))
  }, [needs.diskGb])

  useEffect(() => {
    setVram(String(needs.vramGb))
  }, [needs.vramGb])

  useEffect(() => {
    setCuda(String(needs.cuda))
  }, [needs.cuda])

  const search = async () => {
    const credential = account.getCredential()
    if (!credential) {
      notify(t('cloud.control.missingKey'))
      return
    }
    // Without the model's recipe the filter would fall back to guesses (it once
    // let an sm_7.5 GPU through for a model that needs sm_8.0): wait for it.
    if (!recipe) {
      notify(t('cloud.control.recipeLoading'))
      return
    }
    setBusy(true)
    notify(null)
    try {
      const res = await apiPost<VastOffers>('/system/cloud/vast/offers', {
        ...credential,
        adapter_id: adapter,
        gpu_name: gpu.trim(),
        max_dph: maxPrice ? Number(maxPrice) : null,
        disk_gb: Math.max(Number(diskGb) || 40, needs.diskGb),
        min_gpu_ram_gb: vram ? Math.max(Number(vram), needs.vramGb) : needs.vramGb,
        min_cpu_ram_gb: needs.hostRamGb,
        min_compute_capability: recipe.min_compute_capability ?? null,
        min_inet_down: net ? Number(net) : null,
        min_cuda: cuda ? Math.max(Number(cuda), needs.cuda) : needs.cuda,
        verified_only: verified,
        datacenter_only: datacenter,
        num_gpus: 1,
        min_reliability: 0.95,
        instance_type: 'on-demand',
      })
      setFound(res)
      notify(
        res.items.length
          ? t('cloud.control.offersFound', { count: res.items.length })
          : t(datacenter ? 'cloud.control.noDatacenterOffers' : 'cloud.control.noOffers'),
      )
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setBusy(false)
    }
  }

  const rent = async (offer: VastOffer) => {
    const credential = account.getCredential()
    if (!credential) {
      notify(t('cloud.control.missingKey'))
      return
    }
    const hourly =
      offer.dph_total == null ? t('cloud.control.priceUnknown') : `$${offer.dph_total.toFixed(3)}/h`
    const price =
      offer.session_cost == null || !found
        ? hourly
        : `${hourly} (${t('cloud.control.sessionCost', {
            cost: offer.session_cost.toFixed(2),
            hours: found.session_hours,
          })})`
    const rentOk = await confirm({
      title: t('cloud.control.rentTitle'),
      message: t('cloud.control.rentConfirm', {
        gpu: `${offer.num_gpus}× ${offer.gpu_name || 'GPU'}`,
        price,
      }),
      acceptLabel: t('cloud.control.rentTitle'),
    })
    if (!rentOk) return
    setBusy(true)
    notify(null)
    try {
      const res = await apiPost<{ contract_id: number | null }>('/system/cloud/vast/rent', {
        ...credential,
        offer_id: offer.id,
        disk_gb: Math.max(Number(diskGb) || 40, needs.diskGb),
        // The container's image is fixed at the rental: the chosen model determines it when it
        // demands one of its own.
        adapter_id: adapter,
        dph_total: offer.dph_total,
        // The host's maximum CUDA is known from the offer: the backend chooses the right image
        // before the rental, instead of making up for it afterwards.
        cuda_max_good: offer.cuda_max_good ?? null,
        // The server checks the offer against the model's requirements before renting.
        compute_cap: offer.compute_cap ?? null,
        location: offer.location ?? null,
        // An arm64 host (GB10, GH200) cannot run Tabularium's amd64 images.
        cpu_arch: offer.cpu_arch ?? null,
        gpu_name: offer.gpu_name ?? null,
        // The server refuses a community host when only datacenter was asked.
        hosting_type: offer.hosting_type ?? null,
        datacenter_only: datacenter,
        // The instance is born bare: we prepare it over SSH right afterwards, with this
        // checkout's script (no onstart hook from GitHub).
        prepare_server: false,
        port: 8888,
      })
      setFound(null)
      notify(t('cloud.control.rentStarted'))
      if (res.contract_id != null) {
        gpus.setWaitingId(res.contract_id)
        gpus.setSelectedId(String(res.contract_id))
      }
      await gpus.load()
    } catch (e) {
      if (reportError) reportError(e)
      else notify(describeError(e).messaggio)
    } finally {
      setBusy(false)
    }
  }

  return {
    found,
    needs,
    recipe,
    wantedAdapter,
    gpu,
    setGpu,
    maxPrice,
    setMaxPrice,
    diskGb,
    setDiskGb,
    vram,
    setVram,
    net,
    setNet,
    cuda,
    setCuda,
    verified,
    setVerified,
    datacenter,
    setDatacenter,
    search,
    rent,
  }
}

export type VastOffersState = ReturnType<typeof useVastOffers>
