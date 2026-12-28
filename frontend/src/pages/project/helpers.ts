import { PAGES_MIME } from '../../app/PageWall'
import { cleanRelPath } from '../../lib/pageLabel'
import type { ScanReport } from '../../lib/types'

/** Scoped per authenticated user and project so another account never inherits a previous scan report. */
export const reportKey = (userId: string | number, id: number) =>
  `tabularium.scanReport.${userId}.${id}`

const dismissedJobsKey = (userId: string | number, id: number) =>
  `tabularium.dismissedJobs.${userId}.${id}`

export function loadDismissedJobs(userId: string | number, id: number): Set<string> {
  try {
    const raw = sessionStorage.getItem(dismissedJobsKey(userId, id))
    const parsed = raw ? (JSON.parse(raw) as unknown) : []
    return new Set(
      Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [],
    )
  } catch {
    return new Set()
  }
}

export function saveDismissedJobs(userId: string | number, id: number, keys: Set<string>) {
  try {
    sessionStorage.setItem(dismissedJobsKey(userId, id), JSON.stringify([...keys]))
  } catch {
    // ignore storage quota errors
  }
}

export function loadReport(userId: string | number, id: number): ScanReport | null {
  try {
    const raw = sessionStorage.getItem(reportKey(userId, id))
    return raw ? (JSON.parse(raw) as ScanReport) : null
  } catch {
    return null
  }
}

export function cleanErrorPath(entry: string): string {
  const sep = entry.indexOf(': ')
  if (sep > 0) return `${cleanRelPath(entry.slice(0, sep))}${entry.slice(sep)}`
  return cleanRelPath(entry)
}

/** Files from outside: a page thumbnail dragged onto a collection also carries its image as a file. */
export const carriesFiles = (data: DataTransfer) =>
  data.types.includes('Files') && !data.types.includes(PAGES_MIME)
