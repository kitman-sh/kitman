import { describe, expect, test } from 'vitest'
import { chooseWorkspaceContext, createContextSwitchCoordinator, type WorkspaceContextCandidate } from './team-context'

const workspaces = [{ id: 'workspace-1' }, { id: 'workspace-2' }]

describe('workspace context resolution', () => {
  test('prefers explicit route, then cookie, session, configured default, and first accessible', () => {
    const input: WorkspaceContextCandidate = {
      routeWorkspaceId: 'workspace-1',
      cookieWorkspaceId: 'workspace-2',
      activeWorkspaceId: 'workspace-2',
      configuredDefaultWorkspaceId: 'workspace-2',
      accessibleWorkspaces: workspaces
    }

    expect(chooseWorkspaceContext(input)).toMatchObject({ workspaceId: 'workspace-1', source: 'route' })
    expect(chooseWorkspaceContext({ ...input, routeWorkspaceId: undefined })).toMatchObject({
      workspaceId: 'workspace-2',
      source: 'cookie'
    })
    expect(
      chooseWorkspaceContext({ ...input, routeWorkspaceId: undefined, cookieWorkspaceId: undefined })
    ).toMatchObject({ workspaceId: 'workspace-2', source: 'session' })
    expect(
      chooseWorkspaceContext({
        ...input,
        routeWorkspaceId: undefined,
        cookieWorkspaceId: undefined,
        activeWorkspaceId: undefined
      })
    ).toMatchObject({ workspaceId: 'workspace-2', source: 'configured_default' })
    expect(
      chooseWorkspaceContext({
        ...input,
        routeWorkspaceId: undefined,
        cookieWorkspaceId: undefined,
        activeWorkspaceId: undefined,
        configuredDefaultWorkspaceId: undefined
      })
    ).toMatchObject({ workspaceId: 'workspace-1', source: 'first_accessible' })
  })

  test('does not treat an invalid persisted candidate as authorization', () => {
    expect(
      chooseWorkspaceContext({
        cookieWorkspaceId: 'workspace-missing',
        configuredDefaultWorkspaceId: 'workspace-missing',
        accessibleWorkspaces: workspaces
      })
    ).toMatchObject({
      workspaceId: 'workspace-1',
      source: 'first_accessible',
      clearCookie: true
    })
  })

  test('returns an explicit route not-found result instead of falling back', () => {
    expect(
      chooseWorkspaceContext({
        routeWorkspaceId: 'workspace-missing',
        cookieWorkspaceId: 'workspace-1',
        accessibleWorkspaces: workspaces
      })
    ).toEqual({ kind: 'route_not_found', resource: 'workspace' })
  })

  test('commits an empty authenticated workspace directory without inventing a selection', () => {
    expect(chooseWorkspaceContext({ accessibleWorkspaces: [] })).toEqual({ kind: 'empty' })
  })
})

describe('atomic context switching', () => {
  test('keeps a stale validation result from overwriting a newer generation', async () => {
    const commits: string[] = []
    let resolveFirst!: (value: string) => void

    const coordinator = createContextSwitchCoordinator<string>({
      commit: value => commits.push(value),
      validate: value =>
        value === 'first'
          ? new Promise<string>(resolve => {
              resolveFirst = resolve
            })
          : Promise.resolve(value)
    })

    const first = coordinator.switch('first')
    const second = coordinator.switch('second')
    expect(await second).toEqual({ kind: 'committed', generation: 2, value: 'second' })
    resolveFirst('first')

    expect(await first).toEqual({ kind: 'stale', generation: 1 })
    expect(commits).toEqual(['second'])
  })

  test('supports a shared generation across switcher instances', async () => {
    const commits: string[] = []
    let resolveFirst!: (value: string) => void
    let generation = 0

    const coordinatorInput = {
      nextGeneration: () => ++generation,
      isCurrentGeneration: (value: number) => value === generation,
      commit: (value: string) => commits.push(value),
      validate: (value: string) =>
        value === 'first'
          ? new Promise<string>(resolve => {
              resolveFirst = resolve
            })
          : Promise.resolve(value)
    }

    const firstCoordinator = createContextSwitchCoordinator(coordinatorInput)
    const secondCoordinator = createContextSwitchCoordinator(coordinatorInput)

    const first = firstCoordinator.switch('first')
    const second = secondCoordinator.switch('second')
    expect(await second).toEqual({ kind: 'committed', generation: 2, value: 'second' })
    resolveFirst('first')

    expect(await first).toEqual({ kind: 'stale', generation: 1 })
    expect(commits).toEqual(['second'])
  })
})
