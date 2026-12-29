/**
 * The Models hub: the single place where the model is chosen, where to run it is decided and it
 * is put into service.
 *
 * The path has three steps, in the order in which the decision is really made: **model → where →
 * configure**. Before, the library offered on every row the action of the saved destination
 * (download, start, deploy) and the destination was changed from a separate module: whoever
 * arrived for the first time saw a port, a Hugging Face account and seven badges per row before
 * having chosen anything. Now every step shows only what that step needs, and the choice made
 * stays written in the step's tab.
 *
 * The state of the path lives in the URL (`?modello=…&dove=…&passo=…`): the browser's Back button
 * returns to the previous step and a shared link reopens the same configuration.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { readActiveProject } from '../app/activeProject'
import { useAuth, useCanAdminister } from '../app/auth'
import { CloudSetup } from '../app/cloud/CloudSetup'
import { IconPlayground } from '../app/icons'
import { syncInferenceFromBackend, useInference } from '../app/inference'
import { legacyTarget } from '../app/legacyRoutes'
import { DestinationPicker } from '../app/models/DestinationPicker'
import { LlamaIndexSetup } from '../app/models/LlamaIndexSetup'
import { LocalSetup } from '../app/models/LocalSetup'
import { ModelPicker } from '../app/models/ModelPicker'
import {
  type Destination,
  destinationForProvider,
  destinationVerdict,
  fetchModelRegistry,
  isDestination,
  type ModelItem,
  readStoredModelRegistry,
  resolveStep,
  type StepId,
} from '../app/models/registry'
import { SavedModelsSection } from '../app/models/SavedModelsSection'
import { validateReturnTo } from '../app/projectPaths'
import { Badge, Collapsible, ErrorNotice, Modal, Module, Notice, PageHeader } from '../app/ui'
import { GuardedLink, useUnsavedChangesGuard } from '../app/unsavedChanges'
import { useI18n } from '../i18n'
import { apiGet, apiPut } from '../lib/api'
import type { SystemInfo } from '../lib/types'
import ModelSettingsSection from './settings/ModelSettingsSection'

/** Words of the URL, canonicalized under `/models`. */
const STEP_PARAM: Record<StepId, string> = {
  model: 'modello',
  destination: 'dove',
  configure: 'configura',
}
const PARAM_STEP: Record<string, StepId> = {
  modello: 'model',
  dove: 'destination',
  configura: 'configure',
}

