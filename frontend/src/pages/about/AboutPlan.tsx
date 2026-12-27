/** The workflow drawn as the mark: one cell per step, lit in the order of the chosen path. */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useI18n } from '../../i18n'
import { prefersReducedMotion } from '../../lib/motion'

type Cell = 'pages' | 'read' | 'review' | 'train' | 'export' | 'evaluate'
type Path = 'read' | 'train'

const CELLS: readonly Cell[] = ['pages', 'read', 'review', 'train', 'export', 'evaluate']
const STEPS: Record<Path, readonly Cell[]> = {
  read: ['pages', 'read', 'review', 'export'],
  train: ['review', 'train', 'evaluate', 'read'],
}
const STEP_MS = 1300

export function AboutPlan() {
  const { t } = useI18n()
  const [path, setPath] = useState<Path>('read')
  const [lit, setLit] = useState<Cell>('review')
  const map = useRef<HTMLDivElement>(null)
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined)

  /** One pass along the path, then the light rests on the review, which both paths share. */
  const walk = useCallback((next: Path) => {
    clearInterval(timer.current)
    if (prefersReducedMotion()) return
    const steps = STEPS[next]
    let n = 0
    setLit(steps[0])
    timer.current = setInterval(() => {
      n += 1
      if (n < steps.length) return setLit(steps[n])
      clearInterval(timer.current)
      setLit('review')
    }, STEP_MS)
  }, [])

  useEffect(() => {
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return
        seen.disconnect()
        walk('read')
      },
      { threshold: 0.6 },
    )
    if (map.current) seen.observe(map.current)
    return () => {
      seen.disconnect()
      clearInterval(timer.current)
    }
  }, [walk])

  function show(cell: Cell) {
    clearInterval(timer.current)
    setLit(cell)
  }

  return (
    <section className="about-plan" id="plan">
      <div className="about-w">
        <h2>{t('about.plan')}</h2>
        <p className="about-lead">{t('about.planBody')}</p>
        <div className="about-plan-body">
          <div className="about-map" ref={map} aria-hidden="true">
            {CELLS.map((cell) => (
              <div
                key={cell}
                style={{ gridArea: cell }}
                data-off={!STEPS[path].includes(cell) || undefined}
                data-lit={cell === lit || undefined}
              >
                {t(`about.cell.${cell}`)}
              </div>
            ))}
          </div>
          <div>
            <div className="about-seg" role="group" aria-label={t('about.paths')}>
              {(['read', 'train'] as const).map((p) => (
                <button
                  key={p}
                  type="button"
                  aria-pressed={p === path}
                  onClick={() => {
                    setPath(p)
                    walk(p)
                  }}
                >
                  {t(p === 'read' ? 'about.pathRead' : 'about.pathTrain')}
                </button>
              ))}
            </div>
            <ol className="about-steps">
              {STEPS[path].map((cell) => (
                <li key={cell}>
                  <button
                    type="button"
                    onPointerEnter={() => show(cell)}
                    onFocus={() => show(cell)}
                    onClick={() => show(cell)}
                  >
                    <b>{t(`about.${path}.${cell}`)}</b>
                    <span>{t(`about.${path}.${cell}Body`)}</span>
                  </button>
                </li>
              ))}
            </ol>
          </div>
        </div>
      </div>
    </section>
  )
}
