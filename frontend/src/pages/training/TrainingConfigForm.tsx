/** Model recipe first, then automatic rental or an existing training GPU. */
import { useQuery } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router'
import { useConfirm } from '../../app/confirm'
import { IconPlayground } from '../../app/icons'
import { useLiveAnnounce } from '../../app/LiveAnnouncer'
import { projectPath } from '../../app/projectPaths'
import {
  Badge,
  Collapsible,
  ErrorNotice,
  Field,
  Module,
  Notice,
  Select,
  SkeletonLines,
} from '../../app/ui'
import { useI18n } from '../../i18n'
import { apiGet, apiPost } from '../../lib/api'
import { DEFAULT_MODEL_ID } from '../../lib/constants'
import { describeError } from '../../lib/errors'
import { POLLING_QUERY_DEFAULTS, queryKeys } from '../../lib/queries'
import type {
  AutoTrainingJob,
  Project,
  TrainConfigBody,
  TrainingPreflight,
  TrainRecipeInfo,
} from '../../lib/types'
import { familyLabel, trainTypeLabel } from '../../lib/vocab'
import { BASE_CFG, MONKEYOCR_8GB, recipeDefaults } from './presets'

type Executor = NonNullable<TrainConfigBody['executor']>

const EXECUTORS: readonly Executor[] = ['local', 'vast', 'runpod', 'ssh']

function NumField({
  label,
  hint,
  value,
  onChange,
  step = 1,
}: {
  label: string
  hint?: string
  value: number
  onChange: (v: number) => void
  step?: number
}) {
  return (
    <Field label={label} hint={hint}>
      <input
        type="number"
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        className="fld fld-mono"
      />
    </Field>
  )
}

interface VastInstance {
  id: number | string
  label: string
  is_running: boolean
  status: string
  dph_total: number | null
  ssh_host: string | null
  ssh_port: number | null
}

interface ManualRentalState {
  instanceId: number
  gpuName: string | null
  dphTotal: number | null
  status: string
  sshReady: boolean
  sshHost: string | null
  sshPort: number | null
  polling: boolean
  timedOut: boolean
  pollError: boolean
}

/**
 * The account's Vast.ai instances, when the key is already in the vault: choosing a GPU already
 * being paid for is worth more than copying its host and port again.
 */
function VastInstancePicker({
  host,
  onPick,
}: {
  host: string
  onPick: (inst: VastInstance) => void
}) {
  const { t } = useI18n()
  const [state, setState] = useState<'loading' | 'nokey' | 'ready' | 'error'>('loading')
  const [items, setItems] = useState<VastInstance[]>([])
  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const secret = await apiGet<{ configured: boolean }>('/system/secrets/vast_api_key')
        if (!secret.configured) {
          if (alive) setState('nokey')
          return
        }
        const res = await apiPost<{ items: VastInstance[] }>('/system/cloud/vast/instances', {
          credential_ref: 'vault:vast_api_key',
        })
        if (!alive) return
        setItems(res.items)
        setState('ready')
      } catch {
        if (alive) setState('error')
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  if (state === 'loading') return <SkeletonLines lines={4} label={t('common.loading')} />
  if (state === 'nokey' || state === 'error') {
    return (
      <p className="text-[12px] text-[color:var(--color-ink-2)]">
        {t(state === 'nokey' ? 'training.where.vastNoKey' : 'training.where.vastError')}{' '}
        <Link to="/models">{t('training.where.openModels')}</Link>
      </p>
    )
  }
  const running = items.filter((inst) => inst.is_running && inst.ssh_host && inst.ssh_port)
  if (running.length === 0) {
    return (
      <p className="text-[12px] text-[color:var(--color-ink-2)]">
        {t('training.where.vastNone')} <Link to="/models">{t('training.where.openModels')}</Link>
      </p>
    )
  }
  return (
    <div className="divide-y divide-[color:var(--color-rule)] border border-[color:var(--color-rule)]">
      {running.map((inst) => {
        const chosen = inst.ssh_host === host
        return (
          <div
            key={inst.id}
            className={`flex flex-wrap items-center gap-3 p-2 ${chosen ? 'bg-[color:var(--color-sig-wash)]' : ''}`}
          >
            <div className="min-w-0 flex-1">
              <span className="font-semibold">{inst.label}</span>
              {inst.dph_total != null && (
                <span className="mono ml-2 text-[11px]">${inst.dph_total.toFixed(3)}/h</span>
              )}
              <div className="mono text-[11px] text-[color:var(--color-ink-3)]">
                ID {inst.id} · {inst.ssh_host}:{inst.ssh_port}
              </div>
            </div>
            {chosen ? (
              <Badge tone="ok">{t('training.where.instanceChosen')}</Badge>
            ) : (
              <button type="button" className="btn btn-sm" onClick={() => onPick(inst)}>
                {t('training.where.useInstance')}
              </button>
            )}
          </div>
        )
      })}
    </div>
  )
}

interface TrainingConfigFormProps {
  hideProject?: boolean
  projects: Project[]
  projectId: number | ''
  cfg: TrainConfigBody
  busy: boolean
  isActive: boolean
  datasetReady: boolean
  stopArmed: boolean
  /** This machine has a visible NVIDIA GPU (nvidia-smi). */
  localGpu: boolean
  /** The backend's preliminary checks on the current configuration. */
  preflight: TrainingPreflight | null
  /** Why the checks could not run: a value out of range, or no answer. */
  preflightError?: unknown
  preflightLoading: boolean
  onProjectChange: (pid: number | '') => void
  onConfigChange: (patch: Partial<TrainConfigBody>) => void
  onStart: () => void
  onStop: () => void
  autoJob: AutoTrainingJob | null
  autoBusy: boolean
  autoCancelBusy?: boolean
  autoError: unknown
  onAutoStart: (
    maxDph: number,
    hosts: {
      datacenterOnly: boolean
      verifiedOnly: boolean
      goldEval: boolean
      goldEvalMinutes: number
    },
  ) => void
  onAutoCancel: () => void
}