export default function ModelsHubPage() {
  const { t } = useI18n()
  const inference = useInference()
  const [params, setParams] = useSearchParams()
  const { hasUnsavedChanges, confirmIfDirty } = useUnsavedChangesGuard()
  const [models, setModels] = useState<ModelItem[]>(readStoredModelRegistry)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)
  const [caps, setCaps] = useState<SystemInfo['capabilities'] | null>(null)
  const [remoteDone, setRemoteDone] = useState(false)
  // A model with several published MLX variants (e.g. bf16/8-bit) asks which
  // quantisation to use at the moment "local" is chosen: the variant decides the weights
  // downloaded, so it belongs to that decision.
  const [variantPrompt, setVariantPrompt] = useState(false)
  const [variantBusy, setVariantBusy] = useState(false)
  const [importTrigger, setImportTrigger] = useState(0)
  const stepsRef = useRef<HTMLElement>(null)

  const reload = useCallback(async (force = true) => {
    try {
      setModels(await fetchModelRegistry(force))
    } catch (e) {
      setError(e)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void syncInferenceFromBackend().catch(setError)
    // The adapter registry changes with an app/backend update (for example a
    // newly supported model). A recent browser cache must not hide it; force
    // one authoritative refresh whenever the Models hub is opened.
    void reload(true)
    apiGet<SystemInfo>('/system/info')
      .then((info) => setCaps(info.capabilities ?? null))
      .catch(() => {})
  }, [reload])

  // The saved configuration is the starting point when the URL says nothing: the "Configure" step
  // of what is in use is reopened, so the state of the server or the instance is the first thing
  // seen. The built-in default endpoint is not a choice (backend `configured`): a fresh install
  // opens on choosing a model, not on a "local" it cannot run.
  const configured = inference.configured && Boolean(inference.provider && inference.adapterId)
  const isAdmin = useCanAdminister()
  const isViewer = useAuth().user?.role === 'viewer'
  const safeReturnTo = validateReturnTo(params.get('returnTo'))
  const returnTarget = safeReturnTo ?? legacyTarget('/riconosci', '', readActiveProject())
  const urlModel = params.get('modello')
  const urlDest = params.get('dove')
  const urlStep = PARAM_STEP[params.get('passo') ?? ''] ?? null
  const pristine = !urlModel && !urlDest && !urlStep
  const modelId = urlModel ?? (pristine && configured ? inference.adapterId : null)
  const destRaw =
    urlDest ?? (pristine && configured ? destinationForProvider(inference.provider) : null)
  const dest: Destination | null = isDestination(destRaw) ? destRaw : null
  const rawStep = resolveStep(
    urlStep ?? (pristine && configured ? 'configure' : null),
    modelId ? (models.find((m) => m.adapter_id === modelId) ?? null) : null,
    dest,
  )
  const step = isViewer ? 'model' : rawStep
  const model = useMemo(
    () => models.find((m) => m.adapter_id === modelId) ?? null,
    [models, modelId],
  )

  const applyGo = (next: { model?: string | null; dest?: Destination | null; step: StepId }) => {
    const p = new URLSearchParams()
    const m = next.model !== undefined ? next.model : modelId
    const d = next.dest !== undefined ? next.dest : dest
    if (m) p.set('modello', m)
    if (d) p.set('dove', d)
    p.set('passo', STEP_PARAM[next.step])
    if (safeReturnTo) p.set('returnTo', safeReturnTo)
    setRemoteDone(false)
    setParams(p)
    // The new step begins under the tab: when it was left off screen by scrolling the catalog, it
    // is brought back into view.
    const top = stepsRef.current?.getBoundingClientRect().top
    if (top != null && top < 0) stepsRef.current?.scrollIntoView({ block: 'start' })
  }

  const go = (next: { model?: string | null; dest?: Destination | null; step: StepId }) => {
    const nextModel = next.model !== undefined ? next.model : modelId
    const nextDest = next.dest !== undefined ? next.dest : dest
    if (nextModel === modelId && nextDest === dest && next.step === step) return
    if (!hasUnsavedChanges()) {
      applyGo(next)
      return
    }
    void confirmIfDirty().then((ok) => {
      if (ok) applyGo(next)
    })
  }

  const chooseVariant = async (repo: string) => {
    if (!model) return
    setVariantBusy(true)
    setError(null)
    try {
      // The PUT replaces the whole block of overrides: it is read again and merged, so choosing
      // the variant does not erase the others.
      const current = await apiGet<{ overrides: Record<string, Record<string, unknown>> }>(
        `/system/model-settings/${model.adapter_id}`,
      )
      await apiPut(`/system/model-settings/${model.adapter_id}`, {
        ...current.overrides,
        mlx: { ...(current.overrides.mlx ?? {}), repo },
      })
      await reload(true)
    } catch (e) {
      setError(e)
    } finally {
      setVariantBusy(false)
      setVariantPrompt(false)
      go({ dest: 'local', step: 'configure' })
    }
  }

  const selectModel = (m: ModelItem) => {
    if (isViewer) return
    // Changing model invalidates the destination only when the new model does not accept it:
    // whoever chose "Modal" and tries another model stays there.
    const keep = dest && destinationVerdict(m, dest).ok ? dest : null
    go({ model: m.adapter_id, dest: keep, step: 'destination' })
  }

  const inUse = inference.enabled && configured
  const inUseReady = inUse && inference.available
  const inUseDest = destinationForProvider(inference.provider)
  const inUseLabel =
    models.find((m) => m.adapter_id === inference.adapterId)?.display_name ?? inference.model

  const stepTabs: {
    id: StepId
    n: number
    label: string
    value: string | null
    enabled: boolean
  }[] = [
    {
      id: 'model',
      n: 1,
      label: t('modelsHub.step.model'),
      value: model?.display_name ?? null,
      enabled: true,
    },
    {
      id: 'destination',
      n: 2,
      label: t('modelsHub.step.destination'),
      value: dest && model ? t(`recognition.provider.${dest}`) : null,
      enabled: !!model,
    },
    {
      id: 'configure',
      n: 3,
      label: t('modelsHub.step.configure'),
      // The third step has no choice to remember: it has a state.
      value:
        model && dest
          ? inUseReady && model.adapter_id === inference.adapterId && dest === inUseDest
            ? t('modelsHub.stepReady')
            : t('modelsHub.stepConfiguring')
          : null,
      enabled: !!model && !!dest,
    },
  ]

  return (
    <div className="p-4">
      <PageHeader
        title={t('nav.models')}
        aux={
          <>
            {safeReturnTo && (
              <GuardedLink
                to={safeReturnTo}
                className="btn btn-sm no-underline"
                data-testid="return-to-project"
              >
                {t('modelsHub.returnToProject')}
              </GuardedLink>
            )}
            {isAdmin && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  if (step !== 'model') go({ step: 'model' })
                  setImportTrigger((n) => n + 1)
                }}
              >
                {t('cloud.models.importLocalOpen')}
              </button>
            )}
            <GuardedLink to="/playground" className="btn btn-sm no-underline">
              <IconPlayground size={13} />
              {t('modelsHub.tryPlayground')}
            </GuardedLink>
          </>
        }
      />

      {error != null && (
        <div className="mb-3">
          <ErrorNotice error={error} />
        </div>
      )}
      {isViewer && (
        <div className="mb-3">
          <Notice>{t('modelsHub.viewerReadOnly')}</Notice>
        </div>
      )}

      {/* What Tabularium is using now: the answer to "what am I using?" must not depend on the
          open step. */}
      <Module
        tab={t('modelsHub.inUseTitle')}
        quiet
        aux={
          <Badge tone={inUseReady ? 'ok' : inUse ? 'warn' : 'neutral'}>
            {inUseReady
              ? t('recognition.modelReady')
              : inUse
                ? t('recognition.modelUnavailable')
                : t('modelsHub.nothingInUse')}
          </Badge>
        }
      >
        {inUse ? (
          <div className="flex flex-wrap items-center gap-x-6 gap-y-2">
            <div className="min-w-0">
              <span className="lbl">{t('modelsHub.runningModel')}</span>
              <div className="truncate text-[16px] font-bold">{inUseLabel}</div>
            </div>
            <div>
              <span className="lbl">{t('cloud.models.destinationLabel')}</span>
              <div className="text-[14px] font-semibold" title={inference.url || undefined}>
                {t(`recognition.provider.${inUseDest ?? inference.provider}`)}
              </div>
            </div>
            <div className="ml-auto flex flex-wrap gap-2">
              {!isViewer &&
                !(
                  step === 'configure' &&
                  modelId === inference.adapterId &&
                  dest === inUseDest
                ) && (
                  <button
                    type="button"
                    className="btn"
                    onClick={() =>
                      go({
                        model: inference.adapterId,
                        dest: inUseDest,
                        step: 'configure',
                      })
                    }
                  >
                    {t('modelsHub.manageInUse')}
                  </button>
                )}
              {inUseReady && (
                <GuardedLink to="/playground" className="btn no-underline">
                  {t('modelsHub.tryPage')}
                </GuardedLink>
              )}
              {!isViewer && inUse && pristine && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => go({ model: null, dest: null, step: 'model' })}
                >
                  {t('modelsHub.chooseAnother')}
                </button>
              )}
              {!isViewer && inUseReady && (
                <GuardedLink to={returnTarget} className="btn btn-primary no-underline">
                  {safeReturnTo ? t('modelsHub.returnToProject') : t('modelsHub.goRecognize')}
                </GuardedLink>
              )}
            </div>
          </div>
        ) : (
          <p className="text-[12px] text-[color:var(--color-ink-2)]">
            {t('modelsHub.nothingInUseHint')}
          </p>
        )}
        {/* The active model is the instance's, with one key for everybody; saved
            models are the per-user alternative. */}
        {inUse && (
          <p className="mt-2 text-[11px] text-[color:var(--color-ink-3)]">
            {t('modelsHub.sharedKeyNote')}
          </p>
        )}
      </Module>

      <div className="mt-3">
        <SavedModelsSection
          canManage={isAdmin}
          canEditKeys={!isViewer}
          currentModel={inUseLabel}
          hasActiveModel={inUse}
        />
      </div>

      {/* The three steps: the tab carries the choice made, so going back does not cost rereading
          the page to remember it. */}
      {/* The 1-2-3 steps belong to choosing; with a model in use and nothing being
          changed they are noise. */}
      <nav
        ref={stepsRef}
        aria-label={t('modelsHub.stepsLabel')}
        className={`mt-3 scroll-mt-3 ${inUse && pristine ? 'hidden' : ''}`}
      >
        <ol className="grid gap-4 border-b border-[color:var(--color-rule)] sm:grid-cols-3">
          {stepTabs.map((s) => {
            const active = s.id === step
            return (
              <li key={s.id}>
                <button
                  type="button"
                  disabled={!s.enabled}
                  aria-current={active ? 'step' : undefined}
                  onClick={() => go({ step: s.id })}
                  className={`flex w-full items-baseline gap-3 border-b-2 py-3 text-left disabled:cursor-not-allowed ${active ? 'border-[color:var(--color-ink)]' : 'border-transparent hover:border-[color:var(--color-rule)]'}`}
                >
                  <span aria-hidden className="text-[12px] text-[color:var(--color-ink-3)]">
                    {s.n}
                  </span>
                  <span className="min-w-0">
                    <span className="block text-[12px] text-[color:var(--color-ink-2)]">
                      {s.label}
                    </span>
                    <span
                      className={`block truncate text-[13px] ${active ? 'font-semibold' : s.enabled ? '' : 'text-[color:var(--color-ink-3)]'}`}
                    >
                      {s.value ?? (active ? t('modelsHub.stepNow') : '—')}
                    </span>
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
      </nav>

      <div className="mt-3">
        {step === 'model' && (
          <ModelPicker
            models={models}
            loading={loading}
            readOnly={isViewer}
            canAdmin={isAdmin}
            openImportTrigger={importTrigger}
            selectedId={model?.adapter_id ?? null}
            onSelect={selectModel}
            onChanged={() => reload(true)}
          />
        )}

        {step === 'destination' && model && (
          <DestinationPicker
            model={model}
            selected={dest}
            caps={caps}
            onSelect={(d) => {
              // "Local" with several MLX variants: first ask which quantisation, then go on to
              // the configuration.
              if (d === 'local' && (model.local.mlx_repo_choices?.length ?? 0) > 1) {
                setVariantPrompt(true)
                return
              }
              go({ dest: d, step: 'configure' })
            }}
          />
        )}

        {step === 'configure' && model && dest === 'local' && (
          <LocalSetup model={model} onChanged={() => reload(true)} />
        )}

        {step === 'configure' && model && dest && dest !== 'local' && (
          <div className="space-y-3">
            <p className="max-w-[80ch] text-[12px] text-[color:var(--color-ink-2)]">
              {t('modelsHub.remoteIntro', {
                model: model.display_name,
                provider: t(`recognition.provider.${dest}`),
              })}
            </p>
            {remoteDone && (
              <Notice tone="ok">
                {t('modelsHub.remoteDone', {
                  model: model.display_name,
                  provider: t(`recognition.provider.${dest}`),
                })}{' '}
                <GuardedLink to={returnTarget}>
                  {safeReturnTo ? t('modelsHub.returnToProject') : t('modelsHub.goRecognize')}
                </GuardedLink>
              </Notice>
            )}
            {dest === 'llamaindex' ? (
              <LlamaIndexSetup
                key={`llamaindex:${model.adapter_id}`}
                model={model}
                onClose={() => {
                  void syncInferenceFromBackend().catch(() => {})
                  setRemoteDone(true)
                }}
              />
            ) : (
              <CloudSetup
                key={`${dest}:${model.adapter_id}`}
                provider={dest}
                adapterId={model.adapter_id}
                modelLabel={model.display_name}
                onSaved={() => {
                  // We stay on the step and say so.
                  void syncInferenceFromBackend().catch(() => {})
                  setRemoteDone(true)
                }}
              />
            )}
          </div>
        )}

        {step === 'configure' && model && (
          <Collapsible tab={t('modelsHub.modelParams')} quiet>
            <ModelSettingsSection
              isAdmin={isAdmin}
              adapterId={model.adapter_id}
              destination={dest}
              localRuntime={model.local?.runtime ?? null}
            />
          </Collapsible>
        )}

        {step !== 'model' && !model && !loading && (
          <Notice tone="warn">{t('modelsHub.modelMissing')}</Notice>
        )}
      </div>

      {variantPrompt && model && (
        <Modal title={t('modelsHub.localVariantTitle')} onClose={() => setVariantPrompt(false)}>
          <p className="max-w-[70ch] text-[12px] text-[color:var(--color-ink-2)]">
            {t('modelsHub.localVariantIntro', { model: model.display_name })}
          </p>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {(model.local.mlx_repo_choices ?? []).map((choice) => (
              <button
                key={choice.repo}
                type="button"
                className="btn text-left"
                disabled={variantBusy || choice.fits === false}
                onClick={() => void chooseVariant(choice.repo)}
              >
                <span className="block font-semibold">{choice.variant}</span>
                <span className="mono block text-[11px] text-[color:var(--color-ink-3)]">
                  {choice.repo}
                </span>
                {choice.fits === false && (
                  <span className="block text-[11px] text-[color:var(--color-warn)]">
                    {t('modelsHub.variantTooBig')}
                  </span>
                )}
              </button>
            ))}
          </div>
        </Modal>
      )}
    </div>
  )
}
