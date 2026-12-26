/** What the server's blocks become in the Studio: boxes on the canvas or drafts in the panel. */
import type { BlockOut } from '../lib/types'
import type { DisplayBlock, PrefillDraft } from './types'

/** Prefill draft: generated and not confirmed by a human yet. */
function isPendingDraft(b: BlockOut): boolean {
  return Boolean(b.prefill_source) && !b.confirmed
}

/**
 * Blocks that sit on the canvas.
 *
 * The prefill's unverified drafts stay off the image: nothing generated must appear on the
 * screen. TABLES are the exception, and for a measured reason: a table's region is what the model
 * gets wrong most often, and without a box on the image there is no way to correct it (the grid's
 * boundaries live INSIDE the block's bbox).
 */
export function mapCanvasBlocks(items: BlockOut[], r: number): DisplayBlock[] {
  return items
    .filter((b) => !isPendingDraft(b) || b.label === 'Table')
    .map((b) => ({
      id: `srv-${b.id}`,
      serverId: b.id,
      label: b.label,
      kind: b.kind,
      points: b.points.map(([x, y]) => ({ x: x * r, y: y * r })),
      content: b.content,
      orderIdx: b.order_idx,
      confirmed: b.confirmed,
      prefill: b.prefill_source ?? null,
      tags: b.tags ?? [],
      comments: b.comments ?? [],
    }))
}

/** Prefill drafts that live in the content panel (never on the image). */
export function mapDrafts(items: BlockOut[]): PrefillDraft[] {
  return items
    .filter((b) => isPendingDraft(b) && b.label !== 'Table')
    .map((b) => ({
      serverId: b.id,
      label: b.label,
      content: b.content,
      confirmed: false,
      grid: null,
      points: b.points,
      source: b.prefill_source,
      tags: b.tags ?? [],
      comments: b.comments ?? [],
    }))
}
