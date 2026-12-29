import { IconDown, IconNext, IconPrev, IconUp } from '../../app/icons'
import { useI18n } from '../../i18n'
import type { NormPt } from '../usePageTransform'
import NumericDraftInput from './NumericDraftInput'

export interface GeometryPointItem {
  id: string
  label: string
  x: number
  y: number
}

export interface PointGeometryControlsProps {
  points: GeometryPointItem[]
  selectedId: string
  onSelectPoint: (id: string) => void
  onNudgePoint: (id: string, dx: number, dy: number) => void
  onSetPoint: (id: string, next: NormPt) => void
  /** Step in normalized 0..1 coordinates per nudge button click (default: 0.01 = 1%). */
  step?: number
  disabled?: boolean
  className?: string
}

/**
 * Shared single-pointer and numeric coordinate controls for normalized 0..1 handle points
 * (WCAG 2.2 SC 2.1.1 & SC 2.5.7). Modeled on `BlockGeometryControls` so perspective corners
 * and manual mesh vertices can be repositioned without dragging.
 */
export default function PointGeometryControls({
  points,
  selectedId,
  onSelectPoint,
  onNudgePoint,
  onSetPoint,
  step = 0.01,
  disabled = false,
  className = '',
}: PointGeometryControlsProps) {
  const { t } = useI18n()
  if (points.length === 0) return null

  const active = points.find((pt) => pt.id === selectedId) ?? points[0]
  const xPct = Math.round(active.x * 100)
  const yPct = Math.round(active.y * 100)

  const commitAxis = (axis: 'x' | 'y', parsed: number) => {
    if (!Number.isFinite(parsed)) return
    const nextVal = parsed / 100
    onSetPoint(active.id, axis === 'x' ? [nextVal, active.y] : [active.x, nextVal])
  }

  const inputClass = 'fld mono h-6 !w-14 px-1 text-[11px]'

  return (
    <div
      role="group"
      aria-label={t('annotate.transformPointControls')}
      className={`flex flex-wrap items-center gap-1.5 rounded-[var(--radius-sm)] border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-2 py-1 text-[11px] ${className}`}
    >
      <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
        <span>{t('annotate.transformPointSelect')}</span>
        <select
          value={active.id}
          disabled={disabled}
          onChange={(e) => onSelectPoint(e.target.value)}
          aria-label={t('annotate.transformPointSelect')}
          className="fld h-6 !w-auto min-w-[11rem] px-1.5 text-[11px]"
        >
          {points.map((pt) => (
            <option key={pt.id} value={pt.id}>
              {pt.label}
            </option>
          ))}
        </select>
      </label>

      <div className="inline-flex items-center gap-0.5 border-l border-[color:var(--color-rule)] pl-1.5">
        <button
          type="button"
          disabled={disabled}
          className="btn btn-sm min-h-[24px] min-w-[24px]"
          aria-label={t('annotate.transformMovePointLeft')}
          title={t('annotate.transformMovePointLeft')}
          onClick={() => onNudgePoint(active.id, -step, 0)}
        >
          <IconPrev size={11} />
        </button>
        <button
          type="button"
          disabled={disabled}
          className="btn btn-sm min-h-[24px] min-w-[24px]"
          aria-label={t('annotate.transformMovePointUp')}
          title={t('annotate.transformMovePointUp')}
          onClick={() => onNudgePoint(active.id, 0, -step)}
        >
          <IconUp size={11} />
        </button>
        <button
          type="button"
          disabled={disabled}
          className="btn btn-sm min-h-[24px] min-w-[24px]"
          aria-label={t('annotate.transformMovePointDown')}
          title={t('annotate.transformMovePointDown')}
          onClick={() => onNudgePoint(active.id, 0, step)}
        >
          <IconDown size={11} />
        </button>
        <button
          type="button"
          disabled={disabled}
          className="btn btn-sm min-h-[24px] min-w-[24px]"
          aria-label={t('annotate.transformMovePointRight')}
          title={t('annotate.transformMovePointRight')}
          onClick={() => onNudgePoint(active.id, step, 0)}
        >
          <IconNext size={11} />
        </button>
      </div>

      <div className="inline-flex items-center gap-1 border-l border-[color:var(--color-rule)] pl-1.5">
        <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
          <span>{t('annotate.transformPointX')}</span>
          <NumericDraftInput
            min={0}
            max={100}
            step={1}
            disabled={disabled}
            value={xPct}
            resetKey={active.id}
            onCommit={(nextVal) => commitAxis('x', nextVal)}
            aria-label={t('annotate.transformPointX')}
            className={inputClass}
          />
        </label>
        <label className="inline-flex items-center gap-1 text-[color:var(--color-ink-2)]">
          <span>{t('annotate.transformPointY')}</span>
          <NumericDraftInput
            min={0}
            max={100}
            step={1}
            disabled={disabled}
            value={yPct}
            resetKey={active.id}
            onCommit={(nextVal) => commitAxis('y', nextVal)}
            aria-label={t('annotate.transformPointY')}
            className={inputClass}
          />
        </label>
      </div>
    </div>
  )
}
