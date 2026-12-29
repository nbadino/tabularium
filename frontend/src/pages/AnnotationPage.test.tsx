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
import { TestQueryProvider } from '../test/queryWrapper'
import {
  block,
  calls,
  FakeApiError,
  FakeChannel,
  listeners,
  pageItem,
  release,
  resetServer,
  seen,
  server,
  stream,
} from '../test/studioServer'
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
vi.mock('../studio/prefillStream', async () => ({
  runPrelabelStream: (await import('../test/studioServer')).runPrelabelStream,
}))
vi.mock('../lib/coords', async (original) => ({
  ...(await original<object>()),
  loadImageSize: async () => ({ w: 500, h: 1000 }),
}))
// jsdom has no canvas: the tests make the gestures through the props it would receive.
const canvasCrash = vi.hoisted(() => ({ active: false }))
vi.mock('../studio/StudioCanvas', async () => {
  const { seen } = await import('../test/studioServer')
  return {
    default: (props: object) => {
      if (canvasCrash.active) throw new Error('Konva canvas crash')
      seen.canvas = props
      return <div data-testid="studio-canvas" />
    },
  }
})
// The sheet of a table: only its save matters here.
vi.mock('../studio/components/TableWorkspacePanel', async () => {
  const { seen } = await import('../test/studioServer')
  return {
    TableWorkspacePanel: (props: object) => {
      seen.sheet = props
      return null
    },
  }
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
  render(
    <TestQueryProvider>
      <MemoryRouter initialEntries={[url]}>
        <Address />
        <AnnotationPage />
      </MemoryRouter>
    </TestQueryProvider>,
  )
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
  act(() =>
    seen.canvas.onAddBlock({
      kind: 'rect',
      points: [
        { x: 10, y: 20 },
        { x: 60, y: 80 },
      ],
      label: 'Text',
    }),
  )
  await pass(20)
}
const writes = () => calls.filter((c) => /^(PUT|PATCH|DELETE|POST) /.test(c))
const draft = (id: number, extra = {}) =>
  block(id, { confirmed: false, prefill_source: 'model:M:native', ...extra })
const remoteSave = (revision: number) =>
  act(() => {
    listeners.annotations.forEach((fn) => {
      fn({ pageId: 1, revision, action: 'save', authorId: 9, authorName: 'Bo' })
    })
  })
const row = (id: string) => document.getElementById(`content-row-${id}`)!

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('BroadcastChannel', FakeChannel)
  window.innerWidth = 1600
  resetServer()
})
afterEach(async () => {
  cleanup()
  // What the page saves while closing belongs to this test's server, not to the next one's.
  release()
  await pass(50)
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

it('does not re-center the canvas on a block that was just drawn on it', async () => {
  await openStudio()
  await draw()
  expect(seen.canvas.selectionOrigin).toBe('canvas')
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
it("adopts a colleague's version in silence when nothing is unsaved", async () => {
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
  act(() => {
    void seen.sheet.onSaveTable(4, { rows: 1, cols: 1, cells: [] })
  })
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

const retype = (id: number, value: string) =>
  fireEvent.change(within(row(`draft-${id}`)).getByRole('textbox'), { target: { value } })
const draftText = (id: number) =>
  (within(row(`draft-${id}`)).getByRole('textbox') as HTMLTextAreaElement).value
async function ctrl(key: string) {
  fireEvent.keyDown(document.body, { key, ctrlKey: true })
  await pass(50)
}
const undoButton = () => screen.getByRole('button', { name: t('annotate.undo') })

it.each([
  ['the header', () => press(t('annotate.undo')), () => press(t('annotate.redo'))],
  ['the keyboard', () => ctrl('z'), () => ctrl('y')],
])('takes back drafts and boxes in the order they were done, from %s', async (_, undo, redo) => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  retype(2, 'new')
  await draw()
  await draw()
  const state = () => [draftText(2), seen.canvas.blocks.length]
  expect(state()).toEqual(['new', 2])
  await undo()
  expect(state()).toEqual(['new', 1])
  await undo()
  expect(state()).toEqual(['new', 0])
  await undo()
  expect(state()).toEqual(['text 2', 0])
  expect(undoButton()).toBeDisabled()
  await redo()
  expect(state()).toEqual(['new', 0])
  await redo()
  await redo()
  expect(state()).toEqual(['new', 2])
  await pass(2000)
  expect(server.blocks[1].map((b) => b.content)).toEqual(['new', '', ''])
})

it("keeps the boxes in the undo when the echo of a draft's save comes before its answer", async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  retype(2, 'new')
  await draw()
  server.hold = 'PATCH /blocks/2'
  await pass(1600)
  remoteSave(3)
  await pass(50)
  release()
  await pass(100)
  expect(calls.filter((c) => c === 'GET /pages/1/annotations')).toHaveLength(1)
  await press(t('annotate.undo'))
  expect([draftText(2), seen.canvas.blocks.length]).toEqual(['new', 0])
})

it("still takes a colleague's version that arrives during a save of one's own", async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  retype(2, 'new')
  server.hold = 'PATCH /blocks/2'
  await pass(1600)
  remoteSave(9)
  await pass(50)
  release()
  await pass(100)
  expect(calls.filter((c) => c === 'GET /pages/1/annotations')).toHaveLength(2)
})

it("takes back a draft's typing as one gesture, and forward again", async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  for (const text of ['n', 'ne', 'new']) {
    retype(2, text)
    await pass(100)
  }
  await press(t('annotate.undo'))
  expect(draftText(2)).toBe('text 2')
  expect(undoButton()).toBeDisabled()
  await press(t('annotate.redo'))
  expect(draftText(2)).toBe('new')
})

it('offers no redo of a box once a draft was edited', async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  await draw()
  await press(t('annotate.undo'))
  retype(2, 'new')
  await pass(50)
  expect(screen.getByRole('button', { name: t('annotate.redo') })).toBeDisabled()
})

it('leaves nothing to undo on the next page, even when it does not load', async () => {
  server.blocks[1] = [draft(2)]
  server.fail['GET /pages/2/annotations'] = new FakeApiError(
    'GET',
    '/pages/2/annotations',
    500,
    '{}',
  )
  await openStudio()
  retype(2, 'new')
  await nextPage()
  expect(search).toContain('page=2')
  expect(undoButton()).toBeDisabled()
})

it('starts a new step when a box is drawn between two edits of the same draft', async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  retype(2, 'one')
  await draw()
  retype(2, 'two')
  await press(t('annotate.undo'))
  expect([draftText(2), seen.canvas.blocks.length]).toEqual(['one', 1])
})

