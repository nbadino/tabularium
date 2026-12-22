import { useEffect, useState } from 'react'
import { Link } from 'react-router'
import { apiDelete, apiGet, apiPost } from '../lib/api'
import { useI18n } from '../i18n'
import { IconCopy } from './icons'
import { Badge, Collapsible, Field, Modal, Module, Notice, Progress } from './ui'
import { useConfirm } from './confirm'
import { saveInferenceToBackend, testInferenceConnection, useInference } from './inference'
import { ChecklistItem, type ChecklistState } from './models/Checklist'
import { DEFAULT_MODEL_ID } from '../lib/constants'

interface CloudControlModalProps {
  open: boolean
  onClose: () => void
  /**
   * Tab to open when the opening comes from a choice made outside (e.g. "Deploy on Vast" from the
   * model library): it wins over the guess deduced from the active URL.
   */
  focusProvider?: Provider | null
  /** Adapter chosen in the library: preselects the model to deploy in the given provider's tab. */
  focusAdapterId?: string | null
  /**
   * Displayed name of the chosen model: it serves to declare the intent in the guided deploy
   * strip (the adapter alone does not speak to the user).
   */
  focusModelLabel?: string | null
  /**
   * Rendered in the page (the Models hub's "Configure" step) instead of in a modal: no frame and
   * no "in use now" row, which the hub already shows.
   */
  inline?: boolean
  /**
   * Show only this provider's section: in the guided path the destination is already decided and
   * the other three would be noise.
   */
  onlyProvider?: Provider | null
}

/**
 * Inline, the provider's section is the only one visible: an accordion that can close on itself
 * makes no sense, so it becomes a fixed module, numbered like the "Configure" step of the hub it
 * lives in.
 */
function InlineSection({ tab, aux, children }: { tab: string; quiet?: boolean; aux?: React.ReactNode; defaultOpen?: boolean; children: React.ReactNode }) {
  return <Module tab={`3 · ${tab}`} aux={aux}>{children}</Module>
}

interface TunnelState {
  running: boolean
  host?: string | null
  port?: number | null
  local_port?: number
  native_local_port?: number | null
  pid?: number | null
  error?: string | null
}

/** A rented instance (Vast.ai or RunPod): the same shape for both providers. */
interface RentedInstance {
  id: number | string
  status: string
  gpu_name: string | null
  num_gpus: number
  dph_total: number | null
  ssh_host: string | null
  ssh_port: number | null
  // Vast.ai publishes two different ways to the same instance: the machine's IP ("Direct SSH
  // Connect") and the ssh*.vast.ai forwarder. The backend keeps them separate because they cannot
  // be combined and do not fail in the same way.
  ssh_direct_host?: string | null
  ssh_direct_port?: number | null
  ssh_proxy_host?: string | null
  ssh_proxy_port?: number | null
  ssh_via?: 'direct' | 'proxy' | 'unknown'
  is_running: boolean
  label: string
  cost_estimate?: { estimated_usd: number; hours: number; hourly_rate: number }
}

/** Preflight of the Vast.ai account: validates the key and shows the credit. */
interface VastAccount {
  id: number | null
  email: string | null
  balance: number
  balance_ok: boolean
}

/** SSH key dedicated to the cloud: the backend never exposes the private part. */
interface VastSshKey {
  exists: boolean
  fingerprint: string
  key_type: string
  public_key: string
  key_path: string
}

interface VastOffer {
  id: number
  gpu_name: string | null
  num_gpus: number
  /** VRAM per GPU, in MB as the provider exposes it. */
  gpu_ram: number | null
  cpu_ram?: number | null
  /** Vast encodes compute capability as 750 for sm_75. */
  compute_cap?: number | null
  dph_total: number | null
  reliability: number | null
  location: string | null
  verified?: boolean | null
  disk_space?: number | null
  inet_down?: number | null
  cuda_max_good?: number | null
  /** Host CPU architecture as Vast reports it ("amd64", "arm64"). */
  cpu_arch?: string | null
  /** Vast's `hosting_type`: 1 for a datacenter (Secure Cloud) host, 0 for community. */
  hosting_type?: number | null
  datacenter?: boolean
}

interface ModalStatus {
  cli: boolean
  token: boolean
  templates: { id: string; label: string }[]
  template: string
  endpoint: string | null
  task: { kind: string; done: boolean; ok: boolean | null; log: string[] } | null
}

type Provider = 'vast' | 'runpod' | 'modal' | 'manual'

/** Name of the Vast credential in the backend's vault: the key never comes back to the browser. */
const VAST_SECRET = 'vast_api_key'

/**
 * Model that can be served on a rented GPU, with the official recipe that governs it
 * (`backend/app/services/serve_recipes.py`): framework, vLLM version and flags that determine the
 * accuracy. `supported: false` = it requires a dedicated Docker image, so it goes through the
 * Modal templates.
 */
interface VastModel {
  adapter_id: string
  hf_repo: string
  served_model_name: string
  runtime: string
  supported: boolean
  /**
   * The architecture lives in a dedicated image: the instance must be rented with it, which makes
   * the choice of the model a step *before* the rental.
   */
  needs_own_image: boolean
  docker_image: string
  /** Free space to have in the container before provisioning. */
  min_free_disk_gb: number
  /** Minimum free VRAM recommended by the model's preset. */
  min_free_vram_gb: number
  min_free_ram_gb?: number
  min_compute_capability?: number
  min_cuda_driver?: number
}

/**
 * Vast.ai preparation in progress, surviving a reload.
 *
 * The setup script runs on the GPU and does not stop when the page is closed: without this
 * reminder the UI, once reopened, no longer knew what it was following and showed "not prepared"
 * while the server was being installed. It contains no secrets: only which instance, which SSH
 * endpoint and which served name to wait for.
 */
const VAST_JOB_KEY = 'tabularium.vast.job'
interface VastJob {
  instanceId: string
  host: string
  port: number
  servedName: string
  adapterId: string
}

export function readVastJob(): VastJob | null {
  try {
    const raw = localStorage.getItem(VAST_JOB_KEY)
    if (!raw) return null
    const job = JSON.parse(raw) as Partial<VastJob>
    if (!job.host || !job.port || !job.instanceId) return null
    return {
      instanceId: String(job.instanceId),
      host: String(job.host),
      port: Number(job.port),
      servedName: String(job.servedName || ''),
      adapterId: String(job.adapterId || ''),
    }
  } catch {
    return null
  }
}

export function writeVastJob(job: VastJob | null) {
  try {
    if (job) localStorage.setItem(VAST_JOB_KEY, JSON.stringify(job))
    else localStorage.removeItem(VAST_JOB_KEY)
  } catch {
    /* storage not available: resuming after a refresh goes through the log probe */
  }
}

const MODAL_TEMPLATE_KEY = 'tabularium.modal.template'
const MODAL_KEEP_WARM_KEY = 'tabularium.modal.keep_warm'

/** Reads a UI preference; storage may be unavailable (private mode, blocked site data). */
export function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

/** Which provider to open the panel on: the one the saved endpoint already points to. */
function guessProvider(url: string): Provider {
  if (url.includes('.modal.run')) return 'modal'
  if (url.includes('proxy.runpod.net') || url.includes('api.runpod.ai')) return 'runpod'
  if (url.includes('127.0.0.1') || url.includes('localhost')) return 'vast'
  return url ? 'manual' : 'vast'
}

/**
 * SSH endpoint to act on: the user's override wins over the API's.
 *
 * It serves the case in which Vast.ai publishes only the `ssh*.vast.ai` forwarder (which may
 * refuse the key) and keeps `public_ipaddr` at `null`: the direct address then exists only in the
 * provider's console. The override holds in full or not at all — the host of one way and the port
 * of the other describe no real destination.
 */
export function resolveSshEndpoint(
  inst: Pick<RentedInstance, 'ssh_host' | 'ssh_port'>,
  overrideHost: string,
  overridePort: string,
): { host: string; port: number } | null {
  const host = overrideHost.trim()
  const port = parseInt(overridePort.trim(), 10)
  if (host && Number.isFinite(port) && port > 0 && port < 65536) return { host, port }
  if (inst.ssh_host && inst.ssh_port) return { host: inst.ssh_host, port: inst.ssh_port }
  return null
}

/** Which Modal template is already in use: read from the app's name in the saved URL. */
export function guessModalTemplate(url: string): string {
  if (url.includes('paddleocr')) return 'paddleocr-vl'
  if (url.includes('mineru')) return 'mineru'
  if (url.includes('unlimited-ocr')) return 'unlimited-ocr'
  if (url.includes('dots-ocr')) return 'dots-ocr'
  if (url.includes('glm-ocr')) return 'glm-ocr'
  if (url.includes('deepseek-ocr')) return 'deepseek-ocr'
  if (url.includes('qwen3-vl')) return 'qwen3-vl'
  if (url.includes('teleocr')) return 'teleocr'
  return 'monkeyocrv2'
}

/** Served model + adapter to activate when a template's endpoint is used. */
export const MODAL_TEMPLATE_TARGET: Record<string, { model: string; adapterId: string }> = {
  monkeyocrv2: { model: 'MonkeyOCRv2', adapterId: DEFAULT_MODEL_ID },
  'paddleocr-vl': { model: 'PaddleOCR-VL-1.6', adapterId: 'paddleocr-vl' },
  mineru: { model: 'mineru2.5', adapterId: 'mineru2.5' },
  'unlimited-ocr': { model: 'Unlimited-OCR', adapterId: 'unlimited-ocr' },
  'dots-ocr': { model: 'dots-mocr', adapterId: 'dots-ocr' },
  'glm-ocr': { model: 'glm-ocr', adapterId: 'glm-ocr' },
  'deepseek-ocr': { model: 'deepseek-ocr-2', adapterId: 'deepseek-ocr' },
  'qwen3-vl': { model: 'qwen3-vl-8b', adapterId: 'qwen3-vl-8b' },
  teleocr: { model: 'StarDoc-AI/TeleOCR', adapterId: 'teleocr' },
}

/**
 * Inverse of `MODAL_TEMPLATE_TARGET`: from the choice made in the model library (adapter) to the
 * Modal template that serves it.
 */
const TEMPLATE_BY_ADAPTER: Record<string, string> = Object.fromEntries(
  Object.entries(MODAL_TEMPLATE_TARGET).map(([template, target]) => [target.adapterId, template]),
)

/**
 * Only the templates whose adapter has a verified OCR path (prompts/parsing, see
 * `supported_prefill_modes` in model_adapters.py) enable the whole-page prefill.
 * GLM-OCR/DeepSeek-OCR-2/Qwen3-VL can be deployed (see docs/guide/local-inference.md) but are not
 * yet integrated into the prefill: the GPU can still be turned on and tested through
 * playground/evaluation.
 */
export const PREFILL_MODAL_TEMPLATES = ['monkeyocrv2', 'paddleocr-vl', 'mineru', 'unlimited-ocr', 'dots-ocr']

/**
 * Static list: it mirrors `modal_manager.TEMPLATES` on the backend, it does not depend on the
 * first status round trip to appear in the UI.
 */
export const MODAL_TEMPLATES = [
  { id: 'monkeyocrv2', label: 'MonkeyOCRv2-Parsing' },
  { id: 'paddleocr-vl', label: 'PaddleOCR-VL-1.6' },
  { id: 'mineru', label: 'MinerU2.5' },
  { id: 'unlimited-ocr', label: 'Unlimited-OCR' },
  { id: 'dots-ocr', label: 'dots.mocr' },
  { id: 'glm-ocr', label: 'GLM-OCR' },
  { id: 'deepseek-ocr', label: 'DeepSeek-OCR-2' },
  { id: 'qwen3-vl', label: 'Qwen3-VL-8B' },
  { id: 'teleocr', label: 'TeleOCR' },
]

/**
 * Endpoint and model id of the OpenCode gateway for Gemini 4 Argon. They mirror
 * `backend/app/services/opencode_gateway.py`: they are a convenient prefill, not a truth — the
 * endpoint can still be edited by hand. The backend reads the key from opencode's store, so it is
 * not shown here.
 */
export const OPENCODE_ARGON_URL = 'https://opencode.ai/inference/go/google/v1beta'
export const OPENCODE_ARGON_MODEL = 'gemini-4-argon'

function copyToClipboard(text: string, onDone: () => void) {
  navigator.clipboard?.writeText(text).then(onDone).catch(() => {})
}

