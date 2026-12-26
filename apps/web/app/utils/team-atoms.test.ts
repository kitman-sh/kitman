import { AtomRegistry } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { TeamDetail } from '@kitman-sh/sdk/effect'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { invalidateKeysAtom, kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'
import { joinTeamAtom, teamAtom, teamDirectoryAtom, teamsAtom } from './team-atoms'

const platform = {
  id: 'team-1',
  key: 'PLA',
  name: 'Platform',
  visibility: 'workspace' as const,
  memberCount: 1,
  isMember: false
}

const detail: TeamDetail = {
  ...platform,
  states: [],
  defaultStateId: 's2',
  milestoneMapping: {},
  members: [],
  nonMembers: [],
  triageRotation: { memberIds: [] }
}

/** A registry whose atoms reach a fake Kitman API that records each request. */
const registryWithApi = () => {
  const requests: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname

    requests.push(`${init?.method ?? 'GET'} ${path}`)

    return Promise.resolve(new Response(encodeJsonStringSync(path.endsWith('/teams') ? { items: [platform] } : detail)))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  return { registry, requests }
}

describe('Team atoms', () => {
  it.effect('read Teams, and read them again once a write changes them', () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const list = teamsAtom('ws-1')
      const team = teamAtom('ws-1')('team-1')

      registry.mount(list)
      registry.mount(team)

      expect(yield* AtomRegistry.getResult(registry, list, { suspendOnWaiting: true })).toEqual({ items: [platform] })
      yield* AtomRegistry.getResult(registry, team, { suspendOnWaiting: true })

      registry.set(joinTeamAtom, { workspaceId: 'ws-1', teamId: 'team-1' })
      yield* AtomRegistry.getResult(registry, joinTeamAtom, { suspendOnWaiting: true })
      yield* AtomRegistry.getResult(registry, list, { suspendOnWaiting: true })
      yield* AtomRegistry.getResult(registry, team, { suspendOnWaiting: true })

      expect(requests).toEqual([
        'GET /v1/workspaces/ws-1/teams',
        'GET /v1/workspaces/ws-1/teams/team-1',
        'POST /v1/workspaces/ws-1/teams/team-1/join',
        'GET /v1/workspaces/ws-1/teams',
        'GET /v1/workspaces/ws-1/teams/team-1'
      ])
    })
  )

  it.effect('ask for no Teams before the Workspace is known, and for no Team before one is chosen', () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const list = teamsAtom('')

      registry.mount(list)
      registry.mount(teamAtom('ws-1')(''))

      expect(yield* AtomRegistry.getResult(registry, list, { suspendOnWaiting: true })).toEqual({ items: [] })
      expect(requests).toEqual([])
    })
  )

  it.effect("read the Teams page's list again when a Task changes", () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const directory = teamDirectoryAtom('ws-1')

      registry.mount(directory)
      yield* AtomRegistry.getResult(registry, directory, { suspendOnWaiting: true })
      requests.length = 0

      registry.set(invalidateKeysAtom, ['workspace:ws-1:tasks'])
      yield* AtomRegistry.getResult(registry, invalidateKeysAtom, { suspendOnWaiting: true })
      yield* AtomRegistry.getResult(registry, directory, { suspendOnWaiting: true })

      expect(requests).toEqual(['GET /v1/workspaces/ws-1/teams'])
    })
  )
})