it('offers no redo of a draft once something else was done', async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  retype(2, 'new')
  await press(t('annotate.undo'))
  await draw()
  expect(screen.getByRole('button', { name: t('annotate.redo') })).toBeDisabled()
})

it('takes back a verification with the keyboard, on the server too', async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  fireEvent.click(within(row('draft-2')).getByRole('checkbox'))
  await pass(100)
  expect(server.blocks[1][0].confirmed).toBe(true)
  await ctrl('z')
  await pass(100)
  expect(server.blocks[1][0].confirmed).toBe(false)
  expect(seen.canvas.blocks).toHaveLength(0)
})

it('takes back a verification, then the correction that came before it', async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  retype(2, 'new')
  await pass(1000)
  fireEvent.click(within(row('draft-2')).getByRole('checkbox'))
  await pass(100)
  server.hold = 'PATCH /blocks/2'
  await ctrl('z')
  await ctrl('z') // the first one is still being written: this one waits for nothing and does nothing
  release()
  await pass(100)
  expect([server.blocks[1][0].confirmed, draftText(2)]).toEqual([false, 'new'])
  await ctrl('z')
  expect(draftText(2)).toBe('text 2')
})

it('the deletion notice takes back that deletion or nothing', async () => {
  server.blocks[1] = [block(1), draft(2)]
  await openStudio()
  const notice = t('annotate.deleteToast', { label: t('labelNames.Text') })
  act(() => seen.canvas.onDeleteBlock('srv-1'))
  await pass(50)
  expect(screen.getByText(notice)).toBeInTheDocument()
  retype(2, 'new')
  await pass(50)
  expect(screen.queryByText(notice)).toBeNull()
})

