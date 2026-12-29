/**
 * The system of signs.
 *
 * Drawn, not borrowed from Unicode: a single stroke family — 16 grid, 1.5 stroke, square
 * terminals and joins — so the signs belong to the same system as the page's 1px rules.
 *
 * The icons are always decorative: every control carries its own written name or an `aria-label`.
 * No action is entrusted to the sign alone.
 */
import type { SVGProps } from 'react'

interface IconProps extends Omit<SVGProps<SVGSVGElement>, 'children'> {
  /** Side length in px; default 14, the measure of the dense controls. */
  size?: number
}

function Icon({ size = 14, children, ...rest }: IconProps & { children: React.ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  )
}

/* --- navigazione ---------------------------------------------------------- */

/** Archive: the stack of registered sheets. */
export const IconArchive = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 4h12v3H2z" />
    <path d="M3 7v6h10V7" />
    <path d="M6.5 9.5h3" />
  </Icon>
)

/** Dataset: the stacked JSONL rows. */
export const IconDataset = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 3h12v10H2z" />
    <path d="M2 6.3h12M2 9.6h12M6 3v10" />
  </Icon>
)

/** Evaluation: the measurement against the target. */
export const IconEvaluate = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 13.5h12" />
    <path d="M3.5 13.5v-4M7 13.5v-8M10.5 13.5v-6M14 13.5v-11" />
  </Icon>
)

/** Playground: the trial that starts. */
export const IconPlayground = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 2.5l10 5.5-10 5.5z" />
  </Icon>
)

/* --- azioni --------------------------------------------------------------- */

export const IconUndo = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 7.5h8a3 3 0 0 1 0 6H7" />
    <path d="M5.5 4.5l-3 3 3 3" />
  </Icon>
)

export const IconRedo = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13.5 7.5h-8a3 3 0 0 0 0 6H9" />
    <path d="M10.5 4.5l3 3-3 3" />
  </Icon>
)

/** Page revision history: clock dial with counterclockwise arrow. */
export const IconHistory = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 8a5 5 0 1 0 1.5-3.5L2.5 6.5" />
    <path d="M2.5 2.5v4h4" />
    <path d="M8 5.2v3l2.2 1.3" />
  </Icon>
)

export const IconClose = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.5 3.5l9 9M12.5 3.5l-9 9" />
  </Icon>
)

/** Retry / refresh action. */
export const IconRetry = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13 8a5 5 0 1 1-1.5-3.5L13.5 6.5" />
    <path d="M13.5 2.5v4h-4" />
  </Icon>
)

export const IconUp = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 13V3M3.5 7.5L8 3l4.5 4.5" />
  </Icon>
)

export const IconDown = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 3v10M3.5 8.5L8 13l4.5-4.5" />
  </Icon>
)

/** Download / export archive arrow into tray. */
export const IconDownload = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 2.5v8M4.5 7.5L8 11l3.5-3.5" />
    <path d="M2.5 11.5v2h11v-2" />
  </Icon>
)

export const IconPrev = (p: IconProps) => (
  <Icon {...p}>
    <path d="M13 8H3M7.5 3.5L3 8l4.5 4.5" />
  </Icon>
)

export const IconNext = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 8h10M8.5 3.5L13 8l-4.5 4.5" />
  </Icon>
)

export const IconTrash = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 4h11" />
    <path d="M6 4V2.5h4V4" />
    <path d="M3.5 4l.7 9.5h7.6L12.5 4" />
    <path d="M6.5 6.5v5M9.5 6.5v5" />
  </Icon>
)

/** Table: the grid with the merged cell. */
export const IconTable = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 3h12v10H2z" />
    <path d="M2 6.3h12M2 9.6h12M6 3v10M10 6.3v6.7" />
  </Icon>
)

/** OCR prefill: the sign made by the machine, not by the hand. */
export const IconPrefill = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 1.5l1.7 4.8L14.5 8l-4.8 1.7L8 14.5l-1.7-4.8L1.5 8l4.8-1.7z" />
  </Icon>
)

/** Reading flow: the sequence between the blocks. */
export const IconFlow = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 4.5h6.5a2.5 2.5 0 0 1 0 5H5" />
    <path d="M7.5 7l-2.5 2.5L7.5 12" />
    <path d="M11.5 2.5l2.5 2-2.5 2" />
  </Icon>
)

