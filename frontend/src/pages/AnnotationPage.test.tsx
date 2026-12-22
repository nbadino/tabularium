// @vitest-environment jsdom
/**
 * The Studio as a whole, against a server that behaves like the real one (`test/studioServer`).
 *
 * What must never break here is the work of the person annotating: nothing unsaved is left behind
 * or overwritten, nothing is deleted without asking, and a page is approved only when asked.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { t } from '../i18n'
import { FakeApiError, FakeChannel, block, calls, listeners, pageItem, release, resetServer, seen, server, stream } from '../test/studioServer'
import AnnotationPage from './AnnotationPage'

vi.mock('../lib/api', async () => (await import('../test/studioServer')).api)
vi.mock('../app/live', async () => (await import('../test/studioServer')).live)
vi.mock('../app/confirm', async () => {
  const { confirm } = await import('../test/studioServer')
  return { useConfirm: () => confirm }
})
vi.mock('../app/inference', async (original) => {
  const { server } = await import('../test/studioServer')
  return { ...(await original<object>()), useInference: () => server.inference }
})
vi.mock('../app/models/names', () => ({ useModelNames: () => () => null }))
vi.mock('../studio/prefillStream', async () => ({ runPrelabelStream: (await import('../test/studioServer')).runPrelabelStream }))
vi.mock('../lib/coords', async (original) => ({ ...(await original<object>()), loadImageSize: async () => ({ w: 500, h: 1000 }) }))
// jsdom has no canvas: the tests make the gestures through the props it would receive.
vi.mock('../studio/StudioCanvas', async () => {
  const { seen } = await import('../test/studioServer')
  return { default: (props: object) => { seen.canvas = props; return null } }
})
// The sheet of a table: only its save matters here.
vi.mock('../studio/components/TableWorkspacePanel', async () => {
  const { seen } = await import('../test/studioServer')
  return { TableWorkspacePanel: (props: object) => { seen.sheet = props; return null } }
})

/** Time in small steps: `act` draws once at its end, a browser draws all the time. */
async function pass(ms: number) {
  for (let left = ms; left > 0; left -= 10) await act(() => vi.advanceTimersByTimeAsync(10))
}
let search = ''
function Address() {
  search = useLocation().search
  return null
}
async function openStudio(url = '/annota?project=1&page=1') {
  render(<MemoryRouter initialEntries={[url]}><Address /><AnnotationPage /></MemoryRouter>)
  await pass(100)
}
async function press(name: string, root: HTMLElement = document.body) {
  fireEvent.click(within(root).getByRole('button', { name }))
  await pass(100)
}
/** J, the header's shortcut. */
async function nextPage() {
  fireEvent.keyDown(document.body, { key: 'j' })
  await pass(100)
}
async function draw() {
  act(() => seen.canvas.onAddBlock({ kind: 'rect', points: [{ x: 10, y: 20 }, { x: 60, y: 80 }], label: 'Text' }))
  await pass(20)
}
const writes = () => calls.filter((c) => /^(PUT|PATCH|DELETE|POST) /.test(c))
const draft = (id: number, extra = {}) => block(id, { confirmed: false, prefill_source: 'model:M:native', ...extra })
const remoteSave = (revision: number) => act(() => listeners.annotations.forEach((fn) => fn({ pageId: 1, revision, action: 'save', authorId: 9, authorName: 'Bo' })))
const row = (id: string) => document.getElementById(`content-row-${id}`)!

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('BroadcastChannel', FakeChannel)
  window.innerWidth = 1600
  resetServer()
})
afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

// --- leaving a page -------------------------------------------------------------
it('saves what was just drawn before opening another page', async () => {
  await openStudio()
  await draw()
  calls.length = 0
  await nextPage()
  const saved = calls.findIndex((c) => c.startsWith('PUT /pages/1/annotations'))
  expect(saved).toBeGreaterThanOrEqual(0)
  expect(saved).toBeLessThan(calls.indexOf('GET /pages/2/annotations'))
  expect(server.blocks[1]).toHaveLength(3)
  expect(search).toContain('page=2')
})

