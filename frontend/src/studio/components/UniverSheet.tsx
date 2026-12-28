/**
 * The work view's sheet, on **Univer**.
 *
 * Univer is an SDK, not a widget: it mounts a runtime on a container and is driven by commands.
 * Here the "sheets core" preset is composed — grid, merges, selection, copy/paste, fill handle,
 * context menu — **without** its toolbar: inside our work view the frame is ours, and two bars
 * above the same grid would be two products in one. Of its header only the formula bar remains.
 *
 * Our `TableGrid` stays the source of truth. `lib/univerGrid.ts` translates in both directions:
 * Univer owns text, style and merges, not the geometry on the crop nor the per-cell metadata
 * (`source`/`verified`).
 *
 * Only data mutations read the document again and compare its fingerprint: selection and scroll
 * do not serialise the sheet.
 */

import type { ICellData, IScale, Univer } from '@univerjs/core'
import { CommandType, ICommandService, IUndoRedoService } from '@univerjs/core'
import type { FUniver } from '@univerjs/core/lib/facade'
import type { SpreadsheetSkeleton, UniverRenderingContext } from '@univerjs/preset-sheets-core'
import {
  ContextMenuGroup,
  ContextMenuPosition,
  IMenuManagerService,
  IUIPartsService,
  MenuItemType,
  MenuManagerPosition,
  SheetExtension,
  UniverSheetsCorePreset,
} from '@univerjs/preset-sheets-core'
import { createUniver, LocaleType, mergeLocales } from '@univerjs/presets'
import { IContextMenuService } from '@univerjs/ui'
import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { of } from 'rxjs'
import { LoadingGrid } from '../../app/ui'
import '@univerjs/preset-sheets-core/lib/index.css'

import { useI18n } from '../../i18n'
import { toFractionGlyphs } from '../../lib/fractions'
import { setVerified } from '../../lib/grid'
import type { TableGrid } from '../../lib/types'
import { commandAffectsGrid } from '../../lib/univerEvents'
import {
  cellText,
  gridToUniver,
  UNIVER_SHEET_ID,
  univerGridSignature,
  univerToGrid,
} from '../../lib/univerGrid'
import { wheelZoomFactor } from '../canvasGeometry'

/**
 * Our commands: each performs an operation on the selection.
 *
 * Univer's menu entries invoke a command, not a callback: it is their way of making every action
 * go through the same chain. One command per operation, instead of one with a parameter: the
 * entry says what it does, and the command chain stays readable.
 *
 * "Merge" and "split the cell" are ours too. Univer's merge commands exist, but they demand their
 * parameters and, invoked from a menu entry, raise `Cannot read properties of undefined (reading
 * 'some')`: tried. And we decide the merge anyway — we refuse the ambiguous cases instead of
 * choosing them, and the rewritten text goes back to not verified.
 */
export type ColumnOp =
  | 'split'
  | 'join'
  | 'normalize'
  | 'fractions'
  | 'upper'
  | 'lower'
  | 'title'
  | 'fill'
  | 'merge'
  | 'unmerge'

const COLUMN_COMMANDS: { op: ColumnOp; id: string; title: string; order: number }[] = [
  {
    op: 'split',
    id: 'tabularium.command.split-column',
    title: 'tabularium.splitColumn',
    order: 200,
  },
  { op: 'join', id: 'tabularium.command.join-column', title: 'tabularium.joinColumn', order: 201 },
  {
    op: 'normalize',
    id: 'tabularium.command.normalize-spaces',
    title: 'tabularium.normalizeSpaces',
    order: 202,
  },
  { op: 'upper', id: 'tabularium.command.case-upper', title: 'tabularium.caseUpper', order: 203 },
  { op: 'lower', id: 'tabularium.command.case-lower', title: 'tabularium.caseLower', order: 204 },
  { op: 'title', id: 'tabularium.command.case-title', title: 'tabularium.caseTitle', order: 205 },
  { op: 'fill', id: 'tabularium.command.fill-down', title: 'tabularium.fillDown', order: 206 },
  { op: 'merge', id: 'tabularium.command.merge-cells', title: 'tabularium.merge', order: 207 },
  { op: 'unmerge', id: 'tabularium.command.unmerge-cell', title: 'tabularium.unmerge', order: 208 },
]

/**
 * The operations on rows and columns: **structure**, not text.
 *
 * They are ours and not Univer's because only `lib/grid.ts` knows what happens to a merged cell
 * that crosses the point and how `vlines`/`hlines`/`phantom_cols` follow: the same functions as
 * `insertBoundary`/`dropBoundary`, but on the number of tracks instead of on the pixel. Inserting
 * a row or a column is how a header or a column the model missed is corrected.
 */
export type TrackOp =
  | 'insertRowAbove'
  | 'insertRowBelow'
  | 'deleteRow'
  | 'insertColLeft'
  | 'insertColRight'
  | 'deleteCol'

type HeaderOp = 'saveHeader' | 'applyHeader'

const HEADER_COMMANDS: { op: HeaderOp; id: string; title: string; order: number }[] = [
  {
    op: 'saveHeader',
    id: 'tabularium.command.save-known-header',
    title: 'tabularium.saveKnownHeader',
    order: 50,
  },
  {
    op: 'applyHeader',
    id: 'tabularium.command.apply-known-header',
    title: 'tabularium.applyKnownHeader',
    order: 51,
  },
]

const TRACK_COMMANDS: { op: TrackOp; id: string; title: string; order: number }[] = [
  {
    op: 'insertRowAbove',
    id: 'tabularium.command.insert-row-above',
    title: 'tabularium.insertRowAbove',
    order: 100,
  },
  {
    op: 'insertRowBelow',
    id: 'tabularium.command.insert-row-below',
    title: 'tabularium.insertRowBelow',
    order: 101,
  },
  {
    op: 'deleteRow',
    id: 'tabularium.command.delete-row',
    title: 'tabularium.deleteRow',
    order: 102,
  },
  {
    op: 'insertColLeft',
    id: 'tabularium.command.insert-col-left',
    title: 'tabularium.insertColLeft',
    order: 103,
  },
  {
    op: 'insertColRight',
    id: 'tabularium.command.insert-col-right',
    title: 'tabularium.insertColRight',
    order: 104,
  },
  {
    op: 'deleteCol',
    id: 'tabularium.command.delete-col',
    title: 'tabularium.deleteCol',
    order: 105,
  },
]

/**
 * The labels Univer draws in its menu: they are registered in its language, otherwise the key
 * would appear in place of the entry.
 */
