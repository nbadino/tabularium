/**
 * The model's output while it arrives.
 *
 * The prefill does not return a result: it writes it. This surface shows it as it is produced —
 * text, lists, tables — with the cursor that says "I am still writing" and the scroll that stays
 * glued to the bottom until you are the one to go up. No percentages: the backend emits none, and
 * faking them would be theatre; the only honest measure is the time elapsed.
 *
 * The parsing is deliberately tolerant: during streaming an OTSL cell does not have its next
 * token, an HTML `<table>` does not have its closing tag yet, a Markdown row is halfway. The rows
 * already complete are readable anyway, and are painted at once instead of waiting for the end.
 */
import { useEffect, useRef, useState } from 'react'
import { IconChevron } from '../../app/icons'
import { useI18n } from '../../i18n'

/* ------------------------------------------------------------- parsing --- */

/** A recognised table: `head` exists only when the source declares it. */
interface ParsedTable {
  head: string[] | null
  rows: string[][]
}

type Chunk =
  | { kind: 'table'; table: ParsedTable }
  | { kind: 'heading'; text: string }
  | { kind: 'list'; items: string[] }
  | { kind: 'code'; text: string }
  | { kind: 'text'; text: string }

/**
 * OTSL rows already emitted: a cell ends where the next one begins. No header: on these registers
 * the first row is often already a ship, and promoting it to a column title would be a lie (see
 * docs/spec/10-official-conventions.md — a repeated header must be declared, not guessed).
 */
function otslRows(text: string): string[][] {
  return text
    .split('<nl>')
    .map((row) =>
      Array.from(
        row.matchAll(
          /<(fcel|ecel|lcel|ucel|xcel)>([\s\S]*?)(?=<(?:fcel|ecel|lcel|ucel|xcel)>|$)/gi,
        ),
      ).map((match) => (match[1].toLowerCase() === 'fcel' ? match[2].trim() : '')),
    )
    .filter((row) => row.length > 0)
}

/**
 * Markdown: here the header is declared by the `|---|---|` row, so it can be used — the source
 * says so, it is not a guess of ours.
 */
function markdownTable(text: string): ParsedTable | null {
  const rows = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('|') && line.endsWith('|') && line.split('|').length >= 3)
    .map((line) =>
      line
        .slice(1, -1)
        .split('|')
        .map((cell) => cell.trim()),
    )
  const sep = rows.findIndex(
    (row) => row.length > 0 && row.every((cell) => /^:?-{2,}:?$/.test(cell)),
  )
  const body = rows.filter((_, i) => i !== sep)
  if (body.length === 0) return null
  return sep === 1 ? { head: body[0], rows: body.slice(1) } : { head: null, rows: body }
}

/** HTML: the header exists when the model emitted `<th>`. */
function htmlTable(text: string): ParsedTable | null {
  const headerFirst = /<tr\b[^>]*>\s*<th\b/i.test(text)
  const rows = Array.from(text.matchAll(/<tr\b[^>]*>([\s\S]*?)(?=<tr\b|<\/table\b|$)/gi))
    .map((match) =>
      Array.from(match[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)(?=<t[dh]\b|<\/tr\b|$)/gi)).map(
        (cell) =>
          cell[1]
            .replace(/<br\s*\/?\s*>/gi, '\n')
            .replace(/<[^>]*>/g, '')
            .replace(/&nbsp;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .trim(),
      ),
    )
    .filter((row) => row.length > 0)
  if (rows.length === 0) return null
  return headerFirst ? { head: rows[0], rows: rows.slice(1) } : { head: null, rows }
}

