import type Konva from 'konva'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { Arrow, Circle, Group, Label, Line, Rect, Tag, Text, Transformer } from 'react-konva'
import { labelName } from '../../i18n/labelName'
import { bboxPoints, type Pt } from '../../lib/coords'
import { clamp, polygonEdgeMidpoints, type Size } from '../canvasGeometry'
import type { DisplayBlock, Tool } from '../types'

/** Minimum CSS pixel hit target for polygon canvas handles (WCAG 2.2 SC 2.5.8). */
export const MIN_HANDLE_HIT_PX = 24

/**
 * Barely hinted fill: on the scan the print under the box must stay legible. The outline,
 * instead, is solid.
 */
const FILL_ALPHA = '14' // ~8%
const DRAFT_FILL_ALPHA = '0d' // ~5%
const tint = (hex: string, alpha: string) => (/^#[0-9a-f]{6}$/i.test(hex) ? hex + alpha : hex)

/**
 * The signal lives in `index.css`: Konva draws on a canvas and does not read CSS variables, so
 * they are read once here.
 */
function cssColor(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback
}

interface BlockLayerProps {
  blocks: DisplayBlock[]
  selectedId: string | null
  selectedIds?: string[]
  tool: Tool
  viewportK: number
  showFlow: boolean
  visible?: boolean
  opacity?: number
  imageNatural?: Size
  activeVertexIndex?: number | null
  colorFor: (label: string) => string
  onSelect: (id: string | null, opts?: { toggle?: boolean; range?: boolean }) => void
  onDragStart: (id: string) => void
  onDragMove: (id: string) => void
  onDragEnd: (id: string, kind: 'rect' | 'polygon') => void
  onRectTransformEnd: (id: string) => void
  onLineTransformEnd: (id: string) => void
  onSelectVertex?: (index: number | null) => void
  onMoveVertex?: (id: string, index: number, pt: Pt) => void
  onInsertVertex?: (id: string, edgeIndex: number) => void
  onDeleteVertex?: (id: string, index: number) => void
}

const BlockLayer = memo(function BlockLayer({
  blocks,
  selectedId,
  selectedIds,
  tool,
  viewportK,
  showFlow,
  visible = true,
  opacity = 1,
  imageNatural,
  activeVertexIndex = null,
  colorFor,
  onSelect,
  onDragStart,
  onDragMove,
  onDragEnd,
  onRectTransformEnd,
  onLineTransformEnd,
  onSelectVertex,
  onMoveVertex,
  onInsertVertex,
  onDeleteVertex,
}: BlockLayerProps) {
  const trRef = useRef<Konva.Transformer>(null)
  const nodeRefs = useRef<Record<string, Konva.Node>>({})
  const handlesGroupRef = useRef<Konva.Group>(null)
  const [draggingVertex, setDraggingVertex] = useState<{
    blockId: string
    index: number
    pt: Pt
  } | null>(null)

  const effectiveSelectedIds = useMemo(
    () => (selectedIds && selectedIds.length > 0 ? selectedIds : selectedId ? [selectedId] : []),
    [selectedId, selectedIds],
  )
  const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds])

  const singleSelectedBlock = useMemo(() => {
    if (!visible || tool !== 'select' || effectiveSelectedIds.length !== 1) return null
    return blocks.find((b) => b.id === effectiveSelectedIds[0]) ?? null
  }, [blocks, effectiveSelectedIds, tool, visible])

  const editingPolygon =
    singleSelectedBlock &&
    singleSelectedBlock.kind === 'polygon' &&
    singleSelectedBlock.points.length >= 3
      ? singleSelectedBlock
      : null

  const sw = 2 / viewportK
  const sig = useMemo(() => cssColor('--color-sig', '#a3000e'), [])
  const sigPlate = useMemo(() => cssColor('--color-sig-plate', '#a3000e'), [])

  // Attach bounding-box Transformer only to a single selected rectangle; polygons use direct vertex handles.
  useEffect(() => {
    const tr = trRef.current
    if (!tr) return
    if (!singleSelectedBlock || singleSelectedBlock.kind === 'polygon') {
      tr.nodes([])
      tr.getLayer()?.batchDraw()
      return
    }
    const node = nodeRefs.current[singleSelectedBlock.id]
    if (!node) {
      tr.nodes([])
      tr.getLayer()?.batchDraw()
      return
    }
    ;(
      tr as unknown as { transformPointFun?: (x: number, y: number) => { x: number; y: number } }
    ).transformPointFun = undefined
    tr.nodes([node])
    tr.getLayer()?.batchDraw()
  }, [singleSelectedBlock])

  if (!visible) return null

  const orderedBlocks = blocks
    .filter((b) => b.orderIdx != null)
    .sort((a, b) => (a.orderIdx ?? 0) - (b.orderIdx ?? 0))

  const editingPoints = editingPolygon
    ? draggingVertex && draggingVertex.blockId === editingPolygon.id
      ? editingPolygon.points.map((p, idx) =>
          idx === draggingVertex.index ? draggingVertex.pt : p,
        )
      : editingPolygon.points
    : null
  const editingMidpoints = editingPoints ? polygonEdgeMidpoints(editingPoints) : []

  const vertexSize = 12 / viewportK
  const activeVertexSize = 14 / viewportK
  const vertexStrokeWidth = 1.5 / viewportK
  const hitTargetSize = MIN_HANDLE_HIT_PX / viewportK
  const midRadius = 7 / viewportK
  const midHitRadius = hitTargetSize / 2
  const midPlusHalf = 3 / viewportK
  const midStrokeWidth = 1.2 / viewportK

  return (
    <>
      {blocks.map((b) => {
        const color = colorFor(b.label) || '#64748b'
        const selected = selectedSet.has(b.id)
        // A box proposed by the prefill and not verified yet must not look like an annotation: it
        // stays dashed and lighter until someone confirms it, even when it is not selected.
        const draft = Boolean(b.prefill) && !b.confirmed
        const dash = selected
          ? [6 / viewportK, 4 / viewportK]
          : draft
            ? [3 / viewportK, 3 / viewportK]
            : undefined
        if (b.kind === 'rect') {
          const bb = bboxPoints(b.points)
          return (
            <Rect
              key={b.id}
              id={b.id}
              ref={(el) => {
                nodeRefs.current[b.id] = el as Konva.Node
              }}
              x={bb.x}
              y={bb.y}
              width={Math.max(bb.w, 1)}
              height={Math.max(bb.h, 1)}
              fill={tint(color, draft ? DRAFT_FILL_ALPHA : FILL_ALPHA)}
              stroke={selected ? sig : color}
              strokeWidth={selected ? sw * 1.8 : sw}
              dash={dash}
              opacity={opacity}
              draggable={tool === 'select'}
              hitStrokeWidth={Math.max(8 / viewportK, sw)}
              onMouseEnter={(e) => {
                if (tool === 'select') e.target.getStage()!.container().style.cursor = 'move'
              }}
              onMouseLeave={(e) => {
                if (tool === 'select') e.target.getStage()!.container().style.cursor = ''
              }}
              onClick={(e) => {
                if (tool === 'split') return
                e.cancelBubble = true
                onSelect(b.id, {
                  toggle: Boolean(e.evt.ctrlKey || e.evt.metaKey),
                  range: Boolean(e.evt.shiftKey),
                })
              }}
              onTap={(e) => {
                if (tool === 'split') return
                e.cancelBubble = true
                onSelect(b.id)
              }}
              onDragStart={(e) => {
                e.target.opacity(opacity * 0.5)
                e.target.getStage()!.container().style.cursor = 'grabbing'
                onDragStart(b.id)
              }}
              onDragMove={() => onDragMove(b.id)}
              onDragEnd={(e) => {
                e.target.opacity(opacity)
                e.target.getStage()!.container().style.cursor = ''
                onDragEnd(b.id, 'rect')
              }}
              onTransformEnd={() => onRectTransformEnd(b.id)}
              perfectDrawEnabled={false}
            />
          )
        }
        const livePoints = editingPolygon?.id === b.id && editingPoints ? editingPoints : b.points
        return (
          <Line
            key={b.id}
            id={b.id}
            ref={(el) => {
              nodeRefs.current[b.id] = el as Konva.Node
            }}
            points={livePoints.flatMap((p) => [p.x, p.y])}
            closed
            fill={tint(color, draft ? DRAFT_FILL_ALPHA : FILL_ALPHA)}
            stroke={selected ? sig : color}
            strokeWidth={selected ? sw * 1.8 : sw}
            dash={dash}
            opacity={opacity}
            draggable={tool === 'select'}
            hitStrokeWidth={Math.max(8 / viewportK, sw)}
            onMouseEnter={(e) => {
              if (tool === 'select') e.target.getStage()!.container().style.cursor = 'move'
            }}
            onMouseLeave={(e) => {
              if (tool === 'select') e.target.getStage()!.container().style.cursor = ''
            }}
            onClick={(e) => {
              if (tool === 'split') return
              e.cancelBubble = true
              onSelect(b.id, {
                toggle: Boolean(e.evt.ctrlKey || e.evt.metaKey),
                range: Boolean(e.evt.shiftKey),
              })
            }}
            onTap={(e) => {
              if (tool === 'split') return
              e.cancelBubble = true
              onSelect(b.id)
            }}
            onDragStart={(e) => {
              e.target.opacity(opacity * 0.5)
              e.target.getStage()!.container().style.cursor = 'grabbing'
              onDragStart(b.id)
            }}
            onDragMove={(e) => {
              onDragMove(b.id)
              if (editingPolygon?.id === b.id && handlesGroupRef.current) {
                handlesGroupRef.current.position({ x: e.target.x(), y: e.target.y() })
              }
            }}
            onDragEnd={(e) => {
              e.target.opacity(opacity)
              e.target.getStage()!.container().style.cursor = ''
              if (editingPolygon?.id === b.id && handlesGroupRef.current) {
                handlesGroupRef.current.position({ x: 0, y: 0 })
              }
              onDragEnd(b.id, 'polygon')
            }}
            onTransformEnd={() => onLineTransformEnd(b.id)}
          />
        )
      })}

      {/* The class's name on every box: the colours are inks of the same family and alone are not
          enough to tell them apart (DESIGN.md: no state is entrusted to colour alone). */}
      {blocks.map((b) => {
        const livePoints = editingPolygon?.id === b.id && editingPoints ? editingPoints : b.points
        const bb = bboxPoints(livePoints)
        const selected = selectedSet.has(b.id)
        const size = 11 / viewportK
        return (
          <Label
            key={`tag-${b.id}`}
            id={`tag-${b.id}`}
            x={bb.x}
            y={bb.y - size - 4 / viewportK}
            opacity={opacity}
            listening={false}
          >
            <Tag
              fill={selected ? sigPlate : colorFor(b.label) || '#64748b'}
              cornerRadius={3 / viewportK}
            />
            <Text
              text={labelName(b.label)}
              fontSize={size}
              fontStyle="bold"
              padding={2 / viewportK}
              fill="#ffffff"
            />
          </Label>
        )
      })}

      {/* Direct vertex and edge midpoint handles for a single selected polygon */}
      {editingPolygon && editingPoints && (
        <Group ref={handlesGroupRef} name="polygon-vertex-handles">
          {editingMidpoints.map((mid, edgeIdx) => (
            <Group
              key={`mid-${editingPolygon.id}-${edgeIdx}`}
              name={`polygon-midpoint-${edgeIdx}`}
              x={mid.x}
              y={mid.y}
              onMouseEnter={(e) => {
                const stage = e.target.getStage()
                if (stage) stage.container().style.cursor = 'copy'
              }}
              onMouseLeave={(e) => {
                const stage = e.target.getStage()
                if (stage) stage.container().style.cursor = ''
              }}
              onMouseDown={(e) => {
                e.cancelBubble = true
              }}
              onClick={(e) => {
                e.cancelBubble = true
                onInsertVertex?.(editingPolygon.id, edgeIdx)
              }}
              onTap={(e) => {
                e.cancelBubble = true
                onInsertVertex?.(editingPolygon.id, edgeIdx)
              }}
            >
              <Circle name={`midpoint-hit-${edgeIdx}`} radius={midHitRadius} fill="transparent" />
              <Circle
                radius={midRadius}
                fill="#ffffff"
                stroke={sig}
                strokeWidth={midStrokeWidth}
                listening={false}
                opacity={opacity}
              />
              <Line
                points={[-midPlusHalf, 0, midPlusHalf, 0]}
                stroke={sig}
                strokeWidth={midStrokeWidth}
                listening={false}
              />
              <Line
                points={[0, -midPlusHalf, 0, midPlusHalf]}
                stroke={sig}
                strokeWidth={midStrokeWidth}
                listening={false}
              />
            </Group>
          ))}
          {editingPoints.map((pt, idx) => {
            const isActive = activeVertexIndex === idx
            const size = isActive ? activeVertexSize : vertexSize
            const half = size / 2
            const clampVertex = (node: Konva.Node): Pt => {
              const rawX = node.x()
              const rawY = node.y()
              const next =
                imageNatural && imageNatural.w > 0 && imageNatural.h > 0
                  ? { x: clamp(rawX, 0, imageNatural.w), y: clamp(rawY, 0, imageNatural.h) }
                  : { x: rawX, y: rawY }
              node.position(next)
              return next
            }
            return (
              <Rect
                key={`vertex-${editingPolygon.id}-${idx}`}
                name={`polygon-vertex-${idx}`}
                x={pt.x}
                y={pt.y}
                width={size}
                height={size}
                offsetX={half}
                offsetY={half}
                fill={isActive ? sig : '#ffffff'}
                stroke={isActive ? '#ffffff' : '#1c1c18'}
                strokeWidth={vertexStrokeWidth}
                hitStrokeWidth={0}
                hitFunc={(ctx, shape) => {
                  const pad = Math.max(0, (hitTargetSize - size) / 2)
                  ctx.beginPath()
                  ctx.rect(-pad, -pad, size + pad * 2, size + pad * 2)
                  ctx.closePath()
                  ctx.fillStrokeShape(shape)
                }}
                opacity={opacity}
                draggable
                onMouseEnter={(e) => {
                  const stage = e.target.getStage()
                  if (stage) stage.container().style.cursor = 'grab'
                }}
                onMouseLeave={(e) => {
                  const stage = e.target.getStage()
                  if (stage) stage.container().style.cursor = ''
                }}
                onMouseDown={(e) => {
                  e.cancelBubble = true
                }}
                onClick={(e) => {
                  e.cancelBubble = true
                  onSelectVertex?.(idx)
                }}
                onTap={(e) => {
                  e.cancelBubble = true
                  onSelectVertex?.(idx)
                }}
                onDblClick={(e) => {
                  e.cancelBubble = true
                  onDeleteVertex?.(editingPolygon.id, idx)
                }}
                onContextMenu={(e) => {
                  e.evt.preventDefault()
                  e.cancelBubble = true
                  onDeleteVertex?.(editingPolygon.id, idx)
                }}
                onDragStart={(e) => {
                  e.cancelBubble = true
                  const stage = e.target.getStage()
                  if (stage) stage.container().style.cursor = 'grabbing'
                  onSelectVertex?.(idx)
                }}
                onDragMove={(e) => {
                  e.cancelBubble = true
                  const clamped = clampVertex(e.target)
                  setDraggingVertex({ blockId: editingPolygon.id, index: idx, pt: clamped })
                }}
                onDragEnd={(e) => {
                  e.cancelBubble = true
                  const stage = e.target.getStage()
                  if (stage) stage.container().style.cursor = ''
                  const clamped = clampVertex(e.target)
                  setDraggingVertex(null)
                  onMoveVertex?.(editingPolygon.id, idx, clamped)
                }}
              />
            )
          })}
        </Group>
      )}

      {/* frecce flusso lettura */}
      {showFlow &&
        orderedBlocks.slice(0, -1).map((b, i) => {
          const next = orderedBlocks[i + 1]
          const bb1 = bboxPoints(b.points)
          const bb2 = bboxPoints(next.points)
          return (
            <Arrow
              key={`flow-${b.id}`}
              points={[bb1.x + bb1.w / 2, bb1.y + bb1.h / 2, bb2.x + bb2.w / 2, bb2.y + bb2.h / 2]}
              stroke={sig}
              strokeWidth={1.6 / viewportK}
              fill={sig}
              pointerLength={8 / viewportK}
              pointerWidth={6 / viewportK}
              opacity={opacity}
              listening={false}
            />
          )
        })}

      <Transformer
        ref={trRef}
        rotateEnabled={false}
        flipEnabled={false}
        keepRatio={false}
        anchorSize={8 / viewportK}
        borderStroke={sig}
        borderStrokeWidth={sw}
        anchorCornerRadius={0}
        anchorFill="#ffffff"
        anchorStroke="#111111"
        anchorStrokeWidth={1.5 / viewportK}
        boundBoxFunc={(oldBox, nextBox) => {
          if (nextBox.width * viewportK < 8 || nextBox.height * viewportK < 8) return oldBox
          return nextBox
        }}
      />
    </>
  )
})

export default BlockLayer