const LABELS_IT = {
  saveKnownHeader: 'Salva intestazione selezionata…',
  applyKnownHeader: 'Sostituisci con intestazione nota…',
  verify: 'Segna come verificata',
  unverify: 'Segna come non verificata',
  insertRowAbove: 'Inserisci una riga sopra',
  insertRowBelow: 'Aggiungi una riga',
  deleteRow: 'Elimina la riga',
  insertColLeft: 'Inserisci una colonna a sinistra',
  insertColRight: 'Aggiungi una colonna',
  deleteCol: 'Elimina la colonna',
  splitColumn: 'Separa per separatore…',
  joinColumn: 'Unisci con la colonna a destra',
  normalizeSpaces: 'Normalizza gli spazi',
  caseUpper: 'Maiuscole',
  caseLower: 'Minuscole',
  caseTitle: 'Iniziale maiuscola',
  fillDown: 'Propaga il valore verso il basso',
  merge: 'Unisci le celle',
  unmerge: 'Separa la cella unita',
  definedNameInput: 'Riferimento cella o intervallo',
  definedNameTrigger: 'Nomi definiti',
}
const LABELS_EN = {
  saveKnownHeader: 'Save selected header…',
  applyKnownHeader: 'Replace with known header…',
  verify: 'Mark as verified',
  unverify: 'Mark as not verified',
  insertRowAbove: 'Insert row above',
  insertRowBelow: 'Add a row',
  deleteRow: 'Delete row',
  insertColLeft: 'Insert column left',
  insertColRight: 'Add a column',
  deleteCol: 'Delete column',
  splitColumn: 'Split by separator…',
  joinColumn: 'Merge with the column to the right',
  normalizeSpaces: 'Normalize spaces',
  caseUpper: 'Uppercase',
  caseLower: 'Lowercase',
  caseTitle: 'Capitalize',
  fillDown: 'Fill the value down',
  merge: 'Merge cells',
  unmerge: 'Unmerge the cell',
  definedNameInput: 'Cell or range reference',
  definedNameTrigger: 'Defined names',
}
const LABELS_FR = {
  saveKnownHeader: 'Enregistrer l’en-tête sélectionné…',
  applyKnownHeader: 'Remplacer par un en-tête connu…',
  verify: 'Marquer comme vérifiée',
  unverify: 'Marquer comme non vérifiée',
  insertRowAbove: 'Insérer une ligne au-dessus',
  insertRowBelow: 'Ajouter une ligne',
  deleteRow: 'Supprimer la ligne',
  insertColLeft: 'Insérer une colonne à gauche',
  insertColRight: 'Ajouter une colonne',
  deleteCol: 'Supprimer la colonne',
  splitColumn: 'Séparer par séparateur…',
  joinColumn: 'Fusionner avec la colonne à droite',
  normalizeSpaces: 'Normaliser les espaces',
  caseUpper: 'Majuscules',
  caseLower: 'Minuscules',
  caseTitle: 'Initiale majuscule',
  fillDown: 'Propager la valeur vers le bas',
  merge: 'Fusionner les cellules',
  unmerge: 'Séparer la cellule fusionnée',
  definedNameInput: 'Référence de cellule ou de plage',
  definedNameTrigger: 'Noms définis',
}

/**
 * Univer's native commands we hide.
 *
 * They do what ours do (insert/delete row and column, freeze, protect) but operate on Univer's
 * grid without touching our model: `header_rows`, `phantom_cols`, `misprints`. Two entries for
 * the same gesture, one of them wrong, is exactly the confusion to remove.
 */
const HIDDEN_NATIVE_MENUS = {
  // Cells are text as printed: turning "1,837" into a number would rewrite the source.
  'sheet.command.text-to-number': { hidden: true },
  // The header menus also expose direct commands, outside the submenus.
  'sheet.command.insert-row-before': { hidden: true },
  'sheet.command.insert-row-after': { hidden: true },
  'sheet.command.insert-multi-rows-above': { hidden: true },
  'sheet.command.insert-multi-rows-after': { hidden: true },
  'sheet.command.insert-col-before': { hidden: true },
  'sheet.command.insert-col-after': { hidden: true },
  'sheet.command.insert-multi-cols-before': { hidden: true },
  'sheet.command.insert-multi-cols-right': { hidden: true },
  'sheet.command.remove-row-confirm': { hidden: true },
  'sheet.command.remove-col-confirm': { hidden: true },
  'sheet.menu.row-insert': { hidden: true },
  'sheet.menu.col-insert': { hidden: true },
  'sheet.menu.cell-insert': { hidden: true },
  'sheet.menu.delete': { hidden: true },
  'sheet.menu.sheet-frozen': { hidden: true },
  'sheet.column-header-menu.sheet-frozen': { hidden: true },
  'sheet.row-header-menu.sheet-frozen': { hidden: true },
  'sheet.contextMenu.permission': { hidden: true },
}

type UniverLocaleType = LocaleType.EN_US | LocaleType.FR_FR | LocaleType.IT_IT
type UniverLocaleBundle = Record<string, unknown>
type UniverLocaleLoader = () => Promise<UniverLocaleBundle>

const SUPPORTED_UNIVER_LOCALES: UniverLocaleType[] = [
  LocaleType.EN_US,
  LocaleType.FR_FR,
  LocaleType.IT_IT,
]

const DEFAULT_UNIVER_LOCALE_LOADERS: Record<UniverLocaleType, UniverLocaleLoader> = {
  [LocaleType.EN_US]: () =>
    import('@univerjs/preset-sheets-core/locales/en-US').then(
      (m) => m.default as UniverLocaleBundle,
    ),
  [LocaleType.FR_FR]: () =>
    import('@univerjs/preset-sheets-core/locales/fr-FR').then(
      (m) => m.default as UniverLocaleBundle,
    ),
  [LocaleType.IT_IT]: () =>
    import('@univerjs/preset-sheets-core/locales/it-IT').then(
      (m) => m.default as UniverLocaleBundle,
    ),
}

let activeUniverLocaleLoaders: Record<UniverLocaleType, UniverLocaleLoader> = {
  ...DEFAULT_UNIVER_LOCALE_LOADERS,
}
const univerLocaleCache: Partial<Record<UniverLocaleType, UniverLocaleBundle>> = {}
const univerLocaleInFlight: Partial<Record<UniverLocaleType, Promise<UniverLocaleBundle>>> = {}

/** Load and cache a single Univer locale pack, deduplicating in-flight imports. */
function loadUniverLocale(type: UniverLocaleType): Promise<UniverLocaleBundle> {
  const cached = univerLocaleCache[type]
  if (cached) return Promise.resolve(cached)
  const pending = univerLocaleInFlight[type]
  if (pending) return pending
  const promise = activeUniverLocaleLoaders[type]()
    .then((bundle) => {
      univerLocaleCache[type] = bundle
      return bundle
    })
    .finally(() => {
      delete univerLocaleInFlight[type]
    })
  univerLocaleInFlight[type] = promise
  return promise
}

/** Internal hooks for deterministic async/cache/error unit tests. */
export const __testing = {
  resetLocaleCache(loadersOverride?: Partial<Record<UniverLocaleType, UniverLocaleLoader>>): void {
    for (const type of SUPPORTED_UNIVER_LOCALES) {
      delete univerLocaleCache[type]
      delete univerLocaleInFlight[type]
    }
    activeUniverLocaleLoaders = { ...DEFAULT_UNIVER_LOCALE_LOADERS, ...loadersOverride }
  },
  restoreLoaders(): void {
    activeUniverLocaleLoaders = { ...DEFAULT_UNIVER_LOCALE_LOADERS }
  },
}

/**
 * Univer's language follows the app's: the sheet must not speak Italian inside an English
 * interface.
 */
function univerLanguage(locale: string): {
  type: UniverLocaleType
  labels: typeof LABELS_IT
} {
  if (locale.startsWith('en')) {
    return { type: LocaleType.EN_US, labels: LABELS_EN }
  }
  if (locale.startsWith('fr')) {
    return { type: LocaleType.FR_FR, labels: LABELS_FR }
  }
  return { type: LocaleType.IT_IT, labels: LABELS_IT }
}