export const IconPlus = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 3v10M3 8h10" />
  </Icon>
)

export const IconMinus = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 8h10" />
  </Icon>
)

/** Selecting and moving a block. */
export const IconSelect = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 2.5l9 6-4.1 1.1-1.5 3.9z" />
  </Icon>
)

/** Annotation rectangle. */
export const IconRectangle = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 3h11v10h-11z" />
    <path d="M2.5 6V3h3M10.5 3h3v3M13.5 10v3h-3M5.5 13h-3v-3" />
  </Icon>
)

/** Annotation polygon with explicit vertices. */
export const IconPolygon = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 4l5-2 5 4-2 7H4z" />
    <path d="M2 3h2v2H2zM7 1h2v2H7zM12 5h2v2h-2zM10 12h2v2h-2zM3 11h2v2H3z" />
  </Icon>
)

/** Open hand: dragging the page. */
export const IconHand = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5 7V3.5a1 1 0 012 0V7M7 6V2.5a1 1 0 012 0V7M9 6V3.5a1 1 0 012 0V8M11 6.5a1 1 0 012 0v3c0 2.5-1.7 4-4.2 4H6c-1.4 0-2.4-.7-3.1-1.8L1.7 9.8a1.1 1.1 0 011.8-1.3L5 10z" />
  </Icon>
)

/** Page brought entirely into the field of view. */
export const IconFit = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 6V2h4M10 2h4v4M14 10v4h-4M6 14H2v-4" />
    <path d="M5 4.5h6v7H5z" />
  </Icon>
)

/** Focus / center on the selected block. */
export const IconFocus = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="8" cy="8" r="3.5" />
    <path d="M8 1.5v2.5M8 12v2.5M1.5 8h2.5M12 8h2.5" />
  </Icon>
)

export const IconCheck = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 8.5l3.5 3.5 7.5-8" />
  </Icon>
)

/** Lens: the command search (⌘K). */
export const IconSearch = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="7" cy="7" r="4.5" />
    <path d="M10.5 10.5l3.5 3.5" />
  </Icon>
)

/** Chevron: opens and closes an accordion. */
export const IconChevron = (p: IconProps) => (
  <Icon {...p}>
    <path d="M4 6l4 4 4-4" />
  </Icon>
)

/** Tag: project-scoped color label for pages. */
export const IconTag = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 2.5h5.2l5.8 5.8-5.2 5.2-5.8-5.8z" />
    <circle cx="5.7" cy="5.7" r="0.8" fill="currentColor" stroke="none" />
  </Icon>
)

/** Alarm: the error channel, distinct by shape and not only by colour. */
export const IconAlert = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 1.5L15 14H1z" />
    <path d="M8 6v4" />
    <path d="M8 11.8v.5" />
  </Icon>
)

/** Warning: the same family, a different sign. */
export const IconWarn = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 2h12v12H2z" />
    <path d="M8 4.5v4.5" />
    <path d="M8 11v.5" />
  </Icon>
)

/** Scan of the archive: the lens on the sheet. */
export const IconScan = (p: IconProps) => (
  <Icon {...p}>
    <path d="M1.5 4V1.5H4M12 1.5h2.5V4M14.5 12v2.5H12M4 14.5H1.5V12" />
    <path d="M4.5 8h7" />
  </Icon>
)

/** Salvataggio esplicito. */
export const IconSave = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 2.5h9L13.5 5v8.5h-11z" />
    <path d="M5 2.5v4h5v-4" />
    <path d="M5 13.5v-4h6v4" />
  </Icon>
)

/** Copy to the clipboard. */
export const IconCopy = (p: IconProps) => (
  <Icon {...p}>
    <path d="M5.5 5.5h8v8h-8z" />
    <path d="M10.5 5.5v-3h-8v8h3" />
  </Icon>
)

/** Ambiente / macchina locale. */
export const IconEnv = (p: IconProps) => (
  <Icon {...p}>
    <path d="M1.5 3.5h13v5h-13z" />
    <path d="M1.5 9.5h13v3h-13z" />
    <path d="M3.5 6h2M3.5 11h2" />
  </Icon>
)

