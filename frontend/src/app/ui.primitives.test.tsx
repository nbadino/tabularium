// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { RadioGroup, Tabs } from './ui'

afterEach(cleanup)

describe('Tabs', () => {
  it('wires aria-label, aria-controls, aria-labelledby, roving tabIndex, and Arrow/Home/End navigation', () => {
    function Demo() {
      const [tab, setTab] = useState<'a' | 'b' | 'c'>('a')
      return (
        <Tabs
          ariaLabel="Sections"
          value={tab}
          onChange={setTab}
          items={[
            { value: 'a', label: 'Alpha', panel: <p>Panel A</p> },
            { value: 'b', label: 'Beta', disabled: true, panel: <p>Panel B</p> },
            { value: 'c', label: 'Gamma', panel: <p>Panel C</p> },
          ]}
        />
      )
    }

    render(<Demo />)
    const tablist = screen.getByRole('tablist', { name: 'Sections' })
    expect(tablist).toBeInTheDocument()

    const tabA = screen.getByRole('tab', { name: 'Alpha' })
    const tabB = screen.getByRole('tab', { name: 'Beta' })
    const tabC = screen.getByRole('tab', { name: 'Gamma' })

    expect(tabA).toHaveAttribute('aria-selected', 'true')
    expect(tabA).toHaveAttribute('tabindex', '0')
    expect(tabB).toBeDisabled()
    expect(tabB).toHaveAttribute('tabindex', '-1')
    expect(tabC).toHaveAttribute('aria-selected', 'false')
    expect(tabC).toHaveAttribute('tabindex', '-1')

    const panelA = screen.getByRole('tabpanel', { name: 'Alpha' })
    expect(panelA).toHaveTextContent('Panel A')
    expect(tabA.getAttribute('aria-controls')).toBe(panelA.id)
    expect(panelA.getAttribute('aria-labelledby')).toBe(tabA.id)

    // ArrowRight skips disabled tab B and activates + focuses tab C.
    tabA.focus()
    fireEvent.keyDown(tabA, { key: 'ArrowRight' })
    expect(tabC).toHaveFocus()
    expect(tabC).toHaveAttribute('aria-selected', 'true')
    expect(tabC).toHaveAttribute('tabindex', '0')
    expect(tabA).toHaveAttribute('tabindex', '-1')
    const panelC = screen.getByRole('tabpanel', { name: 'Gamma' })
    expect(panelC).toHaveTextContent('Panel C')
    expect(tabC.getAttribute('aria-controls')).toBe(panelC.id)

    // Home returns to first enabled tab; End jumps to last enabled tab.
    fireEvent.keyDown(tabC, { key: 'Home' })
    expect(tabA).toHaveFocus()
    expect(tabA).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(tabA, { key: 'End' })
    expect(tabC).toHaveFocus()
    expect(tabC).toHaveAttribute('aria-selected', 'true')

    // ArrowLeft wraps back to Alpha.
    fireEvent.keyDown(tabC, { key: 'ArrowLeft' })
    expect(tabA).toHaveFocus()
    expect(tabA).toHaveAttribute('aria-selected', 'true')
  })
})

describe('RadioGroup', () => {
  it('exposes a single Tab stop via roving tabIndex and selects options with Arrow/Home/End keys', () => {
    function Demo() {
      const [val, setVal] = useState<'low' | 'mid' | 'high'>('mid')
      return (
        <RadioGroup
          ariaLabel="Priority"
          value={val}
          onChange={setVal}
          options={[
            { value: 'low', label: 'Low' },
            { value: 'mid', label: 'Medium' },
            { value: 'high', label: 'High' },
          ]}
        />
      )
    }

    render(<Demo />)
    expect(screen.getByRole('radiogroup', { name: 'Priority' })).toBeInTheDocument()

    const low = screen.getByRole('radio', { name: 'Low' })
    const mid = screen.getByRole('radio', { name: 'Medium' })
    const high = screen.getByRole('radio', { name: 'High' })

    expect(low).toHaveAttribute('tabindex', '-1')
    expect(mid).toHaveAttribute('tabindex', '0')
    expect(mid).toHaveAttribute('aria-checked', 'true')
    expect(high).toHaveAttribute('tabindex', '-1')

    mid.focus()
    fireEvent.keyDown(mid, { key: 'ArrowRight' })
    expect(high).toHaveFocus()
    expect(high).toHaveAttribute('aria-checked', 'true')
    expect(high).toHaveAttribute('tabindex', '0')
    expect(mid).toHaveAttribute('tabindex', '-1')

    // Wraps from last to first on ArrowDown.
    fireEvent.keyDown(high, { key: 'ArrowDown' })
    expect(low).toHaveFocus()
    expect(low).toHaveAttribute('aria-checked', 'true')
    expect(low).toHaveAttribute('tabindex', '0')

    // End jumps to last; ArrowUp moves to middle; Home jumps to first.
    fireEvent.keyDown(low, { key: 'End' })
    expect(high).toHaveFocus()
    expect(high).toHaveAttribute('aria-checked', 'true')

    fireEvent.keyDown(high, { key: 'ArrowUp' })
    expect(mid).toHaveFocus()
    expect(mid).toHaveAttribute('aria-checked', 'true')

    fireEvent.keyDown(mid, { key: 'Home' })
    expect(low).toHaveFocus()
    expect(low).toHaveAttribute('aria-checked', 'true')
  })
})
