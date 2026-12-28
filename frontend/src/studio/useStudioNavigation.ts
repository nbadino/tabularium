/**
 * From one page to the next, and from one project to another.
 *
 * Nothing is left before the work on it is on the server: a failed save keeps the person on the
 * page, with the error. The URL always says where one is, so a refresh or a link reopen the same
 * point.
 */
import { useCallback, useEffect, useMemo, useRef } from 'react'
import { useSearchParams } from 'react-router'
import { useProjects, useRouteProjectId, writeActiveProject } from '../app/activeProject'
import { apiGet } from '../lib/api'
import { loadImageSize, type PixelSize, scaleRatio } from '../lib/coords'
import { API_BASE } from '../lib/endpoints'
import type { LabelDef, PageItem, ReviewQueueOut } from '../lib/types'
import { fetchNextTask, type OpenPage } from './useOpenPage'
import { fetchBlocks, type PageBlocks } from './usePageBlocks'
import { fetchRun, useRequestedRun } from './useReviewRun'

type PagePrefetch = {
  pageId: number
  projectId: number
  url: string
  size: Promise<PixelSize>
  blocks: ReturnType<typeof fetchBlocks>
}

/** Work the person can do on the page now, as the server says. */
const isMine = (p: PageItem) => Boolean(p.work?.can_submit || p.work?.can_review)
const isFree = (p: PageItem) => !p.work?.assignee_id && !['approved', 'exported'].includes(p.status)

