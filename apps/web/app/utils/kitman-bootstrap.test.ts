import type { Me, WorkspaceSelectorItem, WorkspaceSelectorPage } from '@kitman/core'
import { describe, expect, test, vi } from 'vitest'
import { bootstrapKitmanContext, type KitmanBootstrapApi } from './kitman-bootstrap'

const session = (overrides: Partial<Me> = {}) =>
  // SAFETY: the fixture fills every session field bootstrap reads.
  ({
    actorType: 'human',
    actorId: 'user-1',
    userId: 'user-1',
    credentialType: 'human_session',
    ...overrides
  }) as Me

const workspace = (id: string) => ({ id, name: id }) satisfies WorkspaceSelectorItem

const workspacePage = (
  items: readonly WorkspaceSelectorItem[],
  included: readonly WorkspaceSelectorItem[] = []
): WorkspaceSelectorPage => ({
  items: [...items],
  included: [...included],
  pageInfo: { hasNextPage: false }
})

function api(overrides: Partial<KitmanBootstrapApi> = {}): KitmanBootstrapApi {
  return {
    getMe: vi.fn<KitmanBootstrapApi['getMe']>(async () => session()),
    listWorkspaceSelectorPage: vi.fn<KitmanBootstrapApi['listWorkspaceSelectorPage']>(async () =>
      workspacePage([workspace('workspace-1')])
    ),
    ...overrides
  }
}

describe('Kitman app-shell bootstrap', () => {
  test('resolves a workspace-only context from unscoped auth and the workspace directory', async () => {
    const calls: string[] = []

    const queryApi = api({
      getMe: vi.fn<KitmanBootstrapApi['getMe']>(async () => {
        calls.push('me')

        return session({ activeWorkspaceId: 'workspace-1', workspaceRole: 'admin' })
      }),
      listWorkspaceSelectorPage: vi.fn<KitmanBootstrapApi['listWorkspaceSelectorPage']>(async () => {
        calls.push('workspaces')

        return workspacePage([workspace('workspace-1')])
      })
    })

    const result = await bootstrapKitmanContext({ api: queryApi, configuredDefaultWorkspaceId: 'workspace-1' })

    expect(calls).toEqual(['me', 'workspaces'])
    expect(result).toEqual({
      status: 'ready',
      session: session({ activeWorkspaceId: 'workspace-1', workspaceRole: 'admin' }),
      scopedSession: session({ activeWorkspaceId: 'workspace-1', workspaceRole: 'admin' }),
      workspaces: [workspace('workspace-1')],
      workspacePage: workspacePage([workspace('workspace-1')]),
      context: { status: 'ready', workspaceId: 'workspace-1', workspaceSource: 'session', generation: 0 }
    })
  })

  test('reads scoped auth when the unscoped actor represents another workspace', async () => {
    const calls: string[] = []

    const queryApi = api({
      getMe: vi.fn<KitmanBootstrapApi['getMe']>(async workspaceId => {
        calls.push(workspaceId === undefined ? 'me' : `me:${workspaceId}`)

        return session({ activeWorkspaceId: 'workspace-other', workspaceRole: 'admin' })
      })
    })

    const result = await bootstrapKitmanContext({ api: queryApi })

    expect(result.status).toBe('ready')
    expect(calls).toEqual(['me', 'me:workspace-1'])
  })

  test('clears an invalid persisted workspace while preserving the validated fallback', async () => {
    const result = await bootstrapKitmanContext({ api: api(), cookieWorkspaceId: 'workspace-missing' })

    expect(result).toMatchObject({
      status: 'ready',
      clearWorkspaceCookie: true,
      context: { workspaceId: 'workspace-1', workspaceSource: 'first_accessible' }
    })
  })

  test('stops before scoped reads for an invalid explicit route workspace', async () => {
    const queryApi = api()
    const result = await bootstrapKitmanContext({ api: queryApi, routeWorkspaceId: 'workspace-missing' })

    expect(result).toEqual({ status: 'route_not_found', resource: 'workspace' })
    expect(queryApi.getMe).toHaveBeenCalledTimes(1)
  })

  test('commits an empty context when the person has no workspace', async () => {
    const result = await bootstrapKitmanContext({
      api: api({
        listWorkspaceSelectorPage: vi.fn<KitmanBootstrapApi['listWorkspaceSelectorPage']>(async () => workspacePage([]))
      })
    })

    expect(result).toMatchObject({ status: 'empty', context: { status: 'empty', workspaceId: null } })
  })

  test('a changed workspace carries no Team into the new context', async () => {
    const result = await bootstrapKitmanContext({
      api: api({
        listWorkspaceSelectorPage: vi.fn<KitmanBootstrapApi['listWorkspaceSelectorPage']>(async () =>
          workspacePage([workspace('workspace-1'), workspace('workspace-2')])
        )
      }),
      cookieWorkspaceId: 'workspace-2'
    })

    expect(result.status === 'ready' && result.context).toEqual({
      status: 'ready',
      workspaceId: 'workspace-2',
      workspaceSource: 'cookie',
      generation: 0
    })
  })
})
