/**
 * Translation of errors into something one can act on.
 *
 * Product rule: no raw exception ever reaches the screen. Every error comes out as {title,
 * message, hint} — what happened and what to do now. The technical detail stays available but
 * folded. Everything is localised through i18n: when the language changes the errors follow.
 */
import { t } from '../i18n'
import { ApiError } from './api'

export interface Explained {
  /** What happened, in one line. */
  titolo: string
  /** The problem, in the domain's vocabulary. */
  messaggio: string
  /** The remedy: always present, always an action. */
  suggerimento: string
  /** Raw text for the "technical detail" section, never shown by default. */
  dettaglio: string
}

/** Resolve a structured backend `{code, params}` error through the current frontend locale. */
function translateErrorCode(
  code: string | null,
  params: Record<string, string | number> | null,
): string | null {
  if (!code) return null
  const key = `errors.codes.${code}`
  const translated = t(key, params ?? undefined)
  return translated !== key ? translated : null
}

/** Extract `{code, params}` from a JSON response body when not already parsed on ApiError. */
function structuredOf(e: ApiError): {
  code: string | null
  params: Record<string, string | number> | null
} {
  if (e.code) return { code: e.code, params: e.params }
  try {
    const parsed: unknown = JSON.parse(e.body)
    if (parsed && typeof parsed === 'object' && 'code' in parsed) {
      const code = (parsed as { code: unknown }).code
      const rawParams = 'params' in parsed ? (parsed as { params: unknown }).params : null
      if (typeof code === 'string' && code.length > 0) {
        const params: Record<string, string | number> = {}
        if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
          for (const [k, v] of Object.entries(rawParams as Record<string, unknown>)) {
            if (typeof v === 'string' || typeof v === 'number') params[k] = v
            else if (v != null) params[k] = String(v)
          }
        }
        return { code, params }
      }
    }
  } catch {
    /* the body was not JSON */
  }
  return { code: null, params: null }
}

/** The right noun for the resource touched by the failed request. */
function resourceOf(path: string): string {
  if (path.includes('/annotations')) return t('errors.resource.annotations')
  if (path.includes('/table')) return t('errors.resource.table')
  if (path.includes('/training')) return t('errors.resource.training')
  if (path.includes('/datasets')) return t('errors.resource.datasets')
  if (path.includes('/evaluate')) return t('errors.resource.evaluate')
  if (path.includes('/playground')) return t('errors.resource.playground')
  if (path.includes('/prelabel')) return t('errors.resource.prelabel')
  if (path.includes('/scan')) return t('errors.resource.scan')
  if (path.includes('/conventions')) return t('errors.resource.conventions')
  if (path.includes('/virtual-keyboard')) return t('errors.resource.virtualKeyboard')
  if (path.includes('/search')) return t('errors.resource.search')
  if (path.includes('/pages')) return t('errors.resource.pages')
  if (path.includes('/projects')) return t('errors.resource.projects')
  return t('errors.resource.resource')
}

export function describeError(e: unknown): Explained {
  if (e instanceof ApiError) {
    const { code, params } = structuredOf(e)
    const coded = translateErrorCode(code, params)
    const risorsa = resourceOf(e.path)
    const dettaglio =
      `${e.method} ${e.path} → ${e.status ?? t('errors.noResponse')}\n${e.body}`.trim()

    // The server did not answer at all.
    if (e.status === null) {
      return {
        titolo: t('errors.backendDownTitle'),
        messaggio: t('errors.backendDownMsg'),
        suggerimento: t('errors.backendDownHint'),
        dettaglio,
      }
    }

    switch (e.status) {
      case 401:
        return {
          titolo: t('errors.unauthorizedTitle'),
          messaggio: e.path.includes('/auth/login')
            ? (coded ?? t('auth.invalidCredentials'))
            : (coded ?? t('errors.unauthorizedMsg')),
          suggerimento: t('errors.unauthorizedHint'),
          dettaglio,
        }
      case 400: {
        const isVastKey = code === 'vast_key_missing' || code === 'vast_key_required'
        return {
          titolo: t('errors.badRequestTitle'),
          messaggio: coded ?? t('errors.badRequestMsg', { resource: risorsa }),
          suggerimento: isVastKey ? t('errors.vastKeyHint') : t('errors.badRequestHint'),
          dettaglio,
        }
      }
      case 404:
        return {
          titolo: t('errors.notFoundTitle'),
          messaggio: coded ?? t('errors.notFoundMsg', { resource: risorsa }),
          suggerimento: t('errors.notFoundHint'),
          dettaglio,
        }
      case 409:
        return {
          titolo: t('errors.conflictTitle'),
          messaggio: coded ?? t('errors.conflictMsg', { resource: risorsa }),
          suggerimento: t(
            e.path.includes('/search/replace')
              ? 'errors.conflictHintSearchReplace'
              : e.path.includes('/training')
                ? 'errors.conflictHint'
                : 'errors.conflictHintOther',
          ),
          dettaglio,
        }
      case 413:
        return {
          titolo: t('errors.tooLargeTitle'),
          messaggio: coded ?? t('errors.tooLargeMsg', { resource: risorsa }),
          suggerimento: t('errors.tooLargeHint'),
          dettaglio,
        }
      case 422: {
        const messaggio =
          code === 'password_too_short'
            ? t('account.tooShort')
            : code === 'validation_error'
              ? t('errors.invalidMsg')
              : (coded ?? t('errors.invalidMsg'))
        return {
          titolo: t('errors.invalidTitle'),
          messaggio,
          suggerimento: t('errors.invalidHint'),
          dettaglio,
        }
      }
      case 500:
      case 502:
      case 503:
        return {
          titolo: t('errors.serverTitle'),
          messaggio: coded ?? t('errors.serverMsg', { resource: risorsa }),
          suggerimento: t('errors.serverHint'),
          dettaglio,
        }
      default:
        return {
          titolo: t('errors.statusTitle', { status: String(e.status) }),
          messaggio: coded ?? t('errors.statusMsg', { resource: risorsa }),
          suggerimento: t('errors.statusHint'),
          dettaglio,
        }
    }
  }

  if (e instanceof Error) {
    return {
      titolo: t('errors.unexpectedTitle'),
      messaggio: t('errors.unexpectedMsg'),
      suggerimento: t('errors.unexpectedHint'),
      dettaglio: e.stack ?? e.message,
    }
  }

  return {
    titolo: t('errors.unexpectedTitle'),
    messaggio: t('errors.unexpectedMsg'),
    suggerimento: t('errors.unexpectedHint'),
    dettaglio: String(e),
  }
}
