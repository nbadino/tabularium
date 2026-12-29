import type { Dispatch, SetStateAction } from 'react'
import { useState } from 'react'
import type { CollectionFilter } from '../../app/collections'
import { useConfirm } from '../../app/confirm'
import { useLiveAnnounce } from '../../app/LiveAnnouncer'
import type { PageReorderRequest } from '../../app/PageWall'
import { tn, useI18n } from '../../i18n'
import { apiDelete, apiPatch, apiPost, apiPut } from '../../lib/api'
import { describeError } from '../../lib/errors'
import { sortPagesByOrder } from '../../lib/pageLabel'
import type {
  CollectionItem,
  CollectionsOverview,
  PageItem,
  PageReorderResponse,
} from '../../lib/types'

interface UseProjectCollectionsAndOrderOptions {
  projectId: number
  pages: PageItem[]
  setPages: Dispatch<SetStateAction<PageItem[]>>
  selected: Set<number>
  setSelected: Dispatch<SetStateAction<Set<number>>>
  clearSelectionAnchor: () => void
  collectionFilter: CollectionFilter
  collections: CollectionsOverview | null
  refreshCollections: () => Promise<unknown>
  refreshPages: () => Promise<void>
  refreshTrash: () => Promise<void>
  setError: (error: unknown) => void
  setParam: (key: string, value: string | null, legacyKey?: string) => void
}

