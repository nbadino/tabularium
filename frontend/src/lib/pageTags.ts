/** Preset color palette for project-scoped page tags (single frontend owner). */
import type { PageTagColor } from './types'

export const PAGE_TAG_COLORS: readonly PageTagColor[] = [
  'slate',
  'ochre',
  'stone',
  'amber',
  'crimson',
  'sage',
  'teal',
  'plum',
] as const

export const PAGE_TAG_COLOR_HEX: Record<PageTagColor, string> = {
  slate: '#4e6b8f',
  ochre: '#b7791f',
  stone: '#9ca3af',
  amber: '#d97706',
  crimson: '#9e1c24',
  sage: '#3f7d58',
  teal: '#2c7a7b',
  plum: '#7c4d8b',
}

export const PAGE_TAG_COLOR_LABEL_KEY = {
  slate: 'pageTags.colorSlate',
  ochre: 'pageTags.colorOchre',
  stone: 'pageTags.colorStone',
  amber: 'pageTags.colorAmber',
  crimson: 'pageTags.colorCrimson',
  sage: 'pageTags.colorSage',
  teal: 'pageTags.colorTeal',
  plum: 'pageTags.colorPlum',
} as const satisfies Record<PageTagColor, string>

export function pageTagHex(color: string): string {
  return PAGE_TAG_COLOR_HEX[color as PageTagColor] ?? PAGE_TAG_COLOR_HEX.slate
}
