// @vitest-environment jsdom

import { cleanup, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { createRef } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { setLocale } from '../i18n'
import {
  AccessibleChart,
  Collapsible,
  InfoTip,
  Progress,
  ScrollRegion,
  StepList,
  Switch,
} from './ui'

afterEach(cleanup)

describe('Accessible shared UI primitives', () => {
  it('Progress exposes determinate and indeterminate ARIA attributes, valueText, and tones', () => {
    const { rerender } = render(
      <Progress value={42} min={0} max={100} label="Download" valueText="42.0%" tone="ok" />,
    )
    const bar = screen.getByRole('progressbar', { name: 'Download' })
    expect(bar).toHaveAttribute('aria-valuemin', '0')
    expect(bar).toHaveAttribute('aria-valuemax', '100')
    expect(bar).toHaveAttribute('aria-valuenow', '42')
    expect(bar).toHaveAttribute('aria-valuetext', '42.0%')
    expect(bar.firstElementChild?.className).toContain('bg-[color:var(--color-ok)]')

    rerender(<Progress value={3} min={0} max={12} label="Scanning" valueText="3/12" />)
    expect(bar).toHaveAttribute('aria-valuemax', '12')
    expect(bar).toHaveAttribute('aria-valuenow', '3')

    rerender(<Progress indeterminate label="Scanning" />)
    expect(bar).not.toHaveAttribute('aria-valuenow')
  })

  it('AccessibleChart exposes role=img, aria-describedby summary, patterned legend, and collapsible table', async () => {
    setLocale('en')
    render(
      <AccessibleChart
        label="Loss history"
        summary="Latest loss 0.25, range 0.25–0.80."
        legend={[
          { label: 'Train loss', color: '#a3000e', strokeStyle: 'solid' },
          { label: 'Eval loss', color: '#326b85', strokeStyle: 'dashed' },
        ]}
        columns={['Step', 'Train loss', 'Eval loss']}
        rows={[
          [1, '0.8000', '0.8500'],
          [2, '0.2500', '0.3000'],
        ]}
      >
        <div data-testid="chart-body" />
      </AccessibleChart>,
    )

    const img = screen.getByRole('img', { name: 'Loss history' })
    expect(img).toHaveAccessibleDescription('Latest loss 0.25, range 0.25–0.80.')

    const lines = document.querySelectorAll('ul svg line')
    expect(lines).toHaveLength(2)
    expect(lines[0]).not.toHaveAttribute('stroke-dasharray')
    expect(lines[1]).toHaveAttribute('stroke-dasharray', '4 2.5')

    const summaryToggle = screen.getByText('Data table')
    await userEvent.click(summaryToggle)
    const table = screen.getByRole('table')
    expect(within(table).getByText('0.8000')).toBeInTheDocument()
    expect(within(table).getByText('0.3000')).toBeInTheDocument()
  })

  it('StepList renders semantic ordered list with aria-current=step, icons, and sr-only status text', () => {
    render(
      <StepList
        label="Training phases"
        steps={[
          { id: 'rent', label: 'Rent', status: 'done', statusLabel: 'completed', current: false },
          {
            id: 'train',
            label: 'Train',
            status: 'active',
            statusLabel: 'in progress',
            current: true,
          },
          { id: 'done', label: 'Done', status: 'pending', statusLabel: 'pending', current: false },
        ]}
      />,
    )

    const list = screen.getByRole('list', { name: 'Training phases' })
    expect(list.tagName).toBe('OL')
    const items = within(list).getAllByRole('listitem')
    expect(items).toHaveLength(3)
    expect(items[0]).not.toHaveAttribute('aria-current')
    expect(items[1]).toHaveAttribute('aria-current', 'step')
    expect(items[2]).not.toHaveAttribute('aria-current')
    expect(items[0]).toHaveTextContent('Rent, completed')
    expect(items[1]).toHaveTextContent('Train, in progress')
    expect(items[2]).toHaveTextContent('Done, pending')
    expect(list.querySelectorAll('svg[aria-hidden="true"]')).toHaveLength(3)
  })

  it('ScrollRegion sets tabIndex=0, role=region, aria-label, and forwards ref', () => {
    const ref = createRef<HTMLDivElement>()
    render(
      <ScrollRegion ref={ref} label="Zoomed scan">
        <div>Content</div>
      </ScrollRegion>,
    )
    const region = screen.getByRole('region', { name: 'Zoomed scan' })
    expect(region).toHaveAttribute('tabindex', '0')
    expect(ref.current).toBe(region)
  })

  it('InfoTip toggles tooltip via keyboard (Enter/Space) and dismisses on Escape and outside click', async () => {
    const user = userEvent.setup()
    render(
      <div>
        <InfoTip label="TEDS" tip="Tree-Edit-Distance-based Similarity for tables." />
        <button type="button">Outside</button>
      </div>,
    )

    const trigger = screen.getByRole('button', { name: 'TEDS' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('tooltip')).toBeNull()

    trigger.focus()
    await user.keyboard('{Enter}')
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    const tooltip = screen.getByRole('tooltip')
    expect(tooltip).toHaveTextContent('Tree-Edit-Distance-based Similarity for tables.')
    expect(trigger).toHaveAttribute('aria-describedby', tooltip.id)

    await user.keyboard('{Escape}')
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('tooltip')).toBeNull()
    expect(trigger).toHaveFocus()

    await user.keyboard(' ')
    expect(screen.getByRole('tooltip')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Outside' }))
    expect(screen.queryByRole('tooltip')).toBeNull()
  })

  it('Switch preserves 32x18 visual track inside a 24px-tall keyboard-accessible switch button', async () => {
    const user = userEvent.setup()
    const onToggle = vi.fn()
    const { rerender } = render(
      <Switch checked={false} label="Invert colours" onToggle={onToggle} />,
    )

    const toggle = screen.getByRole('switch', { name: 'Invert colours' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(toggle.className).toContain('min-h-6')
    const track = toggle.querySelector('.switch-track')
    expect(track).toHaveAttribute('aria-hidden', 'true')
    expect(track?.className).toContain('h-[18px]')
    expect(track?.className).toContain('w-8')

    toggle.focus()
    await user.keyboard(' ')
    expect(onToggle).toHaveBeenCalledTimes(1)
    await user.keyboard('{Enter}')
    expect(onToggle).toHaveBeenCalledTimes(2)

    rerender(<Switch checked label="Invert colours" onToggle={onToggle} disabled />)
    expect(toggle).toHaveAttribute('aria-checked', 'true')
    expect(toggle).toBeDisabled()
    await user.click(toggle)
    expect(onToggle).toHaveBeenCalledTimes(2)
  })

  it('Collapsible header button enforces min-h-6 and toggles aria-expanded', async () => {
    const user = userEvent.setup()
    render(
      <Collapsible tab="Advanced options">
        <p>Inner content</p>
      </Collapsible>,
    )

    const button = screen.getByRole('button', { name: 'Advanced options' })
    expect(button.className).toContain('min-h-6')
    expect(button).toHaveAttribute('aria-expanded', 'false')

    await user.click(button)
    expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('Inner content')).toBeInTheDocument()
  })
})
