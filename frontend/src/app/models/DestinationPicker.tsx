/**
 * Step 2 of the Models hub: where to run the chosen model.
 *
 * Every destination declares, before the click, three things: whether it accepts *this* model
 * (and if not why), what it entails and what will be needed to configure it. The verdict is the
 * same one the next step's panels will apply (`destinationVerdict`): no clickable option leads to
 * a refusal.
 */

import { useI18n } from '../../i18n'
import type { SystemInfo } from '../../lib/types'
import { localRuntimeLabel } from '../../lib/vocab'
import { IconWarn } from '../icons'
import { Badge, Module, Notice } from '../ui'
import {
  type Destination,
  destinationVerdict,
  type ModelItem,
  orderedDestinations,
  recommendedDestination,
} from './registry'

interface DestinationPickerProps {
  model: ModelItem
  selected: Destination | null
  caps: SystemInfo['capabilities'] | null
  onSelect: (dest: Destination) => void
}

export function DestinationPicker({ model, selected, caps, onSelect }: DestinationPickerProps) {
  const { t } = useI18n()
  const recommended = recommendedDestination(model)
  const machine = caps?.local_compute

  return (
    <Module
      tab={`2 · ${t('modelsHub.step.destination')}`}
      aux={<span className="text-2xs font-semibold">{model.display_name}</span>}
    >
      <p className="max-w-[72ch] text-xs text-[color:var(--color-ink-2)]">
        {t('modelsHub.chooseDestinationHint')}
      </p>

      {model.may_omit_layout && (
        <div className="mt-2">
          <Notice tone="warn">{t('modelsHub.mayOmitLayout')}</Notice>
        </div>
      )}

      {/* What this machine can do, before the user chooses: without this, "Local" always looks
          possible and the refusal arrives after the click. */}
      {machine && (
        <p className="mt-2 border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-1.5 text-2xs text-[color:var(--color-ink-2)]">
          <span className="lbl !mb-0 mr-2 inline">{t('localCompute.title')}</span>
          {t('localCompute.machine', { os: machine.platform, arch: machine.arch })}
          {' · '}
          {machine.memory_gb
            ? t('localCompute.memory', { gb: String(machine.memory_gb) })
            : t('localCompute.memoryUnknown')}
          {' · '}
          {machine.usable_runtimes.length > 0
            ? machine.usable_runtimes.map((r) => localRuntimeLabel(r)).join(', ')
            : t('localCompute.reason.no_local_runtime')}
        </p>
      )}

      <div className="mt-3 grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {orderedDestinations(model).map((dest) => {
          const verdict = destinationVerdict(model, dest)
          // A destination that cannot host the model is never shown as chosen.
          const isSelected = selected === dest && verdict.ok
          const isRecommended = recommended === dest
          return (
            <button
              key={dest}
              type="button"
              disabled={!verdict.ok}
              aria-pressed={isSelected}
              onClick={() => onSelect(dest)}
              className={`group flex flex-col border p-3 text-left disabled:cursor-not-allowed disabled:bg-[color:var(--color-fill)] ${
                isSelected
                  ? 'border-[color:var(--color-sig)] bg-[color:var(--color-sig-wash)] outline outline-1 outline-[color:var(--color-sig)]'
                  : 'border-[color:var(--color-rule-field)] bg-[color:var(--color-sheet)] hover:border-[color:var(--color-ink)] disabled:border-[color:var(--color-rule)] disabled:hover:border-[color:var(--color-rule)]'
              }`}
            >
              <span className="flex flex-wrap items-center gap-2">
                <span
                  className={`text-[14px] font-bold ${verdict.ok ? '' : 'text-[color:var(--color-ink-3)]'}`}
                >
                  {t(`recognition.provider.${dest}`)}
                </span>
                {isRecommended && <Badge tone="ok">{t('modelsHub.recommended')}</Badge>}
                {verdict.publish && <Badge tone="neutral">{t('modelsHub.publishBadge')}</Badge>}
              </span>

              {verdict.ok ? (
                <>
                  <span className="mt-1 block text-xs text-[color:var(--color-ink)]">
                    {dest === 'local'
                      ? t('modelsHub.dest.localBody', {
                          runtime: localRuntimeLabel(model.local.runtime),
                        })
                      : t(`modelsHub.dest.${dest}Body`)}
                  </span>
                  <span className="mt-2 block border-t border-[color:var(--color-rule)] pt-1.5 text-2xs text-[color:var(--color-ink-2)]">
                    <span className="lbl !mb-0 inline">{t('modelsHub.youWillNeed')}</span>{' '}
                    {dest === 'local' && model.local.runtime === 'mlx-vlm'
                      ? t('modelsHub.dest.localNeedsMlx', {
                          repo: model.local.mlx_repo ?? model.hf_repo,
                        })
                      : dest === 'local' && model.local.runtime === 'onnxruntime'
                        ? t('modelsHub.dest.localNeedsOnnx', {
                            size:
                              model.approx_size_gb != null ? `~${model.approx_size_gb} GB` : '—',
                          })
                        : dest === 'local'
                          ? t('modelsHub.dest.localNeedsVllm', {
                              size:
                                model.approx_size_gb != null ? `~${model.approx_size_gb} GB` : '—',
                            })
                          : t(`modelsHub.dest.${dest}Needs`)}
                  </span>
                  {dest === 'local' && model.vram_warning && (
                    <span className="mt-1.5 flex items-start gap-1 text-2xs text-[color:var(--color-warn)]">
                      <IconWarn size={12} />
                      <span>{model.vram_warning}</span>
                    </span>
                  )}
                </>
              ) : (
                <span className="mt-1 block text-2xs text-[color:var(--color-ink-2)]">
                  {verdict.reasonKey ? t(verdict.reasonKey) : null}
                </span>
              )}
            </button>
          )
        })}
      </div>
    </Module>
  )
}
