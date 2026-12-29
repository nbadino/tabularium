// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../i18n'
import { ConfirmProvider } from './confirm'
import {
  GuardedLink,
  UnsavedChangesProvider,
  useUnsavedChanges,
  useUnsavedChangesGuard,
} from './unsavedChanges'

function DirtyForm({ dirty }: { dirty: boolean }) {
  useUnsavedChanges(dirty)
  return <span data-testid="form-state">{dirty ? 'dirty' : 'clean'}</span>
}

function dispatchBeforeUnload(): Event {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event
}

describe('unsavedChanges', () => {
  beforeEach(async () => {
    await setLocale('en')
  })

  afterEach(() => {
    cleanup()
  })

  it('registers and clears beforeunload listeners safely outside UnsavedChangesProvider', () => {
    const { rerender, unmount } = render(<DirtyForm dirty={false} />)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    rerender(<DirtyForm dirty={true} />)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)

    rerender(<DirtyForm dirty={false} />)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)

    rerender(<DirtyForm dirty={true} />)
    expect(dispatchBeforeUnload().defaultPrevented).toBe(true)
    unmount()
    expect(dispatchBeforeUnload().defaultPrevented).toBe(false)
  })

  it('falls back to a no-op guard outside UnsavedChangesProvider', async () => {
    let result: boolean | null = null
    function Probe() {
      const { hasUnsavedChanges, confirmIfDirty } = useUnsavedChangesGuard()
      return (
        <button
          type="button"
          onClick={() => {
            expect(hasUnsavedChanges()).toBe(false)
            void confirmIfDirty().then((ok) => {
              result = ok
            })
          }}
        >
          Check
        </button>
      )
    }
    render(<Probe />)
    fireEvent.click(screen.getByRole('button', { name: 'Check' }))
    await waitFor(() => expect(result).toBe(true))
  })

  it('prompts via ConfirmProvider on GuardedLink when dirty and clears on unmount', async () => {
    const user = userEvent.setup()

    function Harness() {
      const [dirty, setDirty] = useState(true)
      const [mounted, setMounted] = useState(true)
      const location = useLocation()
      return (
        <div>
          <GuardedLink to="/next">Go next</GuardedLink>
          <button type="button" onClick={() => setDirty(false)}>
            Mark clean
          </button>
          <button type="button" onClick={() => setMounted(false)}>
            Unmount form
          </button>
          <span data-testid="path">{location.pathname}</span>
          {mounted && <DirtyForm dirty={dirty} />}
        </div>
      )
    }

    render(
      <ConfirmProvider>
        <UnsavedChangesProvider>
          <MemoryRouter initialEntries={['/start']}>
            <Routes>
              <Route path="*" element={<Harness />} />
            </Routes>
          </MemoryRouter>
        </UnsavedChangesProvider>
      </ConfirmProvider>,
    )

    // Clicking guarded link while dirty opens the shared confirm modal.
    await user.click(screen.getByRole('link', { name: 'Go next' }))
    expect(await screen.findByRole('dialog', { name: 'Unsaved changes' })).toBeInTheDocument()
    expect(screen.getByTestId('path')).toHaveTextContent('/start')

    // Canceling keeps the user on /start.
    await user.click(screen.getByRole('button', { name: 'Stay here' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByTestId('path')).toHaveTextContent('/start')

    // Confirming navigates to /next.
    await user.click(screen.getByRole('link', { name: 'Go next' }))
    await user.click(await screen.findByRole('button', { name: 'Discard changes' }))
    await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/next'))

    // Unmounting the dirty form clears the registry so subsequent navigation does not prompt.
    await user.click(screen.getByRole('button', { name: 'Unmount form' }))
    await user.click(screen.getByRole('link', { name: 'Go next' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })
})
