// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { CommandBox } from './cloud/CommandBox'
import { LiveAnnouncer, useLiveAnnounce } from './LiveAnnouncer'

function Harness() {
  const announce = useLiveAnnounce()
  return (
    <div>
      <button type="button" onClick={() => announce('Copied')}>
        polite
      </button>
      <button type="button" onClick={() => announce('Network down', { politeness: 'assertive' })}>
        assertive
      </button>
      <button type="button" onClick={() => announce('Phase: rent', { dedupeKey: 'job' })}>
        poll-rent
      </button>
      <button type="button" onClick={() => announce('Phase: train', { dedupeKey: 'job' })}>
        poll-train
      </button>
      <button type="button" onClick={() => announce('', { dedupeKey: 'job' })}>
        poll-reset
      </button>
    </div>
  )
}

describe('LiveAnnouncer', () => {
  afterEach(() => {
    cleanup()
    vi.restoreAllMocks()
  })

  it('pre-mounts both polite and assertive live regions on initial load', () => {
    render(
      <LiveAnnouncer>
        <div>content</div>
      </LiveAnnouncer>,
    )

    const polite = document.querySelector('[data-live-announcer="polite"]')
    const assertive = document.querySelector('[data-live-announcer="assertive"]')
    expect(polite).toBeInTheDocument()
    expect(polite).toHaveAttribute('role', 'status')
    expect(polite).toHaveAttribute('aria-live', 'polite')
    expect(polite).toHaveAttribute('aria-atomic', 'true')
    expect(polite).toHaveClass('sr-only')

    expect(assertive).toBeInTheDocument()
    expect(assertive).toHaveAttribute('role', 'alert')
    expect(assertive).toHaveAttribute('aria-live', 'assertive')
    expect(assertive).toHaveAttribute('aria-atomic', 'true')
    expect(assertive).toHaveClass('sr-only')
  })

  it('announces polite and assertive messages without moving keyboard focus', () => {
    render(
      <LiveAnnouncer>
        <Harness />
      </LiveAnnouncer>,
    )

    const politeBtn = screen.getByRole('button', { name: 'polite' })
    politeBtn.focus()
    fireEvent.click(politeBtn)
    expect(document.querySelector('[data-live-announcer="polite"]')).toHaveTextContent('Copied')
    expect(document.activeElement).toBe(politeBtn)

    const assertiveBtn = screen.getByRole('button', { name: 'assertive' })
    assertiveBtn.focus()
    fireEvent.click(assertiveBtn)
    expect(document.querySelector('[data-live-announcer="assertive"]')).toHaveTextContent(
      'Network down',
    )
    expect(document.activeElement).toBe(assertiveBtn)
  })

  it('clears and re-inserts identical strings on the next animation frame for repeated actions', () => {
    const callbacks: FrameRequestCallback[] = []
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      callbacks.push(cb)
      return callbacks.length
    })
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {})

    render(
      <LiveAnnouncer>
        <Harness />
      </LiveAnnouncer>,
    )

    const politeBtn = screen.getByRole('button', { name: 'polite' })
    const politeRegion = document.querySelector('[data-live-announcer="polite"]')!

    fireEvent.click(politeBtn)
    expect(politeRegion).toHaveTextContent('Copied')

    // Second identical announcement clears synchronously and re-inserts on next rAF.
    fireEvent.click(politeBtn)
    expect(politeRegion).toHaveTextContent('')
    expect(callbacks).toHaveLength(1)

    act(() => {
      callbacks[0](16)
    })
    expect(politeRegion).toHaveTextContent('Copied')
  })

  it('deduplicates repeated polling announcements per dedupeKey until the phase changes', () => {
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame')

    render(
      <LiveAnnouncer>
        <Harness />
      </LiveAnnouncer>,
    )

    const politeRegion = document.querySelector('[data-live-announcer="polite"]')!
    fireEvent.click(screen.getByRole('button', { name: 'poll-rent' }))
    expect(politeRegion).toHaveTextContent('Phase: rent')

    // Polling tick with the same phase does not clear or schedule a re-announcement.
    fireEvent.click(screen.getByRole('button', { name: 'poll-rent' }))
    expect(politeRegion).toHaveTextContent('Phase: rent')
    expect(rafSpy).not.toHaveBeenCalled()

    // Phase change announces once.
    fireEvent.click(screen.getByRole('button', { name: 'poll-train' }))
    expect(politeRegion).toHaveTextContent('Phase: train')

    // Resetting the key allows announcing a previous phase again on a new run.
    fireEvent.click(screen.getByRole('button', { name: 'poll-reset' }))
    fireEvent.click(screen.getByRole('button', { name: 'poll-rent' }))
    expect(politeRegion).toHaveTextContent('Phase: rent')
  })

  it('announces clipboard copy confirmation from CommandBox without moving focus', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      configurable: true,
    })

    render(
      <LiveAnnouncer>
        <CommandBox command="echo hello" />
      </LiveAnnouncer>,
    )

    const copyBtn = screen.getByRole('button')
    copyBtn.focus()
    await act(async () => {
      fireEvent.click(copyBtn)
    })

    expect(writeText).toHaveBeenCalledWith('echo hello')
    expect(document.querySelector('[data-live-announcer="polite"]')?.textContent?.trim()).not.toBe(
      '',
    )
    expect(document.activeElement).toBe(copyBtn)
  })
})
