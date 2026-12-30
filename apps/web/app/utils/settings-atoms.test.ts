import { AtomRegistry, type Atom, type AsyncResult } from '@effect/atom-vue'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { kitmanApiLayer, kitmanRuntime, kitmanRuntimeLayer } from './kitman-atoms'
import {
  claimReleaseAtom,
  claimsAtom,
  deployBindingChangeAtom,
  deployBindingsAtom,
  kitsAtom,
  networkHostChangeAtom,
  networkHostsAtom,
  policiesAtom,
  policyChangeAtom,
  runFileRetentionChangeAtom,
  secretChangeAtom,
  secretsAtom,
  workspaceStorageAtom
} from './settings-atoms'

const bodyFor = (method: string, path: string) => {
  if (method !== 'GET') return encodeJsonStringSync({})

  if (path.endsWith('/kits')) return encodeJsonStringSync({ items: [{ name: 'ops', teamId: 'p-1' }] })

  if (path.includes('/kits/')) return encodeJsonStringSync({ name: 'ops' })

  return encodeJsonStringSync({ items: [] })
}

/** A registry whose atoms reach a fake Kitman API that records each request. */
const registryWithApi = () => {
  const requests: string[] = []
  const bodies: unknown[] = []

  const fetchFake = (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    const method = init?.method ?? 'GET'

    requests.push(`${method} ${url.pathname}${url.search}`)

    if (init?.body !== undefined) bodies.push(init.body)

    return Promise.resolve(new Response(bodyFor(method, url.pathname)))
  }

  const registry = AtomRegistry.make({
    initialValues: [[kitmanRuntime.layer, kitmanRuntimeLayer(kitmanApiLayer('http://api.test', fetchFake))]]
  })

  return { registry, requests, bodies }
}

const settle = <A, E>(registry: AtomRegistry.AtomRegistry, atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true })

const read =
  <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
  (registry: AtomRegistry.AtomRegistry) => {
    registry.mount(atom)

    return settle(registry, atom).pipe(Effect.asVoid)
  }