export function CloudControlModal({ open, onClose, focusProvider, focusAdapterId, focusModelLabel, inline = false, onlyProvider = null }: CloudControlModalProps) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const inf = useInference()
  // The explicit destination always wins: the guess from the URL holds only as a fallback when
  // the opening does not come from a choice of model.
  const initialProvider = focusProvider ?? guessProvider(inf.url)
  // Guided deploy: the opening comes from "Deploy on <provider>" and must declare itself, or the
  // panel cannot be told apart from a normal opening.
  const guided = Boolean(open && focusAdapterId && focusProvider && focusProvider !== 'manual')
  const publishingCheckpoint = Boolean(guided && focusProvider === 'modal' && focusAdapterId?.startsWith('custom-'))
  const FOCUS_PROVIDER_LABEL: Record<string, string> = {
    vast: 'Vast.ai',
    runpod: 'RunPod',
    modal: 'Modal',
  }

  // --- Vast.ai + tunnel SSH ---
  const [vastApiKey, setVastApiKey] = useState('')
  const [vastInstances, setVastInstances] = useState<RentedInstance[]>([])
  const [vastBusy, setVastBusy] = useState(false)
  const [vastNotice, setVastNotice] = useState<string | null>(null)
  const [vastOffers, setVastOffers] = useState<VastOffer[]>([])
  const [vastGpu, setVastGpu] = useState('')
  const [vastMaxDph, setVastMaxDph] = useState('')
  const [vastDiskGb, setVastDiskGb] = useState('80')
  const [vastVram, setVastVram] = useState('24')
  const [vastNet, setVastNet] = useState('')
  // The pinned vLLM recipes require the CUDA 12.9 driver; the filter is realigned automatically
  // to the model when the selection changes.
  const [vastCuda, setVastCuda] = useState('12.9')
  const [vastVerified, setVastVerified] = useState(true)
  const [vastDatacenter, setVastDatacenter] = useState(false)
  const [vastAccount, setVastAccount] = useState<VastAccount | null>(null)
  const [vastSshKey, setVastSshKey] = useState<VastSshKey | null>(null)
  const [vastWaitingId, setVastWaitingId] = useState<number | string | null>(null)
  const [vastProvisionTarget, setVastProvisionTarget] = useState<{ host: string; port: number } | null>(null)
  const [vastProvisionLog, setVastProvisionLog] = useState<string[]>([])
  const [vastPhase, setVastPhase] = useState<string>('')
  const [inferenceOk, setInferenceOk] = useState(false)
  const [vastKeySaved, setVastKeySaved] = useState(false)
  // "Not queried yet" is not "no instance": without telling them apart the UI states things about
  // the account it has not verified.
  const [vastLoaded, setVastLoaded] = useState(false)
  const [vastModels, setVastModels] = useState<VastModel[]>([])
  const [vastAdapter, setVastAdapter] = useState(DEFAULT_MODEL_ID)
  const [vastModelCustom, setVastModelCustom] = useState('')
  // The name to ask the endpoint for after a refresh: that of the work in progress, otherwise
  // that of the active Vast profile. The old fixed default (`MonkeyOCRv2`) made the check of any
  // other model fail.
  const [vastServedName, setVastServedName] = useState(
    () => readVastJob()?.servedName || (inf.provider === 'vast' && inf.model ? inf.model : 'MonkeyOCRv2'),
  )
  /** Instance the guided path works on (with several instances in the account). */
  const [vastSelectedId, setVastSelectedId] = useState<string | null>(() => readVastJob()?.instanceId ?? null)
  const [vastAccountEdit, setVastAccountEdit] = useState(false)
  /** Instance whose server state has already been read: one probe per instance. */
  const [vastProbedId, setVastProbedId] = useState<string | null>(null)
  const [vastProbing, setVastProbing] = useState(false)
  /** Key in the vault but account not read yet: it is not "to be connected". */
  const [vastAccountLoading, setVastAccountLoading] = useState(true)
  /** Another model found on the GPU (the remote log is one per instance). */
  const [vastOtherModel, setVastOtherModel] = useState<{ adapterId: string; state: 'ready' | 'failed' | 'preparing' } | null>(null)
  /**
   * The model the path is configuring: the one chosen in the hub wins over the local state, which
   * on the first render has not taken it in yet.
   */
  const wantedAdapter = guided && focusAdapterId && !focusAdapterId.startsWith('custom-') ? focusAdapterId : vastAdapter
  const selectedVastRecipe = vastModels.find((item) => item.adapter_id === wantedAdapter)
  const recipeFreeDiskGb = selectedVastRecipe?.min_free_disk_gb ?? 22
  // Vast's `disk` is the container quota, not the free space seen by the
  // installer. Reserve 28 GB for the base image and common system tools, then
  // add the model recipe's free-space budget, rounded to a 10 GB tier.
  const recommendedVastDiskGb = selectedVastRecipe
    ? Math.ceil((recipeFreeDiskGb + 28) / 10) * 10
    : 80
  const recommendedVastVramGb = selectedVastRecipe
    // Vast reports installed VRAM, whereas setup measures free VRAM. Keep a
    // small 2 GB host/runtime allowance without rounding to broad 4 GB tiers;
    // those tiers unnecessarily hide otherwise usable budget GPUs.
    ? Math.ceil(selectedVastRecipe.min_free_vram_gb + 2)
    : 24
  const recommendedVastCuda = selectedVastRecipe?.min_cuda_driver ?? 12.9
  // Vast reports total host RAM, while the setup preflight checks MemAvailable.
  // Reserve room for the OS and host-side pipeline workers when searching.
  const recommendedVastHostRamGb = (selectedVastRecipe?.min_free_ram_gb ?? 8) + 4

  // Offers were searched for one model's requirements: another model needs its own search.
  useEffect(() => {
    setVastOffers([])
  }, [wantedAdapter])
  useEffect(() => {
    setVastDiskGb(String(recommendedVastDiskGb))
  }, [recommendedVastDiskGb])
  useEffect(() => {
    setVastVram(String(recommendedVastVramGb))
  }, [recommendedVastVramGb])
  useEffect(() => {
    setVastCuda(String(recommendedVastCuda))
  }, [recommendedVastCuda])
  const [vastMonkeyRef, setVastMonkeyRef] = useState('')
  const [sshHost, setSshHost] = useState('')
  const [sshPort, setSshPort] = useState('')
  const [sshUser, setSshUser] = useState('root')
  // Override of the SSH endpoint: when Vast.ai does not publish `public_ipaddr` the only place
  // where the direct address exists is the provider's console. The port, instead, comes from the
  // API, so it is prefilled.
  const [vastDirectHost, setVastDirectHost] = useState('')
  const [vastDirectPort, setVastDirectPort] = useState('')
  const [vastDirectChecking, setVastDirectChecking] = useState(false)
  const [tunnelState, setTunnelState] = useState<TunnelState>({ running: false })
  const [tunnelBusy, setTunnelBusy] = useState(false)

  // --- RunPod ---
  const [runpodApiKey, setRunpodApiKey] = useState('')
  const [runpodPods, setRunpodPods] = useState<RentedInstance[]>([])
  const [runpodBusy, setRunpodBusy] = useState(false)
  const [runpodNotice, setRunpodNotice] = useState<string | null>(null)

  // --- Modal serverless ---
  // Remember the last template looked at (not only the one active for inference): without it, a
  // deploy started and not yet activated vanished from view at every refresh — it always went
  // back to the template currently in use, hiding the task in progress on another. Reproduced
  // live.
  const [modalTemplate, setModalTemplateRaw] = useState(
    () => readPreference(MODAL_TEMPLATE_KEY) || guessModalTemplate(inf.url),
  )
  const setModalTemplate = (id: string) => {
    setModalTemplateRaw(id)
    try {
      localStorage.setItem(MODAL_TEMPLATE_KEY, id)
    } catch {
      /* storage not available: the choice stays valid for the session */
    }
  }
  // In a guided deploy the model the user chose takes precedence over the Modal preference left
  // in localStorage. So even the first render uses the right template at once, without showing
  // the MonkeyOCRv2 profile for an instant while the synchronisation effect updates the state.
  const effectiveModalTemplate = guided && focusProvider === 'modal' && focusAdapterId
    ? focusAdapterId.startsWith('custom-')
      ? 'monkeyocrv2'
      : TEMPLATE_BY_ADAPTER[focusAdapterId] ?? 'monkeyocrv2'
    : modalTemplate
  const [modalStatus, setModalStatus] = useState<ModalStatus | null>(null)
  const [modalApiKey, setModalApiKey] = useState('')
  const [modalKeepWarm, setModalKeepWarm] = useState(
    () => readPreference(MODAL_KEEP_WARM_KEY) === '1',
  )
  const [modalBusy, setModalBusy] = useState(false)
  const [modalNotice, setModalNotice] = useState<string | null>(null)
  const runningTask = modalStatus?.task && !modalStatus.task.done ? modalStatus.task : null

  // --- Manuale ---
  const [manualUrl, setManualUrl] = useState(inf.url)
  const [manualModel, setManualModel] = useState(inf.model)
  const [manualKey, setManualKey] = useState(inf.apiKey)
  const showMonkeyRunner = vastAdapter === DEFAULT_MODEL_ID || vastAdapter.startsWith('custom-')

  const [copied, setCopied] = useState<string | null>(null)
  const copy = (text: string, id: string) => copyToClipboard(text, () => { setCopied(id); setTimeout(() => setCopied(null), 2000) })

  useEffect(() => {
    if (!open) return
    if (focusAdapterId === 'gemini-argon') {
      setManualUrl(OPENCODE_ARGON_URL)
      setManualModel(OPENCODE_ARGON_MODEL)
      setManualKey('')
    } else {
      setManualUrl(inf.url)
      setManualModel(focusProvider === 'manual' && focusModelLabel ? focusModelLabel : inf.model)
      setManualKey(inf.apiKey)
    }
    void pollTunnelStatus()
    void refreshVastSshKey()
    void refreshVastKeyStatus()
    void refreshVastModels()
  }, [open, focusProvider, focusModelLabel, focusAdapterId])

  // "Guided" opening from the model library: the model has already been chosen, here we land on
  // the right tab with that model preselected.
  useEffect(() => {
    if (!open || !focusAdapterId) return
    if (focusProvider === 'vast') setVastAdapter(focusAdapterId)
    if (focusProvider === 'modal') {
      const template = TEMPLATE_BY_ADAPTER[focusAdapterId]
      // A custom checkpoint can be served only with the complete Monkey runner: the provider is
      // already chosen, so here we do not let the choice of model/template be reopened.
      if (focusAdapterId.startsWith('custom-')) setModalTemplate('monkeyocrv2')
      else if (template) setModalTemplate(template)
    }
  }, [open, focusProvider, focusAdapterId])

  // The preselected adapter must exist in the provider's recipe: when the loaded list does not
  // know it, the default comes back instead of leaving a <select> without a selected entry.
  useEffect(() => {
    if (vastModels.length === 0) return
    if (!vastModels.some((item) => item.adapter_id === vastAdapter)) {
      setVastAdapter(DEFAULT_MODEL_ID)
    }
  }, [vastModels, vastAdapter])

  // On opening, the instance list must be loaded at once: otherwise it stays "Loading…" until the
  // user presses the button by hand. It waits for the credential (key saved in the vault or
  // typed): before that it would be null.
  const vastCredentialReady = Boolean(vastApiKey.trim()) || vastKeySaved
  useEffect(() => {
    if (!open || !vastCredentialReady) return
    void handleLoadVast(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, vastCredentialReady])

  // The Modal task is long-running (deploy: minutes): the state is polled as long as the window
  // is open. Every template has its own state/endpoint.
  useEffect(() => {
    if (!open) return
    let stop = false
    const tick = async () => {
      try {
        const res = await apiGet<ModalStatus>(`/system/cloud/modal?template=${effectiveModalTemplate}`)
        if (!stop) setModalStatus(res)
      } catch {
        /* ignore */
      }
    }
    void tick()
    const id = setInterval(() => void tick(), 2000)
    return () => {
      stop = true
      clearInterval(id)
    }
  }, [open, effectiveModalTemplate])

  // After the rental the instance takes minutes to turn on: it is polled until Vast.ai publishes
  // the SSH host and port (`ssh_ready`).
  useEffect(() => {
    if (!open || vastWaitingId === null) return
    let stop = false
    const tick = async () => {
      try {
        const credential = vastCredential()
        if (!credential) return
        const inst = await apiPost<RentedInstance & { ssh_ready: boolean }>('/system/cloud/vast/instance', {
          ...credential,
          instance_id: vastWaitingId,
        })
        if (stop) return
        setVastInstances((prev) =>
          prev.some((item) => String(item.id) === String(inst.id))
            ? prev.map((item) => (String(item.id) === String(inst.id) ? { ...item, ...inst } : item))
            : [...prev, inst],
        )
        if (inst.ssh_ready) {
          setVastWaitingId(null)
          setVastNotice(
            t('cloud.control.instanceReady', {
              id: String(inst.id),
              host: String(inst.ssh_host),
              port: String(inst.ssh_port),
            }),
          )
        } else {
          setVastNotice(t('cloud.control.waitingInstance', { id: String(inst.id), status: inst.status }))
        }
      } catch {
        /* transient: stay on the last known state and retry */
      }
    }
    void tick()
    const id = setInterval(() => void tick(), 8000)
    return () => {
      stop = true
      clearInterval(id)
    }
  }, [open, vastWaitingId, vastApiKey, vastKeySaved])

  // The remote setup lasts minutes: the log is followed until vLLM is listening, then the tunnel
  // starts by itself. No command to copy by hand.
  useEffect(() => {
    if (!open || !vastProvisionTarget) return
    let stop = false
    let consecutiveFailures = 0
    const tick = async () => {
      try {
        const res = await apiPost<{
          lines: string[]
          ready: boolean
          phase: string
          failed: boolean
          error: string
          present: boolean
        }>('/system/cloud/vast/provision/log', {
          host: vastProvisionTarget.host,
          port: vastProvisionTarget.port,
          lines: 60,
        })
        if (stop) return
        consecutiveFailures = 0
        setVastProvisionLog(res.lines)
        setVastPhase(res.phase)
        if (!res.present) {
          // A running instance does not imply that Tabularium has already started the
          // provisioning. Without this reset the target hung on "not prepared" and the button
          // stayed grey forever.
          setVastProvisionTarget(null)
          setVastPhase('absent')
          writeVastJob(null)
          return
        }
        if (res.failed) {
          setVastPhase('failed')
          // The script is dead: continuing to query it changes nothing and would hide the error
          // behind a bar that spins forever.
          setVastProvisionTarget(null)
          writeVastJob(null)
          setVastNotice(t('cloud.control.provisionFailed', { error: res.error }))
          return
        }
        if (res.ready) {
          setVastProvisionTarget(null)
          setVastPhase('ready')
          setVastNotice(t('cloud.control.provisionReady'))
          await handleStartTunnel(vastProvisionTarget.host, vastProvisionTarget.port)
        }
      } catch (e) {
        // A single SSH gap during the start is normal. Three in a row, instead, deserve to be
        // visible: the polling continues, so "Retry" is implicit and the machine's return
        // recovers without another click.
        consecutiveFailures += 1
        if (!stop && consecutiveFailures >= 3) {
          setVastNotice(t('cloud.control.provisionStatusError', { error: String(e) }))
        }
      }
    }
    void tick()
    const id = setInterval(() => void tick(), 10000)
    return () => {
      stop = true
      clearInterval(id)
    }
  }, [open, vastProvisionTarget])

  // Resume after a refresh: when a preparation was in progress it is followed again, and when the
  // server is ready the tunnel starts by itself as if the page had never been closed.
  useEffect(() => {
    if (!open) return
    const job = readVastJob()
    if (!job) return
    // Work left halfway for another model is not resumed here: the log probe tells about it, as
    // "there is another model on the GPU".
    if (job.adapterId && job.adapterId !== wantedAdapter) return
    if (job.servedName) setVastServedName(job.servedName)
    setVastSelectedId(job.instanceId)
    setSshHost(job.host)
    setSshPort(String(job.port))
    setVastProvisionTarget({ host: job.host, port: job.port })
    setVastNotice(t('cloud.control.vastGuide.resumed', { id: job.instanceId }))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  // A remembered setup is only a hint: once the account's instances are known,
  // one whose instance is gone (destroyed, paused) is forgotten, and one whose
  // instance moved to another SSH endpoint follows it. Otherwise the wizard kept
  // reading the log of a destroyed GPU and said "starting setup" forever, while
  // the new instance was never prepared.
  useEffect(() => {
    if (!vastLoaded) return
    const job = readVastJob()
    if (!job) return
    const inst = vastInstances.find((item) => String(item.id) === job.instanceId)
    const endpoint = inst?.is_running ? effectiveEndpoint(inst) : null
    const followed = vastProvisionTarget?.host === job.host && vastProvisionTarget?.port === job.port
    if (!endpoint) {
      writeVastJob(null)
      if (followed) {
        setVastProvisionTarget(null)
        setVastPhase('absent')
        setVastNotice(null)
      }
      return
    }
    if (endpoint.host !== job.host || endpoint.port !== job.port) {
      writeVastJob({ ...job, host: endpoint.host, port: endpoint.port })
      if (followed) setVastProvisionTarget({ host: endpoint.host, port: endpoint.port })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vastLoaded, vastInstances])

  // The work is finished when the endpoint answers: from then on the true state is the active
  // profile, not a reminder in the browser.
  useEffect(() => {
    if (inferenceOk) writeVastJob(null)
  }, [inferenceOk])

  // The served name follows the recipe of the chosen model, as long as no preparation in progress
  // has already fixed one.
  useEffect(() => {
    if (vastProvisionTarget || readVastJob() || vastModelCustom.trim()) return
    const recipe = vastModels.find((item) => item.adapter_id === vastAdapter)
    if (recipe?.served_model_name) setVastServedName(recipe.served_model_name)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vastModels, vastAdapter])

  // Restarting the modal no longer deduces a preparation from the `running` state alone: an
  // instance that is on may simply be ready for the first click. A provisioning already begun is
  // still followed through the target set when the user pressed the button.

  // A freshly rented instance goes through `loading`/`unknown` before being `running`: the list
  // refreshes by itself until one is ready, otherwise the user is left pressing "Load instances".
  const vastStarting = vastInstances.some((inst) => !inst.is_running)
  useEffect(() => {
    if (!open || !vastStarting) return
    const id = setInterval(() => void handleLoadVast(true), 10000)
    return () => clearInterval(id)
  }, [open, vastStarting])

  const pollTunnelStatus = async () => {
    try {
      const res = await apiGet<TunnelState>('/system/cloud/tunnel')
      setTunnelState(res)
      if (res.host) setSshHost(res.host)
      if (res.port) setSshPort(String(res.port))
      // The readiness effect below is the only writer allowed to mark a
      // tunnel active: it probes the endpoint and persists the profile as one
      // operation. A separate probe here could set inferenceOk before saving,
      // causing that effect to bail out and leave the UI checking forever.
      if (!res.running) setInferenceOk(false)
    } catch {
      /* ignore */
    }
  }

  // The tunnel can open a few seconds before /v1/models answers. We do not activate an unverified
  // configuration and do not force the user to click again: the probe goes on until the endpoint
  // is really usable, then saves the valid destination in one go.
  useEffect(() => {
    if (!open || !tunnelState.running || inferenceOk) return
    let stopped = false
    const localUrl = `http://127.0.0.1:${tunnelState.local_port || 8888}/v1`
    const tick = async () => {
      try {
        // Adapter and provider let the backend probe where the recipe really
        // serves: TeleOCR runs only its native sidecar, with nothing on /v1.
        // Saving the provider keeps the profile on the tunnel's sidecar too,
        // instead of re-deriving "local" from the 127.0.0.1 URL.
        const probe = await testInferenceConnection({
          url: localUrl,
          model: vastServedName,
          adapterId: vastAdapter,
          provider: 'vast',
        })
        if (stopped || !probe.ok) return
        await saveInferenceToBackend({
          enabled: true,
          url: localUrl,
          model: vastServedName,
          adapterId: vastAdapter,
          provider: 'vast',
        })
        if (!stopped) {
          setInferenceOk(true)
          setVastNotice(t('cloud.control.endpointReady', { url: localUrl }))
        }
      } catch {
        /* the tunnel stays open and the next round retries */
      }
    }
    void tick()
    const id = setInterval(() => void tick(), 5000)
    return () => {
      stopped = true
      clearInterval(id)
    }
  }, [open, tunnelState.running, tunnelState.local_port, inferenceOk, vastServedName, vastAdapter])

  // --- SSH tunnel ---
  // The overrides serve "Connect": the React state is not updated yet when the connection starts
  // right after choosing the instance.
  const handleStartTunnel = async (hostOverride?: string, portOverride?: number) => {
    const host = (hostOverride ?? sshHost).trim()
    const port = portOverride ?? parseInt(sshPort.trim(), 10)
    if (!host || !Number.isFinite(port)) {
      setVastNotice(t('cloud.control.missingHostPort'))
      return
    }
    setTunnelBusy(true)
    setVastNotice(null)
    try {
      const res = await apiPost<TunnelState>('/system/cloud/tunnel/start', {
        host,
        port,
        user: sshUser.trim() || 'root',
        // Zero = a free local port chosen by the backend. Port 8888 is often already taken by
        // local inference: it is not a cloud error.
        local_port: 0,
        remote_port: 8888,
        adapter_id: vastAdapter,
      })
      setTunnelState(res)
      const localUrl = `http://127.0.0.1:${res.local_port || 8888}/v1`
      setVastNotice(t('cloud.control.endpointVerifying', { url: localUrl }))
      // The probe and the save go through the readiness effect above: a single writer avoids
      // double activations when React renders right after setTunnelState.
    } catch (e) {
      setVastNotice(t('cloud.control.startError', { error: String(e) }))
    } finally {
      setTunnelBusy(false)
    }
  }

  const handleStopTunnel = async () => {
    setTunnelBusy(true)
    try {
      await apiPost('/system/cloud/tunnel/stop', {})
      setTunnelState({ running: false })
      setVastNotice(t('cloud.control.stopped'))
    } catch (e) {
      setVastNotice(t('cloud.control.stopError', { error: String(e) }))
    } finally {
      setTunnelBusy(false)
    }
  }

  // --- Vast.ai ---
  /** Key just pasted, otherwise the one already encrypted in the vault. */
  const vastCredential = (): Record<string, string> | null => {
    if (vastApiKey.trim()) return { api_key: vastApiKey.trim() }
    if (vastKeySaved) return { credential_ref: `vault:${VAST_SECRET}` }
    return null
  }

  const refreshVastKeyStatus = async () => {
    try {
      const res = await apiGet<{ configured: boolean }>(`/system/secrets/${VAST_SECRET}`)
      setVastKeySaved(res.configured)
      if (!res.configured) {
        setVastAccountLoading(false)
        return
      }
      // Key already in the vault: the panel shows the real state without the user having to run
      // the first configuration again.
      const ref = `vault:${VAST_SECRET}`
      try {
        setVastAccount(await apiPost<VastAccount>('/system/cloud/vast/account', { credential_ref: ref }))
      } catch {
        /* account not reachable now: the badge stays absent */
      } finally {
        setVastAccountLoading(false)
      }
      await resolveMonkeyRef()
      // With the key in the vault there is no reason to wait for a click to know which instances
      // exist: the chain must be true from the start.
      await handleLoadVast(true)
    } catch {
      /* vault not configured: the key has to be pasted at every session */
      setVastAccountLoading(false)
    }
  }

  const handleForgetVastKey = async () => {
    try {
      await apiDelete(`/system/secrets/${VAST_SECRET}`)
      setVastKeySaved(false)
      setVastApiKey('')
      setVastNotice(t('cloud.control.keyForgotten'))
    } catch (e) {
      setVastNotice(t('cloud.control.loadError', { error: String(e) }))
    }
  }

  const refreshVastModels = async () => {
    try {
      const res = await apiGet<{ items: VastModel[] }>('/system/cloud/vast/models')
      setVastModels(res.items)
    } catch {
      /* the list stays empty: the provisioning will use the default anyway */
    }
  }

  const refreshVastSshKey = async () => {
    try {
      setVastSshKey(await apiGet<VastSshKey>('/system/cloud/vast/ssh-key'))
    } catch {
      /* the key stays "not generated": the wizard creates it on the first click */
    }
  }

  /** Pin of the official runner: resolved once, then it stays explicit in the recipe. */
  const resolveMonkeyRef = async () => {
    if (vastMonkeyRef.trim()) return vastMonkeyRef.trim()
    try {
      const res = await apiGet<{ ref: string }>('/system/cloud/vast/monkeyocr-ref')
      setVastMonkeyRef(res.ref)
      return res.ref
    } catch (e) {
      setVastNotice(t('cloud.control.refResolveError', { error: String(e) }))
      return ''
    }
  }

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
    setVastDirectPort((current) => current.trim() || String(candidate.ssh_direct_port))
    if (candidate.ssh_direct_host) {
      setVastDirectHost((current) => current.trim() || String(candidate.ssh_direct_host))
    }
  }

  /** Endpoint to work on: the override wins, otherwise the API's. */
  const effectiveEndpoint = (inst: RentedInstance) =>
    resolveSshEndpoint(inst, vastDirectHost, vastDirectPort)

  // An instance that is on and that Vast.ai publishes only through the forwarder: it is the
  // scenario in which the key may be refused and the override becomes the only way.
  const vastNeedsDirectOverride = vastInstances.some(
    (inst) => inst.is_running && inst.ssh_via === 'proxy',
  )

  /** Try the endpoint before spending a preparation (or a rental) on it. */
  const handleCheckDirectSsh = async () => {
    const host = vastDirectHost.trim()
    const port = parseInt(vastDirectPort.trim(), 10)
    if (!host || !Number.isFinite(port) || port <= 0) {
      setVastNotice(t('cloud.control.missingHostPort'))
      return
    }
    setVastDirectChecking(true)
    try {
      // The host key must be pinned first: without it, the preflight would fail on the
      // verification instead of saying something about the access.
      await apiPost('/system/cloud/vast/hostkey', { host, port })
      const res = await apiPost<{ ok: boolean; reason: string; message?: string }>(
        '/system/cloud/vast/ssh-check',
        { host, port, user: sshUser.trim() || 'root', attempts: 2 },
      )
      setVastNotice(
        res.ok
          ? t('cloud.control.sshCheckOk', { host, port: String(port) })
          : res.message || t('cloud.control.sshCheckFailed', { host, port: String(port) }),
      )
    } catch (e) {
      setVastNotice(t('cloud.control.sshCheckFailed', { host, port: String(port) }) + ` ${String(e)}`)
    } finally {
      setVastDirectChecking(false)
    }
  }

  /** Pin of the host key: idempotent, required before every use of SSH. */
  const pinHostKey = async (endpoint: { host: string; port: number }) => {
    const pin = await apiPost<{ host: string; port: number; key_types: string[] }>(
      '/system/cloud/vast/hostkey',
      { host: endpoint.host, port: endpoint.port },
    )
    setVastNotice(
      t('cloud.control.hostKeyPinned', {
        host: pin.host,
        port: String(pin.port),
        types: pin.key_types.join(', '),
      }),
    )
  }

  /** Prepare the GPU: script delivered over SSH from the local checkout. */
  const handleProvisionVast = async (inst: RentedInstance) => {
    const endpoint = effectiveEndpoint(inst)
    if (!endpoint) {
      setVastNotice(t('cloud.control.noSsh'))
      return
    }
    setVastBusy(true)
    try {
      const credential = vastCredential()
      if (!credential) {
        setVastNotice(t('cloud.control.missingKey'))
        return
      }
      const ref = await resolveMonkeyRef()
      if (!ref) return
      setVastNotice(t('cloud.control.attachingKey'))
      // The keys registered on the account are inherited by new instances, not necessarily by
      // those that already exist. Attaching it here makes "Prepare and connect" really
      // self-sufficient in both cases.
      await apiPost('/system/cloud/vast/ssh-key', { ...credential, instance_id: inst.id })
      await refreshVastSshKey()
      await pinHostKey(endpoint)
      const res = await apiPost<{ served_model_name: string; already_ready?: boolean }>('/system/cloud/vast/provision', {
        host: endpoint.host,
        port: endpoint.port,
        monkeyocr_ref: ref,
        adapter_id: vastAdapter,
        // Empty = the recipe's official checkpoint; filled in = a fine-tuned one of yours with
        // the same architecture.
        model: vastModelCustom.trim(),
        remote_port: 8888,
      })
      setVastServedName(res.served_model_name)
      setSshHost(endpoint.host)
      setSshPort(String(endpoint.port))
      setVastProvisionLog([])
      setVastOtherModel(null)
      setVastSelectedId(String(inst.id))
      setVastProvisionTarget({ host: endpoint.host, port: endpoint.port })
      writeVastJob({
        instanceId: String(inst.id),
        host: endpoint.host,
        port: endpoint.port,
        servedName: res.served_model_name,
        adapterId: vastAdapter,
      })
      if (res.already_ready) {
        // The remote server is already ready: no need to wait for the setup log; we open only the
        // tunnel at once and then the probe will show the confirmation.
        setVastNotice(t('cloud.control.serverAlreadyReady'))
        await handleStartTunnel(endpoint.host, endpoint.port)
      } else {
        setVastNotice(t('cloud.control.provisionStarted'))
      }
    } catch (e) {
      setVastNotice(t('cloud.control.provisionError', { error: String(e) }))
    } finally {
      setVastBusy(false)
    }
  }

  const handlePublishVast = async (inst: RentedInstance) => {
    if (!focusAdapterId || !focusAdapterId.startsWith('custom-')) return
    const endpoint = effectiveEndpoint(inst)
    if (!endpoint) {
      setVastNotice(t('cloud.control.noSsh'))
      return
    }
    const credential = vastCredential()
    if (!credential) {
      setVastNotice(t('cloud.control.missingKey'))
      return
    }
    setVastBusy(true)
    try {
      setVastNotice(t('cloud.control.checkpointUploading'))
      const res = await apiPost<{ served_model_name: string }>('/system/cloud/vast/publish-checkpoint', {
        ...credential,
        host: endpoint.host,
        port: endpoint.port,
        adapter_id: focusAdapterId,
        // The backend requires the ref only when the base model uses the MonkeyOCRv2 recipe. For
        // the other runtimes the checkpoint must not depend on an extra GitHub call.
        monkeyocr_ref: vastMonkeyRef.trim(),
        remote_port: 8888,
      })
      setVastServedName(res.served_model_name)
      setVastNotice(t('cloud.control.checkpointUploaded'))
      await handleStartTunnel(endpoint.host, endpoint.port)
    } catch (e) {
      setVastNotice(t('cloud.control.checkpointUploadError', { error: String(e) }))
    } finally {
      setVastBusy(false)
    }
  }

  /** First configuration: account preflight + SSH key registered on the account. */
  const handleVastSetup = async () => {
    const credential = vastCredential()
    if (!credential) {
      setVastNotice(t('cloud.control.missingKey'))
      return
    }
    setVastBusy(true)
    setVastNotice(null)
    try {
      const account = await apiPost<VastAccount>('/system/cloud/vast/account', credential)
      setVastAccount(account)
      const key = await apiPost<{ already_registered: boolean }>('/system/cloud/vast/ssh-key', credential)
      // Validated key: it is kept encrypted on the server side, so it does not have to be pasted
      // again at every session. The field is emptied right afterwards.
      if (vastApiKey.trim()) {
        try {
          await apiPost('/system/secrets', { name: VAST_SECRET, value: vastApiKey.trim() })
          setVastKeySaved(true)
          setVastApiKey('')
        } catch {
          /* vault not available: continue with the key in memory */
        }
      }
      await refreshVastSshKey()
      setVastNotice(
        key.already_registered ? t('cloud.control.setupKeyAlready') : t('cloud.control.setupKeyRegistered'),
      )
      await resolveMonkeyRef()
      await handleLoadVast()
    } catch (e) {
      setVastNotice(t('cloud.control.setupError', { error: String(e) }))
    } finally {
      setVastBusy(false)
    }
  }

  const handleLoadVast = async (quiet = false) => {
    const credential = vastCredential()
    if (!credential) {
      if (!quiet) setVastNotice(t('cloud.control.missingKey'))
      return
    }
    if (!quiet) {
      setVastBusy(true)
      setVastNotice(null)
    }
    try {
      const res = await apiPost<{ items: RentedInstance[] }>('/system/cloud/vast/instances', credential)
      setVastInstances(res.items)
      setVastLoaded(true)
      prefillDirectEndpoint(res.items)
      if (!quiet) {
        setVastNotice(
          res.items.length === 0
            ? t('cloud.control.noneFound')
            : t('cloud.control.found', { count: res.items.length }),
        )
      }
    } catch (e) {
      if (!quiet) setVastNotice(t('cloud.control.loadError', { error: String(e) }))
    } finally {
      if (!quiet) setVastBusy(false)
    }
  }

  const handleSearchVast = async () => {
    const credential = vastCredential()
    if (!credential) {
      setVastNotice(t('cloud.control.missingKey'))
      return
    }
    // Without the model's recipe the filter would fall back to guesses (it once
    // let an sm_7.5 GPU through for a model that needs sm_8.0): wait for it.
    if (!selectedVastRecipe) {
      setVastNotice(t('cloud.control.recipeLoading'))
      return
    }
    setVastBusy(true)
    setVastNotice(null)
    try {
      const res = await apiPost<{ items: VastOffer[] }>('/system/cloud/vast/offers', {
        ...credential, gpu_name: vastGpu.trim(), max_dph: vastMaxDph ? Number(vastMaxDph) : null,
        disk_gb: Math.max(Number(vastDiskGb) || 40, recommendedVastDiskGb),
        min_gpu_ram_gb: vastVram ? Math.max(Number(vastVram), recommendedVastVramGb) : recommendedVastVramGb,
        min_cpu_ram_gb: recommendedVastHostRamGb,
        min_compute_capability: selectedVastRecipe.min_compute_capability ?? null,
        min_inet_down: vastNet ? Number(vastNet) : null,
        min_cuda: vastCuda ? Math.max(Number(vastCuda), recommendedVastCuda) : recommendedVastCuda,
        verified_only: vastVerified,
        datacenter_only: vastDatacenter,
        num_gpus: 1, min_reliability: 0.95, instance_type: 'on-demand',
      })
      setVastOffers(res.items)
      setVastNotice(res.items.length
        ? t('cloud.control.offersFound', { count: res.items.length })
        : t(vastDatacenter ? 'cloud.control.noDatacenterOffers' : 'cloud.control.noOffers'))
    } catch (e) {
      setVastNotice(t('cloud.control.loadError', { error: String(e) }))
    } finally {
      setVastBusy(false)
    }
  }

  const handleRentVast = async (offer: VastOffer) => {
    const credential = vastCredential()
    if (!credential) {
      setVastNotice(t('cloud.control.missingKey'))
      return
    }
    const price = offer.dph_total == null ? t('cloud.control.priceUnknown') : `$${offer.dph_total.toFixed(3)}/h`
    const rentOk = await confirm({
      title: t('cloud.control.rentTitle'),
      message: t('cloud.control.rentConfirm', { gpu: `${offer.num_gpus}× ${offer.gpu_name || 'GPU'}`, price }),
      acceptLabel: t('cloud.control.rentTitle'),
    })
    if (!rentOk) return
    setVastBusy(true)
    setVastNotice(null)
    try {
      const res = await apiPost<{ contract_id: number | null }>('/system/cloud/vast/rent', {
        ...credential, offer_id: offer.id,
        disk_gb: Math.max(Number(vastDiskGb) || 40, recommendedVastDiskGb),
        // The container's image is fixed at the rental: the chosen model determines it when it
        // demands one of its own.
        adapter_id: vastAdapter,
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
        datacenter_only: vastDatacenter,
        // The instance is born bare: we prepare it over SSH right afterwards, with this
        // checkout's script (no onstart hook from GitHub).
        prepare_server: false, port: 8888,
      })
      setVastOffers([])
      setVastNotice(t('cloud.control.rentStarted'))
      if (res.contract_id != null) {
        setVastWaitingId(res.contract_id)
        setVastSelectedId(String(res.contract_id))
      }
      await handleLoadVast()
    } catch (e) {
      setVastNotice(t('cloud.control.rentError', { error: String(e) }))
    } finally {
      setVastBusy(false)
    }
  }

  const handleControlVast = async (instanceId: number | string, action: 'start' | 'stop' | 'delete') => {
    if (action === 'delete') {
      const ok = await confirm({
        title: t('cloud.control.deleteResourceTitle'),
        message: t('cloud.control.deleteResourceConfirm', { id: String(instanceId) }),
        acceptLabel: t('cloud.control.deleteResourceTitle'),
      })
      if (!ok) return
    }
    const credential = vastCredential()
    if (!credential) {
      setVastNotice(t('cloud.control.missingKey'))
      return
    }
    setVastBusy(true)
    try {
      await apiPost('/system/cloud/vast/control', { ...credential, instance_id: instanceId, action })
      setVastNotice(
        t('cloud.control.commandSent', {
          action: action === 'start' ? t('cloud.control.actionStart') : action === 'stop' ? t('cloud.control.actionPause') : t('cloud.control.actionDelete'),
        }),
      )
      await handleLoadVast()
    } catch (e) {
      setVastNotice(t('cloud.control.commandError', { error: String(e) }))
    } finally {
      setVastBusy(false)
    }
  }

  const handleConnectVast = async (inst: RentedInstance) => {
    const endpoint = effectiveEndpoint(inst)
    if (!endpoint) {
      setVastNotice(t('cloud.control.noSsh'))
      return
    }
    setSshHost(endpoint.host)
    setSshPort(String(endpoint.port))
    // The host key must be pinned before the tunnel: the backend uses StrictHostKeyChecking=yes
    // and without pinning the connection would fail.
    setTunnelBusy(true)
    try {
      await pinHostKey(endpoint)
    } catch (e) {
      setVastNotice(t('cloud.control.hostKeyError', { error: String(e) }))
      return
    } finally {
      setTunnelBusy(false)
    }
    await handleStartTunnel(endpoint.host, endpoint.port)
  }

  // --- RunPod ---
  const handleLoadRunpod = async () => {
    if (!runpodApiKey.trim()) {
      setRunpodNotice(t('cloud.control.missingKey'))
      return
    }
    setRunpodBusy(true)
    setRunpodNotice(null)
    try {
      const res = await apiPost<{ items: RentedInstance[] }>('/system/cloud/runpod/pods', {
        api_key: runpodApiKey.trim(),
      })
      setRunpodPods(res.items)
      setRunpodNotice(
        res.items.length === 0
          ? t('cloud.control.noneFound')
          : t('cloud.control.found', { count: res.items.length }),
      )
    } catch (e) {
      setRunpodNotice(t('cloud.control.loadError', { error: String(e) }))
    } finally {
      setRunpodBusy(false)
    }
  }

  const handleControlRunpod = async (podId: number | string, action: 'start' | 'stop' | 'delete') => {
    if (action === 'delete') {
      const ok = await confirm({
        title: t('cloud.control.deleteResourceTitle'),
        message: t('cloud.control.deleteResourceConfirm', { id: String(podId) }),
        acceptLabel: t('cloud.control.deleteResourceTitle'),
      })
      if (!ok) return
    }
    setRunpodBusy(true)
    try {
      await apiPost('/system/cloud/runpod/control', { api_key: runpodApiKey.trim(), pod_id: podId, action })
      setRunpodNotice(
        t('cloud.control.commandSent', {
          action: action === 'start' ? t('cloud.control.actionStart') : action === 'stop' ? t('cloud.control.actionPause') : t('cloud.control.actionDelete'),
        }),
      )
      await handleLoadRunpod()
    } catch (e) {
      setRunpodNotice(t('cloud.control.commandError', { error: String(e) }))
    } finally {
      setRunpodBusy(false)
    }
  }

  const handleUseRunpodProxy = async (pod: RentedInstance) => {
    const url = `https://${pod.id}-8888.proxy.runpod.net/v1`
    try {
      await saveInferenceToBackend({
        enabled: true,
        url,
        model: guided && focusModelLabel ? focusModelLabel : undefined,
        apiKey: runpodApiKey.trim() || undefined,
        adapterId: guided && focusAdapterId ? focusAdapterId : inf.adapterId,
      })
      await testInferenceConnection({ url, apiKey: runpodApiKey.trim() || undefined })
      setRunpodNotice(t('cloud.control.runpodProxySet', { url }))
    } catch (e) {
      setRunpodNotice(t('cloud.control.commandError', { error: String(e) }))
    }
  }

  // --- Modal serverless ---
  const handleModalSetup = async () => {
    setModalBusy(true)
    setModalNotice(null)
    try {
      await apiPost('/system/cloud/modal/setup', {})
      setModalNotice(t('cloud.control.modalSetupStarted'))
    } catch (e) {
      setModalNotice(t('cloud.control.modalTaskError', { error: String(e) }))
    } finally {
      setModalBusy(false)
    }
  }

  const handleModalDeploy = async () => {
    setModalBusy(true)
    setModalNotice(null)
    try {
      await apiPost('/system/cloud/modal/deploy', {
        template: effectiveModalTemplate,
        api_key: modalApiKey.trim() || null,
        keep_warm: modalKeepWarm,
      })
      setModalNotice(t('cloud.control.modalDeployStarted'))
    } catch (e) {
      setModalNotice(t('cloud.control.modalTaskError', { error: String(e) }))
    } finally {
      setModalBusy(false)
    }
  }

  const handleModalPublish = async () => {
    if (!focusAdapterId) return
    setModalBusy(true)
    setModalNotice(null)
    try {
      await apiPost('/system/cloud/modal/publish-checkpoint', {
        adapter_id: focusAdapterId,
        keep_warm: modalKeepWarm,
      })
      setModalNotice(t('cloud.control.modalCheckpointStarted'))
    } catch (e) {
      setModalNotice(t('cloud.control.modalTaskError', { error: String(e) }))
    } finally {
      setModalBusy(false)
    }
  }

  const handleModalStop = async () => {
    const ok = await confirm({
      title: t('cloud.control.modalStopTitle'),
      message: t('cloud.control.modalStopConfirm'),
    })
    if (!ok) return
    setModalBusy(true)
    setModalNotice(null)
    try {
      await apiPost('/system/cloud/modal/stop', { template: effectiveModalTemplate })
      setModalNotice(t('cloud.control.modalStopStarted'))
    } catch (e) {
      setModalNotice(t('cloud.control.modalTaskError', { error: String(e) }))
    } finally {
      setModalBusy(false)
    }
  }

  const handleUseModalEndpoint = async () => {
    const endpoint = modalStatus?.endpoint
    if (!endpoint) return
    const url = endpoint.replace(/\/$/, '') + '/v1'
    const target = MODAL_TEMPLATE_TARGET[effectiveModalTemplate] ?? MODAL_TEMPLATE_TARGET.monkeyocrv2
    try {
      const connection = {
        enabled: true,
        url,
        // The name to ask the endpoint for is the one the template serves (`MonkeyOCRv2`), not
        // the name shown in the library (`MonkeyOCRv2-Parsing`): only a published checkpoint has
        // no template of its own and stays on the chosen name.
        model: guided && focusModelLabel && focusAdapterId?.startsWith('custom-') ? focusModelLabel : target.model,
        adapterId: guided && focusAdapterId ? focusAdapterId : target.adapterId,
        apiKey: modalApiKey.trim() || undefined,
      }
      // First verify the real endpoint and the model name exposed by /v1/models: a deploy still
      // starting or a different template must not overwrite a working configuration.
      await testInferenceConnection(connection)
      await saveInferenceToBackend(connection)
      onClose()
    } catch (e) {
      setModalNotice(t('cloud.control.modalTaskError', { error: String(e) }))
    }
  }

  // --- Manuale ---
  const handleSaveManual = async () => {
    try {
      const connection = {
        enabled: true,
        url: manualUrl,
        model: manualModel,
        apiKey: manualKey,
        adapterId: focusAdapterId ?? undefined,
      }
      await testInferenceConnection(connection)
      await saveInferenceToBackend(connection)
      onClose()
    } catch (e) {
      setModalNotice(t('cloud.control.modalTaskError', { error: String(e) }))
    }
  }

  // --- Vast.ai guided path: the instance being worked on ---
  // The chosen one, otherwise the one the tunnel already serves, otherwise the first that is on:
  // with a single instance in the account there is nothing to choose.
  const vastSelected =
    vastInstances.find((inst) => String(inst.id) === vastSelectedId) ??
    vastInstances.find((inst) => tunnelState.running && effectiveEndpoint(inst)?.host === tunnelState.host) ??
    vastInstances.find((inst) => inst.is_running) ??
    vastInstances[0] ??
    null
  const vastSelectedEndpoint = vastSelected?.is_running ? effectiveEndpoint(vastSelected) : null

  // A single read of the remote log per instance: it says whether the server is already ready,
  // whether it is being prepared (and then it is followed again) or whether it was never touched.
  // It is what makes the state true after a refresh even without a reminder in the browser
  // (another tab, another computer).
  useEffect(() => {
    if (!open || !vastSelected || !vastSelectedEndpoint || vastProvisionTarget) return
    const id = String(vastSelected.id)
    if (vastProbedId === id) return
    setVastProbedId(id)
    setVastProbing(true)
    void (async () => {
      try {
        await apiPost('/system/cloud/vast/hostkey', vastSelectedEndpoint)
        const res = await apiPost<{ lines: string[]; ready: boolean; phase: string; failed: boolean; error: string; present: boolean; adapter_id?: string }>(
          '/system/cloud/vast/provision/log',
          { ...vastSelectedEndpoint, lines: 60 },
        )
        setVastProvisionLog(res.lines)
        const customPublishing = guided && focusProvider === 'vast' && !!focusAdapterId?.startsWith('custom-')
        if (res.present && res.adapter_id && res.adapter_id !== wantedAdapter && !customPublishing) {
          // The state belongs to another model: for the chosen one the GPU is still to be
          // prepared, and preparing it replaces the other.
          setVastOtherModel({
            adapterId: res.adapter_id,
            state: res.ready ? 'ready' : res.failed ? 'failed' : 'preparing',
          })
          setVastPhase('absent')
        } else if (!res.present) setVastPhase('absent')
        else if (res.ready) setVastPhase('ready')
        else if (res.failed) {
          setVastPhase('failed')
          setVastNotice(t('cloud.control.provisionFailed', { error: res.error }))
        } else {
          setVastPhase(res.phase || 'starting')
          setVastProvisionTarget(vastSelectedEndpoint)
        }
      } catch {
        // SSH not reachable yet: the state stays "to be verified" and the preparation button
        // stays available.
        setVastPhase('')
      } finally {
        setVastProbing(false)
      }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, vastSelected?.id, vastSelectedEndpoint?.host, vastSelectedEndpoint?.port, vastProvisionTarget])

  if (!open) return null

  const statusTone = (running: boolean, status: string) => {
    if (running) return 'ok' as const
    if (/fail|error/i.test(status)) return 'warn' as const
    return 'neutral' as const
  }

  /** Translated vocabulary of the providers: `unknown` says nothing to the user. */
  const statusLabel = (status: string) => {
    const key: string | undefined = {
      running: 'statusRunning',
      loading: 'statusLoading',
      created: 'statusProvisioning',
      stopped: 'statusStopped',
      paused: 'statusStopped',
      exited: 'statusExited',
      terminated: 'statusExited',
      frozen: 'statusFrozen',
      rebooting: 'statusRebooting',
      unknown: 'statusNoContact',
      offline: 'statusNoContact',
    }[String(status || '').toLowerCase()]
    return key ? t(`cloud.control.${key}`) : status
  }

  const phaseWord: Record<string, string> = {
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
  const renderInstanceList = (
    items: RentedInstance[],
    busy: boolean,
    onConnect: (inst: RentedInstance) => void,
    connectLabel: string,
    onStart: (id: number | string) => void,
    onStop: (id: number | string) => void,
    onDelete: (id: number | string) => void,
    onProvision?: (inst: RentedInstance) => void,
    onPublish?: (inst: RentedInstance) => void,
    onReload?: () => void,
    loaded = true,
  ) => (
    <Module
      tab={t('cloud.control.instancesLabel')}
      quiet
      flush
      aux={
        onReload && (
          <button type="button" onClick={onReload} disabled={busy} className="btn btn-sm">
            {busy ? t('cloud.control.loading') : t('cloud.control.load')}
          </button>
        )
      }
    >
      {items.length === 0 && (
        <p className="p-3 text-[12px] text-[color:var(--color-ink-2)]">
          {loaded ? t('cloud.control.noneFound') : t('cloud.control.loading')}
        </p>
      )}
      <div className="divide-y divide-[color:var(--color-rule)]">
        {items.map((inst) => {
          // With the override active the instance is prepared on an endpoint different from the
          // published one: the comparison must look at the real one, otherwise the tab stays mute
          // while the setup is in progress.
          const target = onProvision ? effectiveEndpoint(inst) : null
          const targetHost = target?.host ?? inst.ssh_host
          const targetPort = target?.port ?? inst.ssh_port
          const isPreparing = Boolean(
            onProvision && vastProvisionTarget?.host === targetHost && vastProvisionTarget?.port === targetPort,
          )
          const isConnected = Boolean(
            onProvision && inferenceOk && tunnelState.running && tunnelState.host === targetHost,
          )
          return (
          <div key={inst.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-bold">{inst.label}</span>
                <Badge tone={statusTone(inst.is_running, inst.status)}>{statusLabel(inst.status)}</Badge>
                {inst.dph_total != null && (
                  <span className="mono text-[11px] font-semibold text-[color:var(--color-sig)]">
                    ${inst.dph_total.toFixed(3)}/h
                  </span>
                )}
                {inst.cost_estimate && (
                  <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                    {t('cloud.control.costSoFar', { cost: inst.cost_estimate.estimated_usd.toFixed(2) })}
                  </span>
                )}
              </div>
              <div className="mono mt-0.5 text-[11px] text-[color:var(--color-ink-3)]">
                ID: {inst.id} {targetHost && `· SSH: ${targetHost}:${targetPort}`}
                {inst.ssh_via === 'proxy' && ` · ${t('cloud.control.sshViaProxy')}`}
                {inst.ssh_via === 'direct' && ` · ${t('cloud.control.sshViaDirect')}`}
              </div>
              {!inst.is_running && onProvision && (
                <div className="mt-0.5 text-[11px] text-[color:var(--color-ink-2)]">
                  {t('cloud.control.instanceStarting', { action: t('cloud.control.provisionRun') })}
                </div>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {inst.is_running ? (
                <>
                  {isConnected ? (
                    <Badge tone="ok">{t('cloud.control.instanceInUse')}</Badge>
                  ) : onProvision ? (
                    <button
                      type="button"
                      onClick={() => onProvision(inst)}
                      disabled={busy || tunnelBusy || isPreparing || !targetHost || !targetPort}
                      className="btn btn-sm btn-primary"
                    >
                      {isPreparing
                        ? t(`cloud.control.${phaseWord[vastPhase] ?? 'phaseStarting'}`)
                        : t('cloud.control.provisionRun')}
                    </button>
                  ) : (
                    <button type="button" onClick={() => onConnect(inst)} disabled={busy} className="btn btn-sm">
                      {connectLabel}
                    </button>
                  )}
                  {onPublish && (
                    <button
                      type="button"
                      onClick={() => onPublish(inst)}
                      disabled={busy || tunnelBusy || !targetHost || !targetPort}
                      className="btn btn-sm btn-primary"
                    >
                      {t('cloud.control.publishCheckpoint')}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onStop(inst.id)}
                    disabled={busy}
                    className="btn btn-sm"
                    title={t('cloud.control.pauseTitle')}
                  >
                    {t('cloud.control.pause')}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => onStart(inst.id)}
                  disabled={busy}
                  className="btn btn-sm btn-primary"
                >
                  {t('cloud.control.resume')}
                </button>
              )}
              <button
                type="button"
                onClick={() => onDelete(inst.id)}
                disabled={busy}
                className="btn btn-sm btn-danger"
                title={t('cloud.control.deleteResource')}
              >
                {t('cloud.control.deleteResource')}
              </button>
            </div>
          </div>
          )
        })}
      </div>
    </Module>
  )

  const commandBox = (cmd: string, id: string) => (
    <div className="mt-1.5 flex items-center gap-2 border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] p-2 font-mono text-[11px] text-[color:var(--color-ink)]">
      <code className="flex-1 overflow-x-auto">{cmd}</code>
      <button type="button" onClick={() => copy(cmd, id)} className="btn btn-sm shrink-0">
        <IconCopy size={12} />
        {copied === id ? t('cloud.control.copied') : t('cloud.control.copy')}
      </button>
    </div>
  )

  const currentProvider = inf.provider ?? (inf.url ? guessProvider(inf.url) : null)
  const activeProviderLabel =
    currentProvider === 'modal'
      ? t('recognition.provider.modal')
      : currentProvider === 'vast'
        ? t('recognition.provider.vast')
        : currentProvider === 'runpod'
          ? t('recognition.provider.runpod')
          : currentProvider === 'local'
            ? t('recognition.provider.local')
            : t('cloud.control.tabManual')

  const shows = (provider: Provider) => !onlyProvider || onlyProvider === provider
  // Only the four provider sections become fixed: the nested accordions (direct SSH, manual
  // tunnel) stay accordions inline too.
  const Section = inline ? InlineSection : Collapsible

  const body = (
      <div className={inline ? 'space-y-3' : 'space-y-3 p-3'}>
        {/* What Tabularium is using NOW, visible whichever panel is open: the question "what am I
            using?" must not require opening every tab to work it out (reproduced: a deploy
            started but not activated is invisible without this row). */}
        {/* Guided deploy: first, because it is the intent the window was opened with; "In use
            now" is the context, this is the task. */}
        {guided && !inline && (
          <div className="border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] p-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-2">
              <b className="font-semibold">
                {t('cloud.control.deployGuidedTitle', {
                  model: focusModelLabel || focusAdapterId || '',
                  provider: FOCUS_PROVIDER_LABEL[focusProvider ?? ''] ?? '',
                })}
              </b>
              <Badge tone="ok">{focusModelLabel || focusAdapterId}</Badge>
            </div>
            <p className="mt-0.5 text-[11px] text-[color:var(--color-ink-2)]">{t('cloud.control.deployGuidedHint')}</p>
          </div>
        )}
        {!inline && <div className="flex flex-wrap items-center gap-2 border border-[color:var(--color-rule-strong)] bg-[color:var(--color-panel)] p-2 text-[12px]">
          <span className="lbl !mb-0">{t('cloud.control.activeNowLabel')}</span>
          <Badge tone={inf.enabled ? 'ok' : 'neutral'}>
            {inf.enabled ? `${inf.model || '—'} · ${activeProviderLabel}` : t('cloud.control.activeNowDisabled')}
          </Badge>
        </div>}

        {/* --- Vast.ai --- */}
        {shows('vast') && <Section tab={t('cloud.control.tabVast')} defaultOpen={initialProvider === 'vast'} aux={
          vastSelected?.is_running && vastSelected.dph_total != null ? (
            <span className="mono text-[11px] font-semibold">
              {t('cloud.control.vastGuide.billing', { price: vastSelected.dph_total.toFixed(3) })}
            </span>
          ) : undefined
        }>
          {(() => {
            // The four stages, each derived from the true state (account, instance, remote log,
            // tunnel) and not from what was clicked: so a refresh cannot make them go backwards.
            const customPublish = guided && focusProvider === 'vast' && !!focusAdapterId?.startsWith('custom-')
            const recipe = vastModels.find((item) => item.adapter_id === vastAdapter)
            const accountDone = Boolean(vastAccount && vastSshKey?.exists && (vastKeySaved || vastApiKey.trim()) && !vastAccountEdit)
            const gpuDone = accountDone && Boolean(vastSelectedEndpoint)
            const serverDone = gpuDone && (vastPhase === 'ready' || inferenceOk)
            const preparing = Boolean(vastProvisionTarget)
            const accountChecking = vastAccountLoading && vastKeySaved && !vastAccount
            const accountState: ChecklistState = accountDone ? 'done' : 'active'
            const gpuState: ChecklistState = !accountDone ? 'waiting' : gpuDone ? 'done' : 'active'
            const serverState: ChecklistState = !gpuDone
              ? 'waiting'
              : serverDone
                ? 'done'
                : vastPhase === 'failed'
                  ? 'failed'
                  : 'active'
            const connState: ChecklistState = !serverDone ? 'waiting' : inferenceOk ? 'done' : 'active'
            const phaseLabel = t(`cloud.control.${phaseWord[vastPhase] ?? 'phaseStarting'}`)
            const localUrl = `http://127.0.0.1:${tunnelState.local_port || 8888}/v1`
            const selectInstance = (inst: RentedInstance) => {
              if (String(inst.id) === String(vastSelected?.id)) return
              setVastSelectedId(String(inst.id))
              setVastPhase('')
              setVastProvisionLog([])
              setVastOtherModel(null)
            }
            const searchForm = (
              <div className="mt-2 border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-3">
                <div className="grid gap-3 sm:grid-cols-3">
                  <Field label={t('cloud.control.gpuFilterLabel')} hint={t('cloud.control.gpuFilterHint')}>
                    <input value={vastGpu} onChange={(e) => setVastGpu(e.target.value)} placeholder="RTX 4090" className="fld fld-mono" />
                  </Field>
                  <Field label={t('cloud.control.vramLabel')} hint={t('cloud.control.vramHint')}>
                    <input type="number" min="0" step="1" value={vastVram} onChange={(e) => setVastVram(e.target.value)} className="fld fld-mono" />
                  </Field>
                  <Field label={t('cloud.control.maxPriceLabel')}>
                    <input type="number" min="0" step="0.01" value={vastMaxDph} onChange={(e) => setVastMaxDph(e.target.value)} placeholder="0.50" className="fld fld-mono" />
                  </Field>
                  <label className="flex items-center gap-2 text-[12px] sm:col-span-3">
                    <input type="checkbox" checked={vastDatacenter} onChange={(e) => setVastDatacenter(e.target.checked)} />
                    {t('cloud.control.datacenterOnly')}
                  </label>
                </div>
                <details className="mt-2">
                  <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                    {t('cloud.control.vastGuide.moreFilters')}
                  </summary>
                  <div className="mt-2 grid gap-3 sm:grid-cols-3">
                    <Field label={t('cloud.control.diskLabel')} hint={t('cloud.control.diskHint', { recommended: recommendedVastDiskGb, free: recipeFreeDiskGb })}>
                      <input type="number" min="10" value={vastDiskGb} onChange={(e) => setVastDiskGb(e.target.value)} className="fld fld-mono" />
                    </Field>
                    <Field label={t('cloud.control.netLabel')} hint={t('cloud.control.netHint')}>
                      <input type="number" min="0" step="10" value={vastNet} onChange={(e) => setVastNet(e.target.value)} placeholder="100" className="fld fld-mono" />
                    </Field>
                    <Field label={t('cloud.control.cudaLabel')} hint={t('cloud.control.cudaHint')}>
                      <input type="number" min="0" step="0.1" value={vastCuda} onChange={(e) => setVastCuda(e.target.value)} placeholder="12.4" className="fld fld-mono" />
                    </Field>
                    <label className="flex items-center gap-2 text-[12px] sm:col-span-3">
                      <input type="checkbox" checked={vastVerified} onChange={(e) => setVastVerified(e.target.checked)} />
                      {t('cloud.control.verifiedOnly')}
                    </label>
                  </div>
                </details>
                <p className="mt-2 text-[11px] text-[color:var(--color-ink-2)]">
                  {t('cloud.control.compatibilityFilter', {
                    model: selectedVastRecipe?.adapter_id ?? wantedAdapter,
                    vram: recommendedVastVramGb,
                    ram: recommendedVastHostRamGb,
                    disk: recommendedVastDiskGb,
                    compute: (selectedVastRecipe?.min_compute_capability ?? 7.5).toFixed(1),
                    cuda: recommendedVastCuda.toFixed(1),
                  })}
                </p>
                <button type="button" onClick={() => void handleSearchVast()} disabled={vastBusy || !selectedVastRecipe} className="btn btn-primary mt-3">
                  {vastBusy ? t('cloud.control.loading') : t('cloud.control.findOffers')}
                </button>
                {vastOffers.length > 0 && (
                  <div className="mt-3 divide-y divide-[color:var(--color-rule)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
                    {vastOffers.map((offer) => (
                      <div key={offer.id} className="flex flex-wrap items-center justify-between gap-3 p-2.5">
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-[color:var(--color-ink)]">{offer.num_gpus}× {offer.gpu_name || 'GPU'}</span>
                            {offer.verified && <Badge tone="ok">{t('cloud.control.verified')}</Badge>}
                            {offer.datacenter && <Badge tone="ok">{t('cloud.control.datacenter')}</Badge>}
                            <span className="mono text-[12px] font-semibold text-[color:var(--color-ink)]">
                              {offer.dph_total == null ? '—' : `$${offer.dph_total.toFixed(3)}/h`}
                            </span>
                          </div>
                          <div className="mono text-[11px] text-[color:var(--color-ink-2)]">
                            {t('cloud.control.offerSpecs', {
                              vram: offer.gpu_ram == null ? '—' : String(Math.round(offer.gpu_ram / 1024)),
                              disk: offer.disk_space == null ? '—' : String(Math.round(offer.disk_space)),
                              net: offer.inet_down == null ? '—' : String(Math.round(offer.inet_down)),
                            })}
                            {offer.cuda_max_good != null && ` · CUDA ${offer.cuda_max_good}`}
                            {offer.compute_cap != null && ` · sm_${(offer.compute_cap / 100).toFixed(1)}`}
                            {' · '}{offer.reliability == null ? '—' : `${(offer.reliability * 100).toFixed(1)}%`} · {offer.location || t('cloud.control.locationUnknown')}
                          </div>
                        </div>
                        <button type="button" onClick={() => void handleRentVast(offer)} disabled={vastBusy} className="btn btn-sm btn-primary">
                          {t('cloud.control.rent')}
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )

            return (
              <div className="space-y-2">
                {vastNotice && <Notice tone={inferenceOk ? 'ok' : vastPhase === 'failed' ? 'warn' : 'neutral'}>{vastNotice}</Notice>}
                <ol>
                  {/* 1 — Account */}
                  <ChecklistItem
                    n={1}
                    title={t('cloud.control.vastGuide.accountTitle')}
                    state={accountState}
                    stateLabel={
                      accountDone
                        ? t('cloud.control.vastGuide.accountOk')
                        : accountChecking
                          ? t('cloud.control.vastGuide.checking')
                          : t('cloud.control.vastGuide.accountTodo')
                    }
                    aux={accountDone ? (
                      <button type="button" className="btn btn-sm" onClick={() => setVastAccountEdit(true)}>
                        {t('cloud.control.vastGuide.change')}
                      </button>
                    ) : undefined}
                  >
                    {accountDone ? (
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge tone={vastAccount!.balance_ok ? 'ok' : 'warn'}>
                          {t('cloud.control.setupAccountOk', { email: vastAccount!.email || '—', balance: vastAccount!.balance.toFixed(2) })}
                        </Badge>
                        <Badge tone="ok">
                          {t('cloud.control.setupKeyReady', { fingerprint: `${vastSshKey!.fingerprint.slice(0, 18)}…` })}
                        </Badge>
                      </div>
                    ) : accountChecking ? (
                      <Progress indeterminate label={t('cloud.control.vastGuide.checking')} />
                    ) : (
                      <div className="space-y-2">
                        <p>
                          {t('cloud.control.vastGuide.accountBody')}{' '}
                          <a href="https://cloud.vast.ai/manage-keys/" target="_blank" rel="noopener noreferrer">
                            {t('cloud.control.vastGuide.openConsole')}
                          </a>
                        </p>
                        <div className="flex flex-wrap items-end gap-2">
                          <div className="min-w-[16rem] flex-1">
                            <Field
                              label={t('cloud.control.apiKeyLabel')}
                              hint={vastKeySaved ? t('cloud.control.keySavedHint') : t('cloud.control.apiKeyHint')}
                            >
                              <input
                                type="password"
                                value={vastApiKey}
                                onChange={(e) => setVastApiKey(e.target.value)}
                                placeholder={t('cloud.control.apiKeyPlaceholder')}
                                className="fld fld-mono"
                              />
                            </Field>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handleVastSetup().then(() => setVastAccountEdit(false))}
                            disabled={vastBusy || (!vastApiKey.trim() && !vastKeySaved)}
                            className="btn btn-primary"
                          >
                            {vastBusy ? t('cloud.control.setupRunning') : t('cloud.control.setupRun')}
                          </button>
                        </div>
                        {vastKeySaved && (
                          <div className="flex items-center gap-2">
                            <Badge tone="ok">{t('cloud.control.keySaved')}</Badge>
                            <button type="button" className="btn btn-sm" onClick={() => void handleForgetVastKey()}>
                              {t('cloud.control.forgetKey')}
                            </button>
                            {vastAccountEdit && (
                              <button type="button" className="btn btn-sm" onClick={() => setVastAccountEdit(false)}>
                                {t('cloud.control.vastGuide.keepKey')}
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    )}
                    {vastAccount && !vastAccount.balance_ok && (
                      <p className="mt-1 text-[color:var(--color-warn)]">{t('cloud.control.setupNoCredit')}</p>
                    )}
                  </ChecklistItem>

                  {/* 2 — GPU */}
                  <ChecklistItem
                    n={2}
                    title={t('cloud.control.vastGuide.gpuTitle')}
                    state={gpuState}
                    stateLabel={
                      gpuDone && vastSelected
                        ? vastSelected.label
                        : vastWaitingId !== null || vastInstances.some((inst) => !inst.is_running && /load|creat|unknown/i.test(inst.status))
                          ? t('cloud.control.vastGuide.gpuStarting')
                          : !vastLoaded && accountDone
                            ? t('cloud.control.loading')
                            : t('cloud.control.vastGuide.gpuTodo')
                    }
                  >
                    {accountDone && (
                      <div className="space-y-2">
                        {!vastLoaded && <Progress indeterminate label={t('cloud.control.loading')} />}
                        {vastWaitingId !== null && (
                          <div>
                            <Progress indeterminate label={t('cloud.control.vastGuide.gpuStarting')} />
                            <p className="mt-1 text-[11px]">{t('cloud.control.vastGuide.gpuStartingBody', { id: String(vastWaitingId) })}</p>
                          </div>
                        )}
                        {vastInstances.length > 0 ? (
                          <div className="divide-y divide-[color:var(--color-rule)] border border-[color:var(--color-rule)]">
                            {vastInstances.map((inst) => {
                              const chosen = String(inst.id) === String(vastSelected?.id)
                              return (
                                <div
                                  key={inst.id}
                                  className={`flex flex-wrap items-center gap-3 p-2.5 ${chosen ? 'bg-[color:var(--color-sig-wash)]' : 'bg-[color:var(--color-sheet)]'}`}
                                >
                                  {vastInstances.length > 1 && (
                                    <input
                                      type="radio"
                                      name="vast-instance"
                                      checked={chosen}
                                      onChange={() => selectInstance(inst)}
                                      aria-label={t('cloud.control.vastGuide.useInstance', { id: String(inst.id) })}
                                    />
                                  )}
                                  <div className="min-w-0 flex-1">
                                    <div className="flex flex-wrap items-center gap-2">
                                      <span className="font-bold text-[color:var(--color-ink)]">{inst.label}</span>
                                      <Badge tone={statusTone(inst.is_running, inst.status)}>{statusLabel(inst.status)}</Badge>
                                      {inst.dph_total != null && (
                                        <span className="mono text-[11px] font-semibold text-[color:var(--color-ink)]">${inst.dph_total.toFixed(3)}/h</span>
                                      )}
                                      {inst.cost_estimate && (
                                        <span className="mono text-[11px]">
                                          {t('cloud.control.costSoFar', { cost: inst.cost_estimate.estimated_usd.toFixed(2) })}
                                        </span>
                                      )}
                                    </div>
                                    <div className="mono mt-0.5 text-[11px] text-[color:var(--color-ink-3)]">
                                      ID {inst.id}
                                      {effectiveEndpoint(inst) && ` · SSH ${effectiveEndpoint(inst)!.host}:${effectiveEndpoint(inst)!.port}`}
                                      {inst.ssh_via === 'proxy' && ` · ${t('cloud.control.sshViaProxy')}`}
                                    </div>
                                  </div>
                                  <div className="flex flex-wrap gap-2">
                                    {inst.is_running ? (
                                      <button type="button" onClick={() => void handleControlVast(inst.id, 'stop')} disabled={vastBusy} className="btn btn-sm" title={t('cloud.control.pauseTitle')}>
                                        {t('cloud.control.pause')}
                                      </button>
                                    ) : (
                                      <button type="button" onClick={() => void handleControlVast(inst.id, 'start')} disabled={vastBusy} className="btn btn-sm btn-primary">
                                        {t('cloud.control.resume')}
                                      </button>
                                    )}
                                    <button type="button" onClick={() => void handleControlVast(inst.id, 'delete')} disabled={vastBusy} className="btn btn-sm btn-danger">
                                      {t('cloud.control.deleteResource')}
                                    </button>
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        ) : (
                          vastLoaded && <p>{t('cloud.control.vastGuide.noInstances')}</p>
                        )}
                        {vastInstances.length > 0 ? (
                          <details>
                            <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                              {t('cloud.control.vastGuide.rentAnother')}
                            </summary>
                            {searchForm}
                          </details>
                        ) : (
                          vastLoaded && searchForm
                        )}
                        {vastNeedsDirectOverride && <p className="text-[11px] text-[color:var(--color-warn)]">{t('cloud.control.vastGuide.proxyHint')}</p>}
                      </div>
                    )}
                  </ChecklistItem>

                  {/* 3 — Server */}
                  <ChecklistItem
                    n={3}
                    title={t('cloud.control.vastGuide.serverTitle', { model: focusModelLabel || recipe?.hf_repo || vastAdapter })}
                    state={serverState}
                    stateLabel={
                      !gpuDone
                        ? t('cloud.control.vastGuide.waitingGpu')
                        : serverDone
                          ? t('cloud.control.phaseReady')
                          : vastProbing
                            ? t('cloud.control.vastGuide.checking')
                            : preparing
                              ? phaseLabel
                              : vastPhase === 'failed'
                                ? t('cloud.control.phaseFailed')
                                : t('cloud.control.vastGuide.serverTodo')
                    }
                  >
                    {gpuDone && vastSelected && (
                      <div className="space-y-2">
                        {!guided && (
                          <div className="grid gap-2 sm:grid-cols-2">
                            <Field label={t('cloud.control.modelLabel')} hint={t('cloud.control.modelHint')}>
                              <select value={vastAdapter} onChange={(e) => setVastAdapter(e.target.value)} className="fld fld-mono" disabled={preparing}>
                                {vastModels.map((item) => (
                                  <option key={item.adapter_id} value={item.adapter_id}>{item.hf_repo}</option>
                                ))}
                              </select>
                            </Field>
                            <Field label={t('cloud.control.modelCustom')} hint={t('cloud.control.modelCustomHint')}>
                              <input value={vastModelCustom} onChange={(e) => setVastModelCustom(e.target.value)} placeholder="org/checkpoint" className="fld fld-mono" disabled={preparing} />
                            </Field>
                          </div>
                        )}
                        {recipe?.needs_own_image && (
                          <p className="text-[11px]">{t('cloud.control.modelOwnImage', { image: recipe.docker_image })}</p>
                        )}
                        {preparing ? (
                          <div>
                            <Progress indeterminate label={phaseLabel} />
                            <p className="mt-1 text-[11px]">{t('cloud.control.vastGuide.preparingBody')}</p>
                          </div>
                        ) : serverDone ? (
                          <p>{t('cloud.control.vastGuide.serverReadyBody')}</p>
                        ) : (
                          <div>
                            {vastOtherModel && (
                              <p className="mb-1 text-[color:var(--color-warn)]">
                                {t(`cloud.control.vastGuide.otherModel.${vastOtherModel.state}`, { model: vastOtherModel.adapterId })}
                              </p>
                            )}
                            {!vastProbing && <p>{t(customPublish ? 'cloud.control.vastGuide.publishBody' : 'cloud.control.vastGuide.serverBody')}</p>}
                            <button
                              type="button"
                              className="btn btn-primary mt-2"
                              disabled={vastBusy || tunnelBusy || vastProbing}
                              onClick={() => void (customPublish ? handlePublishVast(vastSelected) : handleProvisionVast(vastSelected))}
                            >
                              {vastBusy
                                ? t('cloud.control.setupRunning')
                                : customPublish
                                  ? t('cloud.control.publishCheckpoint')
                                  : vastPhase === 'failed'
                                    ? t('cloud.control.vastGuide.retry')
                                    : t('cloud.control.vastGuide.prepareCta')}
                            </button>
                          </div>
                        )}
                        {vastProvisionLog.length > 0 && (
                          <details open={preparing || (vastPhase === 'failed' && !vastOtherModel)}>
                            <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
                              {t('cloud.control.provisionLogLabel')}
                            </summary>
                            <pre className="mono mt-1 max-h-56 overflow-auto whitespace-pre-wrap border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[11px] leading-[1.5]">
                              {vastProvisionLog.join('\n')}
                            </pre>
                          </details>
                        )}
                      </div>
                    )}
                  </ChecklistItem>

                  {/* 4 — Connessione */}
                  <ChecklistItem
                    n={4}
                    title={t('cloud.control.vastGuide.connTitle')}
                    state={connState}
                    stateLabel={
                      inferenceOk
                        ? t('cloud.control.inferenceOn')
                        : tunnelState.running
                          ? t('cloud.control.connectionChecking')
                          : t('cloud.control.tunnelClosed')
                    }
                  >
                    {serverDone && (
                      inferenceOk ? (
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="mono text-[11px]">{localUrl}</span>
                          <Link to="/riconosci" className="btn btn-primary no-underline">{t('modelsHub.goRecognize')}</Link>
                          <button type="button" className="btn btn-sm" disabled={tunnelBusy} onClick={() => void handleStopTunnel()}>
                            {t('cloud.control.vastGuide.disconnect')}
                          </button>
                        </div>
                      ) : tunnelState.running ? (
                        <div>
                          <Progress indeterminate label={t('cloud.control.connectionChecking')} />
                          <p className="mt-1 text-[11px]">{t('cloud.control.endpointVerifying', { url: localUrl })}</p>
                        </div>
                      ) : (
                        <div>
                          <p>{t('cloud.control.vastGuide.connBody')}</p>
                          <button
                            type="button"
                            className="btn btn-primary mt-2"
                            disabled={tunnelBusy || !vastSelected}
                            onClick={() => vastSelected && void handleConnectVast(vastSelected)}
                          >
                            {tunnelBusy ? t('cloud.control.starting') : t('cloud.control.connect')}
                          </button>
                        </div>
                      )
                    )}
                  </ChecklistItem>
                </ol>

                {/* The ways out for when the automatic one is not enough: direct endpoint
                    (Vast.ai does not publish the IP), manual tunnel, runner pinned to another
                    commit. */}
                <Collapsible
                  key={vastNeedsDirectOverride ? 'adv-open' : 'adv'}
                  tab={t('cloud.control.vastGuide.advanced')}
                  quiet
                  defaultOpen={vastNeedsDirectOverride}
                >
                  <div className="space-y-4">
                    <div className="grid gap-3 sm:grid-cols-2">
                      <p className="text-[12px] font-semibold sm:col-span-2">{t('cloud.control.directSshTitle')}</p>
                      <p className="text-[12px] text-[color:var(--color-ink-2)] sm:col-span-2">{t('cloud.control.directSshHint')}</p>
                      <Field label={t('cloud.control.directHostLabel')} hint={t('cloud.control.directHostHint')}>
                        <input value={vastDirectHost} onChange={(e) => setVastDirectHost(e.target.value)} placeholder="173.239.92.155" className="fld fld-mono" />
                      </Field>
                      <Field label={t('cloud.control.directPortLabel')} hint={t('cloud.control.directPortHint')}>
                        <input value={vastDirectPort} onChange={(e) => setVastDirectPort(e.target.value)} placeholder="41934" className="fld fld-mono" />
                      </Field>
                      <div className="flex items-end gap-2 sm:col-span-2">
                        <button type="button" onClick={() => void handleCheckDirectSsh()} disabled={vastDirectChecking || !vastDirectHost.trim() || !vastDirectPort.trim()} className="btn btn-sm">
                          {vastDirectChecking ? t('cloud.control.sshChecking') : t('cloud.control.sshCheckRun')}
                        </button>
                        <button type="button" onClick={() => { setVastDirectHost(''); setVastDirectPort('') }} disabled={vastDirectChecking || (!vastDirectHost.trim() && !vastDirectPort.trim())} className="btn btn-sm">
                          {t('cloud.control.directSshClear')}
                        </button>
                      </div>
                    </div>
                    <div className="grid gap-3 border-t border-[color:var(--color-rule)] pt-3 sm:grid-cols-2">
                      <p className="text-[12px] font-semibold sm:col-span-2">{t('cloud.control.manualTunnelTitle')}</p>
                      <p className="text-[12px] text-[color:var(--color-ink-2)] sm:col-span-2">{t('cloud.control.manualTunnelHint')}</p>
                      <Field label={t('cloud.control.hostLabel')} hint={t('cloud.control.hostHint')}>
                        <input value={sshHost} onChange={(e) => setSshHost(e.target.value)} placeholder="ssh5.vast.ai" disabled={tunnelState.running} className="fld fld-mono" />
                      </Field>
                      <Field label={t('cloud.control.portLabel')} hint={t('cloud.control.portHint')}>
                        <input value={sshPort} onChange={(e) => setSshPort(e.target.value)} placeholder="38291" disabled={tunnelState.running} className="fld fld-mono" />
                      </Field>
                      <Field label={t('cloud.control.userLabel')} hint={t('cloud.control.userHint')}>
                        <input value={sshUser} onChange={(e) => setSshUser(e.target.value)} placeholder="root" disabled={tunnelState.running} className="fld fld-mono" />
                      </Field>
                      <div className="flex items-end">
                        {tunnelState.running ? (
                          <button type="button" onClick={() => void handleStopTunnel()} disabled={tunnelBusy} className="btn btn-danger w-full">
                            {tunnelBusy ? t('cloud.control.stopping') : t('cloud.control.stop')}
                          </button>
                        ) : (
                          <button type="button" onClick={() => void handleStartTunnel()} disabled={tunnelBusy} className="btn btn-primary w-full">
                            {tunnelBusy ? t('cloud.control.starting') : t('cloud.control.start')}
                          </button>
                        )}
                      </div>
                    </div>
                    {showMonkeyRunner && (
                      <div className="border-t border-[color:var(--color-rule)] pt-3">
                        <Field label={t('cloud.control.monkeyRefLabel')} hint={t('cloud.control.monkeyRefHint')}>
                          <input value={vastMonkeyRef} onChange={(e) => setVastMonkeyRef(e.target.value)} className="fld fld-mono" />
                        </Field>
                      </div>
                    )}
                  </div>
                </Collapsible>
              </div>
            )
          })()}
        </Section>}

        {/* --- RunPod --- */}
        {shows('runpod') && <Section tab={t('cloud.control.tabRunpod')} defaultOpen={initialProvider === 'runpod'}>
          <div className="space-y-3">
            <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('cloud.control.runpodBody')}</p>

            {guided && focusProvider === 'runpod' && (
              <div className="border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet-dim)] p-2 text-[12px]">
                <span className="lbl">{t('cloud.control.modelLabel')}</span>
                <div className="mt-1 font-semibold">{focusModelLabel || focusAdapterId}</div>
                <p className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">{t('cloud.control.guidedModelHint')}</p>
              </div>
            )}

            {runpodNotice && (
              <div className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px]">
                {runpodNotice}
              </div>
            )}

            <div className="flex gap-2">
              <div className="flex-1">
                <Field label={t('cloud.control.runpodKeyLabel')} hint={t('cloud.control.runpodKeyHint')}>
                  <input
                    type="password"
                    value={runpodApiKey}
                    onChange={(e) => setRunpodApiKey(e.target.value)}
                    placeholder={t('cloud.control.apiKeyPlaceholder')}
                    className="fld fld-mono"
                  />
                </Field>
              </div>
              <div className="flex items-end">
                <button type="button" onClick={() => void handleLoadRunpod()} disabled={runpodBusy} className="btn btn-primary">
                  {runpodBusy ? t('cloud.control.loading') : t('cloud.control.load')}
                </button>
              </div>
            </div>

            {runpodPods.length > 0 &&
              renderInstanceList(
                runpodPods,
                runpodBusy,
                (pod) => void handleUseRunpodProxy(pod),
                t('cloud.control.runpodUseProxy'),
                (id) => void handleControlRunpod(id, 'start'),
                (id) => void handleControlRunpod(id, 'stop'),
                (id) => void handleControlRunpod(id, 'delete'),
              )}

            <details>
              <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
                {t('cloud.control.runpodSetupTitle')}
              </summary>
              <div className="mt-2 space-y-2 text-[12px] text-[color:var(--color-ink-2)]">
                <p>{t('cloud.control.runpodSetupBody')}</p>
                {commandBox('export MONKEYOCR_REF=COMMIT_O_TAG_MONKEYOCR_VERIFICATO; export TABULARIUM_REF=COMMIT_O_TAG_TABULARIUM_VERIFICATO; export TABULARIUM_SERVER_API_KEY=TOKEN_DEL_SERVER; curl -fsSL "https://raw.githubusercontent.com/nbadino/tabularium/${TABULARIUM_REF}/scripts/cloud/setup_cloud_vllm.sh" | bash -s -- --port 8888 --ref "$MONKEYOCR_REF"', 'runpod-setup')}
              </div>
            </details>
          </div>
        </Section>}

        {/* --- Modal serverless --- */}
        {shows('modal') && <Section
          tab={t('cloud.control.tabModal')}
          // It opens even when the template last looked at (deploy in progress or just done) is
          // not the one active for inference: it must not vanish from view on a refresh (see the
          // comment on modalTemplate).
          defaultOpen={initialProvider === 'modal' || effectiveModalTemplate !== 'monkeyocrv2'}
          aux={<Badge tone={modalStatus?.token ? 'ok' : 'neutral'}>{modalStatus?.token ? t('cloud.control.modalTokenOk') : t('cloud.control.modalTokenMissing')}</Badge>}
        >
          <div className="space-y-3">
            <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('cloud.control.modalBody')}</p>

            <div>
              <span className="lbl !mb-1">{t('cloud.control.modalModelLabel')}</span>
              <div className="flex flex-wrap gap-1.5">
                {(guided
                  ? MODAL_TEMPLATES.filter((tpl) => tpl.id === (TEMPLATE_BY_ADAPTER[focusAdapterId ?? ''] ?? 'monkeyocrv2'))
                  : MODAL_TEMPLATES
                ).map((tpl) => (
                  <button
                    key={tpl.id}
                    type="button"
                    onClick={() => setModalTemplate(tpl.id)}
                    disabled={!!runningTask || publishingCheckpoint}
                    className={`btn btn-sm ${effectiveModalTemplate === tpl.id ? 'btn-primary' : ''}`}
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>

            {effectiveModalTemplate === 'paddleocr-vl' && (
              <p className="border border-[color:var(--color-warn-rule)] bg-[color:var(--color-warn-wash)] p-2 text-[12px] text-[color:var(--color-warn)]">
                {t('cloud.control.modalPaddleCaveat')}
              </p>
            )}
            {effectiveModalTemplate === 'monkeyocrv2' && (
              <p className="border border-[color:var(--color-ok)] bg-[color:var(--color-ok-wash)] p-2 text-[12px] text-[color:var(--color-ok)]">
                {t('cloud.control.modalMonkeyPerformance')}
              </p>
            )}
            {effectiveModalTemplate === 'mineru' && (
              <p className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[12px] text-[color:var(--color-ink-2)]">
                {t('cloud.control.modalMineruCaveat')}
              </p>
            )}
            {effectiveModalTemplate === 'unlimited-ocr' && (
              <p className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[12px] text-[color:var(--color-ink-2)]">
                {t('cloud.control.modalUnlimitedCaveat')}
              </p>
            )}

            <label className="flex cursor-pointer items-start gap-2 border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2 text-[12px]">
              <input
                type="checkbox"
                checked={modalKeepWarm}
                onChange={(event) => {
                  const value = event.target.checked
                  setModalKeepWarm(value)
                  try {
                    localStorage.setItem(MODAL_KEEP_WARM_KEY, value ? '1' : '0')
                  } catch {
                    /* storage not available: the choice holds for the session */
                  }
                }}
              />
              <span>
                <span className="block font-semibold">{t('cloud.control.modalKeepWarm')}</span>
                <span className="block text-[color:var(--color-ink-3)]">{t('cloud.control.modalKeepWarmHint')}</span>
              </span>
            </label>

            {modalNotice && (
              <div className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-3 py-2 text-[12px]">
                {modalNotice}
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              {!modalStatus?.token && !runningTask && (
                <button type="button" onClick={() => void handleModalSetup()} disabled={modalBusy || !modalStatus?.cli} className="btn btn-primary">
                  {t('cloud.control.modalConnect')}
                </button>
              )}
              {modalStatus?.token && !runningTask && (
                <div>
                  <button type="button" onClick={() => void (publishingCheckpoint ? handleModalPublish() : handleModalDeploy())} disabled={modalBusy} className="btn btn-primary">
                    {publishingCheckpoint
                      ? t('cloud.control.modalPublishCheckpoint')
                      : modalStatus.endpoint ? t('cloud.control.modalRedeploy') : t('cloud.control.modalDeploy')}
                  </button>
                  {!modalStatus.endpoint && !publishingCheckpoint && (
                    <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">{t('cloud.control.modalDeployHint')}</p>
                  )}
                  {publishingCheckpoint && (
                    <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">{t('cloud.control.modalPublishCheckpointHint')}</p>
                  )}
                </div>
              )}
              {modalStatus?.token && modalStatus?.endpoint && !runningTask && (
                <button type="button" onClick={() => void handleModalStop()} disabled={modalBusy} className="btn btn-sm btn-danger">
                  {t('cloud.control.modalStop')}
                </button>
              )}
              {runningTask && (
                <Badge tone="progress">
                  {runningTask.kind === 'setup' ? t('cloud.control.modalWaitingBrowser') : t('cloud.control.modalDeploying')}
                </Badge>
              )}
              {modalStatus?.task?.done && (
                <Badge tone={modalStatus.task.ok ? 'ok' : 'warn'}>
                  {modalStatus.task.ok ? t('cloud.control.modalTaskDone') : t('cloud.control.modalTaskFailed')}
                </Badge>
              )}
              {!modalStatus?.cli && <span className="text-[12px] text-[color:var(--color-warn)]">{t('cloud.control.modalCliMissing')}</span>}
            </div>

            {modalStatus?.endpoint && (
              <div className="space-y-2 border border-[color:var(--color-rule)] p-3">
                <span className="lbl">{t('cloud.control.modalEndpoint')}</span>
                <div className="mono overflow-x-auto text-[11px] text-[color:var(--color-ink)]">
                  {modalStatus.endpoint.replace(/\/$/, '') + '/v1'}
                </div>
                <button type="button" onClick={() => void handleUseModalEndpoint()} className="btn btn-primary btn-sm">
                  {t('cloud.control.modalUseEndpoint')}
                </button>
              </div>
            )}

            <Field label={t('cloud.control.modalKeyLabel')} hint={t('cloud.control.modalKeyHint')}>
              <input type="password" value={modalApiKey} onChange={(e) => setModalApiKey(e.target.value)} className="fld fld-mono" />
            </Field>

            {modalStatus?.task && modalStatus.task.log.length > 0 && (
              <Module tab={t('cloud.control.modalLog')} quiet flush>
                <pre className="mono max-h-48 overflow-auto p-2 text-[11px] leading-relaxed">
                  {modalStatus.task.log.join('\n')}
                </pre>
              </Module>
            )}

            <details>
              <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-3)]">
                {t('cloud.control.modalSetupTitle')}
              </summary>
              <p className="mt-2 text-[12px] text-[color:var(--color-ink-2)]">{t('cloud.control.modalSetupBody')}</p>
            </details>
          </div>
        </Section>}

        {/* --- Manuale --- */}
        {shows('manual') && <Section tab={t('cloud.control.tabManual')} defaultOpen={initialProvider === 'manual'}>
          <div className="space-y-3">
            <p className="text-[12px] text-[color:var(--color-ink-2)]">{t('cloud.control.manualBody')}</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="sm:col-span-2">
                <Field label={t('cloud.control.urlLabel')} hint={t('cloud.control.urlHint')}>
                  <input
                    value={manualUrl}
                    onChange={(e) => setManualUrl(e.target.value)}
                    placeholder="https://<POD_ID>-8888.proxy.runpod.net/v1"
                    className="fld fld-mono"
                  />
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label={t('cloud.card.modelLabel')} hint={t('cloud.card.modelHint')}>
                  <input
                    value={manualModel}
                    onChange={(e) => setManualModel(e.target.value)}
                    placeholder="Unlimited-OCR"
                    className="fld fld-mono"
                  />
                </Field>
              </div>
              <div className="sm:col-span-2">
                <Field label={t('cloud.control.directKeyLabel')}>
                  <input
                    type="password"
                    value={manualKey}
                    onChange={(e) => setManualKey(e.target.value)}
                    placeholder={t('cloud.control.directKeyPlaceholder')}
                    className="fld fld-mono"
                  />
                </Field>
              </div>
              <div className="flex justify-end sm:col-span-2">
                <button type="button" onClick={() => void handleSaveManual()} className="btn btn-primary">
                  {t('cloud.control.saveApply')}
                </button>
              </div>
            </div>
          </div>
        </Section>}
      </div>
  )

  if (inline) return body
  return (
    <Modal title={t('cloud.control.title')} onClose={onClose} wide>
      {body}
    </Modal>
  )
}
