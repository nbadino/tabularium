import { bboxPoints, type Pt } from '../lib/coords'
import type { DisplayBlock, SplitAxis, ViewState } from './types'

export interface Size {
  w: number
  h: number
}

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export const clamp = (value: number, min: number, max: number) =>
  Math.min(max, Math.max(min, value))

/** Always keeps a grabbable portion of the page inside the table. */
export function clampViewport(
  viewport: ViewState,
  container: Size,
  image: Size,
  visibleEdge = 56,
): ViewState {
  const pageW = image.w * viewport.k
  const pageH = image.h * viewport.k
  const edgeX = Math.min(visibleEdge, container.w / 2, pageW / 2)
  const edgeY = Math.min(visibleEdge, container.h / 2, pageH / 2)
  return {
    ...viewport,
    x: clamp(viewport.x, edgeX - pageW, container.w - edgeX),
    y: clamp(viewport.y, edgeY - pageH, container.h - edgeY),
  }
}

/** Limits the movement without deforming the block. */
export function clampDragDelta(box: Box, dx: number, dy: number, image: Size): Pt {
  return {
    x: clamp(dx, -box.x, image.w - box.x - box.w),
    y: clamp(dy, -box.y, image.h - box.y - box.h),
  }
}

/** Brings transformed points back within the page's limits. */
export function clampPoints(points: Pt[], image: Size): Pt[] {
  return points.map((point) => ({
    x: clamp(point.x, 0, image.w),
    y: clamp(point.y, 0, image.h),
  }))
}

/** Shifts every point of a block by `(dx, dy)` while keeping the bounding box inside the page. */
export function moveBlockPoints(points: Pt[], dx: number, dy: number, image: Size): Pt[] {
  if (points.length === 0 || image.w <= 0 || image.h <= 0) return points
  const box = bboxPoints(points)
  const delta = clampDragDelta(box, dx, dy, image)
  if (delta.x === 0 && delta.y === 0) return points
  return clampPoints(
    points.map((point) => ({ x: point.x + delta.x, y: point.y + delta.y })),
    image,
  )
}

/** Resizes or repositions a rectangle or polygon to `nextBox`, clamped within `image` bounds. */
export function resizeBlockPoints(
  points: Pt[],
  kind: 'rect' | 'polygon',
  nextBox: Box,
  image: Size,
  minSize = 3,
): Pt[] {
  if (points.length === 0 || image.w <= 0 || image.h <= 0) return points
  const minW = Math.min(minSize, image.w)
  const minH = Math.min(minSize, image.h)
  const x = clamp(nextBox.x, 0, Math.max(0, image.w - minW))
  const y = clamp(nextBox.y, 0, Math.max(0, image.h - minH))
  const w = clamp(nextBox.w, minW, Math.max(minW, image.w - x))
  const h = clamp(nextBox.h, minH, Math.max(minH, image.h - y))

  if (kind === 'rect') {
    return clampPoints(
      [
        { x, y },
        { x: x + w, y: y + h },
      ],
      image,
    )
  }

  const oldBox = bboxPoints(points)
  const sx = oldBox.w > 0 ? w / oldBox.w : 1
  const sy = oldBox.h > 0 ? h / oldBox.h : 1
  return clampPoints(
    points.map((point) => ({
      x: x + (point.x - oldBox.x) * sx,
      y: y + (point.y - oldBox.y) * sy,
    })),
    image,
  )
}

/** Nudges a block's width and height by `(dw, dh)` while keeping its top-left anchored and bounded. */
export function nudgeResizeBlockPoints(
  points: Pt[],
  kind: 'rect' | 'polygon',
  dw: number,
  dh: number,
  image: Size,
  minSize = 3,
): Pt[] {
  if (points.length === 0) return points
  const box = bboxPoints(points)
  return resizeBlockPoints(
    points,
    kind,
    { x: box.x, y: box.y, w: box.w + dw, h: box.h + dh },
    image,
    minSize,
  )
}

/** Computes a default rectangle placed at the center of the current viewport, clamped to the image. */
export function defaultCenterRectPoints(viewport: ViewState, container: Size, image: Size): Pt[] {
  const k = Math.max(viewport.k, 0.01)
  const cx = container.w > 0 ? clamp((container.w / 2 - viewport.x) / k, 0, image.w) : image.w / 2
  const cy = container.h > 0 ? clamp((container.h / 2 - viewport.y) / k, 0, image.h) : image.h / 2
  const w = Math.min(Math.max(80, Math.round(image.w * 0.2)), Math.max(3, image.w))
  const h = Math.min(Math.max(48, Math.round(image.h * 0.1)), Math.max(3, image.h))
  const x = clamp(Math.round(cx - w / 2), 0, Math.max(0, image.w - w))
  const y = clamp(Math.round(cy - h / 2), 0, Math.max(0, image.h - h))
  return clampPoints(
    [
      { x, y },
      { x: x + w, y: y + h },
    ],
    image,
  )
}

