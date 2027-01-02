import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import type { TeamDeliverySettingsUpdate, TeamReference, RepoBinding } from '@kitman/core'
import { RunnerHeaders, RunnerRpcProtocolVersion } from '@kitman/live/rpc/runner'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { ActorContext } from '../auth/actor-context'
import { AgentBindings } from '../auth/agent-actor'
import type { PersonDeciding } from '../auth/person-deciding'
import type { AppConfigValue } from '../infra/config'
import { TeamService } from '../services/team-context.service'
import { RepoBindingService } from '../services/repo-binding.service'
import { RepositoryReadinessService } from '../services/repository-readiness.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'
import { ForbiddenError } from '../http-error'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const team: TeamReference = { id: 'team-1', workspaceId: 'ws_1', name: 'Team One', key: 'ONE' }

const binding: RepoBinding = {
  id: 'repo-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  provider: 'github',
  host: 'github.com',
  owner: 'acme',
  name: 'acme',
  repositoryUrl: 'https://github.com/acme/acme.git',
  pathPrefix: 'platform',
  defaultTargetBranch: 'main',
  credentialRefs: [{ kind: 'none' }],
  status: 'active',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

/** A request with `authorization` comes from an agent: one acting for user_1 when delegated, else its own. */
function createTestApp<R>(context: Context.Context<R>) {
  return createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
        getAgentSession: (input: { readonly headers: Headers }) => {
          const mode = input.headers.get('x-agent-mode')

          return Promise.resolve(
            mode === null
              ? null
              : {
                  user: mode === 'delegated' ? { id: 'user_1' } : undefined,
                  agent: {
                    id: 'agent-1',
                    mode,
                    name: 'opencode',
                    capabilityGrants: [{ capability: 'kitman_api', status: 'active' }]
                  }
                }
          )
        }
      }
    } as never
  })
}