it('saves a draft being typed before opening another page', async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  fireEvent.change(within(row('draft-2')).getByRole('textbox'), { target: { value: 'typed' } })
  await nextPage()
  expect(server.blocks[1][0].content).toBe('typed')
  expect(search).toContain('page=2')
})

it('stays on the page, with the work and the error, when the save fails', async () => {
  server.fail = { 'PUT /pages/1/annotations': new FakeApiError('PUT', '/pages/1/annotations', 500) }
  await openStudio()
  await draw()
  await nextPage()
  expect(search).toContain('page=1')
  expect(seen.canvas.blocks).toHaveLength(3)
  expect(screen.getByRole('alert')).toBeInTheDocument()

  server.fail = {}
  await press(t('annotate.retry'))
  expect(server.blocks[1]).toHaveLength(3)
})

it('saves on its own a moment after the last change', async () => {
  await openStudio()
  await draw()
  expect(writes()).toEqual([])
  await pass(1600)
  expect(writes()).toHaveLength(1)
  expect(screen.getByText(t('annotate.saved'))).toBeInTheDocument()
})

// --- the page changes under one's hands -------------------------------------------
it('adopts a colleague\'s version in silence when nothing is unsaved', async () => {
  await openStudio()
  server.revisions[1] = 5
  server.blocks[1] = [block(8)]
  remoteSave(5)
  await pass(100)
  expect(seen.canvas.blocks.map((b: { serverId: number }) => b.serverId)).toEqual([8])
})

it('keeps unsaved work when a colleague saves, and lets the person choose', async () => {
  await openStudio()
  await draw()
  server.revisions[1] = 5
  server.blocks[1] = [block(8)]
  remoteSave(5)
  await pass(100)
  expect(seen.canvas.blocks).toHaveLength(3)
  // Loading the other version drops the work here: it asks, and a no changes nothing.
  server.confirms = [false]
  await press(t('live.loadRemote'))
  expect(calls.some((c) => c.startsWith(`confirm ${t('work.reloadTitle')}`))).toBe(true)
  expect(seen.canvas.blocks).toHaveLength(3)
  await press(t('live.loadRemote'))
  expect(seen.canvas.blocks).toHaveLength(1)
})

it('does not overwrite a newer version: the save stops and offers to reload', async () => {
  await openStudio()
  server.revisions[1] = 5
  server.blocks[1] = [block(8)]
  await draw()
  await pass(3000)
  expect(writes()).toHaveLength(1)
  expect(server.blocks[1].map((b) => b.id)).toEqual([8])
  expect(screen.getByRole('button', { name: t('annotate.conflictReload') })).toBeInTheDocument()
})

it('does not reload the page on the echo of its own table save', async () => {
  server.blocks[1] = [block(4, { label: 'Table' })]
  await openStudio()
  await press(t('table.openWorkspace'))
  // The notice from the live channel can arrive before the answer to the save.
  server.hold = 'PUT /blocks/4/table'
  act(() => { void seen.sheet.onSaveTable(4, { rows: 1, cols: 1, cells: [] }) })
  await pass(50)
  calls.length = 0
  remoteSave(2)
  await pass(50)
  release()
  await pass(50)
  expect(calls).not.toContain('GET /pages/1/annotations')
  // The next save starts from the revision the table wrote: no conflict with ourselves.
  await draw()
  await pass(1600)
  expect(server.blocks[1]).toHaveLength(2)
})

it('ignores the late echo of a revision already passed by its own save', async () => {
  await openStudio()
  await draw()
  await pass(1600)
  calls.length = 0
  remoteSave(1)
  await pass(50)
  expect(calls).not.toContain('GET /pages/1/annotations')
  expect(screen.queryByRole('button', { name: t('live.loadRemote') })).toBeNull()
})

it('drops the deletion notice once the header undoes something', async () => {
  await openStudio()
  act(() => seen.canvas.onDeleteBlock('srv-1'))
  const notice = t('annotate.deleteToast', { label: t('labelNames.Text') })
  expect(screen.getByText(notice)).toBeInTheDocument()
  fireEvent.click(screen.getAllByRole('button', { name: t('annotate.undo') })[0])
  await pass(50)
  expect(screen.queryByText(notice)).toBeNull()
  expect(seen.canvas.blocks).toHaveLength(2)
})

