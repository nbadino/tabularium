import { describe, expect, it } from 'vitest'
import { vastRequirements } from './requirements'
import type { VastModel } from './types'

const recipe = (fields: Partial<VastModel>) => fields as VastModel

describe('vastRequirements', () => {
  it('adds the margins of the host to what the recipe needs', () => {
    expect(
      vastRequirements(
        recipe({
          min_free_disk_gb: 35,
          min_free_vram_gb: 10.5,
          min_free_ram_gb: 16,
          min_cuda_driver: 12.4,
        }),
      ),
    ).toEqual({ freeDiskGb: 35, diskGb: 70, vramGb: 13, hostRamGb: 20, cuda: 12.4 })
  })

  it('has cautious values while the recipe is loading', () => {
    expect(vastRequirements(undefined)).toEqual({
      freeDiskGb: 22,
      diskGb: 80,
      vramGb: 24,
      hostRamGb: 12,
      cuda: 12.9,
    })
  })
})
