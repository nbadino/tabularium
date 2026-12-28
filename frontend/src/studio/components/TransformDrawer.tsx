/**
 * Slide-over page preprocessing drawer: quick 90/180/270° rotation, rectification method
 * selector (deskew, MonkeyOCRv2, four-corner perspective, manual mesh), interactive point
 * overlays, and side-by-side Original vs Proposal comparison.
 */
import { useEffect, useRef, useState } from 'react'
import {
  IconClose,
  IconPrefill,
  IconReset,
  IconRotate180,
  IconRotateCcw,
  IconRotateCw,
} from '../../app/icons'
import { ErrorNotice, WarnNotice } from '../../app/ui'
import { useI18n } from '../../i18n'
import { apiUrl } from '../../lib/endpoints'
import type {
  RotateAngle,
  TransformEngine,
  TransformMetadata,
  TransformState,
} from '../../lib/types'
import type { MeshGrid, NormPt } from '../usePageTransform'
import PointGeometryControls, { type GeometryPointItem } from './PointGeometryControls'

const ENGINES: TransformEngine[] = ['deskew', 'monkeyocr', 'perspective', 'mesh']
const CORNER_LABELS = ['TL', 'TR', 'BR', 'BL'] as const
const CORNER_LABEL_KEYS = {
  TL: 'annotate.transformCorner_TL',
  TR: 'annotate.transformCorner_TR',
  BR: 'annotate.transformCorner_BR',
  BL: 'annotate.transformCorner_BL',
} as const
const MESH_MARGIN = 0.02
const KEY_STEP_FINE = 0.01
const KEY_STEP_COARSE = 0.05

function clampCornerPoint(pt: NormPt): NormPt {
  return [Math.max(0, Math.min(1, pt[0])), Math.max(0, Math.min(1, pt[1]))]
}

function clampMeshPoint(meshGrid: MeshGrid, row: number, col: number, pt: NormPt): NormPt {
  const rows = meshGrid.length
  const cols = meshGrid[0]?.length ?? 0
  const minX = col > 0 ? meshGrid[row][col - 1][0] + MESH_MARGIN : 0
  const maxX = col < cols - 1 ? meshGrid[row][col + 1][0] - MESH_MARGIN : 1
  const minY = row > 0 ? meshGrid[row - 1][col][1] + MESH_MARGIN : 0
  const maxY = row < rows - 1 ? meshGrid[row + 1][col][1] - MESH_MARGIN : 1
  return [Math.max(minX, Math.min(maxX, pt[0])), Math.max(minY, Math.min(maxY, pt[1]))]
}

export interface TransformDrawerProps {
  pageLabel: string
  state: TransformState | null
  engine: TransformEngine
  onEngine: (engine: TransformEngine) => void
  corners: NormPt[]
  onCorners: (next: NormPt[]) => void
  meshGrid: MeshGrid
  onMeshGrid: (next: MeshGrid) => void
  onResetPoints: () => void
  busy: 'loading' | 'generating' | 'accepting' | 'rejecting' | 'rotating' | 'resetting' | null
  error: unknown
  onDismissError: () => void
  previewRev: number
  onGenerate: () => void
  onAccept: () => void
  onReject: () => void
  onRotate: (angle: RotateAngle) => void
  onReset: () => void
  onClose: () => void
}

function activeLabel(
  active: TransformMetadata | null,
  t: (k: string, p?: Record<string, string | number>) => string,
): string {
  if (!active) return t('annotate.transformActiveOriginal')
  const eng = active.actual_engine || active.engine || active.level
  if (eng === 'rotate') {
    const deg = active.cumulative_angle ?? active.angle ?? 0
    return t('annotate.transformEngine_rotate', { angle: deg })
  }
  if (eng === 'deskew' || eng === 'monkeyocr' || eng === 'perspective' || eng === 'mesh') {
    return t(`annotate.transformEngine_${eng}`)
  }
  return eng
}