/**
 * The range chosen in the sheet: whole, it serves the merge; its first column alone, the column
 * operations.
 */
export interface SheetSelection {
  startRow: number
  startColumn: number
  endRow: number
  endColumn: number
}

/**
 * The imperative bridge to replace the sheet's content without unmounting it. It serves the
 * structural operations: changing rows, columns and merges must not reset scroll, selection or
 * the history visible to the annotator.
 */
export interface UniverController {
  applyGrid: (grid: TableGrid) => boolean
  /** Selects a cell and scrolls it into view (the consensus *Next cell*). */
  select: (row: number, column: number) => boolean
  /** True while a cell is being typed in: shortcuts must not act on its old text. */
  isEditing: () => boolean
  /** Takes the value being typed into the grid, before it is saved or closed. */
  commit: () => Promise<void>
  /** Insert or append text into the active cell (for the project virtual keyboard). */
  insertText: (text: string) => boolean
}

export type CellShadingKind = 'suspect' | 'verified' | 'partly' | 'disagree' | 'resolved'

/**
 * Draws a compact, non-color geometric marker on the canvas for each of the five cell states
 * (WCAG 2.2 SC 1.4.1) without mutating Univer's workbook document model.
 */
export function drawCellStateMarker(
  ctx: UniverRenderingContext,
  kind: CellShadingKind,
  x: number,
  y: number,
  w: number,
  h: number,
  stroke: string | null,
) {
  if (w <= 2 || h <= 2) return
  ctx.save()
  const accent =
    stroke ??
    (kind === 'verified'
      ? '#0a6c3d'
      : kind === 'disagree'
        ? '#a3000e'
        : kind === 'resolved'
          ? '#7c3aed'
          : '#8a5a00')
  ctx.strokeStyle = accent
  ctx.fillStyle = accent

  if (kind === 'suspect') {
    ctx.setLineDash([4, 3])
    ctx.lineWidth = 1.5
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2)
    ctx.setLineDash([])
    ctx.fillRect(x + 2, y + 2, 2, Math.min(8, Math.max(3, h - 4)))
  } else if (kind === 'verified') {
    ctx.setLineDash([])
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(x + w - 10, y + 5)
    ctx.lineTo(x + w - 7, y + 8)
    ctx.lineTo(x + w - 3, y + 3)
    ctx.stroke()
  } else if (kind === 'partly') {
    ctx.setLineDash([2, 2])
    ctx.lineWidth = 1.5
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2)
    ctx.setLineDash([])
    ctx.beginPath()
    ctx.arc(x + w - 5, y + 5, 2.2, 0, Math.PI * 2)
    ctx.stroke()
  } else if (kind === 'disagree') {
    ctx.setLineDash([])
    ctx.lineWidth = 2
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2)
    ctx.beginPath()
    ctx.moveTo(x + w - 8, y + 1)
    ctx.lineTo(x + w - 1, y + 1)
    ctx.lineTo(x + w - 1, y + 8)
    ctx.closePath()
    ctx.fill()
  } else if (kind === 'resolved') {
    ctx.setLineDash([])
    ctx.lineWidth = 1.5
    ctx.strokeRect(x + 1, y + 1, w - 2, h - 2)
    ctx.beginPath()
    ctx.moveTo(x + w - 5, y + 2)
    ctx.lineTo(x + w - 2, y + 5)
    ctx.lineTo(x + w - 5, y + 8)
    ctx.lineTo(x + w - 8, y + 5)
    ctx.closePath()
    ctx.fill()
  }
  ctx.restore()
}

/**
 * A tint over a set of cells — the suspects of the arithmetic checks, those the annotator
 * verified — painted **on the canvas** and not in the document: a style written with Univer's
 * commands would enter its history (Ctrl+Z would remove the highlight) and the saved model. The
 * layer sits above the cells' background (21) and below the text (45): the digit to check stays
 * legible.
 */
export class CellShading extends SheetExtension {
  protected override Z_INDEX = 30
  constructor(
    override uKey: string,
    private cells: [number, number][],
    private fill: string,
    private stroke: string | null,
    private kind: CellShadingKind,
  ) {
    super()
  }
  override draw(ctx: UniverRenderingContext, _scale: IScale, skeleton: SpreadsheetSkeleton) {
    ctx.save()
    for (const [r, c] of this.cells) {
      const cell = skeleton.getCellWithCoordByIndex(r, c, false)
      const box = cell.isMerged || cell.isMergedMainCell ? cell.mergeInfo : cell
      const w = box.endX - box.startX
      const h = box.endY - box.startY
      ctx.fillStyle = this.fill
      ctx.fillRect(box.startX, box.startY, w, h)
      drawCellStateMarker(ctx, this.kind, box.startX, box.startY, w, h, this.stroke)
    }
    ctx.restore()
  }
}

/** Concise active-cell state summary for the adjacent `aria-live="polite"` status strip. */
export function describeActiveCell(
  row: number,
  col: number,
  grid: TableGrid,
  suspects: [number, number][],
  disagreements: Disagreements,
  t: (key: string, vars?: Record<string, string | number>) => string,
): string {
  const hasCoord = (list: [number, number][]) => list.some(([r, c]) => r === row && c === col)
  const cell = grid.cells.find((item) => item.r === row && item.c === col)
  const hasText = Boolean(cell && (cell.text ?? '').trim() !== '')
  const states: string[] = [
    !hasText
      ? t('common.cellStateEmpty')
      : cell?.verified
        ? t('common.cellStateVerified')
        : t('common.cellStateUnverified'),
  ]
  if (hasCoord(suspects)) states.push(t('common.cellStateSuspect'))
  if (hasCoord(disagreements.disagree)) states.push(t('common.cellStateDisagree'))
  else if (hasCoord(disagreements.partly)) states.push(t('common.cellStatePartly'))
  if (hasCoord(disagreements.resolved)) states.push(t('common.cellStateResolved'))
  return t('common.cellStatus', { row: row + 1, col: col + 1, states: states.join(', ') })
}

/** The cells the annotator confirmed, for the green tint. */
function verifiedCells(grid: TableGrid): [number, number][] {
  return grid.cells
    .filter((cell) => cell.verified && (cell.text ?? '').trim() !== '')
    .map((cell) => [cell.r, cell.c])
}

/** The sheet's canvas is taller than the formula bar. */
function sheetCanvas(host: HTMLElement): HTMLCanvasElement | null {
  return Array.from(host.querySelectorAll('canvas')).find((c) => c.clientHeight > 60) ?? null
}

/**
 * Two-stage Escape handler for the embedded Univer surface (WCAG F10):
 * 1. Cancel an active cell edit or hide an open Univer context menu, keeping focus in the grid.
 * 2. When neither is active, blur the Univer host and move focus to the registered exit target
 *    (workspace toolbar or enclosing modal close button), stopping propagation so the enclosing
 *    modal does not close on the same keypress.
 */
