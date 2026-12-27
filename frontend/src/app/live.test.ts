import { act, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  type AnnotationsChanged,
  type ConsensusDecisionEvent,
  connectPage,
  disconnectPage,
  notifyEditing,
  onAnnotationsChanged,
  onConsensusDecision,
  useLive,
} from './live'

/** Fake WebSocket: the test drives open/message/close by hand. */
class FakeWS {
  static instances: FakeWS[] = []
  readyState = 0
  sent: string[] = []
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onerror: (() => void) | null = null

  constructor(public url: string) {
    FakeWS.instances.push(this)
  }

  send(data: string): void {
    this.sent.push(data)
  }

  close(): void {
    this.readyState = 3
    this.onclose?.({ code: 1000 })
  }

  open(): void {
    this.readyState = 1
    this.onopen?.()
  }

  emit(obj: unknown): void {
    this.onmessage?.({ data: JSON.stringify(obj) })
  }
}

/** Last instance created (the test is synchronous: a single connection at a time). */
function lastFakeWS(): FakeWS {
  return FakeWS.instances[FakeWS.instances.length - 1]
}

beforeEach(() => {
  FakeWS.instances = []
  ;(globalThis as unknown as { WebSocket: unknown }).WebSocket = FakeWS
})

afterEach(() => {
  disconnectPage()
  vi.useRealTimers()
})

describe('live client', () => {
  it('opens the channel, receives hello and presence', () => {
    const { result } = renderHook(() => useLive())
    act(() => connectPage(1))
    const ws = lastFakeWS()
    expect(result.current.status).toBe('connecting')

    act(() => ws.open())
    expect(result.current.status).toBe('open')

    act(() =>
      ws.emit({
        type: 'hello',
        page_id: 1,
        self: { conn_id: 'me' },
        can_write: true,
        participants: [
          { conn_id: 'me', user_id: 1, username: 'me', color: '#000' },
          { conn_id: 'o', user_id: 2, username: 'bella', color: '#111' },
        ],
      }),
    )
    expect(result.current.selfId).toBe('me')
    expect(result.current.canWrite).toBe(true)
    expect(result.current.participants.map((p) => p.connId)).toEqual(['me', 'o'])

    act(() =>
      ws.emit({
        type: 'presence',
        participants: [{ conn_id: 'o', user_id: 2, username: 'bella', color: '#111' }],
      }),
    )
    expect(result.current.participants).toHaveLength(1)
  })

  it('propaga annotations_changed ai listener', () => {
    const events: AnnotationsChanged[] = []
    const off = onAnnotationsChanged((e) => events.push(e))
    act(() => connectPage(1))
    const ws = lastFakeWS()
    act(() => ws.open())
    act(() =>
      ws.emit({
        type: 'annotations_changed',
        page_id: 1,
        revision: 7,
        action: 'sync',
        author: { id: 2, username: 'bella' },
      }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ pageId: 1, revision: 7, authorId: 2, authorName: 'bella' })
    off()
  })

  it('passes a comparison decision to its listeners, apart from the annotations', () => {
    const decisions: ConsensusDecisionEvent[] = []
    const changes: AnnotationsChanged[] = []
    const off = onConsensusDecision((e) => decisions.push(e))
    const offChanges = onAnnotationsChanged((e) => changes.push(e))
    act(() => connectPage(1))
    const ws = lastFakeWS()
    act(() => ws.open())
    act(() =>
      ws.emit({
        type: 'consensus_decision',
        page_id: 1,
        run_id: 4,
        decision_id: 12,
        kind: 'resolved',
        author: { id: 2, username: 'bella' },
      }),
    )
    expect(decisions).toEqual([{ pageId: 1, runId: 4, decisionId: 12, authorId: 2 }])
    // A settled area changes no annotation: the canvas must not reload.
    expect(changes).toHaveLength(0)
    off()
    offChanges()
  })

  it('signals the write to the others when it is open', () => {
    act(() => connectPage(1))
    const ws = lastFakeWS()
    act(() => ws.open())
    act(() => notifyEditing(true))
    expect(ws.sent.some((m: string) => m.includes('"editing"') && m.includes('true'))).toBe(true)
  })

  it('does not reconnect on an application close (permission/non-existent)', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useLive())
    act(() => connectPage(3))
    const ws = lastFakeWS()
    const before = FakeWS.instances.length
    act(() => {
      ws.readyState = 3
      ws.onclose?.({ code: 4401 })
    })
    act(() => vi.advanceTimersByTime(6000))
    expect(result.current.status).toBe('closed')
    expect(FakeWS.instances.length).toBe(before)
  })

  it('reconnects after an unexpected close', () => {
    vi.useFakeTimers()
    const { result } = renderHook(() => useLive())
    act(() => connectPage(4))
    const ws = lastFakeWS()
    const before = FakeWS.instances.length
    act(() => {
      ws.readyState = 3
      ws.onclose?.({ code: 1006 })
    })
    expect(result.current.status).toBe('connecting')
    act(() => vi.advanceTimersByTime(1100))
    expect(FakeWS.instances.length).toBe(before + 1)
  })
})
