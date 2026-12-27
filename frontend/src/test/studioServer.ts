/**
 * A Studio without a backend, a canvas or a socket, for the tests of the annotation page.
 *
 * `server` answers like the real API for what the page depends on: the revision grows at every
 * write, a write with an old revision is refused with a 409, the blocks sent are the blocks read
 * back. `calls` keeps every request in order; `seen` keeps the last props of the components the
 * page drives, so a test can make the gesture the canvas would make.
 */
import type {
  BlockOut,
  PageItem,
  RotateAngle,
  TransformCandidatePayload,
  TransformState,
} from '../lib/types'
import type { PrefillStreamOptions } from '../studio/prefillStream'

/** Same shape as `ApiError` in `lib/api`, which the tests replace with this module. */
export class FakeApiError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number | null,
    readonly body = '{}',
  ) {
    super(`API ${method} ${path} → ${status}`)
  }
}

export const block = (id: number, extra: Partial<BlockOut> = {}): BlockOut =>
  ({
    id,
    label: 'Text',
    kind: 'rect',
    points: [
      [100, id * 100],
      [500, id * 100 + 80],
    ],
    content: `text ${id}`,
    order_idx: id,
    confirmed: true,
    prefill_source: null,
    ...extra,
  }) as BlockOut

export const pageItem = (id: number, extra: Partial<PageItem> = {}): PageItem => ({
  id,
  project_id: 1,
  rel_path: `scans/p${id}.png`,
  source_kind: 'image',
  pdf_page: null,
  width: 1000,
  height: 2000,
  issue_date: null,
  issue_no: null,
  page_no: String(id),
  page_type: null,
  status: 'new',
  annotation_revision: 1,
  created_at: '2026-01-01T00:00:00Z',
  blocks: 2,
  drafts: 0,
  work: null,
  ...extra,
})

const initial = () => ({
  projects: [
    { id: 1, name: 'Ships', pages_count: 3 },
    { id: 2, name: 'Other', pages_count: 1 },
  ] as Array<Record<string, unknown>>,
  pages: [pageItem(1), pageItem(2), pageItem(3)] as PageItem[],
  blocks: { 1: [block(1), block(2)], 2: [block(21)], 3: [] } as Record<number, BlockOut[]>,
  revisions: {} as Record<number, number>,
  grids: {} as Record<number, unknown>,
  engines: {
    ocr: { available: true, engine: 'rapidocr' },
    model: {
      available: true,
      url: 'http://m',
      model: 'M',
      adapter_id: 'monkeyocrv2-parsing',
      is_cloud: false,
      supports_native: true,
    },
    recommended: 'model',
  } as Record<string, any>,
  inference: {
    enabled: true,
    url: 'http://m',
    model: 'M',
    adapterId: 'monkeyocrv2-parsing',
    isCloud: false,
  },
  readiness: { ready: true, errors: [] as string[] },
  consensus: { run_id: null, models: [], outputs: {}, comparison: null } as Record<string, any>,
  runs: [] as Array<Record<string, unknown>>,
  decisions: { items: [], resolved: [] } as { items: unknown[]; resolved: number[] },
  recognition: null as Record<string, any> | null,
  /** Page ids in the order of the review queue. */
  doubtful: [] as number[],
  queue: [{ id: 2, reason: 'to verify', rel_path: 'scans/p2.png' }],
  sums: {} as Record<string, unknown>,
  /** `METHOD /path` prefixes that fail, with the error thrown. */
  fail: {} as Record<string, unknown>,
  /** The `METHOD /path` prefix whose answers wait until `release()`. */
  hold: null as string | null,
  /** Milliseconds before every answer. */
  latency: 2,
  live: { participants: [] as Array<Record<string, unknown>>, selfId: 'me' as string | null },
  /** Answers to the confirmations, in order; true when they run out. */
  confirms: [] as boolean[],
  /** Transform state per page for Studio preprocessing tests. */
  transforms: {} as Record<number, TransformState>,
})

export const server = initial()
export const calls: string[] = []
/** The last props of the page's children. */
export const seen: Record<string, any> = {}
export const stream: {
  options?: PrefillStreamOptions
  end?: () => void
  fail?: (e: unknown) => void
} = {}
export const listeners = {
  annotations: new Set<(ev: any) => void>(),
  decisions: new Set<(ev: any) => void>(),
}
let nextId = 1000
let releases: Array<() => void> = []

export function resetServer(): void {
  Object.assign(server, initial())
  calls.length = 0
  nextId = 1000
  releases = []
  for (const bag of [seen, stream])
    for (const key of Object.keys(bag)) delete (bag as Record<string, unknown>)[key]
  listeners.annotations.clear()
  listeners.decisions.clear()
  FakeChannel.open.clear()
}

