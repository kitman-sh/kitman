import { AtomRegistry, type Atom, type AsyncResult } from '@effect/atom-vue'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'
import { acceptedMemoryAtom, decisionsAtom } from './knowledge'
import { ownerMoveAtom } from './owner-atoms'
import { secretsAtom } from './settings-atoms'

/** A registry whose atoms reach a fake Kitman API that records each request. */
const registryWithApi = () => {
  const requests: string[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'

    requests.push(`${method} ${url.pathname}${url.search}${RuntimeType.isString(init?.body) ? ` ${init.body}` : ''}`)

    return Promise.resolve(
      new Response(encodeJsonStringSync(method === 'GET' ? { items: [] } : { kind: 'secret', id: 'x', team: null }))
    )
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  return { registry, requests }
}

const settle = <A, E>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true })

const mounted = <A, E>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) => {
  registry.mount(atom)

  return settle(registry, atom)
}

describe('moving to another owner', () => {
  it.effect("sends a Team's Secret to the Workspace and reads both Secret lists again", () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const workspace = secretsAtom('ws-1')('')
      const team = secretsAtom('ws-1')('p-1')

      yield* mounted(registry, workspace)
      yield* mounted(registry, team)

      registry.set(ownerMoveAtom, { kind: 'secret', workspaceId: 'ws-1', name: 'TOKEN', from: 'p-1', team: null })
      yield* settle(registry, ownerMoveAtom)
      yield* settle(registry, workspace)
      yield* settle(registry, team)

      expect(requests.slice(2, 3)).toEqual(['PATCH /v1/workspaces/ws-1/secrets/TOKEN/owner?teamId=p-1 {"team":null}'])
      expect(requests.slice(3).toSorted()).toEqual([
        'GET /v1/workspaces/ws-1/secrets',
        'GET /v1/workspaces/ws-1/secrets?teamId=p-1'
      ])
    })
  )

  it.effect('sends a Memory or a Decision to a Team and reads that Knowledge list again', () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const memory = acceptedMemoryAtom('ws-1')
      const decisions = decisionsAtom('ws-1')('p-1')

      yield* mounted(registry, memory)
      yield* mounted(registry, decisions)
      requests.length = 0

      registry.set(ownerMoveAtom, { kind: 'memory', workspaceId: 'ws-1', id: 'memory-1', team: 'p-1' })
      yield* settle(registry, ownerMoveAtom)
      yield* settle(registry, memory)

      registry.set(ownerMoveAtom, { kind: 'decision', workspaceId: 'ws-1', id: 'decision-1', team: null })
      yield* settle(registry, ownerMoveAtom)
      yield* settle(registry, decisions)

      expect(requests).toEqual([
        'PATCH /v1/workspaces/ws-1/memories/memory-1/owner {"team":"p-1"}',
        'GET /v1/workspaces/ws-1/memories?limit=100',
        'PATCH /v1/workspaces/ws-1/decisions/decision-1/owner {"team":null}',
        'GET /v1/workspaces/ws-1/decisions?limit=100',
        'GET /v1/teams/p-1/decisions?limit=100'
      ])
    })
  )
})