describe('RepoBinding routes', () => {
  it.effect(
    "lists and creates the Workspace's repositories after checking membership, and lists a Runner those it serves",
    () =>
      Effect.gen(function* () {
        const calls: Array<{
          readonly method: string
          readonly actor?: ActorContext
          readonly workspaceId: string
          readonly input?: unknown
          readonly may?: unknown
        }> = []

        const context = Context.empty().pipe(
          Context.add(
            RepoBindingService,
            RepoBindingService.of({
              subscribeWebhooks: Effect.succeed({ subscribed: 0, failed: 0 }),
              list: workspaceId =>
                Effect.sync(() => {
                  calls.push({ method: 'list', workspaceId })

                  return { items: [binding] }
                }),
              listServed: (workspaceId, runnerId) =>
                Effect.sync(() => {
                  calls.push({ method: 'listServed', workspaceId, input: runnerId })

                  return { items: [binding] }
                }),
              create: (workspaceId, input, may) =>
                Effect.sync(() => {
                  calls.push({ method: 'create', workspaceId, input, may })

                  return { ...binding, workspaceId, ...input }
                }),
              getTeamSettings: () => Effect.fail(new TestFailure({ message: 'not used' })),
              updateTeamSettings: () => Effect.fail(new TestFailure({ message: 'not used' })),
              resolve: () => Effect.fail(new TestFailure({ message: 'not used' })),
              remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
              declineSurfaceOffer: () => Effect.fail(new TestFailure({ message: 'not used' })),
              reofferSurface: () => Effect.fail(new TestFailure({ message: 'not used' })),
              webhook: () => Effect.fail(new TestFailure({ message: 'not used' })),
              listActive: () => Effect.fail(new TestFailure({ message: 'not used' }))
            })
          ),
          Context.add(
            TeamService,
            TeamService.of({
              listDirectory: () => Effect.fail(new TestFailure({ message: 'not used' })),
              get: () => Effect.succeed(team)
            })
          ),
          Context.add(
            WorkspaceAccessService,
            WorkspaceAccessService.of({
              requireWorkspaceMember: (actor, workspaceId) =>
                Effect.sync(() => {
                  calls.push({ method: 'requireWorkspaceMember', actor, workspaceId })

                  return { workspaceRole: 'member' }
                })
            })
          ),
          Context.add(
            AgentBindings,
            AgentBindings.of({
              holdsRunner: () => Effect.succeed(true),
              find: () => Effect.succeed({ workspaceId: 'ws_1', runnerId: 'runner-1' })
            })
          )
        )

        const app = yield* createTestApp(context)

        const listResponse = yield* Effect.promise(() =>
          app.handle(new Request('http://localhost/v1/workspaces/ws_1/repo-bindings'))
        )

        const createResponse = yield* Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/workspaces/ws_1/repo-bindings', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({
                teamId: 'team-1',
                provider: 'github',
                host: 'github.com',
                owner: 'acme',
                name: 'acme',
                repositoryUrl: 'https://github.com/acme/acme.git',
                pathPrefix: 'platform',
                defaultTargetBranch: 'main',
                credentialRefs: [{ kind: 'none' }]
              })
            })
          )
        )

        expect([listResponse.status, createResponse.status]).toEqual([200, 200])
        yield* Effect.promise(() => expect(listResponse.json()).resolves.toEqual({ items: [binding] }))
        yield* Effect.promise(() =>
          expect(createResponse.json()).resolves.toMatchObject({
            id: 'repo-1',
            teamId: 'team-1',
            provider: 'github',
            name: 'acme'
          })
        )
        expect(calls.map(call => call.method)).toEqual([
          'requireWorkspaceMember',
          'list',
          // The Workspace's member, who reads the Team it is for.
          'requireWorkspaceMember',
          'requireWorkspaceMember',
          'create'
        ])
        expect(calls[0]).toMatchObject({ workspaceId: 'ws_1', actor: { actorType: 'human', userId: 'user_1' } })
        expect(calls[4]).toMatchObject({
          workspaceId: 'ws_1',
          input: { teamId: 'team-1', name: 'acme' },
          may: { changeSettings: false }
        })

        const served = yield* Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/workspaces/ws_1/repo-bindings', {
              headers: {
                authorization: 'Bearer runner',
                'x-agent-mode': 'autonomous',
                [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
              }
            })
          )
        )

        expect(served.status).toBe(200)
        expect(calls.at(-1)).toEqual({ method: 'listServed', workspaceId: 'ws_1', input: 'runner-1' })
      })
  )

  it.effect('reads and updates Team delivery settings through an authorized Team member', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          RepoBindingService,
          RepoBindingService.of({
            subscribeWebhooks: Effect.succeed({ subscribed: 0, failed: 0 }),
            list: () => Effect.succeed({ items: [] }),
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getTeamSettings: () =>
              Effect.succeed({
                defaultRepoBindingId: 'repo-1',
                standardBranchTemplate: 'feature/{taskKey}',
                epicBranchTemplate: 'feature/{epicTaskKey}',
                isolatedChildBranchTemplate: 'feature/{epicTaskKey}-{taskKey}',
                delivery: 'gated',
                hoursPerPriorityLevel: 1,
                agentsStateScope: false,
                revision: 2
              }),
            updateTeamSettings: (_workspaceId, _teamId, input) =>
              Effect.succeed({
                defaultRepoBindingId: input.defaultRepoBindingId ?? 'repo-1',
                standardBranchTemplate: input.standardBranchTemplate ?? 'feature/{taskKey}',
                epicBranchTemplate: input.epicBranchTemplate ?? 'feature/{epicTaskKey}',
                isolatedChildBranchTemplate: input.isolatedChildBranchTemplate ?? 'feature/{epicTaskKey}-{taskKey}',
                delivery: input.delivery ?? 'gated',
                hoursPerPriorityLevel: input.hoursPerPriorityLevel ?? 1,
                agentsStateScope: input.agentsStateScope ?? false,
                revision: input.expectedRevision + 1
              }),
            resolve: () => Effect.fail(new TestFailure({ message: 'not used' })),
            remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
            declineSurfaceOffer: () => Effect.fail(new TestFailure({ message: 'not used' })),
            reofferSurface: () => Effect.fail(new TestFailure({ message: 'not used' })),
            webhook: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listActive: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listServed: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          TeamService,
          TeamService.of({
            listDirectory: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.succeed(team)
          })
        ),
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
          })
        )
      )

      const app = yield* createTestApp(context)

      const getResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/delivery-settings'))
      )

      const patchResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/team-1/delivery-settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              defaultRepoBindingId: 'repo-1',
              hoursPerPriorityLevel: 3,
              expectedRevision: 2
            })
          })
        )
      )

      expect([getResponse.status, patchResponse.status]).toEqual([200, 200])
      yield* Effect.promise(() =>
        expect(patchResponse.json()).resolves.toMatchObject({
          defaultRepoBindingId: 'repo-1',
          hoursPerPriorityLevel: 3,
          revision: 3
        })
      )

      // Queued work must gain priority as it waits, so a Team cannot stop it aging.
      const neverAging = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/team-1/delivery-settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ hoursPerPriorityLevel: 0, expectedRevision: 3 })
          })
        )
      )

      expect(neverAging.status).toBe(400)

      // Full auto lets Loops merge and release with nobody asked, so a member who is not an admin cannot choose it.
      const autoResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/team-1/delivery-settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ delivery: 'auto', expectedRevision: 3 })
          })
        )
      )

      expect(autoResponse.status).toBe(403)

      const scopeResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/team-1/delivery-settings', {
            method: 'PATCH',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ agentsStateScope: true, expectedRevision: 3 })
          })
        )
      )

      expect(scopeResponse.status).toBe(200)
      yield* Effect.promise(() => expect(scopeResponse.json()).resolves.toMatchObject({ agentsStateScope: true }))
    })
  )

  it.effect('lets a Workspace admin signed in as themselves choose full auto, audited as them', () =>
    Effect.gen(function* () {
      const audited: unknown[] = []

      const context = Context.empty().pipe(
        Context.add(
          RepoBindingService,
          RepoBindingService.of({
            subscribeWebhooks: Effect.succeed({ subscribed: 0, failed: 0 }),
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getTeamSettings: () => Effect.fail(new TestFailure({ message: 'not used' })),
            updateTeamSettings: (_workspaceId, _teamId, input, actor) =>
              Effect.sync(() => {
                audited.push(actor)

                return {
                  defaultRepoBindingId: 'repo-1',
                  standardBranchTemplate: 'feature/{taskKey}',
                  epicBranchTemplate: 'feature/{epicTaskKey}',
                  isolatedChildBranchTemplate: 'feature/{epicTaskKey}-{taskKey}',
                  delivery: input.delivery ?? 'gated',
                  hoursPerPriorityLevel: 1,
                  agentsStateScope: input.agentsStateScope ?? false,
                  revision: input.expectedRevision + 1
                }
              }),
            resolve: () => Effect.fail(new TestFailure({ message: 'not used' })),
            remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
            declineSurfaceOffer: () => Effect.fail(new TestFailure({ message: 'not used' })),
            reofferSurface: () => Effect.fail(new TestFailure({ message: 'not used' })),
            webhook: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listActive: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listServed: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          TeamService,
          TeamService.of({
            listDirectory: () => Effect.fail(new TestFailure({ message: 'not used' })),
            get: () => Effect.succeed(team)
          })
        ),
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'admin' }) })
        ),
        Context.add(
          AgentBindings,
          AgentBindings.of({ holdsRunner: () => Effect.succeed(false), find: () => Effect.undefined })
        )
      )

      const app = yield* createTestApp(context)

      const patch = (
        agentMode?: 'delegated' | 'autonomous',
        update: TeamDeliverySettingsUpdate = { delivery: 'auto', expectedRevision: 3 }
      ) =>
        Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/teams/team-1/delivery-settings', {
              method: 'PATCH',
              headers: {
                'content-type': 'application/json',
                ...(agentMode === undefined
                  ? undefined
                  : { authorization: 'Bearer agent-token', 'x-agent-mode': agentMode })
              },
              body: encodeJsonStringSync(update)
            })
          )
        )

      // An agent, even one acting for this admin, cannot turn on unattended merge and release.
      expect((yield* patch('delegated')).status).toBe(403)
      expect((yield* patch('autonomous')).status).toBe(403)

      const lift = { agentsStateScope: false, expectedRevision: 3 }
      expect((yield* patch('delegated', lift)).status).toBe(403)
      expect((yield* patch('autonomous', lift)).status).toBe(403)
      expect(audited).toEqual([])

      expect((yield* patch()).status).toBe(200)
      expect(audited).toMatchObject([{ actorType: 'human', actorId: 'user_1' }])
    })
  )

  it.effect('tells a Workspace member whether a repository resolves checks, and no one else', () =>
    Effect.gen(function* () {
      const asked: string[] = []
      let member = true

      const context = Context.empty().pipe(
        Context.add(
          RepoBindingService,
          RepoBindingService.of({
            subscribeWebhooks: Effect.succeed({ subscribed: 0, failed: 0 }),
            list: () => Effect.fail(new TestFailure({ message: 'not used' })),
            create: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getTeamSettings: () => Effect.fail(new TestFailure({ message: 'not used' })),
            updateTeamSettings: () => Effect.fail(new TestFailure({ message: 'not used' })),
            resolve: () => Effect.succeed(binding),
            remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
            declineSurfaceOffer: () => Effect.fail(new TestFailure({ message: 'not used' })),
            reofferSurface: () => Effect.fail(new TestFailure({ message: 'not used' })),
            webhook: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listActive: () => Effect.fail(new TestFailure({ message: 'not used' })),
            listServed: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        ),
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({
            requireWorkspaceMember: () =>
              member
                ? Effect.succeed({ workspaceRole: 'member' })
                : Effect.fail(new ForbiddenError('Workspace membership required'))
          })
        ),
        Context.add(
          RepositoryReadinessService,
          RepositoryReadinessService.of({
            of: repository =>
              Effect.sync(
                () => (
                  asked.push(repository.id),
                  { checks: 'none', sources: [], frontends: [], hasSurface: false, offerSurface: false }
                )
              )
          })
        )
      )

      const app = yield* createTestApp(context)

      const read = () =>
        Effect.promise(() =>
          app.handle(new Request('http://localhost/v1/workspaces/ws_1/repo-bindings/repo-1/readiness'))
        )

      const response = yield* read()

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual({
          checks: 'none',
          sources: [],
          frontends: [],
          hasSurface: false,
          offerSurface: false
        })
      )

      member = false
      expect((yield* read()).status).toBe(403)
      expect(asked).toEqual(['repo-1'])
    })
  )

  it.live("denies Team delivery settings outside the Team's Workspace", () => {
    const context = Context.empty().pipe(
      Context.add(
        RepoBindingService,
        RepoBindingService.of({
          subscribeWebhooks: Effect.succeed({ subscribed: 0, failed: 0 }),
          list: () => Effect.succeed({ items: [] }),
          create: () => Effect.fail(new TestFailure({ message: 'not used' })),
          getTeamSettings: () => Effect.fail(new TestFailure({ message: 'must not be called' })),
          updateTeamSettings: () => Effect.fail(new TestFailure({ message: 'not used' })),
          resolve: () => Effect.fail(new TestFailure({ message: 'not used' })),
          remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
          declineSurfaceOffer: () => Effect.fail(new TestFailure({ message: 'not used' })),
          reofferSurface: () => Effect.fail(new TestFailure({ message: 'not used' })),
          webhook: () => Effect.fail(new TestFailure({ message: 'not used' })),
          listActive: () => Effect.fail(new TestFailure({ message: 'not used' })),
          listServed: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      ),
      Context.add(
        TeamService,
        TeamService.of({
          listDirectory: () => Effect.fail(new TestFailure({ message: 'not used' })),
          get: () => Effect.succeed(team)
        })
      ),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () => Effect.fail(new ForbiddenError('Workspace membership required'))
        })
      )
    )

    return Effect.gen(function* () {
      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/delivery-settings'))
      )

      expect(response.status).toBe(403)
    })
  })
})

