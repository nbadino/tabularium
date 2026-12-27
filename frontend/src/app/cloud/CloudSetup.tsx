import { ManualPanel } from './ManualPanel'
import { ModalPanel } from './ModalPanel'
import { RunpodPanel } from './RunpodPanel'
import { VastPanel } from './vast/VastPanel'

export type CloudProvider = 'vast' | 'runpod' | 'modal' | 'manual'

/** What every provider's panel is given: the model chosen in the hub. */
export interface ProviderPanelProps {
  adapterId: string
  /** Displayed name of the model. */
  modelLabel: string
  /** The configuration has been saved. */
  onSaved: () => void
}

/**
 * The "Configure" step of the Models hub for a remote destination. Only the chosen provider's
 * panel is mounted, so only that provider is queried.
 */
export function CloudSetup({
  provider,
  ...panel
}: ProviderPanelProps & { provider: CloudProvider }) {
  return (
    <div className="space-y-3">
      {provider === 'vast' && <VastPanel {...panel} />}
      {provider === 'runpod' && <RunpodPanel {...panel} />}
      {provider === 'modal' && <ModalPanel {...panel} />}
      {provider === 'manual' && <ManualPanel {...panel} />}
    </div>
  )
}
