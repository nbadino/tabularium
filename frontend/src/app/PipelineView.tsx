/**
 * The corpus's paths.
 *
 * It replaces the single chain of six stages: the corpus is worked on along three independent
 * paths — recognise, annotate, refine — and none is compulsory. Whoever only wants to recognise
 * and export must not go through dataset, training and evaluation; whoever annotates without ever
 * training is still doing complete work.
 *
 * The three rows tell the real state of each path and lead to the only action that moves it
 * forward. The block is declared, not hidden: a blocked row says what is missing.
 */
import { Link } from 'react-router'
import { useI18n } from '../i18n'
import { Badge, Module } from './ui'
import { IconNext } from './icons'
import type { Branch, Stage } from './pipeline'

function BranchRow({ branch }: { branch: Branch }) {
  const { t } = useI18n()
  const blocked = branch.state === 'blocked'
  const active = branch.state === 'active'

  return (
    <li className="border-b border-[color:var(--color-rule)] px-2 py-2 last:border-b-0">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className={branch.recommended ? 'text-[15px] font-bold tracking-[-0.02em]' : 'text-[14px] font-semibold'}>
          {branch.name}
        </span>
        {(blocked || active) && (
          <Badge tone={blocked ? 'warn' : 'sig'}>
            {blocked ? t('pipeline.stateBlocked') : t('pipeline.stateCurrent')}
          </Badge>
        )}
        {branch.detail && (
          <span className="mono text-[12px] text-[color:var(--color-ink-2)]">{branch.detail}</span>
        )}
        {blocked && (
          <span className="text-[12px] text-[color:var(--color-ink-2)]">
            {t('pipeline.needs')}: {branch.needs}
          </span>
        )}
        {!blocked && (
          <Link
            to={branch.action.to}
            className={`ml-auto shrink-0 no-underline ${branch.recommended ? 'btn btn-primary' : 'btn btn-sm'}`}
          >
            <IconNext size={12} />
            {branch.action.label}
          </Link>
        )}
      </div>
    </li>
  )
}

/** The corpus's three paths: the archive's home. */
export function CorpusPaths({ branches }: { branches: Branch[] }) {
  const { t } = useI18n()
  return (
    <Module tab={t('pipeline.pathsTab')} flush aux={<span>{t('pipeline.pathsHint')}</span>}>
      <ul className="ruled">
        {branches.map((b) => (
          <BranchRow key={b.id} branch={b} />
        ))}
      </ul>
    </Module>
  )
}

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
