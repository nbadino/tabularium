import { getLocale, t } from '../i18n'
import { apiUrl } from './endpoints'
import type {
  ResetTransformResponse,
  RotateAngle,
  RotatePageResponse,
  TransformCandidatePayload,
  TransformState,
} from './types'

function joinPath(path: string): string {
  return apiUrl(path)
}

/**
 * Network or response error, with the pieces needed to explain it to the user: `describeError` in
 * `lib/errors.ts` translates them into {title, message, hint}. Never show a raw ApiError.
 */
/** Extract FastAPI's `detail` from the body: without it, the UI shows only "→ 400". */
function describeBody(body: string): string {
  const raw = (body || '').trim()
  if (!raw) return ''
  try {
    const parsed = JSON.parse(raw)
    const detail = parsed?.detail
    if (typeof detail === 'string') return detail
    if (detail && typeof detail === 'object' && typeof detail.message === 'string')
      return [
        detail.message,
        ...(Array.isArray(detail.errors)
          ? detail.errors.filter((e: unknown) => typeof e === 'string')
          : []),
      ].join(' · ')
    if (Array.isArray(detail)) {
      const msgs = detail.map((item) => item?.msg).filter((msg) => typeof msg === 'string')
      if (msgs.length) return msgs.join('; ')
    }
  } catch {
    /* non-JSON body: the raw text is shown */
  }
  return raw.length > 300 ? `${raw.slice(0, 300)}…` : raw
}

function parseStructuredError(body: string): {
  code: string | null
  params: Record<string, string | number> | null
} {
  const raw = (body || '').trim()
  if (!raw) return { code: null, params: null }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && 'code' in parsed) {
      const code = (parsed as { code: unknown }).code
      const rawParams = 'params' in parsed ? (parsed as { params: unknown }).params : null
      if (typeof code === 'string' && code.length > 0) {
        const params: Record<string, string | number> = {}
        if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
          for (const [k, v] of Object.entries(rawParams as Record<string, unknown>)) {
            if (typeof v === 'string' || typeof v === 'number') {
              params[k] = v
            } else if (v != null) {
              params[k] = String(v)
            }
          }
        }
        return { code, params }
      }
    }
  } catch {
    /* non-JSON body */
  }
  return { code: null, params: null }
}

export class ApiError extends Error {
  readonly method: string
  readonly path: string
  /** null when the request never reached the server. */
  readonly status: number | null
  readonly body: string
  readonly code: string | null
  readonly params: Record<string, string | number> | null

  constructor(method: string, path: string, status: number | null, body: string) {
    const described = describeBody(body)
    super(
      `API ${method} ${path} → ${status ?? t('errors.noResponse')}${described ? `: ${described}` : ''}`,
    )
    this.name = 'ApiError'
    this.method = method
    this.path = path
    this.status = status
    this.body = body
    const structured = parseStructuredError(body)
    this.code = structured.code
    this.params = structured.params
  }
}

export interface ApiRequestOptions {
  signal?: AbortSignal
}

export async function apiGet<T>(path: string, options?: ApiRequestOptions): Promise<T> {
  return api<T>('GET', path, undefined, options)
}

export async function apiPost<T>(
  path: string,
  body?: unknown,
  options?: ApiRequestOptions,
): Promise<T> {
  return api<T>('POST', path, body, options)
}

export async function apiPatch<T>(
  path: string,
  body?: unknown,
  options?: ApiRequestOptions,
): Promise<T> {
  return api<T>('PATCH', path, body, options)
}

export async function apiPut<T>(
  path: string,
  body?: unknown,
  options?: ApiRequestOptions,
): Promise<T> {
  return api<T>('PUT', path, body, options)
}

export async function apiDelete<T>(path: string, options?: ApiRequestOptions): Promise<T> {
  return api<T>('DELETE', path, undefined, options)
}

export async function apiPostForm<T>(path: string, form: FormData): Promise<T> {
  const url = joinPath(path)
  let res: Response
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Accept-Language': getLocale() },
      body: form,
    })
  } catch (e) {
    throw new ApiError('POST', path, null, e instanceof Error ? e.message : String(e))
  }
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('tabularium:unauthorized'))
    }
    throw new ApiError('POST', path, res.status, await res.text())
  }
  // 204: done, with no body to parse.
  return (res.status === 204 ? undefined : await res.json()) as T
}

/** The file name a `Content-Disposition` header gives, UTF-8 form first. */
export function attachmentFilename(header: string | null): string | null {
  if (!header) return null
  const utf8 = /filename\*=UTF-8''([^;]+)/i.exec(header)
  if (utf8) {
    try {
      return decodeURIComponent(utf8[1].trim())
    } catch {
      // A malformed name falls back to the plain one.
    }
  }
  const plain = /filename="([^"]*)"/i.exec(header) ?? /filename=([^;]+)/i.exec(header)
  return plain ? plain[1].trim() : null
}

/**
 * Downloads a file the server names, reporting the bytes received so far: a
 * long export (a searchable PDF of hundreds of pages) is produced page by page
 * and the user sees it advance instead of a frozen button.
 */
