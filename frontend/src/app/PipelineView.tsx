import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { IconNext } from './icons'
import type { Stage } from './pipeline'
import { Badge } from './ui'

/**
 * The missing prerequisite, not the map of the path.
 *
 * On a phase page there is only one question: "why can I not proceed?". As long as the
 * prerequisite is there, this strip does not appear: the page does its job and does not repeat
 * the whole path in miniature. When it is missing, it says what is missing and leads to the point
 * that unblocks it.
 */
export function PipelineStrip({ stages, here }: { stages: Stage[]; here: string }) {
  const { t } = useI18n()
  const i = stages.findIndex((s) => s.id === here)
  if (i < 0) return null
  const stage = stages[i]
  if (stage.state !== 'blocked') return null
  const prerequisite = here === 'train' ? 'dataset' : here === 'evaluate' ? 'annotate' : null
  const blocking = prerequisite
    ? stages.find((s) => s.id === prerequisite && s.state !== 'done')
    : stages.slice(0, i).find((s) => s.state !== 'done')

  return (
    <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1.5 border border-[color:var(--color-warn)] bg-[color:var(--color-warn-wash)] px-2 py-1.5">
      <Badge tone="warn">{t('pipeline.stateBlocked')}</Badge>
      <span className="text-[12px] text-[color:var(--color-ink)]">
        {t('pipeline.requires')} {stage.needs}
      </span>
      {blocking && (
        <Link to={blocking.action.to} className="btn btn-sm ml-auto no-underline">
          <IconNext size={11} />
          {blocking.action.label}
        </Link>
      )}
    </div>
  )
}
