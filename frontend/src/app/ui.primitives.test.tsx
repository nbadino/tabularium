// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { useState } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Listbox, RadioGroup, Tabs } from './ui'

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

  it('supports custom tabClassName, listEnd outside tablist, and onTabMouseDown', () => {
    const onTabMouseDown = vi.fn((e: React.MouseEvent) => {
      e.preventDefault()
    })

    function CustomTabs() {
      const [tab, setTab] = useState<'one' | 'two'>('one')
      return (
        <Tabs
          ariaLabel="Custom strip"
          value={tab}
          onChange={setTab}
          headerClassName="custom-header"
          listClassName="custom-list"
          tabClassName={(_item, selected) => (selected ? 'tab-on' : 'tab-off')}
          onTabMouseDown={onTabMouseDown}
          listEnd={<button type="button">Export</button>}
          items={[
            { value: 'one', label: 'One', panel: <p>First</p> },
            { value: 'two', label: 'Two', panel: <p>Second</p> },
          ]}
        />
      )
    }

    render(<CustomTabs />)
    const tablist = screen.getByRole('tablist', { name: 'Custom strip' })
    const exportBtn = screen.getByRole('button', { name: 'Export' })
    expect(tablist).not.toContainElement(exportBtn)
    expect(tablist.parentElement).toHaveClass('custom-header')
    expect(tablist.parentElement).toContainElement(exportBtn)

    const tabOne = screen.getByRole('tab', { name: 'One' })
    const tabTwo = screen.getByRole('tab', { name: 'Two' })
    expect(tabOne).toHaveClass('tab-on')
    expect(tabTwo).toHaveClass('tab-off')

    const mouseDownEvt = new MouseEvent('mousedown', { bubbles: true, cancelable: true })
    tabTwo.dispatchEvent(mouseDownEvt)
    expect(onTabMouseDown).toHaveBeenCalledTimes(1)
    expect(mouseDownEvt.defaultPrevented).toBe(true)

    fireEvent.click(tabTwo)
    expect(tabOne).toHaveClass('tab-off')
    expect(tabTwo).toHaveClass('tab-on')
  })

  it('falls back to the first enabled tab when the selected value is disabled and handles empty or all-disabled lists', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <Tabs
        ariaLabel="Fallback tabs"
        value="a"
        onChange={onChange}
        items={[
          { value: 'a', label: 'Alpha', disabled: true, panel: <p>Panel A</p> },
          { value: 'b', label: 'Beta', panel: <p>Panel B</p> },
          { value: 'c', label: 'Gamma', panel: <p>Panel C</p> },
        ]}
      />,
    )

    const tabA = screen.getByRole('tab', { name: 'Alpha' })
    const tabB = screen.getByRole('tab', { name: 'Beta' })
    const tabC = screen.getByRole('tab', { name: 'Gamma' })

    expect(tabA).toHaveAttribute('tabindex', '-1')
    expect(tabB).toHaveAttribute('tabindex', '0')
    expect(tabC).toHaveAttribute('tabindex', '-1')

    // Keydown on disabled tab is ignored; vertical arrows are ignored in horizontal Tabs.
    fireEvent.keyDown(tabA, { key: 'ArrowRight' })
    fireEvent.keyDown(tabB, { key: 'ArrowDown' })
    expect(onChange).not.toHaveBeenCalled()

    // All-disabled list leaves all tabs non-tabbable and ignores keyboard navigation.
    rerender(
      <Tabs
        ariaLabel="Fallback tabs"
        value="a"
        onChange={onChange}
        items={[
          { value: 'a', label: 'Alpha', disabled: true, panel: <p>Panel A</p> },
          { value: 'b', label: 'Beta', disabled: true, panel: <p>Panel B</p> },
        ]}
      />,
    )
    expect(screen.getByRole('tab', { name: 'Alpha' })).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('tab', { name: 'Beta' })).toHaveAttribute('tabindex', '-1')
    fireEvent.keyDown(screen.getByRole('tab', { name: 'Alpha' }), { key: 'ArrowRight' })
    expect(onChange).not.toHaveBeenCalled()

    // Empty item list renders cleanly without throwing.
    rerender(<Tabs ariaLabel="Fallback tabs" value="a" onChange={onChange} items={[]} />)
    expect(screen.getByRole('tablist', { name: 'Fallback tabs' })).toBeEmptyDOMElement()
  })
})

