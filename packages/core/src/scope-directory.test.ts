import { guard } from './schema'
import { describe, expect, test } from 'vitest'
import {
  parseTeamSelectorPage,
  parseWorkspaceSelectorPage,
  TeamSelectorPage,
  ScopeDirectoryIdMaximum,
  WorkspaceSelectorPage
} from './scope-directory'

describe('scope selector directory contracts', () => {
  test('accepts bounded pages and separately included context candidates', () => {
    expect(
      guard(WorkspaceSelectorPage)({
        items: [{ id: 'workspace-0001', name: 'Workspace 1' }],
        included: [{ id: 'workspace-1001', name: 'Workspace 1001' }],
        pageInfo: { hasNextPage: true, endCursor: 'workspace-0001' }
      })
    ).toBe(true)

    expect(
      guard(TeamSelectorPage)({
        items: [{ id: 'team-0001', workspaceId: 'workspace-1', name: 'Team 1' }],
        included: [{ id: 'team-1001', workspaceId: 'workspace-1', name: 'Team 1001' }],
        pageInfo: { hasNextPage: false }
      })
    ).toBe(true)
  })

  test('rejects pagination that claims another page without a cursor', () => {
    expect(
      guard(TeamSelectorPage)({
        items: [],
        included: [],
        pageInfo: { hasNextPage: true }
      })
    ).toBe(false)
  })

  test('strictly parses browser pages and rejects extras, duplicates, and workspace inconsistencies', () => {
    const workspacePage = {
      items: [{ id: 'workspace-1', name: 'Workspace 1' }],
      included: [],
      pageInfo: { hasNextPage: false }
    }

    expect(parseWorkspaceSelectorPage(workspacePage)).toEqual(workspacePage)
    expect(() => parseWorkspaceSelectorPage({ ...workspacePage, unexpected: true })).toThrow(
      'Invalid scope directory page'
    )
    expect(() =>
      parseWorkspaceSelectorPage({
        ...workspacePage,
        included: [{ id: 'workspace-1', name: 'Duplicate' }]
      })
    ).toThrow('Duplicate scope directory item')

    const teamPage = {
      items: [{ id: 'team-1', workspaceId: 'workspace-1', name: 'Team 1' }],
      included: [],
      pageInfo: { hasNextPage: false }
    }

    expect(parseTeamSelectorPage(teamPage, 'workspace-1')).toEqual(teamPage)
    expect(() => parseTeamSelectorPage(teamPage, 'workspace-2')).toThrow('Team belongs to a different workspace')
    expect(() =>
      parseTeamSelectorPage({ ...teamPage, pageInfo: { hasNextPage: true, endCursor: '', extra: true } }, 'workspace-1')
    ).toThrow('Invalid scope directory page')
  })

  test('enforces one canonical identifier bound', () => {
    const tooLong = 'x'.repeat(ScopeDirectoryIdMaximum + 1)
    expect(
      guard(WorkspaceSelectorPage)({
        items: [{ id: tooLong, name: 'Too long' }],
        included: [],
        pageInfo: { hasNextPage: false }
      })
    ).toBe(false)
  })
})
