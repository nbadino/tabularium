/**
 * The tables' grids: saving them, and reading them again when their region changes.
 *
 * The grid's boundaries are normalised 0–1 ON THE CROP, that is, on the block's bbox. Moving or
 * widening the box leaves them where they were as a fraction and therefore elsewhere on the ink: a
 * grid that looks saved but no longer is. So after a resize the new region is read again.
 */
import { useCallback, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { apiGet, apiPost, apiPut } from '../lib/api'
import { describeError } from '../lib/errors'
import type {
  PageItem,
  PrefillEngines,
  TableDetectOut,
  TableDetectRequest,
  TableGrid,
  TableSaveOut,
} from '../lib/types'
import type { UpdateBlockOptions } from './types'
import type { PageBlocks } from './usePageBlocks'
import type { RemoteChanges } from './useRemoteChanges'

function pointsEqual(a: { x: number; y: number }[], b: { x: number; y: number }[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].x !== b[i].x || a[i].y !== b[i].y) return false
  }
  return true
}

/** Avoids a burst of detections while the box is being adjusted in several goes. */
const REDETECT_AFTER_MS = 900

// DEPRECATED: `/table/detect` is the geometric path (`services/table_detect.py`), which the
// models do not give us. It stays for the re-detection on resize, but the model-agnostic
// correction goes through the sheet. Do not extend.
const detectTable = (serverId: number, opts: TableDetectRequest) =>
  apiPost<TableDetectOut>(`/blocks/${serverId}/table/detect`, opts)

export function useTableGrids({
  page,
  blocks,
  remote,
  engines,
  onSaved,
}: {
  page: PageItem | null
  blocks: PageBlocks
  remote: Pick<RemoteChanges, 'expectOwnRevision'>
  engines: PrefillEngines | null
  onSaved: () => void
}) {
  const { t } = useI18n()
  const { ann, bumpTable } = blocks
  const [redetect, setRedetect] = useState<{
    serverId: number
    state: 'busy' | 'done' | 'stale' | 'error'
    message?: string
  } | null>(null)
  const timers = useRef<Record<number, ReturnType<typeof setTimeout>>>({})

  const save = async (serverId: number, grid: TableGrid): Promise<string> => {
    await ann.flush()
    const expected = ann.getRevision()
    const written = expected + 1
    const takeBack = page ? remote.expectOwnRevision(page.id, written) : null
    let out: TableSaveOut
    try {
      // `runExternal` also realigns the revision, or the canvas's next autosave would be rejected
      // with a made-up 409.
      out = await ann.runExternal(() =>
        apiPut<TableSaveOut>(`/blocks/${serverId}/table?expected_revision=${expected}`, grid),
      )
    } catch (error) {
      takeBack?.()
      throw error
    }
    if (page && out.annotation_revision != null && out.annotation_revision !== written) {
      remote.expectOwnRevision(page.id, out.annotation_revision)
    }
    onSaved()
    return out.otsl
  }

  /**
   * Which engine reads the table again: **the one that wrote the grid**. A table born from
   * PaddleOCR-VL and read again with the local line OCR gets worse, and by a lot: they are two
   * different models, and the second reads one cell at a time without seeing the table. The local
   * OCR is used only when the model is not served, and in that case we say so.
   */
  const engineFor = (serverId: number): { fill: 'model' | 'ocr' | 'none'; downgraded: boolean } => {
    const wantsModel = (ann.blocks.find((b) => b.serverId === serverId)?.prefill ?? '').startsWith(
      'model:',
    )
    if (wantsModel && engines?.model.available) return { fill: 'model', downgraded: false }
    return { fill: engines?.ocr.available ? 'ocr' : 'none', downgraded: wantsModel }
  }

  /**
   * Automatic only as long as there is no human work to lose: when a transcribed cell has already
   * been verified, the decision goes back to the annotator with the editor's "Detect" button.
   */
  const readAgain = async (serverId: number, force = false) => {
    try {
      // The detection runs on the saved bbox: without a flush it would read the old one.
      await blocks.flush()
      const current = await apiGet<{ grid: TableGrid | null }>(`/blocks/${serverId}/table`)
      const verified = (current.grid?.cells ?? []).some(
        (c) => (c.text ?? '').trim() !== '' && c.verified,
      )
      if (verified && !force) {
        bumpTable(serverId)
        setRedetect({ serverId, state: 'stale' })
        return
      }
      setRedetect({ serverId, state: 'busy' })
      const { fill, downgraded } = engineFor(serverId)
      const out = await detectTable(serverId, { fill })
      const saved = await apiPut<TableSaveOut>(`/blocks/${serverId}/table`, out.grid)
      ann.syncRevision(saved.annotation_revision)
      bumpTable(serverId)
      setRedetect({
        serverId,
        state: 'done',
        message:
          t('table.redetectDone', {
            rows: out.grid.rows,
            cols: out.grid.cols,
            fill: fill === 'none' ? t('table.redetectNoFill') : (out.ocr?.engine ?? fill),
          }) + (downgraded ? ` — ${t('table.redetectDowngraded')}` : ''),
      })
    } catch (e) {
      bumpTable(serverId)
      setRedetect({ serverId, state: 'error', message: describeError(e).messaggio })
    }
  }

  const latestRef = useRef({ save, readAgain, ann })
  latestRef.current = { save, readAgain, ann }

  const stableSave = useCallback(
    (serverId: number, grid: TableGrid) => latestRef.current.save(serverId, grid),
    [],
  )
  const dismissRedetect = useCallback(() => setRedetect(null), [])
  const redetectNow = useCallback((serverId: number) => {
    setRedetect({ serverId, state: 'busy' })
    void latestRef.current.readAgain(serverId, true)
  }, [])
  const moveBox = useCallback(
    (id: string, points: { x: number; y: number }[], opts?: UpdateBlockOptions) => {
      // `readAgain` is taken now, not when the timer fires: after a page change the blocks of the
      // new page no longer say which engine wrote this table.
      const { ann: curAnn, readAgain } = latestRef.current
      const block = curAnn.blocks.find((b) => b.id === id)
      const unchanged = block != null && pointsEqual(block.points, points)
      if (!unchanged) {
        curAnn.updateBlockPoints(id, points, opts)
      }
      if (unchanged || !block || block.label !== 'Table' || !block.serverId) return
      const serverId = block.serverId
      setRedetect({ serverId, state: 'busy' })
      clearTimeout(timers.current[serverId])
      timers.current[serverId] = setTimeout(() => void readAgain(serverId), REDETECT_AFTER_MS)
    },
    [],
  )
  const moveBoxes = useCallback(
    (ids: string[], dx: number, dy: number, bounds?: { w: number; h: number }) => {
      const { ann: curAnn, readAgain } = latestRef.current
      const moved = curAnn.translateBlocks(ids, dx, dy, bounds)
      if (!moved) return null
      const movedSet = new Set(moved.movedIds)
      for (const block of curAnn.blocks) {
        if (!movedSet.has(block.id) || block.label !== 'Table' || !block.serverId) continue
        const serverId = block.serverId
        setRedetect({ serverId, state: 'busy' })
        clearTimeout(timers.current[serverId])
        timers.current[serverId] = setTimeout(() => void readAgain(serverId), REDETECT_AFTER_MS)
      }
      return moved
    },
    [],
  )

  return {
    save: stableSave,
    redetect,
    dismissRedetect,
    /** Asked for by hand: it overwrites the verified cells too. */
    redetectNow,
    /** Resizing or moving a block; a table drags its grid along. */
    moveBox,
    /** Translating multiple blocks together; every moved table schedules grid re-detection. */
    moveBoxes,
  }
}
