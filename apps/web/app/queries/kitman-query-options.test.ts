import type { Me, TeamSelectorPage, WorkspaceSelectorPage } from '@kitman/core'
import { describe, expect, test, vi } from 'vitest'
import {
  authSessionQueryKey,
  teamDirectoryQueryOptions,
  workspaceDirectoryQueryOptions,
  type KitmanQueryApi
} from './kitman-query-options'

// SAFETY: the options pass the session through without reading it.
const session = {} as Me

// SAFETY: an empty directory page; the schema treats the missing optional fields as absent.
const workspacePage = { items: [], included: [], pageInfo: { hasNextPage: false } } as WorkspaceSelectorPage

// SAFETY: an empty directory page; the schema treats the missing optional fields as absent.
const teamPage = { items: [], included: [], pageInfo: { hasNextPage: false } } as TeamSelectorPage

function api(): KitmanQueryApi {
  return {
    getMe: vi.fn<KitmanQueryApi['getMe']>(async () => session),
    listWorkspaceSelectorPage: vi.fn<KitmanQueryApi['listWorkspaceSelectorPage']>(async () => workspacePage),
    listTeamSelectorPage: vi.fn<KitmanQueryApi['listTeamSelectorPage']>(async () => teamPage)
  }
}

describe('Kitman query options', () => {
  test('uses the unscoped authentication key before a workspace is validated', () => {
    expect(authSessionQueryKey()).toEqual(['kitman', 'auth-session', 'unscoped'])
    expect(authSessionQueryKey('workspace-1')).toEqual(['kitman', 'auth-session', 'workspace-1'])
  })

  test('keeps team directory identity scoped to its workspace', async () => {
    const queryApi = api()
    const options = teamDirectoryQueryOptions({ api: queryApi, workspaceId: 'workspace-1' })
    const signal = new AbortController().signal

    expect(options.queryKey).toEqual(['kitman', 'scope-directory', 'workspaces', 'workspace-1', 'teams', []])
    expect(options.staleTime).toBe(5 * 60_000)
    // SAFETY: the query functions only read the abort signal from their context.
    await options.queryFn({ signal } as never)
    expect(queryApi.listTeamSelectorPage).toHaveBeenCalledWith(
      { workspaceId: 'workspace-1', limit: 50, includeIds: [] },
      signal
    )
  })

  test('normalizes includeIds for team directory query keys and request payload', async () => {
    const queryApi = api()

    const options = teamDirectoryQueryOptions({
      api: queryApi,
      workspaceId: 'workspace-1',
      includeIds: ['z-team', 'a-team', 'a-team']
    })

    expect(options.queryKey).toEqual([
      'kitman',
      'scope-directory',
      'workspaces',
      'workspace-1',
      'teams',
      ['a-team', 'z-team']
    ])
    // SAFETY: the query functions only read the abort signal from their context.
    await options.queryFn({ signal: undefined } as never)
    expect(queryApi.listTeamSelectorPage).toHaveBeenCalledWith(
      {
        workspaceId: 'workspace-1',
        limit: 50,
        includeIds: ['a-team', 'z-team']
      },
      undefined
    )
  })

  test('filters malformed includeIds before team directory request execution', async () => {
    const queryApi = api()
    const includeIds = JSON.parse('["team-1","",123,"team-2"]')

    const options = teamDirectoryQueryOptions({
      api: queryApi,
      workspaceId: 'workspace-1',
      includeIds
    })

    // SAFETY: the query functions only read the abort signal from their context.
    await options.queryFn({ signal: undefined } as never)
    expect(queryApi.listTeamSelectorPage).toHaveBeenCalledWith(
      {
        workspaceId: 'workspace-1',
        limit: 50,
        includeIds: ['team-1', 'team-2']
      },
      undefined
    )
  })

  test('uses the same pure factory for the app-shell workspace directory', async () => {
    const queryApi = api()
    const options = workspaceDirectoryQueryOptions({ api: queryApi })

    expect(options.queryKey).toEqual(['kitman', 'scope-directory', 'workspaces', []])
    expect(options.staleTime).toBe(5 * 60_000)
    // SAFETY: the query functions only read the abort signal from their context.
    await options.queryFn({ signal: undefined } as never)
    expect(queryApi.listWorkspaceSelectorPage).toHaveBeenCalledWith({ limit: 50, includeIds: [] }, undefined)
  })

  test('normalizes includeIds for workspace directory query keys and request payload', async () => {
    const queryApi = api()

    const options = workspaceDirectoryQueryOptions({
      api: queryApi,
      includeIds: ['z-workspace', 'a-workspace', 'a-workspace', '']
    })

    expect(options.queryKey).toEqual(['kitman', 'scope-directory', 'workspaces', ['a-workspace', 'z-workspace']])
    // SAFETY: the query functions only read the abort signal from their context.
    await options.queryFn({ signal: undefined } as never)
    expect(queryApi.listWorkspaceSelectorPage).toHaveBeenCalledWith(
      { limit: 50, includeIds: ['a-workspace', 'z-workspace'] },
      undefined
    )
  })

  test('filters malformed includeIds before workspace directory query execution', async () => {
    const queryApi = api()
    const includeIds = JSON.parse('["workspace-1","",123,"workspace-2"]')

    const options = workspaceDirectoryQueryOptions({ api: queryApi, includeIds })

    // SAFETY: the query functions only read the abort signal from their context.
    await options.queryFn({ signal: undefined } as never)
    expect(queryApi.listWorkspaceSelectorPage).toHaveBeenCalledWith(
      { limit: 50, includeIds: ['workspace-1', 'workspace-2'] },
      undefined
    )
  })
})