export function attachSheetEscapeHandlers(
  container: HTMLElement,
  options: {
    isEditing: () => boolean
    isContextMenuOpen: () => boolean
    hideContextMenu: () => void
    onEscapeExit?: () => void
  },
): () => void {
  let escapeWasEditing = false
  let escapeWasInSheet = false
  let escapeWasContextMenu = false

  const onEscapeCapture = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return
    escapeWasEditing = options.isEditing()
    escapeWasInSheet =
      container.contains(document.activeElement) ||
      (event.target instanceof Node && container.contains(event.target))
    escapeWasContextMenu = options.isContextMenuOpen()
  }

  const onEscape = (event: KeyboardEvent) => {
    if (event.key !== 'Escape' || (!escapeWasEditing && !escapeWasInSheet && !escapeWasContextMenu))
      return
    const wasEditing = escapeWasEditing
    const wasContextMenu = escapeWasContextMenu
    const wasInSheet = escapeWasInSheet
    escapeWasEditing = false
    escapeWasInSheet = false
    escapeWasContextMenu = false

    if (wasContextMenu) {
      options.hideContextMenu()
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (wasEditing) {
      event.preventDefault()
      event.stopPropagation()
      return
    }
    if (wasInSheet) {
      event.preventDefault()
      event.stopPropagation()
      if (
        document.activeElement instanceof HTMLElement &&
        container.contains(document.activeElement)
      ) {
        document.activeElement.blur()
      }
      if (options.onEscapeExit) {
        options.onEscapeExit()
      } else {
        const modalClose = container
          .closest('[role="dialog"]')
          ?.querySelector<HTMLElement>('[data-modal-close="true"]')
        modalClose?.focus()
      }
    }
  }

  container.addEventListener('keydown', onEscapeCapture, true)
  container.addEventListener('keydown', onEscape)
  return () => {
    container.removeEventListener('keydown', onEscapeCapture, true)
    container.removeEventListener('keydown', onEscape)
  }
}

export interface FormulaBarA11yLabels {
  definedNameInput: string
  definedNameTrigger: string
}

function setAttrIfChanged(element: Element, name: string, value: string): void {
  if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value)
  }
}

function isDefinedNameTriggerDisabled(
  trigger: HTMLAnchorElement,
  input: HTMLInputElement | null,
): boolean {
  return Boolean(
    input?.disabled ||
      trigger.hasAttribute('disabled') ||
      trigger.hasAttribute('data-disabled') ||
      trigger.getAttribute('aria-disabled') === 'true' ||
      trigger.classList.contains('univer-cursor-not-allowed'),
  )
}

/**
 * Patches the UniverJS formula-bar defined-name box (`[data-u-comp="defined-name"]`) so its
 * `<input type="text">` and icon-only `<a>` popover trigger expose valid ARIA roles, localized
 * accessible names, disabled-aware tab order, and keyboard activation (WCAG 2.2 SC 4.1.2, 1.3.1,
 * and 3.3.2).
 */
export function attachFormulaBarA11yPatch(
  container: HTMLElement,
  labels: FormulaBarA11yLabels,
): () => void {
  const triggerListeners = new Map<HTMLAnchorElement, (event: KeyboardEvent) => void>()

  const patch = () => {
    for (const [trigger, listener] of triggerListeners) {
      if (!container.contains(trigger)) {
        trigger.removeEventListener('keydown', listener)
        triggerListeners.delete(trigger)
      }
    }

    const boxes = container.querySelectorAll<HTMLElement>('[data-u-comp="defined-name"]')
    for (const box of boxes) {
      const input = box.querySelector<HTMLInputElement>('input[type="text"]')
      if (input) {
        setAttrIfChanged(input, 'aria-label', labels.definedNameInput)
      }

      const trigger = box.querySelector<HTMLAnchorElement>('a[data-slot="popover-trigger"]')
      if (trigger) {
        const disabled = isDefinedNameTriggerDisabled(trigger, input)
        setAttrIfChanged(trigger, 'role', 'button')
        setAttrIfChanged(trigger, 'aria-label', labels.definedNameTrigger)
        setAttrIfChanged(trigger, 'tabindex', disabled ? '-1' : '0')

        if (!triggerListeners.has(trigger)) {
          const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Enter' && event.key !== ' ' && event.key !== 'Spacebar') return
            const currentInput = box.querySelector<HTMLInputElement>('input[type="text"]')
            if (isDefinedNameTriggerDisabled(trigger, currentInput)) return
            event.preventDefault()
            trigger.click()
          }
          trigger.addEventListener('keydown', onKeyDown)
          triggerListeners.set(trigger, onKeyDown)
        }
      }
    }
  }

  patch()

  const observer = new MutationObserver(() => {
    patch()
  })
  observer.observe(container, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['disabled', 'aria-disabled', 'data-disabled', 'class'],
  })

  return () => {
    observer.disconnect()
    for (const [trigger, listener] of triggerListeners) {
      trigger.removeEventListener('keydown', listener)
    }
    triggerListeners.clear()
  }
}

export interface Disagreements {
  partly: [number, number][]
  disagree: [number, number][]
  resolved: [number, number][]
}

const NO_DISAGREEMENTS: Disagreements = { partly: [], disagree: [], resolved: [] }
/** Right-click slots for quick values: one per compared model (at most six). */
const CHOICE_SLOTS = 6

interface UniverSheetProps {
  /** The starting model: it is loaded once, then Univer is in command. */
  grid: TableGrid
  /** Called at every real change (cells, merges, dimensions). */
  onGridChange: (grid: TableGrid, beforeEdit?: TableGrid) => void
  /** Invoked by a column operation entry, with the current selection. */
  onColumnOp: (op: ColumnOp, selection: SheetSelection) => void
  /** Invoked by an entry on rows/columns (structure), with the current selection. */
  onTrackOp: (op: TrackOp, selection: SheetSelection) => void
  /** Save or apply a known header to the current selection. */
  onSaveHeader?: (selection: SheetSelection) => void
  onApplyHeader?: (selection: SheetSelection) => void
  /** Cells to highlight (arithmetic checks), [row, column]. */
  suspects?: [number, number][]
  /** The active cell, to say next to the sheet why it is highlighted. */
  onSelectionChange?: (selection: SheetSelection) => void
  /** Controller mounted with the sheet; `null` while it is not ready. */
  onControllerChange?: (controller: UniverController | null) => void
  /** Undo/redo owned by the workspace's snapshot history. */
  onUndo?: () => void
  onRedo?: () => void
  /** Shows the skeleton only until the sheet's canvas is ready. */
  intro?: boolean
  /** Cells where the compared models disagree (consensus), painted under the checks;
   *  `resolved` are disputed cells the user has since edited or verified. */
  disagreements?: Disagreements
  /** Quick values offered on right click for a cell (consensus: each model's reading). */
  cellChoices?: (row: number, column: number) => CellChoice[]
  /** Called with the chosen quick value just before it is written into the cell. */
  onCellChoice?: (row: number, column: number, choice: CellChoice) => void
  /** Called when Escape exits the grid with no active edit or context menu. */
  onEscapeExit?: () => void
}

/** A quick value for a cell; `model` names the compared model it comes from. */
export interface CellChoice {
  label: string
  value: string
  model?: string
}

