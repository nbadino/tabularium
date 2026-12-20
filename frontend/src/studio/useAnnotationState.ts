import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, apiGet, apiPut } from '../lib/api'
import { bboxPoints, toPage } from '../lib/coords'
import type { BlockBulkWrite, BlockListOut, BlockOut, LabelDef, PageItem, TableGrid, TableGridOut, TableSaveOut } from '../lib/types'
import type { DisplayBlock, SaveStatus, Tool } from './types'
import { useHistory } from './useHistory'
import { t } from '../i18n'

let _cid = 0
function nextId(): string {
  _cid += 1
  return `c${_cid}`
}

/** Stato remoto allegato dal server a un conflitto di annotazione. */
type RemoteState = { items: BlockOut[]; annotation_revision?: number }

function remoteOf(error: ApiError): RemoteState | null {
  try {
    const detail = (JSON.parse(error.body) as { detail?: unknown }).detail
    if (!detail || typeof detail !== 'object') return null
    const remote = (detail as { remote?: unknown }).remote
    if (!remote || typeof remote !== 'object') return null
    return remote as RemoteState
  } catch {
    return null
  }
}

type SentItem = BlockBulkWrite['items'][number]

/** Segno di un blocco, per confrontare ciò che abbiamo mandato con ciò che il
 *  server ha davvero. */
function signature(b: {
  label: string
  kind: string
  points: number[][]
  content: string
  order_idx?: number | null
  confirmed?: boolean
}): string {
  return JSON.stringify([
    b.label,
    b.kind,
    b.points,
    b.content,
    b.order_idx ?? null,
    Boolean(b.confirmed),
  ])
}

/**
 * Vero se il server ha già esattamente i blocchi che stavamo mandando.
 *
 * Il conflitto più frequente non viene da un altro utente ma da noi: due
 * salvataggi partiti insieme portano la stessa revisione attesa, il primo la
 * fa avanzare e il secondo si sente rispondere che la pagina è cambiata. Se il
 * contenuto remoto coincide con il nostro, non c'è nulla da risolvere.
 *
 * Prudente per costruzione: basta un blocco nuovo, ancora senza id, perché la
 * corrispondenza non si possa dimostrare, e allora il conflitto resta.
 */
function landedAlready(error: ApiError, sent: SentItem[], deleted: number[]): boolean {
  const remote = remoteOf(error)
  if (!remote?.items) return false
  const byId = new Map(remote.items.map((b) => [b.id, b]))
  const canvas = remote.items.filter((b) => !b.prefill_source || b.confirmed || b.label === 'Table')
  if (canvas.length !== sent.length || deleted.some((id) => byId.has(id))) return false
  return sent.every((item) => {
    if (item.id == null) return false
    const mirror = byId.get(item.id)
    return !!mirror && signature(mirror) === signature(item)
  })
}

export interface ReadingChange {
  patch?: { id: string; label: string; content: string }[]
  remove?: string[]
  add?: { points: { x: number; y: number }[]; label: string; content: string }[]
}

