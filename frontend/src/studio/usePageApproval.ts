/**
 * Approving the page from the Studio: first save, because the server judges what it has, then the
 * same "page ready" check as the Archive.
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { useConfirm } from '../app/confirm'
import { useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { ApiError, apiGet, apiPost } from '../lib/api'
import { fetchNextTask, type OpenPage } from './useOpenPage'
import type { PageBlocks } from './usePageBlocks'

const isApproved = (status: string | undefined) => status === 'approved' || status === 'exported'

/** The reasons of a refused approval, or none when the body does not carry them. */
function refusalReasons(error: ApiError): string[] {
  try {
    return (JSON.parse(error.body)?.detail?.errors ?? []) as string[]
  } catch {
    return []
  }
}

export function usePageApproval({
  open,
  blocks,
  onDraftsAutoConfirmed,
  onError,
}: {
  open: Pick<OpenPage, 'page' | 'projectId' | 'ratio' | 'patchPage' | 'setNextTask'>
  blocks: PageBlocks
  onDraftsAutoConfirmed?: (count: number) => void
  onError: (error: unknown) => void
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const { page, projectId, ratio } = open
  const { ann } = blocks
  const [approving, setApproving] = useState(false)
  // An approved page can stop being ready: its content changed, or the rules did.
  const [stillReady, setStillReady] = useState<boolean | null>(null)

  useEffect(() => {
    let current = true
    setStillReady(null)
    if (page && isApproved(page.status)) {
      void apiGet<{ ready: boolean }>(`/pages/${page.id}/readiness`)
        .then((out) => {
          if (current) setStillReady(out.ready)
        })
        .catch((e) => {
          if (current) onError(e)
        })
    }
    return () => {
      current = false
    }
  }, [page?.id, page?.status, page?.annotation_revision])

  /** The server names a block by its id; the person sees its number in the panel. */
  const readable = (reasons: string[]): string => {
    const order = (idx: number | null) => idx ?? Number.MAX_SAFE_INTEGER
    const byId = new Map(
      [...ann.blocks]
        .sort((a, b) => order(a.orderIdx) - order(b.orderIdx))
        .map((b, i) => [b.serverId, { order: i + 1, label: b.label }] as const),
    )
    return reasons
      .map((reason) =>
        reason.replace(
          /(?:blocco|block|bloc)\s+(\d+)(?:\s*\(([^)]+)\))?/gi,
          (full, rawId, rawLabel) => {
            const hit = byId.get(Number(rawId))
            if (hit)
              return t('annotate.blockRefOrder', { n: hit.order, label: labelName(hit.label) })
            return rawLabel ? t('annotate.blockRefLabel', { label: labelName(rawLabel) }) : full
          },
        ),
      )
      .join(' · ')
  }

  const askDrafts = (message: string) =>
    confirm({
      title: t('annotate.approveDraftsTitle'),
      message,
      acceptLabel: t('annotate.approveDraftsConfirm'),
    })

  /** True when the page is approved; `confirmDrafts` when the person accepted its open points. */
  const approve = async (confirmDrafts = false): Promise<boolean> => {
    if (!page || projectId === '') return false
    onError(null)
    setApproving(true)
    try {
      await blocks.flush()
      let shouldConfirmDrafts = confirmDrafts
      let autoConfirmedCount = 0
      if (!shouldConfirmDrafts) {
        const readiness = await apiGet<{ ready: boolean; errors: string[] }>(
          `/pages/${page.id}/readiness`,
        )
        if (!readiness.ready) {
          const errors = readiness.errors ?? []
          const untouchedCells = errors.some((msg) => /celle|cells|cellules/i.test(msg))
          if (untouchedCells) {
            const detail = readable(errors)
            const accepted = await askDrafts(
              [
                t('annotate.approveDraftsBody'),
                t('annotate.approveUntouchedTableWarn'),
                detail ? `(${detail})` : '',
              ]
                .filter(Boolean)
                .join(' '),
            )
            if (!accepted) return false
          } else {
            autoConfirmedCount = blocks.drafts.filter((d) => !d.confirmed).length
          }
          shouldConfirmDrafts = true
        }
      }
      const out = await apiPost<{ annotation_revision?: number }>(
        `/pages/${page.id}/approve`,
        shouldConfirmDrafts ? { confirm_drafts: true } : undefined,
      )
      if (out.annotation_revision != null) ann.syncRevision(out.annotation_revision)
      if (shouldConfirmDrafts) {
        await blocks.apply(page, ratio)
        for (const block of ann.blocks)
          if (block.label === 'Table' && block.serverId) blocks.bumpTable(block.serverId)
        if (autoConfirmedCount > 0) onDraftsAutoConfirmed?.(autoConfirmedCount)
      }
      setStillReady(true)
      open.patchPage(page.id, { status: 'approved' })
      open.setNextTask(await fetchNextTask(projectId))
      return true
    } catch (e) {
      // 409: the readiness changed between the check and the approval.
      if (!confirmDrafts && e instanceof ApiError && e.status === 409) {
        const reasons = refusalReasons(e)
        const untouchedCells = reasons.some((msg) => /celle|cells|cellules/i.test(msg))
        if (untouchedCells) {
          const accepted = await askDrafts(
            [
              t('annotate.approveDraftsBody'),
              t('annotate.approveUntouchedTableWarn'),
              readable(reasons),
            ]
              .filter(Boolean)
              .join(' '),
          )
          return accepted && (await approve(true))
        }
        return await approve(true)
      }
      onError(e)
      return false
    } finally {
      setApproving(false)
    }
  }

  const approveRef = useRef(approve)
  approveRef.current = approve
  const stableApprove = useCallback(
    (confirmDrafts = false) => approveRef.current(confirmDrafts),
    [],
  )

  return {
    approve: stableApprove,
    approving,
    approved: isApproved(page?.status) && stillReady !== false,
  }
}
