import {
  IconDown,
  IconFit,
  IconFocus,
  IconMinus,
  IconNext,
  IconPlus,
  IconPrev,
  IconUp,
} from '../../app/icons'
import { useI18n } from '../../i18n'

export interface ViewportControlsProps {
  /** Current zoom scale (e.g. `1` for 100%). */
  scale: number
  onZoomOut: () => void
  onZoomIn: () => void
  onFit: () => void
  onZoomTo100?: () => void
  onFocusSelected?: () => void
  canFocusSelected?: boolean
  /** Pan by screen-pixel deltas (`+dx` moves content right / viewport left). */
  onPan: (dx: number, dy: number) => void
  /** Screen pixels per pan button click (default: 80). */
  panStep?: number
  /** `floating` is used over the Konva canvas; `inline` is used in the TablePageImage header. */
  variant?: 'floating' | 'inline'
  zoomOutLabel?: string
  zoomInLabel?: string
  fitTitle?: string
  className?: string
}

/**
 * Shared single-pointer viewport controls (zoom, fit, optional 100%, and directional pan)
 * used by both `StudioCanvas` and `TablePageImage` (WCAG 2.2 SC 2.5.7).
 */
export default function ViewportControls({
  scale,
  onZoomOut,
  onZoomIn,
  onFit,
  onZoomTo100,
  onFocusSelected,
  canFocusSelected = true,
  onPan,
  panStep = 80,
  variant = 'floating',
  zoomOutLabel,
  zoomInLabel,
  fitTitle,
  className = '',
}: ViewportControlsProps) {
  const { t } = useI18n()
  const pct = Math.round(scale * 100)
  const outLabel = zoomOutLabel ?? t('canvas.zoomOut')
  const inLabel = zoomInLabel ?? t('canvas.zoomIn')
  const fitLabel = fitTitle ?? t('canvas.fitTitle')

  const panGroup = (
    <div
      role="group"
      aria-label={t('canvas.panControls')}
      className={
        variant === 'floating'
          ? 'flex items-stretch border-l border-[color:var(--color-rule)]'
          : 'inline-flex items-center gap-0.5 border-l border-[color:var(--color-rule)] pl-1'
      }
    >
      <button
        type="button"
        onClick={() => onPan(panStep, 0)}
        aria-label={t('canvas.panLeft')}
        title={t('canvas.panLeft')}
        className={variant === 'floating' ? 'btn btn-sm rounded-none border-0' : 'btn btn-sm'}
      >
        <IconPrev size={11} />
      </button>
      <button
        type="button"
        onClick={() => onPan(0, panStep)}
        aria-label={t('canvas.panUp')}
        title={t('canvas.panUp')}
        className={variant === 'floating' ? 'btn btn-sm rounded-none border-0' : 'btn btn-sm'}
      >
        <IconUp size={11} />
      </button>
      <button
        type="button"
        onClick={() => onPan(0, -panStep)}
        aria-label={t('canvas.panDown')}
        title={t('canvas.panDown')}
        className={variant === 'floating' ? 'btn btn-sm rounded-none border-0' : 'btn btn-sm'}
      >
        <IconDown size={11} />
      </button>
      <button
        type="button"
        onClick={() => onPan(-panStep, 0)}
        aria-label={t('canvas.panRight')}
        title={t('canvas.panRight')}
        className={variant === 'floating' ? 'btn btn-sm rounded-none border-0' : 'btn btn-sm'}
      >
        <IconNext size={11} />
      </button>
    </div>
  )

  if (variant === 'inline') {
    return (
      <div
        role="group"
        aria-label={t('canvas.viewportControls')}
        className={`flex items-center gap-1 ${className}`}
      >
        <button
          type="button"
          className="btn btn-sm"
          title={outLabel}
          aria-label={outLabel}
          onClick={onZoomOut}
        >
          <IconMinus size={12} />
        </button>
        <span className="mono w-12 text-center text-[11px]">{pct}%</span>
        <button
          type="button"
          className="btn btn-sm"
          title={inLabel}
          aria-label={inLabel}
          onClick={onZoomIn}
        >
          <IconPlus size={12} />
        </button>
        <button
          type="button"
          className="btn btn-sm"
          title={fitLabel}
          aria-label={fitLabel}
          onClick={onFit}
        >
          <IconFit size={12} />
        </button>
        {onZoomTo100 && (
          <button
            type="button"
            className="btn btn-sm mono"
            title={t('canvas.zoom100Title')}
            aria-label={t('canvas.zoom100Title')}
            onClick={onZoomTo100}
          >
            100%
          </button>
        )}
        {panGroup}
      </div>
    )
  }

  return (
    <div
      role="group"
      aria-label={t('canvas.viewportControls')}
      className={`float-layer flex items-stretch overflow-hidden ${className}`}
    >
      <button
        type="button"
        onClick={onZoomOut}
        aria-label={outLabel}
        title={outLabel}
        className="btn btn-sm rounded-none border-0"
      >
        <IconMinus size={11} />
        <span>{t('canvas.zoomOutShort')}</span>
      </button>
      <button
        type="button"
        onClick={onFit}
        className="btn btn-sm mono rounded-none border-y-0"
        title={fitLabel}
      >
        <IconFit size={11} />
        {t('canvas.fit')} · {pct}%
      </button>
      {onZoomTo100 && (
        <button
          type="button"
          onClick={onZoomTo100}
          className="btn btn-sm mono rounded-none border-y-0 border-l-0"
          title={t('canvas.zoom100Title')}
        >
          100%
        </button>
      )}
      {onFocusSelected && (
        <button
          type="button"
          onClick={onFocusSelected}
          disabled={!canFocusSelected}
          className="btn btn-sm rounded-none border-y-0 border-l-0 disabled:cursor-not-allowed disabled:opacity-40"
          title={t('canvas.focusBlockTitle')}
        >
          <IconFocus size={11} />
          <span>{t('canvas.focusBlock')}</span>
        </button>
      )}
      <button
        type="button"
        onClick={onZoomIn}
        aria-label={inLabel}
        title={inLabel}
        className="btn btn-sm rounded-none border-0"
      >
        <IconPlus size={11} />
        <span>{t('canvas.zoomInShort')}</span>
      </button>
      {panGroup}
    </div>
  )
}