export interface UseAnnotationStateReturn {
  blocks: DisplayBlock[]
  selectedId: string | null
  setSelectedId: (id: string | null) => void
  tool: Tool
  setTool: (t: Tool) => void
  activeLabel: string
  setActiveLabel: (l: string) => void
  save: SaveStatus
  canUndo: boolean
  canRedo: boolean
  undo: () => void
  redo: () => void
  addBlock: (input: { kind: 'rect' | 'polygon'; points: { x: number; y: number }[]; label: string }) => void
  updateBlockPoints: (id: string, points: { x: number; y: number }[]) => void
  /** Blocco già scritto dal backend (streaming prefill): si aggiunge al
   *  canvas senza selezionarlo, con `serverId` noto. */
  insertServerBlock: (block: DisplayBlock) => void
  setBlockLabel: (id: string, label: string) => void
  setBlockContent: (id: string, content: string) => void
  setBlockConfirmed: (id: string, confirmed: boolean) => void
  deleteBlock: (id: string) => void
  /** Confronto modelli: la lettura di un modello entra in un solo passo di
   *  undo — `patch` riscrive classe e testo, `remove` toglie, `add` aggiunge
   *  (coordinate display). */
  applyReading: (change: ReadingChange) => void
  moveBlock: (id: string, dir: -1 | 1) => void
  reorderReset: () => void
  saveNow: () => Promise<void>
  /** Vero se ci sono modifiche non ancora persistite. */
  dirty: boolean
  /** Lettura sincrona di `dirty`: serve a chi deve decidere *prima* di
   *  cambiare pagina, senza attendere il ciclo di render. */
  getDirty: () => boolean
  /** Salva ora se sporco, altrimenti non fa nulla. Da attendere prima di
   *  cambiare pagina o progetto: l'autosave con debounce non proteggerebbe
   *  la navigazione interna, solo la chiusura del browser. */
  flush: () => Promise<void>
  runExternal: <T extends { annotation_revision?: number }>(write: () => Promise<T>) => Promise<T>
  reset: (blocks?: DisplayBlock[], annotationRevision?: number) => void
  /** Adotta lo stato remoto senza toccare la selezione se il blocco esiste
   *  ancora. Usato dal canale live: un altro utente ha salvato e il canvas si
   *  riallinea alla versione del server. */
  adoptRemote: (blocks: DisplayBlock[], annotationRevision?: number) => void
  /** Revisione attualmente applicata: il canale live la confronta con quella
   *  dell'evento per ignorare l'eco delle proprie modifiche. */
  getRevision: () => number
  /** Riallinea la revisione attesa dopo una scrittura che non passa
   *  dall'autosave (salvataggio di una griglia tabellare, patch di un
   *  blocco): il server l'ha fatta avanzare e il canvas deve saperlo. */
  syncRevision: (annotationRevision: number | undefined) => void
  selectedBlock: DisplayBlock | null
  selectedBboxPage: { x: number; y: number; w: number; h: number } | null
  colorFor: (label: string) => string
}

function byServerId(blocks: DisplayBlock[]): Map<number, DisplayBlock> {
  return new Map(blocks.flatMap((b) => (b.serverId == null ? [] : [[b.serverId, b] as const])))
}

