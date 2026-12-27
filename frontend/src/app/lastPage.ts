/**
 * The page last opened in the Studio, so the home can offer to go back to it. It stays in this
 * browser and is kept per account: someone else signing in here does not inherit it.
 */
export interface LastPage {
  projectId: number
  pageId: number
  /** ISO date of the opening. */
  at: string
}

const key = (userId: number | null | undefined) => `tabularium.lastPage.${userId ?? 'local'}`

export function readLastPage(userId: number | null | undefined): LastPage | null {
  try {
    const value = JSON.parse(localStorage.getItem(key(userId)) ?? 'null') as LastPage | null
    return value && Number.isInteger(value.projectId) && Number.isInteger(value.pageId)
      ? value
      : null
  } catch {
    return null
  }
}

export function writeLastPage(
  userId: number | null | undefined,
  value: Omit<LastPage, 'at'>,
): void {
  try {
    localStorage.setItem(key(userId), JSON.stringify({ ...value, at: new Date().toISOString() }))
  } catch {
    /* storage not available: the home offers the most recent project instead */
  }
}

export function forgetLastPage(userId: number | null | undefined): void {
  try {
    localStorage.removeItem(key(userId))
  } catch {
    /* nothing was stored */
  }
}