it('does not write to a draft that was discarded after its text was corrected', async () => {
  server.blocks[1] = [draft(2), draft(3)]
  await openStudio()
  retype(2, 'new')
  await pass(1000)
  await press(t('content.rejectDraft'), row('draft-2'))
  await pass(100)
  expect(server.blocks[1].map((b) => b.id)).toEqual([3])
  expect(undoButton()).toBeDisabled()
  await ctrl('z')
  await pass(1000)
  await nextPage()
  expect(search).toContain('page=2')
})

it('undoes a deletion already saved, and stops there: what came before belonged to the old row', async () => {
  server.blocks[1] = [draft(2)]
  await openStudio()
  retype(2, 'new')
  await pass(1000)
  fireEvent.click(within(row('draft-2')).getByRole('checkbox'))
  await pass(100)
  act(() => seen.canvas.onDeleteBlock('srv-2'))
  await pass(1600)
  expect(server.blocks[1]).toEqual([])
  await ctrl('z')
  await pass(1600)
  expect(server.blocks[1].map((b) => b.content)).toEqual(['new'])
  expect(undoButton()).toBeDisabled()
})

// --- recognition ----------------------------------------------------------------------
it('asks before recognising, and shows the drafts as they arrive', async () => {
  await openStudio()
  await press(t('work.recognize'))
  expect(calls.some((c) => c.startsWith('prefill'))).toBe(false)
  await press(t('annotate.prefillRun'), screen.getByRole('dialog'))
  expect(calls.find((c) => c.startsWith('prefill'))).toContain('"mode":"merge","confirm":false')
  act(() =>
    stream.options!.onEvent({
      type: 'block',
      page_id: 1,
      block: {
        id: 31,
        label: 'Text',
        points: [
          [1, 2],
          [3, 4],
        ],
        content: 'read',
        order_idx: 3,
        prefill_source: 'model:M:native',
        grid: null,
        error: null,
      },
    }),
  )
  expect(row('draft-31')).toBeInTheDocument()
  expect(seen.canvas.blocks).toHaveLength(2)
})

it('ignores the rest of a recognition once another page is open', async () => {
  await openStudio()
  await press(t('work.recognize'))
  await press(t('annotate.prefillRun'), screen.getByRole('dialog'))
  await nextPage()
  expect(search).toContain('page=2')
  act(() =>
    stream.options!.onEvent({
      type: 'block',
      page_id: 1,
      block: {
        id: 31,
        label: 'Text',
        points: [
          [1, 2],
          [3, 4],
        ],
        content: 'read',
        order_idx: 3,
        prefill_source: 'model:M:native',
        grid: null,
        error: null,
      },
    }),
  )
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
  act(() =>
    seen.canvas.onUpdateBlock('srv-4', [
      { x: 1, y: 1 },
      { x: 90, y: 90 },
    ]),
  )
  await pass(2000)
  expect(server.blocks[1][0].points).toEqual([
    [2, 2],
    [180, 180],
  ])
  expect(calls.some((c) => c.includes('/table/detect'))).toBe(false)
})

it('reads a table again when its box moves and no cell was verified', async () => {
  server.blocks[1] = [draft(4, { label: 'Table' })]
  await openStudio()
  act(() =>
    seen.canvas.onUpdateBlock('srv-4', [
      { x: 1, y: 1 },
      { x: 90, y: 90 },
    ]),
  )
  await pass(2000)
  expect(calls).toContain('POST /blocks/4/table/detect {"fill":"model"}')
})