export function release(): void {
  server.hold = null
  for (const go of releases.splice(0)) go()
}

export const revisionOf = (page: number) =>
  server.revisions[page] ?? server.pages.find((p) => p.id === page)?.annotation_revision ?? 1
const pageOf = (id: number) =>
  Number(Object.keys(server.blocks).find((p) => server.blocks[Number(p)].some((b) => b.id === id)))

/** A write: refused when the page moved on, otherwise the revision grows. */
function write(page: number, expected: number | null): number {
  if (expected != null && expected !== revisionOf(page)) {
    throw new FakeApiError(
      'PUT',
      `/pages/${page}/annotations`,
      409,
      JSON.stringify({
        detail: { remote: { items: server.blocks[page], annotation_revision: revisionOf(page) } },
      }),
    )
  }
  const next = revisionOf(page) + 1
  server.revisions[page] = next
  return next
}

function answer(method: string, url: string, body: any): unknown {
  const [path, query] = url.split('?')
  const expected = new URLSearchParams(query).has('expected_revision')
    ? Number(new URLSearchParams(query).get('expected_revision'))
    : null
  const at = (pattern: RegExp) => path.match(pattern)
  let m: RegExpMatchArray | null
  if (method === 'GET') {
    if (path === '/projects') return { items: server.projects }
    m = at(/^\/projects\/(\d+)$/)
    if (m) {
      const proj = server.projects.find((p) => p.id === Number(m![1]))
      if (!proj)
        throw new FakeApiError(method, path, 404, JSON.stringify({ detail: 'project not found' }))
      return proj
    }
    if (at(/^\/projects\/\d+\/pages$/))
      return { items: path.startsWith('/projects/1/') ? server.pages : [] }
    if (at(/\/labels$/))
      return {
        labels: [
          { name: 'Text', color: '#111111' },
          { name: 'Table', color: '#222222' },
          { name: 'Title', color: '#333333' },
        ],
      }
    if (at(/\/annotation-queue$/)) return { items: server.queue }
    if (at(/\/review-queue$/))
      return {
        items: server.doubtful.map((page_id) => ({ page_id })),
        unread: 0,
        done: 0,
        comparing: 0,
      }
    if (at(/\/sum-failures$/)) return { pages: server.sums }
    if (at(/\/recognition-runs\/\d+$/)) return server.recognition
    if (at(/\/consensus-runs$/)) return { items: server.runs }
    if (path === '/system/prefill-engines') return server.engines
    m = at(/^\/pages\/(\d+)\/annotations$/)
    if (m)
      return {
        items: server.blocks[Number(m[1])] ?? [],
        annotation_revision: revisionOf(Number(m[1])),
      }
    m = at(/^\/pages\/(\d+)\/transform$/)
    if (m) {
      const pid = Number(m[1])
      return (
        server.transforms[pid] ?? {
          page_id: pid,
          active: null,
          candidate: null,
          original_preview_url: `/api/pages/${pid}/transform-preview/original`,
          active_preview_url: null,
          candidate_preview_url: null,
          engines: {
            deskew: { available: true },
            monkeyocr: { available: false, reason: 'unavailable' },
            perspective: { available: true },
            mesh: { available: true },
          },
        }
      )
    }
    if (at(/\/readiness$/)) return server.readiness
    if (at(/\/consensus\/decisions$/)) return server.decisions
    if (at(/^\/pages\/\d+\/consensus$/)) return server.consensus
    m = at(/^\/blocks\/(\d+)\/table$/)
    if (m) return { grid: server.grids[Number(m[1])] ?? null }
    return {}
  }
  m = at(/^\/pages\/(\d+)\/annotations$/)
  if (m) {
    const page = Number(m[1])
    const revision = write(page, method === 'PUT' ? body.expected_revision : expected)
    if (method === 'DELETE') {
      server.blocks[page] = []
      return { annotation_revision: revision }
    }
    const assigned = body.items.map((item: any) => item.id ?? nextId++)
    const sent = new Map(
      body.items.map((item: any, i: number) => [assigned[i], { ...item, id: assigned[i] }]),
    )
    server.blocks[page] = [
      ...server.blocks[page]
        .filter((b) => !body.deleted_ids.includes(b.id))
        .map((b) => ({ ...b, ...(sent.get(b.id) as object) })),
      ...([...sent.values()].filter(
        (b: any) => !server.blocks[page].some((old) => old.id === b.id),
      ) as BlockOut[]),
    ]
    return { items: server.blocks[page], assigned_ids: assigned, annotation_revision: revision }
  }
  if (at(/\/table\/detect$/))
    return { grid: { rows: 2, cols: 3, cells: [] }, ocr: { engine: 'rapidocr' } }
  m = at(/^\/blocks\/(\d+)\/table$/)
  if (m) {
    server.grids[Number(m[1])] = body
    return { otsl: '<fcel>', annotation_revision: write(pageOf(Number(m[1])), expected) }
  }
  m = at(/^\/blocks\/(\d+)$/)
  if (m) {
    const id = Number(m[1])
    const page = pageOf(id)
    if (Number.isNaN(page))
      throw new FakeApiError(method, path, 404, JSON.stringify({ detail: 'block not found' }))
    const revision = write(page, expected)
    server.blocks[page] =
      method === 'DELETE'
        ? server.blocks[page].filter((b) => b.id !== id)
        : server.blocks[page].map((b) => (b.id === id ? { ...b, ...body } : b))
    return { annotation_revision: revision }
  }
  m = at(/^\/pages\/(\d+)\/transform\/candidate$/)
  if (m) {
    const pid = Number(m[1])
    const base = answer('GET', `/pages/${pid}/transform`, undefined) as TransformState
    if (method === 'DELETE') {
      const next: TransformState = {
        ...base,
        candidate: null,
        candidate_preview_url: null,
        rejected: true,
      }
      server.transforms[pid] = next
      return next
    }
    const page = server.pages.find((p) => p.id === pid)
    const size: [number, number] = [page?.width ?? 1000, page?.height ?? 2000]
    const cand = {
      version: 4,
      level: body.engine,
      engine: body.engine,
      requested_engine: body.engine,
      actual_engine: body.engine,
      size,
      angle: body.engine === 'deskew' ? 2.4 : 0,
    }
    const next: TransformState = {
      ...base,
      candidate: cand,
      candidate_preview_url: `/api/pages/${pid}/transform-preview/candidate`,
      generated: cand,
    }
    server.transforms[pid] = next
    return next
  }
  m = at(/^\/pages\/(\d+)\/transform\/accept$/)
  if (m) {
    const pid = Number(m[1])
    const confirmed = new URLSearchParams(query).get('confirm') === 'true'
    if ((server.blocks[pid]?.length ?? 0) > 0 && !confirmed) {
      throw new FakeApiError('POST', path, 409, JSON.stringify({ detail: 'blocks exist' }))
    }
    if (confirmed) server.blocks[pid] = []
    const base = answer('GET', `/pages/${pid}/transform`, undefined) as TransformState
    const page = server.pages.find((p) => p.id === pid)
    const next: TransformState = {
      ...base,
      active: base.candidate ? { ...base.candidate, accepted: true } : null,
      candidate: null,
      active_preview_url: `/api/pages/${pid}/preview`,
      candidate_preview_url: null,
      accepted: true,
      width: page?.width ?? 1000,
      height: page?.height ?? 2000,
    }
    server.transforms[pid] = next
    return next
  }
  m = at(/^\/pages\/(\d+)\/rotate$/)
  if (m) {
    const pid = Number(m[1])
    const confirmed = new URLSearchParams(query).get('confirm') === 'true'
    if ((server.blocks[pid]?.length ?? 0) > 0 && !confirmed) {
      throw new FakeApiError('POST', path, 409, JSON.stringify({ detail: 'blocks exist' }))
    }
    if (confirmed) server.blocks[pid] = []
    const page = server.pages.find((p) => p.id === pid)
    const origW = page?.width ?? 1000
    const origH = page?.height ?? 2000
    const base = answer('GET', `/pages/${pid}/transform`, undefined) as TransformState
    const origSize = base.active?.original_size ?? [origW, origH]
    const swap = body.angle === 90 || body.angle === 270
    const width = swap ? origH : origW
    const height = swap ? origW : origH
    if (page) {
      page.width = width
      page.height = height
    }
    const next = {
      ...base,
      active: {
        version: 4,
        level: 'rotate',
        engine: 'rotate',
        requested_engine: 'rotate',
        actual_engine: 'rotate',
        size: [width, height] as [number, number],
        original_size: origSize as [number, number],
        angle: body.angle,
        cumulative_angle: body.angle,
      },
      candidate: null,
      active_preview_url: `/api/pages/${pid}/preview`,
      candidate_preview_url: null,
      rotated: true,
      angle: body.angle,
      width,
      height,
    }
    server.transforms[pid] = next
    return next
  }
  m = at(/^\/pages\/(\d+)\/deskew$/)
  if (m && method === 'DELETE') {
    const pid = Number(m[1])
    const confirmed = new URLSearchParams(query).get('confirm') === 'true'
    if ((server.blocks[pid]?.length ?? 0) > 0 && !confirmed) {
      throw new FakeApiError('DELETE', path, 409, JSON.stringify({ detail: 'blocks exist' }))
    }
    if (confirmed) server.blocks[pid] = []
    const base = answer('GET', `/pages/${pid}/transform`, undefined) as TransformState
    const page = server.pages.find((p) => p.id === pid)
    const [origW, origH] = base.active?.original_size ?? [page?.width ?? 1000, page?.height ?? 2000]
    if (page) {
      page.width = origW
      page.height = origH
    }
    server.transforms[pid] = {
      ...base,
      active: null,
      candidate: null,
      active_preview_url: null,
      candidate_preview_url: null,
    }
    return { page_id: pid, deskewed: false, reset: true, width: origW, height: origH }
  }
  m = at(/^\/pages\/(\d+)\/approve$/)
  if (m) return { annotation_revision: write(Number(m[1]), null) }
  if (at(/\/consensus\/decisions$/)) {
    server.decisions.resolved.push(body.cluster_id)
    return { decision: null, resolved: server.decisions.resolved, annotation_revision: null }
  }
  return {}
}

