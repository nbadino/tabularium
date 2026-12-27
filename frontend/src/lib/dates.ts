/**
 * Dates that come from the server.
 *
 * SQLite writes `CURRENT_TIMESTAMP` in UTC and without a time zone (`2026-09-21 18:08:45`): `new
 * Date()` reads it as *local* time, and every time came out shifted by the zone's offset. A date
 * without a zone is read here as UTC; those with an explicit zone stay as they are.
 */
const NAIVE = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/

export function parseServerDate(value: string | null | undefined): Date | null {
  if (!value) return null
  const text = value.trim()
  const date = new Date(NAIVE.test(text) ? `${text.replace(' ', 'T')}Z` : text)
  return Number.isNaN(date.getTime()) ? null : date
}

/** `23 Sep, 16:40` in the interface's language. */
export function formatShortDate(value: string | null | undefined, locale: string): string {
  const date = parseServerDate(value)
  return date
    ? date.toLocaleString(locale, {
        day: 'numeric',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit',
      })
    : ''
}

/** `23 Sep 2026, 16:40` in the interface's language. */
export function formatDateTime(value: string | null | undefined, locale: string): string {
  const date = parseServerDate(value)
  return date
    ? new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date)
    : ''
}