/**
 * Normalise a wheel event's delta to pixels: mice (Firefox) speak in lines or pages, touchpads in
 * fractional pixels.
 */
export function wheelDeltaPixels(
  evt: { deltaX: number; deltaY: number; deltaMode: number },
  viewportHeight: number,
): Pt {
  const unit = evt.deltaMode === 1 ? 16 : evt.deltaMode === 2 ? Math.max(1, viewportHeight) : 1
  return { x: evt.deltaX * unit, y: evt.deltaY * unit }
}

/**
 * Zoom factor for a Ctrl+wheel / touchpad pinch gesture: exponential on the real delta (the pinch
 * stays continuous), with a clamp that limits the mouse's discrete jump (~±15% per notch) without
 * flattening the slow gesture.
 */
export function wheelZoomFactor(dy: number): number {
  return clamp(Math.exp(-dy * 0.0025), 0.85, 1.18)
}

const EPS = 1e-6

function dedupePolygon(points: Pt[]): Pt[] {
  const out: Pt[] = []
  for (const pt of points) {
    const prev = out[out.length - 1]
    if (!prev || Math.hypot(pt.x - prev.x, pt.y - prev.y) > EPS) {
      out.push(pt)
    }
  }
  if (out.length > 1) {
    const first = out[0]
    const last = out[out.length - 1]
    if (Math.hypot(first.x - last.x, first.y - last.y) <= EPS) {
      out.pop()
    }
  }
  return out
}

function polygonArea(points: Pt[]): number {
  let area = 0
  for (let i = 0; i < points.length; i++) {
    const a = points[i]
    const b = points[(i + 1) % points.length]
    area += a.x * b.y - b.x * a.y
  }
  return Math.abs(area) / 2
}

/** Splits an axis-aligned rectangle along `cutCoord` on `axis`, returning `null` if either child is smaller than `minSize`. */
export function splitRectPoints(
  points: Pt[],
  axis: SplitAxis,
  cutCoord: number,
  minSize = 3,
): [Pt[], Pt[]] | null {
  if (points.length < 2) return null
  const box = bboxPoints(points)
  if (axis === 'horizontal') {
    const topH = cutCoord - box.y
    const botH = box.y + box.h - cutCoord
    if (topH < minSize || botH < minSize || box.w < minSize) return null
    return [
      [
        { x: box.x, y: box.y },
        { x: box.x + box.w, y: cutCoord },
      ],
      [
        { x: box.x, y: cutCoord },
        { x: box.x + box.w, y: box.y + box.h },
      ],
    ]
  }
  const leftW = cutCoord - box.x
  const rightW = box.x + box.w - cutCoord
  if (leftW < minSize || rightW < minSize || box.h < minSize) return null
  return [
    [
      { x: box.x, y: box.y },
      { x: cutCoord, y: box.y + box.h },
    ],
    [
      { x: cutCoord, y: box.y },
      { x: box.x + box.w, y: box.y + box.h },
    ],
  ]
}

/** Clips a closed polygon against an axis-aligned half-plane using Sutherland-Hodgman. */
export function clipPolygonHalfPlane(
  points: Pt[],
  axis: SplitAxis,
  cutCoord: number,
  side: 'before' | 'after',
): Pt[] {
  if (points.length < 3) return []
  const coordOf = (p: Pt) => (axis === 'horizontal' ? p.y : p.x)
  const inside = (p: Pt) =>
    side === 'before' ? coordOf(p) <= cutCoord + EPS : coordOf(p) >= cutCoord - EPS
  const intersect = (a: Pt, b: Pt): Pt => {
    const ca = coordOf(a)
    const cb = coordOf(b)
    const denom = cb - ca
    const t = Math.abs(denom) <= EPS ? 0.5 : (cutCoord - ca) / denom
    return axis === 'horizontal'
      ? { x: a.x + t * (b.x - a.x), y: cutCoord }
      : { x: cutCoord, y: a.y + t * (b.y - a.y) }
  }

  const out: Pt[] = []
  for (let i = 0; i < points.length; i++) {
    const cur = points[i]
    const prev = points[(i + points.length - 1) % points.length]
    const curIn = inside(cur)
    const prevIn = inside(prev)
    if (curIn) {
      if (!prevIn) out.push(intersect(prev, cur))
      out.push(cur)
    } else if (prevIn) {
      out.push(intersect(prev, cur))
    }
  }
  return dedupePolygon(out)
}

