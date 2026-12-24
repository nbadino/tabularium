import type { VastModel } from './types'

/** What a rented machine must offer to serve a model, derived from the model's recipe. */
export interface VastRequirements {
  /** Free space the recipe needs inside the container. */
  freeDiskGb: number
  /** Container quota to rent. */
  diskGb: number
  vramGb: number
  hostRamGb: number
  cuda: number
}

export function vastRequirements(recipe: VastModel | undefined): VastRequirements {
  const freeDiskGb = recipe?.min_free_disk_gb ?? 22
  return {
    freeDiskGb,
    // Vast's `disk` is the container quota, not the free space seen by the installer. Reserve
    // 28 GB for the base image and common system tools, then add the model recipe's free-space
    // budget, rounded to a 10 GB tier.
    diskGb: recipe ? Math.ceil((freeDiskGb + 28) / 10) * 10 : 80,
    // Vast reports installed VRAM, whereas setup measures free VRAM. Keep a small 2 GB
    // host/runtime allowance without rounding to broad 4 GB tiers; those tiers unnecessarily hide
    // otherwise usable budget GPUs.
    vramGb: recipe ? Math.ceil(recipe.min_free_vram_gb + 2) : 24,
    // Vast reports total host RAM, while the setup preflight checks MemAvailable. Reserve room for
    // the OS and host-side pipeline workers when searching.
    hostRamGb: (recipe?.min_free_ram_gb ?? 8) + 4,
    // The pinned vLLM recipes require the CUDA 12.9 driver.
    cuda: recipe?.min_cuda_driver ?? 12.9,
  }
}