// --- drafts -------------------------------------------------------------------------
it('keeps the drafts off the scan until they are verified; a table keeps its box', async () => {
  server.blocks[1] = [draft(2), draft(5, { label: 'Table' })]
  await openStudio()
  expect(seen.canvas.blocks.map((b: { serverId: number }) => b.serverId)).toEqual([5])
  fireEvent.click(within(row('draft-2')).getByRole('checkbox'))
  await pass(100)
  expect(seen.canvas.blocks.map((b: { serverId: number }) => b.serverId)).toEqual([2, 5])
})

it('undoes and redoes the text of a draft, on the server too', async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  fireEvent.change(within(row('draft-2')).getByRole('textbox'), { target: { value: 'new' } })
  await pass(1000)
  expect(server.blocks[1][0].content).toBe('new')
  await press(t('annotate.undo'))
  await pass(1000)
  expect(server.blocks[1][0].content).toBe('text 2')
  await press(t('annotate.redo'))
  await pass(1000)
  expect(server.blocks[1][0].content).toBe('new')
})

// --- recognition ----------------------------------------------------------------------
it('asks before recognising, and shows the drafts as they arrive', async () => {
  await openStudio()
  await press(t('work.recognize'))
  expect(calls.some((c) => c.startsWith('prefill'))).toBe(false)
  await press(t('annotate.prefillRun'), screen.getByRole('dialog'))
  expect(calls.find((c) => c.startsWith('prefill'))).toContain('"mode":"merge","confirm":false')
  act(() => stream.options!.onEvent({ type: 'block', page_id: 1, block: { id: 31, label: 'Text', points: [[1, 2], [3, 4]], content: 'read', order_idx: 3, prefill_source: 'model:M:native', grid: null, error: null } }))
  expect(row('draft-31')).toBeInTheDocument()
  expect(seen.canvas.blocks).toHaveLength(2)
})

it('ignores the rest of a recognition once another page is open', async () => {
  await openStudio()
  await press(t('work.recognize'))
  await press(t('annotate.prefillRun'), screen.getByRole('dialog'))
  await nextPage()
  expect(search).toContain('page=2')
  act(() => stream.options!.onEvent({ type: 'block', page_id: 1, block: { id: 31, label: 'Text', points: [[1, 2], [3, 4]], content: 'read', order_idx: 3, prefill_source: 'model:M:native', grid: null, error: null } }))
  await act(async () => stream.end!())
  expect(row('draft-31')).toBeNull()
})

it('clears the page only after a confirmation', async () => {
  server.confirms = [false]
  await openStudio()
  fireEvent.click(screen.getByText(t('annotate.clearAll')))
  await pass(100)
  expect(server.blocks[1]).toHaveLength(2)
  fireEvent.click(screen.getByText(t('annotate.clearAll')))
  await pass(100)
  expect(server.blocks[1]).toEqual([])
})

// --- tables -----------------------------------------------------------------------------
it('does not read again a table with verified cells when its box moves', async () => {
  server.blocks[1] = [block(4, { label: 'Table' })]
  server.grids[4] = { rows: 1, cols: 1, cells: [{ text: 'x', verified: true }] }
  await openStudio()
  act(() => seen.canvas.onUpdateBlock('srv-4', [{ x: 1, y: 1 }, { x: 90, y: 90 }]))
  await pass(2000)
  expect(server.blocks[1][0].points).toEqual([[2, 2], [180, 180]])
  expect(calls.some((c) => c.includes('/table/detect'))).toBe(false)
})

it('reads a table again when its box moves and no cell was verified', async () => {
  server.blocks[1] = [draft(4, { label: 'Table' })]
  await openStudio()
  act(() => seen.canvas.onUpdateBlock('srv-4', [{ x: 1, y: 1 }, { x: 90, y: 90 }]))
  await pass(2000)
  expect(calls).toContain('POST /blocks/4/table/detect {"fill":"model"}')
})