function candidateBadge(
  candidate: TransformMetadata,
  t: (k: string, p?: Record<string, string | number>) => string,
): string {
  const eng = candidate.actual_engine || candidate.engine || candidate.level
  if (eng === 'deskew' && typeof candidate.angle === 'number') {
    const sign = candidate.angle > 0 ? '+' : ''
    return `${sign}${candidate.angle.toFixed(1)}° ${t('annotate.deskew').toLowerCase()}`
  }
  if (eng === 'deskew' || eng === 'monkeyocr' || eng === 'perspective' || eng === 'mesh') {
    return t(`annotate.transformEngine_${eng}`)
  }
  return eng
}

function withVersion(url: string | null | undefined, rev: number): string | null {
  if (!url) return null
  const resolved = apiUrl(url)
  const sep = resolved.includes('?') ? '&' : '?'
  return `${resolved}${sep}v=${rev}`
}

export default function TransformDrawer(p: TransformDrawerProps) {
  const { t } = useI18n()
  const isBusy = p.busy !== null
  const originalUrl = withVersion(p.state?.original_preview_url, p.previewRev)
  const candidateUrl = withVersion(p.state?.candidate_preview_url, p.previewRev)
  const showPoints = p.engine === 'perspective' || p.engine === 'mesh'
  const canReset = Boolean(p.state?.active || p.state?.candidate)
  const hasCandidate = Boolean(p.state?.candidate && candidateUrl)
  const hasFallbackWarning = Boolean(
    p.state?.candidate?.warnings?.includes('neural_fallback_deskew'),
  )

  const [selectedCorner, setSelectedCorner] = useState(0)
  const [selectedMesh, setSelectedMesh] = useState<{ row: number; col: number }>({ row: 0, col: 0 })
  const [announcement, setAnnouncement] = useState('')

  const cornerLabel = (idx: number) => t(CORNER_LABEL_KEYS[CORNER_LABELS[idx]])
  const meshLabel = (row: number, col: number) =>
    t('annotate.transformMeshVertex', { row: row + 1, col: col + 1 })

  const announcePoint = (label: string, pt: NormPt) => {
    setAnnouncement(
      t('annotate.transformAnnouncePointMoved', {
        label,
        x: Math.round(pt[0] * 100),
        y: Math.round(pt[1] * 100),
      }),
    )
  }

  const updateCorner = (index: number, nextPt: NormPt, shouldAnnounce = true) => {
    const clamped = clampCornerPoint(nextPt)
    p.onCorners(p.corners.map((c, idx) => (idx === index ? clamped : c)))
    if (shouldAnnounce) announcePoint(cornerLabel(index), clamped)
  }

  const updateMeshVertex = (row: number, col: number, nextPt: NormPt, shouldAnnounce = true) => {
    const clamped = clampMeshPoint(p.meshGrid, row, col, nextPt)
    p.onMeshGrid(
      p.meshGrid.map((r, ri) =>
        ri === row ? r.map((cell, ci) => (ci === col ? clamped : cell)) : r,
      ),
    )
    if (shouldAnnounce) announcePoint(meshLabel(row, col), clamped)
  }

  const handleResetPoints = () => {
    p.onResetPoints()
    setAnnouncement(t('annotate.transformAnnouncePointsReset'))
  }

  const pointItems: GeometryPointItem[] =
    p.engine === 'perspective'
      ? p.corners.map(([x, y], idx) => ({
          id: `corner-${idx}`,
          label: cornerLabel(idx),
          x,
          y,
        }))
      : p.engine === 'mesh'
        ? p.meshGrid.flatMap((row, ri) =>
            row.map(([x, y], ci) => ({
              id: `mesh-${ri}-${ci}`,
              label: meshLabel(ri, ci),
              x,
              y,
            })),
          )
        : []

  const selectedPointId =
    p.engine === 'perspective'
      ? `corner-${selectedCorner}`
      : `mesh-${selectedMesh.row}-${selectedMesh.col}`

  const handleSelectPointId = (id: string) => {
    if (id.startsWith('corner-')) {
      const idx = Number(id.slice('corner-'.length))
      if (Number.isInteger(idx) && idx >= 0 && idx < p.corners.length) setSelectedCorner(idx)
      return
    }
    if (id.startsWith('mesh-')) {
      const [rowStr, colStr] = id.slice('mesh-'.length).split('-')
      const row = Number(rowStr)
      const col = Number(colStr)
      if (
        Number.isInteger(row) &&
        Number.isInteger(col) &&
        row >= 0 &&
        row < p.meshGrid.length &&
        col >= 0 &&
        col < (p.meshGrid[row]?.length ?? 0)
      ) {
        setSelectedMesh({ row, col })
      }
    }
  }

  const handleSetPointById = (id: string, nextPt: NormPt) => {
    if (id.startsWith('corner-')) {
      const idx = Number(id.slice('corner-'.length))
      if (Number.isInteger(idx) && idx >= 0 && idx < p.corners.length) {
        updateCorner(idx, nextPt, true)
      }
      return
    }
    if (id.startsWith('mesh-')) {
      const [rowStr, colStr] = id.slice('mesh-'.length).split('-')
      const row = Number(rowStr)
      const col = Number(colStr)
      if (
        Number.isInteger(row) &&
        Number.isInteger(col) &&
        row >= 0 &&
        row < p.meshGrid.length &&
        col >= 0 &&
        col < (p.meshGrid[row]?.length ?? 0)
      ) {
        updateMeshVertex(row, col, nextPt, true)
      }
    }
  }

  const handleNudgePointById = (id: string, dx: number, dy: number) => {
    if (id.startsWith('corner-')) {
      const idx = Number(id.slice('corner-'.length))
      const current = p.corners[idx]
      if (current) updateCorner(idx, [current[0] + dx, current[1] + dy], true)
      return
    }
    if (id.startsWith('mesh-')) {
      const [rowStr, colStr] = id.slice('mesh-'.length).split('-')
      const row = Number(rowStr)
      const col = Number(colStr)
      const current = p.meshGrid[row]?.[col]
      if (current) updateMeshVertex(row, col, [current[0] + dx, current[1] + dy], true)
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isBusy) p.onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [isBusy, p.onClose])

  return (
    <aside
      role="dialog"
      aria-label={t('annotate.transformTitle')}
      className="absolute inset-y-0 right-0 z-30 flex w-full max-w-[960px] flex-col border-l border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)] shadow-[-6px_0_24px_rgba(17,17,17,0.12)] lg:w-[62%] lg:min-w-[680px]"
    >
      {/* Header */}
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[color:var(--color-rule)] px-4 py-2.5">
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <h2 className="text-[14px] font-semibold tracking-[-0.01em] text-[color:var(--color-ink)]">
            {t('annotate.transformTitle')}
          </h2>
          <span className="rounded border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-0.5 text-[11px] font-medium text-[color:var(--color-ink-2)]">
            {t('annotate.transformActive', { engine: activeLabel(p.state?.active ?? null, t) })}
          </span>
        </div>
        <button
          type="button"
          onClick={p.onClose}
          disabled={isBusy}
          aria-label={t('common.close')}
          title={t('common.close')}
          className="btn btn-sm"
        >
          <IconClose size={13} />
          <span>{t('common.close')}</span>
        </button>
      </header>

      {/* Controls Bar */}
      <div className="flex shrink-0 flex-col gap-2 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-4 py-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2.5">
          {/* Quick rotate group */}
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-medium text-[color:var(--color-ink-2)]">
              {t('annotate.rotateQuick')}
            </span>
            <div
              role="group"
              aria-label={t('annotate.rotateQuick')}
              className="flex overflow-hidden rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
            >
              <button
                type="button"
                disabled={isBusy}
                onClick={() => p.onRotate(270)}
                className="btn btn-sm rounded-none border-0 border-r border-[color:var(--color-rule)]"
                title={t('annotate.rotate90Ccw')}
              >
                <IconRotateCcw size={12} />
                <span>{t('annotate.rotate90Ccw')}</span>
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => p.onRotate(90)}
                className="btn btn-sm rounded-none border-0 border-r border-[color:var(--color-rule)]"
                title={t('annotate.rotate90Cw')}
              >
                <IconRotateCw size={12} />
                <span>{t('annotate.rotate90Cw')}</span>
              </button>
              <button
                type="button"
                disabled={isBusy}
                onClick={() => p.onRotate(180)}
                className="btn btn-sm rounded-none border-0"
                title={t('annotate.rotate180')}
              >
                <IconRotate180 size={12} />
                <span>{t('annotate.rotate180')}</span>
              </button>
            </div>
          </div>

          {/* Method selector + Generate proposal */}
          <div className="flex flex-wrap items-center gap-2">
            <div
              role="group"
              aria-label={t('annotate.transformEngine')}
              className="flex overflow-hidden rounded-md border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]"
            >
              {ENGINES.map((eng) => {
                const info = p.state?.engines?.[eng]
                const unavailable = info?.available === false
                const selected = p.engine === eng
                return (
                  <button
                    key={eng}
                    type="button"
                    disabled={isBusy || unavailable}
                    aria-pressed={selected}
                    title={
                      unavailable
                        ? info?.reason || t('annotate.transformUnavailable')
                        : t(`annotate.transformEngine_${eng}Hint`)
                    }
                    onClick={() => p.onEngine(eng)}
                    className={`btn btn-sm rounded-none border-0 border-r border-[color:var(--color-rule)] last:border-r-0 ${
                      selected
                        ? 'bg-[color:var(--color-sig-plate)] text-white hover:bg-[color:var(--color-sig-hover)]'
                        : ''
                    }`}
                  >
                    {t(`annotate.transformEngine_${eng}`)}
                  </button>
                )
              })}
            </div>
            <button
              type="button"
              disabled={isBusy || p.state?.engines?.[p.engine]?.available === false}
              onClick={p.onGenerate}
              className="btn btn-sm"
            >
              <IconPrefill size={12} />
              <span>
                {p.busy === 'generating'
                  ? t('annotate.transformGenerating')
                  : t('annotate.transformGenerate')}
              </span>
            </button>
          </div>
        </div>

        {/* Engine hint & reset points */}
        <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[color:var(--color-ink-2)]">
          <span>{t(`annotate.transformEngine_${p.engine}Hint`)}</span>
          {showPoints && (
            <button
              type="button"
              disabled={isBusy}
              onClick={handleResetPoints}
              className="btn btn-sm"
            >
              {t('annotate.transformResetPoints')}
            </button>
          )}
        </div>

        {/* Single-pointer & numeric point coordinate controls */}
        {showPoints && pointItems.length > 0 && (
          <PointGeometryControls
            points={pointItems}
            selectedId={selectedPointId}
            onSelectPoint={handleSelectPointId}
            onNudgePoint={handleNudgePointById}
            onSetPoint={handleSetPointById}
            disabled={isBusy}
          />
        )}
      </div>

      {/* Errors / warnings */}
      {p.error != null && (
        <div className="shrink-0 border-b border-[color:var(--color-rule)] px-4 py-2">
          <ErrorNotice error={p.error} onDismiss={p.onDismissError} />
        </div>
      )}
      {hasFallbackWarning && (
        <div className="shrink-0 border-b border-[color:var(--color-rule)] px-4 py-2">
          <WarnNotice title={t('annotate.transformEngine_monkeyocr')}>
            {t('annotate.transformFallbackDeskew')}
          </WarnNotice>
        </div>
      )}

      {/* Side-by-side Original vs Proposal comparison */}
      <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-auto bg-[color:var(--color-table)] p-4 md:grid-cols-2">
        {/* Left frame: Original (+ optional interactive overlay) */}
        <div className="flex min-h-0 flex-col">
          <div className="mb-1.5 flex items-center justify-between px-0.5 text-[12px]">
            <span className="font-semibold text-[color:var(--color-ink)]">
              {showPoints ? t('annotate.transformMovePoints') : t('annotate.transformOriginal')}
            </span>
            <span className="mono text-[11px] text-[color:var(--color-ink-2)]">{p.pageLabel}</span>
          </div>
          <div className="relative flex min-h-[240px] flex-1 items-center justify-center overflow-hidden border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] p-3">
            {p.busy === 'loading' && !originalUrl ? (
              <span className="text-[12px] text-[color:var(--color-ink-2)]">
                {t('common.loading')}
              </span>
            ) : originalUrl ? (
              <InteractiveScanFrame
                imageUrl={originalUrl}
                alt={t('annotate.transformOriginalAlt')}
                mode={
                  p.engine === 'perspective' ? 'perspective' : p.engine === 'mesh' ? 'mesh' : 'none'
                }
                corners={p.corners}
                meshGrid={p.meshGrid}
                selectedCorner={selectedCorner}
                onSelectCorner={setSelectedCorner}
                selectedMesh={selectedMesh}
                onSelectMesh={setSelectedMesh}
                onUpdateCorner={updateCorner}
                onUpdateMeshVertex={updateMeshVertex}
                onAnnouncePoint={announcePoint}
                cornerLabel={cornerLabel}
                meshLabel={meshLabel}
                disabled={isBusy}
              />
            ) : null}
          </div>
        </div>

        {/* Right frame: Proposal */}
        <div className="flex min-h-0 flex-col">
          <div className="mb-1.5 flex items-center justify-between px-0.5 text-[12px]">
            <span className="font-semibold text-[color:var(--color-ink)]">
              {t('annotate.transformCandidate')}
            </span>
            {p.state?.candidate && (
              <span className="mono rounded border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-1.5 py-0.5 text-[11px] text-[color:var(--color-sig-text)]">
                {candidateBadge(p.state.candidate, t)}
              </span>
            )}
          </div>
          <div className="relative flex min-h-[240px] flex-1 items-center justify-center overflow-hidden border border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)] p-3">
            {p.busy === 'generating' || p.busy === 'rotating' ? (
              <span className="text-[12px] text-[color:var(--color-ink-2)]" role="status">
                {p.busy === 'rotating'
                  ? t('annotate.rotateBusy')
                  : t('annotate.transformGenerating')}
              </span>
            ) : hasCandidate && candidateUrl ? (
              <div className="relative inline-flex max-h-full max-w-full border border-[color:var(--color-rule-strong)] bg-white shadow-sm">
                <img
                  src={candidateUrl}
                  alt={t('annotate.transformCandidateAlt')}
                  className="block max-h-[calc(100vh-290px)] max-w-full select-none object-contain"
                  draggable={false}
                />
              </div>
            ) : (
              <p className="max-w-[28ch] text-center text-[12px] text-[color:var(--color-ink-2)]">
                {t('annotate.transformEmptyProposal')}
              </p>
            )}
          </div>
        </div>
      </div>

      {/* Footer */}
      <footer className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-4 py-2.5">
        <button
          type="button"
          disabled={isBusy || !canReset}
          onClick={p.onReset}
          title={t('annotate.resetTitle')}
          className="btn"
        >
          <IconReset size={12} />
          <span>{p.busy === 'resetting' ? t('annotate.resetBusy') : t('annotate.reset')}</span>
        </button>
        <div className="flex items-center gap-2">
          <button
            type="button"
            disabled={isBusy || !hasCandidate}
            onClick={p.onReject}
            className="btn"
          >
            {t('annotate.transformReject')}
          </button>
          <button
            type="button"
            disabled={isBusy || !hasCandidate}
            onClick={p.onAccept}
            className="btn btn-primary"
          >
            {t('annotate.transformAccept')}
          </button>
        </div>
      </footer>

      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>
    </aside>
  )
}

