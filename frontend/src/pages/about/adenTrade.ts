/**
 * The example of the About page: a table from the 1912-13 Annual Statement of Sea-borne Trade
 * (value of the trade of Aden, in pounds), transcribed from the scan next to this file. The 2 of
 * 3,280,386 is smudged in print and settled by both sums; the comma missing from "8731,950" is
 * restored.
 */
export const YEARS = ['1908-09', '1909-10', '1910-11', '1911-12', '1912-13'] as const

export type Group = 'imports' | 'exports' | 'grandTotal'
export type RowKind = 'merchandise' | 'treasure' | 'total' | 'grandTotal'

export const ROWS: readonly { group: Group; kind: RowKind; values: readonly number[] }[] = [
  { group: 'imports', kind: 'merchandise', values: [2805262, 2956054, 3106131, 3296658, 3970884] },
  { group: 'imports', kind: 'treasure', values: [475124, 518112, 438424, 814601, 410236] },
  { group: 'imports', kind: 'total', values: [3280386, 3474166, 3544555, 4111259, 4381120] },
  { group: 'exports', kind: 'merchandise', values: [2580774, 2621781, 2671480, 2938327, 3560542] },
  { group: 'exports', kind: 'treasure', values: [496342, 537031, 518304, 809227, 790288] },
  { group: 'exports', kind: 'total', values: [3077116, 3158812, 3189784, 3747554, 4350830] },
  {
    group: 'grandTotal',
    kind: 'grandTotal',
    values: [6357502, 6632978, 6734339, 7858813, 8731950],
  },
]

/** [total, addend, addend], as rows. */
const SUMS = [
  [2, 0, 1],
  [5, 3, 4],
  [6, 2, 5],
] as const

export const SUM_COUNT = SUMS.length * YEARS.length

export type Mismatch = { row: number; col: number; gap: number }

/** The totals that do not match their addends, column by column. */
export function mismatches(grid: readonly (readonly number[])[]): Mismatch[] {
  return YEARS.flatMap((_, col) =>
    SUMS.flatMap(([row, a, b]) => {
      const gap = Math.abs(grid[a][col] + grid[b][col] - grid[row][col])
      return gap ? [{ row, col, gap }] : []
    }),
  )
}

/** Centre of each cell on the scan, in percent of its size. */
export const SCAN_X = [44.7, 57, 69.5, 82, 94]
export const SCAN_Y = [25.8, 34, 46.7, 59.8, 68, 81, 94]