/** Clips a polygon block into two closed polygons along `axis = cutCoord`, rejecting degenerate or undersized children. */
export function splitPolygonPoints(
  points: Pt[],
  axis: SplitAxis,
  cutCoord: number,
  minSize = 3,
): [Pt[], Pt[]] | null {
  if (points.length < 3) return null
  const first = clipPolygonHalfPlane(points, axis, cutCoord, 'before')
  const second = clipPolygonHalfPlane(points, axis, cutCoord, 'after')
  if (first.length < 3 || second.length < 3) return null
  const b1 = bboxPoints(first)
  const b2 = bboxPoints(second)
  if (b1.w < minSize || b1.h < minSize || b2.w < minSize || b2.h < minSize) return null
  if (polygonArea(first) < 1e-2 || polygonArea(second) < 1e-2) return null
  return [first, second]
}

/** Splits a rectangle or polygon block along `axis = cutCoord`, returning both child point sets and the split ratio. */
export function splitBlockGeometry(
  kind: 'rect' | 'polygon',
  points: Pt[],
  axis: SplitAxis,
  cutCoord: number,
  minSize = 3,
): { first: Pt[]; second: Pt[]; ratio: number } | null {
  const box = bboxPoints(points)
  const split =
    kind === 'rect'
      ? splitRectPoints(points, axis, cutCoord, minSize)
      : splitPolygonPoints(points, axis, cutCoord, minSize)
  if (!split) return null
  const ratio =
    axis === 'horizontal'
      ? box.h > 0
        ? clamp((cutCoord - box.y) / box.h, 0, 1)
        : 0.5
      : box.w > 0
        ? clamp((cutCoord - box.x) / box.w, 0, 1)
        : 0.5
  return { first: split[0], second: split[1], ratio }
}

/** Splits multi-line block text proportionally by line count; single-line text stays on the first child. */
export function splitTextByRatio(content: string, ratio: number): [string, string] {
  if (!content) return ['', '']
  const lines = content.split('\n')
  if (lines.length <= 1) return [content, '']
  const splitIndex = clamp(Math.round(lines.length * ratio), 1, lines.length - 1)
  return [lines.slice(0, splitIndex).join('\n'), lines.slice(splitIndex).join('\n')]
}

/** True when `point` lies inside (or on the boundary of) the block's shape. */
export function pointInBlock(point: Pt, block: Pick<DisplayBlock, 'kind' | 'points'>): boolean {
  if (block.points.length < 2) return false
  const box = bboxPoints(block.points)
  if (
    point.x < box.x - EPS ||
    point.x > box.x + box.w + EPS ||
    point.y < box.y - EPS ||
    point.y > box.y + box.h + EPS
  ) {
    return false
  }
  if (block.kind === 'rect') return true
  if (block.points.length < 3) return false
  // Ray-casting point-in-polygon test
  let inside = false
  const pts = block.points
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].x
    const yi = pts[i].y
    const xj = pts[j].x
    const yj = pts[j].y
    const intersect =
      yi > point.y !== yj > point.y && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi + 0) + xi
    if (intersect) inside = !inside
  }
  return inside
}

/** Computes the line segment of `axis = cutCoord` clipped to the hovered block's boundary. */
export function cutGuideSegment(
  block: Pick<DisplayBlock, 'kind' | 'points'>,
  axis: SplitAxis,
  cutCoord: number,
): [Pt, Pt] | null {
  if (block.points.length < 2) return null
  const box = bboxPoints(block.points)
  if (block.kind === 'rect') {
    if (axis === 'horizontal') {
      if (cutCoord <= box.y || cutCoord >= box.y + box.h) return null
      return [
        { x: box.x, y: cutCoord },
        { x: box.x + box.w, y: cutCoord },
      ]
    }
    if (cutCoord <= box.x || cutCoord >= box.x + box.w) return null
    return [
      { x: cutCoord, y: box.y },
      { x: cutCoord, y: box.y + box.h },
    ]
  }
  if (block.points.length < 3) return null
  const crossings: number[] = []
  const pts = block.points
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]
    const b = pts[(i + 1) % pts.length]
    const ca = axis === 'horizontal' ? a.y : a.x
    const cb = axis === 'horizontal' ? b.y : b.x
    const pa = axis === 'horizontal' ? a.x : a.y
    const pb = axis === 'horizontal' ? b.x : b.y
    if (Math.abs(cb - ca) <= EPS) continue
    if ((ca <= cutCoord && cb >= cutCoord) || (cb <= cutCoord && ca >= cutCoord)) {
      const t = (cutCoord - ca) / (cb - ca)
      crossings.push(pa + t * (pb - pa))
    }
  }
  if (crossings.length < 2) return null
  const minP = Math.min(...crossings)
  const maxP = Math.max(...crossings)
  if (maxP - minP <= EPS) return null
  return axis === 'horizontal'
    ? [
        { x: minP, y: cutCoord },
        { x: maxP, y: cutCoord },
      ]
    : [
        { x: cutCoord, y: minP },
        { x: cutCoord, y: maxP },
      ]
}

