import type Konva from 'konva'
import { memo, useEffect, useMemo, useRef } from 'react'
import { Arrow, Label, Line, Rect, Tag, Text, Transformer } from 'react-konva'
import { labelName } from '../../i18n/labelName'
import { bboxPoints } from '../../lib/coords'
import type { DisplayBlock, Tool } from '../types'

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
  colorFor: (label: string) => string
  onSelect: (id: string | null, opts?: { toggle?: boolean; range?: boolean }) => void
  onDragStart: (id: string) => void
  onDragMove: (id: string) => void
  onDragEnd: (id: string, kind: 'rect' | 'polygon') => void
  onRectTransformEnd: (id: string) => void
  onLineTransformEnd: (id: string) => void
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
  colorFor,
  onSelect,
  onDragStart,
  onDragMove,
  onDragEnd,
  onRectTransformEnd,
  onLineTransformEnd,
}: BlockLayerProps) {
  const trRef = useRef<Konva.Transformer>(null)
  const nodeRefs = useRef<Record<string, Konva.Node>>({})

  const effectiveSelectedIds = useMemo(
    () => (selectedIds && selectedIds.length > 0 ? selectedIds : selectedId ? [selectedId] : []),
    [selectedId, selectedIds],
  )
  const selectedSet = useMemo(() => new Set(effectiveSelectedIds), [effectiveSelectedIds])

  const sw = 2 / viewportK
  const sig = useMemo(() => cssColor('--color-sig', '#a3000e'), [])
  const sigPlate = useMemo(() => cssColor('--color-sig-plate', '#a3000e'), [])

  // transformer collegato al blocco selezionato (solo selezione singola)
  useEffect(() => {
    const tr = trRef.current
    if (!tr) return
    if (!visible || tool !== 'select' || effectiveSelectedIds.length !== 1) {
      tr.nodes([])
      tr.getLayer()?.batchDraw()
      return
    }
    const singleId = effectiveSelectedIds[0]
    const node = nodeRefs.current[singleId]
    if (!node) {
      tr.nodes([])
      tr.getLayer()?.batchDraw()
      return
    }
    // `getClassName()`, not `getType()`: the second says 'Shape' for every shape, and the
    // transformation of polygons was left without its coordinate conversion (see
    // StudioCanvas.onMouseDown for the same trap).
    if (node.getClassName() === 'Line') {
      const line = node as Konva.Line
      ;(
        tr as unknown as { transformPointFun?: (x: number, y: number) => { x: number; y: number } }
      ).transformPointFun = (x: number, y: number) => {
        const transform = line.getAbsoluteTransform().copy()
        transform.invert()
        return transform.point({ x, y })
      }
    } else {
      ;(
        tr as unknown as { transformPointFun?: (x: number, y: number) => { x: number; y: number } }
      ).transformPointFun = undefined
    }
    tr.nodes([node])
    tr.getLayer()?.batchDraw()
  }, [effectiveSelectedIds, tool, blocks.length, visible])

  if (!visible) return null

  const orderedBlocks = blocks
    .filter((b) => b.orderIdx != null)
    .sort((a, b) => (a.orderIdx ?? 0) - (b.orderIdx ?? 0))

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
        return (
          <Line
            key={b.id}
            id={b.id}
            ref={(el) => {
              nodeRefs.current[b.id] = el as Konva.Node
            }}
            points={b.points.flatMap((p) => [p.x, p.y])}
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
            onDragMove={() => onDragMove(b.id)}
            onDragEnd={(e) => {
              e.target.opacity(opacity)
              e.target.getStage()!.container().style.cursor = ''
              onDragEnd(b.id, 'polygon')
            }}
            onTransformEnd={() => onLineTransformEnd(b.id)}
          />
        )
      })}

      {/* The class's name on every box: the colours are inks of the same family and alone are not
          enough to tell them apart (DESIGN.md: no state is entrusted to colour alone). */}
      {blocks.map((b) => {
        const bb = bboxPoints(b.points)
        const selected = selectedSet.has(b.id)
        const size = 11 / viewportK
        return (
          <Label
            key={`tag-${b.id}`}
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
