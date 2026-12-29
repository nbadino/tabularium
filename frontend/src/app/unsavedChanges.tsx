/**
 * Shared unsaved-changes registry and navigation guards for BrowserRouter.
 *
 * Configuration forms register their dirty state via `useUnsavedChanges(dirty)`. While any
 * registered form is dirty:
 * - Closing or reloading the browser tab triggers the native `beforeunload` prompt.
 * - Guarded in-app links (`GuardedLink`, `GuardedNavLink`) and tab/model switchers await
 *   `confirmIfDirty()`, which opens the shared `ConfirmProvider` modal before discarding edits.
 *
 * Outside `UnsavedChangesProvider` (e.g. isolated unit tests), hooks degrade safely to no-ops
 * while `useUnsavedChanges` still manages its own `beforeunload` listener.
 */

import type { MouseEvent, ReactNode } from 'react'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef } from 'react'
import {
  Link,
  type LinkProps,
  NavLink,
  type NavLinkProps,
  useLocation,
  useNavigate,
} from 'react-router'
import { useI18n } from '../i18n'
import { useConfirm } from './confirm'

interface UnsavedChangesRegistry {
  setDirty: (id: symbol, dirty: boolean) => void
  hasUnsavedChanges: () => boolean
  confirmIfDirty: () => Promise<boolean>
}

const UnsavedChangesContext = createContext<UnsavedChangesRegistry | null>(null)

const FALLBACK_GUARD = {
  hasUnsavedChanges: () => false,
  confirmIfDirty: () => Promise.resolve(true),
}

/** Shared confirmation prompt for discarding unsaved form edits. */
export function useUnsavedConfirm() {
  const { t } = useI18n()
  const confirm = useConfirm()
  return useCallback(
    () =>
      confirm({
        title: t('common.unsavedTitle'),
        message: t('common.unsavedMessage'),
        acceptLabel: t('common.unsavedDiscard'),
        cancelLabel: t('common.unsavedStay'),
      }),
    [confirm, t],
  )
}

export function UnsavedChangesProvider({ children }: { children: ReactNode }) {
  const confirmDiscard = useUnsavedConfirm()
  const dirtyIds = useRef<Set<symbol>>(new Set())

  const setDirty = useCallback((id: symbol, dirty: boolean) => {
    if (dirty) dirtyIds.current.add(id)
    else dirtyIds.current.delete(id)
  }, [])

  const hasUnsavedChanges = useCallback(() => dirtyIds.current.size > 0, [])

  const confirmIfDirty = useCallback(async () => {
    if (dirtyIds.current.size === 0) return true
    return confirmDiscard()
  }, [confirmDiscard])

  const value = useMemo<UnsavedChangesRegistry>(
    () => ({ setDirty, hasUnsavedChanges, confirmIfDirty }),
    [setDirty, hasUnsavedChanges, confirmIfDirty],
  )

  return <UnsavedChangesContext value={value}>{children}</UnsavedChangesContext>
}

/**
 * Registers a form's dirty state in the shared registry and attaches a `beforeunload` warning
 * while `dirty` is true. Automatically clears registration on save (`dirty === false`) or unmount.
 */
export function useUnsavedChanges(dirty: boolean): void {
  const ctx = useContext(UnsavedChangesContext)
  const idRef = useRef<symbol | null>(null)
  if (idRef.current === null) idRef.current = Symbol('unsaved-changes')

  useEffect(() => {
    const id = idRef.current
    if (!ctx || !id) return
    ctx.setDirty(id, dirty)
    return () => {
      ctx.setDirty(id, false)
    }
  }, [ctx, dirty])

  useEffect(() => {
    if (!dirty) return
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault()
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [dirty])
}

/** Access `hasUnsavedChanges()` and `confirmIfDirty()` with a safe no-op fallback outside the provider. */
export function useUnsavedChangesGuard() {
  const ctx = useContext(UnsavedChangesContext)
  return ctx ?? FALLBACK_GUARD
}

function isPlainLeftClick(e: MouseEvent<HTMLAnchorElement>, target?: string): boolean {
  return (
    !e.defaultPrevented &&
    e.button === 0 &&
    !e.metaKey &&
    !e.altKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    (!target || target === '_self')
  )
}

function useGuardedLinkClick(
  to: LinkProps['to'],
  target: string | undefined,
  onClick: LinkProps['onClick'],
) {
  const navigate = useNavigate()
  const location = useLocation()
  const { hasUnsavedChanges, confirmIfDirty } = useUnsavedChangesGuard()

  return (e: MouseEvent<HTMLAnchorElement>) => {
    onClick?.(e)
    if (!isPlainLeftClick(e, target)) return
    if (typeof to === 'string' && to === location.pathname + location.search) return
    if (!hasUnsavedChanges()) return
    e.preventDefault()
    void confirmIfDirty().then((ok) => {
      if (ok) navigate(to)
    })
  }
}

/** Drop-in replacement for React Router `Link` that prompts before discarding dirty forms. */
export function GuardedLink({ onClick, to, target, ...rest }: LinkProps) {
  const handleClick = useGuardedLinkClick(to, target, onClick)
  return <Link to={to} target={target} onClick={handleClick} {...rest} />
}

/** Drop-in replacement for React Router `NavLink` that prompts before discarding dirty forms. */
export function GuardedNavLink({ onClick, to, target, ...rest }: NavLinkProps) {
  const handleClick = useGuardedLinkClick(to, target, onClick)
  return <NavLink to={to} target={target} onClick={handleClick} {...rest} />
}
