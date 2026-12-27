/** What a person does with a prefill draft: correct it, verify it, change its class, discard it. */
import { useConfirm } from '../app/confirm'
import { useI18n } from '../i18n'
import { apiDelete, apiPut } from '../lib/api'
import type { PageItem, TableGrid, TableSaveOut } from '../lib/types'
import type { PageBlocks } from './usePageBlocks'

export function useDraftActions({
  page,
  ratio,
  blocks,
  onTableSaved,
  onError,
}: {
  page: PageItem | null
  ratio: number
  blocks: PageBlocks
  onTableSaved: () => void
  onError: (error: unknown) => void
}) {
  const confirm = useConfirm()
  const { t } = useI18n()
  const { ann, draftEdits, patchDraft, patchBlock } = blocks

  /** The panel shows the text at once; the server gets it with a debounce. */
  const write = (serverId: number, content: string) => {
    patchDraft(serverId, { content })
    draftEdits.schedule(serverId, content)
  }
  const setContent = (serverId: number, content: string) => {
    const before = blocks.drafts.find((x) => x.serverId === serverId)?.content ?? ''
    write(serverId, content)
    if (before === content) return
    ann.pushStep({
      blockId: serverId,
      coalesceKey: `draft:${serverId}`,
      undo: async () => write(serverId, before),
      redo: async () => write(serverId, content),
    })
  }

  const writeConfirmed = async (serverId: number, confirmed: boolean) => {
    await draftEdits.flush()
    await patchBlock(serverId, { confirmed })
    if (page) await blocks.apply(page, ratio)
  }
  /**
   * Verify a draft: from this moment the block exists on the canvas too (`mapCanvasBlocks`) — it
   * is the gesture that turns output into annotation.
   */
  const setConfirmed = async (serverId: number, confirmed: boolean) => {
    patchDraft(serverId, { confirmed })
    try {
      await writeConfirmed(serverId, confirmed)
      ann.pushStep({
        blockId: serverId,
        undo: () => writeConfirmed(serverId, !confirmed).catch(onError),
        redo: () => writeConfirmed(serverId, confirmed).catch(onError),
      })
    } catch (e) {
      onError(e)
    }
  }

  const setLabel = async (serverId: number, label: string) => {
    try {
      await draftEdits.flush()
      await patchBlock(serverId, { label })
      patchDraft(serverId, { label })
      // A table has its box on the canvas even as a draft: it changes place.
      if (label === 'Table' && page) await blocks.apply(page, ratio)
    } catch (e) {
      onError(e)
    }
  }

  const saveGrid = async (serverId: number, grid: TableGrid): Promise<string> => {
    const out = await ann.runExternal(() =>
      apiPut<TableSaveOut>(
        `/blocks/${serverId}/table?expected_revision=${ann.getRevision()}`,
        grid,
      ),
    )
    onTableSaved()
    return out.otsl
  }

  /** Discarding cannot be undone, and neither can what was done to the draft before. */
  const reject = async (serverId: number) => {
    const ok = await confirm({
      title: t('content.rejectDraftTitle'),
      message: t('content.rejectDraftConfirm'),
      acceptLabel: t('content.rejectDraft'),
    })
    if (!ok) return
    try {
      await draftEdits.flush()
      await ann.runExternal(() =>
        apiDelete<{ annotation_revision: number }>(
          `/blocks/${serverId}?expected_revision=${ann.getRevision()}`,
        ),
      )
      ann.forgetBlock(serverId)
      blocks.setDrafts((items) => items.filter((x) => x.serverId !== serverId))
    } catch (e) {
      onError(e)
    }
  }

  /**
   * Confirm all pending drafts in one batch: flush debounced edits, patch every pending draft,
   * and reload page blocks once.
   */
  const confirmAllDrafts = async () => {
    const confirmedServerIds = new Set(
      ann.blocks.map((b) => b.serverId).filter((x): x is number => x != null),
    )
    const pending = blocks.drafts.filter((d) => !d.confirmed && !confirmedServerIds.has(d.serverId))
    if (pending.length === 0) return
    const ids = pending.map((d) => d.serverId)
    const idSet = new Set(ids)
    blocks.setDrafts((items) =>
      items.map((x) => (idSet.has(x.serverId) ? { ...x, confirmed: true } : x)),
    )
    const applyConfirmed = async (confirmed: boolean) => {
      await draftEdits.flush()
      for (const id of ids) {
        await patchBlock(id, { confirmed })
      }
      if (page) await blocks.apply(page, ratio)
    }
    try {
      await applyConfirmed(true)
      ann.pushStep({
        blockId: ids[0],
        undo: () => applyConfirmed(false).catch(onError),
        redo: () => applyConfirmed(true).catch(onError),
      })
    } catch (e) {
      if (page) await blocks.apply(page, ratio).catch(() => {})
      onError(e)
    }
  }

  return {
    setContent,
    setConfirmed,
    confirmAllDrafts,
    setLabel,
    setGrid: (serverId: number, grid: TableGrid) => patchDraft(serverId, { grid }),
    saveGrid,
    reject,
  }
}

export type DraftActions = ReturnType<typeof useDraftActions>
