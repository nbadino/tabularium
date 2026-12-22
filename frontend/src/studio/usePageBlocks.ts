/**
 * The open page's content: the blocks on the canvas, the drafts in the panel, and their way to
 * the server.
 *
 * Two autosaves live side by side — `useAnnotationState` for the canvas, `useDraftEdits` for the
 * drafts' text — and share one revision. `flush` waits for both: call it before anything that
 * leaves the page or reads it from the server.
 */
import { useState } from 'react'
import { apiGet, apiPatch } from '../lib/api'
import type { BlockOut, LabelDef, PageItem } from '../lib/types'
import { mapCanvasBlocks, mapDrafts } from './serverBlocks'
import type { PrefillDraft } from './types'
import { useAnnotationState } from './useAnnotationState'
import { useDraftEdits } from './useDraftEdits'

type BlockList = { items: BlockOut[]; annotation_revision?: number }

/** The undo steps on the drafts survive a re-read, except on the blocks that are gone. */
const stillThere = (items: BlockOut[]) => {
  const ids = new Set(items.map((b) => b.id))
  return (serverId: number) => ids.has(serverId)
}

export const fetchBlocks = (pageId: number) => apiGet<BlockList>(`/pages/${pageId}/annotations`)

export function usePageBlocks({ page, ratio, labels, keyboardEnabled, onError }: {
  page: PageItem | null
  ratio: number
  labels: LabelDef[]
  keyboardEnabled: boolean
  onError: (error: unknown) => void
}) {
  const ann = useAnnotationState(page, ratio, labels, keyboardEnabled)
  // Prefill results to review in the panel: formatted texts, never boxes on the image. They stay
  // until reviewed or until you change page.
  const [drafts, setDrafts] = useState<PrefillDraft[]>([])
  const patchDraft = (serverId: number, patch: Partial<PrefillDraft>) =>
    setDrafts((items) => items.map((x) => (x.serverId === serverId ? { ...x, ...patch } : x)))

  /** A change to one block outside the canvas's autosave; the revision follows by itself. */
  const patchBlock = (id: number, patch: Partial<Pick<BlockOut, 'content' | 'label' | 'confirmed'>>) =>
    ann.runExternal(() => apiPatch<BlockOut>(`/blocks/${id}?expected_revision=${ann.getRevision()}`, patch))
  const draftEdits = useDraftEdits((id, content) => patchBlock(id, { content }), onError)

  /** Counter per table: forces the reload of its crop and grid. */
  const [tableVersions, setTableVersions] = useState<Record<number, number>>({})
  const bumpTable = (serverId: number) =>
    setTableVersions((v) => ({ ...v, [serverId]: (v[serverId] ?? 0) + 1 }))

  /**
   * Replace what is shown with the server's version. The drafts are always read back too: the
   * backend writes them in a thread independent of the connection, so a prefill started and then
   * abandoned (page change, another tab) finishes anyway and its drafts are found here.
   */
  const apply = async (p: PageItem, r: number, pending?: Promise<BlockList>) => {
    const rep = await (pending ?? fetchBlocks(p.id))
    ann.reset(mapCanvasBlocks(rep.items, r), rep.annotation_revision ?? p.annotation_revision ?? 0, stillThere(rep.items))
    setDrafts(mapDrafts(rep.items))
  }

  /**
   * Realign to the server's version after someone else's change: like `apply`, but the selection
   * survives and the tables are drawn again. It discards the local work: the caller decides.
   */
  const refresh = async (p: PageItem, r: number) => {
    const rep = await fetchBlocks(p.id)
    ann.adoptRemote(mapCanvasBlocks(rep.items, r), rep.annotation_revision ?? p.annotation_revision ?? 0, stillThere(rep.items))
    setDrafts(mapDrafts(rep.items))
    for (const block of rep.items) if (block.label === 'Table') bumpTable(block.id)
  }

  return {
    ann,
    drafts,
    setDrafts,
    patchDraft,
    patchBlock,
    draftEdits,
    tableVersions,
    bumpTable,
    apply,
    refresh,
    /** Everything written so far is on the server when this resolves; it throws when it cannot. */
    flush: async () => {
      await draftEdits.flush()
      await ann.flush()
    },
    dirty: ann.dirty || draftEdits.dirty,
  }
}

export type PageBlocks = ReturnType<typeof usePageBlocks>