it('reads a moved table again with the model that wrote it, even once another page is open', async () => {
  server.blocks[1] = [draft(4, { label: 'Table' })]
  await openStudio()
  act(() =>
    seen.canvas.onUpdateBlock('srv-4', [
      { x: 1, y: 1 },
      { x: 90, y: 90 },
    ]),
  )
  await nextPage()
  expect(search).toContain('page=2')
  await pass(2000)
  expect(calls.filter((c) => c.includes('/table/detect'))).toEqual([
    'POST /blocks/4/table/detect {"fill":"model"}',
  ])
})

// --- model comparison ------------------------------------------------------------------
it("puts a model's reading in place of one's own, records it for everyone and can undo it", async () => {
  const reading = (content: string) => [
    {
      label: 'Text',
      points: [
        [100, 100],
        [500, 180],
      ],
      content,
    },
  ]
  const model = { profile_id: 1, adapter_id: 'x', model_name: 'M', state: 'finished', error: null }
  server.consensus = {
    run_id: 7,
    models: [
      { ...model, key: 'a', name: 'Alpha' },
      { ...model, key: 'b', name: 'Beta' },
    ],
    outputs: { a: reading('one A'), b: reading('one B') },
    comparison: {
      models: ['a', 'b'],
      agreement: 0.5,
      conventions: {},
      clusters: [
        {
          id: 0,
          members: { a: 0, b: 0 },
          parts: { a: [0], b: [0] },
          split: false,
          label: 'Text',
          labels: { a: 'Text', b: 'Text' },
          bbox: [100, 100, 500, 180],
          text: 0.4,
          text_raw: 0.4,
          text_kind: 'text',
          conventions: [],
          layout: 0,
          label_agree: true,
          missing: [],
          score: 0.4,
          table: null,
        },
      ],
    },
  }
  await openStudio()
  await press(t('consensus.toggle'))
  fireEvent.keyDown(document.body, { key: 'n' })
  fireEvent.keyDown(document.body, { key: '2' })
  await pass(1600)
  expect(server.blocks[1][0].content).toBe('one B')
  expect(calls.find((c) => c.startsWith('POST /pages/1/consensus/decisions'))).toContain(
    '"kind":"use_model","cluster_id":0,"model_key":"b"',
  )
  await press(t('annotate.undo'))
  await pass(1600)
  expect(server.blocks[1][0].content).toBe('text 1')
})

const compared = () => ({
  run_id: 7,
  models: [],
  outputs: {},
  comparison: { models: [], agreement: 1, conventions: {}, clusters: [] },
})
const comparisonOpen = () =>
  screen.getByRole('button', { name: t('consensus.toggle') }).getAttribute('aria-pressed') ===
  'true'

it("closes the comparison when a colleague's version no longer has one", async () => {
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
  fireEvent.click(
    screen.getByRole('radio', { name: new RegExp(`^${t('annotate.prefillModeAll')}`) }),
  )
  await press(t('annotate.prefillRun'), screen.getByRole('dialog'))
  expect(calls.find((c) => c.startsWith('prefill'))).toContain(
    '"mode":"replace_all","confirm":true',
  )
  act(() => stream.options!.onEvent({ type: 'start' } as never))
  expect(seen.canvas.blocks).toEqual([])
  expect(comparisonOpen()).toBe(false)
})

// --- finishing a page ---------------------------------------------------------------------
it('verifies the page and opens the next one', async () => {
  await openStudio()
  await draw()
  await press(t('studio.verifyNext'))
  const order = [
    'PUT /pages/1/annotations',
    'POST /pages/1/approve',
    'GET /pages/2/annotations',
  ].map((c) => calls.findIndex((x) => x.startsWith(c)))
  expect(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]))).toBe(true)
  expect(search).toContain('page=2')
})

it('does not skip a page when the person moves on while the page is being verified', async () => {
  server.hold = 'POST /pages/1/approve'
  await openStudio()
  await press(t('studio.verifyNext'))
  await nextPage()
  expect(search).toContain('page=2')
  act(() => release())
  await pass(200)
  expect(search).toContain('page=2')
})

it('approves a page with only unconfirmed text drafts directly without opening askDrafts', async () => {
  server.readiness = { ready: false, errors: ['block 2 (Text): not confirmed'] }
  await openStudio()
  await press(t('studio.verifyNext'))
  expect(calls.some((c) => c.startsWith('confirm'))).toBe(false)
  expect(calls).toContain('POST /pages/1/approve {"confirm_drafts":true}')
})

