/**
 * Authentication state of the frontend (self-hosted).
 *
 * Same style as `i18n/index.ts`: a small modular store without dependencies, subscribed to by the
 * components through `useSyncExternalStore`. The gate (AuthGate) queries `/auth/status` — a
 * public endpoint — and decides what to show: setup of the first administrator, login, or the app
 * itself.
 *
 * When any API request answers 401 (expired session, disabled account) the user is reset and the
 * gate leads back to the login.
 */
import { useSyncExternalStore } from 'react'
import { apiGet, apiPatch, apiPost } from '../lib/api'
import type { AuthStatus, User } from '../lib/types'

export interface AuthState {
  /** `loading` before the answer of `/auth/status`. */
  phase: 'loading' | 'ready'
  /** True when the backend requires login (auth mode). */
  enabled: boolean
  needsSetup: boolean
  allowRegistration: boolean
  instanceName: string
  user: User | null
  /** The session ended while someone was working: the page stays mounted under the login. */
  expired: boolean
  oidcEnabled: boolean
  oidcButtonLabel: string
}

const INITIAL: AuthState = {
  phase: 'loading',
  enabled: true,
  needsSetup: false,
  allowRegistration: false,
  instanceName: '',
  user: null,
  expired: false,
  oidcEnabled: false,
  oidcButtonLabel: 'SSO',
}

let state: AuthState = INITIAL
const listeners = new Set<() => void>()

function subscribe(fn: () => void): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function getSnapshot(): AuthState {
  return state
}

function set(next: Partial<AuthState>): void {
  state = { ...state, ...next }
  listeners.forEach((fn) => {
    fn()
  })
}

/** Reload the state from the backend. To be called when the app starts. */
export async function bootstrap(): Promise<void> {
  try {
    const s = await apiGet<AuthStatus>('/auth/status')
    set({
      phase: 'ready',
      enabled: s.auth_enabled,
      needsSetup: s.needs_setup,
      allowRegistration: s.allow_registration,
      instanceName: s.instance_name,
      user: s.user,
      oidcEnabled: s.oidc_enabled,
      oidcButtonLabel: s.oidc_button_label,
    })
  } catch {
    // Backend unreachable: without a useful state, the UI's local mode (without login) is the
    // least bad — the header reports the problem.
    set({ phase: 'ready', enabled: false, user: null })
  }
}

/** After an expired session, somebody else must not land on the page the previous user left. */
function signedIn(user: User): void {
  if (state.expired && state.user && state.user.id !== user.id) {
    window.location.assign('/')
    return
  }
  set({ user, expired: false, needsSetup: false })
}

export async function login(username: string, password: string): Promise<void> {
  const user = await apiPost<User>('/auth/login', { username, password })
  signedIn(user)
}

export async function setup(
  username: string,
  password: string,
  email?: string,
  setupToken?: string,
): Promise<void> {
  const user = await apiPost<User>('/auth/setup', {
    username,
    password,
    email: email?.trim() || undefined,
    setup_token: setupToken?.trim() || undefined,
  })
  set({ user, needsSetup: false })
}

export async function register(username: string, password: string, email?: string): Promise<void> {
  const user = await apiPost<User>('/auth/register', {
    username,
    password,
    email: email?.trim() || undefined,
  })
  signedIn(user)
}

function clearScopedSessionCache(): void {
  if (typeof window === 'undefined') return
  try {
    for (let i = window.sessionStorage.length - 1; i >= 0; i--) {
      const k = window.sessionStorage.key(i)
      if (k && k.startsWith('tabularium.scanReport.')) window.sessionStorage.removeItem(k)
    }
  } catch {
    // Storage unavailable: ignore cleanup failure.
  }
}

export async function logout(): Promise<void> {
  try {
    await apiPost('/auth/logout')
  } catch {
    // The backend clears the cookie at startup anyway; what counts here is resetting the state.
  }
  clearScopedSessionCache()
  set({ user: null, expired: false })
}

/** Accept an invitation: chooses the password and leaves the session active. */
export async function acceptInvite(token: string, password: string): Promise<void> {
  const user = await apiPost<User>('/auth/invite/accept', { token, password })
  set({ user, needsSetup: false })
}

/** Read the user from the server again (e.g. after a forced password change). */
export async function refresh(): Promise<void> {
  try {
    const user = await apiGet<User>('/auth/me')
    set({ user })
  } catch {
    // A 401 will already be handled by the global expired-session event.
  }
}

/** Update one's own profile (email). */
export async function updateProfile(email: string | null): Promise<void> {
  const user = await apiPatch<User>('/auth/me', { email })
  set({ user })
}

// Session lapsed from another tab or by expiry: the backend answered 401 to some request → back
// to the login.
if (typeof window !== 'undefined') {
  window.addEventListener('tabularium:unauthorized', () => {
    clearScopedSessionCache()
    // Unmounting the page would lose what is being typed: it stays, and the login covers it.
    if (state.user) set({ expired: true })
    else set({ user: null, needsSetup: false })
  })
}

export interface Auth extends AuthState {
  login: (username: string, password: string) => Promise<void>
  setup: (username: string, password: string, email?: string, setupToken?: string) => Promise<void>
  register: (username: string, password: string, email?: string) => Promise<void>
  logout: () => Promise<void>
  acceptInvite: (token: string, password: string) => Promise<void>
  refresh: () => Promise<void>
  updateProfile: (email: string | null) => Promise<void>
}

/** Subscribes the component to the authentication state. */
export function useAuth(): Auth {
  const s = useSyncExternalStore(subscribe, getSnapshot)
  return { ...s, login, setup, register, logout, acceptInvite, refresh, updateProfile }
}

/**
 * Can they govern the instance (settings, backup, models, filesystem)? In local mode
 * (`TABULARIUM_AUTH=off`) there are no roles and the backend allows everything: before, four
 * screens checked it again by hand, and Settings went read-only saying "administrators only" to
 * the person who was the only user.
 */
export function useCanAdminister(): boolean {
  const s = useSyncExternalStore(subscribe, getSnapshot)
  return !s.enabled || s.user?.role === 'admin'
}