export async function apiDownloadFile(
  path: string,
  onProgress?: (bytes: number) => void,
  signal?: AbortSignal,
): Promise<{ blob: Blob; filename: string | null }> {
  const url = joinPath(path)
  let res: Response
  try {
    res = await fetch(url, { headers: { 'Accept-Language': getLocale() }, signal })
  } catch (e) {
    if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) {
      throw e
    }
    throw new ApiError('GET', path, null, e instanceof Error ? e.message : String(e))
  }
  if (!res.ok) throw new ApiError('GET', path, res.status, await res.text())
  const filename = attachmentFilename(res.headers.get('Content-Disposition'))
  if (!res.body || !onProgress) {
    try {
      return { blob: await res.blob(), filename }
    } catch (e) {
      if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) {
        throw e
      }
      throw new ApiError('GET', path, null, e instanceof Error ? e.message : String(e))
    }
  }
  const reader = res.body.getReader()
  const parts: Uint8Array[] = []
  let received = 0
  for (;;) {
    let chunk: ReadableStreamReadResult<Uint8Array>
    try {
      chunk = await reader.read()
    } catch (e) {
      if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) {
        throw e
      }
      throw new ApiError('GET', path, null, e instanceof Error ? e.message : String(e))
    }
    if (signal?.aborted) {
      await reader.cancel().catch(() => {})
      throw signal.reason instanceof Error
        ? signal.reason
        : new DOMException('The operation was aborted.', 'AbortError')
    }
    if (chunk.done) break
    parts.push(chunk.value)
    received += chunk.value.byteLength
    onProgress(received)
  }
  const type = res.headers.get('Content-Type') ?? 'application/octet-stream'
  return { blob: new Blob(parts as BlobPart[], { type }), filename }
}

/** Fetches an authenticated binary response alongside its HTTP headers (e.g. crop scope). */
export async function apiFetchBlob(
  path: string,
  options?: ApiRequestOptions,
): Promise<{ blob: Blob; headers: Headers }> {
  const url = joinPath(path)
  let res: Response
  try {
    res = await fetch(url, {
      headers: { 'Accept-Language': getLocale() },
      signal: options?.signal,
    })
  } catch (e) {
    if (options?.signal?.aborted || (e instanceof Error && e.name === 'AbortError')) {
      throw e
    }
    throw new ApiError('GET', path, null, e instanceof Error ? e.message : String(e))
  }
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      window.dispatchEvent(new Event('tabularium:unauthorized'))
    }
    throw new ApiError('GET', path, res.status, await res.text())
  }
  return { blob: await res.blob(), headers: res.headers }
}

async function api<T>(
  method: string,
  path: string,
  body?: unknown,
  options?: ApiRequestOptions,
): Promise<T> {
  let res: Response
  const url = joinPath(path)
  try {
    res = await fetch(url, {
      method,
      headers:
        body === undefined
          ? { 'Accept-Language': getLocale() }
          : { 'Content-Type': 'application/json', 'Accept-Language': getLocale() },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: options?.signal,
    })
  } catch (e) {
    if (options?.signal?.aborted || (e instanceof Error && e.name === 'AbortError')) {
      throw e
    }
    // fetch fails only when the server did not answer at all.
    throw new ApiError(method, path, null, e instanceof Error ? e.message : String(e))
  }
  if (!res.ok) {
    if (res.status === 401 && typeof window !== 'undefined') {
      // Session missing or expired: the authentication gate leads back to the login.
      window.dispatchEvent(new Event('tabularium:unauthorized'))
    }
    throw new ApiError(method, path, res.status, await res.text())
  }
  // 204: done, with no body to parse.
  return (res.status === 204 ? undefined : await res.json()) as T
}

export function getPageTransform(pageId: number): Promise<TransformState> {
  return apiGet<TransformState>(`/pages/${pageId}/transform`)
}

export function generateTransformCandidate(
  pageId: number,
  payload: TransformCandidatePayload,
): Promise<TransformState> {
  return apiPost<TransformState>(`/pages/${pageId}/transform/candidate`, payload)
}

export function acceptTransformCandidate(pageId: number, confirm = false): Promise<TransformState> {
  return apiPost<TransformState>(
    `/pages/${pageId}/transform/accept${confirm ? '?confirm=true' : ''}`,
  )
}

export function rejectTransformCandidate(pageId: number): Promise<TransformState> {
  return apiDelete<TransformState>(`/pages/${pageId}/transform/candidate`)
}

export function resetPageTransform(
  pageId: number,
  confirm = false,
): Promise<ResetTransformResponse> {
  return apiDelete<ResetTransformResponse>(
    `/pages/${pageId}/deskew${confirm ? '?confirm=true' : ''}`,
  )
}

export function rotatePage(
  pageId: number,
  angle: RotateAngle,
  confirm = false,
): Promise<RotatePageResponse> {
  return apiPost<RotatePageResponse>(`/pages/${pageId}/rotate${confirm ? '?confirm=true' : ''}`, {
    angle,
  })
}
