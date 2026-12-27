/**
 * The open page's content: the blocks on the canvas, the drafts in the panel, and their way to
 * the server.
 *
 * Two autosaves live side by side — `useAnnotationState` for the canvas, `useDraftEdits` for the
 * drafts' text — and share one revision. `flush` waits for both: call it before anything that
 * leaves the page or reads it from the server.
 */
import { useState } from 'react'
import { apiDelete, apiGet, apiPatch, apiPost } from '../lib/api'
import type {
  BlockComment,
  BlockOut,
  BlockTag,
  BlockTagType,
  LabelDef,
  PageItem,
} from '../lib/types'
import { mapCanvasBlocks, mapDrafts } from './serverBlocks'
import type { PrefillDraft } from './types'
import { useAnnotationState } from './useAnnotationState'
import { useDraftEdits } from './useDraftEdits'

export interface BlockTagCreateInput {
  tag_type: BlockTagType
  start_offset: number
  end_offset: number
  attrs?: Record<string, string | number | boolean | null | undefined>
}

type BlockList = { items: BlockOut[]; annotation_revision?: number }

/** The undo steps on the drafts survive a re-read, except on the blocks that are gone. */
const stillThere = (items: BlockOut[]) => {
  const ids = new Set(items.map((b) => b.id))
  return (serverId: number) => ids.has(serverId)
}

export const fetchBlocks = (pageId: number) => apiGet<BlockList>(`/pages/${pageId}/annotations`)

