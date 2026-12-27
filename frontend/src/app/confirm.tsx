/**
 * The confirmation of destructive actions.
 *
 * The browser knows only one confirmation: `window.confirm`, which belongs to no visual system,
 * blocks the thread (so also the streaming of the logs and the polling) and in a webview can be
 * suppressed. The app's most dangerous actions — renting a GPU, destroying a cloud resource,
 * deleting all of a page's annotations — cannot depend on that dialog.
 *
 * Here the confirmation is the same `Modal` as everything else: plate, rules, focus trap, Escape,
 * `btn-danger` on the command that destroys. The caller writes what is about to happen; there is
 * only one surface.
 *
 * `useConfirm` is asynchronous (`await confirm(...)`): `window.confirm` was synchronous and
 * blocked, but the price — making the handlers `async` — is what is paid for not freezing the
 * interface while asking for confirmation.
 */

import type { ReactNode } from 'react'
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'
import { useI18n } from '../i18n'
import { Modal } from './ui'

export interface ConfirmRequest {
  /** Title of the modal: the name of the action, not "Confirm". */
  title: string
  /** What is about to happen, with the consequence. */
  message: string
  /** Label of the command that executes. Default: "Confirm". */
  acceptLabel?: string
  /** Label of the command that gives up. Default: "Cancel". */
  cancelLabel?: string
}

export type Confirmer = (request: ConfirmRequest) => Promise<boolean>

const ConfirmContext = createContext<Confirmer | null>(null)

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const { t } = useI18n()
  const [request, setRequest] = useState<ConfirmRequest | null>(null)
  const resolver = useRef<((ok: boolean) => void) | null>(null)

  const confirm = useCallback<Confirmer>((next) => {
    // A new request closes the previous one as refused: two confirmations are not queued, and no
    // promise is left hanging.
    resolver.current?.(false)
    setRequest(next)
    return new Promise<boolean>((resolve) => {
      resolver.current = resolve
    })
  }, [])

  const settle = (ok: boolean) => {
    const resolve = resolver.current
    resolver.current = null
    setRequest(null)
    resolve?.(ok)
  }

  const value = useMemo(() => confirm, [confirm])

  return (
    <ConfirmContext.Provider value={value}>
      {children}
      {request && (
        <Modal
          title={request.title}
          onClose={() => settle(false)}
          footer={
            <div className="flex items-center justify-end gap-2 border-t border-[color:var(--color-rule)] bg-[color:var(--color-panel)] px-4 py-2.5">
              <button type="button" data-autofocus className="btn" onClick={() => settle(false)}>
                {request.cancelLabel ?? t('common.cancel')}
              </button>
              <button type="button" className="btn btn-danger" onClick={() => settle(true)}>
                {request.acceptLabel ?? t('common.confirm')}
              </button>
            </div>
          }
        >
          <p className="max-w-[70ch] whitespace-pre-line text-[13px] text-[color:var(--color-ink)]">
            {request.message}
          </p>
        </Modal>
      )}
    </ConfirmContext.Provider>
  )
}

/**
 * The way a component asks for confirmation. Outside the provider it falls back to the native
 * dialog: it happens only in the tests of isolated components, where there is no surface to
 * render — but the behaviour stays correct.
 */
export function useConfirm(): Confirmer {
  const confirm = useContext(ConfirmContext)
  return (
    confirm ??
    ((request) => Promise.resolve(window.confirm(`${request.title}\n\n${request.message}`)))
  )
}
