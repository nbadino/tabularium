/** Anchored popover for scan brightness/contrast/invert and block overlay visibility/opacity. */
import { useEffect, useId, useRef, useState } from 'react'
import { IconSliders } from '../../app/icons'
import { Popover } from '../../app/ui'
import { useI18n } from '../../i18n'
import {
  BRIGHTNESS_MAX,
  BRIGHTNESS_MIN,
  CONTRAST_MAX,
  CONTRAST_MIN,
  type DisplaySettings,
  isDisplayModified,
  OVERLAY_OPACITY_MAX,
  OVERLAY_OPACITY_MIN,
  type TextDirection,
} from '../useDisplaySettings'

const TEXT_DIRECTION_OPTIONS: ReadonlyArray<{ value: TextDirection; labelKey: string }> = [
  { value: 'auto', labelKey: 'display.textDirectionAuto' },
  { value: 'ltr', labelKey: 'display.textDirectionLtr' },
  { value: 'rtl', labelKey: 'display.textDirectionRtl' },
]

export interface DisplayControlsPopoverProps {
  settings: DisplaySettings
  onChange: (patch: Partial<DisplaySettings>) => void
  onReset: () => void
  /** Show block overlay toggle, opacity slider, and hold-O peek hint (Studio canvas). */
  showOverlayControls?: boolean
  /** Compact trigger button (`btn-sm`), used in the table scan toolbar. */
  compact?: boolean
  /** Disable the trigger button (e.g. when no page is open). */
  disabled?: boolean
}

function Switch({
  checked,
  label,
  onToggle,
}: {
  checked: boolean
  label: string
  onToggle: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={onToggle}
      className={`relative inline-flex h-[18px] w-8 shrink-0 cursor-pointer items-center rounded-full border p-0.5 transition-colors ${
        checked
          ? 'border-[color:var(--color-sig-plate)] bg-[color:var(--color-sig-plate)]'
          : 'border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill-2)]'
      }`}
    >
      <span
        className={`block h-3 w-3 rounded-full bg-[color:var(--color-sheet)] shadow-sm transition-transform ${
          checked ? 'translate-x-3.5' : 'translate-x-0'
        }`}
      />
    </button>
  )
}