export default function UniverSheet({
  grid,
  onGridChange,
  onColumnOp,
  onTrackOp,
  onSaveHeader,
  onApplyHeader,
  suspects,
  onSelectionChange,
  onControllerChange,
  onUndo,
  onRedo,
  intro = false,
  disagreements,
  cellChoices,
  onCellChoice,
  onEscapeExit,
}: UniverSheetProps) {
  const { t, locale } = useI18n()
  const host = useRef<HTMLDivElement | null>(null)
  const [failed, setFailed] = useState(false)
  const [ready, setReady] = useState(!intro)
  // No decorative wait after the sheet is ready.
  const [skeletonGone, setSkeletonGone] = useState(!intro)
  const [activeCoord, setActiveCoord] = useState<{ r: number; c: number }>({ r: 0, c: 0 })
  const [, setGridRev] = useState(0)
  const gridRef = useRef(grid)
  const changeRef = useRef(onGridChange)
  changeRef.current = onGridChange
  const opRef = useRef(onColumnOp)
  opRef.current = onColumnOp
  const trackOpRef = useRef(onTrackOp)
  trackOpRef.current = onTrackOp
  const saveHeaderRef = useRef(onSaveHeader)
  saveHeaderRef.current = onSaveHeader
  const applyHeaderRef = useRef(onApplyHeader)
  applyHeaderRef.current = onApplyHeader
  const selectRef = useRef(onSelectionChange)
  selectRef.current = onSelectionChange
  const controllerChangeRef = useRef(onControllerChange)
  controllerChangeRef.current = onControllerChange
  const undoRef = useRef(onUndo)
  undoRef.current = onUndo
  const redoRef = useRef(onRedo)
  redoRef.current = onRedo
  const applyingGridRef = useRef(false)
  /** Repaints the suspect cells; `null` until the sheet is mounted. */
  const paintRef = useRef<((cells: [number, number][]) => void) | null>(null)
  const suspectsRef = useRef(suspects ?? [])
  suspectsRef.current = suspects ?? []
  const disagreementsRef = useRef(disagreements ?? NO_DISAGREEMENTS)
  disagreementsRef.current = disagreements ?? NO_DISAGREEMENTS
  const paintDisagreementsRef = useRef<((value: Disagreements) => void) | null>(null)
  const choicesRef = useRef(cellChoices)
  choicesRef.current = cellChoices
  const onChoiceRef = useRef(onCellChoice)
  onChoiceRef.current = onCellChoice
  const escapeExitRef = useRef(onEscapeExit)
  escapeExitRef.current = onEscapeExit

  useEffect(() => {
    const container = host.current
    if (!container) return
    let univer: Univer | null = null
    let unsubscribe: { dispose?: () => void } | null = null
    let selectionListener: { dispose: () => void } | null = null
    let editStartedListener: { dispose: () => void } | null = null
    let editListener: { dispose: () => void } | null = null
    let disposeSheetGestures: (() => void) | null = null
    let disposeFormulaBarA11y: (() => void) | null = null
    let cancelled = false
    let readyTimeout: number | undefined
    let apiRef: FUniver | null = null
    /**
     * Stable state before the edit: Univer can emit several commands during the same gesture,
     * but the undo must go back to before the gesture and not to an intermediate state
     * already marked as not verified.
     */
    let editBase: TableGrid | null = null
    const language = univerLanguage(locale)

    /**
     * It must be registered before `createUniver`: the engine installs its own shortcuts on
     * `window` and, if it arrived first, it would run the native undo on the document instead of
     * the table's history.
     */
    const onUndoRedo = (event: KeyboardEvent) => {
      if (!apiRef || (!event.ctrlKey && !event.metaKey) || event.altKey) return
      const key = event.key.toLowerCase()
      if (key !== 'z' && key !== 'y') return
      const target = event.target
      if (
        target instanceof HTMLElement &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      )
        return
      event.preventDefault()
      event.stopImmediatePropagation()
      if (key === 'y' || (key === 'z' && event.shiftKey)) redoRef.current?.()
      else undoRef.current?.()
    }
    window.addEventListener('keydown', onUndoRedo, true)

    // Start loading only the active Univer locale pack immediately so the dynamic chunk fetch
    // overlaps with waiting one animation frame for modal layout to settle.
    const localePromise = loadUniverLocale(language.type)
    let frame = 0
    const nextFrame = new Promise<void>((resolve) => {
      frame = requestAnimationFrame(() => resolve())
    })

    void (async () => {
      try {
        const [localeBundle] = await Promise.all([localePromise, nextFrame])
        if (cancelled) return
        const created = createUniver({
          locale: language.type,
          locales: {
            [language.type]: mergeLocales(localeBundle, { tabularium: language.labels }),
          },
          presets: [
            UniverSheetsCorePreset({
              container,
              // The header stays only for the formula bar: it shows the active cell's whole
              // content, as in Excel, where the narrow column truncates it. No toolbar.
              header: true,
              toolbar: false,
              formulaBar: true,
              footer: false,
              // The native structure commands are redundant with ours (see the constant): they
              // are hidden.
              menu: HIDDEN_NATIVE_MENUS,
              // The cells are text by choice ("1,837" stays as printed): the "number stored as
              // text" warning and its green triangle would appear on every figure. In 0.25.1 the
              // message does not even have a translation and shows the raw key.
              sheets: { disableForceStringAlert: true, disableForceStringMark: true },
            }),
          ],
        })
        univer = created.univer
        disposeFormulaBarA11y = attachFormulaBarA11yPatch(container, language.labels)
        const api: FUniver = created.univerAPI
        apiRef = api
        api.createWorkbook(gridToUniver(gridRef.current))
        const injector = univer.__getInjector()
        const undoRedo = injector.get(IUndoRedoService)

        /**
         * Ctrl+wheel and the touchpad pinch reach the browser as wheel with ctrlKey. Without
         * stopping them here, Chrome zooms the whole page and the modal seems to change size
         * instead of the sheet alone. The listeners are on window in the capture phase: some
         * browsers deliver the gesture to the document instead of to the canvas under the
         * pointer.
         */
        let gestureBaseZoom = 1
        let touchBaseZoom = 1
        let touchStartDistance = 0
        const pointIsOverSheet = (x: number, y: number) => {
          const rect = container.getBoundingClientRect()
          return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
        }
        const eventIsOverSheet = (event: Event) => {
          const target = event.target
          if (target instanceof Node && container.contains(target)) return true
          const point = event as Event & { clientX?: number; clientY?: number }
          return typeof point.clientX === 'number' && typeof point.clientY === 'number'
            ? pointIsOverSheet(point.clientX, point.clientY)
            : false
        }
        const zoomSheet = (factor: number) => {
          const sheet = api.getActiveSheet()
          if (!sheet) return
          sheet.worksheet.zoom(Math.min(4, Math.max(0.1, sheet.worksheet.getZoom() * factor)))
        }
        const onSheetWheel = (event: WheelEvent) => {
          if ((!event.ctrlKey && !event.metaKey) || !eventIsOverSheet(event)) return
          event.preventDefault()
          event.stopPropagation()
          const unit =
            event.deltaMode === 1
              ? 16
              : event.deltaMode === 2
                ? Math.max(1, container.clientHeight)
                : 1
          zoomSheet(wheelZoomFactor(event.deltaY * unit))
        }
        const onGestureStart = (event: Event) => {
          if (
            typeof (event as Event & { scale?: number }).scale !== 'number' ||
            !eventIsOverSheet(event)
          )
            return
          event.preventDefault()
          event.stopPropagation()
          gestureBaseZoom = api.getActiveSheet()?.worksheet.getZoom() ?? 1
        }
        const onGestureChange = (event: Event) => {
          const scale = (event as Event & { scale?: number }).scale
          if (typeof scale !== 'number' || !eventIsOverSheet(event)) return
          event.preventDefault()
          event.stopPropagation()
          const sheet = api.getActiveSheet()
          if (sheet) sheet.worksheet.zoom(Math.min(4, Math.max(0.1, gestureBaseZoom * scale)))
        }
        const onSheetTouchStart = (event: TouchEvent) => {
          if (
            event.touches.length !== 2 ||
            !pointIsOverSheet(event.touches[0].clientX, event.touches[0].clientY)
          )
            return
          event.preventDefault()
          event.stopPropagation()
          touchBaseZoom = api.getActiveSheet()?.worksheet.getZoom() ?? 1
          touchStartDistance = Math.max(
            1,
            Math.hypot(
              event.touches[1].clientX - event.touches[0].clientX,
              event.touches[1].clientY - event.touches[0].clientY,
            ),
          )
        }
        const onSheetTouchMove = (event: TouchEvent) => {
          if (event.touches.length !== 2 || touchStartDistance <= 0) return
          event.preventDefault()
          event.stopPropagation()
          const distance = Math.max(
            1,
            Math.hypot(
              event.touches[1].clientX - event.touches[0].clientX,
              event.touches[1].clientY - event.touches[0].clientY,
            ),
          )
          const sheet = api.getActiveSheet()
          if (sheet)
            sheet.worksheet.zoom(
              Math.min(4, Math.max(0.1, (touchBaseZoom * distance) / touchStartDistance)),
            )
        }
        const onSheetTouchEnd = (event: TouchEvent) => {
          if (event.touches.length < 2) touchStartDistance = 0
        }
        window.addEventListener('wheel', onSheetWheel, { capture: true, passive: false })
        window.addEventListener('gesturestart', onGestureStart, { capture: true, passive: false })
        window.addEventListener('gesturechange', onGestureChange, { capture: true, passive: false })
        window.addEventListener('touchstart', onSheetTouchStart, { capture: true, passive: false })
        window.addEventListener('touchmove', onSheetTouchMove, { capture: true, passive: false })
        window.addEventListener('touchend', onSheetTouchEnd, { capture: true, passive: false })
        window.addEventListener('touchcancel', onSheetTouchEnd, { capture: true, passive: false })

        /**
         * Two-stage Escape: first cancel an active cell edit or hide an open Univer context menu;
         * second blur the Univer host and move focus to the registered toolbar or modal exit target.
         */
        const disposeEscape = attachSheetEscapeHandlers(container, {
          isEditing: () => Boolean(api.getActiveWorkbook()?.isCellEditing()),
          isContextMenuOpen: () => contextMenus.visible,
          hideContextMenu: () => contextMenus.hideContextMenu(),
          onEscapeExit: () => escapeExitRef.current?.(),
        })
        disposeSheetGestures = () => {
          window.removeEventListener('wheel', onSheetWheel, true)
          window.removeEventListener('gesturestart', onGestureStart, true)
          window.removeEventListener('gesturechange', onGestureChange, true)
          window.removeEventListener('touchstart', onSheetTouchStart, true)
          window.removeEventListener('touchmove', onSheetTouchMove, true)
          window.removeEventListener('touchend', onSheetTouchEnd, true)
          window.removeEventListener('touchcancel', onSheetTouchEnd, true)
          disposeEscape()
        }

        // Ready when the sheet's canvas (not the formula bar's, which arrives first) has taken
        // its dimensions, plus one frame to draw it. A cap at 2 s: in a background tab the frames
        // are suspended, and the sheet must not stay invisible.
        let revealed = false
        const markReady = () => {
          if (cancelled || revealed) return
          revealed = true
          setReady(true)
          setSkeletonGone(true)
        }
        const waitCanvas = (attempt = 0) => {
          if (cancelled) return
          if (sheetCanvas(container) || attempt > 90) requestAnimationFrame(markReady)
          else requestAnimationFrame(() => waitCanvas(attempt + 1))
        }
        waitCanvas()
        readyTimeout = window.setTimeout(markReady, 2000)

        // One extension per tint: when the cells change, the old one is removed (which makes the
        // sheet "dirty") and the new one is registered. Right after the document is created the
        // rendering unit does not exist yet: it is retried on the next frames. The highlight is a
        // help and must never prevent the sheet from mounting.
        const painter = (
          uKey: string,
          fill: string,
          stroke: string | null,
          kind: CellShadingKind,
          latest: () => [number, number][],
        ) => {
          let shading: { dispose: () => void } | null = null
          const paint = (cells: [number, number][], attempt = 0) => {
            const unitId = api.getActiveWorkbook()?.getId()
            if (!unitId || cancelled) return
            try {
              shading?.dispose()
              shading = api.registerSheetMainExtension(
                unitId,
                new CellShading(uKey, cells, fill, stroke, kind),
              )
            } catch {
              shading = null
              if (attempt < 30) requestAnimationFrame(() => paint(latest(), attempt + 1))
            }
          }
          return paint
        }
        const paintSuspects = painter(
          'tabularium-suspects',
          'rgba(232, 161, 0, 0.16)',
          '#e8a100',
          'suspect',
          () => suspectsRef.current,
        )
        const paintVerified = painter(
          'tabularium-verified',
          'rgba(46, 125, 50, 0.12)',
          null,
          'verified',
          () => verifiedCells(gridRef.current),
        )
        // Consensus: the models' disagreement, under the arithmetic checks (amber
        // frame) and distinct from them: a light amber fill for "partly", a red
        // fill and frame for "disagree".
        const paintPartly = painter(
          'tabularium-consensus-partly',
          'rgba(232, 161, 0, 0.2)',
          null,
          'partly',
          () => disagreementsRef.current.partly,
        )
        const paintDisagree = painter(
          'tabularium-consensus-disagree',
          'rgba(163, 0, 14, 0.14)',
          '#a3000e',
          'disagree',
          () => disagreementsRef.current.disagree,
        )
        // Verdigris: a disputed cell the user has already corrected or verified.
        const paintResolved = painter(
          'tabularium-consensus-resolved',
          'rgba(31, 107, 94, 0.16)',
          '#1f6b5e',
          'resolved',
          () => disagreementsRef.current.resolved,
        )
        paintDisagreementsRef.current = (value) => {
          paintPartly(value.partly)
          paintDisagree(value.disagree)
          paintResolved(value.resolved)
        }
        paintDisagreementsRef.current(disagreementsRef.current)
        paintRef.current = (cells) => paintSuspects(cells)
        paintSuspects(suspectsRef.current)
        paintVerified(verifiedCells(gridRef.current))

        // Fingerprint of what is already known: it recognises the commands that changed nothing
        // (selection, scroll, a click on a cell).
        let known = univerGridSignature(gridRef.current)
        // Only data mutations rebuild the model; selection and scroll stay at the cost of the
        // view, without a complete snapshot.
        unsubscribe = api.addEvent(api.Event.CommandExecuted, (command) => {
          if (applyingGridRef.current) return
          if (!commandAffectsGrid(command.id)) return
          const data = api.getActiveWorkbook()?.save()
          if (!data) return
          const next = univerToGrid(data, gridRef.current)
          const signature = univerGridSignature(next)
          if (signature === known) return
          known = signature
          gridRef.current = next
          changeRef.current(next, editBase ?? undefined)
          // The visible history is the workspace's. Keeping the native stack alive too would mean
          // having two different "Undo"s: one can rebuild the sheet and the other cannot.
          undoRedo.clearUndoRedo(api.getActiveWorkbook()?.getId() ?? '')
          // A rewritten cell loses its verification: the tint follows it.
          paintVerified(verifiedCells(next))
          refreshActive()
        })

        // Univer's frame has no merge in the context menu (it is in the toolbar, which is not
        // here): the entry is added reusing its commands, while the visible history stays the
        // workspace's.
        const commands = injector.get(ICommandService)
        const contextMenus = injector.get(IContextMenuService)

        // The selection is read at the time of the command: the menu opens on a choice that
        // changes, and a range is needed whole (to merge) or only its first column (for the
        // column operations).
        const selection = () => {
          const range = api.getActiveSheet()?.worksheet.getSelection()?.getActiveRange()?.getRange()
          return {
            startRow: range?.startRow ?? 0,
            startColumn: range?.startColumn ?? 0,
            endRow: range?.endRow ?? 0,
            endColumn: range?.endColumn ?? 0,
          }
        }

        // ✓ / ✕: the verification is metadata of ours, not a Univer command. It is updated here,
        // where the copy of the model the sheet uses for comparisons lives; otherwise the next
        // edit would erase it. The state of the active cell (verified, no, empty = null) lights
        // the ✓ in the formula bar.
        const active = { value: null as boolean | null, listeners: new Set<() => void>() }
        // The selection event carries the new cell: the sheet's "active" selection at that moment
        // is still the previous one.
        const refreshActive = (range: { startRow: number; startColumn: number } = selection()) => {
          const { startRow, startColumn } = range
          setActiveCoord((prev) =>
            prev.r === startRow && prev.c === startColumn ? prev : { r: startRow, c: startColumn },
          )
          setGridRev((n) => n + 1)
          const cell = gridRef.current.cells.find((c) => c.r === startRow && c.c === startColumn)
          const value = cell && (cell.text ?? '').trim() !== '' ? Boolean(cell.verified) : null
          if (value === active.value) return
          active.value = value
          active.listeners.forEach((listener) => {
            listener()
          })
        }

        /**
         * Replace text, merges and dimensions while keeping the view mounted. All the commands go
         * through Univer's same undo stack as a single step; the functional history, however,
         * stays the workspace's, which also preserves `source`/`verified` per cell.
         */
        const applyGrid = (next: TableGrid): boolean => {
          const workbook = api.getActiveWorkbook()
          const sheet = workbook?.getActiveSheet()
          if (!workbook || !sheet) return false

          const snapshot = gridToUniver(next)
          const source = snapshot.sheets?.[UNIVER_SHEET_ID]
          const rows = Math.max(1, source?.rowCount ?? next.rows)
          const cols = Math.max(1, source?.columnCount ?? next.cols)
          const header = Math.min(Math.max(0, next.header_rows ?? 0), rows)
          const cellData = source?.cellData ?? {}
          const matrix: ICellData[][] = Array.from({ length: rows }, (_, r) =>
            Array.from({ length: cols }, (_, c) => ({ ...(cellData[r]?.[c] ?? {}) })),
          )
          const before = sheet.getSelection()?.getActiveRange()?.getRange() ?? null
          const zoom = sheet.getZoom()
          const oldRows = sheet.getMaxRows()
          const oldCols = sheet.getMaxColumns()

          applyingGridRef.current = true
          const batch = undoRedo.__tempBatchingUndoRedo(workbook.getId())
          try {
            // First create enough space, then clear the whole old area: reducing the dimensions
            // before the clear would leave out the cells about to disappear.
            sheet.setRowCount(Math.max(oldRows, rows))
            sheet.setColumnCount(Math.max(oldCols, cols))
            for (const range of sheet.getMergeData()) range.breakApart()
            sheet.getRange(0, 0, Math.max(oldRows, rows), Math.max(oldCols, cols)).clear()
            sheet.setRowCount(rows)
            sheet.setColumnCount(cols)
            sheet.getRange(0, 0, rows, cols).setValues(matrix)
            for (const range of source?.mergeData ?? [])
              sheet.getRange(range).merge({ isForceMerge: true })
            sheet.setFrozenRows(header)
            sheet.zoom(zoom)
            if (before) {
              const startRow = Math.min(before.startRow, rows - 1)
              const endRow = Math.min(before.endRow, rows - 1)
              const startColumn = Math.min(before.startColumn, cols - 1)
              const endColumn = Math.min(before.endColumn, cols - 1)
              sheet
                .getRange(startRow, startColumn, endRow - startRow + 1, endColumn - startColumn + 1)
                .activate()
            }
          } catch (error) {
            // eslint-disable-next-line no-console
            console.error('Cannot update the sheet without remounting it', error)
            return false
          } finally {
            batch.dispose()
            applyingGridRef.current = false
          }
          undoRedo.clearUndoRedo(workbook.getId())

          gridRef.current = next
          known = univerGridSignature(next)
          paintVerified(verifiedCells(next))
          refreshActive()
          return true
        }
        const select = (row: number, column: number): boolean => {
          const sheet = api.getActiveWorkbook()?.getActiveSheet()
          if (!sheet) return false
          sheet.getRange(row, column).activate()
          // `scrollToCell` comes from the sheets-ui facade mixin, absent from the core type.
          ;(sheet as unknown as { scrollToCell?: (r: number, c: number) => void }).scrollToCell?.(
            row,
            column,
          )
          refreshActive({ startRow: row, startColumn: column })
          return true
        }
        const isEditing = () => Boolean(api.getActiveWorkbook()?.isCellEditing())
        const commit = async () => {
          if (isEditing()) await api.getActiveWorkbook()?.endEditingAsync(true)
        }
        const insertText = (text: string): boolean => {
          const workbook = api.getActiveWorkbook()
          const sheet = workbook?.getActiveSheet()
          if (!workbook || !sheet || !text) return false
          const writeToActiveCell = () => {
            const at = selection()
            const range = sheet.getRange(at.startRow, at.startColumn)
            const current = cellText(range.getCellData())
            void range.setValue(current + text)
          }
          if (isEditing()) {
            void workbook.endEditingAsync(true).then(() => {
              writeToActiveCell()
            })
            return true
          }
          writeToActiveCell()
          return true
        }
        controllerChangeRef.current?.({ applyGrid, select, isEditing, commit, insertText })

        const verify = (verified: boolean) => {
          const next = setVerified(gridRef.current, selection(), verified)
          const signature = univerGridSignature(next)
          if (signature !== known) {
            known = signature
            gridRef.current = next
            changeRef.current(next)
            paintVerified(verifiedCells(next))
          }
          refreshActive()
        }
        const labels = language.labels
        const subscribe = (listener: () => void) => {
          active.listeners.add(listener)
          return () => active.listeners.delete(listener)
        }
        // At the end of the formula bar (Univer's "formula-aux" slot): coloured, so as not to be
        // confused with the edit's ✕ / ✓ next to fx.
        function VerifyButtons() {
          const value = useSyncExternalStore(subscribe, () => active.value)
          const base =
            'flex h-6 w-6 items-center justify-center border text-[13px] leading-none disabled:opacity-40'
          return (
            <div className="flex shrink-0 items-center gap-1 border-l border-[color:var(--color-rule)] px-2">
              <button
                type="button"
                title={labels.verify}
                aria-label={labels.verify}
                aria-pressed={value === true}
                disabled={value === null}
                onClick={() => verify(true)}
                className={`${base} ${value ? 'border-[color:var(--color-ok)] bg-[color:var(--color-ok)] text-white' : 'border-[color:var(--color-ok)] text-[color:var(--color-ok)]'}`}
              >
                ✓
              </button>
              <button
                type="button"
                title={labels.unverify}
                aria-label={labels.unverify}
                disabled={value === null}
                onClick={() => verify(false)}
                className={`${base} border-[color:var(--color-rule-strong)] text-[color:var(--color-ink-2)]`}
              >
                ✕
              </button>
            </div>
          )
        }
        injector.get(IUIPartsService).registerComponent('formula-aux', () => VerifyButtons)
        refreshActive()

        selectionListener = api.addEvent(api.Event.SelectionChanged, ({ selections }) => {
          const range = selections[0]
          if (range) {
            selectRef.current?.(range)
            refreshActive(range)
          }
        })

        editStartedListener = api.addEvent(api.Event.SheetEditStarted, () => {
          editBase = gridRef.current
        })

        // "8 1/8" → "8⅛" when the cell is confirmed (see `lib/fractions.ts`). The conversion is a
        // command of its own, after the cell's: Ctrl+Z undoes it alone and gives back the
        // fraction as you typed it.
        editListener = api.addEvent(
          api.Event.SheetEditEnded,
          ({ worksheet, row, column, isConfirm }) => {
            editBase = null
            if (!isConfirm) return
            const range = worksheet.getRange(row, column)
            const text = cellText(range.getCellData())
            const converted = toFractionGlyphs(text)
            if (converted !== text) void range.setValue(converted)
          },
        )

        for (const entry of COLUMN_COMMANDS) {
          commands.registerCommand({
            id: entry.id,
            type: CommandType.COMMAND,
            handler: () => {
              opRef.current(entry.op, selection())
              return true
            },
          })
        }
        for (const entry of TRACK_COMMANDS) {
          commands.registerCommand({
            id: entry.id,
            type: CommandType.COMMAND,
            handler: () => {
              trackOpRef.current(entry.op, selection())
              return true
            },
          })
        }
        for (const entry of HEADER_COMMANDS) {
          commands.registerCommand({
            id: entry.id,
            type: CommandType.COMMAND,
            handler: () => {
              if (entry.op === 'saveHeader') saveHeaderRef.current?.(selection())
              else applyHeaderRef.current?.(selection())
              return true
            },
          })
        }

        // Consensus quick values: fixed slots whose title and visibility are read
        // when the menu opens (Univer rebuilds it each time), for the active cell.
        const choicesHere = () => {
          const at = selection()
          return choicesRef.current?.(at.startRow, at.startColumn) ?? []
        }
        const choiceIds = Array.from(
          { length: CHOICE_SLOTS },
          (_, i) => `tabularium.consensus.use.${i}`,
        )
        choiceIds.forEach((id, i) => {
          commands.registerCommand({
            id,
            type: CommandType.COMMAND,
            handler: () => {
              const choice = choicesHere()[i]
              const at = selection()
              if (!choice) return false
              onChoiceRef.current?.(at.startRow, at.startColumn, choice)
              void api
                .getActiveWorkbook()
                ?.getActiveSheet()
                .getRange(at.startRow, at.startColumn)
                .setValue(choice.value)
              return true
            },
          })
        })
        const choiceGroup = Object.fromEntries(
          choiceIds.map((id, i) => [
            id,
            {
              order: -100 + i,
              menuItemFactory: () => {
                const choice = choicesHere()[i]
                return {
                  id,
                  type: MenuItemType.BUTTON,
                  title: choice?.label ?? '',
                  commandId: id,
                  hidden$: of(!choice),
                }
              },
            },
          ]),
        )

        const entry = (key: string, title: string, commandId: string, order: number) => ({
          [key]: {
            order,
            menuItemFactory: () => ({ id: key, type: MenuItemType.BUTTON, title, commandId }),
          },
        })
        const group = [...HEADER_COMMANDS, ...TRACK_COMMANDS, ...COLUMN_COMMANDS].reduce(
          (acc, item) => ({ ...acc, ...entry(item.id, item.title, item.id, item.order) }),
          {},
        )
        injector.get(IMenuManagerService).appendRootMenu({
          [MenuManagerPosition.CONTEXT_MENU]: {
            // On the body of the sheet, on the column header and on the row header: the gesture
            // is "right click on a row/column", and the three ways must lead to the same place.
            [ContextMenuPosition.MAIN_AREA]: {
              [ContextMenuGroup.OTHERS]: { ...choiceGroup, ...group },
            },
            [ContextMenuPosition.COL_HEADER]: { [ContextMenuGroup.OTHERS]: group },
            [ContextMenuPosition.ROW_HEADER]: { [ContextMenuGroup.OTHERS]: group },
          },
        })
      } catch (error) {
        if (cancelled) return
        // eslint-disable-next-line no-console
        console.error('Univer could not be mounted', error)
        setFailed(true)
      }
    })()

    return () => {
      cancelled = true
      apiRef = null
      window.clearTimeout(readyTimeout)
      window.removeEventListener('keydown', onUndoRedo, true)
      paintRef.current = null
      paintDisagreementsRef.current = null
      selectionListener?.dispose()
      editStartedListener?.dispose()
      editListener?.dispose()
      controllerChangeRef.current?.(null)
      disposeSheetGestures?.()
      disposeFormulaBarA11y?.()
      cancelAnimationFrame(frame)
      unsubscribe?.dispose?.()
      // Univer mounts a React root **of its own** inside the container: closing it while React is
      // already rendering makes React complain ("Attempted to synchronously unmount a root while
      // React was already rendering"), and it happens at every remount — that is, at every added
      // column. One tick later we are outside the render and the root closes by itself.
      const instance = univer
      if (instance) setTimeout(() => instance.dispose(), 0)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    paintRef.current?.(suspects ?? [])
  }, [suspects])

  useEffect(() => {
    paintDisagreementsRef.current?.(disagreements ?? NO_DISAGREEMENTS)
  }, [disagreements])

  const activeStatus = describeActiveCell(
    activeCoord.r,
    activeCoord.c,
    gridRef.current,
    suspects ?? [],
    disagreements ?? NO_DISAGREEMENTS,
    t,
  )

  if (failed) {
    return (
      <p className="border border-[color:var(--color-rule)] bg-[color:var(--color-fill)] p-3 text-[12px] text-[color:var(--color-ink-2)]">
        {t('table.univerFailed')}
      </p>
    )
  }
  return (
    <div className="relative flex h-full min-h-[320px] w-full flex-col">
      <div
        ref={host}
        data-testid="univer-host"
        className="sheet-host min-h-0 flex-1 w-full"
        style={{ touchAction: 'none' }}
        data-ready={ready || undefined}
      />
      <div
        role="status"
        aria-live="polite"
        data-testid="sheet-cell-status"
        className="shrink-0 border-t border-[color:var(--color-rule)] bg-[color:var(--color-fill)] px-2.5 py-1 text-[11px] text-[color:var(--color-ink-2)]"
      >
        {activeStatus}
      </div>
      {!skeletonGone && (
        <div className="sheet-skeleton pointer-events-none absolute inset-0">
          <LoadingGrid label={t('content.tableLoading')} rows={10} />
        </div>
      )}
    </div>
  )
}
