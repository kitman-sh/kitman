import * as BunServices from '@effect/platform-bun/BunServices'
import * as FileSystem from 'effect/FileSystem'
import * as Predicate from 'effect/Predicate'
import { parseSync, Visitor, type Expression, type PropertyKey } from 'oxc-parser'
import { shownTaskStatus } from '@kitman/core/task-status.test-support'
import type {
  Runner,
  RunnerCapabilities,
  RunnerCreate,
  RunnerRegistrationResult,
  RunnerReplica,
  Memory,
  Me,
  ContextPackRetrievedContext,
  ContextPackResult,
  RepoBinding,
  RepoBindingList,
  Session,
  SessionUpdate,
  Task,
  TaskAsset,
  TaskAssetCompleteResponse,
  TaskAssetCreate,
  TaskAssetDeleteResponse,
  TaskAssetDownloadUrlResponse,
  TaskAssetList,
  TaskAssetUploadResponse,
  TaskDependencyList,
  TaskDependencyView,
  TaskExecutionRecord,
  TaskMember,
  TaskMemberCreate,
  TaskMemberDeleteResponse,
  TaskMemberList,
  TaskLink,
  TaskLinkList,
  TaskThreadEntry,
  TaskThreadEntryList,
  Run,
  StepAttempt
} from '@kitman/core'
import { it as effectIt, it } from '@effect/vitest'
import { jsonBody, recordRequest, testFetch, type RecordedRequest } from './test-fetch'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import { describe, expect, expectTypeOf, test } from '@effect/vitest'
import { KitmanEffectClient, type KitmanClientError } from '@kitman-sh/sdk/effect'

import { KitmanClient } from './client'

effectIt.effect('sends a POST again when the API refused the connection, which it never received', () =>
  Effect.gen(function* () {
    const calls: string[] = []

    const fetchImpl = testFetch(request => {
      calls.push(request.method)

      return calls.length <= 2
        ? Effect.die(Object.assign(new TypeError('Unable to connect'), { code: 'ECONNREFUSED' }))
        : Response.json({ id: 'command-1' })
    })

    const client = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
    const stopping = yield* Effect.forkChild(client.stopRun('run-1', 'stop-1'))

    yield* TestClock.adjust('1 second')

    assert.deepEqual(yield* Fiber.join(stopping), { id: 'command-1' })
    assert.deepEqual(calls, ['POST', 'POST', 'POST'])
  })
)

effectIt.effect('gives up on a GET whose answer never comes after 60 seconds, aborts it, and asks again', () =>
  Effect.gen(function* () {
    const signals: (AbortSignal | null | undefined)[] = []

    // A connection that died quietly: the first request is never answered.
    const fetchImpl: typeof fetch = Object.assign(
      (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal)

        return signals.length === 1
          ? Promise.withResolvers<Response>().promise
          : Promise.resolve(Response.json({ items: [] }))
      },
      { preconnect: () => {} }
    )

    const client = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
    const listing = yield* Effect.forkChild(client.listWorkspaces())

    yield* TestClock.adjust('61 seconds')

    assert.deepEqual(yield* Fiber.join(listing), { items: [] })
    assert.equal(signals.length, 2)
    assert.equal(signals[0]?.aborted, true)
  })
)

effectIt.effect('asks a GET again whose body stops arriving, aborting the stalled one', () =>
  Effect.gen(function* () {
    const signals: (AbortSignal | null | undefined)[] = []

    // The first answer sends its headers and part of its body, then the connection dies quietly.
    const fetchImpl: typeof fetch = Object.assign(
      (_input: RequestInfo | URL, init?: RequestInit) => {
        signals.push(init?.signal)

        return Promise.resolve(
          signals.length === 1
            ? new Response(new ReadableStream({ start: controller => controller.enqueue(new Uint8Array([123])) }))
            : Response.json({ items: [] })
        )
      },
      { preconnect: () => {} }
    )

    const client = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
    const listing = yield* Effect.forkChild(client.listWorkspaces())

    yield* TestClock.adjust('61 seconds')

    assert.deepEqual(yield* Fiber.join(listing), { items: [] })
    assert.equal(signals.length, 2)
    assert.equal(signals[0]?.aborted, true)
  })
)

effectIt.effect('reads a GET answered with no body', () =>
  Effect.gen(function* () {
    const fetchImpl: typeof fetch = Object.assign(() => Promise.resolve(new Response(null, { status: 204 })), {
      preconnect: () => {}
    })

    const client = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
    const failed = yield* Effect.flip(client.listWorkspaces())

    // An empty body is no JSON; what matters is that the 204 itself was read, not refused by Response.
    assert.ok(failed.message.includes('listWorkspaces'))
    assert.ok(!failed.message.includes('null body status'), failed.message)
  })
)

effectIt.effect('asks a GET again while the API is not answering, and never a POST it may have received', () =>
  Effect.gen(function* () {
    const calls: string[] = []

    // The API restarting for a deploy: connections are refused, then it answers.
    const fetchImpl = testFetch(request => {
      calls.push(request.method)

      return calls.length <= 3 ? Effect.die(new TypeError('ECONNREFUSED')) : Response.json({ items: [] })
    })

    const client = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
    const listing = yield* Effect.forkChild(client.listWorkspaces())

    yield* TestClock.adjust('2 seconds')

    assert.deepEqual(yield* Fiber.join(listing), { items: [] })
    assert.deepEqual(calls, ['GET', 'GET', 'GET', 'GET'])

    calls.length = 0
    const refused = yield* Effect.flip(client.stopRun('run-1', 'stop-1'))

    assert.equal(refused._tag, 'KitmanClientError')
    assert.deepEqual(calls, ['POST'])
  })
)

effectIt.effect('exposes an Effect-native SDK entrypoint at /effect', () =>
  Effect.gen(function* () {
    const requests: string[] = []

    const fetchImpl = testFetch(request => {
      requests.push(request.url)

      return Response.json({ items: [] })
    })

    const client = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
    const workspaces = yield* client.listWorkspaces()

    assert.deepEqual(workspaces, { items: [] })
    assert.deepEqual(requests, ['https://api.kitman.test/v1/workspaces'])
  })
)

