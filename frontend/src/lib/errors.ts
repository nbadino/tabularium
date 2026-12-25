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

/** Extract FastAPI's `detail` from a JSON response body. */
function detailOf(body: string): string | null {
  try {
    const parsed: unknown = JSON.parse(body)
    if (parsed && typeof parsed === 'object' && 'detail' in parsed) {
      const d = (parsed as { detail: unknown }).detail
      if (typeof d === 'string') return d
      if (d && typeof d === 'object' && 'message' in d && typeof d.message === 'string') {
        const errors = 'errors' in d && Array.isArray(d.errors) ? d.errors.filter((e) => typeof e === 'string') : []
        return [d.message, ...errors].join(' · ')
      }
      if (Array.isArray(d) && d.length > 0) {
        // pydantic validation errors
        const first = d[0] as { msg?: string; loc?: unknown[] }
        if (first?.msg) {
          const campo = Array.isArray(first.loc) ? first.loc.slice(-1)[0] : null
          return campo ? `${String(campo)}: ${first.msg}` : first.msg
        }
      }
    }
  } catch {
    /* the body was not JSON */
  }
  return null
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
  if (path.includes('/pages')) return t('errors.resource.pages')
  if (path.includes('/projects')) return t('errors.resource.projects')
  return t('errors.resource.resource')
}

export function describeError(e: unknown): Explained {
  if (e instanceof ApiError) {
    const detail = detailOf(e.body)
    const risorsa = resourceOf(e.path)
    const dettaglio = `${e.method} ${e.path} → ${e.status ?? 'nessuna risposta'}\n${e.body}`.trim()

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
            ? t('auth.invalidCredentials')
            : detail ?? t('errors.unauthorizedMsg'),
          suggerimento: t('errors.unauthorizedHint'),
          dettaglio,
        }
      case 400: {
        const isVastKey = detail != null && /vast_api_key|Modelli → Cloud|Models → Cloud/i.test(detail)
        return {
          titolo: t('errors.badRequestTitle'),
          messaggio: detail ?? t('errors.badRequestMsg', { resource: risorsa }),
          suggerimento: isVastKey ? t('errors.vastKeyHint') : t('errors.badRequestHint'),
          dettaglio,
        }
      }
      case 404:
        return {
          titolo: t('errors.notFoundTitle'),
          messaggio: detail ?? t('errors.notFoundMsg', { resource: risorsa }),
          suggerimento: t('errors.notFoundHint'),
          dettaglio,
        }
      case 409:
        return {
          titolo: t('errors.conflictTitle'),
          messaggio: detail ?? t('errors.conflictMsg', { resource: risorsa }),
          suggerimento: t(e.path.includes('/training') ? 'errors.conflictHint' : 'errors.conflictHintOther'),
          dettaglio,
        }
      case 413:
        return {
          titolo: t('errors.tooLargeTitle'),
          messaggio: detail ?? t('errors.tooLargeMsg', { resource: risorsa }),
          suggerimento: t('errors.tooLargeHint'),
          dettaglio,
        }
      case 422: {
        const localizedDetail =
          detail && /password too short/i.test(detail) ? t('account.tooShort') : detail
        return {
          titolo: t('errors.invalidTitle'),
          messaggio: localizedDetail ?? t('errors.invalidMsg'),
          suggerimento: t('errors.invalidHint'),
          dettaglio,
        }
      }
      case 500:
      case 502:
      case 503:
        return {
          titolo: t('errors.serverTitle'),
          messaggio: detail ?? t('errors.serverMsg', { resource: risorsa }),
          suggerimento: t('errors.serverHint'),
          dettaglio,
        }
      default:
        return {
          titolo: t('errors.statusTitle', { status: String(e.status) }),
          messaggio: detail ?? t('errors.statusMsg', { resource: risorsa }),
          suggerimento: t('errors.statusHint'),
          dettaglio,
        }
    }
  }

  if (e instanceof Error) {
    return {
      titolo: t('errors.unexpectedTitle'),
      messaggio: e.message,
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

/** Simple error for the places where `String(e)` is needed as the message. */
export function errMsg(key: string, vars?: Record<string, string | number>): string {
  return t(key, vars)
}