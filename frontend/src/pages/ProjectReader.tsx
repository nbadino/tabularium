/** Reading pages, blocks and tables: no editor and no autosave mounted. */
import { useEffect, useState } from 'react'
import { Link, useSearchParams } from 'react-router'
import { writeActiveProject } from '../app/activeProject'
import { connectPage, disconnectPage, onAnnotationsChanged } from '../app/live'
import { useDocumentTitle } from '../app/routeTitles'
import { Badge, ErrorNotice, Field, Module, PageHeader, Select, SkeletonLines } from '../app/ui'
import { useI18n } from '../i18n'
import { labelName } from '../i18n/labelName'
import { apiGet } from '../lib/api'
import { API_BASE } from '../lib/endpoints'
import { pageLabel } from '../lib/pageLabel'
import type { BlockListOut, BlockOut, PageItem, Project, TableGridOut } from '../lib/types'

function TablePreview({ block }: { block: BlockOut }) {
  const { t } = useI18n()
  const [table, setTable] = useState<TableGridOut | null>(null)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => {
    let alive = true
    apiGet<TableGridOut>(`/blocks/${block.id}/table`)
      .then((out) => {
        if (alive) setTable(out)
      })
      .catch((e) => {
        if (alive) setError(e)
      })
    return () => {
      alive = false
    }
  }, [block.id, block.updated_at])
  if (error) return <ErrorNotice error={error} />
  if (!table) return <SkeletonLines lines={3} label={t('common.loading')} />
  if (!table.grid) return <p className="whitespace-pre-wrap text-[13px]">{block.content}</p>
  const grid = table.grid
  const rowCells = (r: number) => grid.cells.filter((c) => c.r === r).sort((a, b) => a.c - b.c)
  return (
    <div className="overflow-auto">
      <table className="w-full border-collapse text-[12px]">
        <caption className="sr-only">{t('team.tablePreview')}</caption>
        {grid.rows > 0 && (
          <thead>
            <tr>
              {rowCells(0).map((cell) => (
                <th
                  key={cell.c}
                  scope="col"
                  rowSpan={cell.rowspan}
                  colSpan={cell.colspan}
                  className="whitespace-pre-wrap border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-1 text-left font-semibold"
                >
                  {cell.text}
                </th>
              ))}
            </tr>
          </thead>
        )}
        {grid.rows > 1 && (
          <tbody>
            {Array.from({ length: grid.rows - 1 }, (_, i) => i + 1).map((r) => (
              <tr key={r}>
                {rowCells(r).map((cell) => (
                  <td
                    key={cell.c}
                    rowSpan={cell.rowspan}
                    colSpan={cell.colspan}
                    className="whitespace-pre-wrap border border-[color:var(--color-rule)] px-2 py-1"
                  >
                    {cell.text}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </div>
  )
}

export default function ProjectReader({
  project,
  projects,
}: {
  project: Project
  projects: Project[]
}) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const [pages, setPages] = useState<PageItem[] | null>(null)
  const [blocks, setBlocks] = useState<BlockOut[] | null>(null)
  const [error, setError] = useState<unknown>(null)
  const requested = Number(params.get('page')) || null
  const page = pages?.find((p) => p.id === requested) ?? (!requested ? pages?.[0] : null)
  useDocumentTitle(t('team.readerTitle'), page ? pageLabel(page) : project.name)

  useEffect(() => {
    let alive = true
    setPages(null)
    setError(null)
    apiGet<{ items: PageItem[] }>(`/projects/${project.id}/pages`)
      .then((out) => {
        if (alive) setPages(out.items)
      })
      .catch((e) => {
        if (alive) setError(e)
      })
    return () => {
      alive = false
    }
  }, [project.id])

  useEffect(() => {
    setBlocks(null)
    if (!page) return
    let alive = true
    const reload = () =>
      apiGet<BlockListOut>(`/pages/${page.id}/annotations`)
        .then((out) => {
          if (alive) {
            setBlocks(out.items)
            setError(null)
          }
        })
        .catch((e) => {
          if (alive) setError(e)
        })
    void reload()
    connectPage(page.id)
    const off = onAnnotationsChanged((event) => {
      if (event.pageId === page.id) void reload()
    })
    return () => {
      alive = false
      off()
      disconnectPage()
    }
  }, [page?.id])

  return (
    <div className="p-3">
      <PageHeader
        title={t('team.readerTitle')}
        aux={<Badge tone="neutral">{t('share.roleViewer')}</Badge>}
      />
      <div className="my-3 grid gap-3 sm:grid-cols-2">
        <Field label={t('training.project')}>
          <Select
            ariaLabel={t('training.project')}
            value={String(project.id)}
            onChange={(v) => {
              writeActiveProject(Number(v))
              setParams({ project: v })
            }}
            options={projects.map((p) => ({ value: String(p.id), label: p.name }))}
          />
        </Field>
        <Field label={t('playground.page')}>
          <Select
            ariaLabel={t('playground.page')}
            value={page ? String(page.id) : ''}
            disabled={!pages?.length}
            onChange={(v) => setParams({ project: String(project.id), page: v })}
            options={[
              ...(!page ? [{ value: '', label: t('playground.pickPage') }] : []),
              ...(pages ?? []).map((p) => ({ value: String(p.id), label: pageLabel(p) })),
            ]}
          />
        </Field>
      </div>
      <Link to={`/projects/${project.id}`} className="btn mb-3 no-underline">
        {t('team.projectOverview')}
      </Link>
      {error != null && <ErrorNotice error={error} />}
      {!pages && !error && <SkeletonLines lines={4} label={t('common.loading')} />}
      {pages && !page && (
        <p className="p-3 text-[13px]">
          {t(requested ? 'team.pageUnavailable' : 'project.emptyTitle')}
        </p>
      )}
      {page && (
        <div className="grid items-start gap-3 lg:grid-cols-2">
          <Module tab={pageLabel(page)} quiet>
            <img
              src={`${API_BASE}/pages/${page.id}/preview`}
              alt={t('team.pagePreview', { name: pageLabel(page) })}
              className="w-full"
            />
          </Module>
          <Module tab={t('team.savedContent')} quiet>
            {!blocks && !error && <SkeletonLines lines={4} label={t('common.loading')} />}
            {blocks?.length === 0 && <p className="text-[13px]">{t('team.noBlocks')}</p>}
            <ol className="divide-y divide-[color:var(--color-rule)]">
              {blocks
                ?.slice()
                .sort((a, b) => (a.order_idx ?? 1e9) - (b.order_idx ?? 1e9))
                .map((block, i) => (
                  <li key={block.id} className="py-3">
                    <div className="mb-2 flex flex-wrap items-center gap-2">
                      <span className="font-semibold">
                        {i + 1} · {labelName(block.label)}
                      </span>
                      <Badge tone={block.confirmed ? 'ok' : 'warn'}>
                        {t(block.confirmed ? 'team.verified' : 'team.draft')}
                      </Badge>
                    </div>
                    {block.label === 'Table' ? (
                      <TablePreview block={block} />
                    ) : (
                      <p className="whitespace-pre-wrap text-[13px] leading-relaxed">
                        {block.content}
                      </p>
                    )}
                  </li>
                ))}
            </ol>
          </Module>
        </div>
      )}
    </div>
  )
}