/** People / sharing access: two heads and the shoulders. */
export const IconUsers = (p: IconProps) => (
  <Icon {...p}>
    <circle cx="6" cy="5.5" r="2.5" />
    <path d="M1.5 13.5c0-2.2 2-3.5 4.5-3.5s4.5 1.3 4.5 3.5" />
    <path d="M10.5 3.6a2.2 2.2 0 010 3.9" />
    <path d="M11.4 10.2c1.7.4 3.1 1.5 3.1 3.3" />
  </Icon>
)

/** External link indicator. */
export const IconExternal = (p: IconProps) => (
  <Icon {...p}>
    <path d="M9.5 2.5h4v4" />
    <path d="M13.5 2.5L7.5 8.5" />
    <path d="M7.5 3.5h-4v9h9v-4" />
  </Icon>
)

/** Show password/secret. */
export const IconEye = (p: IconProps) => (
  <Icon {...p}>
    <path d="M1.5 8s2.5-4.2 6.5-4.2S14.5 8 14.5 8s-2.5 4.2-6.5 4.2S1.5 8 1.5 8z" />
    <circle cx="8" cy="8" r="1.8" />
  </Icon>
)

/** Hide password/secret. */
export const IconEyeOff = (p: IconProps) => (
  <Icon {...p}>
    <path d="M1.5 8s2.5-4.2 6.5-4.2S14.5 8 14.5 8s-2.5 4.2-6.5 4.2S1.5 8 1.5 8z" />
    <circle cx="8" cy="8" r="1.8" />
    <path d="M2.5 13.5l11-11" />
  </Icon>
)

/** Display adjustments: three horizontal sliders. */
export const IconSliders = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 4h12M2 8h12M2 12h12" />
    <circle cx="5.5" cy="4" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="10.5" cy="8" r="1.5" fill="currentColor" stroke="none" />
    <circle cx="6.5" cy="12" r="1.5" fill="currentColor" stroke="none" />
  </Icon>
)

/** Side-by-side comparison / page rectification. */
export const IconCompare = (p: IconProps) => (
  <Icon {...p}>
    <path d="M8 2v12" />
    <path d="M6 3.5H2.5v9H6" />
    <path d="M10 3.5h3.5v9H10" />
  </Icon>
)

/** Rotate 90° counter-clockwise. */
export const IconRotateCcw = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.5 6.5A5 5 0 1 1 5 11.5" />
    <path d="M3.5 3v3.5H7" />
  </Icon>
)

/** Rotate 90° clockwise. */
export const IconRotateCw = (p: IconProps) => (
  <Icon {...p}>
    <path d="M12.5 6.5A5 5 0 1 0 11 11.5" />
    <path d="M12.5 3v3.5H9" />
  </Icon>
)

/** Rotate 180°. */
export const IconRotate180 = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3.5 6A4.8 4.8 0 0 1 12.5 6" />
    <path d="M12.5 3v3h-3" />
    <path d="M12.5 10A4.8 4.8 0 0 1 3.5 10" />
    <path d="M3.5 13v-3h3" />
  </Icon>
)

/** Reset transform back to original. */
export const IconReset = (p: IconProps) => (
  <Icon {...p}>
    <path d="M3 8a5 5 0 1 0 1.4-3.5" />
    <path d="M3 2.5v3h3" />
  </Icon>
)

/** Virtual keyboard: compact key grid in a 16px frame. */
export const IconKeyboard = (p: IconProps) => (
  <Icon {...p}>
    <rect x="1.5" y="3.5" width="13" height="9" />
    <path d="M4 6.5h1M7.5 6.5h1M11 6.5h1M4 9.5h8" />
  </Icon>
)

/** Split tool: a block divided along a dashed cut line. */
export const IconSplit = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 2.5h11v3.5h-11z" />
    <path d="M2.5 10h11v3.5h-11z" />
    <path d="M1.5 8h2.5M6.75 8h2.5M12 8h2.5" />
  </Icon>
)

/** Merge command: two separate regions combined into one frame. */
export const IconMerge = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2 2.5h5v4H2z" />
    <path d="M9 2.5h5v4H9z" />
    <path d="M2 9.5h12v4H2z" />
    <path d="M8 6.5v3" />
  </Icon>
)

/** Comment bubble: hairline speech balloon for block annotations. */
export const IconComment = (p: IconProps) => (
  <Icon {...p}>
    <path d="M2.5 3.5h11v7.5H7l-3 2.5V11H2.5z" />
  </Icon>
)