export function useAnnotationState(
  page: PageItem | null,
  ratio: number,
  labels: LabelDef[],
  keyboardEnabled = true,
): UseAnnotationStateReturn {
  const hist = useHistory<DisplayBlock[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  // Si parte con la mano: una pagina la si esplora prima di modificarla, e un
  // trascinamento non sposta un blocco per sbaglio. Un clic su un blocco lo
  // seleziona comunque; per spostarlo o ridimensionarlo si passa a V.
  const [tool, setTool] = useState<Tool>('pan')
  const [activeLabel, setActiveLabel] = useState('Text')
  const [save, setSave] = useState<SaveStatus>({ state: 'idle' })
  const dirtyRef = useRef(false)
  // Blocchi cancellati e non ancora salvati. Il server non può dedurre la
  // cancellazione dall'assenza — sulla pagina vivono anche bozze che il canvas
  // non porta — quindi gliela si dichiara. Un annullamento le riporta fra i
  // blocchi e il server ignora la richiesta per quell'id.
  const deletedRef = useRef<Set<number>>(new Set())
  // Blocks on the server at the last load or save, by id: the ones a save drops are gone.
  const savedRef = useRef<Map<number, DisplayBlock>>(new Map())
  // Grids of the deleted tables, by client id. The server deletes a grid with its block,
  // so undoing the deletion must write it back or the corrected cells would be lost.
  const deletedGridsRef = useRef<Map<string, TableGrid>>(new Map())
  // Un salvataggio alla volta. Due PUT concorrenti portano la stessa
  // `expected_revision`: il primo la fa avanzare, il secondo trova la pagina
  // già cambiata e il server dichiara un conflitto — che non è di un altro
  // utente, siamo noi due volte. Capitava di norma quando un gesto faceva
  // partire insieme l'autosave e un `flush` (il ri-rilevamento della tabella).
  const inFlightRef = useRef<Promise<void> | null>(null)
  // Con un conflitto aperto l'autosave si ferma: ritentare con la stessa
  // revisione stantia dà lo stesso 409 per sempre, ed è ciò che si vedeva —
  // un avviso che tornava ogni 700 ms. Si riparte dal ricarico remoto.
  const conflictRef = useRef(false)
  const annotationRevisionRef = useRef(page?.annotation_revision ?? 0)
  // Copia reattiva di dirtyRef: l'indicatore «non salvato» in UI deve
  // aggiornarsi al render, la navigazione legge invece il ref in modo
  // sincrono (getDirty) senza attendere il ciclo di render.
  const [dirty, setDirty] = useState(false)
  const changeVersion = useRef(0)
  const markDirty = useCallback(() => {
    changeVersion.current += 1
    if (!dirtyRef.current) {
      dirtyRef.current = true
      setDirty(true)
    }
  }, [])
  const clearDirty = useCallback(() => {
    dirtyRef.current = false
    setDirty(false)
  }, [])

  // Undo/redo modificano i blocchi tanto quanto un'aggiunta: vanno salvati.
  // Dopo il loro uso segnaliamo lo stato come «sporco» perché l'autosave
  // persista anche la versione ripristinata (altrimenti cambiando pagina o
  // ricaricando si tornava allo stato pre-annullamento).
  const undo = useCallback(() => {
    if (!hist.canUndo) return
    markDirty()
    hist.undo()
  }, [hist, markDirty])

  const redo = useCallback(() => {
    if (!hist.canRedo) return
    markDirty()
    hist.redo()
  }, [hist, markDirty])

  const reset = useCallback(
    (blocks: DisplayBlock[] = [], annotationRevision = page?.annotation_revision ?? 0) => {
      hist.reset(blocks)
      savedRef.current = byServerId(blocks)
      deletedGridsRef.current.clear()
      deletedRef.current.clear()
      conflictRef.current = false
      annotationRevisionRef.current = annotationRevision
      setSelectedId(null)
      clearDirty()
      setSave({ state: 'idle' })
    },
    [hist, clearDirty, page?.annotation_revision],
  )

  const syncRevision = useCallback((annotationRevision: number | undefined) => {
    if (typeof annotationRevision === 'number') {
      annotationRevisionRef.current = annotationRevision
    }
  }, [])

  /** Adotta una versione remota della pagina (canale live). Sostituisce il
   *  presente e azzera lo storico: fondere due storie di editing è compito di
   *  un CRDT, non di questo strato — qui la verità resta quella del server. La
   *  selezione sopravvive se il blocco esiste ancora. */
  const adoptRemote = useCallback(
    (blocks: DisplayBlock[], annotationRevision?: number) => {
      hist.reset(blocks)
      savedRef.current = byServerId(blocks)
      deletedGridsRef.current.clear()
      deletedRef.current.clear()
      conflictRef.current = false
      if (typeof annotationRevision === 'number') {
        annotationRevisionRef.current = annotationRevision
      }
      setSelectedId((cur) => (cur && blocks.some((b) => b.id === cur) ? cur : null))
      clearDirty()
      setSave({ state: 'idle' })
    },
    [hist, clearDirty],
  )

  const getRevision = useCallback(() => annotationRevisionRef.current, [])

  // --- operazioni blocchi ---------------------------------------------------
  const addBlock = useCallback(
    (input: { kind: 'rect' | 'polygon'; points: { x: number; y: number }[]; label: string }) => {
      markDirty()
      const id = nextId()
      hist.set((prev) => {
        const nextOrder = prev.reduce((max, b) => Math.max(max, b.orderIdx ?? 0), 0) + 1
        const block: DisplayBlock = {
          id,
          serverId: null,
          label: input.label,
          kind: input.kind,
          points: input.points,
          content: '',
          orderIdx: nextOrder,
          confirmed: false,
        }
        return [...prev, block]
      })
      setSelectedId(id)
    },
    [hist, markDirty],
  )

  const updateBlockPoints = useCallback(
    (id: string, points: { x: number; y: number }[]) => {
      markDirty()
      hist.set((prev) => prev.map((b) => (b.id === id ? { ...b, points } : b)))
    },
    [hist],
  )

  /** Inserisce un blocco arrivato dal server durante lo streaming del
   *  prefill, senza selezionarlo: il canvas si popola man mano che il
   *  backend scrive. `serverId` è già noto, quindi l'autosave lo aggiorna
   *  senza reinserirlo. */
  const insertServerBlock = useCallback(
    (block: DisplayBlock) => {
      markDirty()
      hist.set((prev) => [...prev, block])
    },
    [hist],
  )

  const setBlockLabel = useCallback(
    (id: string, label: string) => {
      markDirty()
      hist.set((prev) => prev.map((b) => (b.id === id ? { ...b, label } : b)))
    },
    [hist],
  )

  const setBlockContent = useCallback(
    (id: string, content: string) => {
      markDirty()
      // La digitazione è un unico gesto: le battute ravvicinate sulla stessa
      // cella non generano un passo di undo per ogni lettera.
      hist.set((prev) => prev.map((b) => (b.id === id ? { ...b, content } : b)), {
        coalesceKey: `content:${id}`,
      })
    },
    [hist],
  )

  const setBlockConfirmed = useCallback(
    (id: string, confirmed: boolean) => {
      markDirty()
      hist.set((prev) => prev.map((b) => (b.id === id ? { ...b, confirmed } : b)))
    },
    [hist],
  )

  const deleteBlock = useCallback(
    (id: string) => {
      markDirty()
      hist.set((prev) => {
        const gone = prev.find((b) => b.id === id)
        if (gone?.serverId) deletedRef.current.add(gone.serverId)
        const next = prev.filter((b) => b.id !== id)
        if (selectedId === id) setSelectedId(null)
        return next
      })
    },
    [hist, selectedId],
  )

  const applyReading = useCallback(
    (change: ReadingChange) => {
      markDirty()
      const added: DisplayBlock[] = (change.add ?? []).map((item) => ({
        id: nextId(),
        serverId: null,
        label: item.label,
        kind: 'rect',
        points: item.points,
        content: item.content,
        orderIdx: null,
        confirmed: false,
      }))
      const patches = new Map((change.patch ?? []).map((item) => [item.id, item]))
      const removed = new Set(change.remove ?? [])
      hist.set((prev) => {
        for (const b of prev) if (removed.has(b.id) && b.serverId) deletedRef.current.add(b.serverId)
        const kept = prev
          .filter((b) => !removed.has(b.id))
          .map((b) => {
            const p = patches.get(b.id)
            return p ? { ...b, label: p.label, content: p.content } : b
          })
        return [...kept, ...added]
      })
      const focus = added[0]?.id ?? change.patch?.[0]?.id ?? null
      if (focus) setSelectedId(focus)
      else if (selectedId && removed.has(selectedId)) setSelectedId(null)
    },
    [hist, selectedId],
  )

  const moveBlock = useCallback(
    (id: string, dir: -1 | 1) => {
      markDirty()
      hist.set((prev) => {
        const sorted = [...prev].sort(
          (a, b) => (a.orderIdx ?? Number.MAX_SAFE_INTEGER) - (b.orderIdx ?? Number.MAX_SAFE_INTEGER),
        )
        const i = sorted.findIndex((b) => b.id === id)
        const j = i + dir
        if (i < 0 || j < 0 || j >= sorted.length) return prev
        ;[sorted[i], sorted[j]] = [sorted[j], sorted[i]]
        const posById = new Map(sorted.map((b, idx) => [b.id, idx + 1]))
        return prev.map((b) => ({ ...b, orderIdx: posById.get(b.id) ?? b.orderIdx }))
      })
    },
    [hist, markDirty],
  )

  const reorderReset = useCallback(() => {
    markDirty()
    hist.set((prev) => {
      const sorted = [...prev].sort(
        (a, b) => (a.orderIdx ?? Number.MAX_SAFE_INTEGER) - (b.orderIdx ?? Number.MAX_SAFE_INTEGER),
      )
      const posById = new Map(sorted.map((b, idx) => [b.id, idx + 1]))
      return prev.map((b) => ({ ...b, orderIdx: posById.get(b.id) ?? b.orderIdx }))
    })
  }, [hist, markDirty])

  // --- salvataggio ----------------------------------------------------------
  /** Una singola andata al server. La serializzazione sta in `saveNow`. */
  const saveOnce = useCallback(async () => {
    if (!page) return
    const sentVersion = changeVersion.current
    const clientIds = hist.present.map((b) => b.id)
    setSave({ state: 'saving' })
    const r = ratio
    const deleted = [...deletedRef.current]
    const items = hist.present.map((b) => ({
      id: b.serverId ?? undefined,
      label: b.label,
      kind: b.kind,
      points: b.points.map((p) => {
        const pg = toPage(p, r)
        return [Number(pg.x.toFixed(2)), Number(pg.y.toFixed(2))]
      }),
      content: b.content,
      order_idx: b.orderIdx,
      confirmed: b.confirmed,
    }))
    const body: BlockBulkWrite = {
      expected_revision: annotationRevisionRef.current,
      deleted_ids: deleted,
      items,
    }
    try {
      const sent = hist.present
      const sentIds = new Set(sent.map((b) => b.id))
      for (const [id, block] of savedRef.current) {
        if (block.label !== 'Table' || sentIds.has(block.id)) continue
        const { grid } = await apiGet<TableGridOut>(`/blocks/${id}/table`)
        if (grid) deletedGridsRef.current.set(block.id, grid)
      }
      const res = await apiPut<BlockListOut>(`/pages/${page.id}/annotations`, body)
      annotationRevisionRef.current = Number(res.annotation_revision ?? annotationRevisionRef.current + 1)
      for (const id of deleted) deletedRef.current.delete(id)
      // Il mapping degli id di server non è una modifica: non deve finire
      // nello storico, altrimenti il prossimo «Annulla» sembrava un no-op.
      // Gli id arrivano da `assigned_ids`, allineato al payload: `items`
      // contiene tutti i blocchi della pagina — bozze comprese, che il canvas
      // non porta — e accoppiarli per posizione dava a un blocco l'id di un
      // altro.
      const assigned = res.assigned_ids
      let gridError: unknown = null
      if (assigned) {
        // Before the new ids reach the canvas: the table editor must not open an empty grid.
        try {
          for (const [i, block] of sent.entries()) {
            const grid = deletedGridsRef.current.get(block.id)
            if (!grid) continue
            const saved = await apiPut<TableSaveOut>(
              `/blocks/${assigned[i]}/table?expected_revision=${annotationRevisionRef.current}`,
              grid,
            )
            annotationRevisionRef.current = saved.annotation_revision ?? annotationRevisionRef.current
            deletedGridsRef.current.delete(block.id)
          }
        } catch (e) {
          gridError = e
        }
        const byClient = new Map(clientIds.map((id, i) => [id, assigned[i]]))
        // A block removed by this save has no row any more: undoing the deletion must
        // insert it again, not update an id the server would refuse as a conflict.
        const onServer = new Set([...assigned, ...res.items.map((b) => b.id)])
        const gone = new Set([...savedRef.current.keys(), ...deleted].filter((id) => !onServer.has(id)))
        savedRef.current = new Map(sent.map((b, i) => [assigned[i], b]))
        hist.mapAll((snapshot) =>
          snapshot.map((b) => {
            const serverId = byClient.get(b.id) ?? (b.serverId != null && gone.has(b.serverId) ? null : b.serverId)
            return serverId === b.serverId ? b : { ...b, serverId }
          }),
        )
      }
      if (gridError) throw gridError // still dirty: the next save tries again
      // Only now: while clean, the live echo of the first write would reload the page.
      if (sentVersion === changeVersion.current) clearDirty()
      setSave({ state: 'saved' })
    } catch (e) {
      const conflict = e instanceof ApiError && e.status === 409
      if (conflict && landedAlready(e, items, deleted)) {
        // Il server ha già esattamente ciò che stavamo mandando: il conflitto
        // è con noi stessi, un salvataggio partito un istante prima. Non c'è
        // niente da risolvere, solo una revisione da riallineare.
        const remote = remoteOf(e)
        if (remote?.annotation_revision != null) {
          annotationRevisionRef.current = remote.annotation_revision
        }
        if (sentVersion === changeVersion.current) clearDirty()
        for (const id of deleted) deletedRef.current.delete(id)
        setSave({ state: 'saved' })
        return
      }
      if (conflict) conflictRef.current = true
      setSave({ state: conflict ? 'conflict' : 'error', message: String(e) })
    }
  }, [page, ratio, hist, clearDirty])

  const latestSave = useRef(saveOnce)
  latestSave.current = saveOnce
  const saveNow = useCallback(async () => {
    if (!page || !dirtyRef.current) return
    const previous = inFlightRef.current
    if (previous) {
      await previous.catch(() => undefined)
      // Il salvataggio che ci precedeva può aver già portato a destinazione
      // tutto quello che avevamo da dire.
      if (!dirtyRef.current || conflictRef.current) return
    }
    const run = latestSave.current()
    inFlightRef.current = run
    try {
      await run
    } finally {
      if (inFlightRef.current === run) inFlightRef.current = null
    }
  }, [page, saveOnce])

  // autosave con debounce 700ms
  useEffect(() => {
    if (!page || !dirtyRef.current || conflictRef.current) return
    const t = setTimeout(() => void saveNow(), 700)
    return () => clearTimeout(t)
  }, [hist.present, page, saveNow, save.state])

  const flush = useCallback(async () => {
    if (inFlightRef.current) await inFlightRef.current
    while (dirtyRef.current) {
      const before = changeVersion.current
      await saveNow()
      if (dirtyRef.current && (conflictRef.current || before === changeVersion.current)) {
        throw new Error(t('annotate.saveFailed'))
      }
    }
  }, [saveNow])

  const externalQueue = useRef<Promise<unknown>>(Promise.resolve())
  const runExternal = useCallback(<T extends { annotation_revision?: number }>(write: () => Promise<T>): Promise<T> => {
    const operation = externalQueue.current.catch(() => {}).then(async () => {
      await flush()
      const writing = write().then((result) => { syncRevision(result.annotation_revision); return result })
      const lock = writing.then(() => {}, () => {})
      inFlightRef.current = lock
      try { return await writing } finally { if (inFlightRef.current === lock) inFlightRef.current = null }
    })
    externalQueue.current = operation
    return operation
  }, [flush, syncRevision])

  // Riferimento sempre aggiornato per il cleanup allo smontaggio: la closure
  // dell'effetto non vede l'ultimo saveNow altrimenti.
  const saveNowRef = useRef(saveNow)
  useEffect(() => {
    saveNowRef.current = saveNow
  }, [saveNow])

  // Cambiare pagina/progetto dentro l'app non passa da beforeunload: lo
  // smontaggio con lavoro sporco salva ciò che può essere salvato, così
  // l'autosave non dipende dal tempismo del debounce.
  useEffect(
    () => () => {
      if (dirtyRef.current) void saveNowRef.current()
    },
    [],
  )

  // avvisa se si chiude/cambia pagina con modifiche non ancora salvate
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (dirtyRef.current) e.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  // --- scorciatoie da tastiera (undo/redo + strumenti) ----------------------
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!keyboardEnabled) return
      const t = e.target as HTMLElement
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        if (e.shiftKey) redo()
        else undo()
        return
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault()
        redo()
        return
      }
      const toolKeys: Record<string, Tool> = { v: 'select', r: 'rect', p: 'polygon', h: 'pan' }
      const tk = toolKeys[e.key.toLowerCase()]
      if (tk) setTool(tk)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo, keyboardEnabled])

  // --- derived --------------------------------------------------------------
  const selectedBlock = hist.present.find((b) => b.id === selectedId) ?? null
  const selectedBboxPage = selectedBlock
    ? (() => {
        const bb = bboxPoints(selectedBlock.points)
        const tl = toPage({ x: bb.x, y: bb.y }, ratio)
        const br = toPage({ x: bb.x + bb.w, y: bb.y + bb.h }, ratio)
        return { x: tl.x, y: tl.y, w: br.x - tl.x, h: br.y - tl.y }
      })()
    : null

  const colorFor = (label: string) => labels.find((l) => l.name === label)?.color ?? '#64748b'

  return {
    blocks: hist.present,
    selectedId,
    setSelectedId,
    tool,
    setTool,
    activeLabel,
    setActiveLabel,
    save,
    canUndo: hist.canUndo,
    canRedo: hist.canRedo,
    undo,
    redo,
    addBlock,
    updateBlockPoints,
    insertServerBlock,
    setBlockLabel,
    setBlockContent,
    setBlockConfirmed,
    deleteBlock,
    applyReading,
    moveBlock,
    reorderReset,
    saveNow,
    dirty,
    getDirty: () => dirtyRef.current,
    flush,
    runExternal,
    reset,
    adoptRemote,
    getRevision,
    syncRevision,
    selectedBlock,
    selectedBboxPage,
    colorFor,
  }
}
