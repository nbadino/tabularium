/** A printed table over its transcription. The cells can be edited and the sums are recomputed. */
import { useState } from 'react'
import { useI18n } from '../../i18n'
import scan from './aden-trade.jpg'
import { mismatches, ROWS, SCAN_X, SCAN_Y, SUM_COUNT, YEARS } from './adenTrade'

const printed = () => ROWS.map((row) => [...row.values])

export function AboutExample() {
  const { t, locale } = useI18n()
  const [grid, setGrid] = useState(printed)
  const [at, setAt] = useState<{ row: number; col: number } | null>(null)

  // French groups on a narrow space that Archivo draws too thin to read.
  const format = (n: number) => n.toLocaleString(locale).replace(/\s/g, '\u00a0')
  const wrong = mismatches(grid)
  const edited = grid.some((row, r) => row.some((n, c) => n !== ROWS[r].values[c]))
  const first = wrong[0]

  function edit(row: number, col: number, text: string) {
    const n = Number(text.replace(/\D/g, '').slice(0, 9))
    setGrid((g) => g.map((line, r) => (r === row ? line.map((v, c) => (c === col ? n : v)) : line)))
  }

  return (
    <section className="about-example" id="example">
      <div className="about-w">
        <h2>{t('about.example')}</h2>
        <p className="about-lead">{t('about.exampleBody')}</p>
        <div className="about-sheet" role="region" aria-label={t('about.scanRegion')} tabIndex={0}>
          <div>
            <div className="about-scan">
              <img src={scan} width={1740} height={735} alt={t('about.scanAlt')} />
              {at && <i style={{ left: `${SCAN_X[at.col]}%`, top: `${SCAN_Y[at.row]}%` }} />}
            </div>
            <table>
              <colgroup>
                <col style={{ width: '17%' }} />
                <col style={{ width: '21.4%' }} />
                <col span={YEARS.length} />
              </colgroup>
              <thead>
                <tr>
                  <td colSpan={2} />
                  {YEARS.map((year) => (
                    <th key={year} scope="col">
                      {year}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {ROWS.map(({ group, kind }, r) => (
                  <tr
                    key={`${group}-${kind}`}
                    data-total={kind === 'total' || kind === 'grandTotal' || undefined}
                  >
                    {kind === 'merchandise' && (
                      <th rowSpan={3} scope="rowgroup">
                        {t(`about.${group}`)}
                      </th>
                    )}
                    <th scope="row" colSpan={kind === 'grandTotal' ? 2 : undefined}>
                      {t(`about.${kind}`)}
                    </th>
                    {YEARS.map((year, c) => (
                      <td
                        key={year}
                        data-wrong={wrong.some((m) => m.row === r && m.col === c) || undefined}
                      >
                        <input
                          inputMode="numeric"
                          autoComplete="off"
                          aria-label={t('about.cellLabel', {
                            group: t(`about.${group}`),
                            row: t(`about.${kind}`),
                            year,
                          })}
                          value={format(grid[r][c])}
                          onChange={(e) => edit(r, c, e.target.value)}
                          onFocus={() => setAt({ row: r, col: c })}
                          onPointerEnter={() => setAt({ row: r, col: c })}
                        />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
        <div className="about-sums">
          <p role="status">
            <b>{t('about.sums', { ok: SUM_COUNT - wrong.length, all: SUM_COUNT })}</b>
            <span>
              {first
                ? t('about.sumsGap', {
                    year: YEARS[first.col],
                    group: t(`about.${ROWS[first.row].group}`),
                    gap: format(first.gap),
                  })
                : t('about.sumsOk')}
            </span>
          </p>
          {edited && (
            <button type="button" className="btn" onClick={() => setGrid(printed())}>
              {t('about.reset')}
            </button>
          )}
        </div>
      </div>
    </section>
  )
}
