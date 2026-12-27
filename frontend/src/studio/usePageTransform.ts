/**
 * Page preprocessing & 90-degree rotation state for the Studio drawer.
 *
 * Keeps the candidate-preview pipeline (deskew, MonkeyOCRv2, four-corner perspective, manual
 * mesh) and lossless 90/180/270° rotation behind explicit block-deletion confirmation (R9), and
 * synchronises canvas image, page dimensions, sidebar thumbnails, and blocks after every master
 * mutation.
 */
import { useCallback, useEffect, useState } from 'react'
import { useConfirm } from '../app/confirm'
import { useI18n } from '../i18n'
import {
  ApiError,
  acceptTransformCandidate,
  generateTransformCandidate,
  getPageTransform,
  rejectTransformCandidate,
  resetPageTransform,
  rotatePage,
} from '../lib/api'
import { loadImageSize, scaleRatio } from '../lib/coords'
import { API_BASE } from '../lib/endpoints'
import type {
  RotateAngle,
  TransformCandidatePayload,
  TransformEngine,
  TransformState,
} from '../lib/types'
import type { OpenPage } from './useOpenPage'
import { fetchBlocks, type PageBlocks } from './usePageBlocks'

export type NormPt = [number, number]
export type MeshGrid = NormPt[][]

const ENGINES: TransformEngine[] = ['deskew', 'monkeyocr', 'perspective', 'mesh']
const NOTICE_MS = 6000

export function defaultCorners(): NormPt[] {
  return [
    [0.05, 0.05],
    [0.95, 0.05],
    [0.95, 0.95],
    [0.05, 0.95],
  ]
}

export function defaultMeshGrid(rows = 3, cols = 3): MeshGrid {
  return Array.from({ length: rows }, (_, r) =>
    Array.from({ length: cols }, (_, c) => [c / (cols - 1), r / (rows - 1)] as NormPt),
  )
}

