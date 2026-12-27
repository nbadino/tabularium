/** The mark on a lit table. Nine cells appear like lines of text, then merge into the T. */

import type { CSSProperties, PointerEvent, ReactNode } from 'react'
import { useRef, useState } from 'react'
import { MARK_PATH } from '../../app/Logo'
import { useI18n } from '../../i18n'
import { prefersReducedMotion } from '../../lib/motion'

/** The grid the mark is made of (`MARK_PATH`): [start, size] of its columns and rows. */
const COLS = [
  [2, 8.4],
  [12.2, 7.6],
  [21.6, 8.4],
] as const
const ROWS = [
  [2, 8.6],
  [12.4, 7.7],
  [21.9, 8.1],
] as const

export function AboutLogo({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const [run, setRun] = useState(0)
  const lamp = useRef<HTMLDivElement>(null)

  function follow(e: PointerEvent<HTMLDivElement>) {
    if (e.pointerType !== 'mouse' || !lamp.current || prefersReducedMotion()) return
    const box = e.currentTarget.getBoundingClientRect()
    const x = ((e.clientX - box.left) / box.width - 0.5) * 90
    const y = ((e.clientY - box.top) / box.height - 0.5) * 60
    lamp.current.style.translate = `${x}px ${y}px`
  }

  return (
    <div className="about-hero" onPointerMove={follow}>
      <div className="about-lamp" ref={lamp} />
      {children}
      <button
        type="button"
        className="about-mark"
        aria-label={t('about.replay')}
        onClick={() => setRun((n) => n + 1)}
      >
        {/* A new key restarts the entrance. The parts only play it: at rest the logo is its path. */}
        <svg key={run} viewBox="2 2 28 28" aria-hidden="true">
          <path className="about-whole" d={MARK_PATH} />
          <g className="about-parts">
            {ROWS.flatMap(([y, height], r) =>
              COLS.map(([x, width], c) => (
                <rect
                  key={`${r}-${c}`}
                  className="about-cell"
                  style={{ '--i': r * 3 + c } as CSSProperties}
                  {...{ x, y, width, height }}
                />
              )),
            )}
            <rect className="about-join-left" x="9.6" y="2" width="3.4" height="8.6" />
            <rect className="about-join-right" x="19" y="2" width="3.4" height="8.6" />
            <rect className="about-join-down" x="12.2" y="19.3" width="7.6" height="3.4" />
          </g>
        </svg>
      </button>
      <div className="about-title">
        <h1>Tabularium</h1>
        <p>{t('about.lead')}</p>
      </div>
    </div>
  )
}
