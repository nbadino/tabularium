import { bboxPoints, type Pt } from '../lib/coords'
import type { ViewState } from './types'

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
export function defaultCenterRectPoints(
  viewport: ViewState,
  container: Size,
  image: Size,
): Pt[] {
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
