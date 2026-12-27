import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { IconScan, IconTable } from '../../app/icons'
import { useI18n } from '../../i18n'
import { API_BASE } from '../../lib/endpoints'
import { clampViewport } from '../canvasGeometry'
import { useDisplaySettings } from '../useDisplaySettings'
import { useKeyboardPan } from '../useKeyboardPan'
import DisplayControlsPopover from './DisplayControlsPopover'
import ViewportControls from './ViewportControls'

interface ImageView {
  x: number
  y: number
  scale: number
}

/** An area of the image to show, as fractions of its width and height. */
export interface ImageFocus {
  x0: number
  y0: number
  x1: number
  y1: number
  /** Words drawn on the frame ("estimated position"). */
  label: string
}

/** Whole scan next to the sheet, with document viewer gestures. */
export default function TablePageImage({
  src,
  pageId,
  imageSize,
  mode = 'crop',
  onModeChange,
  focus = null,
}: {
  src: string
  pageId?: number | null
  imageSize?: { w: number; h: number } | null
  mode?: 'crop' | 'page'
  onModeChange?: (mode: 'crop' | 'page') => void
  /** Framed and brought into view whenever it changes (the cell being compared). */
  focus?: ImageFocus | null
}) {
  const { t } = useI18n()
  const display = useDisplaySettings()
  const scanFilter = display.filter !== 'none' ? display.filter : undefined
  const viewport = useRef<HTMLDivElement>(null)
  const drag = useRef<{
    pointerId: number
    x: number
    y: number
    startX: number
    startY: number
  } | null>(null)
  const [size, setSize] = useState({ w: 0, h: 0 })
  const [natural, setNatural] = useState(imageSize ?? { w: 0, h: 0 })
  const [view, setView] = useState<ImageView>({ x: 0, y: 0, scale: 1 })
  const [tileView, setTileView] = useState(view)
  const [dragging, setDragging] = useState(false)
  const [announcement, setAnnouncement] = useState('')

  // The caller often passes a new object at every render: the value is what counts.
  useEffect(() => {
    if (imageSize?.w && imageSize.h) setNatural({ w: imageSize.w, h: imageSize.h })
  }, [imageSize?.w, imageSize?.h])

  useEffect(() => {
    const timer = window.setTimeout(() => setTileView(view), 120)
    return () => window.clearTimeout(timer)
  }, [view])

  useEffect(() => {
    const node = viewport.current
    if (!node) return
    const resize = () => setSize({ w: node.clientWidth, h: node.clientHeight })
    resize()
    const observer = new ResizeObserver(resize)
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const fit = useCallback(() => {
    if (!natural.w || !natural.h || !size.w || !size.h) return
    const scale = Math.min(size.w / natural.w, size.h / natural.h) * 0.96
    setView({
      scale,
      x: (size.w - natural.w * scale) / 2,
      y: (size.h - natural.h * scale) / 2,
    })
  }, [natural, size])

  // It is fitted once per image, like the canvas (see useViewport): the Studio's re-renders
  // (session polling every 1.2 s) and the resizes must not throw away the annotator's zoom.
  const fittedFor = useRef('')
  useEffect(() => {
    const key = `${src}:${natural.w}x${natural.h}`
    if (!natural.w || !natural.h || !size.w || !size.h || fittedFor.current === key) return
    fittedFor.current = key
    fit()
  }, [fit, natural.w, natural.h, size.w, size.h, src])

  // The viewer's multi-resolution tiles: at every zoom only the visible level and portion are
  // downloaded, so the characters stay legible even on scans of over 10 megapixels.
  const tiles = useMemo(() => {
    if (!pageId || !natural.w || !natural.h || !size.w || !size.h) return []
    const level = Math.max(
      0,
      Math.min(8, Math.round(Math.log2(1 / Math.max(tileView.scale, 0.01)))),
    )
    const factor = 2 ** level
    const left = Math.max(0, -tileView.x / tileView.scale)
    const top = Math.max(0, -tileView.y / tileView.scale)
    const right = Math.min(natural.w, (size.w - tileView.x) / tileView.scale)
    const bottom = Math.min(natural.h, (size.h - tileView.y) / tileView.scale)
    if (right <= left || bottom <= top) return []
    const levelW = Math.ceil(natural.w / factor)
    const levelH = Math.ceil(natural.h / factor)
    const x0 = Math.max(0, Math.floor(left / factor / 512))
    const y0 = Math.max(0, Math.floor(top / factor / 512))
    const x1 = Math.min(Math.ceil(levelW / 512) - 1, Math.floor(right / factor / 512))
    const y1 = Math.min(Math.ceil(levelH / 512) - 1, Math.floor(bottom / factor / 512))
    const visible = []
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        visible.push({
          key: `${level}/${x}/${y}`,
          src: `${API_BASE}/pages/${pageId}/tile/${level}/${x}/${y}`,
          x: x * 512 * factor,
          y: y * 512 * factor,
          w: Math.min(512, levelW - x * 512) * factor,
          h: Math.min(512, levelH - y * 512) * factor,
        })
      }
    }
    return visible
  }, [natural, pageId, size, tileView])

  // The focus is brought into view once per change: full width readable, its
  // band centred. Panning and zooming afterwards stay the annotator's.
  const focusKey = focus ? `${focus.x0}:${focus.y0}:${focus.x1}:${focus.y1}` : ''
  useEffect(() => {
    if (!focus || !natural.w || !natural.h || !size.w || !size.h) return
    const bandHeight = (focus.y1 - focus.y0) * natural.h
    const scale = Math.min(
      4,
      Math.max((size.w / natural.w) * 0.96, bandHeight > 0 ? 48 / bandHeight : 0),
    )
    const cx = ((focus.x0 + focus.x1) / 2) * natural.w
    const cy = ((focus.y0 + focus.y1) / 2) * natural.h
    setView({ scale, x: size.w / 2 - cx * scale, y: size.h / 2 - cy * scale })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, natural.w, natural.h, size.w, size.h])

  const zoomAt = useCallback(
    (factor: number, point?: { x: number; y: number }) => {
      const rect = viewport.current?.getBoundingClientRect()
      if (!rect) return
      const focus = point ?? { x: size.w / 2, y: size.h / 2 }
      setView((current) => {
        const scale = Math.max(0.06, Math.min(12, current.scale * factor))
        const localX = focus.x - current.x
        const localY = focus.y - current.y
        return {
          scale,
          x: focus.x - localX * (scale / current.scale),
          y: focus.y - localY * (scale / current.scale),
        }
      })
    },
    [size.h, size.w],
  )
  const zoomAtRef = useRef(zoomAt)
  zoomAtRef.current = zoomAt

  const panBy = useCallback(
    (dx: number, dy: number) => {
      if (!dx && !dy) return
      setView((current) => {
        const next = { x: current.x + dx, y: current.y + dy, scale: current.scale }
        if (natural.w > 0 && natural.h > 0 && size.w > 0 && size.h > 0) {
          const clamped = clampViewport({ x: next.x, y: next.y, k: next.scale }, size, natural)
          return { x: clamped.x, y: clamped.y, scale: clamped.k }
        }
        return next
      })
      if (dx > 0) setAnnouncement(t('canvas.announcePanLeft'))
      else if (dx < 0) setAnnouncement(t('canvas.announcePanRight'))
      else if (dy > 0) setAnnouncement(t('canvas.announcePanUp'))
      else if (dy < 0) setAnnouncement(t('canvas.announcePanDown'))
    },
    [natural, size, t],
  )

  const handleZoomOut = useCallback(() => {
    zoomAt(0.8)
    setAnnouncement(
      t('canvas.announceZoom', {
        pct: Math.round(Math.max(0.06, Math.min(12, view.scale * 0.8)) * 100),
      }),
    )
  }, [t, view.scale, zoomAt])

  const handleZoomIn = useCallback(() => {
    zoomAt(1.25)
    setAnnouncement(
      t('canvas.announceZoom', {
        pct: Math.round(Math.max(0.06, Math.min(12, view.scale * 1.25)) * 100),
      }),
    )
  }, [t, view.scale, zoomAt])

  const handleFit = useCallback(() => {
    fit()
    if (natural.w > 0 && natural.h > 0 && size.w > 0 && size.h > 0) {
      const pct = Math.round(Math.min(size.w / natural.w, size.h / natural.h) * 0.96 * 100)
      setAnnouncement(t('canvas.announceFit', { pct }))
    }
  }, [fit, natural.h, natural.w, size.h, size.w, t])

  const onViewportKeyDown = useKeyboardPan({
    onPan: panBy,
    onFit: handleFit,
    onZoomIn: handleZoomIn,
    onZoomOut: handleZoomOut,
  })

  // React listens to wheel passively: the React handler's preventDefault is not enough to stop
  // Chrome's page zoom. These native listeners are non-passive and turn the pinch into a zoom of
  // the scan alone.
  useEffect(() => {
    const node = viewport.current
    if (!node) return
    let pinchDistance = 0
    let pinchActive = false
    let gestureScale = 1
    const overScan = (x: number, y: number) => {
      const rect = node.getBoundingClientRect()
      return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
    }
    const pointInScan = (event: MouseEvent) => overScan(event.clientX, event.clientY)
    const onWheel = (event: WheelEvent) => {
      if (!pointInScan(event)) return
      event.preventDefault()
      event.stopPropagation()
      if (event.ctrlKey || event.metaKey) {
        const rect = node.getBoundingClientRect()
        zoomAtRef.current(Math.exp(-event.deltaY * 0.0015), {
          x: event.clientX - rect.left,
          y: event.clientY - rect.top,
        })
      } else {
        setView((current) => ({
          ...current,
          x: current.x - event.deltaX,
          y: current.y - event.deltaY,
        }))
      }
    }
    const distance = (touches: TouchList) =>
      Math.max(
        1,
        Math.hypot(
          touches[1].clientX - touches[0].clientX,
          touches[1].clientY - touches[0].clientY,
        ),
      )
    const onTouchStart = (event: TouchEvent) => {
      if (
        event.touches.length !== 2 ||
        !overScan(event.touches[0].clientX, event.touches[0].clientY)
      )
        return
      event.preventDefault()
      event.stopPropagation()
      pinchActive = true
      pinchDistance = distance(event.touches)
    }
    const onTouchMove = (event: TouchEvent) => {
      if (!pinchActive || event.touches.length !== 2) return
      event.preventDefault()
      event.stopPropagation()
      const rect = node.getBoundingClientRect()
      const nextDistance = distance(event.touches)
      const center = {
        x: (event.touches[0].clientX + event.touches[1].clientX) / 2 - rect.left,
        y: (event.touches[0].clientY + event.touches[1].clientY) / 2 - rect.top,
      }
      zoomAtRef.current(nextDistance / pinchDistance, center)
      pinchDistance = nextDistance
    }
    const onTouchEnd = (event: TouchEvent) => {
      if (event.touches.length < 2) pinchActive = false
    }
    const onGestureStart = (event: Event) => {
      const point = event as Event & { clientX?: number; clientY?: number; scale?: number }
      if (
        typeof point.scale !== 'number' ||
        typeof point.clientX !== 'number' ||
        typeof point.clientY !== 'number' ||
        !overScan(point.clientX, point.clientY)
      )
        return
      event.preventDefault()
      event.stopPropagation()
      gestureScale = 1
    }
    const onGestureChange = (event: Event) => {
      const point = event as Event & { clientX?: number; clientY?: number; scale?: number }
      if (
        typeof point.scale !== 'number' ||
        typeof point.clientX !== 'number' ||
        typeof point.clientY !== 'number' ||
        !overScan(point.clientX, point.clientY)
      )
        return
      event.preventDefault()
      event.stopPropagation()
      const rect = node.getBoundingClientRect()
      zoomAtRef.current(point.scale / Math.max(gestureScale, 0.01), {
        x: point.clientX - rect.left,
        y: point.clientY - rect.top,
      })
      gestureScale = point.scale
    }
    window.addEventListener('wheel', onWheel, { capture: true, passive: false })
    window.addEventListener('touchstart', onTouchStart, { capture: true, passive: false })
    window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false })
    window.addEventListener('touchend', onTouchEnd, { capture: true, passive: false })
    window.addEventListener('touchcancel', onTouchEnd, { capture: true, passive: false })
    window.addEventListener('gesturestart', onGestureStart, { capture: true, passive: false })
    window.addEventListener('gesturechange', onGestureChange, { capture: true, passive: false })
    return () => {
      window.removeEventListener('wheel', onWheel, true)
      window.removeEventListener('touchstart', onTouchStart, true)
      window.removeEventListener('touchmove', onTouchMove, true)
      window.removeEventListener('touchend', onTouchEnd, true)
      window.removeEventListener('touchcancel', onTouchEnd, true)
      window.removeEventListener('gesturestart', onGestureStart, true)
      window.removeEventListener('gesturechange', onGestureChange, true)
    }
  }, [])

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = {
      pointerId: event.pointerId,
      x: view.x,
      y: view.y,
      startX: event.clientX,
      startY: event.clientY,
    }
    setDragging(true)
  }
  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = drag.current
    if (!start || start.pointerId !== event.pointerId) return
    setView((current) => ({
      ...current,
      x: start.x + event.clientX - start.startX,
      y: start.y + event.clientY - start.startY,
    }))
  }
  const endDrag = () => {
    drag.current = null
    setDragging(false)
  }

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col border border-[color:var(--color-rule)]"
      aria-label={t('table.pageImage')}
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2 py-1">
        {onModeChange && (
          <div
            role="group"
            aria-label={t('table.imageMode')}
            className="mr-auto inline-flex overflow-hidden rounded-[var(--radius-sm)] border border-[color:var(--color-rule-strong)] bg-[color:var(--color-sheet)]"
          >
            <button
              type="button"
              aria-pressed={mode === 'crop'}
              title={t('table.tableCrop')}
              onClick={() => onModeChange('crop')}
              className={`flex h-6 items-center justify-center gap-1 whitespace-nowrap border-r border-[color:var(--color-rule)] px-2 text-[11px] font-medium transition-colors ${
                mode === 'crop'
                  ? 'bg-[color:var(--color-ink)] text-white'
                  : 'text-[color:var(--color-ink-2)] hover:bg-[color:var(--color-fill-2)]'
              }`}
            >
              <IconTable size={12} />
              <span>{t('table.tableCrop')}</span>
            </button>
            <button
              type="button"
              aria-pressed={mode === 'page'}
              title={t('table.wholePage')}
              onClick={() => onModeChange('page')}
              className={`flex h-6 items-center justify-center gap-1 whitespace-nowrap px-2 text-[11px] font-medium transition-colors ${
                mode === 'page'
                  ? 'bg-[color:var(--color-ink)] text-white'
                  : 'text-[color:var(--color-ink-2)] hover:bg-[color:var(--color-fill-2)]'
              }`}
            >
              <IconScan size={12} />
              <span>{t('table.wholePage')}</span>
            </button>
          </div>
        )}
        {!onModeChange && <span className="mr-auto" />}
        <ViewportControls
          variant="inline"
          scale={view.scale}
          onZoomOut={handleZoomOut}
          onZoomIn={handleZoomIn}
          onFit={handleFit}
          onPan={panBy}
          zoomOutLabel={t('table.zoomOut')}
          zoomInLabel={t('table.zoomIn')}
          fitTitle={t('table.fitTitle')}
        />
        <DisplayControlsPopover
          settings={display.settings}
          onChange={display.update}
          onReset={() => display.resetViewing(false)}
          showOverlayControls={false}
          compact
        />
      </div>
      <div
        ref={viewport}
        aria-label={t('table.pageImage')}
        tabIndex={0}
        className={`relative min-h-0 flex-1 overflow-hidden bg-[color:var(--color-fill-2)] ${dragging ? 'cursor-grabbing' : 'cursor-grab'}`}
        style={{ touchAction: 'none' }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onKeyDown={onViewportKeyDown}
      >
        <img
          data-fade
          src={src}
          alt={t('table.pageImage')}
          draggable={false}
          onLoad={(event) => {
            if (!imageSize?.w)
              setNatural({
                w: event.currentTarget.naturalWidth,
                h: event.currentTarget.naturalHeight,
              })
          }}
          className="pointer-events-none absolute left-0 top-0 max-w-none select-none shadow-md"
          style={{
            width: natural.w || 'auto',
            height: natural.h || 'auto',
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            transformOrigin: 'top left',
            filter: scanFilter,
          }}
        />
        {tiles.map((tile) => (
          <img
            data-fade
            key={tile.key}
            src={tile.src}
            alt=""
            draggable={false}
            className="pointer-events-none absolute left-0 top-0 max-w-none select-none"
            style={{
              width: tile.w,
              height: tile.h,
              transform: `translate(${view.x + tile.x * view.scale}px, ${view.y + tile.y * view.scale}px) scale(${view.scale})`,
              transformOrigin: 'top left',
              filter: scanFilter,
            }}
          />
        ))}
        {focus && natural.w > 0 && (
          <div
            data-testid="image-focus"
            className="pointer-events-none absolute border-2 border-dashed border-[#a3000e] bg-[rgba(163,0,14,0.08)]"
            style={{
              left: view.x + focus.x0 * natural.w * view.scale,
              top: view.y + focus.y0 * natural.h * view.scale,
              width: (focus.x1 - focus.x0) * natural.w * view.scale,
              height: (focus.y1 - focus.y0) * natural.h * view.scale,
            }}
          >
            <span className="absolute -top-5 left-0 whitespace-nowrap bg-[#a3000e] px-1 text-2xs font-semibold text-white">
              {focus.label}
            </span>
          </div>
        )}
      </div>
      <div role="status" aria-live="polite" aria-atomic="true" className="sr-only">
        {announcement}
      </div>
    </section>
  )
}