it('does not approve a page with untouched table cells unless the person accepts them', async () => {
  server.readiness = { ready: false, errors: ['block 2 (Text): 3/5 cells not verified'] }
  server.confirms = [false]
  await openStudio()
  await press(t('studio.verifyNext'))
  expect(calls.some((c) => c.includes('/approve'))).toBe(false)
  expect(calls.find((c) => c.startsWith('confirm'))).toContain(
    t('annotate.blockRefOrder', { n: 2, label: t('labelNames.Text') }),
  )
  await press(t('studio.verifyNext'))
  expect(calls).toContain('POST /pages/1/approve {"confirm_drafts":true}')
})

it('opens first a page the person has to work on', async () => {
  server.pages[2] = pageItem(3, { work: { can_submit: true, assignee_id: 4 } as never })
  await openStudio('/annota?project=1')
  expect(search).toContain('page=3')
})

it('follows the review queue, the most doubtful page first', async () => {
  server.doubtful = [3, 1]
  await openStudio('/annota?project=1&page=3&order=doubt')
  expect(search).toContain('page=3')
  await nextPage()
  expect(search).toContain('page=1')
  expect(search).toContain('order=doubt')
})

it('opens the page on the block a search result points at', async () => {
  await openStudio('/annota?project=1&page=1&block=2')
  expect(seen.canvas.selectedId).toBe('srv-2')
})

it('isolates a StudioCanvas crash while keeping the toolbar and content pane interactive', async () => {
  const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  canvasCrash.active = true
  try {
    await openStudio('/annota?project=1&page=1')

    // Studio toolbar and Page content pane remain visible.
    expect(screen.getByRole('region', { name: t('content.paneAria') })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: t('studio.verifyNext') })).toBeInTheDocument()
    expect(
      screen.getByRole('heading', { name: t('errorBoundary.canvasTitle') }),
    ).toBeInTheDocument()

    // Retrying remounts StudioCanvas cleanly.
    canvasCrash.active = false
    fireEvent.click(screen.getByRole('button', { name: t('errorBoundary.retryCanvas') }))
    await pass(20)
    expect(screen.getByTestId('studio-canvas')).toBeInTheDocument()
    expect(
      screen.queryByRole('heading', { name: t('errorBoundary.canvasTitle') }),
    ).not.toBeInTheDocument()
  } finally {
    canvasCrash.active = false
    errSpy.mockRestore()
  }
})

// --- image preprocessing & 90-degree rotation ------------------------------------------
it('opens the preprocessing drawer, gates unavailable engines, and previews/rejects a candidate without mutating blocks', async () => {
  await openStudio()
  await press(t('annotate.transformOpen'))
  const drawer = screen.getByRole('dialog', { name: t('annotate.transformTitle') })
  expect(calls).toContain('GET /pages/1/transform')
  expect(
    within(drawer).getByRole('button', { name: t('annotate.transformEngine_monkeyocr') }),
  ).toBeDisabled()
  expect(
    within(drawer).getByRole('button', { name: t('annotate.transformEngine_deskew') }),
  ).toBeEnabled()

  await press(t('annotate.transformGenerate'), drawer)
  expect(calls).toContain('POST /pages/1/transform/candidate {"engine":"deskew"}')
  const origImg = within(drawer).getByAltText(
    t('annotate.transformOriginalAlt'),
  ) as HTMLImageElement
  const candImg = within(drawer).getByAltText(
    t('annotate.transformCandidateAlt'),
  ) as HTMLImageElement
  expect(origImg.src).toContain('/api/pages/1/transform-preview/original')
  expect(candImg.src).toContain('/api/pages/1/transform-preview/candidate')
  // Generating a proposal never mutates the page's blocks.
  expect(server.blocks[1]).toHaveLength(2)

  await press(t('annotate.transformReject'), drawer)
  expect(calls).toContain('DELETE /pages/1/transform/candidate')
  expect(within(drawer).queryByAltText(t('annotate.transformCandidateAlt'))).toBeNull()
})