describe('deciding the Surface offer', () => {
  it.effect('takes a person, or their own agent with their words', () =>
    Effect.gen(function* () {
      const decided: { readonly action: string; readonly decision: PersonDeciding }[] = []
      const unused = () => Effect.fail(new TestFailure({ message: 'not used' }))

      const record = (action: string) => (_workspaceId: string, _id: string, decision: PersonDeciding) =>
        Effect.sync(() => (decided.push({ action, decision }), binding))

      const context = Context.empty().pipe(
        Context.add(
          RepoBindingService,
          RepoBindingService.of({
            subscribeWebhooks: Effect.succeed({ subscribed: 0, failed: 0 }),
            list: unused,
            create: unused,
            getTeamSettings: unused,
            updateTeamSettings: unused,
            resolve: unused,
            remove: unused,
            declineSurfaceOffer: record('decline'),
            reofferSurface: record('reoffer'),
            webhook: unused,
            listActive: unused,
            listServed: unused
          })
        ),
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'admin' }) })
        ),
        Context.add(
          AgentBindings,
          AgentBindings.of({ holdsRunner: () => Effect.succeed(false), find: () => Effect.undefined })
        )
      )

      const app = yield* createTestApp(context)

      const call = (action: string, agentMode?: 'delegated' | 'autonomous', personsWords?: string) =>
        Effect.promise(() =>
          app.handle(
            new Request(`http://localhost/v1/workspaces/ws_1/repo-bindings/repo-1/surface-offer/${action}`, {
              method: 'POST',
              headers: {
                ...(personsWords === undefined ? undefined : { 'content-type': 'application/json' }),
                ...(agentMode === undefined
                  ? undefined
                  : { authorization: `Bearer ${agentMode}-token`, 'x-agent-mode': agentMode })
              },
              ...(personsWords === undefined ? undefined : { body: encodeJsonStringSync({ personsWords }) })
            })
          )
        )

      for (const action of ['decline', 'reoffer']) {
        const wordless = yield* call(action, 'delegated')

        expect(wordless.status).toBe(403)
        expect(yield* Effect.promise(() => wordless.text())).toContain('persons_words_missing')
        expect((yield* call(action, 'autonomous', 'no Surface, thanks')).status).toBe(403)
        expect(decided.splice(0)).toEqual([])

        expect((yield* call(action)).status).toBe(200)
        expect((yield* call(action, 'delegated', 'no Surface, thanks')).status).toBe(200)
        expect(decided.splice(0)).toEqual([
          { action, decision: { personId: 'user_1' } },
          {
            action,
            decision: {
              personId: 'user_1',
              through: expect.objectContaining({ agentId: 'agent-1', words: 'no Surface, thanks' })
            }
          }
        ])
      }
    })
  )
})

describe('removing a repository', () => {
  it.effect('takes a Workspace owner or admin', () =>
    Effect.gen(function* () {
      const context = Context.empty().pipe(
        Context.add(
          WorkspaceAccessService,
          WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' }) })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/repo-bindings/repo-1', { method: 'DELETE' }))
      )

      expect(response.status).toBe(403)
    })
  )
})