async function request(method: string, url: string, body?: unknown): Promise<any> {
  const line = `${method} ${url}`
  calls.push(body === undefined ? line : `${line} ${JSON.stringify(body)}`)
  // A real answer never comes in the same tick: the page must live with the wait.
  if (server.latency) await new Promise((resolve) => setTimeout(resolve, server.latency))
  if (server.hold && line.startsWith(server.hold))
    await new Promise<void>((resolve) => releases.push(resolve))
  const failing = Object.keys(server.fail).find((prefix) => line.startsWith(prefix))
  if (failing) throw server.fail[failing]
  return structuredClone(answer(method, url, body))
}

export const api = {
  ApiError: FakeApiError,
  apiGet: (url: string) => request('GET', url),
  apiPost: (url: string, body?: unknown) => request('POST', url, body),
  apiPut: (url: string, body?: unknown) => request('PUT', url, body),
  apiPatch: (url: string, body?: unknown) => request('PATCH', url, body),
  apiDelete: (url: string) => request('DELETE', url),
  getPageTransform: (pageId: number) => request('GET', `/pages/${pageId}/transform`),
  generateTransformCandidate: (pageId: number, payload: TransformCandidatePayload) =>
    request('POST', `/pages/${pageId}/transform/candidate`, payload),
  acceptTransformCandidate: (pageId: number, confirmed = false) =>
    request('POST', `/pages/${pageId}/transform/accept${confirmed ? '?confirm=true' : ''}`),
  rejectTransformCandidate: (pageId: number) =>
    request('DELETE', `/pages/${pageId}/transform/candidate`),
  resetPageTransform: (pageId: number, confirmed = false) =>
    request('DELETE', `/pages/${pageId}/deskew${confirmed ? '?confirm=true' : ''}`),
  rotatePage: (pageId: number, angle: RotateAngle, confirmed = false) =>
    request('POST', `/pages/${pageId}/rotate${confirmed ? '?confirm=true' : ''}`, { angle }),
}