/** Computes the union bounding rectangle across one or more blocks. */
export function unionBbox(blocks: Pick<DisplayBlock, 'points'>[]): Box | null {
  const allPts = blocks.flatMap((b) => b.points)
  if (allPts.length < 2) return null
  return bboxPoints(allPts)
}

/**
 * Translates all given blocks by the exact same delta, clamped to `image` bounds using their
 * union bounding box so relative spacing stays fixed.
 */
export function translateBlocksPoints(
  blocks: Pick<DisplayBlock, 'id' | 'points'>[],
  dx: number,
  dy: number,
  image?: Size,
): { dx: number; dy: number; pointsById: Map<string, Pt[]> } | null {
  if (blocks.length === 0) return null
  const box = unionBbox(blocks)
  if (!box) return null
  const delta =
    image && image.w > 0 && image.h > 0 ? clampDragDelta(box, dx, dy, image) : { x: dx, y: dy }
  if (delta.x === 0 && delta.y === 0) return null
  const pointsById = new Map<string, Pt[]>()
  for (const block of blocks) {
    const shifted = block.points.map((p) => ({ x: p.x + delta.x, y: p.y + delta.y }))
    pointsById.set(
      block.id,
      image && image.w > 0 && image.h > 0 ? clampPoints(shifted, image) : shifted,
    )
  }
  return { dx: delta.x, dy: delta.y, pointsById }
}

/** Computes the union bounding rectangle across two or more blocks. */
export function mergeBlocksGeometry(
  blocks: Pick<DisplayBlock, 'kind' | 'points'>[],
): { kind: 'rect'; points: Pt[] } | null {
  if (blocks.length < 2) return null
  const box = unionBbox(blocks)
  if (!box) return null
  return {
    kind: 'rect',
    points: [
      { x: box.x, y: box.y },
      { x: box.x + box.w, y: box.y + box.h },
    ],
  }
}

/** Moves a single polygon vertex to `target`, clamped within `[0, image.w]` × `[0, image.h]`. */
export function movePolygonVertex(points: Pt[], index: number, target: Pt, image: Size): Pt[] {
  if (index < 0 || index >= points.length || image.w <= 0 || image.h <= 0) return points
  const nextPt: Pt = {
    x: clamp(target.x, 0, image.w),
    y: clamp(target.y, 0, image.h),
  }
  const cur = points[index]
  if (cur.x === nextPt.x && cur.y === nextPt.y) return points
  return points.map((p, i) => (i === index ? nextPt : p))
}

/** Nudges a single polygon vertex by `(dx, dy)`, clamped within image bounds. */
export function nudgePolygonVertex(
  points: Pt[],
  index: number,
  dx: number,
  dy: number,
  image: Size,
): Pt[] {
  if (index < 0 || index >= points.length) return points
  const cur = points[index]
  return movePolygonVertex(points, index, { x: cur.x + dx, y: cur.y + dy }, image)
}

/**
 * Inserts a new vertex along the edge starting at `edgeIndex` (between `points[edgeIndex]` and
 * `points[(edgeIndex + 1) % points.length]`). Defaults to the edge midpoint when `point` is omitted,
 * clamped within image bounds.
 */
export function insertPolygonVertex(
  points: Pt[],
  edgeIndex: number,
  image: Size,
  point?: Pt,
): Pt[] {
  if (points.length < 2 || edgeIndex < 0 || edgeIndex >= points.length) return points
  if (image.w <= 0 || image.h <= 0) return points
  const a = points[edgeIndex]
  const b = points[(edgeIndex + 1) % points.length]
  const raw = point ?? { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  const clamped: Pt = {
    x: clamp(raw.x, 0, image.w),
    y: clamp(raw.y, 0, image.h),
  }
  const next = points.slice()
  next.splice(edgeIndex + 1, 0, clamped)
  return next
}

/** Removes the vertex at `index`, returning `null` if the polygon would fall below 3 vertices. */
export function removePolygonVertex(points: Pt[], index: number): Pt[] | null {
  if (points.length <= 3 || index < 0 || index >= points.length) return null
  return points.filter((_, i) => i !== index)
}

/** Computes the midpoint of each edge `(i, (i + 1) % points.length)` of a closed polygon. */
export function polygonEdgeMidpoints(points: Pt[]): Pt[] {
  if (points.length < 3) return []
  return points.map((a, i) => {
    const b = points[(i + 1) % points.length]
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
  })
}
