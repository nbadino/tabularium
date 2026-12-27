/**
 * What the Studio has open: the project, its pages, the page on the canvas and its preview.
 *
 * Only the state. Who changes it: `useStudioNavigation` (project and page), `useReviewRun` (the
 * recognition being reviewed), `usePageApproval` and the team controls (a page's status).
 */
import { useRef, useState } from 'react'
import { apiGet } from '../lib/api'
import { type PixelSize, scaleRatio } from '../lib/coords'
import type { LabelDef, PageItem, PageSums, PageWork, RecognitionRun } from '../lib/types'

export interface NextTask {
  id: number
  reason: string
  rel_path?: string
}

/** The project's next page to work on, as the server orders the queue. */
export async function fetchNextTask(projectId: number): Promise<NextTask | null> {
  const queue = await apiGet<{ items: NextTask[] }>(
    `/projects/${projectId}/annotation-queue?limit=1`,
  )
  return queue.items[0] ?? null
}

export function useOpenPage() {
  const [projectId, setProjectId] = useState<number | ''>('')
  const [pages, setPages] = useState<PageItem[]>([])
  const [pagesLoading, setPagesLoading] = useState(false)
  const [reviewRun, setReviewRun] = useState<RecognitionRun | null>(null)
  /** The pages are the review queue, the most doubtful first (`?order=doubt`). */
  const [queued, setQueued] = useState(false)
  const [page, setPage] = useState<PageItem | null>(null)
  const [labels, setLabels] = useState<LabelDef[]>([])
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [previewSize, setPreviewSize] = useState<PixelSize>({ w: 0, h: 0 })
  const [nextTask, setNextTask] = useState<NextTask | null>(null)
  /** A page is being opened: the canvas and the panel wait. */
  const [navBusy, setNavBusy] = useState(false)
  /** The open page's id, readable from an answer that arrives after a page change. */
  const pageIdRef = useRef<number | null>(null)

  // Sums that do not add up, per page: the list shows them next to the state. They are read again
  // when the project or the page changes and after every table save; the server recomputes only
  // the tables that changed.
  const [sums, setSums] = useState<PageSums>({})
  const sumsFor = useRef<number | ''>('')
  const loadSums = (pid: number | '') => {
    sumsFor.current = pid
    if (pid === '') return setSums({})
    apiGet<{ pages: PageSums }>(`/projects/${pid}/sum-failures`)
      .then((out) => {
        if (sumsFor.current === pid) setSums(out.pages ?? {})
      })
      .catch(() => {
        if (sumsFor.current === pid) setSums({})
      })
  }

  /** The same change on the open page and on its row in the list. */
  const patchPage = (id: number, patch: Partial<PageItem>) => {
    setPage((cur) => (cur && cur.id === id ? { ...cur, ...patch } : cur))
    setPages((items) => items.map((p) => (p.id === id ? { ...p, ...patch } : p)))
  }

  return {
    projectId,
    setProjectId,
    pages,
    setPages,
    pagesLoading,
    setPagesLoading,
    reviewRun,
    setReviewRun,
    queued,
    setQueued,
    page,
    setPage,
    labels,
    setLabels,
    previewUrl,
    setPreviewUrl,
    previewSize,
    setPreviewSize,
    nextTask,
    setNextTask,
    navBusy,
    setNavBusy,
    pageIdRef,
    sums,
    loadSums,
    patchPage,
    /** From page pixels to the pixels of the preview. */
    ratio:
      page && previewSize.w > 0 ? scaleRatio(previewSize, { w: page.width, h: page.height }) : 1,
  }
}

export type OpenPage = ReturnType<typeof useOpenPage>

/** The status a page takes after its assignment or review changed. */
export function statusAfterWork(current: string, work: PageWork, mutated?: boolean): string {
  if (!mutated && !work.assignee_id && !work.reviewer_id) return current
  if (work.state === 'pending') return 'qa'
  if (work.state === 'approved') return 'approved'
  if (work.state === 'changes_requested') return 'review'
  return ['approved', 'qa', 'exported'].includes(current) ? 'annotated' : current
}
