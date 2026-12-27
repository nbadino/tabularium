/**
 * Consumer of the SSE endpoint `/projects/{id}/prelabel/stream`.
 *
 * The prefill can take from seconds (OCR) to minutes (end2end on a remote GPU): instead of making
 * people wait for the complete response, every block the backend writes arrives as an event and
 * the UI shows it at once — what appears on the canvas already exists in the database.
 */
import { getLocale } from '../i18n'
import { API_BASE } from '../lib/endpoints'

export type PrefillEvent =
  | { type: 'start'; engine: string }
  | { type: 'page'; page_id: number }
  | { type: 'output'; page_id: number; phase: string; text: string }
  | { type: 'output_reset'; page_id: number; phase: string }
  | {
      type: 'block'
      page_id: number
      block: {
        id: number
        label: string
        points: [number, number][]
        content: string
        order_idx: number
        prefill_source: string
        grid: unknown | null
        error: string | null
      }
    }
  | { type: 'page_done'; page_id: number; summary: Record<string, unknown> }
  | { type: 'error'; message: string; page_id?: number }
  | { type: 'end' }

/**
 * Pure SSE parser: it consumes the buffer and returns the complete events plus the incomplete
 * remainder. The protocol is `data: <json>\n\n` per event; network chunks can break halfway, so
 * the rest is kept.
 */
export function parseSse(buffer: string): { events: PrefillEvent[]; rest: string } {
  const events: PrefillEvent[] = []
  let rest = buffer
  let sep = rest.indexOf('\n\n')
  while (sep !== -1) {
    const chunk = rest.slice(0, sep)
    rest = rest.slice(sep + 2)
    for (const line of chunk.split('\n')) {
      if (line.startsWith('data: ')) {
        try {
          events.push(JSON.parse(line.slice(6)) as PrefillEvent)
        } catch {
          // A malformed event does not kill the stream: it is discarded.
        }
      }
    }
    sep = rest.indexOf('\n\n')
  }
  return { events, rest }
}

export interface PrefillStreamOptions {
  projectId: number
  body: Record<string, unknown>
  onEvent: (ev: PrefillEvent) => void
  signal?: AbortSignal
  /**
   * Total limit of the stream: a prefill can last minutes (Modal cold start + long generations),
   * but it must not be able to hang forever — without a limit, `prefillBusy` stays true and the
   * whole Prefill control dies, selector included. Default: 15 minutes.
   */
  timeoutMs?: number
}

/**
 * POST + progressive reading of the body: `EventSource` cannot do a POST, so the stream is read
 * by hand with the same parser.
 */
export async function runPrelabelStream(opts: PrefillStreamOptions): Promise<void> {
  const controller = new AbortController()
  const timer = setTimeout(
    () => controller.abort(new Error('prefill timeout')),
    opts.timeoutMs ?? 900_000,
  )
  if (opts.signal) {
    if (opts.signal.aborted) controller.abort(opts.signal.reason)
    else opts.signal.addEventListener('abort', () => controller.abort(opts.signal!.reason))
  }
  let res: Response
  try {
    res = await fetch(`${API_BASE}/projects/${opts.projectId}/prelabel/stream`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept-Language': getLocale(),
      },
      body: JSON.stringify(opts.body),
      signal: controller.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    throw e
  }
  if (!res.ok || !res.body) {
    clearTimeout(timer)
    let detail = `${res.status}`
    try {
      const body = await res.json()
      detail = body.detail ?? detail
    } catch {
      /* response without JSON: the status stays */
    }
    throw new Error(detail)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const { events, rest } = parseSse(buffer)
      buffer = rest
      for (const ev of events) opts.onEvent(ev)
    }
    // The remainder can contain the last event when the stream closes without the final
    // separator: better to consume it than to lose it.
    const tail = parseSse(buffer + '\n\n')
    for (const ev of tail.events) opts.onEvent(ev)
  } finally {
    clearTimeout(timer)
  }
}
