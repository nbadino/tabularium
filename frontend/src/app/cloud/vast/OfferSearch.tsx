import { useI18n } from '../../../i18n'
import { Badge, Field } from '../../ui'
import type { VastOffersState } from './useVastOffers'

/** Search for a GPU that can serve the model, and its results. */
export function OfferSearch({ offers, busy }: { offers: VastOffersState; busy: boolean }) {
  const { t } = useI18n()
  const found = offers.found
  return (
    <div className="mt-2 border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-3">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label={t('cloud.control.gpuFilterLabel')} hint={t('cloud.control.gpuFilterHint')}>
          <input
            value={offers.gpu}
            onChange={(e) => offers.setGpu(e.target.value)}
            placeholder="RTX 4090"
            className="fld fld-mono"
          />
        </Field>
        <Field label={t('cloud.control.vramLabel')} hint={t('cloud.control.vramHint')}>
          <input
            type="number"
            min="0"
            step="1"
            value={offers.vram}
            onChange={(e) => offers.setVram(e.target.value)}
            className="fld fld-mono"
          />
        </Field>
        <Field label={t('cloud.control.maxPriceLabel')}>
          <input
            type="number"
            min="0"
            step="0.01"
            value={offers.maxPrice}
            onChange={(e) => offers.setMaxPrice(e.target.value)}
            placeholder="0.50"
            className="fld fld-mono"
          />
        </Field>
        <label className="flex items-center gap-2 text-xs sm:col-span-3">
          <input
            type="checkbox"
            checked={offers.datacenter}
            onChange={(e) => offers.setDatacenter(e.target.checked)}
          />
          {t('cloud.control.datacenterOnly')}
        </label>
      </div>
      <details className="mt-2">
        <summary className="cursor-pointer text-2xs font-semibold uppercase tracking-[0.04em] text-[color:var(--color-ink-2)]">
          {t('cloud.control.vastGuide.moreFilters')}
        </summary>
        <div className="mt-2 grid gap-3 sm:grid-cols-3">
          <Field
            label={t('cloud.control.diskLabel')}
            hint={t('cloud.control.diskHint', {
              recommended: offers.needs.diskGb,
              free: offers.needs.freeDiskGb,
            })}
          >
            <input
              type="number"
              min="10"
              value={offers.diskGb}
              onChange={(e) => offers.setDiskGb(e.target.value)}
              className="fld fld-mono"
            />
          </Field>
          <Field label={t('cloud.control.netLabel')} hint={t('cloud.control.netHint')}>
            <input
              type="number"
              min="0"
              step="10"
              value={offers.net}
              onChange={(e) => offers.setNet(e.target.value)}
              placeholder="100"
              className="fld fld-mono"
            />
          </Field>
          <Field label={t('cloud.control.cudaLabel')} hint={t('cloud.control.cudaHint')}>
            <input
              type="number"
              min="0"
              step="0.1"
              value={offers.cuda}
              onChange={(e) => offers.setCuda(e.target.value)}
              placeholder="12.4"
              className="fld fld-mono"
            />
          </Field>
          <label className="flex items-center gap-2 text-xs sm:col-span-3">
            <input
              type="checkbox"
              checked={offers.verified}
              onChange={(e) => offers.setVerified(e.target.checked)}
            />
            {t('cloud.control.verifiedOnly')}
          </label>
        </div>
      </details>
      <p className="mt-2 text-2xs text-[color:var(--color-ink-2)]">
        {t('cloud.control.compatibilityFilter', {
          model: offers.recipe?.adapter_id ?? offers.wantedAdapter,
          vram: offers.needs.vramGb,
          ram: offers.needs.hostRamGb,
          disk: offers.needs.diskGb,
          compute: (offers.recipe?.min_compute_capability ?? 7.5).toFixed(1),
          cuda: offers.needs.cuda.toFixed(1),
        })}
      </p>
      {offers.recipe?.gpu_helps === false && (
        <p className="mt-2 text-xs font-semibold text-[color:var(--color-ink)]">
          {t('cloud.control.gpuNotNeeded')}
        </p>
      )}
      <button
        type="button"
        onClick={() => void offers.search()}
        disabled={busy || !offers.recipe}
        className="btn btn-primary mt-3"
      >
        {busy ? t('cloud.control.loading') : t('cloud.control.findOffers')}
      </button>
      {found && found.items.length > 0 && (
        <div className="mt-3 divide-y divide-[color:var(--color-rule)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
          {found.items.map((offer) => (
            <div key={offer.id} className="flex flex-wrap items-center justify-between gap-3 p-2.5">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  {offer.recommended && <Badge tone="ok">{t('cloud.control.recommended')}</Badge>}
                  <span className="font-bold text-[color:var(--color-ink)]">
                    {offer.num_gpus}× {offer.gpu_name || 'GPU'}
                  </span>
                  {offer.verified && <Badge tone="ok">{t('cloud.control.verified')}</Badge>}
                  {offer.datacenter && <Badge tone="ok">{t('cloud.control.datacenter')}</Badge>}
                  <span className="mono text-xs font-semibold text-[color:var(--color-ink)]">
                    {offer.dph_total == null ? '—' : `$${offer.dph_total.toFixed(3)}/h`}
                  </span>
                  {offer.session_cost != null && (
                    <span className="mono text-xs text-[color:var(--color-ink-2)]">
                      {t('cloud.control.sessionCost', {
                        cost: offer.session_cost.toFixed(2),
                        hours: found.session_hours,
                      })}
                    </span>
                  )}
                </div>
                <div className="mono text-2xs text-[color:var(--color-ink-2)]">
                  {t('cloud.control.offerSpecs', {
                    vram: offer.gpu_ram == null ? '—' : String(Math.round(offer.gpu_ram / 1024)),
                    disk: offer.disk_space == null ? '—' : String(Math.round(offer.disk_space)),
                    net: offer.inet_down == null ? '—' : String(Math.round(offer.inet_down)),
                  })}
                  {offer.cuda_max_good != null && ` · CUDA ${offer.cuda_max_good}`}
                  {offer.compute_cap != null && ` · sm_${(offer.compute_cap / 100).toFixed(1)}`}
                  {' · '}
                  {offer.reliability == null ? '—' : `${(offer.reliability * 100).toFixed(1)}%`} ·{' '}
                  {offer.location || t('cloud.control.locationUnknown')}
                </div>
              </div>
              <button
                type="button"
                onClick={() => void offers.rent(offer)}
                disabled={busy}
                className="btn btn-sm btn-primary"
              >
                {t('cloud.control.rent')}
              </button>
            </div>
          ))}
        </div>
      )}
      {found?.items.some((offer) => offer.session_cost != null) && (
        <p className="mt-2 text-2xs text-[color:var(--color-ink-2)]">
          {t('cloud.control.sessionCostNote', {
            hours: found.session_hours,
            gb: found.download_gb,
          })}{' '}
          {found.items.some((offer) => offer.recommended) && t('cloud.control.recommendedNote')}
        </p>
      )}
    </div>
  )
}