export function useStudioNavigation({
  open,
  blocks,
  onLeavePage,
  onError,
}: {
  open: OpenPage
  blocks: PageBlocks
  /** Forget what belonged to the page being left; called once its work is saved. */
  onLeavePage: () => void
  onError: (error: unknown) => void
}) {
  const [searchParams, setSearchParams] = useSearchParams()
  const routeProjectId = useRouteProjectId()
  const requestedProject = routeProjectId ?? (Number(searchParams.get('project')) || null)
  const requestedPage = Number(searchParams.get('page')) || null
  /** The block a search result or an exported row points at. */
  const requestedBlock = Number(searchParams.get('block')) || null
  const byDoubt = searchParams.get('order') === 'doubt'
  const requestedRun = useRequestedRun()
  const { projectId, pages, page, reviewRun, navBusy, setNavBusy, pageIdRef, loadSums } = open
  const { ann } = blocks
  const prefetchRef = useRef<PagePrefetch | null>(null)
  const initialPrefetchStartedRef = useRef(false)
  const navSeqRef = useRef(0)

  useEffect(
    () => () => {
      navSeqRef.current += 1
      prefetchRef.current = null
    },
    [],
  )

  // The list counts the drafts of the open page as they are verified, without reading it again.
  const draftCount = useMemo(
    () =>
      blocks.drafts.length + ann.blocks.filter((b) => Boolean(b.prefill) && !b.confirmed).length,
    [blocks.drafts.length, ann.blocks],
  )
  useEffect(() => {
    if (!page || navBusy) return
    open.setPages((cur) => {
      const match = cur.find((p) => p.id === page.id)
      if (!match || match.drafts === draftCount) return cur
      return cur.map((p) => (p.id === page.id ? { ...p, drafts: draftCount } : p))
    })
  }, [page?.id, navBusy, draftCount])

  const openProject = async (pid: number | '') => {
    // Changing project unmounts the whole state, the autosave's debounce would not be enough.
    try {
      await blocks.flush()
    } catch (e) {
      onError(e)
      return
    }
    open.setProjectId(pid)
    writeActiveProject(pid === '' ? null : pid)
    // Changing project drops page and run, which belonged to the other one.
    if (routeProjectId == null && pid !== requestedProject) {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          if (pid === '') next.delete('project')
          else next.set('project', String(pid))
          next.delete('page')
          next.delete('run')
          next.delete('order')
          next.delete('block')
          return next
        },
        { replace: true },
      )
    }
    loadSums(pid)
    open.setPage(null)
    pageIdRef.current = null
    open.setPages([])
    open.setReviewRun(null)
    open.setQueued(false)
    open.setPreviewUrl(null)
    ann.reset()
    const seq = ++navSeqRef.current
    prefetchRef.current = null
    if (pid === '') return
    open.setPagesLoading(true)
    // When opening a deep-linked page on mount, start fetching its preview and annotations
    // alongside the project's page list instead of waiting for the list to resolve first.
    if (
      !initialPrefetchStartedRef.current &&
      requestedPage != null &&
      (requestedProject == null || requestedProject === pid)
    ) {
      initialPrefetchStartedRef.current = true
      const url = `${API_BASE}/pages/${requestedPage}/preview`
      const size = loadImageSize(url)
      const pendingBlocks = fetchBlocks(requestedPage)
      size.catch(() => undefined)
      pendingBlocks.catch(() => undefined)
      prefetchRef.current = {
        pageId: requestedPage,
        projectId: pid,
        url,
        size,
        blocks: pendingBlocks,
      }
    }
    try {
      const [run, list, { labels }, nextTask, queue] = await Promise.all([
        requestedRun && (requestedProject == null || requestedProject === pid)
          ? fetchRun(pid, requestedRun, requestedPage)
          : null,
        apiGet<{ items: PageItem[] }>(`/projects/${pid}/pages`),
        apiGet<{ labels: LabelDef[] }>(`/projects/${pid}/labels`),
        fetchNextTask(pid),
        byDoubt && !requestedRun && (requestedProject == null || requestedProject === pid)
          ? apiGet<ReviewQueueOut>(`/projects/${pid}/review-queue`)
          : null,
      ])
      if (navSeqRef.current !== seq) return
      let resolvedPages: PageItem[]
      if (run) {
        const byId = new Map(list.items.map((item) => [item.id, item]))
        resolvedPages = (run.items ?? [])
          .map((item) => byId.get(item.page_id))
          .filter((item): item is PageItem => Boolean(item))
        open.setPages(resolvedPages)
        open.setReviewRun(run)
      } else if (queue) {
        const byId = new Map(list.items.map((item) => [item.id, item]))
        const ids = queue.items.map((item) => item.page_id)
        // The page asked for may have left the queue since: it still opens, first.
        if (requestedPage != null && !ids.includes(requestedPage)) ids.unshift(requestedPage)
        resolvedPages = ids
          .map((id) => byId.get(id))
          .filter((item): item is PageItem => Boolean(item))
        open.setPages(resolvedPages)
        open.setQueued(true)
      } else {
        resolvedPages = list.items
        open.setPages(resolvedPages)
      }
      if (
        prefetchRef.current &&
        (prefetchRef.current.projectId !== pid ||
          !resolvedPages.some((item) => item.id === prefetchRef.current?.pageId))
      ) {
        prefetchRef.current = null
      }
      open.setNextTask(nextTask)
      open.setLabels(labels)
      ann.setActiveLabel(
        labels.some((l) => l.name === 'Text') ? 'Text' : (labels[0]?.name ?? 'Text'),
      )
    } catch (e) {
      if (navSeqRef.current === seq) {
        prefetchRef.current = null
        onError(e)
      }
    } finally {
      if (navSeqRef.current === seq) open.setPagesLoading(false)
    }
  }

  const openPage = async (pid: number) => {
    const p = pages.find((x) => x.id === pid)
    if (!p) return
    loadSums(projectId)
    if (navBusy) return
    setNavBusy(true)
    try {
      // The debounced timer would be cancelled by the page change and the last edits would stay
      // only in the browser.
      await blocks.flush()
    } catch (e) {
      onError(e)
      setNavBusy(false)
      return
    }
    open.setPage(p)
    pageIdRef.current = p.id
    onLeavePage()
    // Without it, a refresh brought back an empty Studio and the open page was lost.
    if (requestedPage !== p.id) {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev)
          if (projectId !== '' && routeProjectId == null) next.set('project', String(projectId))
          next.set('page', String(p.id))
          next.delete('block')
          return next
        },
        { replace: true },
      )
    }
    blocks.setDrafts([])
    const seq = ++navSeqRef.current
    const prefetched = prefetchRef.current
    prefetchRef.current = null
    const matched =
      prefetched && prefetched.pageId === pid && prefetched.projectId === projectId
        ? prefetched
        : null
    const url = matched?.url ?? `${API_BASE}/pages/${pid}/preview`
    open.setPreviewUrl(url)
    // The blocks are requested together with the image, not after it: its size
    // is only needed to apply them, and waiting for the preview (hundreds of KB)
    // before asking for them made every page open noticeably slower.
    const pendingSize = matched?.size ?? loadImageSize(url)
    const pendingBlocks = matched?.blocks ?? fetchBlocks(pid)
    pendingSize.catch(() => undefined)
    pendingBlocks.catch(() => undefined) // the await below reports the error
    try {
      const size = await pendingSize
      if (navSeqRef.current !== seq) return
      open.setPreviewSize(size)
      const ratio = size.w > 0 ? scaleRatio(size, { w: p.width, h: p.height }) : 1
      const rep = await pendingBlocks
      if (navSeqRef.current !== seq) return
      await blocks.apply(p, ratio, Promise.resolve(rep))
      if (navSeqRef.current !== seq) return
      if (requestedBlock != null && requestedPage === p.id)
        ann.setSelectedId(`srv-${requestedBlock}`)
    } catch (e) {
      if (navSeqRef.current === seq) onError(e)
    } finally {
      if (navSeqRef.current === seq) setNavBusy(false)
    }
  }

  // --- what the URL asks for, or the first useful page --------------------------
  const projects = useProjects((pid) => void openProject(requestedProject ?? pid), onError)

  // The bulk results open the page to verify directly. The link is reproducible and does not
  // depend on the project remembered in the last browser.
  useEffect(() => {
    if (
      routeProjectId == null &&
      requestedProject != null &&
      projectId !== requestedProject &&
      projects.some((p) => p.id === requestedProject)
    ) {
      void openProject(requestedProject)
    }
  }, [routeProjectId, requestedProject, projectId, projects])

  useEffect(() => {
    if (
      requestedPage != null &&
      page?.id !== requestedPage &&
      pages.some((p) => p.id === requestedPage) &&
      !navBusy
    ) {
      void openPage(requestedPage)
    }
  }, [requestedPage, page?.id, pages, navBusy])

  useEffect(() => {
    if (!page && requestedPage == null && pages.length && !navBusy)
      void openPage((pages.find(isMine) ?? pages[0]).id)
  }, [pages, page, requestedPage, navBusy])

  // --- the page after this one ---------------------------------------------------
  const index = useMemo(() => (page ? pages.findIndex((p) => p.id === page.id) : -1), [page, pages])
  const next = useMemo(() => {
    if (reviewRun || open.queued) return pages[index + 1] ?? null
    const others = pages.filter((p) => p.id !== page?.id)
    // A review goes through its run or its queue in order; otherwise one's own work first, then what is free.
    return others.find(isMine) ?? others.find(isFree) ?? null
  }, [reviewRun, open.queued, pages, index, page?.id])

  const navActionsRef = useRef({ openProject, openPage, index, pages, next, navBusy })
  navActionsRef.current = { openProject, openPage, index, pages, next, navBusy }

  const stableOpenProject = useCallback(
    (pid: number | '') => navActionsRef.current.openProject(pid),
    [],
  )
  const stableOpenPage = useCallback((pid: number) => navActionsRef.current.openPage(pid), [])
  const openNext = useCallback(() => {
    const target = navActionsRef.current.next
    if (target) void navActionsRef.current.openPage(target.id)
  }, [])
  const step = useCallback((delta: number) => {
    const { index: curIndex, pages: curPages, navBusy: isBusy } = navActionsRef.current
    const target = curIndex >= 0 ? curPages[curIndex + delta] : undefined
    if (target && !isBusy) void navActionsRef.current.openPage(target.id)
  }, [])

  return {
    projects,
    projectFixed: routeProjectId != null,
    openProject: stableOpenProject,
    openPage: stableOpenPage,
    /** Position of the open page in the list, or -1. */
    index,
    next,
    openNext,
    /** The page before (-1) or after (1) in the list. */
    step,
  }
}