describe('Listbox', () => {
  it('implements roving tabIndex and ArrowUp/ArrowDown/Home/End keyboard selection', () => {
    function Demo() {
      const [val, setVal] = useState<number>(1)
      return (
        <Listbox
          ariaLabel="Revisions"
          value={val}
          onChange={setVal}
          optionClassName={(_opt, selected) => (selected ? 'opt-selected' : 'opt-idle')}
          options={[
            { value: 1, label: 'Rev 1', testId: 'opt-1' },
            { value: 2, label: 'Rev 2', disabled: true, testId: 'opt-2' },
            { value: 3, label: 'Rev 3', testId: 'opt-3' },
            { value: 4, label: 'Rev 4', testId: 'opt-4' },
          ]}
        />
      )
    }

    render(<Demo />)
    const listbox = screen.getByRole('listbox', { name: 'Revisions' })
    expect(listbox).toBeInTheDocument()
    expect(Array.from(listbox.children).every((el) => el.getAttribute('role') === 'option')).toBe(
      true,
    )

    const opt1 = within(listbox).getByRole('option', { name: 'Rev 1' })
    const opt2 = within(listbox).getByRole('option', { name: 'Rev 2' })
    const opt3 = within(listbox).getByRole('option', { name: 'Rev 3' })
    const opt4 = within(listbox).getByRole('option', { name: 'Rev 4' })

    expect(opt1).toHaveAttribute('aria-selected', 'true')
    expect(opt1).toHaveAttribute('tabindex', '0')
    expect(opt1).toHaveClass('opt-selected')
    expect(opt2).toBeDisabled()
    expect(opt2).toHaveAttribute('tabindex', '-1')
    expect(opt3).toHaveAttribute('tabindex', '-1')
    expect(opt4).toHaveAttribute('tabindex', '-1')

    // ArrowDown skips disabled Rev 2 -> selects Rev 3.
    opt1.focus()
    fireEvent.keyDown(opt1, { key: 'ArrowDown' })
    expect(opt3).toHaveFocus()
    expect(opt3).toHaveAttribute('aria-selected', 'true')
    expect(opt3).toHaveAttribute('tabindex', '0')
    expect(opt1).toHaveAttribute('tabindex', '-1')

    // End jumps to Rev 4; ArrowDown wraps to Rev 1.
    fireEvent.keyDown(opt3, { key: 'End' })
    expect(opt4).toHaveFocus()
    expect(opt4).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(opt4, { key: 'ArrowDown' })
    expect(opt1).toHaveFocus()
    expect(opt1).toHaveAttribute('aria-selected', 'true')

    // ArrowUp wraps to Rev 4; Home jumps to Rev 1.
    fireEvent.keyDown(opt1, { key: 'ArrowUp' })
    expect(opt4).toHaveFocus()
    expect(opt4).toHaveAttribute('aria-selected', 'true')

    fireEvent.keyDown(opt4, { key: 'Home' })
    expect(opt1).toHaveFocus()
    expect(opt1).toHaveAttribute('aria-selected', 'true')
  })

  it('renders loading, error, and empty states outside any role="listbox"', () => {
    const { rerender } = render(
      <Listbox
        ariaLabel="Revisions"
        value={null}
        onChange={() => {}}
        options={[]}
        loading
        loadingState={<p>Loading revisions…</p>}
        errorState={<p>Failed to load</p>}
        emptyState={<p>No revisions yet</p>}
      />,
    )
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByText('Loading revisions…')).toBeInTheDocument()

    rerender(
      <Listbox
        ariaLabel="Revisions"
        value={null}
        onChange={() => {}}
        options={[]}
        loading={false}
        error={new Error('boom')}
        loadingState={<p>Loading revisions…</p>}
        errorState={<p>Failed to load</p>}
        emptyState={<p>No revisions yet</p>}
      />,
    )
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByText('Failed to load')).toBeInTheDocument()

    rerender(
      <Listbox
        ariaLabel="Revisions"
        value={null}
        onChange={() => {}}
        options={[]}
        loading={false}
        error={null}
        loadingState={<p>Loading revisions…</p>}
        errorState={<p>Failed to load</p>}
        emptyState={<p>No revisions yet</p>}
      />,
    )
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(screen.getByText('No revisions yet')).toBeInTheDocument()
  })

  it('falls back to the first enabled option when the selected value is disabled and handles all-disabled options', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <Listbox
        ariaLabel="Revisions"
        value={1}
        onChange={onChange}
        options={[
          { value: 1, label: 'Rev 1', disabled: true },
          { value: 2, label: 'Rev 2' },
          { value: 3, label: 'Rev 3' },
        ]}
      />,
    )

    const opt1 = screen.getByRole('option', { name: 'Rev 1' })
    const opt2 = screen.getByRole('option', { name: 'Rev 2' })
    const opt3 = screen.getByRole('option', { name: 'Rev 3' })

    expect(opt1).toHaveAttribute('tabindex', '-1')
    expect(opt2).toHaveAttribute('tabindex', '0')
    expect(opt3).toHaveAttribute('tabindex', '-1')

    // Horizontal arrows and Space are not intercepted by Listbox.
    fireEvent.keyDown(opt2, { key: 'ArrowRight' })
    fireEvent.keyDown(opt2, { key: ' ' })
    expect(onChange).not.toHaveBeenCalled()

    rerender(
      <Listbox
        ariaLabel="Revisions"
        value={1}
        onChange={onChange}
        options={[
          { value: 1, label: 'Rev 1', disabled: true },
          { value: 2, label: 'Rev 2', disabled: true },
        ]}
      />,
    )
    expect(screen.getByRole('option', { name: 'Rev 1' })).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('option', { name: 'Rev 2' })).toHaveAttribute('tabindex', '-1')
    fireEvent.keyDown(screen.getByRole('option', { name: 'Rev 1' }), { key: 'ArrowDown' })
    expect(onChange).not.toHaveBeenCalled()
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

  it('selects on Space, falls back when selected value is disabled, and handles empty or all-disabled options', () => {
    const onChange = vi.fn()
    const { rerender } = render(
      <RadioGroup
        ariaLabel="Priority"
        value="low"
        onChange={onChange}
        options={[
          { value: 'low', label: 'Low', disabled: true },
          { value: 'mid', label: 'Medium' },
          { value: 'high', label: 'High' },
        ]}
      />,
    )

    const low = screen.getByRole('radio', { name: 'Low' })
    const mid = screen.getByRole('radio', { name: 'Medium' })
    const high = screen.getByRole('radio', { name: 'High' })

    // Disabled current value falls back to the first enabled option.
    expect(low).toHaveAttribute('tabindex', '-1')
    expect(mid).toHaveAttribute('tabindex', '0')
    expect(high).toHaveAttribute('tabindex', '-1')

    // Space on an enabled radio selects it and prevents default scrolling.
    const spaceEvt = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
    mid.dispatchEvent(spaceEvt)
    expect(spaceEvt.defaultPrevented).toBe(true)
    expect(onChange).toHaveBeenCalledWith('mid')

    // Space on a disabled radio is ignored.
    onChange.mockClear()
    fireEvent.keyDown(low, { key: ' ' })
    expect(onChange).not.toHaveBeenCalled()

    // All-disabled list leaves every radio non-tabbable and ignores keydown.
    rerender(
      <RadioGroup
        ariaLabel="Priority"
        value="low"
        onChange={onChange}
        options={[
          { value: 'low', label: 'Low', disabled: true },
          { value: 'mid', label: 'Medium', disabled: true },
        ]}
      />,
    )
    expect(screen.getByRole('radio', { name: 'Low' })).toHaveAttribute('tabindex', '-1')
    expect(screen.getByRole('radio', { name: 'Medium' })).toHaveAttribute('tabindex', '-1')
    fireEvent.keyDown(screen.getByRole('radio', { name: 'Low' }), { key: 'ArrowRight' })
    expect(onChange).not.toHaveBeenCalled()

    // Empty option list renders cleanly.
    rerender(<RadioGroup ariaLabel="Priority" value="low" onChange={onChange} options={[]} />)
    expect(screen.getByRole('radiogroup', { name: 'Priority' })).toBeEmptyDOMElement()
  })
})
