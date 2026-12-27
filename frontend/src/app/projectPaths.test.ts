import { describe, expect, it } from 'vitest'
import { modelsHubPath, projectPath, switchProjectPath, validateReturnTo } from './projectPaths'

describe('project paths', () => {
  it('builds the project sections', () => {
    expect(projectPath(7)).toBe('/projects/7')
    expect(projectPath(7, 'recognitions')).toBe('/projects/7/recognitions')
    expect(projectPath(7, 'studio', { page: 3 })).toBe('/projects/7/studio?page=3')
  })

  it('switching project keeps the section but not the item inside it', () => {
    expect(switchProjectPath('/projects/2/fine-tuning/train', 9)).toBe(
      '/projects/9/fine-tuning/train',
    )
    expect(switchProjectPath('/projects/2/recognitions/24', 9)).toBe('/projects/9/recognitions')
    expect(switchProjectPath('/projects/2/studio', 9)).toBe('/projects/9/studio')
    expect(switchProjectPath('/projects/2', 9)).toBe('/projects/9')
  })
})

describe('validateReturnTo & modelsHubPath', () => {
  it('accepts internal project routes with optional subpaths and query strings', () => {
    expect(validateReturnTo('/projects/4')).toBe('/projects/4')
    expect(validateReturnTo('/projects/4/recognitions')).toBe('/projects/4/recognitions')
    expect(validateReturnTo('/projects/4/fine-tuning/compare')).toBe(
      '/projects/4/fine-tuning/compare',
    )
    expect(validateReturnTo('/projects/4?collection=2')).toBe('/projects/4?collection=2')
    expect(validateReturnTo('/progetti/4/riconoscimenti')).toBe('/progetti/4/riconoscimenti')
  })

  it('rejects open redirects, non-project paths, and traversal attempts', () => {
    expect(validateReturnTo(null)).toBeNull()
    expect(validateReturnTo('')).toBeNull()
    expect(validateReturnTo('https://evil.example/projects/4')).toBeNull()
    expect(validateReturnTo('//evil.example/projects/4')).toBeNull()
    expect(validateReturnTo('/models')).toBeNull()
    expect(validateReturnTo('/projects/')).toBeNull()
    expect(validateReturnTo('/projects/4/../../evil')).toBeNull()
    expect(validateReturnTo('/projects/4\\evil')).toBeNull()
    expect(validateReturnTo('/projects/4\r\nLocation: https://evil.example')).toBeNull()
  })

  it('builds /models links with encoded returnTo only for valid project routes', () => {
    expect(modelsHubPath('/projects/4/recognitions')).toBe(
      '/models?returnTo=%2Fprojects%2F4%2Frecognitions',
    )
    expect(modelsHubPath('https://evil.example')).toBe('/models')
    expect(modelsHubPath(null)).toBe('/models')
  })
})