export function usePageBlocks({
  page,
  ratio,
  labels,
  keyboardEnabled,
  onError,
}: {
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
  const patchBlock = (
    id: number,
    patch: Partial<Pick<BlockOut, 'content' | 'label' | 'confirmed'>>,
  ) =>
    ann.runExternal(() =>
      apiPatch<BlockOut>(`/blocks/${id}?expected_revision=${ann.getRevision()}`, patch),
    )
  const draftEdits = useDraftEdits((id, content) => patchBlock(id, { content }), onError)

  /** Counter per table: forces the reload of its crop and grid. */
  const [tableVersions, setTableVersions] = useState<Record<number, number>>({})
  const bumpTable = (serverId: number) =>
    setTableVersions((v) => ({ ...v, [serverId]: (v[serverId] ?? 0) + 1 }))

  const flush = async () => {
    await draftEdits.flush()
    await ann.flush()
  }

  /** Resolve a serverId, flushing unsaved blocks/text first so offsets and IDs match the server. */
  const ensureServerId = async (target: {
    serverId: number | null
    clientId?: string
  }): Promise<number> => {
    if (ann.dirty || draftEdits.dirty || target.serverId == null) {
      await flush()
    }
    const sid = target.serverId ?? (target.clientId ? ann.getServerId(target.clientId) : null)
    if (sid == null) throw new Error('Block must be saved before tagging or commenting')
    return sid
  }

  const updateMetaOnTarget = (
    serverId: number,
    updater: (prev: { tags: BlockTag[]; comments: BlockComment[] }) => {
      tags?: BlockTag[]
      comments?: BlockComment[]
    },
  ) => {
    const canvasBlock = ann.blocks.find((b) => b.serverId === serverId)
    if (canvasBlock) {
      const next = updater({ tags: canvasBlock.tags ?? [], comments: canvasBlock.comments ?? [] })
      ann.patchBlockMeta(serverId, next)
    }
    setDrafts((items) =>
      items.map((d) => {
        if (d.serverId !== serverId) return d
        const next = updater({ tags: d.tags ?? [], comments: d.comments ?? [] })
        return { ...d, ...next }
      }),
    )
  }

  const createTag = async (
    target: { serverId: number | null; clientId?: string },
    input: BlockTagCreateInput,
  ): Promise<BlockTag> => {
    const sid = await ensureServerId(target)
    const created = await ann.runExternal(() =>
      apiPost<BlockTag>(`/blocks/${sid}/tags?expected_revision=${ann.getRevision()}`, {
        tag_type: input.tag_type,
        start_offset: input.start_offset,
        end_offset: input.end_offset,
        attrs: input.attrs ?? {},
      }),
    )
    updateMetaOnTarget(sid, ({ tags }) => ({
      tags: [...tags, created].sort(
        (a, b) => a.start_offset - b.start_offset || a.end_offset - b.end_offset,
      ),
    }))
    return created
  }

  const updateTag = async (
    target: { serverId: number | null; clientId?: string },
    tagId: number,
    patch: {
      tag_type?: BlockTagType
      attrs?: Record<string, string | number | boolean | null | undefined>
    },
  ): Promise<BlockTag> => {
    const sid = await ensureServerId(target)
    const updated = await ann.runExternal(() =>
      apiPatch<BlockTag>(
        `/blocks/${sid}/tags/${tagId}?expected_revision=${ann.getRevision()}`,
        patch,
      ),
    )
    updateMetaOnTarget(sid, ({ tags }) => ({
      tags: tags.map((t) => (t.id === tagId ? updated : t)),
    }))
    return updated
  }

  const deleteTag = async (
    target: { serverId: number | null; clientId?: string },
    tagId: number,
  ): Promise<void> => {
    const sid = await ensureServerId(target)
    await ann.runExternal(() =>
      apiDelete<{ deleted: boolean; id: number; annotation_revision?: number }>(
        `/blocks/${sid}/tags/${tagId}?expected_revision=${ann.getRevision()}`,
      ),
    )
    updateMetaOnTarget(sid, ({ tags }) => ({
      tags: tags.filter((t) => t.id !== tagId),
    }))
  }

  const createComment = async (
    target: { serverId: number | null; clientId?: string },
    body: string,
  ): Promise<BlockComment> => {
    const sid = await ensureServerId(target)
    const created = await ann.runExternal(() =>
      apiPost<BlockComment>(`/blocks/${sid}/comments?expected_revision=${ann.getRevision()}`, {
        body,
      }),
    )
    updateMetaOnTarget(sid, ({ comments }) => ({
      comments: [...comments, created],
    }))
    return created
  }

  const toggleCommentResolved = async (
    target: { serverId: number | null; clientId?: string },
    commentId: number,
    resolved: boolean,
  ): Promise<BlockComment> => {
    const sid = await ensureServerId(target)
    const updated = await ann.runExternal(() =>
      apiPatch<BlockComment>(
        `/blocks/${sid}/comments/${commentId}?expected_revision=${ann.getRevision()}`,
        { resolved },
      ),
    )
    updateMetaOnTarget(sid, ({ comments }) => ({
      comments: comments.map((c) => (c.id === commentId ? updated : c)),
    }))
    return updated
  }

  const deleteComment = async (
    target: { serverId: number | null; clientId?: string },
    commentId: number,
  ): Promise<void> => {
    const sid = await ensureServerId(target)
    await ann.runExternal(() =>
      apiDelete<{ deleted: boolean; id: number; annotation_revision?: number }>(
        `/blocks/${sid}/comments/${commentId}?expected_revision=${ann.getRevision()}`,
      ),
    )
    updateMetaOnTarget(sid, ({ comments }) => ({
      comments: comments.filter((c) => c.id !== commentId),
    }))
  }

  /**
   * Replace what is shown with the server's version. The drafts are always read back too: the
   * backend writes them in a thread independent of the connection, so a prefill started and then
   * abandoned (page change, another tab) finishes anyway and its drafts are found here.
   */
  const apply = async (p: PageItem, r: number, pending?: Promise<BlockList>) => {
    const rep = await (pending ?? fetchBlocks(p.id))
    ann.reset(
      mapCanvasBlocks(rep.items, r),
      rep.annotation_revision ?? p.annotation_revision ?? 0,
      stillThere(rep.items),
    )
    setDrafts(mapDrafts(rep.items))
  }

  /**
   * Realign to the server's version after someone else's change: like `apply`, but the selection
   * survives and the tables are drawn again. It discards the local work: the caller decides.
   */
  const refresh = async (p: PageItem, r: number) => {
    const rep = await fetchBlocks(p.id)
    ann.adoptRemote(
      mapCanvasBlocks(rep.items, r),
      rep.annotation_revision ?? p.annotation_revision ?? 0,
      stillThere(rep.items),
    )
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
    createTag,
    updateTag,
    deleteTag,
    createComment,
    toggleCommentResolved,
    deleteComment,
    /** Everything written so far is on the server when this resolves; it throws when it cannot. */
    flush,
    dirty: ann.dirty || draftEdits.dirty,
  }
}

export type PageBlocks = ReturnType<typeof usePageBlocks>
