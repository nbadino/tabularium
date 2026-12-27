// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../i18n'
import { ErrorNotice } from './ui'

afterEach(() => {
  cleanup()
  setLocale('it')
})

describe('ErrorNotice', () => {
  it('renders an inline retry button without a close button when only onRetry is provided', () => {
    setLocale('en')
    const onRetry = vi.fn()
    render(<ErrorNotice error={new Error('Boom')} onRetry={onRetry} />)

    expect(screen.getByRole('alert')).toBeInTheDocument()
    const retryBtn = screen.getByRole('button', { name: 'Retry' })
    expect(retryBtn).toBeEnabled()
    expect(screen.queryByRole('button', { name: /Close/i })).not.toBeInTheDocument()

    fireEvent.click(retryBtn)
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('disables the retry button and displays the retrying label while in flight', () => {
    setLocale('en')
    const onRetry = vi.fn()
    render(<ErrorNotice error={new Error('Boom')} onRetry={onRetry} retrying />)

    const retryBtn = screen.getByRole('button', { name: 'Retrying…' })
    expect(retryBtn).toBeDisabled()
    fireEvent.click(retryBtn)
    expect(onRetry).not.toHaveBeenCalled()
  })

  it('supports a custom retryLabel and localized labels in it/en/fr', () => {
    const onRetry = vi.fn()
    const { rerender } = render(
      <ErrorNotice error={new Error('Boom')} onRetry={onRetry} retryLabel="Reload status" />,
    )
    expect(screen.getByRole('button', { name: 'Reload status' })).toBeInTheDocument()

    setLocale('it')
    rerender(<ErrorNotice error={new Error('Boom')} onRetry={onRetry} />)
    expect(screen.getByRole('button', { name: 'Riprova' })).toBeInTheDocument()
    rerender(<ErrorNotice error={new Error('Boom')} onRetry={onRetry} retrying />)
    expect(screen.getByRole('button', { name: 'Nuovo tentativo…' })).toBeDisabled()

    setLocale('fr')
    rerender(<ErrorNotice error={new Error('Boom')} onRetry={onRetry} />)
    expect(screen.getByRole('button', { name: 'Réessayer' })).toBeInTheDocument()
    rerender(<ErrorNotice error={new Error('Boom')} onRetry={onRetry} retrying />)
    expect(screen.getByRole('button', { name: 'Nouvel essai…' })).toBeDisabled()
  })

  it('renders both retry and close buttons for non-blocking dismissible errors', () => {
    setLocale('en')
    const onRetry = vi.fn()
    const onDismiss = vi.fn()
    render(<ErrorNotice error={new Error('Boom')} onRetry={onRetry} onDismiss={onDismiss} />)

    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
    const closeBtn = screen.getByRole('button', { name: /Close/i })
    fireEvent.click(closeBtn)
    expect(onDismiss).toHaveBeenCalledTimes(1)
  })
})