export function usePageTransform({
  open,
  blocks,
  onMutated,
}: {
  open: OpenPage
  blocks: PageBlocks
  /** Clear derived state (consensus overlay, undo history) after a master mutation. */
  onMutated: () => void
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const { page, pageIdRef } = open

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [state, setState] = useState<TransformState | null>(null)
  const [engine, setEngine] = useState<TransformEngine>('deskew')
  const [corners, setCorners] = useState<NormPt[]>(defaultCorners)
  const [meshGrid, setMeshGrid] = useState<MeshGrid>(() => defaultMeshGrid())
  const [busy, setBusy] = useState<
    'loading' | 'generating' | 'accepting' | 'rejecting' | 'rotating' | 'resetting' | null
  >(null)
  const [error, setError] = useState<unknown>(null)
  const [previewRev, setPreviewRev] = useState(0)
  const [thumbVersions, setThumbVersions] = useState<Record<number, number>>({})
  const [notice, setNotice] = useState<string | null>(null)

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(null), NOTICE_MS)
    return () => window.clearTimeout(timer)
  }, [notice])

  // Close and reset drawer state when navigating to a different page.
  useEffect(() => {
    setDrawerOpen(false)
    setState(null)
    setError(null)
    setBusy(null)
    setCorners(defaultCorners())
    setMeshGrid(defaultMeshGrid())
  }, [page?.id])

  const loadState = useCallback(
    async (pageId: number) => {
      setBusy('loading')
      setError(null)
      try {
        const next = await getPageTransform(pageId)
        if (pageIdRef.current !== pageId) return
        setState(next)
        setPreviewRev((v) => v + 1)
        if (next.engines) {
          setEngine((cur) => {
            if (next.engines?.[cur]?.available !== false) return cur
            return ENGINES.find((e) => next.engines?.[e]?.available !== false) ?? cur
          })
        }
      } catch (e) {
        if (pageIdRef.current === pageId) setError(e)
      } finally {
        if (pageIdRef.current === pageId) setBusy(null)
      }
    },
    [pageIdRef],
  )

  const openDrawer = useCallback(() => {
    if (!page) return
    setDrawerOpen(true)
    void loadState(page.id)
  }, [page, loadState])

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false)
    setError(null)
  }, [])

  const resetPoints = useCallback(() => {
    setCorners(defaultCorners())
    setMeshGrid(defaultMeshGrid())
  }, [])

  const withBlockConfirmation = useCallback(
    async <T>(
      title: string,
      message: string,
      run: (confirmed: boolean) => Promise<T>,
    ): Promise<T | null> => {
      const hasBlocks = blocks.ann.blocks.length + blocks.drafts.length > 0
      if (hasBlocks) {
        const ok = await confirm({ title, message })
        if (!ok) return null
        return await run(true)
      }
      try {
        return await run(false)
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) {
          const ok = await confirm({ title, message })
          if (!ok) return null
          return await run(true)
        }
        throw e
      }
    },
    [blocks.ann.blocks.length, blocks.drafts.length, confirm],
  )

  const syncPageAfterMutation = useCallback(
    async (pageId: number, width: number, height: number, message: string) => {
      const version = Date.now()
      const current = open.page
      const updated = current && current.id === pageId ? { ...current, width, height } : null
      open.patchPage(pageId, { width, height })
      setThumbVersions((prev) => ({ ...prev, [pageId]: version }))
      const nextUrl = `${API_BASE}/pages/${pageId}/preview?v=${version}`
      open.setPreviewUrl(nextUrl)
      blocks.setDrafts([])
      onMutated()
      const pending = fetchBlocks(pageId)
      pending.catch(() => undefined)
      try {
        const size = await loadImageSize(nextUrl)
        if (pageIdRef.current !== pageId) return
        open.setPreviewSize(size)
        if (updated) {
          const nextRatio = size.w > 0 ? scaleRatio(size, { w: width, h: height }) : 1
          await blocks.apply(updated, nextRatio, pending)
        }
      } catch (e) {
        if (pageIdRef.current === pageId) setError(e)
      }
      open.loadSums(open.projectId)
      if (pageIdRef.current === pageId) {
        setPreviewRev((v) => v + 1)
        setNotice(message)
      }
    },
    [blocks, onMutated, open, pageIdRef],
  )

  const generate = useCallback(async () => {
    if (!page || busy) return
    const targetId = page.id
    setBusy('generating')
    setError(null)
    try {
      const payload: TransformCandidatePayload = { engine }
      if (engine === 'perspective') {
        const [origW, origH] = state?.active?.original_size ?? [page.width, page.height]
        payload.perspective_points = corners.map(([nx, ny]) => [
          Math.max(0, Math.min(origW - 1, Math.round(nx * (origW - 1)))),
          Math.max(0, Math.min(origH - 1, Math.round(ny * (origH - 1)))),
        ])
      } else if (engine === 'mesh') {
        payload.mesh_grid = meshGrid
      }
      const next = await generateTransformCandidate(targetId, payload)
      if (pageIdRef.current !== targetId) return
      setState(next)
      setPreviewRev((v) => v + 1)
    } catch (e) {
      if (pageIdRef.current === targetId) setError(e)
    } finally {
      if (pageIdRef.current === targetId) setBusy(null)
    }
  }, [busy, corners, engine, meshGrid, page, pageIdRef, state?.active?.original_size])

  const accept = useCallback(async () => {
    if (!page || busy || !state?.candidate) return
    const targetId = page.id
    setBusy('accepting')
    setError(null)
    try {
      const res = await withBlockConfirmation(
        t('annotate.transformAccept'),
        t('annotate.transformAcceptConfirm'),
        (confirmed) => acceptTransformCandidate(targetId, confirmed),
      )
      if (!res || pageIdRef.current !== targetId) return
      setState(res)
      const nextW = res.width ?? res.active?.size?.[0] ?? page.width
      const nextH = res.height ?? res.active?.size?.[1] ?? page.height
      await syncPageAfterMutation(targetId, nextW, nextH, t('annotate.transformAcceptedNotice'))
    } catch (e) {
      if (pageIdRef.current === targetId) setError(e)
    } finally {
      if (pageIdRef.current === targetId) setBusy(null)
    }
  }, [busy, page, pageIdRef, state?.candidate, syncPageAfterMutation, t, withBlockConfirmation])

  const reject = useCallback(async () => {
    if (!page || busy || !state?.candidate) return
    const targetId = page.id
    setBusy('rejecting')
    setError(null)
    try {
      const res = await rejectTransformCandidate(targetId)
      if (pageIdRef.current !== targetId) return
      setState(res)
      setPreviewRev((v) => v + 1)
    } catch (e) {
      if (pageIdRef.current === targetId) setError(e)
    } finally {
      if (pageIdRef.current === targetId) setBusy(null)
    }
  }, [busy, page, pageIdRef, state?.candidate])

  const rotate = useCallback(
    async (angle: RotateAngle) => {
      if (!page || busy) return
      const targetId = page.id
      setBusy('rotating')
      setError(null)
      try {
        const res = await withBlockConfirmation(
          t('annotate.rotateTitle'),
          t('annotate.rotateConfirm'),
          (confirmed) => rotatePage(targetId, angle, confirmed),
        )
        if (!res || pageIdRef.current !== targetId) return
        setState(res)
        await syncPageAfterMutation(
          targetId,
          res.width,
          res.height,
          t('annotate.rotateApplied', { angle }),
        )
      } catch (e) {
        if (pageIdRef.current === targetId) setError(e)
      } finally {
        if (pageIdRef.current === targetId) setBusy(null)
      }
    },
    [busy, page, pageIdRef, syncPageAfterMutation, t, withBlockConfirmation],
  )

  const reset = useCallback(async () => {
    if (!page || busy) return
    const targetId = page.id
    setBusy('resetting')
    setError(null)
    try {
      const res = await withBlockConfirmation(
        t('annotate.reset'),
        t('annotate.resetConfirm'),
        (confirmed) => resetPageTransform(targetId, confirmed),
      )
      if (!res || pageIdRef.current !== targetId) return
      const [origW, origH] = state?.active?.original_size ?? [page.width, page.height]
      const nextW = res.width ?? origW
      const nextH = res.height ?? origH
      setState((prev) =>
        prev
          ? {
              ...prev,
              active: null,
              candidate: null,
              active_preview_url: null,
              candidate_preview_url: null,
            }
          : prev,
      )
      await syncPageAfterMutation(targetId, nextW, nextH, t('annotate.resetApplied'))
    } catch (e) {
      if (pageIdRef.current === targetId) setError(e)
    } finally {
      if (pageIdRef.current === targetId) setBusy(null)
    }
  }, [
    busy,
    page,
    pageIdRef,
    state?.active?.original_size,
    syncPageAfterMutation,
    t,
    withBlockConfirmation,
  ])

  return {
    open: drawerOpen,
    openDrawer,
    closeDrawer,
    state,
    engine,
    setEngine,
    corners,
    setCorners,
    meshGrid,
    setMeshGrid,
    resetPoints,
    busy,
    error,
    dismissError: () => setError(null),
    previewRev,
    thumbVersions,
    notice,
    dismissNotice: () => setNotice(null),
    generate,
    accept,
    reject,
    rotate,
    reset,
  }
}

export type PageTransform = ReturnType<typeof usePageTransform>
