// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { WarnNotice } from './ui'

describe('WarnNotice', () => {
  afterEach(cleanup)

  it('renders role="status" by default', () => {
    render(<WarnNotice title="Warning">Check this</WarnNotice>)
    const notice = screen.getByRole('status')
    expect(notice).toHaveTextContent('Warning')
    expect(notice).toHaveTextContent('Check this')
  })

  it('renders role="alert" when live="assertive"', () => {
    render(
      <WarnNotice title="Urgent" live="assertive">
        Act now
      </WarnNotice>,
    )
    const notice = screen.getByRole('alert')
    expect(notice).toHaveTextContent('Urgent')
    expect(notice).toHaveTextContent('Act now')
  })

  it('omits live region role when live="off"', () => {
    render(
      <WarnNotice title="Static" live="off">
        Read-only notice
      </WarnNotice>,
    )
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Read-only notice')).toBeInTheDocument()
  })
})