describe('KitmanClient', () => {
  it.effect('exposes generated typed namespaces without changing the canonical flat methods', () =>
    Effect.gen(function* () {
      const requests: string[] = []

      const client = new KitmanClient({
        baseUrl: 'https://api.kitman.test',
        fetch: testFetch(request => {
          requests.push(request.url)

          return Response.json({ items: [] })
        })
      })

      yield* Effect.promise(() => client.tasks.list('team-1'))
      yield* Effect.promise(() => client.auth.whoami())
      yield* Effect.promise(() => client.runners.listControlCommands('runner-1', { runId: 'run-1' }))

      expect(requests).toEqual([
        'https://api.kitman.test/v1/teams/team-1/tasks',
        'https://api.kitman.test/v1/me',
        'https://api.kitman.test/v1/runners/runner-1/control-commands'
      ])
      expectTypeOf(client.tasks.list).toEqualTypeOf<KitmanClient['listTasks']>()
    })
  )

  it.effect("sends the person's words with a decision made through their agent, and no body without them", () =>
    Effect.gen(function* () {
      const requests: (readonly [string, string | null])[] = []

      const fetchImpl = testFetch(request =>
        Effect.gen(function* () {
          const body = yield* Effect.promise(() => request.text())
          requests.push([`${request.method} ${new URL(request.url).pathname}`, body === '' ? null : body])

          return Response.json({})
        })
      )

      const client = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
      const decided = { personsWords: 'Do it for me' }

      yield* client.stopVisionPm('ws', 'vision', decided)
      yield* client.stopMissionPm('ws', 'mission', decided)
      yield* client.requestVisionPmProposals('ws', 'vision', decided)
      yield* client.deleteVisionMeasure('ws', 'vision', 'measure', decided)
      yield* client.revokeMissionDeliveryGrant('ws', 'mission', decided)
      yield* client.stopVisionPm('ws', 'vision')

      const words = '{"personsWords":"Do it for me"}'

      assert.deepEqual(requests, [
        ['DELETE /v1/workspaces/ws/visions/vision/pm', words],
        ['DELETE /v1/workspaces/ws/missions/mission/pm', words],
        ['POST /v1/workspaces/ws/visions/vision/pm/shape', words],
        ['DELETE /v1/workspaces/ws/visions/vision/measures/measure', words],
        ['DELETE /v1/workspaces/ws/missions/mission/delivery-grant', words],
        ['DELETE /v1/workspaces/ws/visions/vision/pm', null]
      ])
    })
  )

  it.effect('passes follow pagination options through the flat SDK and following namespace', () =>
    Effect.gen(function* () {
      const requests: string[] = []

      const client = new KitmanClient({
        baseUrl: 'https://api.kitman.test',
        fetch: testFetch(request => {
          requests.push(request.url)

          return Response.json({ items: [], pageInfo: { limit: 2, hasNextPage: false } })
        })
      })

      yield* Effect.promise(() => client.listWorkFollows('ws_1', { limit: 2, cursor: 'cursor-2' }))
      yield* Effect.promise(() => client.following.list('ws_1', { limit: 2, cursor: 'cursor-2' }))

      expect(requests).toEqual([
        'https://api.kitman.test/v1/workspaces/ws_1/follows?limit=2&cursor=cursor-2',
        'https://api.kitman.test/v1/workspaces/ws_1/follows?limit=2&cursor=cursor-2'
      ])
      expectTypeOf(client.following.list).toEqualTypeOf<KitmanClient['listWorkFollows']>()
    })
  )

  it.effect('calls every CLI-backed endpoint with the expected request shape', () =>
    Effect.gen(function* () {
      const cases: Array<{
        readonly name: string
        readonly call: (client: KitmanClient) => Promise<object>
        readonly response: unknown
        readonly url: string
        readonly method: string
        readonly body?: unknown
      }> = [
        {
          name: 'whoami',
          call: client => client.whoami(),
          response: { actorType: 'human', actorId: 'user-1', userId: 'user-1', credentialType: 'human_oauth' },
          url: 'https://api.kitman.test/v1/me',
          method: 'GET'
        },
        {
          name: 'whoamiWithWorkspaceContext',
          call: client => client.whoami({ workspaceId: 'ws_1' }),
          response: {
            actorType: 'human',
            actorId: 'user-1',
            userId: 'user-1',
            credentialType: 'human_oauth',
            activeWorkspaceId: 'ws_1',
            workspaceRole: 'admin'
          },
          url: 'https://api.kitman.test/v1/me?workspaceId=ws_1',
          method: 'GET'
        },
        {
          name: 'listWorkspaces',
          call: client => client.listWorkspaces(),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces',
          method: 'GET'
        },
        {
          name: 'createWorkspace',
          call: client => client.createWorkspace({ name: 'Demo' }),
          response: workspaceResponse(),
          url: 'https://api.kitman.test/v1/workspaces',
          method: 'POST',
          body: { name: 'Demo' }
        },
        {
          name: 'updateWorkspace',
          call: client => client.updateWorkspace('ws_1', { name: 'Kitman' }),
          response: workspaceResponse({ name: 'Kitman', slug: 'kitman' }),
          url: 'https://api.kitman.test/v1/workspaces/ws_1',
          method: 'PATCH',
          body: { name: 'Kitman' }
        },
        {
          name: 'useWorkspace',
          call: client => client.useWorkspace('ws_1'),
          response: { ok: true },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/use',
          method: 'POST'
        },
        {
          name: 'listTeams',
          call: client => client.listTeams('ws_1'),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/teams',
          method: 'GET'
        },
        {
          name: 'createTeam',
          call: client => client.createTeam('ws_1', { name: 'Demo' }),
          response: { id: 'team-1' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/teams',
          method: 'POST',
          body: { name: 'Demo' }
        },
        {
          name: 'listSecrets',
          call: client => client.listSecrets('ws_1', { teamId: 'team-1' }),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/secrets?teamId=team-1',
          method: 'GET'
        },
        {
          name: 'setSecret',
          call: client => client.setSecret('ws_1', 'GRAFANA_TOKEN', { value: 'glsa_secret' }),
          response: { name: 'GRAFANA_TOKEN' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/secrets/GRAFANA_TOKEN',
          method: 'PUT',
          body: { value: 'glsa_secret' }
        },
        {
          name: 'deleteSecret',
          call: client => client.deleteSecret('ws_1', 'GRAFANA_TOKEN'),
          response: { removed: 'GRAFANA_TOKEN' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/secrets/GRAFANA_TOKEN',
          method: 'DELETE'
        },
        {
          name: 'setSecret',
          call: client =>
            client.setSecret('ws_1', 'NPM_TOKEN', {
              value: 'npm_secret',
              deployTarget: { repoBindingId: 'repo-1', target: 'npm' }
            }),
          response: { name: 'NPM_TOKEN' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/secrets/NPM_TOKEN',
          method: 'PUT',
          body: { value: 'npm_secret', deployTarget: { repoBindingId: 'repo-1', target: 'npm' } }
        },
        {
          name: 'deleteSecret',
          call: client =>
            client.deleteSecret('ws_1', 'NPM_TOKEN', { deployTarget: { repoBindingId: 'repo-1', target: 'npm' } }),
          response: { removed: 'NPM_TOKEN' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/secrets/NPM_TOKEN?repoBindingId=repo-1&deployTarget=npm',
          method: 'DELETE'
        },
        {
          name: 'listNetworkHosts',
          call: client => client.listNetworkHosts('ws_1', { teamId: 'team-1' }),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/network-hosts?teamId=team-1',
          method: 'GET'
        },
        {
          name: 'listNetworkHosts for a repository, which the types refuse',
          // @ts-expect-error A repository names its hosts in its kitman.config.ts.
          call: client => client.listNetworkHosts('ws_1', { repoBindingId: 'repo-1' }),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/network-hosts',
          method: 'GET'
        },
        {
          name: 'addNetworkHost',
          call: client => client.addNetworkHost('ws_1', '*.rune.dev', { teamId: 'team-1' }),
          response: { host: '*.rune.dev' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/network-hosts/*.rune.dev',
          method: 'PUT',
          body: { teamId: 'team-1' }
        },
        {
          name: 'removeNetworkHost',
          call: client => client.removeNetworkHost('ws_1', 'github.com', { teamId: 'team-1' }),
          response: { removed: 'github.com' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/network-hosts/github.com?teamId=team-1',
          method: 'DELETE'
        },
        {
          name: 'listNetworkHosts for a Run',
          call: client => client.listNetworkHosts('ws_1', { runId: 'run-1' }),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/network-hosts?runId=run-1',
          method: 'GET'
        },
        {
          name: 'addNetworkHost',
          call: client => client.addNetworkHost('ws_1', 'evil.example', { level: 'workspace', effect: 'block' }),
          response: { host: 'evil.example' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/network-hosts/evil.example',
          method: 'PUT',
          body: { level: 'workspace', effect: 'block' }
        },
        {
          name: 'removeNetworkHost',
          call: client => client.removeNetworkHost('ws_1', 'evil.example', { level: 'workspace', effect: 'block' }),
          response: { removed: 'evil.example' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/network-hosts/evil.example?level=workspace&effect=block',
          method: 'DELETE'
        },
        {
          name: 'listPolicies',
          call: client => client.listPolicies('ws_1', { runId: 'run-1' }),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/policies?runId=run-1',
          method: 'GET'
        },
        {
          name: 'blockPolicy',
          call: client => client.blockPolicy('ws_1', 'webSearch', { teamId: 'team-1' }),
          response: { policy: 'webSearch', level: 'team' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/policies/webSearch',
          method: 'PUT',
          body: { teamId: 'team-1' }
        },
        {
          name: 'unblockPolicy',
          call: client => client.unblockPolicy('ws_1', 'webSearch', { level: 'workspace' }),
          response: { unblocked: 'webSearch' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/policies/webSearch?level=workspace',
          method: 'DELETE'
        },
        {
          name: 'listRegistryConnections',
          call: client => client.listRegistryConnections('ws_1', { teamId: 'team-1' }),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/registry-connections?teamId=team-1',
          method: 'GET'
        },
        {
          name: 'addRegistryConnection',
          call: client =>
            client.addRegistryConnection('ws_1', 'images', {
              host: 'registry.gitlab.com',
              pathPrefix: 'acme/app',
              username: 'deployer',
              credential: 'gldt-credential'
            }),
          response: { name: 'images' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/registry-connections/images',
          method: 'PUT',
          body: {
            host: 'registry.gitlab.com',
            pathPrefix: 'acme/app',
            username: 'deployer',
            credential: 'gldt-credential'
          }
        },
        {
          name: 'removeRegistryConnection',
          call: client => client.removeRegistryConnection('ws_1', 'images', { teamId: 'team-1' }),
          response: { removed: 'images' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/registry-connections/images?teamId=team-1',
          method: 'DELETE'
        },
        {
          name: 'moveSecret',
          call: client => client.moveSecret('ws_1', 'GRAFANA_TOKEN', { team: null }, { teamId: 'team-1' }),
          response: { kind: 'secret', id: 'secret-1', team: null },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/secrets/GRAFANA_TOKEN/owner?teamId=team-1',
          method: 'PATCH',
          body: { team: null }
        },
        {
          name: 'listRepoTokens',
          call: client => client.listRepoTokens('ws_1', 'repo-1'),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/repo-bindings/repo-1/tokens',
          method: 'GET'
        },
        {
          name: 'setRepoToken',
          call: client => client.setRepoToken('ws_1', 'repo-1', 'push', { token: 'glpat-entered' }),
          response: { purpose: 'push', enteredByUserId: 'user-1', enteredAt: '2026-12-25T00:00:00.000Z' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/repo-bindings/repo-1/tokens/push',
          method: 'PUT',
          body: { token: 'glpat-entered' }
        },
        {
          name: 'removeRepoToken',
          call: client => client.removeRepoToken('ws_1', 'repo-1', 'fetch'),
          response: { removed: 'fetch' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/repo-bindings/repo-1/tokens/fetch',
          method: 'DELETE'
        },
        {
          name: 'moveRepoBinding',
          call: client => client.moveRepoBinding('ws_1', 'repo-1', { team: 'team-1' }),
          response: { kind: 'repository', id: 'repo-1', team: 'team-1' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/repo-bindings/repo-1/owner',
          method: 'PATCH',
          body: { team: 'team-1' }
        },
        {
          name: 'moveMemory',
          call: client => client.moveMemory('ws_1', 'memory-1', { team: 'team-1' }),
          response: { kind: 'memory', id: 'memory-1', team: 'team-1' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/memories/memory-1/owner',
          method: 'PATCH',
          body: { team: 'team-1' }
        },
        {
          name: 'moveDecision',
          call: client => client.moveDecision('ws_1', 'decision-1', { team: null }),
          response: { kind: 'decision', id: 'decision-1', team: null },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/decisions/decision-1/owner',
          method: 'PATCH',
          body: { team: null }
        },
        {
          name: 'deployKit',
          call: client =>
            client.deployKit('ws_1', {
              name: '@acme/loops',
              digest: 'a'.repeat(64),
              declarations: { loops: [], agents: {} },
              protocolVersion: 1,
              provenance: { clean: true },
              expectedVersion: null
            }),
          response: { number: 1 },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/kits/deploy',
          method: 'POST',
          body: {
            name: '@acme/loops',
            digest: 'a'.repeat(64),
            declarations: { loops: [], agents: {} },
            protocolVersion: 1,
            provenance: { clean: true },
            expectedVersion: null
          }
        },
        {
          name: 'createDevKit',
          call: client =>
            client.createDevKit('ws_1', {
              digest: 'a'.repeat(64),
              declarations: { loops: [], agents: {} },
              protocolVersion: 1,
              provenance: { clean: false }
            }),
          response: { id: 'pv_1', digest: 'a'.repeat(64), loops: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/kits/dev',
          method: 'POST',
          body: {
            digest: 'a'.repeat(64),
            declarations: { loops: [], agents: {} },
            protocolVersion: 1,
            provenance: { clean: false }
          }
        },
        {
          name: 'removeKit',
          call: client => client.removeKit('ws_1', '@acme/loops', { teamId: 'team-1' }),
          response: { removed: '@acme/loops' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/kits/%40acme%2Floops?teamId=team-1',
          method: 'DELETE'
        },
        {
          name: 'listDeployBindings',
          call: client => client.listDeployBindings('ws_1'),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/deploy-bindings',
          method: 'GET'
        },
        {
          name: 'createDeployBinding',
          call: client =>
            client.createDeployBinding('ws_1', { repoBindingId: 'repo-1', branch: 'main', kitName: '@acme/loops' }),
          response: { id: 'binding-1' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/deploy-bindings',
          method: 'POST',
          body: { repoBindingId: 'repo-1', branch: 'main', kitName: '@acme/loops' }
        },
        {
          name: 'deleteDeployBinding',
          call: client => client.deleteDeployBinding('ws_1', 'binding-1'),
          response: { removed: 'binding-1' },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/deploy-bindings/binding-1',
          method: 'DELETE'
        },
        {
          name: 'listRepoBindings',
          call: client => client.listRepoBindings('ws_1'),
          response: { items: [repoBindingResponse()] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/repo-bindings',
          method: 'GET'
        },
        {
          name: 'createRepoBinding',
          call: client =>
            client.createRepoBinding('ws_1', {
              provider: 'gitlab',
              host: 'gitlab.com',
              owner: 'acme',
              name: 'acme',
              repositoryUrl: 'https://gitlab.com/acme/acme.git',
              defaultTargetBranch: 'main',
              credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' }]
            }),
          response: repoBindingResponse({
            provider: 'gitlab',
            host: 'gitlab.com',
            repositoryUrl: 'https://gitlab.com/acme/acme.git'
          }),
          url: 'https://api.kitman.test/v1/workspaces/ws_1/repo-bindings',
          method: 'POST',
          body: {
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: 'acme',
            name: 'acme',
            repositoryUrl: 'https://gitlab.com/acme/acme.git',
            defaultTargetBranch: 'main',
            credentialRefs: [{ kind: 'runner_secret', runnerSecretName: 'GITLAB_TOKEN', providerType: 'env' }]
          }
        },
        {
          name: 'getTeamDeliverySettings',
          call: client => client.getTeamDeliverySettings('team-1'),
          response: {
            defaultRepoBindingId: 'repo-1',
            standardBranchTemplate: 'feature/{taskKey}',
            epicBranchTemplate: 'feature/{epicTaskKey}',
            isolatedChildBranchTemplate: 'feature/{epicTaskKey}-{taskKey}',
            revision: 1
          },
          url: 'https://api.kitman.test/v1/teams/team-1/delivery-settings',
          method: 'GET'
        },
        {
          name: 'updateTeamDeliverySettings',
          call: client =>
            client.updateTeamDeliverySettings('team-1', {
              defaultRepoBindingId: 'repo-1',
              expectedRevision: 1
            }),
          response: {
            defaultRepoBindingId: 'repo-1',
            standardBranchTemplate: 'feature/{taskKey}',
            epicBranchTemplate: 'feature/{epicTaskKey}',
            isolatedChildBranchTemplate: 'feature/{epicTaskKey}-{taskKey}',
            revision: 2
          },
          url: 'https://api.kitman.test/v1/teams/team-1/delivery-settings',
          method: 'PATCH',
          body: { defaultRepoBindingId: 'repo-1', expectedRevision: 1 }
        },
        {
          name: 'getRun',
          call: client => client.getRun('workflow-run-1'),
          response: runResponse(),
          url: 'https://api.kitman.test/v1/runs/workflow-run-1',
          method: 'GET'
        },
        {
          name: 'pauseRun',
          call: client => client.pauseRun('workflow-run-1'),
          response: runResponse(),
          url: 'https://api.kitman.test/v1/runs/workflow-run-1/pause',
          method: 'POST'
        },
        {
          name: 'resumeRun',
          call: client => client.resumeRun('workflow-run-1'),
          response: runResponse(),
          url: 'https://api.kitman.test/v1/runs/workflow-run-1/resume',
          method: 'POST'
        },
        {
          name: 'resumeRun with a steer',
          call: client =>
            client.resumeRun('workflow-run-1', { steer: { text: 'Use the cache', idempotencyKey: 'k-1' } }),
          response: runResponse(),
          url: 'https://api.kitman.test/v1/runs/workflow-run-1/resume',
          method: 'POST',
          body: { steer: { text: 'Use the cache', idempotencyKey: 'k-1' } }
        },
        {
          name: 'recordChangeRequestReview',
          call: client =>
            client.recordChangeRequestReview('cr-1', {
              outcome: 'approved',
              summary: 'Reviewed the head.',
              headCommitSha: 'a'.repeat(40)
            }),
          response: {
            id: 'review-1',
            workspaceId: 'ws-1',
            changeRequestId: 'cr-1',
            reviewerActorType: 'human',
            reviewerActorId: 'user-1',
            outcome: 'approved',
            headCommitSha: 'a'.repeat(40),
            summary: 'Reviewed the head.',
            providerActionRefs: [],
            createdAt: '2026-11-07T00:00:00.000Z',
            updatedAt: '2026-11-07T00:00:00.000Z'
          },
          url: 'https://api.kitman.test/v1/change-requests/cr-1/reviews',
          method: 'POST',
          body: { outcome: 'approved', summary: 'Reviewed the head.', headCommitSha: 'a'.repeat(40) }
        },
        {
          name: 'submitChangeRequestReview',
          call: client =>
            client.submitChangeRequestReview('cr-1', {
              outcome: 'changes_requested',
              headCommitSha: 'a'.repeat(40),
              comments: [
                {
                  path: 'src/a.ts',
                  side: 'head',
                  startLine: 2,
                  endLine: 3,
                  headCommitSha: 'a'.repeat(40),
                  body: 'Rename.'
                }
              ]
            }),
          response: { review: { id: 'review-1' }, comments: [], delivery: { state: 'queued', runId: 'run-1' } },
          url: 'https://api.kitman.test/v1/change-requests/cr-1/review-submissions',
          method: 'POST',
          body: {
            outcome: 'changes_requested',
            headCommitSha: 'a'.repeat(40),
            comments: [
              {
                path: 'src/a.ts',
                side: 'head',
                startLine: 2,
                endLine: 3,
                headCommitSha: 'a'.repeat(40),
                body: 'Rename.'
              }
            ]
          }
        },
        {
          name: 'listChangeRequestReviewComments',
          call: client => client.listChangeRequestReviewComments('cr-1'),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/change-requests/cr-1/review-comments',
          method: 'GET'
        },
        {
          name: 'resolveChangeRequestReviewComment',
          call: client => client.resolveChangeRequestReviewComment('cr-1', 'comment-1', { resolved: true }),
          response: { id: 'comment-1' },
          url: 'https://api.kitman.test/v1/change-requests/cr-1/review-comments/comment-1/resolve',
          method: 'POST',
          body: { resolved: true }
        },
        {
          name: 'redeliverChangeRequestReview',
          call: client => client.redeliverChangeRequestReview('cr-1', 'review-1'),
          response: { review: { id: 'review-1' }, comments: [], delivery: { state: 'queued', runId: 'run-2' } },
          url: 'https://api.kitman.test/v1/change-requests/cr-1/reviews/review-1/deliveries',
          method: 'POST',
          body: {}
        },
        {
          name: 'reportPipelineResult',
          call: client =>
            client.reportPipelineResult('cr-1', {
              head: 'abc1234',
              status: 'failed',
              jobs: [{ name: 'verify', status: 'failed' }]
            }),
          response: { eventId: 'event-1' },
          url: 'https://api.kitman.test/v1/change-requests/cr-1/pipeline-results',
          method: 'POST',
          body: { head: 'abc1234', status: 'failed', jobs: [{ name: 'verify', status: 'failed' }] }
        },
        {
          name: 'stopRun',
          call: client => client.stopRun('workflow-run-1', 'stop-1'),
          response: { id: 'command-1', status: 'accepted' },
          url: 'https://api.kitman.test/v1/runs/workflow-run-1/stop',
          method: 'POST',
          body: { idempotencyKey: 'stop-1' }
        },
        {
          name: 'listRunners',
          call: client => client.listRunners('ws_1'),
          response: { items: [runnerResponse()] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/runners',
          method: 'GET'
        },
        {
          name: 'listForegroundRunners',
          call: client => client.listForegroundRunners('team-1'),
          response: { items: [runnerResponse()] },
          url: 'https://api.kitman.test/v1/teams/team-1/foreground-runners',
          method: 'GET'
        },
        {
          name: 'registerRunner',
          call: client => client.registerRunner('ws_1', runnerCreateInput()),
          response: runnerRegistrationResponse(),
          url: 'https://api.kitman.test/v1/workspaces/ws_1/runners',
          method: 'POST',
          body: runnerCreateInput()
        },
        {
          name: 'provisionRunnerCredential',
          call: client =>
            client.provisionRunnerCredential('runner-1', {
              publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) }
            }),
          response: runnerResponse(),
          url: 'https://api.kitman.test/v1/runners/runner-1/credential',
          method: 'POST',
          body: { publicKey: { kty: 'OKP', crv: 'Ed25519', x: 'x'.repeat(43) } }
        },
        {
          name: 'getRunnerFlightDeck',
          call: client => client.getRunnerFlightDeck('ws_1', { runIds: ['run-1'], limitPerRunnerRun: 5 }),
          response: {
            generatedAt: '2026-06-01T12:00:00.000Z',
            staleAfterSeconds: 120,
            coverage: { runnerLimit: 100, returnedRunners: 0, hasMore: false, isComplete: true },
            metrics: {
              runnerCount: 1,
              replicaCount: 0,
              acceptingReplicaCount: 0,
              activeWorkUnitCount: 0,
              blockedWorkUnitCount: 0,
              failedWorkUnitCount: 0,
              warmCacheHits: 0,
              warmCacheMisses: 0,
              staleReplicaCount: 0
            },
            runners: [],
            workUnits: []
          },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/runners/flight-deck',
          method: 'POST',
          body: { runIds: ['run-1'], limitPerRunnerRun: 5 }
        },
        {
          name: 'heartbeatRunner',
          call: client =>
            client.heartbeatRunner('runner-1', {
              problems: [],
              capabilities: runnerCreateInput().capabilities,
              labels: ['local']
            }),
          response: runnerResponse({ state: { kind: 'online' } }),
          url: 'https://api.kitman.test/v1/runners/runner-1/heartbeat',
          method: 'POST',
          body: { problems: [], capabilities: runnerCreateInput().capabilities, labels: ['local'] }
        },
        {
          name: 'listRunnerReplicas',
          call: client => client.listRunnerReplicas('runner-1'),
          response: { items: [runnerReplicaResponse()] },
          url: 'https://api.kitman.test/v1/runners/runner-1/replicas',
          method: 'GET'
        },
        {
          name: 'registerRunnerReplica',
          call: client => client.registerRunnerReplica('runner-1', { name: 'local:1', capacity: { ioConcurrency: 1 } }),
          response: runnerReplicaResponse(),
          url: 'https://api.kitman.test/v1/runners/runner-1/replicas',
          method: 'POST',
          body: { name: 'local:1', capacity: { ioConcurrency: 1 } }
        },
        {
          name: 'heartbeatRunnerReplica',
          call: client =>
            client.heartbeatRunnerReplica('runner-1', 'replica-1', {
              healthStatus: 'healthy',
              drainState: 'accepting'
            }),
          response: runnerReplicaResponse({ healthStatus: 'healthy' }),
          url: 'https://api.kitman.test/v1/runners/runner-1/replicas/replica-1/heartbeat',
          method: 'POST',
          body: { healthStatus: 'healthy', drainState: 'accepting' }
        },
        {
          name: 'listTasks',
          call: client => client.listTasks('team-1', { limit: 20, cursor: 'cursor-1' }),
          response: { items: [taskResponse()], nextCursor: 'cursor-2' },
          url: 'https://api.kitman.test/v1/teams/team-1/tasks?limit=20&cursor=cursor-1',
          method: 'GET'
        },
        {
          name: 'getTask',
          call: client => client.getTask('task-1'),
          response: taskResponse(),
          url: 'https://api.kitman.test/v1/tasks/task-1',
          method: 'GET'
        },
        {
          name: 'listTaskMembers',
          call: client => client.listTaskMembers('task-1'),
          response: { items: [taskMemberResponse()] },
          url: 'https://api.kitman.test/v1/tasks/task-1/members',
          method: 'GET'
        },
        {
          name: 'addTaskMember',
          call: client =>
            client.addTaskMember('task-1', { userId: 'user-1', role: 'participant', capabilities: ['read'] }),
          response: taskMemberResponse(),
          url: 'https://api.kitman.test/v1/tasks/task-1/members',
          method: 'POST',
          body: { userId: 'user-1', role: 'participant', capabilities: ['read'] }
        },
        {
          name: 'removeTaskMember',
          call: client => client.removeTaskMember('task-1', 'member-1'),
          response: { id: 'member-1' },
          url: 'https://api.kitman.test/v1/tasks/task-1/members/member-1',
          method: 'DELETE'
        },
        {
          name: 'listTaskThreadEntries',
          call: client =>
            client.listTaskThreadEntries('task-1', { limit: 25, cursor: '2026-01-01T00:00:00.000Z|thread-1' }),
          response: { items: [taskThreadEntryResponse()] },
          url: 'https://api.kitman.test/v1/tasks/task-1/thread-entries?limit=25&cursor=2026-01-01T00%3A00%3A00.000Z%7Cthread-1',
          method: 'GET'
        },
        {
          name: 'createTaskThreadEntry',
          call: client =>
            client.createTaskThreadEntry('task-1', { kind: 'question', content: 'Which branch should I target?' }),
          response: taskThreadEntryResponse({ kind: 'question', content: 'Which branch should I target?' }),
          url: 'https://api.kitman.test/v1/tasks/task-1/thread-entries',
          method: 'POST',
          body: { kind: 'question', content: 'Which branch should I target?' }
        },
        {
          name: 'answerTaskQuestion',
          call: client =>
            client.answerTaskQuestion('task-1', { questionEntryId: 'thread-question-1', content: 'Use main.' }),
          response: taskThreadEntryResponse({
            kind: 'answer',
            replyToEntryId: 'thread-question-1',
            content: 'Use main.'
          }),
          url: 'https://api.kitman.test/v1/tasks/task-1/thread-entries',
          method: 'POST',
          body: { kind: 'answer', replyToEntryId: 'thread-question-1', content: 'Use main.' }
        },
        {
          name: 'listTaskDependencies',
          call: client => client.listTaskDependencies('task-1'),
          response: { items: [taskDependencyResponse()] },
          url: 'https://api.kitman.test/v1/tasks/task-1/dependencies',
          method: 'GET'
        },
        {
          name: 'getTaskExecutionRecord',
          call: client => client.getTaskExecutionRecord('task-1', { limit: 1, cursor: 'record cursor' }),
          response: taskExecutionRecordResponse(),
          url: 'https://api.kitman.test/v1/tasks/task-1/execution-record?limit=1&cursor=record+cursor',
          method: 'GET'
        },
        {
          name: 'listTaskStepAttempts',
          call: client => client.listTaskStepAttempts('task-1'),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/tasks/task-1/step-attempts',
          method: 'GET'
        },
        {
          name: 'listQuestions',
          call: client => client.listQuestions('task-1'),
          response: { items: [] },
          url: 'https://api.kitman.test/v1/tasks/task-1/questions',
          method: 'GET'
        },
        {
          name: 'answerQuestion',
          call: client =>
            client.answerQuestion('task-1', 'question-1', { value: 'Ship it.', idempotencyKey: 'answer-1' }),
          response: {},
          url: 'https://api.kitman.test/v1/tasks/task-1/questions/question-1/answer',
          method: 'POST',
          body: { value: 'Ship it.', idempotencyKey: 'answer-1' }
        },
        {
          name: 'listTaskLinks',
          call: client => client.listTaskLinks('task-1'),
          response: { items: [taskLinkResponse()] },
          url: 'https://api.kitman.test/v1/tasks/task-1/links',
          method: 'GET'
        },
        {
          name: 'createTaskLink',
          call: client =>
            client.createTaskLink('task-1', {
              kind: 'merge_request',
              url: 'https://gitlab.example.com/project/merge_requests/1',
              title: 'Draft MR'
            }),
          response: taskLinkResponse(),
          url: 'https://api.kitman.test/v1/tasks/task-1/links',
          method: 'POST',
          body: { kind: 'merge_request', url: 'https://gitlab.example.com/project/merge_requests/1', title: 'Draft MR' }
        },
        {
          name: 'deleteTaskLink',
          call: client => client.deleteTaskLink('link-1'),
          response: { deleted: true },
          url: 'https://api.kitman.test/v1/task-links/link-1',
          method: 'DELETE'
        },
        {
          name: 'createTaskAssetUpload',
          call: client => client.createTaskAssetUpload('task-1', taskAssetCreate()),
          response: taskAssetUploadResponse(),
          url: 'https://api.kitman.test/v1/tasks/task-1/assets',
          method: 'POST',
          body: taskAssetCreate()
        },
        {
          name: 'listTaskAssets',
          call: client => client.listTaskAssets('task-1', { limit: 25 }),
          response: { items: [taskAssetResponse()] },
          url: 'https://api.kitman.test/v1/tasks/task-1/assets?limit=25',
          method: 'GET'
        },
        {
          name: 'completeTaskAssetUpload',
          call: client => client.completeTaskAssetUpload('asset-1'),
          response: { asset: taskAssetResponse({ status: 'available' }) },
          url: 'https://api.kitman.test/v1/task-assets/asset-1/complete',
          method: 'POST'
        },
        {
          name: 'getTaskAssetDownloadUrl',
          call: client => client.getTaskAssetDownloadUrl('asset-1'),
          response: taskAssetDownloadUrlResponse(),
          url: 'https://api.kitman.test/v1/task-assets/asset-1/download-url',
          method: 'POST'
        },
        {
          name: 'deleteTaskAsset',
          call: client => client.deleteTaskAsset('asset-1'),
          response: { deleted: true },
          url: 'https://api.kitman.test/v1/task-assets/asset-1',
          method: 'DELETE'
        },
        {
          name: 'listMemories',
          call: client =>
            client.listMemories('ws_1', {
              status: 'proposed',
              scopeType: 'team',
              scopeId: 'team-1',
              limit: 25
            }),
          response: { items: [memoryResponse()] },
          url: 'https://api.kitman.test/v1/workspaces/ws_1/memories?status=proposed&scopeType=team&scopeId=team-1&limit=25',
          method: 'GET'
        },
        {
          name: 'proposeMemory',
          call: client =>
            client.proposeMemory('ws_1', {
              scopeType: 'team',
              scopeId: 'team-1',
              content: 'Use team vocabulary.'
            }),
          response: memoryResponse({ status: 'proposed' }),
          url: 'https://api.kitman.test/v1/workspaces/ws_1/memories/propose',
          method: 'POST',
          body: { scopeType: 'team', scopeId: 'team-1', content: 'Use team vocabulary.' }
        },
        {
          name: 'createMemory',
          call: client => client.memories.create('ws_1', { missionId: 'mission-1', content: 'Ship behind a flag.' }),
          response: memoryResponse({ status: 'accepted' }),
          url: 'https://api.kitman.test/v1/workspaces/ws_1/memories',
          method: 'POST',
          body: { missionId: 'mission-1', content: 'Ship behind a flag.' }
        },
        {
          name: 'getMemory',
          call: client => client.memories.get('memory-1'),
          response: memoryResponse({ status: 'proposed' }),
          url: 'https://api.kitman.test/v1/memories/memory-1',
          method: 'GET'
        },
        {
          name: 'approveMemory',
          call: client => client.approveMemory('memory-1'),
          response: { memory: memoryResponse({ status: 'accepted', approvedByUserId: 'user-1' }) },
          url: 'https://api.kitman.test/v1/memories/memory-1/approve',
          method: 'POST'
        },
        {
          name: 'rejectMemory',
          call: client => client.rejectMemory('memory-1'),
          response: { memory: memoryResponse({ status: 'rejected' }) },
          url: 'https://api.kitman.test/v1/memories/memory-1/reject',
          method: 'POST'
        },
        {
          name: 'deprecateMemory',
          call: client => client.deprecateMemory('memory-1'),
          response: { memory: memoryResponse({ status: 'deprecated' }) },
          url: 'https://api.kitman.test/v1/memories/memory-1/deprecate',
          method: 'POST'
        },
        {
          name: 'createSession',
          call: client => client.createSession('task-1', { summary: 'Starting work.' }),
          response: sessionResponse(),
          url: 'https://api.kitman.test/v1/tasks/task-1/sessions',
          method: 'POST',
          body: { summary: 'Starting work.' }
        },
        {
          name: 'listSessions',
          call: client => client.listSessions('task-1'),
          response: { items: [sessionResponse()] },
          url: 'https://api.kitman.test/v1/tasks/task-1/sessions',
          method: 'GET'
        },
        {
          name: 'recordSessionUpdate',
          call: client => client.recordSessionUpdate('session-1', { kind: 'decision', content: 'Use work_sessions.' }),
          response: sessionUpdateResponse(),
          url: 'https://api.kitman.test/v1/sessions/session-1/updates',
          method: 'POST',
          body: { kind: 'decision', content: 'Use work_sessions.' }
        },
        {
          name: 'listSessionUpdates',
          call: client => client.listSessionUpdates('session-1'),
          response: { items: [sessionUpdateResponse()] },
          url: 'https://api.kitman.test/v1/sessions/session-1/updates',
          method: 'GET'
        },
        {
          name: 'endSession',
          call: client => client.endSession('session-1', { summary: 'Done.' }),
          response: sessionResponse({ status: 'ended', summary: 'Done.', endedAt: '2026-01-01T00:05:00.000Z' }),
          url: 'https://api.kitman.test/v1/sessions/session-1/end',
          method: 'POST',
          body: { summary: 'Done.' }
        },
        {
          name: 'createContextPack',
          call: client => client.createContextPack('task-1', { mode: 'planning' }),
          response: contextPackResponse({ mode: 'planning' }),
          url: 'https://api.kitman.test/v1/tasks/task-1/context-packs',
          method: 'POST',
          body: { mode: 'planning' }
        },
        {
          name: 'getContextPack',
          call: client => client.getContextPack('context-pack-1'),
          response: contextPackResponse(),
          url: 'https://api.kitman.test/v1/context-packs/context-pack-1',
          method: 'GET'
        },
        {
          name: 'getLatestContextPack',
          call: client => client.getLatestContextPack('task-1', { mode: 'review' }),
          response: contextPackResponse({ mode: 'review' }),
          url: 'https://api.kitman.test/v1/tasks/task-1/context-packs/latest?mode=review',
          method: 'GET'
        },
        {
          name: 'getContextPackRetrievalRef',
          call: client =>
            client.getContextPackRetrievalRef('context-pack-1', {
              kind: 'memory',
              id: 'memory-1',
              label: 'Use team vocabulary.'
            }),
          response: contextPackRetrievalRefResponse(),
          url: 'https://api.kitman.test/v1/context-packs/context-pack-1/retrieval-refs/resolve',
          method: 'POST',
          body: { kind: 'memory', id: 'memory-1', label: 'Use team vocabulary.' }
        }
      ]

      for (const item of cases) {
        const requests: RecordedRequest[] = []

        const fetchImpl = testFetch(request =>
          Effect.map(recordRequest(request), recorded => {
            requests.push(recorded)

            return Response.json(item.response)
          })
        )

        const client = new KitmanClient({
          baseUrl: 'https://api.kitman.test',
          fetch: fetchImpl,
          headers: { authorization: 'Bearer token' }
        })

        yield* Effect.promise(() => expect(item.call(client)).resolves.toEqual(item.response))

        const request = requests[0]

        if (request === undefined) throw new Error(`${item.name} did not make a request`)
        expect(request.url).toBe(item.url)
        expect(request.method).toBe(item.method)

        const headers = request.headers
        expect(headers.get('authorization')).toBe('Bearer token')

        const expectedContentType = item.body === undefined ? null : 'application/json'
        expect(yield* jsonBody(request.body)).toEqual(item.body)
        expect(headers.get('content-type')).toBe(expectedContentType)
      }
    })
  )

  it.effect('creates teams with Headers instance auth headers and content type', () =>
    Effect.gen(function* () {
      const requests: RecordedRequest[] = []

      const fetchImpl = testFetch(request =>
        Effect.map(recordRequest(request), recorded => {
          requests.push(recorded)

          return Response.json({ id: 'team-1' })
        })
      )

      const client = new KitmanClient({
        baseUrl: 'https://api.kitman.test',
        fetch: fetchImpl,
        headers: new Headers({ authorization: 'Bearer token' })
      })

      yield* Effect.promise(() => client.createTeam('workspace-1', { name: 'Demo' }))

      const headers = requests[0]?.headers ?? new Headers()
      expect(headers.get('authorization')).toBe('Bearer token')
      expect(headers.get('content-type')).toBe('application/json')
    })
  )

  it.effect('reads and resolves Kitman Feedback through the typed feedback namespace', () =>
    Effect.gen(function* () {
      const requests: RecordedRequest[] = []

      const fetchImpl = testFetch(request =>
        Effect.map(recordRequest(request), recorded => {
          requests.push(recorded)

          return recorded.method === 'POST'
            ? Response.json({ taskId: 'task-1', feedback: 1 })
            : Response.json({ items: [], nextCursor: 'next' })
        })
      )

      const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

      const page = yield* Effect.promise(() => client.feedback.list('workspace-1', { limit: 20, cursor: 'c1' }))
      const resolved = yield* Effect.promise(() => client.feedback.resolve('task-1', { resolution: 'Fixed' }))

      expect(page.nextCursor).toBe('next')
      expect(resolved.feedback).toBe(1)
      expect(requests.map(request => `${request.method} ${request.url}`)).toEqual([
        'GET https://api.kitman.test/v1/workspaces/workspace-1/feedback?limit=20&cursor=c1',
        'POST https://api.kitman.test/v1/tasks/task-1/feedback/resolution'
      ])
    })
  )

  it.effect('normalizes trailing-slash base URLs', () =>
    Effect.gen(function* () {
      const requests: RecordedRequest[] = []

      const fetchImpl = testFetch(request =>
        Effect.map(recordRequest(request), recorded => {
          requests.push(recorded)

          return Response.json({ id: 'team-1' })
        })
      )

      const client = new KitmanClient({ baseUrl: 'https://api.kitman.test/', fetch: fetchImpl })

      yield* Effect.promise(() => client.listTeams('workspace-1'))
      yield* Effect.promise(() => client.createTeam('workspace-1', { name: 'Demo' }))

      expect(requests.map(request => request.url)).toEqual([
        'https://api.kitman.test/v1/workspaces/workspace-1/teams',
        'https://api.kitman.test/v1/workspaces/workspace-1/teams'
      ])
    })
  )

  it.effect('path-encodes workspace IDs', () =>
    Effect.gen(function* () {
      const requests: RecordedRequest[] = []

      const fetchImpl = testFetch(request =>
        Effect.map(recordRequest(request), recorded => {
          requests.push(recorded)

          return Response.json({ id: 'team-1' })
        })
      )

      const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

      yield* Effect.promise(() => client.listTeams('workspace/with spaces'))
      yield* Effect.promise(() => client.createTeam('workspace/with spaces', { name: 'Demo' }))

      expect(requests.map(request => request.url)).toEqual([
        'https://api.kitman.test/v1/workspaces/workspace%2Fwith%20spaces/teams',
        'https://api.kitman.test/v1/workspaces/workspace%2Fwith%20spaces/teams'
      ])
    })
  )

  test('types current actor responses as shared route contracts', () => {
    const fetchImpl = testFetch(() => Response.json({ id: 'user-1' }))
    const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

    expectTypeOf(client.whoami()).toEqualTypeOf<Promise<Me>>()
  })

  test('types Memory responses as shared route contracts', () => {
    const fetchImpl = testFetch(() => Response.json({ items: [memoryResponse()] }))
    const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

    expectTypeOf(client.listMemories('ws_1')).toEqualTypeOf<
      Promise<{
        readonly items: readonly Memory[]
        readonly nextCursor?: string
        readonly review?: { readonly reviewer: boolean; readonly hasReviewer: boolean }
      }>
    >()
    expectTypeOf(
      client.proposeMemory('ws_1', {
        scopeType: 'team',
        scopeId: 'team-1',
        content: 'Use team vocabulary.'
      })
    ).toEqualTypeOf<Promise<Memory | { readonly status: 'already_proposed' }>>()
    expectTypeOf(client.approveMemory('memory-1')).toEqualTypeOf<Promise<{ readonly memory: Memory }>>()
  })

  test('types Session responses as shared route contracts', () => {
    const fetchImpl = testFetch(() => Response.json(sessionResponse()))
    const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

    expectTypeOf(client.createSession('task-1', {})).toEqualTypeOf<Promise<Session>>()
    expectTypeOf(client.listSessions('task-1')).toEqualTypeOf<Promise<{ readonly items: readonly Session[] }>>()
    expectTypeOf(client.recordSessionUpdate('session-1', { kind: 'note', content: 'Note.' })).toEqualTypeOf<
      Promise<SessionUpdate>
    >()
    expectTypeOf(client.listSessionUpdates('session-1')).toEqualTypeOf<
      Promise<{ readonly items: readonly SessionUpdate[] }>
    >()
    expectTypeOf(client.endSession('session-1', {})).toEqualTypeOf<Promise<Session>>()
  })

  test('types ContextPack responses as shared route contracts', () => {
    const fetchImpl = testFetch(() => Response.json(contextPackResponse()))
    const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

    expectTypeOf(client.createContextPack('task-1', { mode: 'implementation' })).toEqualTypeOf<
      Promise<ContextPackResult>
    >()
    expectTypeOf(client.getContextPack('context-pack-1')).toEqualTypeOf<Promise<ContextPackResult>>()
    expectTypeOf(client.getLatestContextPack('task-1')).toEqualTypeOf<Promise<ContextPackResult>>()
    expectTypeOf(
      client.getContextPackRetrievalRef('context-pack-1', {
        kind: 'memory',
        id: 'memory-1',
        label: 'Use team vocabulary.'
      })
    ).toEqualTypeOf<Promise<ContextPackRetrievedContext>>()
  })

  test('types Task collaboration responses as shared route contracts', () => {
    const fetchImpl = testFetch(() => Response.json({ items: [] }))
    const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
    const effectClient = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

    expectTypeOf(client.listTaskMembers('task-1')).toEqualTypeOf<Promise<TaskMemberList>>()
    expectTypeOf(
      client.addTaskMember('task-1', {
        userId: 'user-1',
        role: 'participant',
        capabilities: ['read']
      } satisfies TaskMemberCreate)
    ).toEqualTypeOf<Promise<TaskMember>>()
    expectTypeOf(client.removeTaskMember('task-1', 'member-1')).toEqualTypeOf<Promise<TaskMemberDeleteResponse>>()
    expectTypeOf(client.listTaskThreadEntries('task-1')).toEqualTypeOf<Promise<TaskThreadEntryList>>()
    expectTypeOf(client.createTaskThreadEntry('task-1', { kind: 'note', content: 'Note.' })).toEqualTypeOf<
      Promise<TaskThreadEntry>
    >()
    expectTypeOf(
      client.answerTaskQuestion('task-1', { questionEntryId: 'thread-question-1', content: 'Use main.' })
    ).toEqualTypeOf<Promise<TaskThreadEntry>>()
    expectTypeOf(client.listTaskDependencies('task-1')).toEqualTypeOf<Promise<TaskDependencyList>>()
    expectTypeOf(client.getTaskExecutionRecord('task-1')).toEqualTypeOf<Promise<TaskExecutionRecord>>()
    expectTypeOf(client.listTaskStepAttempts('task-1')).toEqualTypeOf<
      Promise<{ readonly items: readonly StepAttempt[] }>
    >()
    expectTypeOf(client.listTaskLinks('task-1')).toEqualTypeOf<Promise<TaskLinkList>>()
    expectTypeOf(
      client.createTaskLink('task-1', {
        kind: 'merge_request',
        url: 'https://gitlab.example.com/project/merge_requests/1'
      })
    ).toEqualTypeOf<Promise<TaskLink>>()
    expectTypeOf(client.deleteTaskLink('link-1')).toEqualTypeOf<Promise<{ readonly deleted: true }>>()
    expectTypeOf(client.createTaskAssetUpload('task-1', taskAssetCreate())).toEqualTypeOf<
      Promise<TaskAssetUploadResponse>
    >()
    expectTypeOf(client.listTaskAssets('task-1')).toEqualTypeOf<Promise<TaskAssetList>>()
    expectTypeOf(client.completeTaskAssetUpload('asset-1')).toEqualTypeOf<Promise<TaskAssetCompleteResponse>>()
    expectTypeOf(client.getTaskAssetDownloadUrl('asset-1')).toEqualTypeOf<Promise<TaskAssetDownloadUrlResponse>>()
    expectTypeOf(client.deleteTaskAsset('asset-1')).toEqualTypeOf<Promise<TaskAssetDeleteResponse>>()
    expectTypeOf(
      effectClient.addTaskMember('task-1', {
        userId: 'user-1',
        role: 'participant',
        capabilities: ['read']
      } satisfies TaskMemberCreate)
    ).toEqualTypeOf<Effect.Effect<TaskMember, KitmanClientError>>()
    expectTypeOf(effectClient.removeTaskMember('task-1', 'member-1')).toEqualTypeOf<
      Effect.Effect<TaskMemberDeleteResponse, KitmanClientError>
    >()
    expectTypeOf(effectClient.listTaskThreadEntries('task-1')).toEqualTypeOf<
      Effect.Effect<TaskThreadEntryList, KitmanClientError>
    >()
    expectTypeOf(effectClient.listTaskDependencies('task-1')).toEqualTypeOf<
      Effect.Effect<TaskDependencyList, KitmanClientError>
    >()
    expectTypeOf(effectClient.getTaskExecutionRecord('task-1')).toEqualTypeOf<
      Effect.Effect<TaskExecutionRecord, KitmanClientError>
    >()
    expectTypeOf(effectClient.listTaskStepAttempts('task-1')).toEqualTypeOf<
      Effect.Effect<{ readonly items: readonly StepAttempt[] }, KitmanClientError>
    >()
    expectTypeOf(effectClient.listTaskAssets('task-1')).toEqualTypeOf<Effect.Effect<TaskAssetList, KitmanClientError>>()
  })

  test('types RepoBinding responses as shared route contracts', () => {
    const fetchImpl = testFetch(() => Response.json({ items: [repoBindingResponse()] }))
    const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })
    const effectClient = new KitmanEffectClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

    expectTypeOf(client.listRepoBindings('ws_1')).toEqualTypeOf<Promise<RepoBindingList>>()
    expectTypeOf(
      client.createRepoBinding('ws_1', {
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'acme',
        defaultTargetBranch: 'main'
      })
    ).toEqualTypeOf<Promise<RepoBinding>>()
    expectTypeOf(effectClient.listRepoBindings('ws_1')).toEqualTypeOf<
      Effect.Effect<RepoBindingList, KitmanClientError>
    >()
  })

  it.effect('throws status-specific errors for failed requests', () =>
    Effect.gen(function* () {
      const fetchImpl = testFetch(() => new Response(null, { status: 503 }))
      const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

      yield* Effect.promise(() =>
        expect(client.listTeams('workspace-1')).rejects.toThrow('Kitman listTeams failed with 503')
      )
      yield* Effect.promise(() =>
        expect(client.createTeam('workspace-1', { name: 'Demo' })).rejects.toThrow('Kitman createTeam failed with 503')
      )
    })
  )

  it.effect('includes response details for failed JSON requests', () =>
    Effect.gen(function* () {
      const fetchImpl = testFetch(() =>
        Response.json(
          {
            message: 'Invalid ContextPack mode. Supported values: planning, implementation, debugging, review, handoff.'
          },
          { status: 400 }
        )
      )

      const client = new KitmanClient({ baseUrl: 'https://api.kitman.test', fetch: fetchImpl })

      yield* Effect.promise(() =>
        // SAFETY: an unsupported mode is sent on purpose to exercise the server's validation message.
        expect(client.createContextPack('task-1', { mode: 'focused' as never })).rejects.toThrow(
          'Kitman createContextPack failed with 400: Invalid ContextPack mode. Supported values: planning, implementation, debugging, review, handoff.'
        )
      )
    })
  )

  it.effect('sends application/json content-type on startExperiment, advanceExperiment, and stopExperiment', () =>
    Effect.gen(function* () {
      const requests: RecordedRequest[] = []

      const fetchImpl = testFetch(request =>
        Effect.map(recordRequest(request), recorded => {
          requests.push(recorded)

          return Response.json({ id: 'exp-1' })
        })
      )

      const client = new KitmanClient({
        baseUrl: 'https://api.kitman.test',
        fetch: fetchImpl,
        headers: { authorization: 'Bearer token' }
      })

      yield* Effect.promise(() => client.startExperiment('workspace-1', 'exp-1', { teamId: 'team-1' }))
      yield* Effect.promise(() => client.advanceExperiment('workspace-1', 'exp-1', { teamId: 'team-1' }))
      yield* Effect.promise(() => client.stopExperiment('workspace-1', 'exp-1', { teamId: 'team-1' }))

      expect(requests).toHaveLength(3)

      for (const [index, suffix] of ['start', 'advance', 'stop'].entries()) {
        const request = requests[index]

        if (request === undefined) throw new Error(`${suffix} did not make a request`)
        expect(request.method).toBe('POST')
        expect(request.url).toBe(`https://api.kitman.test/v1/workspaces/workspace-1/experiments/exp-1/${suffix}`)
        expect(request.headers.get('authorization')).toBe('Bearer token')
        expect(request.headers.get('content-type')).toBe('application/json')
        expect(yield* jsonBody(request.body)).toEqual({ teamId: 'team-1' })
      }
    })
  )

  it.effect('sends application/json content-type on createExperiment and updateExperiment', () =>
    Effect.gen(function* () {
      const requests: RecordedRequest[] = []

      const fetchImpl = testFetch(request =>
        Effect.map(recordRequest(request), recorded => {
          requests.push(recorded)

          return Response.json({ id: 'exp-1' })
        })
      )

      const client = new KitmanClient({
        baseUrl: 'https://api.kitman.test',
        fetch: fetchImpl,
        headers: { authorization: 'Bearer token' }
      })

      const createInput = {
        name: 'Reviewer canary',
        match: {},
        arms: [
          { name: 'control', set: {} },
          { name: 'challenger', set: {} }
        ],
        baseline: 'control',
        design: 'canary' as const,
        steps: [5, 25, 100],
        guardrails: [{ signal: 'served' as const, margin: 0.05 }],
        unit: 'step' as const,
        measure: { signals: ['latency.ms' as const] },
        errorRate: 0.05,
        stop: 'auto' as const
      }

      const updateInput = { name: 'Reviewer canary updated' }

      yield* Effect.promise(() => client.createExperiment('workspace-1', createInput))
      yield* Effect.promise(() => client.updateExperiment('workspace-1', 'exp-1', updateInput))

      expect(requests).toHaveLength(2)

      const [createRequest, updateRequest] = requests

      if (createRequest === undefined || updateRequest === undefined) {
        throw new Error('createExperiment and updateExperiment did not both make requests')
      }

      expect(createRequest.method).toBe('POST')
      expect(createRequest.url).toBe('https://api.kitman.test/v1/workspaces/workspace-1/experiments')
      expect(createRequest.headers.get('authorization')).toBe('Bearer token')
      expect(createRequest.headers.get('content-type')).toBe('application/json')
      expect(yield* jsonBody(createRequest.body)).toEqual(createInput)

      expect(updateRequest.method).toBe('PATCH')
      expect(updateRequest.url).toBe('https://api.kitman.test/v1/workspaces/workspace-1/experiments/exp-1')
      expect(updateRequest.headers.get('authorization')).toBe('Bearer token')
      expect(updateRequest.headers.get('content-type')).toBe('application/json')
      expect(yield* jsonBody(updateRequest.body)).toEqual(updateInput)
    })
  )

  it.effect(
    'sends application/json content-type on resolveAgent, model profiles, agent rules, classifiers, and tag corrections',
    () =>
      Effect.gen(function* () {
        const requests: RecordedRequest[] = []

        const fetchImpl = testFetch(request =>
          Effect.map(recordRequest(request), recorded => {
            requests.push(recorded)

            return Response.json({})
          })
        )

        const client = new KitmanClient({
          baseUrl: 'https://api.kitman.test',
          fetch: fetchImpl,
          headers: { authorization: 'Bearer token' }
        })

        const cases: Array<{
          readonly name: string
          readonly method: string
          readonly url: string
          readonly body: unknown
          readonly call: () => Promise<object>
        }> = [
          {
            name: 'resolveAgent',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/agents/resolve',
            body: { agent: 'reviewer' },
            call: () => client.resolveAgent('workspace-1', { agent: 'reviewer' })
          },
          {
            name: 'createModelProfile',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/model-profiles',
            body: { name: 'fast', harness: 'claude', model: 'claude-sonnet-4-6' },
            call: () =>
              client.createModelProfile('workspace-1', {
                name: 'fast',
                harness: 'claude',
                model: 'claude-sonnet-4-6'
              })
          },
          {
            name: 'updateModelProfile',
            method: 'PATCH',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/model-profiles/fast',
            body: { model: 'claude-opus-4-6' },
            call: () => client.updateModelProfile('workspace-1', 'fast', { model: 'claude-opus-4-6' })
          },
          {
            name: 'restoreModelProfile',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/model-profiles/fast/restore',
            body: { revision: 1 },
            call: () => client.restoreModelProfile('workspace-1', 'fast', { revision: 1 })
          },
          {
            name: 'createAgentRule',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/agent-rules',
            body: { match: { role: 'reviewer' }, set: { effort: 'high' } },
            call: () => client.createAgentRule('workspace-1', { match: { role: 'reviewer' }, set: { effort: 'high' } })
          },
          {
            name: 'updateAgentRule',
            method: 'PATCH',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/agent-rules/rule-1',
            body: { set: { effort: 'medium' } },
            call: () => client.updateAgentRule('workspace-1', 'rule-1', { set: { effort: 'medium' } })
          },
          {
            name: 'restoreAgentRule',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/agent-rules/rule-1/restore',
            body: { revision: 2 },
            call: () => client.restoreAgentRule('workspace-1', 'rule-1', { revision: 2 })
          },
          {
            name: 'reorderAgentRules',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/agent-rules/reorder',
            body: { ruleIds: ['rule-2', 'rule-1'] },
            call: () => client.reorderAgentRules('workspace-1', { ruleIds: ['rule-2', 'rule-1'] })
          },
          {
            name: 'createClassifier',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/classifiers',
            body: {
              name: 'urgency',
              description: 'How urgent the task is',
              cardinality: 'one',
              tags: [{ name: 'high', description: 'Needs immediate attention' }],
              stages: [{ kind: 'human' }]
            },
            call: () =>
              client.createClassifier('workspace-1', {
                name: 'urgency',
                description: 'How urgent the task is',
                cardinality: 'one',
                tags: [{ name: 'high', description: 'Needs immediate attention' }],
                stages: [{ kind: 'human' }]
              })
          },
          {
            name: 'updateClassifier',
            method: 'PATCH',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/classifiers/urgency',
            body: { description: 'Updated urgency classifier' },
            call: () => client.updateClassifier('workspace-1', 'urgency', { description: 'Updated urgency classifier' })
          },
          {
            name: 'restoreClassifier',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/classifiers/urgency/restore',
            body: { revision: 1 },
            call: () => client.restoreClassifier('workspace-1', 'urgency', { revision: 1 })
          },
          {
            name: 'correctTaskClassifierTags',
            method: 'POST',
            url: 'https://api.kitman.test/v1/workspaces/workspace-1/tasks/task-1/tags',
            body: { classifier: 'urgency', tags: ['high'] },
            call: () =>
              client.correctTaskClassifierTags('workspace-1', 'task-1', { classifier: 'urgency', tags: ['high'] })
          }
        ]

        for (const entry of cases) {
          yield* Effect.promise(entry.call)
        }

        expect(requests).toHaveLength(cases.length)

        for (const [index, entry] of cases.entries()) {
          const request = requests[index]

          if (request === undefined) throw new Error(`${entry.name} did not make a request`)
          expect({
            name: entry.name,
            method: request.method,
            url: request.url,
            authorization: request.headers.get('authorization'),
            contentType: request.headers.get('content-type'),
            body: yield* jsonBody(request.body)
          }).toEqual({
            name: entry.name,
            method: entry.method,
            url: entry.url,
            authorization: 'Bearer token',
            contentType: 'application/json',
            body: entry.body
          })
        }
      })
  )

  it.effect(
    'every JSON-body this.request call in effect.ts sets application/json content-type via this.headers(true)',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const source = yield* fs.readFileString(new URL('./effect.ts', import.meta.url).pathname)
        const parsed = parseSync('effect.ts', source)

        expect(parsed.errors).toEqual([])

        const lineOf = (pos: number): number => source.slice(0, pos).split('\n').length

        const propertyName = (key: PropertyKey): string | undefined => {
          if (key.type === 'Identifier') return key.name

          if (key.type === 'Literal' && Predicate.isString(key.value)) return key.value

          return undefined
        }

        const isJsonBodyExpr = (expr: Expression): boolean => {
          if (expr.type === 'Literal' && Predicate.isString(expr.value)) return true

          if (expr.type === 'TemplateLiteral') return true

          return (
            expr.type === 'CallExpression' &&
            expr.callee.type === 'MemberExpression' &&
            expr.callee.object.type === 'Identifier' &&
            expr.callee.object.name === 'JSON' &&
            expr.callee.property.type === 'Identifier' &&
            expr.callee.property.name === 'stringify'
          )
        }

        const isMissingJsonFlag = (headersNode: Expression | undefined): boolean => {
          if (headersNode === undefined) return true

          if (
            headersNode.type !== 'CallExpression' ||
            headersNode.callee.type !== 'MemberExpression' ||
            headersNode.callee.object.type !== 'ThisExpression' ||
            headersNode.callee.property.type !== 'Identifier' ||
            headersNode.callee.property.name !== 'headers'
          ) {
            return false
          }

          if (headersNode.arguments.length === 0) return true

          const first = headersNode.arguments[0]

          return first?.type === 'Literal' && first.value === false
        }

        const hasConditionalJsonBody = (expr: Expression): boolean => {
          if (expr.type === 'ObjectExpression') {
            return expr.properties.some(
              prop => prop.type === 'Property' && propertyName(prop.key) === 'body' && isJsonBodyExpr(prop.value)
            )
          }

          if (expr.type === 'ConditionalExpression') {
            return hasConditionalJsonBody(expr.consequent) || hasConditionalJsonBody(expr.alternate)
          }

          return false
        }

        const methodStack: string[] = []
        let totalRequestCalls = 0
        const violations: string[] = []

        new Visitor({
          MethodDefinition(node) {
            methodStack.push(propertyName(node.key) ?? '<anonymous>')
          },
          'MethodDefinition:exit'() {
            methodStack.pop()
          },
          CallExpression(node) {
            if (
              node.callee.type !== 'MemberExpression' ||
              node.callee.object.type !== 'ThisExpression' ||
              node.callee.property.type !== 'Identifier' ||
              node.callee.property.name !== 'request'
            ) {
              return
            }

            totalRequestCalls += 1
            const activeMethod = methodStack.at(-1) ?? '<top>'
            const init = node.arguments[2]

            if (init?.type !== 'ObjectExpression') return

            let headersNode: Expression | undefined
            let directJsonBody = false
            let spreadJsonBody = false

            for (const prop of init.properties) {
              if (prop.type === 'SpreadElement') {
                if (hasConditionalJsonBody(prop.argument)) spreadJsonBody = true

                continue
              }

              const keyName = propertyName(prop.key)

              if (keyName === 'headers') headersNode = prop.value

              if (keyName === 'body' && isJsonBodyExpr(prop.value)) directJsonBody = true
            }

            const isRequestJsonForwarding =
              activeMethod === 'requestJson' && headersNode?.type === 'Identifier' && headersNode.name === 'headers'

            if (!isRequestJsonForwarding && (directJsonBody || spreadJsonBody) && isMissingJsonFlag(headersNode)) {
              violations.push(`${activeMethod} (line ${lineOf(node.start)})`)
            }
          }
        }).visit(parsed.program)

        expect(totalRequestCalls).toBeGreaterThan(400)
        expect(violations).toEqual([])
      }).pipe(Effect.provide(BunServices.layer))
  )
})

function repoBindingResponse(overrides: Partial<RepoBinding> = {}): RepoBinding {
  return {
    id: 'repo-binding-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    provider: 'github',
    host: 'github.com',
    owner: 'acme',
    name: 'acme',
    repositoryUrl: 'https://github.com/acme/acme.git',
    defaultTargetBranch: 'main',
    credentialRefs: [{ kind: 'none' }],
    status: 'active',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function workspaceResponse(
  overrides: Partial<{
    id: string
    name: string
    slug: string
    plan: string
    createdAt: string
    updatedAt: string
  }> = {}
) {
  return {
    id: 'ws_1',
    name: 'Demo',
    slug: 'demo',
    plan: 'free',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function runnerCreateInput(): Omit<RunnerCreate, 'capabilities'> & { capabilities: RunnerCapabilities } {
  return {
    name: 'Local runner',
    capabilities: {
      harnesses: ['codex'],
      configWriters: ['codex'],
      sandboxBackends: [],
      deliveryTools: [],
      bun: { available: true, version: '1.3.14' },
      secretProviderTypes: ['env'],
      runs: {
        supported: true,
        stepKinds: ['built_in_action', 'package_ref'],
        sandboxBackends: [],
        providerActions: { comment: 'dry_run', requestChanges: 'disabled', approve: 'disabled', merge: 'disabled' }
      },
      resourceLimits: { ioConcurrency: 1 }
    },
    labels: ['local']
  }
}

function runnerResponse(overrides: Partial<Runner> = {}): Runner {
  return {
    id: 'runner-1',
    workspaceId: 'ws_1',
    agentIdentityId: 'agent-1',
    ownership: { kind: 'workspace', teamAccess: 'all' },
    teamGrantIds: [],
    name: 'Local runner',
    status: 'active',
    state: { kind: 'offline' },
    credentialStatus: 'never_provisioned',
    capabilities: runnerCreateInput().capabilities,
    labels: ['local'],
    container: false,
    automaticUpdates: true,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function runnerRegistrationResponse(): RunnerRegistrationResult {
  return {
    runner: runnerResponse(),
    agentCredential: {
      agentIdentityId: 'agent-1',
      hostId: 'host-1',
      status: 'issued',
      rotatable: true
    }
  }
}

function runnerReplicaResponse(overrides: Partial<RunnerReplica> = {}): RunnerReplica {
  return {
    id: 'replica-1',
    workspaceId: 'ws_1',
    runnerId: 'runner-1',
    name: 'local:1',
    status: 'active',
    healthStatus: 'unknown',
    drainState: 'accepting',
    capacity: { ioConcurrency: 1 },
    cacheHints: [],
    telemetry: {},
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function runResponse(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    taskId: 'task-1',
    loopId: 'loop-1',
    resourceVersion: 1,
    status: 'running',
    trigger: {
      event: 'task_status_changed',
      eventId: 'event-1',
      subject: { kind: 'task', id: 'task-1' },
      occurredAt: '2026-01-01T00:00:00.000Z',
      metadata: {}
    },
    state: { stepStates: [], resultMetadata: {} },
    startedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function taskResponse(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    number: 1,
    title: 'Fix auth callback',
    acceptanceCriteria: [],
    state: { id: 'state-1', name: 'Backlog', category: 'backlog' },
    projectedStatus: shownTaskStatus({ name: 'Backlog', category: 'backlog' }),
    priority: 'none',
    creator: { type: 'human', id: 'user-1' },
    origin: { kind: 'manual' },
    labels: [],
    revision: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function taskMemberResponse(overrides: Partial<TaskMember> = {}): TaskMember {
  return {
    id: 'member-1',
    taskId: 'task-1',
    workspaceId: 'workspace-1',
    userId: 'user-1',
    role: 'participant',
    capabilities: ['read'],
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function taskThreadEntryResponse(overrides: Partial<TaskThreadEntry> = {}): TaskThreadEntry {
  return {
    id: 'thread-entry-1',
    workspaceId: 'ws_1',
    taskId: 'task-1',
    kind: 'question',
    content: 'Which branch should I target?',
    metadata: {},
    actorType: 'delegated_agent',
    actorId: 'agent-1',
    delegatedByUserId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function taskDependencyResponse(overrides: Partial<TaskDependencyView> = {}): TaskDependencyView {
  return {
    id: 'dependency-1',
    workspaceId: 'ws_1',
    dependentTask: {
      redacted: false,
      taskId: 'task-1',
      teamId: 'team-1',
      taskKey: 'KIT-1',
      title: 'Dependent task',
      state: { id: 'team-1:Todo', name: 'Todo', category: 'unstarted' }
    },
    blockingTask: {
      redacted: false,
      taskId: 'task-2',
      teamId: 'team-2',
      taskKey: 'KIT-2',
      title: 'Blocking task',
      state: { id: 'team-1:In Progress', name: 'In Progress', category: 'started' }
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function taskExecutionRecordResponse(overrides: Partial<TaskExecutionRecord> = {}): TaskExecutionRecord {
  return {
    taskId: 'task-1',
    items: [
      {
        id: 'session:session-1',
        taskId: 'task-1',
        occurredAt: '2026-08-03T00:00:00.000Z',
        kind: 'session',
        session: {
          id: 'session-1',
          actorType: 'human',
          actorId: 'user-1',
          status: 'ended',
          startedAt: '2026-08-03T00:00:00.000Z',
          createdAt: '2026-08-03T00:00:00.000Z',
          updatedAt: '2026-08-03T00:00:00.000Z'
        }
      }
    ],
    pageInfo: { limit: 1, hasNextPage: false },
    freshness: { generatedAt: '2026-08-03T00:00:01.000Z', isComplete: true, redactedEntryCount: 0 },
    ...overrides
  }
}

function taskLinkResponse(overrides: Partial<TaskLink> = {}): TaskLink {
  return {
    id: 'link-1',
    workspaceId: 'ws_1',
    taskId: 'task-1',
    kind: 'merge_request',
    url: 'https://gitlab.example.com/project/merge_requests/1',
    title: 'Draft MR',
    provider: 'gitlab',
    externalId: '1',
    metadata: {},
    createdByActorType: 'delegated_agent',
    createdByActorId: 'agent-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function taskAssetCreate(overrides: Partial<TaskAssetCreate> = {}): TaskAssetCreate {
  return {
    filename: 'report.txt',
    contentType: 'text/plain',
    byteSize: 11,
    checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
    ...overrides
  }
}

function taskAssetResponse(overrides: Partial<TaskAsset> = {}): TaskAsset {
  return {
    id: 'asset-1',
    workspaceId: 'ws_1',
    taskId: 'task-1',
    filename: 'report.txt',
    contentType: 'text/plain',
    byteSize: 11,
    checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
    status: 'pending',
    createdByActorType: 'delegated_agent',
    createdByActorId: 'agent-1',
    delegatedByUserId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function taskAssetUploadResponse(): TaskAssetUploadResponse {
  return {
    asset: taskAssetResponse(),
    upload: {
      method: 'PUT',
      url: 'https://upload.example/presigned',
      expiresAt: '2026-01-01T00:15:00.000Z',
      headers: { 'content-type': 'text/plain' }
    }
  }
}

function taskAssetDownloadUrlResponse(): TaskAssetDownloadUrlResponse {
  return {
    download: {
      method: 'GET',
      url: 'https://download.example/presigned',
      expiresAt: '2026-01-01T00:15:00.000Z'
    }
  }
}

function memoryResponse(overrides: Partial<Memory> = {}): Memory {
  return {
    id: 'memory-1',
    workspaceId: 'ws_1',
    scopeType: 'team',
    scopeId: 'team-1',
    content: 'Use team vocabulary.',
    status: 'accepted',
    confidence: 'medium',
    sourceType: 'user',
    createdByActorType: 'human',
    createdByActorId: 'user-1',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function sessionResponse(overrides: Partial<Session> = {}): Session {
  return {
    id: 'session-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    taskId: 'task-1',
    actorType: 'human',
    actorId: 'user-1',
    actorName: 'user-1',
    status: 'active',
    startedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides
  }
}

function sessionUpdateResponse(overrides: Partial<SessionUpdate> = {}): SessionUpdate {
  return {
    id: 'update-1',
    sessionId: 'session-1',
    taskId: 'task-1',
    kind: 'decision',
    content: 'Use work_sessions.',
    metadata: {},
    createdAt: '2026-01-01T00:01:00.000Z',
    ...overrides
  }
}

function contextPackResponse(overrides: Partial<ContextPackResult> = {}): ContextPackResult {
  return {
    contextPackId: 'context-pack-1',
    mode: 'implementation',
    contentMarkdown: '# Kitman Context Pack',
    launchBrief: {
      mode: 'implementation',
      taskTitle: 'Generate context',
      teamName: 'Team One',
      summary: 'implementation context for Generate context'
    },
    contextIndex: [{ kind: 'task', id: 'task-1', title: 'Generate context', reason: 'Primary Task' }],
    retrievalRefs: [{ kind: 'session', id: 'session-1', label: 'Prior Session' }],
    relevanceSummary: { included: ['Task scope'], omitted: [], notes: ['Legacy markdown remains available.'] },
    budget: { maxMarkdownChars: 100000, markdownChars: 22, indexedItemCount: 1, retrievalRefCount: 1 },
    includedDecisionIds: ['decision-1'],
    includedProposalIds: ['proposal-1'],
    ...overrides
  }
}

function contextPackRetrievalRefResponse(
  overrides: Partial<ContextPackRetrievedContext> = {}
): ContextPackRetrievedContext {
  return {
    contextPackId: 'context-pack-1',
    ref: { kind: 'memory', id: 'memory-1', label: 'Use team vocabulary.' },
    contentMarkdown: '# Memory\n\nUse team vocabulary.',
    safety: { rawContentIncluded: false, notes: ['Sanitized fields only.'] },
    ...overrides
  }
}

import assert from 'node:assert/strict'