/** The raw text becomes the pieces to paint. Exported for the tests. */
export function parseStream(text: string): Chunk[] {
  const otsl = otslRows(text)
  const table: ParsedTable | null =
    otsl.length > 0 ? { head: null, rows: otsl } : (markdownTable(text) ?? htmlTable(text))
  if (table && table.rows.length > 0) return [{ kind: 'table', table }]

  // A structure that is recognisable but not readable as a table yet (JSON of blocks, OTSL
  // without complete rows): it is shown as it is, without dressing it up.
  if (/<\/?(?:table|fcel|ecel|lcel|ucel|xcel|nl)/i.test(text) || /^\s*[[{]/.test(text.trim())) {
    return [{ kind: 'code', text }]
  }

  return text
    .split(/\n{2,}/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part): Chunk => {
      if (/^#{1,3}\s+/.test(part)) return { kind: 'heading', text: part.replace(/^#{1,3}\s+/, '') }
      const lines = part.split('\n')
      if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
        return { kind: 'list', items: lines.map((line) => line.replace(/^\s*[-*]\s+/, '')) }
      }
      return { kind: 'text', text: part }
    })
}

/* --------------------------------------------------------------- resa ---- */

/**
 * Number, date, tonnage: it goes to the right and aligned. A cell with a word in it is not one,
 * even when it begins with a digit.
 */
function isNumeric(cell: string): boolean {
  return cell.trim() !== '' && /^[\d.,'’\s/:+-]+$/.test(cell.trim())
}

function Table({ table }: { table: ParsedTable }) {
  const columns = Math.max(table.head?.length ?? 0, ...table.rows.map((r) => r.length))
  // A column is numeric when its full cells are: it is decided on the column, not on the cell,
  // otherwise the alignment wobbles row by row.
  const numeric = Array.from({ length: columns }, (_, c) => {
    const values = table.rows.map((row) => row[c] ?? '').filter((v) => v.trim() !== '')
    return values.length > 0 && values.every(isNumeric)
  })
  return (
    <div className="scroll-pad-sticky-thead overflow-x-auto border border-[color:var(--color-rule)] bg-[color:var(--color-sheet)]">
      <table className="dtable">
        {table.head && (
          <thead>
            <tr>
              {table.head.map((cell, c) => (
                <th key={c} scope="col">
                  {cell}
                </th>
              ))}
            </tr>
          </thead>
        )}
        <tbody>
          {table.rows.map((row, r) => (
            <tr key={r} className="stream-in">
              {Array.from({ length: columns }, (_, c) => (
                <td key={c} data-num={numeric[c] ? 'true' : undefined}>
                  {row[c] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The cursor: while the model writes, the row is not finished. */
function Caret() {
  return <span aria-hidden className="caret" />
}

function Chunks({ chunks, streaming }: { chunks: Chunk[]; streaming: boolean }) {
  const last = chunks.length - 1
  return (
    <div className="space-y-2 text-[13px] leading-relaxed">
      {chunks.map((chunk, i) => {
        const tail = streaming && i === last
        switch (chunk.kind) {
          case 'table':
            return (
              <div key={i} className="stream-in">
                <Table table={chunk.table} />
              </div>
            )
          case 'heading':
            return (
              <h4 key={i} className="stream-in text-[14px] font-bold">
                {chunk.text}
                {tail && <Caret />}
              </h4>
            )
          case 'list':
            return (
              <ul key={i} className="stream-in list-disc space-y-0.5 pl-5">
                {chunk.items.map((item, n) => (
                  <li key={n}>{item}</li>
                ))}
                {tail && <Caret />}
              </ul>
            )
          case 'code':
            return (
              <pre
                key={i}
                className="mono stream-in whitespace-pre-wrap break-words text-[11px] leading-relaxed"
              >
                {chunk.text}
                {tail && <Caret />}
              </pre>
            )
          default:
            return (
              <p key={i} className="stream-in m-0 whitespace-pre-wrap">
                {chunk.text}
                {tail && <Caret />}
              </p>
            )
        }
      })}
    </div>
  )
}

/* -------------------------------------------------------------- pannello -- */

/** Seconds elapsed, by the second: the only metric the backend guarantees. */
function Elapsed({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  const s = Math.max(0, Math.round((now - startedAt) / 1000))
  return (
    <span className="mono text-[11px] text-[color:var(--color-ink-3)]">
      {String(Math.floor(s / 60)).padStart(2, '0')}:{String(s % 60).padStart(2, '0')}
    </span>
  )
}

export interface LiveStreamProps {
  /** Present only while the model is writing. */
  working: { engine: string; startedAt: number; blocks: number; last: string | null } | null
  /** Text produced so far (it stays visible even when the stream has ended). */
  text: string
  phase?: string
}

export default function LiveStream({ working, text, phase }: LiveStreamProps) {
  const { t, tn } = useI18n()
  const scroller = useRef<HTMLDivElement>(null)
  // Glued to the bottom while it writes, but only as long as you leave it there: when you go up
  // to reread, the streaming does not snatch the row away.
  const stick = useRef(true)
  // When the stream has ended the text stays but closed: it is the verbatim generation, good for
  // the comparison with the already structured parsing below, not for taking up the rail. Opening
  // it is a choice, and the annotator makes it.
  const [open, setOpen] = useState(false)
  const live = working != null
  const expanded = live || open

  useEffect(() => {
    const el = scroller.current
    if (el && stick.current) el.scrollTop = el.scrollHeight
  }, [text])

  const chunks = text ? parseStream(text) : []
  // The phase is a backend enum: it is shown translated, and when it is a new phase the
  // dictionary does not know yet we keep quiet instead of printing the code.
  const phaseKey = phase ? `content.phase.${phase}` : null
  const phaseLabel = phaseKey && t(phaseKey) !== phaseKey ? t(phaseKey) : null

  return (
    <section
      aria-label={t('content.streamTitle')}
      aria-busy={live}
      className="border-b border-[color:var(--color-rule-strong)] bg-[color:var(--color-fill)]"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          disabled={live}
          aria-expanded={expanded}
          aria-label={expanded ? t('content.streamCollapse') : t('content.streamExpand')}
          className="flex items-center gap-1 text-left disabled:cursor-default"
        >
          {live ? (
            <span
              aria-hidden
              className="h-3 w-3 shrink-0 animate-spin border-[1.5px] border-[color:var(--color-rule)] border-t-[color:var(--color-sig)]"
            />
          ) : (
            <IconChevron
              size={11}
              className="shrink-0 text-[color:var(--color-ink-3)] transition-transform duration-150"
              style={{ transform: expanded ? 'rotate(0deg)' : 'rotate(-90deg)' }}
            />
          )}
          <span className="lbl !mb-0">{t('content.streamTitle')}</span>
        </button>
        {phaseLabel && (
          <span className="text-[11px] text-[color:var(--color-ink-3)]">{phaseLabel}</span>
        )}
        {working && (
          <>
            <span className="text-[11px] text-[color:var(--color-ink-2)]">
              {working.blocks > 0
                ? tn('content.blocksSoFar', working.blocks, { last: working.last ?? '—' })
                : t('content.blocksSoFarNone')}
            </span>
            <span className="ml-auto flex items-center gap-2">
              <span className="text-[11px] text-[color:var(--color-ink-3)]">{working.engine}</span>
              <Elapsed startedAt={working.startedAt} />
            </span>
          </>
        )}
      </div>

      {expanded && (chunks.length > 0 || working) && (
        <div
          ref={scroller}
          onScroll={(e) => {
            const el = e.currentTarget
            stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
          }}
          className="max-h-[38vh] overflow-y-auto border-t border-[color:var(--color-rule)] bg-[color:var(--color-sheet)] px-2.5 py-2"
        >
          {chunks.length > 0 ? (
            <Chunks chunks={chunks} streaming={live} />
          ) : (
            <p className="m-0 text-[12px] text-[color:var(--color-ink-3)]">
              {t('content.streamWaiting')}
              <Caret />
            </p>
          )}
        </div>
      )}
    </section>
  )
}