export function useProjectCollectionsAndOrder({
  projectId,
  pages,
  setPages,
  selected,
  setSelected,
  clearSelectionAnchor,
  collectionFilter,
  collections,
  refreshCollections,
  refreshPages,
  refreshTrash,
  setError,
  setParam,
}: UseProjectCollectionsAndOrderOptions) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const announce = useLiveAnnounce()

  const [nameDialog, setNameDialog] = useState<{ collection: CollectionItem | null } | null>(null)
  const [deleteDialog, setDeleteDialog] = useState<CollectionItem | null>(null)
  const [dialogBusy, setDialogBusy] = useState(false)
  const [dialogError, setDialogError] = useState<string | null>(null)
  const [moveNotice, setMoveNotice] = useState<string | null>(null)
  const [movePosIds, setMovePosIds] = useState<number[] | null>(null)
  const [movePosError, setMovePosError] = useState<unknown>(null)
  const [reorderBusy, setReorderBusy] = useState(false)

  const selectCollection = (filter: CollectionFilter) => {
    setSelected(new Set())
    clearSelectionAnchor()
    setMoveNotice(null)
    setParam('collection', filter === 'all' ? null : String(filter), 'collezione')
  }

  const movePages = async (pageIds: number[], target: number | null, targetName?: string) => {
    if (!pageIds.length) return
    setError(null)
    try {
      await apiPost(`/projects/${projectId}/pages/collection`, {
        page_ids: pageIds,
        collection_id: target,
      })
      const ids = new Set(pageIds)
      setPages((cur) => cur.map((p) => (ids.has(p.id) ? { ...p, collection_id: target } : p)))
      setSelected(new Set())
      const name =
        target == null
          ? t('collections.none')
          : (targetName ?? collections?.collections.find((c) => c.id === target)?.name ?? '')
      setMoveNotice(tn('collections.moved', pageIds.length, { name }))
      await refreshCollections()
    } catch (e) {
      setError(e)
    }
  }

  const applyServerOrder = (res: PageReorderResponse) => {
    const orderMap = new Map(res.items.map((item) => [item.id, item.sort_order]))
    setPages((cur) =>
      sortPagesByOrder(
        cur.map((page) =>
          orderMap.has(page.id) ? { ...page, sort_order: orderMap.get(page.id) } : page,
        ),
      ),
    )
  }

  const reorderPages = async (
    req: PageReorderRequest | { pageIds: number[]; targetPosition: number },
  ) => {
    if (!req.pageIds.length || reorderBusy) return
    const isModal = 'targetPosition' in req
    setReorderBusy(true)
    if (isModal) {
      setMovePosError(null)
    } else {
      setError(null)
    }
    try {
      const payload = isModal
        ? { page_ids: req.pageIds, target_position: req.targetPosition }
        : {
            page_ids: req.pageIds,
            before_page_id: req.beforePageId,
            after_page_id: req.afterPageId,
          }
      const res = await apiPost<PageReorderResponse>(
        `/projects/${projectId}/pages/reorder`,
        payload,
      )
      if (res?.items?.length) {
        applyServerOrder(res)
      } else {
        await refreshPages()
      }
      setSelected(new Set())
      setMovePosIds(null)
      setMovePosError(null)
      const notice = isModal
        ? tn('reorder.moved', req.pageIds.length, { position: req.targetPosition })
        : tn('reorder.reordered', req.pageIds.length)
      setMoveNotice(notice)
      announce(notice)
    } catch (e) {
      if (isModal) {
        setMovePosError(e)
      } else {
        setError(e)
      }
    } finally {
      setReorderBusy(false)
    }
  }

  const openMovePosition = (pageIds: number[]) => {
    setMovePosError(null)
    setMovePosIds(pageIds)
  }

  const closeMovePosition = () => {
    setMovePosIds(null)
    setMovePosError(null)
  }

  const resetPageOrder = async () => {
    if (reorderBusy) return
    const ok = await confirm({
      title: t('reorder.resetToFilename'),
      message: t('reorder.resetConfirm'),
      acceptLabel: t('reorder.resetAccept'),
    })
    if (!ok) return
    setReorderBusy(true)
    setError(null)
    try {
      const res = await apiPost<PageReorderResponse>(`/projects/${projectId}/pages/reorder`, {
        reset_to_filename: true,
      })
      if (res?.items?.length) {
        applyServerOrder(res)
      } else {
        await refreshPages()
      }
      const notice = t('reorder.resetDone')
      setMoveNotice(notice)
      announce(notice)
    } catch (e) {
      setError(e)
    } finally {
      setReorderBusy(false)
    }
  }

  const saveName = async (name: string) => {
    if (!nameDialog) return
    setDialogBusy(true)
    setDialogError(null)
    try {
      if (nameDialog.collection) {
        await apiPatch(`/projects/${projectId}/collections/${nameDialog.collection.id}`, { name })
      } else {
        const created = await apiPost<CollectionItem>(`/projects/${projectId}/collections`, {
          name,
        })
        if (selected.size) await movePages([...selected], created.id, created.name)
      }
      await refreshCollections()
      setNameDialog(null)
    } catch (e) {
      setDialogError(describeError(e).messaggio)
    } finally {
      setDialogBusy(false)
    }
  }

  const deleteCollection = async (mode: 'unassign' | 'delete') => {
    if (!deleteDialog) return
    setDialogBusy(true)
    try {
      await apiDelete(
        `/projects/${projectId}/collections/${deleteDialog.id}?pages=${mode}${mode === 'delete' ? '&confirm=true' : ''}`,
      )
      if (collectionFilter === deleteDialog.id) selectCollection('all')
      await refreshPages()
      await refreshCollections()
      if (mode === 'delete') void refreshTrash()
      setDeleteDialog(null)
    } catch (e) {
      setError(e)
      setDeleteDialog(null)
    } finally {
      setDialogBusy(false)
    }
  }

  const setCover = async (collectionId: number, pageId: number | null) => {
    setError(null)
    try {
      await apiPut(`/projects/${projectId}/collections/${collectionId}/cover`, { page_id: pageId })
      setSelected(new Set())
      const name = collections?.collections.find((c) => c.id === collectionId)?.name ?? ''
      setMoveNotice(
        t(pageId == null ? 'collections.coverCleared' : 'collections.coverSet', { name }),
      )
      await refreshCollections()
    } catch (e) {
      setError(e)
    }
  }

  const coverCandidate =
    selected.size === 1
      ? (pages.find((p) => selected.has(p.id) && p.collection_id != null) ?? null)
      : null
  const coverCollection = coverCandidate
    ? (collections?.collections.find((c) => c.id === coverCandidate.collection_id) ?? null)
    : null

  return {
    nameDialog,
    setNameDialog,
    deleteDialog,
    setDeleteDialog,
    dialogBusy,
    dialogError,
    setDialogError,
    moveNotice,
    movePosIds,
    movePosError,
    setMovePosError,
    openMovePosition,
    closeMovePosition,
    reorderBusy,
    selectCollection,
    movePages,
    reorderPages,
    resetPageOrder,
    saveName,
    deleteCollection,
    setCover,
    coverCandidate,
    coverCollection,
  }
}