/** The effective destination: "Local" without a GPU is not a choice, it is an empty default. */
export function effectiveExecutor(cfg: TrainConfigBody, localGpu: boolean): Executor | null {
  const chosen = cfg.executor ?? 'local'
  return chosen === 'local' && !localGpu ? null : chosen
}

export default function TrainingConfigForm({
  hideProject = false,
  projects,
  projectId,
  cfg,
  busy,
  isActive,
  datasetReady,
  stopArmed,
  localGpu,
  preflight,
  preflightError,
  preflightLoading,
  onProjectChange,
  onConfigChange,
  onStart,
  onStop,
  autoJob,
  autoBusy,
  autoCancelBusy = false,
  autoError,
  onAutoStart,
  onAutoCancel,
}: TrainingConfigFormProps) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const set = onConfigChange
  const [recipes, setRecipes] = useState<TrainRecipeInfo[]>([])
  const [vastKeyOk, setVastKeyOk] = useState<boolean | null>(null)
  useEffect(() => {
    apiGet<{ items: TrainRecipeInfo[] }>('/system/train-recipes')
      .then((o) => setRecipes(o.items))
      .catch(() => {})
    apiGet<{ configured: boolean }>('/system/secrets/vast_api_key')
      .then((s) => setVastKeyOk(s.configured))
      .catch(() => setVastKeyOk(null))
  }, [])
  const recipe =
    recipes.find((r) => r.adapter_id === cfg.adapter_id) ??
    recipes.find((r) => r.adapter_id === DEFAULT_MODEL_ID)
  // `planned`/`inference-only` stay in the list: explaining the reason is better than hiding them
  // and letting people believe the model does not exist.
  const recipeItems = recipes.filter((r) => r.trainable || r.maturity === 'planned')
  const recipeReady = recipe != null && recipe.trainable && recipe.script_ready

  const chooseAdapter = (adapterId: string) => {
    const next = recipes.find((r) => r.adapter_id === adapterId)
    if (!next) return
    const trainType =
      (next.train_types.includes(cfg.train_type ?? 'lora')
        ? cfg.train_type
        : next.train_types[0]) ?? 'lora'
    set(recipeDefaults(next, trainType as 'lora' | 'full'))
  }

  const chooseTrainType = (trainType: 'lora' | 'full') => {
    if (recipe) set(recipeDefaults(recipe, trainType))
    else set({ train_type: trainType })
  }
  const [rentBusy, setRentBusy] = useState(false)
  const [rentNotice, setRentNotice] = useState<string | null>(null)
  const [rentError, setRentError] = useState<unknown>(null)
  const [manualRental, setManualRental] = useState<ManualRentalState | null>(null)
  const [destroyBusy, setDestroyBusy] = useState(false)
  const [rentDph, setRentDph] = useState('1')
  const [rentVram, setRentVram] = useState('16')
  // The budget is the decision the user can really make; the backend chooses the rest (GPU,
  // image, environment) within that cap.
  const [autoDph, setAutoDph] = useState(
    () => window.localStorage.getItem('tabularium.training.maxDph') || '1',
  )
  // Datacenter (Secure Cloud) hosts only: remembered like the budget.
  const [autoDatacenter, setAutoDatacenter] = useState(() => {
    try {
      return window.localStorage.getItem('tabularium.training.datacenterOnly') === '1'
    } catch {
      return false
    }
  })
  const [autoVerified, setAutoVerified] = useState(() => {
    try {
      return window.localStorage.getItem('tabularium.training.verifiedOnly') === '1'
    } catch {
      return false
    }
  })
  const [autoGold, setAutoGold] = useState(() => {
    try {
      return window.localStorage.getItem('tabularium.training.goldEval') !== '0'
    } catch {
      return true
    }
  })
  const [autoGoldMinutes, setAutoGoldMinutes] = useState('60')
  const [showAutoLogs, setShowAutoLogs] = useState(false)
  const [manualOpen, setManualOpen] = useState(() => Boolean(cfg.resume_run_id))

  useEffect(() => {
    if (cfg.resume_run_id) setManualOpen(true)
  }, [cfg.resume_run_id])

  const announce = useLiveAnnounce()

  const autoJobPhaseText = autoJob
    ? t(
        autoJob.phase === 'rent'
          ? 'training.auto.phaseRent'
          : autoJob.phase === 'ssh'
            ? 'training.auto.phaseSsh'
            : autoJob.phase === 'env'
              ? 'training.auto.phaseEnv'
              : autoJob.phase === 'train'
                ? 'training.auto.phaseTrain'
                : autoJob.phase === 'training'
                  ? 'training.auto.phaseTraining'
                  : 'training.auto.phaseDone',
      )
    : ''
  useEffect(() => {
    const key = 'training-config-auto-job'
    if (!autoJob) {
      announce('', { dedupeKey: key })
      return
    }
    announce(autoJobPhaseText, {
      dedupeKey: key,
      politeness: autoJob.state === 'failed' ? 'assertive' : 'polite',
    })
  }, [autoJob, autoJobPhaseText, announce])

  const manualRentalStatusText = manualRental
    ? manualRental.sshReady && manualRental.sshHost
      ? t('training.where.rentSshReady', {
          host: manualRental.sshHost,
          port: String(manualRental.sshPort ?? 22),
        })
      : manualRental.timedOut
        ? t('training.where.rentTimeout')
        : t('training.where.rentSshWaiting', { status: manualRental.status })
    : ''
  useEffect(() => {
    const key = 'training-config-manual-rental'
    if (!manualRental) {
      announce('', { dedupeKey: key })
      return
    }
    announce(manualRentalStatusText, {
      dedupeKey: key,
      politeness: manualRental.timedOut ? 'assertive' : 'polite',
    })
  }, [manualRental, manualRentalStatusText, announce])

  // Poll the manually rented Vast.ai instance over POST until SSH is ready or timeout expires.
  // Transient polling errors are retried without ever auto-deleting the instance.
  const manualRentalAttemptsRef = useRef(0)
  const manualRentalPolling = Boolean(manualRental?.polling)
  const manualRentalInstanceId = manualRental?.instanceId ?? null

  useEffect(() => {
    if (manualRentalPolling) {
      manualRentalAttemptsRef.current = 0
    }
  }, [manualRentalInstanceId, manualRentalPolling])

  const manualRentalQuery = useQuery({
    queryKey: queryKeys.trainingVastRental(manualRentalInstanceId ?? 0),
    enabled: manualRentalPolling && manualRentalInstanceId != null,
    retry: false,
    queryFn: async ({ signal }) => {
      manualRentalAttemptsRef.current += 1
      return apiPost<{
        id?: number
        status?: string
        gpu_name?: string | null
        label?: string | null
        dph_total?: number | null
        ssh_ready?: boolean
        ssh_host?: string | null
        ssh_port?: number | null
      }>(
        '/system/cloud/vast/instance',
        {
          credential_ref: 'vault:vast_api_key',
          instance_id: manualRentalInstanceId,
        },
        { signal },
      )
    },
    refetchInterval: (query) => {
      if (!manualRentalPolling) return false
      if (manualRentalAttemptsRef.current >= 30) return false
      const inst = query.state.data
      if (inst && inst.ssh_host && inst.ssh_ready !== false) return false
      return 8000
    },
    ...POLLING_QUERY_DEFAULTS,
  })

  useEffect(() => {
    if (!manualRentalPolling || manualRentalInstanceId == null) return
    const instanceId = manualRentalInstanceId
    if (
      manualRentalQuery.errorUpdatedAt > manualRentalQuery.dataUpdatedAt &&
      manualRentalQuery.error
    ) {
      const expired = manualRentalAttemptsRef.current >= 30
      setManualRental((prev) =>
        prev && prev.instanceId === instanceId
          ? {
              ...prev,
              polling: !expired,
              timedOut: expired,
              pollError: true,
            }
          : prev,
      )
      return
    }
    const inst = manualRentalQuery.data
    if (!inst || manualRentalQuery.dataUpdatedAt === 0) return
    const host = inst.ssh_host ?? null
    const port = inst.ssh_port ?? 22
    const ready = Boolean(host && inst.ssh_ready !== false)
    if (ready && host) {
      set({ ssh_host: host, ssh_port: port })
      setRentNotice(t('training.where.rentReady'))
      setManualRental((prev) =>
        prev && prev.instanceId === instanceId
          ? {
              ...prev,
              status: inst.status ?? prev.status,
              gpuName: inst.gpu_name ?? inst.label ?? prev.gpuName,
              dphTotal: inst.dph_total ?? prev.dphTotal,
              sshReady: true,
              sshHost: host,
              sshPort: port,
              polling: false,
              timedOut: false,
              pollError: false,
            }
          : prev,
      )
      return
    }
    const expired = manualRentalAttemptsRef.current >= 30
    setManualRental((prev) =>
      prev && prev.instanceId === instanceId
        ? {
            ...prev,
            status: inst.status ?? prev.status,
            gpuName: inst.gpu_name ?? inst.label ?? prev.gpuName,
            dphTotal: inst.dph_total ?? prev.dphTotal,
            polling: !expired,
            timedOut: expired,
            pollError: false,
          }
        : prev,
    )
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    manualRentalPolling,
    manualRentalInstanceId,
    manualRentalQuery.data,
    manualRentalQuery.dataUpdatedAt,
    manualRentalQuery.error,
    manualRentalQuery.errorUpdatedAt,
  ])

  // Rent and prepare a Vast host for training by itself (M18): it looks for the cheapest offer,
  // rents it with `prepare_training`, waits for the SSH endpoint and fills in the fields by
  // itself. `main` = latest version on GitHub (no release).
  const rentTraining = async () => {
    const maxDph = Math.max(0.1, Number(rentDph) || 1)
    const minVram = Math.max(8, Number(rentVram) || 16)
    const ok = await confirm({
      title: t('training.where.rentConfirmTitle'),
      message: t('training.where.rentConfirmMessage', {
        dph: maxDph.toFixed(2),
        vram: String(minVram),
        hosts: t(autoDatacenter ? 'training.auto.datacenterOnly' : 'training.where.rentHostsAny'),
      }),
      acceptLabel: t('training.where.rentGo'),
    })
    if (!ok) return
    setRentBusy(true)
    setRentNotice(null)
    setRentError(null)
    try {
      const out = await apiPost<{
        instance_id: number
        offer?: { gpu_name?: string | null; dph_total?: number | null } | null
        ssh: { user: string; python: string; train_repo: string }
      }>('/system/cloud/vast/rent-training', {
        tabularium_ref: 'main',
        credential_ref: 'vault:vast_api_key',
        max_dph: maxDph,
        min_gpu_ram_gb: minVram,
        datacenter_only: autoDatacenter,
        adapter_id: recipe?.adapter_id,
      })
      set({
        ssh_user: out.ssh.user,
        ssh_python: out.ssh.python,
        ssh_train_repo: out.ssh.train_repo,
      })
      setManualRental({
        instanceId: out.instance_id,
        gpuName: out.offer?.gpu_name ?? null,
        dphTotal: out.offer?.dph_total ?? null,
        status: 'starting',
        sshReady: false,
        sshHost: null,
        sshPort: null,
        polling: true,
        timedOut: false,
        pollError: false,
      })
      setRentNotice(t('training.where.rentWaiting'))
    } catch (e) {
      setRentError(e)
    } finally {
      setRentBusy(false)
    }
  }

  const destroyManualRental = async () => {
    if (!manualRental || destroyBusy) return
    const targetId = manualRental.instanceId
    const ok = await confirm({
      title: t('training.where.rentDestroyTitle'),
      message: t('training.where.rentDestroyConfirm', { id: String(targetId) }),
      acceptLabel: t('training.where.rentDestroy'),
    })
    if (!ok) return
    setDestroyBusy(true)
    setRentError(null)
    try {
      await apiPost('/system/cloud/vast/control', {
        credential_ref: 'vault:vast_api_key',
        instance_id: targetId,
        action: 'delete',
      })
      if (manualRental.sshHost && cfg.ssh_host === manualRental.sshHost) {
        set({ ssh_host: '', ssh_port: 22 })
      }
      setManualRental(null)
      setRentNotice(t('training.where.rentDestroyed', { id: String(targetId) }))
    } catch (e) {
      setRentError(e)
    } finally {
      setDestroyBusy(false)
    }
  }
  const executor = effectiveExecutor(cfg, localGpu)
  const remote = executor !== null && executor !== 'local'
  const autoJobActive = [
    'queued',
    'renting',
    'waiting_ssh',
    'provisioning',
    'starting',
    'running',
  ].includes(autoJob?.state ?? '')
  const autoLogText = autoJob
    ? [autoJob.message, autoJob.error, autoJob.log].filter(Boolean).join('\n')
    : ''
  const canStart =
    !busy &&
    projectId !== '' &&
    !isActive &&
    datasetReady &&
    executor !== null &&
    preflight?.ready === true &&
    recipeReady

  return (
    <div className="space-y-3">
      {!hideProject && (
        <Module tab={t('training.project')}>
          <Field label={t('training.project')}>
            <Select
              value={projectId === '' ? '' : String(projectId)}
              onChange={(v) => onProjectChange(v === '' ? '' : Number(v))}
              ariaLabel={t('training.project')}
              className="fld"
              options={[
                { value: '', label: t('common.chooseProject') },
                ...projects.map((p) => ({ value: String(p.id), label: p.name })),
              ]}
            />
          </Field>
        </Module>
      )}

      {/* Choose the base model before the execution destination. */}
      <Module tab={`1 · ${t('training.modelStep')}`}>
        <div className="grid gap-3 sm:grid-cols-2">
          {/* The model *is* the recipe: choosing an adapter changes toolchain, allowed training
              types and defaults. No more deduction from the checkpoint's name (a string that got
              MinerU, dots.ocr and PaddleOCR-VL wrong). */}
          <Field label={t('training.baseModel')} hint={t('training.baseModelHint')}>
            <Select
              value={recipe?.adapter_id ?? cfg.adapter_id ?? ''}
              onChange={chooseAdapter}
              ariaLabel={t('training.baseModel')}
              className="fld"
              options={recipeItems.map((r) => ({
                value: r.adapter_id,
                disabled: !r.trainable,
                label: `${r.display_name}${r.families.length > 0 ? ` (${r.families.map(familyLabel).join(', ')})` : ''}${!r.trainable ? ` · ${t('training.recipeNotTrainable')}` : ''}`,
              }))}
            />
          </Field>
          {recipe && recipe.families.length > 0 && (
            <div className="flex items-end pb-1.5 text-[12px] text-[color:var(--color-ink-2)]">
              <span>
                {t('training.datasetFamilies', {
                  families: recipe.families.map(familyLabel).join(' · '),
                  view: recipe.data_view,
                })}
              </span>
            </div>
          )}
        </div>

        {recipe && (
          <details className="mt-2">
            <summary className="cursor-pointer text-[12px] font-semibold">
              {t('training.recipeDetails')}
            </summary>
            <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-[color:var(--color-ink-3)]">
              <Badge tone={recipe.maturity === 'verified' ? 'ok' : 'neutral'}>
                {recipe.maturity}
              </Badge>
              <span className="mono">{recipe.toolchain}</span>
              {recipe.official_doc && (
                <a
                  href={recipe.official_doc}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2"
                >
                  {t('training.officialDoc')}
                </a>
              )}
              {recipe.verified_on && <span>{recipe.verified_on}</span>}
              {recipe.environment && Object.keys(recipe.environment).length > 0 && (
                <span title={t('training.environmentHint')}>
                  {t('training.environment')}:{' '}
                  {Object.entries(recipe.environment)
                    .map(([name, pin]) => `${name} ${pin}`)
                    .join(' · ')}
                </span>
              )}
            </div>
            {recipe.official_notes?.length > 0 && (
              <ul className="mt-2 list-disc space-y-1 pl-4 text-[11px] text-[color:var(--color-ink-2)]">
                {recipe.official_notes.map((note) => (
                  <li key={note}>{note}</li>
                ))}
              </ul>
            )}
          </details>
        )}
        {recipe && !recipeReady && (
          <div className="mt-2">
            <Notice tone="warn">
              {recipe.note || t('training.recipeNotReady', { toolchain: recipe.toolchain })}
            </Notice>
          </div>
        )}
      </Module>

      {/* The recipe's defaults are the official ones: type, epochs and learning rate
          are choices for who knows why to change them. */}
      <Collapsible tab={t('training.params')} quiet>
        <p className="mb-3 max-w-[80ch] text-[12px] text-[color:var(--color-ink-2)]">
          {t('training.advancedHint')}
        </p>
        <div className="mb-3 max-w-sm">
          <Field label={t('training.trainType')}>
            <Select
              value={cfg.train_type ?? ''}
              onChange={(v) => chooseTrainType(v as 'lora' | 'full')}
              ariaLabel={t('training.trainType')}
              className="fld"
              disabled={!recipe || recipe.train_types.length <= 1}
              options={(recipe?.train_types ?? (['lora', 'full'] as const)).map((k) => ({
                value: k,
                label: trainTypeLabel(k),
              }))}
            />
          </Field>
        </div>
        <div className="mb-3 flex flex-wrap gap-2">
          {recipe && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => set(recipeDefaults(recipe, cfg.train_type ?? 'lora'))}
            >
              {t('training.restoreDefaults')}
            </button>
          )}
          {recipe?.adapter_id === DEFAULT_MODEL_ID && cfg.train_type !== 'full' && (
            <button type="button" className="btn btn-sm" onClick={() => set(MONKEYOCR_8GB)}>
              {t('training.apply8gb')}
            </button>
          )}
        </div>

        <div className="mb-3 grid gap-3 sm:grid-cols-2">
          <NumField
            label={t('training.epochs')}
            hint={t('training.epochsHint')}
            value={cfg.epochs ?? BASE_CFG.epochs!}
            onChange={(v) => set({ epochs: v })}
            step={0.5}
          />
          <NumField
            label={t('training.lr')}
            hint={t('training.lrHint')}
            value={cfg.learning_rate ?? BASE_CFG.learning_rate!}
            onChange={(v) => set({ learning_rate: v })}
            step={1e-6}
          />
        </div>

        {(cfg.train_type === 'lora' || !cfg.train_type) && (
          <div className="mb-3 grid gap-3 sm:grid-cols-3">
            <NumField
              label={t('training.loraRank')}
              value={cfg.lora_rank ?? 8}
              onChange={(v) => set({ lora_rank: v })}
            />
            <NumField
              label={t('training.loraAlpha')}
              value={cfg.lora_alpha ?? 32}
              onChange={(v) => set({ lora_alpha: v })}
            />
            {/* `freeze_vit` exists only for the models that have a separate ViT in the toolchain
                (MonkeyOCRv2). Showing it for a model without a ViT would be a flag that does
                nothing. */}
            {recipe && 'freeze_vit' in recipe.flags && (
              <div className="flex items-end pb-1.5">
                <label className="flex cursor-pointer items-center gap-2 text-[12px]">
                  <input
                    type="checkbox"
                    checked={cfg.freeze_vit ?? true}
                    onChange={(e) => set({ freeze_vit: e.target.checked })}
                  />
                  {t('training.freezeVit')}
                </label>
              </div>
            )}
          </div>
        )}

        <div className="mb-3 grid gap-3 sm:grid-cols-3">
          <NumField
            label={t('training.batch')}
            value={cfg.batch_size ?? 4}
            onChange={(v) => set({ batch_size: v })}
          />
          <NumField
            label={t('training.gradAccum')}
            value={cfg.grad_accum ?? 1}
            onChange={(v) => set({ grad_accum: v })}
          />
          <NumField
            label={t('training.evalEvery')}
            value={cfg.eval_steps ?? 200}
            onChange={(v) => set({ eval_steps: v })}
          />
        </div>

        <div className="mb-3 grid gap-3 sm:grid-cols-3">
          <NumField
            label={t('training.maxLength')}
            value={cfg.max_length ?? 16384}
            onChange={(v) => set({ max_length: v })}
          />
          <NumField
            label={t('training.maxPixels')}
            value={cfg.max_pixels ?? 1003520}
            onChange={(v) => set({ max_pixels: v })}
          />
          <NumField
            label={t('training.processes')}
            value={cfg.nproc ?? 1}
            onChange={(v) => set({ nproc: v })}
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t('training.gpu')} hint={t('training.gpuHint')}>
            <input
              value={cfg.gpus ?? '0'}
              onChange={(e) => set({ gpus: e.target.value })}
              className="fld fld-mono"
            />
          </Field>
          <Field label={t('training.modelPath')} hint={t('training.modelPathHint')}>
            <input
              value={cfg.model_path ?? ''}
              onChange={(e) => set({ model_path: e.target.value })}
              placeholder={t('training.modelPathPlaceholder')}
              className="fld fld-mono"
            />
          </Field>
        </div>
        {/* The recipe's checkpoint is the default, not a constraint: the smaller variant of the
            same model (MonkeyOCRv2-S) or an already downloaded repo are trained by changing this
            string. */}
        <Field label={t('training.checkpoint')} hint={t('training.checkpointHint')}>
          <input
            value={cfg.model ?? ''}
            onChange={(e) => set({ model: e.target.value })}
            placeholder={recipe?.hf_repo ?? ''}
            className="fld fld-mono"
          />
        </Field>
        <Field label={t('training.resumeRun')} hint={t('training.resumeRunHint')}>
          <input
            value={cfg.resume_run_id ?? ''}
            onChange={(e) => set({ resume_run_id: e.target.value })}
            className="fld fld-mono"
            placeholder="run_..."
          />
        </Field>
        <Field label={t('training.modelCache')} hint={t('training.modelCacheHint')}>
          <input
            value={cfg.model_cache ?? ''}
            onChange={(e) => set({ model_cache: e.target.value })}
            className="fld fld-mono"
            placeholder="$HOME/.cache/modelscope"
          />
        </Field>
        <label className="flex items-start gap-2 text-[12px]">
          <input
            type="checkbox"
            checked={Boolean(cfg.use_hf)}
            onChange={(e) => set({ use_hf: e.target.checked })}
            className="mt-0.5"
          />
          <span>
            {t('training.useHf')}
            <span className="mt-0.5 block text-[11px] text-[color:var(--color-ink-3)]">
              {t('training.useHfHint')}
            </span>
          </span>
        </label>
        <label className="flex items-start gap-2 text-[12px]">
          <input
            type="checkbox"
            checked={cfg.auto_prepare ?? true}
            onChange={(e) => set({ auto_prepare: e.target.checked })}
            className="mt-0.5"
          />
          <span>
            {t('training.autoPrepare')}
            <span className="mt-0.5 block text-[11px] text-[color:var(--color-ink-3)]">
              {t('training.autoPrepareHint')}
            </span>
          </span>
        </label>
      </Collapsible>

      {/* Launch automatically, or configure an existing GPU on demand. */}
      <Module tab={`2 · ${t('training.launch')}`}>
        {/* The path for those who are not developers: a GPU, the right environment, the training
            and the checkpoint, with no host/SSH/python to fill in. */}
        <div className="mb-4 rounded-lg border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-3">
          <div className="space-y-3">
            <div>
              <span className="lbl">{t('training.auto.title')}</span>
              <p className="mt-1 max-w-[80ch] text-[12px] text-[color:var(--color-ink-2)]">
                {recipeReady
                  ? t('training.auto.body', { model: recipe?.display_name ?? '' })
                  : t('training.recipeNotReady', { toolchain: recipe?.toolchain ?? '—' })}
              </p>
              <p className="mt-1 text-[11px] text-[color:var(--color-ink-3)]">
                {t('training.auto.cost', { dph: autoDph || '1' })}
              </p>
              {vastKeyOk === false && (
                <p className="mt-1.5 text-[12px] text-[color:var(--color-warn)]">
                  {t('training.where.vastNoKey')}{' '}
                  <Link to="/models" className="font-semibold underline underline-offset-2">
                    {t('training.where.openModels')}
                  </Link>
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <Field label={t('training.auto.budget')}>
                <input
                  type="number"
                  min="0.1"
                  step="0.05"
                  className="fld fld-mono !w-24"
                  value={autoDph}
                  onChange={(e) => {
                    setAutoDph(e.target.value)
                    if (Number(e.target.value) >= 0.1)
                      window.localStorage.setItem('tabularium.training.maxDph', e.target.value)
                  }}
                />
              </Field>
              <label
                className="flex items-center gap-1.5 pb-2 text-[12px]"
                title={t('training.auto.datacenterHint')}
              >
                <input
                  type="checkbox"
                  checked={autoDatacenter}
                  onChange={(e) => {
                    setAutoDatacenter(e.target.checked)
                    try {
                      window.localStorage.setItem(
                        'tabularium.training.datacenterOnly',
                        e.target.checked ? '1' : '0',
                      )
                    } catch {
                      // A blocked storage only loses the remembered choice.
                    }
                  }}
                />
                {t('training.auto.datacenterOnly')}
              </label>
              <label
                className="flex items-center gap-1.5 pb-2 text-[12px]"
                title={t('training.auto.verifiedHint')}
              >
                <input
                  type="checkbox"
                  checked={autoVerified}
                  onChange={(e) => {
                    setAutoVerified(e.target.checked)
                    try {
                      window.localStorage.setItem(
                        'tabularium.training.verifiedOnly',
                        e.target.checked ? '1' : '0',
                      )
                    } catch {
                      // A blocked storage only loses the remembered choice.
                    }
                  }}
                />
                {t('training.auto.verifiedOnly')}
              </label>
              <label
                className="flex items-center gap-1.5 pb-2 text-[12px]"
                title={t('training.auto.goldEvalHint')}
              >
                <input
                  type="checkbox"
                  checked={autoGold}
                  onChange={(e) => {
                    setAutoGold(e.target.checked)
                    try {
                      window.localStorage.setItem(
                        'tabularium.training.goldEval',
                        e.target.checked ? '1' : '0',
                      )
                    } catch {
                      // A blocked storage only loses the remembered choice.
                    }
                  }}
                />
                {t('training.auto.goldEval')}
              </label>
              {autoGold && (
                <Field label={t('training.auto.goldEvalMinutes')}>
                  <input
                    className="fld fld-mono !w-20"
                    type="number"
                    min={5}
                    max={240}
                    value={autoGoldMinutes}
                    onChange={(e) => setAutoGoldMinutes(e.target.value)}
                  />
                </Field>
              )}
              <button
                type="button"
                className={`btn ${!manualOpen ? 'btn-primary' : ''}`}
                onClick={() =>
                  onAutoStart(Number(autoDph) || 1, {
                    datacenterOnly: autoDatacenter,
                    verifiedOnly: autoVerified,
                    goldEval: autoGold,
                    goldEvalMinutes: Number(autoGoldMinutes) || 60,
                  })
                }
                disabled={
                  autoBusy ||
                  projectId === '' ||
                  !datasetReady ||
                  !recipeReady ||
                  isActive ||
                  ['queued', 'renting', 'waiting_ssh', 'provisioning', 'starting'].includes(
                    autoJob?.state ?? '',
                  )
                }
              >
                {autoBusy ? t('training.auto.starting') : t('training.auto.button')}
              </button>
            </div>
          </div>
          {!datasetReady && (
            <p className="mt-2 text-[12px] text-[color:var(--color-ink-2)]">
              {t('training.auto.needsDataset')}{' '}
              <Link
                to={
                  projectId !== ''
                    ? projectPath(Number(projectId), 'fine-tuning/data')
                    : '/projects'
                }
                className="font-semibold underline underline-offset-2"
              >
                {t('pipeline.steps.datasetAction')}
              </Link>
            </p>
          )}
          {autoJob && (
            <div className="mt-3 rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] p-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <Badge
                  tone={
                    autoJob.state === 'failed'
                      ? 'warn'
                      : autoJob.state === 'running'
                        ? 'ok'
                        : 'neutral'
                  }
                >
                  {t(
                    autoJob.phase === 'rent'
                      ? 'training.auto.phaseRent'
                      : autoJob.phase === 'ssh'
                        ? 'training.auto.phaseSsh'
                        : autoJob.phase === 'env'
                          ? 'training.auto.phaseEnv'
                          : autoJob.phase === 'train'
                            ? 'training.auto.phaseTrain'
                            : autoJob.phase === 'training'
                              ? 'training.auto.phaseTraining'
                              : 'training.auto.phaseDone',
                  )}
                </Badge>
                {autoJobActive && (
                  <button
                    type="button"
                    className="btn btn-sm ml-auto"
                    disabled={autoCancelBusy}
                    onClick={onAutoCancel}
                  >
                    {autoCancelBusy ? t('training.auto.cancelling') : t('training.auto.cancel')}
                  </button>
                )}
              </div>
              {autoJob.state === 'running' && (
                <p className="mt-1.5 text-[11px] text-[color:var(--color-ink-2)]">
                  {t('training.auto.done')}
                </p>
              )}
              {autoJob.run_id && (
                <p className="mt-1 text-2xs text-[color:var(--color-ink-3)]">
                  {t('training.auto.runId', { run: autoJob.run_id })}
                </p>
              )}
              {autoLogText && (
                <div className="mt-2">
                  <button
                    type="button"
                    className="btn btn-sm"
                    aria-expanded={showAutoLogs}
                    aria-controls="training-auto-log"
                    onClick={() => setShowAutoLogs((visible) => !visible)}
                  >
                    {showAutoLogs ? t('training.hideLogs') : t('training.showLogs')}
                  </button>
                  {showAutoLogs && (
                    <pre
                      id="training-auto-log"
                      className="mono mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-[color:var(--color-sheet)] p-2 text-2xs text-[color:var(--color-ink-2)]"
                    >
                      {autoLogText}
                    </pre>
                  )}
                </div>
              )}
            </div>
          )}
          {autoError != null && <ErrorNotice error={autoError} />}
        </div>
        <details
          open={manualOpen}
          onToggle={(e) => setManualOpen(e.currentTarget.open)}
          className="border-t border-[color:var(--color-rule)] pt-3"
        >
          <summary className="cursor-pointer text-[13px] font-semibold">
            {t('training.manualSetup')}
          </summary>
          <div className="mt-3">
            {/* Manual execution uses an existing GPU; automatic rental needs no host fields. */}
            <Module tab={t('training.where.title')}>
              <p className="max-w-[80ch] text-[12px] text-[color:var(--color-ink-2)]">
                {t('training.where.intro')}
              </p>
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                {EXECUTORS.map((kind) => {
                  const blocked = kind === 'local' && !localGpu
                  const on = executor === kind
                  return (
                    <button
                      key={kind}
                      type="button"
                      disabled={blocked}
                      aria-pressed={on}
                      onClick={() => set({ executor: kind })}
                      className={`flex flex-col border p-3 text-left disabled:cursor-not-allowed disabled:bg-[color:var(--color-fill)] ${
                        on
                          ? 'border-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)] outline outline-1 outline-[color:var(--color-sig)]'
                          : 'border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] hover:border-[color:var(--color-ink)] disabled:hover:border-[color:var(--color-rule)]'
                      }`}
                    >
                      <span
                        className={`flex items-center gap-2 text-[14px] font-bold ${blocked ? 'text-[color:var(--color-ink-3)]' : ''}`}
                      >
                        {t(`training.where.${kind}`)}
                        {!localGpu && kind === 'vast' && (
                          <Badge tone="ok">{t('modelsHub.recommended')}</Badge>
                        )}
                      </span>
                      <span className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">
                        {blocked
                          ? t('training.where.localBlocked')
                          : t(`training.where.${kind}Body`)}
                      </span>
                    </button>
                  )
                })}
              </div>

              {remote && (
                <div className="mt-3 space-y-3 border-t border-[color:var(--color-rule)] pt-3">
                  {executor === 'vast' && (
                    <div>
                      <span className="lbl">{t('training.where.vastPick')}</span>
                      <VastInstancePicker
                        host={cfg.ssh_host ?? ''}
                        onPick={(inst) =>
                          set({
                            ssh_host: inst.ssh_host ?? '',
                            ssh_port: inst.ssh_port ?? 22,
                            ssh_user: 'root',
                          })
                        }
                      />
                    </div>
                  )}
                  {executor === 'vast' &&
                    (recipe?.adapter_id === DEFAULT_MODEL_ID ? (
                      <div className="border border-[color:var(--color-rule)] p-2">
                        <span className="lbl">{t('training.where.rentTraining')}</span>
                        <p className="mb-2 text-[11px] text-[color:var(--color-ink-3)]">
                          {t('training.where.rentTrainingHint')}
                        </p>
                        <div className="flex flex-wrap items-end gap-2">
                          <Field label={t('training.where.rentMaxDph')}>
                            <input
                              className="fld !w-24"
                              value={rentDph}
                              onChange={(e) => setRentDph(e.target.value)}
                            />
                          </Field>
                          <Field label={t('training.where.rentMinVram')}>
                            <input
                              className="fld !w-24"
                              value={rentVram}
                              onChange={(e) => setRentVram(e.target.value)}
                            />
                          </Field>
                          <label
                            className="flex items-center gap-1.5 pb-2 text-[12px]"
                            title={t('training.auto.datacenterHint')}
                          >
                            <input
                              type="checkbox"
                              checked={autoDatacenter}
                              onChange={(e) => setAutoDatacenter(e.target.checked)}
                            />
                            {t('training.auto.datacenterOnly')}
                          </label>
                          <button
                            type="button"
                            className="btn btn-sm"
                            disabled={rentBusy || Boolean(manualRental?.polling)}
                            onClick={() => void rentTraining()}
                          >
                            {rentBusy ? t('training.where.rentBusy') : t('training.where.rentGo')}
                          </button>
                        </div>
                        {manualRental && (
                          <div className="mt-2 rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="min-w-0 flex-1 space-y-0.5">
                                <div className="flex flex-wrap items-center gap-2">
                                  <span className="text-[12px] font-semibold">
                                    {t('training.where.rentBannerTitle')}
                                  </span>
                                  <Badge
                                    tone={
                                      manualRental.sshReady
                                        ? 'ok'
                                        : manualRental.timedOut
                                          ? 'warn'
                                          : 'neutral'
                                    }
                                  >
                                    {manualRental.sshReady && manualRental.sshHost
                                      ? t('training.where.rentSshReady', {
                                          host: manualRental.sshHost,
                                          port: String(manualRental.sshPort ?? 22),
                                        })
                                      : t('training.where.rentSshWaiting', {
                                          status: manualRental.status,
                                        })}
                                  </Badge>
                                </div>
                                <div className="mono text-[11px] text-[color:var(--color-ink-2)]">
                                  ID {manualRental.instanceId}
                                  {manualRental.gpuName ? ` · ${manualRental.gpuName}` : ''}
                                  {manualRental.dphTotal != null
                                    ? ` · $${manualRental.dphTotal.toFixed(3)}/h`
                                    : ''}
                                </div>
                              </div>
                              <button
                                type="button"
                                className="btn btn-sm btn-danger shrink-0"
                                disabled={destroyBusy}
                                onClick={() => void destroyManualRental()}
                              >
                                {destroyBusy
                                  ? t('training.where.rentDestroying')
                                  : t('training.where.rentDestroy')}
                              </button>
                            </div>
                            {manualRental.pollError && manualRental.polling && (
                              <p className="mt-1 text-[11px] text-[color:var(--color-warn)]">
                                {t('training.where.rentPollingRetry')}
                              </p>
                            )}
                            {manualRental.timedOut && !manualRental.sshReady && (
                              <p className="mt-1 text-[11px] text-[color:var(--color-warn)]">
                                {t('training.where.rentTimeout')}
                              </p>
                            )}
                          </div>
                        )}
                        {rentError != null && (
                          <div className="mt-2">
                            <ErrorNotice error={rentError} onDismiss={() => setRentError(null)} />
                          </div>
                        )}
                        {rentNotice && (
                          <p
                            role="status"
                            className="mt-1 text-[11px] text-[color:var(--color-ink-2)]"
                          >
                            {rentNotice}
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="border border-[color:var(--color-rule)] p-2">
                        <span className="lbl">{t('training.rentUnavailable')}</span>
                        <p className="mt-1 text-[11px] text-[color:var(--color-ink-2)]">
                          {t('training.rentUnavailableHint', {
                            toolchain: recipe?.toolchain ?? '—',
                          })}
                        </p>
                      </div>
                    ))}
                  <div className="grid gap-3 sm:grid-cols-3">
                    <Field label={t('training.sshHost')} hint={t('training.sshHostHint')}>
                      <input
                        value={cfg.ssh_host ?? ''}
                        onChange={(e) => set({ ssh_host: e.target.value })}
                        className="fld fld-mono"
                        placeholder="gpu.example"
                      />
                    </Field>
                    <NumField
                      label={t('training.sshPort')}
                      value={cfg.ssh_port ?? 22}
                      onChange={(v) => set({ ssh_port: v })}
                    />
                    <Field label={t('training.sshUser')}>
                      <input
                        value={cfg.ssh_user ?? 'root'}
                        onChange={(e) => set({ ssh_user: e.target.value })}
                        className="fld fld-mono"
                      />
                    </Field>
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label={t('training.sshTrainRepo')} hint={t('training.sshTrainRepoHint')}>
                      <input
                        value={cfg.ssh_train_repo ?? ''}
                        onChange={(e) => set({ ssh_train_repo: e.target.value })}
                        className="fld fld-mono"
                        placeholder="/path/to/toolchain"
                      />
                    </Field>
                    <Field label={t('training.sshPython')} hint={t('training.sshPythonHint')}>
                      <input
                        value={cfg.ssh_python ?? ''}
                        onChange={(e) => set({ ssh_python: e.target.value })}
                        className="fld fld-mono"
                        placeholder="/opt/venv/bin/python"
                      />
                    </Field>
                  </div>
                  <p className="text-[11px] text-[color:var(--color-ink-3)]">
                    {t('training.where.remoteEnvNote')}
                  </p>
                  <details>
                    <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
                      {t('training.where.sshAdvanced')}
                    </summary>
                    <div className="mt-2 grid gap-3 sm:grid-cols-2">
                      <Field
                        label={t('training.sshKey')}
                        hint={
                          executor === 'ssh'
                            ? t('training.sshKeyHint')
                            : t('training.where.keyDefault')
                        }
                      >
                        <input
                          value={cfg.ssh_key_path ?? ''}
                          onChange={(e) => set({ ssh_key_path: e.target.value })}
                          className="fld fld-mono"
                          placeholder="~/.ssh/id_ed25519"
                        />
                      </Field>
                      <Field label={t('training.sshRoot')} hint={t('training.sshRootHint')}>
                        <input
                          value={cfg.ssh_root ?? '/tmp/tabularium-runs'}
                          onChange={(e) => set({ ssh_root: e.target.value })}
                          className="fld fld-mono"
                        />
                      </Field>
                    </div>
                  </details>
                </div>
              )}
            </Module>
          </div>
          {projectId !== '' && !datasetReady && (
            <Notice tone="warn">
              <span>{t('pipeline.steps.trainNeeds')}</span>{' '}
              <Link
                to={projectPath(Number(projectId), 'fine-tuning/data')}
                className="font-semibold underline underline-offset-2"
              >
                {t('pipeline.steps.datasetAction')}
              </Link>
            </Notice>
          )}

          {/* The backend's checks, read before the click: what will block the run is written here,
            with the cause, and the button stays off. */}
          {projectId !== '' && executor !== null && (
            <div className="mt-2">
              <span className="lbl">{t('training.checks.title')}</span>
              {preflightError != null && !preflight && (
                <Notice tone="warn">{describeError(preflightError).messaggio}</Notice>
              )}
              {preflightLoading && !preflight ? (
                <p role="status" className="text-[12px] text-[color:var(--color-ink-3)]">
                  {t('training.checks.running')}
                </p>
              ) : preflight ? (
                <ul role="status" className="space-y-1 text-[12px]">
                  {preflight.errors.map((error) => (
                    <li key={error} className="flex gap-2">
                      <Badge tone="warn">{t('training.checks.blocking')}</Badge>
                      <span>{error}</span>
                    </li>
                  ))}
                  {preflight.warnings.map((warning) => (
                    <li key={warning} className="flex gap-2">
                      <Badge tone="neutral">{t('training.checks.warning')}</Badge>
                      <span className="text-[color:var(--color-ink-2)]">{warning}</span>
                    </li>
                  ))}
                  {preflight.ready && preflight.errors.length === 0 && (
                    <li className="flex gap-2">
                      <Badge tone="ok">{t('training.checks.ok')}</Badge>
                      <span>
                        {t('training.checks.okBody', {
                          train: String(preflight.dataset.counts['train.jsonl'] ?? 0),
                          val: String(preflight.dataset.counts['val.jsonl'] ?? 0),
                        })}
                      </span>
                    </li>
                  )}
                </ul>
              ) : null}
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={onStart}
              disabled={!canStart}
              className={`btn ${manualOpen && !autoJobActive ? 'btn-primary' : ''}`}
            >
              <IconPlayground size={13} />
              {busy ? t('training.starting') : t('training.startTraining')}
            </button>
            <button type="button" onClick={onStop} disabled={!isActive} className="btn btn-danger">
              {stopArmed ? t('training.confirmStop') : t('training.stopRun')}
            </button>
            {!isActive && cfg.resume_run_id && (
              <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                {t('training.resumeConfigured')}: {cfg.resume_run_id}
              </span>
            )}
            {stopArmed && (
              <span role="status" className="text-[11px] text-[color:var(--color-sig-text)]">
                {t('training.stopNote')}
              </span>
            )}
          </div>
          {executor === 'local' && recipe && (
            <p className="mt-2 max-w-[80ch] text-[11px] text-[color:var(--color-ink-3)]">
              {t(`training.envNote.${recipe.toolchain}`, {
                env: 'monkeyocrv2-train',
                repo: 'TABULARIUM_TRAIN_REPO',
              })}
            </p>
          )}
        </details>
      </Module>
    </div>
  )
}