describe('Settings atoms', () => {
  it.effect.each([
    ['Workspace Secrets', read(secretsAtom('ws-1')('')), ['GET /v1/workspaces/ws-1/secrets']],
    ['Team Secrets', read(secretsAtom('ws-1')('p-1')), ['GET /v1/workspaces/ws-1/secrets?teamId=p-1']],
    [
      'Kits with their detail',
      read(kitsAtom('ws-1')('p-1')),
      ['GET /v1/workspaces/ws-1/kits?teamId=p-1', 'GET /v1/workspaces/ws-1/kits/ops?teamId=p-1']
    ],
    ['Deploy Bindings', read(deployBindingsAtom('ws-1')), ['GET /v1/workspaces/ws-1/deploy-bindings']],
    ['Workspace storage', read(workspaceStorageAtom('ws-1')), ['GET /v1/workspaces/ws-1/storage']],
    ["every level's network hosts", read(networkHostsAtom('ws-1')), ['GET /v1/workspaces/ws-1/network-hosts']],
    ['Workspace policies', read(policiesAtom('ws-1')('')), ['GET /v1/workspaces/ws-1/policies?level=workspace']],
    ['Team policies', read(policiesAtom('ws-1')('p-1')), ['GET /v1/workspaces/ws-1/policies?teamId=p-1']]
  ] as const)('reads %s where it did before', ([, readIn, expected]) =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()

      yield* readIn(registry)

      expect(requests).toEqual(expected)
    })
  )

  it.effect('releasing a claim sends why, and reads the held resources again', () =>
    Effect.gen(function* () {
      const { registry, requests, bodies } = registryWithApi()
      const claims = claimsAtom('ws-1')

      registry.mount(claims)
      yield* settle(registry, claims)

      registry.set(claimReleaseAtom('ws-1'), { resource: 'stage', reason: 'The deploy was rolled back by hand' })
      yield* settle(registry, claimReleaseAtom('ws-1'))
      yield* settle(registry, claims)

      expect(requests).toEqual([
        'GET /v1/workspaces/ws-1/claims',
        'POST /v1/workspaces/ws-1/claims/stage/release',
        'GET /v1/workspaces/ws-1/claims'
      ])
      expect(bodies).toEqual([encodeJsonStringSync({ reason: 'The deploy was rolled back by hand' })])
    })
  )

  it.effect('setting a Secret reads the Secrets of its scope again, and only those', () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const workspace = secretsAtom('ws-1')('')
      const team = secretsAtom('ws-1')('p-1')

      registry.mount(workspace)
      registry.mount(team)
      yield* settle(registry, workspace)
      yield* settle(registry, team)

      registry.set(secretChangeAtom('ws-1')('p-1'), { kind: 'set', name: 'TOKEN', value: 'secret' })
      yield* settle(registry, secretChangeAtom('ws-1')('p-1'))
      yield* settle(registry, team)

      expect(requests).toEqual([
        'GET /v1/workspaces/ws-1/secrets',
        'GET /v1/workspaces/ws-1/secrets?teamId=p-1',
        'PUT /v1/workspaces/ws-1/secrets/TOKEN',
        'GET /v1/workspaces/ws-1/secrets?teamId=p-1'
      ])
    })
  )

  it.effect("sends a Secret's hosts when given, and none when left out so a replaced Secret keeps its own", () =>
    Effect.gen(function* () {
      const { registry, bodies } = registryWithApi()
      const change = secretChangeAtom('ws-1')('p-1')

      registry.set(change, { kind: 'set', name: 'TOKEN', value: 'secret', hosts: ['api.example.com'] })
      yield* settle(registry, change)
      registry.set(change, { kind: 'set', name: 'TOKEN', value: 'rotated' })
      yield* settle(registry, change)

      expect(bodies.map(body => decodeJsonStringSync(String(body)))).toEqual([
        { value: 'secret', teamId: 'p-1', hosts: ['api.example.com'] },
        { value: 'rotated', teamId: 'p-1' }
      ])
    })
  )

  it.effect('a Workspace and a Team Secret change at once each land and refresh their own list', () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const workspace = secretsAtom('ws-1')('')
      const team = secretsAtom('ws-1')('p-1')

      registry.mount(workspace)
      registry.mount(team)
      yield* settle(registry, workspace)
      yield* settle(registry, team)

      registry.set(secretChangeAtom('ws-1')('p-1'), { kind: 'set', name: 'TOKEN', value: 'secret' })
      registry.set(secretChangeAtom('ws-1')(''), { kind: 'delete', name: 'OLD' })

      yield* settle(registry, secretChangeAtom('ws-1')('p-1'))
      yield* settle(registry, secretChangeAtom('ws-1')(''))
      yield* settle(registry, team)
      yield* settle(registry, workspace)

      expect(requests.slice(2).toSorted()).toEqual([
        'DELETE /v1/workspaces/ws-1/secrets/OLD',
        'GET /v1/workspaces/ws-1/secrets',
        'GET /v1/workspaces/ws-1/secrets?teamId=p-1',
        'PUT /v1/workspaces/ws-1/secrets/TOKEN'
      ])
    })
  )

  it.effect("blocking a Team's network host reads the hosts again", () =>
    Effect.gen(function* () {
      const { registry, requests, bodies } = registryWithApi()
      const hosts = networkHostsAtom('ws-1')

      registry.mount(hosts)
      yield* settle(registry, hosts)

      registry.set(networkHostChangeAtom, {
        kind: 'add',
        workspaceId: 'ws-1',
        scope: { teamId: 'p-1' },
        effect: 'block',
        host: 'github.com'
      })
      yield* settle(registry, networkHostChangeAtom)
      yield* settle(registry, hosts)

      expect(requests).toEqual([
        'GET /v1/workspaces/ws-1/network-hosts',
        'PUT /v1/workspaces/ws-1/network-hosts/github.com',
        'GET /v1/workspaces/ws-1/network-hosts'
      ])
      expect(bodies).toEqual([encodeJsonStringSync({ teamId: 'p-1', effect: 'block' })])
    })
  )

  it.effect("blocking a Workspace policy refreshes both the Workspace's and a Team's policies", () =>
    Effect.gen(function* () {
      const { registry, requests, bodies } = registryWithApi()
      const workspace = policiesAtom('ws-1')('')
      const team = policiesAtom('ws-1')('p-1')

      registry.mount(workspace)
      registry.mount(team)
      yield* settle(registry, workspace)
      yield* settle(registry, team)

      registry.set(policyChangeAtom, {
        kind: 'block',
        workspaceId: 'ws-1',
        scope: { level: 'workspace' },
        policy: 'webSearch'
      })
      yield* settle(registry, policyChangeAtom)
      yield* settle(registry, workspace)
      yield* settle(registry, team)

      expect(requests.slice(0, 3)).toEqual([
        'GET /v1/workspaces/ws-1/policies?level=workspace',
        'GET /v1/workspaces/ws-1/policies?teamId=p-1',
        'PUT /v1/workspaces/ws-1/policies/webSearch'
      ])
      expect(requests.slice(3).toSorted()).toEqual([
        'GET /v1/workspaces/ws-1/policies?level=workspace',
        'GET /v1/workspaces/ws-1/policies?teamId=p-1'
      ])
      expect(bodies).toEqual([encodeJsonStringSync({ level: 'workspace' })])
    })
  )

  it.effect("unblocking a Team policy refreshes only that Team's policies", () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const workspace = policiesAtom('ws-1')('')
      const team = policiesAtom('ws-1')('p-1')

      registry.mount(workspace)
      registry.mount(team)
      yield* settle(registry, workspace)
      yield* settle(registry, team)

      registry.set(policyChangeAtom, {
        kind: 'unblock',
        workspaceId: 'ws-1',
        scope: { teamId: 'p-1' },
        policy: 'subscriptions'
      })
      yield* settle(registry, policyChangeAtom)
      yield* settle(registry, team)

      expect(requests).toEqual([
        'GET /v1/workspaces/ws-1/policies?level=workspace',
        'GET /v1/workspaces/ws-1/policies?teamId=p-1',
        'DELETE /v1/workspaces/ws-1/policies/subscriptions?teamId=p-1',
        'GET /v1/workspaces/ws-1/policies?teamId=p-1'
      ])
    })
  )

  it.effect('creating a Deploy Binding reads the Deploy Bindings again', () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const bindings = deployBindingsAtom('ws-1')

      registry.mount(bindings)
      yield* settle(registry, bindings)

      registry.set(deployBindingChangeAtom, {
        kind: 'create',
        workspaceId: 'ws-1',
        binding: { repoBindingId: 'rb-1', branch: 'main', kitName: 'ops' }
      })
      yield* settle(registry, deployBindingChangeAtom)
      yield* settle(registry, bindings)

      expect(requests).toEqual([
        'GET /v1/workspaces/ws-1/deploy-bindings',
        'POST /v1/workspaces/ws-1/deploy-bindings',
        'GET /v1/workspaces/ws-1/deploy-bindings'
      ])
    })
  )

  it.effect("saving a Workspace's Run File retention PUTs it and reads the Workspace's storage again", () =>
    Effect.gen(function* () {
      const { registry, requests } = registryWithApi()
      const storage = workspaceStorageAtom('ws-1')

      registry.mount(storage)
      yield* settle(registry, storage)

      registry.set(runFileRetentionChangeAtom('ws-1'), 30)
      yield* settle(registry, runFileRetentionChangeAtom('ws-1'))
      yield* settle(registry, storage)

      expect(requests).toEqual([
        'GET /v1/workspaces/ws-1/storage',
        'PUT /v1/workspaces/ws-1/storage',
        'GET /v1/workspaces/ws-1/storage'
      ])
    })
  )
})