// --- model comparison ------------------------------------------------------------------
it('puts a model\'s reading in place of one\'s own, records it for everyone and can undo it', async () => {
  const reading = (content: string) => [{ label: 'Text', points: [[100, 100], [500, 180]], content }]
  const model = { profile_id: 1, adapter_id: 'x', model_name: 'M', state: 'finished', error: null }
  server.consensus = {
    run_id: 7,
    models: [{ ...model, key: 'a', name: 'Alpha' }, { ...model, key: 'b', name: 'Beta' }],
    outputs: { a: reading('one A'), b: reading('one B') },
    comparison: {
      models: ['a', 'b'], agreement: 0.5, conventions: {},
      clusters: [{
        id: 0, members: { a: 0, b: 0 }, parts: { a: [0], b: [0] }, split: false, label: 'Text', labels: { a: 'Text', b: 'Text' },
        bbox: [100, 100, 500, 180], text: 0.4, text_raw: 0.4, text_kind: 'text', conventions: [], layout: 0,
        label_agree: true, missing: [], score: 0.4, table: null,
      }],
    },
  }
  await openStudio()
  await press(t('consensus.toggle'))
  fireEvent.keyDown(document.body, { key: 'n' })
  fireEvent.keyDown(document.body, { key: '2' })
  await pass(1600)
  expect(server.blocks[1][0].content).toBe('one B')
  expect(calls.find((c) => c.startsWith('POST /pages/1/consensus/decisions'))).toContain('"kind":"use_model","cluster_id":0,"model_key":"b"')
  await press(t('annotate.undo'))
  await pass(1600)
  expect(server.blocks[1][0].content).toBe('text 1')
})

const compared = () => ({
  run_id: 7, models: [], outputs: {},
  comparison: { models: [], agreement: 1, conventions: {}, clusters: [] },
})
const comparisonOpen = () => screen.getByRole('button', { name: t('consensus.toggle') }).getAttribute('aria-pressed') === 'true'

it('closes the comparison when a colleague\'s version no longer has one', async () => {
  server.consensus = compared()
  await openStudio()
  await press(t('consensus.toggle'))
  server.revisions[1] = 5
  remoteSave(5)
  await pass(100)
  expect(comparisonOpen()).toBe(true)
  server.revisions[1] = 6
  server.consensus = { run_id: null, models: [], outputs: {}, comparison: null }
  remoteSave(6)
  await pass(100)
  expect(comparisonOpen()).toBe(false)
})

it('closes the comparison when a recognition replaces the whole page', async () => {
  server.consensus = compared()
  await openStudio()
  await press(t('consensus.toggle'))
  await press(t('work.recognize'))
  fireEvent.click(screen.getByRole('radio', { name: new RegExp(`^${t('annotate.prefillModeAll')}`) }))
  await press(t('annotate.prefillRun'), screen.getByRole('dialog'))
  expect(calls.find((c) => c.startsWith('prefill'))).toContain('"mode":"replace_all","confirm":true')
  act(() => stream.options!.onEvent({ type: 'start' } as never))
  expect(seen.canvas.blocks).toEqual([])
  expect(comparisonOpen()).toBe(false)
})

// --- finishing a page ---------------------------------------------------------------------
it('verifies the page and opens the next one', async () => {
  await openStudio()
  await draw()
  await press(t('studio.verifyNext'))
  const order = ['PUT /pages/1/annotations', 'POST /pages/1/approve', 'GET /pages/2/annotations'].map((c) => calls.findIndex((x) => x.startsWith(c)))
  expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]))).toBe(true)
  expect(search).toContain('page=2')
})

it('does not approve a page with open points unless the person accepts them', async () => {
  server.readiness = { ready: false, errors: ['block 2 (Text)'] }
  server.confirms = [false]
  await openStudio()
  await press(t('studio.verifyNext'))
  expect(calls.some((c) => c.includes('/approve'))).toBe(false)
  expect(calls.find((c) => c.startsWith('confirm'))).toContain(t('annotate.blockRefOrder', { n: 2, label: t('labelNames.Text') }))
  await press(t('studio.verifyNext'))
  expect(calls).toContain('POST /pages/1/approve {"confirm_drafts":true}')
})

it('opens first a page the person has to work on', async () => {
  server.pages[2] = pageItem(3, { work: { can_submit: true, assignee_id: 4 } as never })
  await openStudio('/annota?project=1')
  expect(search).toContain('page=3')
})
