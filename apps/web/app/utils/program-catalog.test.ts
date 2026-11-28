import { describe, expect, test } from 'vitest'
import { programCatalogPath } from './program-catalog'

describe('programCatalogPath', () => {
  test('scopes the catalog to the Workspace, and to the Team when one is selected', () => {
    expect(programCatalogPath('program-agents', 'ws 1')).toBe('/workspaces/ws%201/program-agents')
    expect(programCatalogPath('program-loops', 'ws-1', 'team-1', 'build')).toBe(
      '/workspaces/ws-1/program-loops/build?teamId=team-1'
    )
  })
})