export default function DisplayControlsPopover({
  settings,
  onChange,
  onReset,
  showOverlayControls = true,
  compact = false,
  disabled = false,
}: DisplayControlsPopoverProps) {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const brightnessId = useId()
  const contrastId = useId()
  const opacityId = useId()

  const modified = isDisplayModified(settings, showOverlayControls)

  useEffect(() => {
    if (disabled && open) setOpen(false)
  }, [disabled, open])

  return (
    <div ref={rootRef} className="relative inline-flex">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={compact ? t('display.button') : undefined}
        title={t('display.title')}
        data-modified={modified ? 'true' : undefined}
        onClick={() => setOpen((v) => !v)}
        className={`btn ${compact ? 'btn-sm' : ''} ${
          open || modified
            ? '!border-[color:var(--color-sig-plate)] !text-[color:var(--color-sig-text)]'
            : ''
        }`}
      >
        <IconSliders size={12} />
        {!compact && <span>{t('display.button')}</span>}
        {modified && (
          <span
            aria-hidden="true"
            data-testid="display-active-dot"
            className="h-1.5 w-1.5 rounded-full bg-[color:var(--color-sig)]"
          />
        )}
      </button>

      {open && (
        <Popover
          ariaLabel={t('display.title')}
          onClose={() => setOpen(false)}
          outsideClickRef={rootRef}
          fallbackFocusRef={triggerRef}
          className="float-layer absolute right-0 top-full z-30 mt-1 w-[260px] max-w-[calc(100vw-1.5rem)] p-3.5 text-left"
        >
          <div className="mb-3 flex items-center justify-between">
            <span className="text-[12px] font-semibold text-[color:var(--color-ink)]">
              {t('display.title')}
            </span>
            <button
              type="button"
              onClick={onReset}
              disabled={!modified}
              className="mono cursor-pointer text-[11px] font-medium text-[color:var(--color-sig-text)] hover:underline disabled:cursor-default disabled:opacity-40 disabled:no-underline"
            >
              {t('display.reset')}
            </button>
          </div>

          <div className="space-y-3">
            <div>
              <div className="mb-1 flex items-center justify-between">
                <label htmlFor={brightnessId} className="text-[12px] text-[color:var(--color-ink)]">
                  {t('display.brightness')}
                </label>
                <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                  {settings.brightness}%
                </span>
              </div>
              <input
                id={brightnessId}
                type="range"
                min={BRIGHTNESS_MIN}
                max={BRIGHTNESS_MAX}
                step={5}
                value={settings.brightness}
                onChange={(e) => onChange({ brightness: Number(e.target.value) })}
                className="h-1 w-full cursor-pointer accent-[color:var(--color-sig)]"
              />
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <label htmlFor={contrastId} className="text-[12px] text-[color:var(--color-ink)]">
                  {t('display.contrast')}
                </label>
                <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                  {settings.contrast}%
                </span>
              </div>
              <input
                id={contrastId}
                type="range"
                min={CONTRAST_MIN}
                max={CONTRAST_MAX}
                step={5}
                value={settings.contrast}
                onChange={(e) => onChange({ contrast: Number(e.target.value) })}
                className="h-1 w-full cursor-pointer accent-[color:var(--color-sig)]"
              />
            </div>

            <div className="flex items-center justify-between pt-0.5">
              <span className="text-[12px] text-[color:var(--color-ink)]">
                {t('display.invert')}
              </span>
              <Switch
                checked={settings.invert}
                label={t('display.invert')}
                onToggle={() => onChange({ invert: !settings.invert })}
              />
            </div>

            {showOverlayControls && (
              <>
                <div className="border-t border-[color:var(--color-rule)]" />

                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <span className="text-[12px] text-[color:var(--color-ink)]">
                      {t('display.overlays')}
                    </span>
                    <kbd className="mono rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-1 py-0.5 text-2xs leading-none text-[color:var(--color-ink-2)]">
                      M
                    </kbd>
                  </div>
                  <Switch
                    checked={settings.showOverlays}
                    label={t('display.overlays')}
                    onToggle={() => onChange({ showOverlays: !settings.showOverlays })}
                  />
                </div>

                <div className={settings.showOverlays ? '' : 'opacity-50'}>
                  <div className="mb-1 flex items-center justify-between">
                    <label
                      htmlFor={opacityId}
                      className="text-[12px] text-[color:var(--color-ink)]"
                    >
                      {t('display.overlayOpacity')}
                    </label>
                    <span className="mono text-[11px] text-[color:var(--color-ink-2)]">
                      {settings.overlayOpacity}%
                    </span>
                  </div>
                  <input
                    id={opacityId}
                    type="range"
                    min={OVERLAY_OPACITY_MIN}
                    max={OVERLAY_OPACITY_MAX}
                    step={5}
                    disabled={!settings.showOverlays}
                    value={settings.overlayOpacity}
                    onChange={(e) => onChange({ overlayOpacity: Number(e.target.value) })}
                    className="h-1 w-full cursor-pointer accent-[color:var(--color-sig)] disabled:cursor-not-allowed"
                  />
                </div>

                <p className="mono pt-0.5 text-[11px] text-[color:var(--color-ink-3)]">
                  {t('display.peekHint')}
                </p>

                <div className="flex items-center justify-between pt-0.5">
                  <span className="text-[12px] text-[color:var(--color-ink)]">
                    {t('display.autoCenterSelection')}
                  </span>
                  <Switch
                    checked={settings.autoCenterSelection}
                    label={t('display.autoCenterSelection')}
                    onToggle={() =>
                      onChange({ autoCenterSelection: !settings.autoCenterSelection })
                    }
                  />
                </div>

                <div className="border-t border-[color:var(--color-rule)]" />

                <div>
                  <div className="mb-1.5 text-[12px] text-[color:var(--color-ink)]">
                    {t('display.textDirection')}
                  </div>
                  <div
                    role="group"
                    aria-label={t('display.textDirectionAria')}
                    className="grid grid-cols-3 overflow-hidden rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-fill)]"
                  >
                    {TEXT_DIRECTION_OPTIONS.map((option, idx) => {
                      const active = settings.textDirection === option.value
                      return (
                        <button
                          key={option.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => onChange({ textDirection: option.value })}
                          className={`cursor-pointer py-1 text-[11px] transition-colors ${
                            idx > 0 ? 'border-l border-[color:var(--color-rule)]' : ''
                          } ${
                            active
                              ? 'bg-[color:var(--color-sig-wash)] font-semibold text-[color:var(--color-sig-text)]'
                              : 'font-medium text-[color:var(--color-ink-2)] hover:bg-[color:var(--color-fill-2)] hover:text-[color:var(--color-ink)]'
                          }`}
                        >
                          {t(option.labelKey)}
                        </button>
                      )
                    })}
                  </div>
                </div>
              </>
            )}
          </div>
        </Popover>
      )}
    </div>
  )
}
