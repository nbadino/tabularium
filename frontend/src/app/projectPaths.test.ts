import { describe, expect, it } from 'vitest'
import { projectPath, switchProjectPath } from './projectPaths'

describe('project paths', () => {
  it('builds the project sections', () => {
    expect(projectPath(7)).toBe('/projects/7')
    expect(projectPath(7, 'recognitions')).toBe('/projects/7/recognitions')
    expect(projectPath(7, 'studio', { page: 3 })).toBe('/projects/7/studio?page=3')
  })

  it('switching project keeps the section but not the item inside it', () => {
    expect(switchProjectPath('/projects/2/fine-tuning/train', 9)).toBe('/projects/9/fine-tuning/train')
    expect(switchProjectPath('/projects/2/recognitions/24', 9)).toBe('/projects/9/recognitions')
    expect(switchProjectPath('/projects/2/studio', 9)).toBe('/projects/9/studio')
    expect(switchProjectPath('/projects/2', 9)).toBe('/projects/9')
  })
})
