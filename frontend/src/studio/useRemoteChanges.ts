/**
 * The page is shared: who else is on it, and what to do when it changes under one's hands —
 * someone else's save, or our own table sheet open in another window.
 *
 * The rule: with nothing unsaved the new version is adopted in silence; with unsaved work nothing
 * is thrown away, the person is told and chooses.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { useConfirm } from '../app/confirm'
import {
  connectPage,
  disconnectPage,
  notifyEditing,
  onAnnotationsChanged,
  useLive,
} from '../app/live'
import { useI18n } from '../i18n'
import type { PageItem } from '../lib/types'
import type { OpenPage } from './useOpenPage'
import type { PageBlocks } from './usePageBlocks'

/** Table revisions written from here that are kept, to recognise their echo. */
const MAX_OWN_REVISIONS = 500

export function useRemoteChanges({
  page,
  ratio,
  pageIdRef,
  blocks,
  onAdopted,
  onError,
}: {
  page: PageItem | null
  ratio: number
  pageIdRef: OpenPage['pageIdRef']
  blocks: PageBlocks
  /** The server's version was taken: what depends on it is read again. */
  onAdopted: (page: PageItem) => Promise<void>
  onError: (error: unknown) => void
}) {
  const { t } = useI18n()
  const confirm = useConfirm()
  const { ann, draftEdits } = blocks
  const live = useLive()
  const [change, setChange] = useState<{ username: string; revision: number } | null>(null)

  const appliedRevision = ann.getRevision()
  useEffect(() => {
    // The WebSocket echo can precede the HTTP response: as soon as the response confirms the same
    // revision it is no longer a remote conflict.
    if (change && change.revision <= appliedRevision) setChange(null)
  }, [change?.revision, appliedRevision])

  // "Verified" ticked in the table's window: it is already on the server, here only the state is
  // realigned (a canvas block or a draft).
  const verifiedElsewhere = useRef<(serverId: number, confirmed: boolean) => void>(() => {})
  verifiedElsewhere.current = (serverId, confirmed) => {
    const block = ann.blocks.find((b) => b.serverId === serverId)
    if (block) {
      if (block.confirmed !== confirmed) ann.setBlockConfirmed(block.id, confirmed)
      return
    }
    if (!blocks.drafts.some((d) => d.serverId === serverId)) return
    blocks.patchDraft(serverId, { confirmed })
    if (page) void blocks.apply(page, ratio)
  }

  // The sheet can be open in another tab/window. Its writes advance the page's revision: realign
  // the autosave here to avoid a 409 on the canvas's next edit.
  useEffect(() => {
    if (!('BroadcastChannel' in window)) return
    const channel = new BroadcastChannel('tabularium.annotation-revision')
    channel.onmessage = ({ data }) => {
      if (data?.pageId === pageIdRef.current && Number.isInteger(data?.revision)) {
        ann.syncRevision(data.revision)
        if (Number.isInteger(data.blockId) && typeof data.confirmed === 'boolean') {
          verifiedElsewhere.current(data.blockId, data.confirmed)
        }
      }
    }
    return () => channel.close()
  }, [ann.syncRevision])

  // The HTTP response can arrive after the WebSocket. The revision a table save writes is known at
  // the time of the request: its echo must not reload the page (and so remount the sheet) under
  // one's hands.
  const ownRevisions = useRef<Set<string>>(new Set())
  /** Announce a revision about to be written from here; the returned function takes it back. */
  const expectOwnRevision = (pageId: number, revision: number): (() => void) => {
    const key = `${pageId}:${revision}`
    const known = ownRevisions.current
    known.add(key)
    if (known.size > MAX_OWN_REVISIONS) known.delete(known.values().next().value!)
    return () => known.delete(key)
  }

  const adopt = async (p: PageItem) => {
    await blocks.refresh(p, ratio)
    setChange(null)
    await onAdopted(p)
  }

  // The effect below hooks (and unhooks) on page change; the handler is in a ref because it
  // depends on state that changes at every render (revision, dirty, scale ratio) and must not
  // make the socket reopen at every edit.
  const onRemoteRevision = useRef<Parameters<typeof onAnnotationsChanged>[0]>(() => {})
  onRemoteRevision.current = (ev) => {
    if (!page || ev.pageId !== page.id) return
    if (ownRevisions.current.has(`${ev.pageId}:${ev.revision}`)) {
      ann.syncRevision(ev.revision)
      return
    }
    // Echo of our own change: the revision matches, nothing to do. Older: a save made of
    // several writes has already passed it.
    if (ev.revision <= ann.getRevision()) return
    // A write of ours is on its way: this may be its echo, ahead of the answer. Its outcome tells;
    // taking it for someone else's would read the page again and lose the canvas's undo.
    const writing = ann.getWriting()
    if (writing) {
      const again = () => onRemoteRevision.current(ev)
      void writing.then(again, again)
      return
    }
    if (ann.getDirty()) {
      const peer = live.participants.find((p) => p.userId === ev.authorId)
      setChange({
        username: peer?.username ?? ev.authorName ?? t('live.someone'),
        revision: ev.revision,
      })
      return
    }
    void adopt(page).catch(() => {
      // A transient network error: the next event (or a refresh) realigns.
    })
  }

  useEffect(() => {
    if (!page) {
      disconnectPage()
      return
    }
    connectPage(page.id)
    const off = onAnnotationsChanged((ev) => onRemoteRevision.current(ev))
    return () => {
      off()
      disconnectPage()
    }
  }, [page?.id])

  // "Is writing": true while there are changes not saved yet.
  useEffect(() => {
    if (!page) return
    notifyEditing(ann.dirty)
  }, [ann.dirty, page?.id])

  const peers = useMemo(
    () => live.participants.filter((p) => p.connId !== live.selfId),
    [live.participants, live.selfId],
  )

  return {
    /** Everyone on the page but us. */
    peers,
    /** Someone else's version, waiting for a choice because there is unsaved work here. */
    change,
    dismiss: () => setChange(null),
    /** Take the server's version without asking: for a change made from here through the server. */
    adopt,
    /** Take the server's version; what is not saved is lost, so it asks first. */
    reload: async () => {
      if (!page) return
      if (
        (ann.getDirty() || draftEdits.dirty) &&
        !(await confirm({ title: t('work.reloadTitle'), message: t('work.reloadHint') }))
      )
        return
      await draftEdits.discard()
      try {
        await blocks.apply(page, ratio)
        setChange(null)
      } catch (e) {
        onError(e)
      }
    },
    expectOwnRevision,
  }
}

export type RemoteChanges = ReturnType<typeof useRemoteChanges>
