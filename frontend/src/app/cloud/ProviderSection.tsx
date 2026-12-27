import type { ReactNode } from 'react'
import { Module } from '../ui'

/** Frame of a provider's panel, numbered like the "Configure" step of the hub it lives in. */
export function ProviderSection({
  tab,
  aux,
  children,
}: {
  tab: string
  aux?: ReactNode
  children: ReactNode
}) {
  return (
    <Module tab={`3 · ${tab}`} aux={aux}>
      {children}
    </Module>
  )
}
