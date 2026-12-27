// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import '@testing-library/jest-dom/vitest'
import { Field, FieldGroup, PasswordInput } from './ui'

afterEach(cleanup)

describe('Field', () => {
  it('associates sibling label htmlFor with generated id and links hint via aria-describedby', () => {
    render(
      <Field label="Nome progetto" hint="Scegli un nome breve.">
        <input className="fld" />
      </Field>,
    )

    const input = screen.getByLabelText('Nome progetto')
    const label = screen.getByText('Nome progetto')
    expect(label.tagName).toBe('LABEL')
    expect(label).not.toContainElement(input)
    expect(label).toHaveAttribute('for', input.id)
    expect(input.id).toBeTruthy()
    expect(input).toHaveAccessibleDescription('Scegli un nome breve.')
    expect(input).not.toHaveAttribute('aria-invalid')
  })

  it('links error with role="alert", sets aria-invalid="true", and merges existing aria-describedby', () => {
    render(
      <>
        <p id="extra-help">Aiuto esterno</p>
        <Field label="Issuer" error="Campo obbligatorio">
          <input className="fld" aria-describedby="extra-help" />
        </Field>
      </>,
    )

    const input = screen.getByLabelText('Issuer')
    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Campo obbligatorio')
    expect(alert.id).toBeTruthy()
    expect(input).toHaveAttribute('aria-invalid', 'true')
    const describedBy = input.getAttribute('aria-describedby') ?? ''
    expect(describedBy.split(/\s+/)).toEqual(expect.arrayContaining(['extra-help', alert.id]))
  })

  it('supports render-prop children for wrapped layouts', () => {
    render(
      <Field label="Margine alto" hint="Percentuale">
        {(fieldProps) => (
          <div className="flex items-center">
            <input {...fieldProps} type="number" className="fld" />
            <span>%</span>
          </div>
        )}
      </Field>,
    )

    const input = screen.getByLabelText('Margine alto')
    expect(input.tagName).toBe('INPUT')
    expect(input).toHaveAccessibleDescription('Percentuale')
  })

  it('forwards id, aria-describedby, and aria-invalid to PasswordInput', () => {
    render(
      <Field label="Password" error="Troppo corta">
        <PasswordInput value="abc" onChange={() => {}} autoComplete="new-password" />
      </Field>,
    )

    const input = screen.getByLabelText('Password')
    const alert = screen.getByRole('alert')
    expect(input).toHaveAttribute('aria-invalid', 'true')
    expect(input).toHaveAttribute('aria-describedby', alert.id)
    expect(input).toHaveAttribute('autocomplete', 'new-password')
  })
})

describe('FieldGroup', () => {
  it('renders native fieldset and legend with linked hint and role="alert" error', () => {
    const { rerender } = render(
      <FieldGroup legend="Colore" hint="Scegli un colore.">
        <input type="color" aria-label="Colore" />
        <input aria-label="Codice colore esadecimale" />
      </FieldGroup>,
    )

    const group = screen.getByRole('group', { name: 'Colore' })
    expect(group.tagName).toBe('FIELDSET')
    expect(group).toHaveAccessibleDescription('Scegli un colore.')
    expect(group.querySelector('label')).toBeNull()

    rerender(
      <FieldGroup legend="Colore" error="Formato non valido">
        <input type="color" aria-label="Colore" />
        <input aria-label="Codice colore esadecimale" />
      </FieldGroup>,
    )

    const alert = screen.getByRole('alert')
    expect(alert).toHaveTextContent('Formato non valido')
    expect(group).toHaveAttribute('aria-describedby', alert.id)
  })
})
