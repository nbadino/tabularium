/**
 * Decisions of the prefill, without React.
 *
 * The prefill is the studio's only operation that can delete existing work (the backend runs a
 * DELETE and the grids follow through ON DELETE CASCADE). The choice of what to replace — and the
 * confirmation the user must give — must not be scattered in the JSX: here it is pure, testable
 * logic, and the UI executes it to the letter.
 */

/** What happens to the blocks already on the page. It mirrors the backend. */
export type PrefillMode = 'merge' | 'replace_drafts' | 'replace_all'

/** Legacy mode the backend accepts for compatibility: it replaces everything. */
export const LEGACY_REPLACE_ALL = 'replace_all' as const

export interface PrefillBlockLike {
  /** Provenienza prefill (`rapidocr:0.91`, `model:...`) o null se manuale. */
  prefill?: string | null
  confirmed?: boolean
  label?: string
}

/** Count of what the prefill would find on the current page. */
export interface PrefillPageSummary {
  /** All the blocks present. */
  blocks: number
  /** Prefill drafts not confirmed yet: the only work that can be redone without loss. */
  drafts: number
  /**
   * Table blocks: on the backend they carry a grid that is destroyed together with the block when
   * the mode replaces everything.
   */
  tables: number
}

export function summarizeForPrefill(blocks: PrefillBlockLike[]): PrefillPageSummary {
  return {
    blocks: blocks.length,
    drafts: blocks.filter((b) => b.prefill != null && !b.confirmed).length,
    tables: blocks.filter((b) => b.label === 'Table').length,
  }
}

/**
 * The count of the *whole* page, not only of what is on the canvas.
 *
 * Unverified drafts live in the content panel and not on the canvas (tables are the exception),
 * so `ann.blocks` alone ignores them: the confirmation dialog said "7 blocks, 1 draft" while the
 * panel showed 14 and the chosen mode was about to remove eight. A confirmation that
 * underestimates what it destroys is not a confirmation.
 */
export function summarizePage(
  blocks: PrefillBlockLike[],
  drafts: PrefillBlockLike[],
): PrefillPageSummary {
  const all: PrefillBlockLike[] = [
    ...blocks,
    ...drafts.map((d) => ({ ...d, prefill: d.prefill ?? 'draft' })),
  ]
  return summarizeForPrefill(all)
}

/**
 * The mode proposed to the user when they open the dialog:
 * - with unconfirmed drafts the point of the prefill is to redo them (`replace_drafts`);
 * - with only human work the safe choice is to add (`merge`): the user drew those blocks,
 *   deleting them is never the default;
 * - empty page: all the modes are equivalent, start from merge.
 */
export function defaultPrefillMode(summary: PrefillPageSummary): PrefillMode {
  if (summary.blocks === 0) return 'merge'
  return summary.drafts > 0 ? 'replace_drafts' : 'merge'
}

/** How much work the mode would delete, for the confirmation sentence. */
export function replacementPlan(
  mode: PrefillMode,
  summary: PrefillPageSummary,
): { blocks: number; drafts: number; tables: number } {
  switch (mode) {
    case 'merge':
      return { blocks: 0, drafts: 0, tables: 0 }
    case 'replace_drafts':
      // The tables of human work are not drafts: they survive.
      return { blocks: summary.drafts, drafts: summary.drafts, tables: 0 }
    case 'replace_all':
      return summary
  }
}

/**
 * Is an explicit confirmation needed? Yes as soon as there is something the chosen mode would
 * delete: an empty page does not ask for permission to be filled.
 */
export function prefillNeedsConfirm(
  mode: PrefillMode,
  summary: PrefillPageSummary,
): boolean {
  const plan = replacementPlan(mode, summary)
  return plan.blocks > 0
}

/** Severity of the deletion: it determines the tone of the confirmation. */
export type PrefillSeverity = 'none' | 'drafts' | 'human'

export function prefillSeverity(
  mode: PrefillMode,
  summary: PrefillPageSummary,
): PrefillSeverity {
  if (mode !== 'replace_all') return 'none'
  // replace_all also touches human work when there are manual or confirmed blocks besides the
  // drafts.
  const human = summary.blocks - summary.drafts
  return human > 0 ? 'human' : 'drafts'
}
