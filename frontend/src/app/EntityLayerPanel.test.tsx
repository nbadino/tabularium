// @vitest-environment jsdom
/** Tests for the collapsible EntityLayerPanel: column mapping, entity CRUD, explicit confirmation, reject/clear, and series race guard. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLocale, setLocale } from '../i18n'
import type { ProjectEntity, SeriesEntities } from '../lib/types'
import EntityLayerPanel from './EntityLayerPanel'

const calls = vi.hoisted(() => ({
  gets: [] as string[],
  posts: [] as { url: string; body: unknown }[],
  puts: [] as { url: string; body: unknown }[],
  deletes: [] as string[],
  onGet: (_url: string): unknown => ({}),
  onPost: (_url: string, _body: unknown): unknown => ({}),
  onPut: (_url: string, _body: unknown): unknown => ({}),
  onDelete: (_url: string): unknown => ({ deleted: true }),
}))

vi.mock('../lib/api', async (original) => ({
  ...(await original<object>()),
  apiGet: vi.fn(async (url: string) => {
    calls.gets.push(url)
    return calls.onGet(url)
  }),
  apiPost: vi.fn(async (url: string, body: unknown) => {
    calls.posts.push({ url, body })
    return calls.onPost(url, body)
  }),
  apiPut: vi.fn(async (url: string, body: unknown) => {
    calls.puts.push({ url, body })
    return calls.onPut(url, body)
  }),
  apiDelete: vi.fn(async (url: string) => {
    calls.deletes.push(url)
    return calls.onDelete(url)
  }),
}))

const GENOVA: ProjectEntity = {
  id: 1,
  project_id: 3,
  kind: 'place',
  canonical_name: 'Genova',
  external_id: 'Q1449',
  authority: 'wikidata',
  notes: null,
  entity_ref: 'wikidata:Q1449',
  created_by: 1,
  created_at: '2026-12-28T00:00:00Z',
}

const EMPTY_RESPONSE: SeriesEntities = {
  series_id: 's1',
  columns: ['Port', 'Tons'],
  entity_columns: {},
  entities: [],
  mentions: [],
  confirmed_count: 0,
  pending_count: 0,
}

const SUGGESTED_RESPONSE: SeriesEntities = {
  series_id: 's1',
  columns: ['Port', 'Tons'],
  entity_columns: { Port: 'place' },
  entities: [GENOVA],
  mentions: [
    {
      column_name: 'Port',
      kind: 'place',
      mention_norm: 'genoa',
      mention_raw: 'Genoa',
      count: 3,
      status: 'suggested',
      entity_id: null,
      canonical_name: null,
      entity_ref: null,
      candidates: [
        {
          entity_id: 1,
          canonical_name: 'Genova',
          kind: 'place',
          entity_ref: 'wikidata:Q1449',
          score: 0.91,
          exact: false,
        },
      ],
    },
  ],
  confirmed_count: 0,
  pending_count: 1,
}

const CONFIRMED_RESPONSE: SeriesEntities = {
  ...SUGGESTED_RESPONSE,
  mentions: [
    {
      ...SUGGESTED_RESPONSE.mentions[0],
      status: 'confirmed',
      entity_id: 1,
      canonical_name: 'Genova',
      entity_ref: 'wikidata:Q1449',
    },
  ],
  confirmed_count: 1,
  pending_count: 0,
}

const REJECTED_RESPONSE: SeriesEntities = {
  ...SUGGESTED_RESPONSE,
  mentions: [
    {
      ...SUGGESTED_RESPONSE.mentions[0],
      status: 'rejected',
      entity_id: null,
      canonical_name: null,
      entity_ref: null,
    },
  ],
  confirmed_count: 0,
  pending_count: 0,
}

describe('EntityLayerPanel', () => {
  let prevLocale = 'en'

  beforeEach(() => {
    prevLocale = getLocale()
    setLocale('en')
    calls.gets = []
    calls.posts = []
    calls.puts = []
    calls.deletes = []
    calls.onGet = () => EMPTY_RESPONSE
    calls.onPost = () => GENOVA
    calls.onPut = () => SUGGESTED_RESPONSE
    calls.onDelete = () => ({ deleted: true })
  })

  afterEach(() => {
    cleanup()
    setLocale(prevLocale as 'it' | 'en' | 'fr')
  })

  it('lazy loads, configures columns, creates entity, confirms suggestion, rejects, and clears', async () => {
    const onChanged = vi.fn()
    render(
      <EntityLayerPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        canEditOverride={true}
        onChanged={onChanged}
      />,
    )

    // Collapsed by default: zero network requests.
    expect(calls.gets).toEqual([])

    fireEvent.click(screen.getByRole('button', { name: /Entity linking and canonical names/ }))
    expect(await screen.findByRole('cell', { name: 'Port' })).toBeInTheDocument()

    // Configure Port as place and save.
    fireEvent.click(screen.getByRole('combobox', { name: 'Port: Entity kind' }))
    const portListbox = await screen.findByRole('listbox', { name: 'Port: Entity kind' })
    fireEvent.click(within(portListbox).getByRole('option', { name: 'Place' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save columns' }))
    await waitFor(() => expect(calls.puts).toHaveLength(1))
    expect(calls.puts[0]).toEqual({
      url: '/projects/3/table-series/s1/entities/columns?verified_only=false&continuations=true',
      body: { columns: { Port: 'place' } },
    })
    expect(onChanged).toHaveBeenCalledTimes(1)

    // Create entity via form.
    calls.onGet = () => SUGGESTED_RESPONSE
    fireEvent.change(screen.getByLabelText('Canonical name'), { target: { value: 'Genova' } })
    fireEvent.change(screen.getByLabelText('External ID (e.g. Q1449)'), {
      target: { value: 'Q1449' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Add entity' }))
    await waitFor(() => expect(calls.posts).toHaveLength(1))
    expect(calls.posts[0]).toEqual({
      url: '/projects/3/entities',
      body: {
        kind: 'place',
        canonical_name: 'Genova',
        authority: null,
        external_id: 'Q1449',
        notes: null,
      },
    })
    expect(await screen.findByRole('button', { name: 'Confirm Genova (91%)' })).toBeInTheDocument()

    // Confirm top suggestion with one click.
    calls.onPut = () => CONFIRMED_RESPONSE
    fireEvent.click(screen.getByRole('button', { name: 'Confirm Genova (91%)' }))
    await waitFor(() => expect(calls.puts).toHaveLength(2))
    expect(calls.puts[1]).toEqual({
      url: '/projects/3/table-series/s1/entities/confirm?verified_only=false&continuations=true',
      body: {
        column_name: 'Port',
        mention_raw: 'Genoa',
        action: 'confirm',
        entity_id: 1,
      },
    })
    expect(await screen.findByText('confirmed')).toBeInTheDocument()

    // Reject mention.
    calls.onPut = () => REJECTED_RESPONSE
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(calls.puts).toHaveLength(3))
    expect(calls.puts[2]).toEqual({
      url: '/projects/3/table-series/s1/entities/confirm?verified_only=false&continuations=true',
      body: {
        column_name: 'Port',
        mention_raw: 'Genoa',
        action: 'reject',
        entity_id: null,
      },
    })
    expect(await screen.findByText('rejected')).toBeInTheDocument()

    // Clear decision.
    calls.onPut = () => SUGGESTED_RESPONSE
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }))
    await waitFor(() => expect(calls.puts).toHaveLength(4))
    expect(calls.puts[3]).toEqual({
      url: '/projects/3/table-series/s1/entities/confirm?verified_only=false&continuations=true',
      body: {
        column_name: 'Port',
        mention_raw: 'Genoa',
        action: 'clear',
        entity_id: null,
      },
    })
    expect(await screen.findByText('suggested')).toBeInTheDocument()
  })

  it('ignores out-of-order responses when seriesId changes', async () => {
    let resolveS1!: (val: SeriesEntities) => void
    calls.onGet = (url) => {
      if (url.includes('/table-series/s1/')) {
        return new Promise<SeriesEntities>((resolve) => {
          resolveS1 = resolve
        })
      }
      return {
        series_id: 's2',
        columns: ['Vessel'],
        entity_columns: {},
        entities: [],
        mentions: [],
        confirmed_count: 0,
        pending_count: 0,
      }
    }

    const { rerender } = render(
      <EntityLayerPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
        onChanged={() => {}}
      />,
    )

    rerender(
      <EntityLayerPanel
        projectId={3}
        seriesId="s2"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
        onChanged={() => {}}
      />,
    )

    expect(await screen.findByRole('cell', { name: 'Vessel' })).toBeInTheDocument()
    resolveS1(SUGGESTED_RESPONSE)
    await waitFor(() => expect(screen.queryByText('Genoa')).not.toBeInTheDocument())
    expect(screen.getByRole('cell', { name: 'Vessel' })).toBeInTheDocument()
  })

  it('clears pickByMention entries referencing a deleted entity while preserving others', async () => {
    const LIVORNO: ProjectEntity = {
      ...GENOVA,
      id: 2,
      canonical_name: 'Livorno',
      external_id: 'Q40169',
      entity_ref: 'wikidata:Q40169',
    }
    const twoEntities: SeriesEntities = {
      ...SUGGESTED_RESPONSE,
      entities: [GENOVA, LIVORNO],
      mentions: [
        SUGGESTED_RESPONSE.mentions[0],
        {
          column_name: 'Port',
          kind: 'place',
          mention_norm: 'leghorn',
          mention_raw: 'Leghorn',
          count: 1,
          status: 'unresolved',
          entity_id: null,
          canonical_name: null,
          entity_ref: null,
          candidates: [],
        },
      ],
      pending_count: 2,
    }
    const afterDelete: SeriesEntities = {
      ...twoEntities,
      entities: [LIVORNO],
    }

    calls.onGet = () => twoEntities
    render(
      <EntityLayerPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
        onChanged={() => {}}
      />,
    )

    expect(await screen.findByText('Genoa')).toBeInTheDocument()

    // Pick Genova (id 1) for Genoa and Livorno (id 2) for Leghorn.
    fireEvent.click(screen.getByRole('combobox', { name: 'Genoa: Choose entity…' }))
    const genoaList = await screen.findByRole('listbox', { name: 'Genoa: Choose entity…' })
    fireEvent.click(within(genoaList).getByRole('option', { name: 'Genova (wikidata:Q1449)' }))

    fireEvent.click(screen.getByRole('combobox', { name: 'Leghorn: Choose entity…' }))
    const leghornList = await screen.findByRole('listbox', { name: 'Leghorn: Choose entity…' })
    fireEvent.click(within(leghornList).getByRole('option', { name: 'Livorno (wikidata:Q40169)' }))

    const genoaRow = screen.getByText('Genoa').closest('li')!
    const leghornRow = screen.getByText('Leghorn').closest('li')!
    expect(within(genoaRow).getByRole('button', { name: 'Confirm' })).toBeEnabled()
    expect(within(leghornRow).getByRole('button', { name: 'Confirm' })).toBeEnabled()

    // Delete Genova (id 1).
    calls.onGet = () => afterDelete
    const genovaEntityRow = screen.getByText('Genova').closest('li')!
    fireEvent.click(within(genovaEntityRow).getByRole('button', { name: 'Delete' }))
    fireEvent.click(within(genovaEntityRow).getByRole('button', { name: 'Confirm delete' }))

    await waitFor(() => expect(calls.deletes).toEqual(['/projects/3/entities/1']))
    await waitFor(() =>
      expect(within(genoaRow).getByRole('button', { name: 'Confirm' })).toBeDisabled(),
    )
    expect(within(leghornRow).getByRole('button', { name: 'Confirm' })).toBeEnabled()
  })

  it('refreshes entities when createAndConfirm creates an entity but confirm PUT fails', async () => {
    const CREATED: ProjectEntity = {
      ...GENOVA,
      id: 9,
      canonical_name: 'Genova New',
      external_id: null,
      authority: null,
      entity_ref: 'ent:9',
    }
    const initial: SeriesEntities = {
      ...SUGGESTED_RESPONSE,
      entities: [],
      mentions: [
        {
          ...SUGGESTED_RESPONSE.mentions[0],
          status: 'unresolved',
          candidates: [],
        },
      ],
    }
    const afterCreate: SeriesEntities = {
      ...initial,
      entities: [CREATED],
    }

    let getCount = 0
    calls.onGet = () => {
      getCount += 1
      return getCount === 1 ? initial : afterCreate
    }
    calls.onPost = () => CREATED
    calls.onPut = () => {
      throw new Error('confirm failed')
    }

    render(
      <EntityLayerPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
        onChanged={() => {}}
      />,
    )

    expect(await screen.findByText('Genoa')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Create & confirm' }))
    fireEvent.change(screen.getByLabelText('Genoa: Canonical name'), {
      target: { value: 'Genova New' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))

    await waitFor(() => expect(calls.posts).toHaveLength(1))
    await waitFor(() => expect(calls.puts).toHaveLength(1))
    // Refreshed list displays the newly created entity AND surfaces the confirm error.
    expect(await screen.findByText('Genova New')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(getCount).toBe(2)
  })

  it('ignores out-of-order concurrent mention mutations within the same series', async () => {
    const initial: SeriesEntities = {
      ...SUGGESTED_RESPONSE,
      mentions: [
        {
          column_name: 'Port',
          kind: 'place',
          mention_norm: 'genoa',
          mention_raw: 'Genoa',
          count: 3,
          status: 'unresolved',
          entity_id: null,
          canonical_name: null,
          entity_ref: null,
          candidates: [],
        },
        {
          column_name: 'Port',
          kind: 'place',
          mention_norm: 'livorno',
          mention_raw: 'Livorno',
          count: 2,
          status: 'unresolved',
          entity_id: null,
          canonical_name: null,
          entity_ref: null,
          candidates: [],
        },
      ],
      confirmed_count: 0,
      pending_count: 2,
    }
    const staleGenoaSnapshot: SeriesEntities = {
      ...initial,
      mentions: [{ ...initial.mentions[0], status: 'rejected' }, initial.mentions[1]],
      pending_count: 1,
    }
    const newerLivornoSnapshot: SeriesEntities = {
      ...initial,
      mentions: [initial.mentions[0], { ...initial.mentions[1], status: 'rejected' }],
      pending_count: 1,
    }

    let resolveGenoa!: (val: SeriesEntities) => void
    let resolveLivorno!: (val: SeriesEntities) => void
    calls.onGet = () => initial
    calls.onPut = (_url, body) => {
      const payload = body as { mention_raw: string }
      if (payload.mention_raw === 'Genoa') {
        return new Promise<SeriesEntities>((resolve) => {
          resolveGenoa = resolve
        })
      }
      return new Promise<SeriesEntities>((resolve) => {
        resolveLivorno = resolve
      })
    }

    render(
      <EntityLayerPanel
        projectId={3}
        seriesId="s1"
        verifiedOnly={false}
        continuations={true}
        defaultOpen={true}
        canEditOverride={true}
        onChanged={() => {}}
      />,
    )

    expect(await screen.findByText('Genoa')).toBeInTheDocument()
    const genoaRow = screen.getByText('Genoa').closest('li')!
    const livornoRow = screen.getByText('Livorno').closest('li')!

    // Start Genoa mutation first, then Livorno mutation concurrently.
    fireEvent.click(within(genoaRow).getByRole('button', { name: 'Reject' }))
    fireEvent.click(within(livornoRow).getByRole('button', { name: 'Reject' }))
    await waitFor(() => expect(calls.puts).toHaveLength(2))

    // Newer mutation (Livorno) resolves first.
    resolveLivorno(newerLivornoSnapshot)
    await waitFor(() => expect(within(livornoRow).getByText('rejected')).toBeInTheDocument())

    // Older mutation (Genoa) resolves afterwards and must NOT overwrite newer snapshot.
    resolveGenoa(staleGenoaSnapshot)
    await waitFor(() =>
      expect(within(genoaRow).getByRole('button', { name: 'Reject' })).toBeEnabled(),
    )
    expect(within(livornoRow).getByText('rejected')).toBeInTheDocument()
    expect(within(genoaRow).getByText('unresolved')).toBeInTheDocument()
  })
})