export const live = {
  connectPage: (id: number) => calls.push(`live connect ${id}`),
  disconnectPage: () => calls.push('live disconnect'),
  notifyEditing: (on: boolean) => calls.push(`live editing ${on}`),
  onAnnotationsChanged: (fn: (ev: any) => void) => {
    listeners.annotations.add(fn)
    return () => listeners.annotations.delete(fn)
  },
  onConsensusDecision: (fn: (ev: any) => void) => {
    listeners.decisions.add(fn)
    return () => listeners.decisions.delete(fn)
  },
  useLive: () => server.live,
}

export const confirm = async (request: { title: string; message: string }): Promise<boolean> => {
  calls.push(`confirm ${request.title} | ${request.message}`)
  return server.confirms.shift() ?? true
}

export const runPrelabelStream = (options: PrefillStreamOptions): Promise<void> => {
  calls.push(`prefill ${JSON.stringify(options.body)}`)
  return new Promise<void>((resolve, reject) => {
    Object.assign(stream, { options, end: resolve, fail: reject })
    options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
  })
}

/** Another window of the Studio, as the table sheet opened in a tab of its own. */
export class FakeChannel {
  static open = new Set<FakeChannel>()
  onmessage: ((ev: { data: unknown }) => void) | null = null
  constructor(public name: string) {
    FakeChannel.open.add(this)
  }
  close() {
    FakeChannel.open.delete(this)
  }
  postMessage() {
    /* nobody listens in the tests */
  }
  static send(data: unknown) {
    for (const channel of FakeChannel.open) channel.onmessage?.({ data })
  }
}