it('shows interactive corner and mesh overlays and submits geometry payloads', async () => {
  await openStudio()
  await press(t('annotate.transformOpen'))
  const drawer = screen.getByRole('dialog', { name: t('annotate.transformTitle') })

  await press(t('annotate.transformEngine_perspective'), drawer)
  expect(within(drawer).getByTestId('corner-handle-TL')).toBeInTheDocument()
  await press(t('annotate.transformGenerate'), drawer)
  expect(
    calls.some(
      (c) =>
        c.startsWith('POST /pages/1/transform/candidate') && c.includes('"perspective_points"'),
    ),
  ).toBe(true)

  await press(t('annotate.transformEngine_mesh'), drawer)
  expect(within(drawer).getByTestId('mesh-handle-0-0')).toBeInTheDocument()
  await press(t('annotate.transformGenerate'), drawer)
  expect(
    calls.some(
      (c) => c.startsWith('POST /pages/1/transform/candidate') && c.includes('"mesh_grid"'),
    ),
  ).toBe(true)
})

it('confirms before accepting a candidate, rotating 90° CW, or resetting on a page with blocks', async () => {
  await openStudio()
  const initialUrl = seen.canvas.imageUrl
  await press(t('annotate.transformOpen'))
  const drawer = screen.getByRole('dialog', { name: t('annotate.transformTitle') })

  // Generate and try to accept -> user cancels confirmation -> blocks preserved
  await press(t('annotate.transformGenerate'), drawer)
  server.confirms = [false]
  await press(t('annotate.transformAccept'), drawer)
  expect(calls.some((c) => c.startsWith(`confirm ${t('annotate.transformAccept')}`))).toBe(true)
  expect(calls.some((c) => c.includes('/transform/accept'))).toBe(false)
  expect(server.blocks[1]).toHaveLength(2)

  // Accept with confirmation -> deletes blocks, updates canvas preview URL, shows notice
  await press(t('annotate.transformAccept'), drawer)
  expect(calls).toContain('POST /pages/1/transform/accept?confirm=true')
  expect(server.blocks[1]).toEqual([])
  expect(seen.canvas.imageUrl).not.toBe(initialUrl)
  expect(screen.getByText(t('annotate.transformAcceptedNotice'))).toBeInTheDocument()

  // Add a block back, then test Rotate 90° CW confirmation + dimension swap + Reset
  server.blocks[1] = [block(9)]
  await openStudio('/annota?project=1&page=1')
  const drawers = screen.getAllByRole('button', { name: t('annotate.transformOpen') })
  fireEvent.click(drawers[drawers.length - 1])
  await pass(100)
  const dialogs = screen.getAllByRole('dialog', { name: t('annotate.transformTitle') })
  const latestDrawer = dialogs[dialogs.length - 1]!

  server.confirms = [false]
  await press(t('annotate.rotate90Cw'), latestDrawer)
  expect(calls.some((c) => c.startsWith(`confirm ${t('annotate.rotateTitle')}`))).toBe(true)
  expect(calls.some((c) => c.includes('/rotate'))).toBe(false)
  expect(server.blocks[1]).toHaveLength(1)

  await press(t('annotate.rotate90Cw'), latestDrawer)
  expect(calls).toContain('POST /pages/1/rotate?confirm=true {"angle":90}')
  expect(server.blocks[1]).toEqual([])
  expect(server.pages[0].width).toBe(2000)
  expect(server.pages[0].height).toBe(1000)
  expect(screen.getByText(t('annotate.rotateApplied', { angle: 90 }))).toBeInTheDocument()

  await press(t('annotate.reset'), latestDrawer)
  expect(calls).toContain('DELETE /pages/1/deskew')
  expect(server.pages[0].width).toBe(1000)
  expect(server.pages[0].height).toBe(2000)
  expect(screen.getByText(t('annotate.resetApplied'))).toBeInTheDocument()
})
