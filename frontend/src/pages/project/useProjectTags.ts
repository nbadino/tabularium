import type { Dispatch, SetStateAction } from 'react'
import { useMemo, useState } from 'react'
import { useI18n } from '../../i18n'
import { apiDelete, apiGet, apiPatch, apiPost } from '../../lib/api'
import type { PageItem, PageTagColor, PageTagItem, PageTagListResponse } from '../../lib/types'

interface UseProjectTagsOptions {
  projectId: number
  setPages: Dispatch<SetStateAction<PageItem[]>>
  selected: Set<number>
  resetPageLimit: () => void
  setError: (error: unknown) => void
}

export function useProjectTags({
  projectId,
  setPages,
  selected,
  resetPageLimit,
  setError,
}: UseProjectTagsOptions) {
  const { tn } = useI18n()
  const [projectTags, setProjectTags] = useState<PageTagItem[]>([])
  const [activeTagIds, setActiveTagIds] = useState<Set<number>>(() => new Set())
  const [manageTagsOpen, setManageTagsOpen] = useState(false)
  const [tagBusy, setTagBusy] = useState(false)
  const [tagNotice, setTagNotice] = useState<string | null>(null)
  const tagsById = useMemo(() => new Map(projectTags.map((tag) => [tag.id, tag])), [projectTags])

  const refreshTags = async () => {
    try {
      const res = await apiGet<PageTagListResponse>(`/projects/${projectId}/tags`)
      setProjectTags(res?.items ?? [])
    } catch {
      /* ignore transient tag refresh errors */
    }
  }

  const toggleTagFilter = (tagId: number) => {
    setActiveTagIds((cur) => {
      const next = new Set(cur)
      if (next.has(tagId)) next.delete(tagId)
      else next.add(tagId)
      return next
    })
    resetPageLimit()
  }

  const clearTagFilters = () => {
    setActiveTagIds(new Set())
    resetPageLimit()
  }

  const createPageTag = async (name: string, color: PageTagColor) => {
    const created = await apiPost<PageTagItem>(`/projects/${projectId}/tags`, { name, color })
    setProjectTags((cur) =>
      [...cur, created].sort((a, b) =>
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
      ),
    )
  }

  const updatePageTag = async (tagId: number, name: string, color: PageTagColor) => {
    const updated = await apiPatch<PageTagItem>(`/projects/${projectId}/tags/${tagId}`, {
      name,
      color,
    })
    setProjectTags((cur) =>
      cur
        .map((tag) => (tag.id === tagId ? updated : tag))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
    )
  }

  const deletePageTag = async (tagId: number) => {
    await apiDelete(`/projects/${projectId}/tags/${tagId}`)
    setProjectTags((cur) => cur.filter((tag) => tag.id !== tagId))
    setActiveTagIds((cur) => {
      if (!cur.has(tagId)) return cur
      const next = new Set(cur)
      next.delete(tagId)
      return next
    })
    setPages((cur) =>
      cur.map((p) =>
        p.tag_ids?.includes(tagId) ? { ...p, tag_ids: p.tag_ids.filter((id) => id !== tagId) } : p,
      ),
    )
  }

  const bulkAssignTags = async (addTagIds: number[], removeTagIds: number[]) => {
    const pageIds = [...selected]
    if (!pageIds.length || tagBusy) return
    setTagBusy(true)
    setError(null)
    try {
      await apiPost(`/projects/${projectId}/pages/tags`, {
        page_ids: pageIds,
        add_tag_ids: addTagIds,
        remove_tag_ids: removeTagIds,
      })
      const idSet = new Set(pageIds)
      const removeSet = new Set(removeTagIds)
      const tagOrder = new Map(projectTags.map((tag, idx) => [tag.id, idx]))
      setPages((cur) =>
        cur.map((p) => {
          if (!idSet.has(p.id)) return p
          const next = new Set((p.tag_ids ?? []).filter((tid) => !removeSet.has(tid)))
          for (const tid of addTagIds) next.add(tid)
          const sorted = [...next].sort((a, b) => (tagOrder.get(a) ?? a) - (tagOrder.get(b) ?? b))
          return { ...p, tag_ids: sorted }
        }),
      )
      setTagNotice(tn('pageTags.bulkUpdated', pageIds.length))
      await refreshTags()
    } catch (e) {
      setError(e)
    } finally {
      setTagBusy(false)
    }
  }

  return {
    projectTags,
    setProjectTags,
    tagsById,
    activeTagIds,
    setActiveTagIds,
    manageTagsOpen,
    setManageTagsOpen,
    tagBusy,
    tagNotice,
    setTagNotice,
    toggleTagFilter,
    clearTagFilters,
    createPageTag,
    updatePageTag,
    deletePageTag,
    bulkAssignTags,
  }
}