/** Original preview with optional draggable and keyboard-operable four-corner or manual mesh SVG overlay. */
function InteractiveScanFrame({
  imageUrl,
  alt,
  mode,
  corners,
  meshGrid,
  selectedCorner,
  onSelectCorner,
  selectedMesh,
  onSelectMesh,
  onUpdateCorner,
  onUpdateMeshVertex,
  onAnnouncePoint,
  cornerLabel,
  meshLabel,
  disabled,
}: {
  imageUrl: string
  alt: string
  mode: 'none' | 'perspective' | 'mesh'
  corners: NormPt[]
  meshGrid: MeshGrid
  selectedCorner: number
  onSelectCorner: (index: number) => void
  selectedMesh: { row: number; col: number }
  onSelectMesh: (cell: { row: number; col: number }) => void
  onUpdateCorner: (index: number, nextPt: NormPt, shouldAnnounce?: boolean) => void
  onUpdateMeshVertex: (row: number, col: number, nextPt: NormPt, shouldAnnounce?: boolean) => void
  onAnnouncePoint: (label: string, pt: NormPt) => void
  cornerLabel: (idx: number) => string
  meshLabel: (row: number, col: number) => string
  disabled: boolean
}) {
  const { t } = useI18n()
  const frameRef = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState<
    { kind: 'corner'; index: number } | { kind: 'mesh'; row: number; col: number } | null
  >(null)

  const pointFromEvent = (e: React.PointerEvent): NormPt | null => {
    const rect = frameRef.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0 || rect.height <= 0) return null
    const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width))
    const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height))
    return [x, y]
  }

  const handlePointerMove = (e: React.PointerEvent) => {
    if (!dragging || disabled) return
    const pt = pointFromEvent(e)
    if (!pt) return
    if (dragging.kind === 'corner') {
      onUpdateCorner(dragging.index, pt, false)
      return
    }
    onUpdateMeshVertex(dragging.row, dragging.col, pt, false)
  }

  const endDrag = () => {
    if (dragging) {
      if (dragging.kind === 'corner') {
        const pt = corners[dragging.index]
        if (pt) onAnnouncePoint(cornerLabel(dragging.index), pt)
      } else {
        const pt = meshGrid[dragging.row]?.[dragging.col]
        if (pt) onAnnouncePoint(meshLabel(dragging.row, dragging.col), pt)
      }
    }
    setDragging(null)
  }

  const handleKeyDelta = (e: React.KeyboardEvent): [number, number] | null => {
    const step = e.shiftKey ? KEY_STEP_COARSE : KEY_STEP_FINE
    if (e.key === 'ArrowLeft') return [-step, 0]
    if (e.key === 'ArrowRight') return [step, 0]
    if (e.key === 'ArrowUp') return [0, -step]
    if (e.key === 'ArrowDown') return [0, step]
    return null
  }

  const handleButtonClass =
    'group absolute flex h-6 w-6 min-h-[24px] min-w-[24px] -translate-x-1/2 -translate-y-1/2 cursor-grab items-center justify-center rounded-full border-0 bg-transparent p-0 active:cursor-grabbing focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-sig)] focus-visible:ring-2 focus-visible:ring-[color:var(--color-sheet)]'

  return (
    <div
      ref={frameRef}
      className="relative inline-flex max-h-full max-w-full border border-[color:var(--color-rule-strong)] bg-white shadow-sm"
      onPointerMove={handlePointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      <img
        src={imageUrl}
        alt={alt}
        className="block max-h-[calc(100vh-290px)] max-w-full select-none object-contain"
        draggable={false}
      />
      {mode === 'perspective' && corners.length === 4 && (
        <div className="absolute inset-0 touch-none" aria-label="Four-corner perspective handles">
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 h-full w-full"
          >
            <polygon
              points={corners.map(([x, y]) => `${x * 100},${y * 100}`).join(' ')}
              fill="rgba(163, 0, 14, 0.08)"
              stroke="var(--color-sig)"
              strokeWidth="1.5"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          {corners.map(([x, y], idx) => {
            const labelBelow = y < 0.14
            const label = cornerLabel(idx)
            const isSelected = selectedCorner === idx
            return (
              <button
                key={CORNER_LABELS[idx]}
                type="button"
                disabled={disabled}
                data-testid={`corner-handle-${CORNER_LABELS[idx]}`}
                aria-label={t('annotate.transformHandleAria', {
                  label,
                  x: Math.round(x * 100),
                  y: Math.round(y * 100),
                })}
                onFocus={() => onSelectCorner(idx)}
                onClick={() => onSelectCorner(idx)}
                onPointerDown={(e) => {
                  if (disabled) return
                  onSelectCorner(idx)
                  e.currentTarget.setPointerCapture?.(e.pointerId)
                  setDragging({ kind: 'corner', index: idx })
                }}
                onKeyDown={(e) => {
                  if (disabled) return
                  const delta = handleKeyDelta(e)
                  if (!delta) return
                  e.preventDefault()
                  onSelectCorner(idx)
                  onUpdateCorner(idx, [x + delta[0], y + delta[1]], true)
                }}
                style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
                className={handleButtonClass}
              >
                <span
                  aria-hidden="true"
                  className={`block h-3.5 w-3.5 rounded-full border-2 border-white bg-[color:var(--color-sig)] shadow-sm ${
                    isSelected ? 'ring-2 ring-[color:var(--color-sig)]/50' : ''
                  }`}
                />
                <span
                  aria-hidden="true"
                  className={`mono pointer-events-none absolute left-1/2 -translate-x-1/2 rounded bg-[color:var(--color-sheet)]/90 px-1 text-2xs font-semibold leading-tight text-[color:var(--color-sig-text)] shadow-xs ${
                    labelBelow ? 'top-6' : '-top-4'
                  }`}
                >
                  {CORNER_LABELS[idx]}
                </span>
              </button>
            )
          })}
        </div>
      )}
      {mode === 'mesh' && meshGrid.length >= 2 && (
        <div className="absolute inset-0 touch-none" aria-label="Manual mesh grid handles">
          <svg
            aria-hidden="true"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="pointer-events-none absolute inset-0 h-full w-full"
          >
            {/* Horizontal grid lines */}
            {meshGrid.map((row, ri) => (
              <polyline
                key={`row-${ri}`}
                points={row.map(([x, y]) => `${x * 100},${y * 100}`).join(' ')}
                fill="none"
                stroke="var(--color-sig)"
                strokeWidth="1.25"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {/* Vertical grid lines */}
            {meshGrid[0].map((_, ci) => (
              <polyline
                key={`col-${ci}`}
                points={meshGrid.map((row) => `${row[ci][0] * 100},${row[ci][1] * 100}`).join(' ')}
                fill="none"
                stroke="var(--color-sig)"
                strokeWidth="1.25"
                vectorEffect="non-scaling-stroke"
              />
            ))}
          </svg>
          {/* Draggable & keyboard-operable grid vertices */}
          {meshGrid.map((row, ri) =>
            row.map(([x, y], ci) => {
              const label = meshLabel(ri, ci)
              const isSelected = selectedMesh.row === ri && selectedMesh.col === ci
              return (
                <button
                  key={`pt-${ri}-${ci}`}
                  type="button"
                  disabled={disabled}
                  data-testid={`mesh-handle-${ri}-${ci}`}
                  aria-label={t('annotate.transformHandleAria', {
                    label,
                    x: Math.round(x * 100),
                    y: Math.round(y * 100),
                  })}
                  style={{ left: `${x * 100}%`, top: `${y * 100}%` }}
                  onFocus={() => onSelectMesh({ row: ri, col: ci })}
                  onClick={() => onSelectMesh({ row: ri, col: ci })}
                  onPointerDown={(e) => {
                    if (disabled) return
                    onSelectMesh({ row: ri, col: ci })
                    e.currentTarget.setPointerCapture?.(e.pointerId)
                    setDragging({ kind: 'mesh', row: ri, col: ci })
                  }}
                  onKeyDown={(e) => {
                    if (disabled) return
                    const delta = handleKeyDelta(e)
                    if (!delta) return
                    e.preventDefault()
                    onSelectMesh({ row: ri, col: ci })
                    onUpdateMeshVertex(ri, ci, [x + delta[0], y + delta[1]], true)
                  }}
                  className={handleButtonClass}
                >
                  <span
                    aria-hidden="true"
                    className={`block h-3 w-3 rounded-full border-2 border-white bg-[color:var(--color-sig)] shadow-sm ${
                      isSelected ? 'ring-2 ring-[color:var(--color-sig)]/50' : ''
                    }`}
                  />
                </button>
              )
            }),
          )}
        </div>
      )}
    </div>
  )
}
