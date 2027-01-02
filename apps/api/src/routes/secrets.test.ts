import { describe, expect, it } from '@effect/vitest'
import { ApplicationError, SecretStore, type SecretStoreValue } from '@kitman/application'
import type { SecretSummary } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { WorkspaceAccessService } from '../services/workspace-access.service'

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

const summary: SecretSummary = {
  name: 'GRAFANA_TOKEN',
  scope: 'team',
  teamId: 'team-1',
  hosts: ['grafana.example.com'],
  setByActorType: 'human',
  setByActorId: 'user_1',
  setAt: '2026-10-13T00:00:00.000Z'
}

const appWith = (store: Partial<SecretStoreValue>, workspaceRole: string) =>
  createApp({
    context: Context.empty().pipe(
      Context.add(
        SecretStore,
        SecretStore.of({
          set: () => Effect.fail(new TestFailure({ message: 'not used' })),
          remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
          deliverToDeploy: () => Effect.fail(new TestFailure({ message: 'not used' })),
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          rewrapAll: Effect.fail(new TestFailure({ message: 'not used' })),
          deliver: () => Effect.fail(new TestFailure({ message: 'not used' })),
          deliverToStep: () => Effect.fail(new TestFailure({ message: 'not used' })),
          versions: () => Effect.fail(new TestFailure({ message: 'not used' })),
          deliverEach: () => Effect.fail(new TestFailure({ message: 'not used' })),
          revoked: () => Effect.fail(new TestFailure({ message: 'not used' })),
          redactor: () => Effect.fail(new TestFailure({ message: 'not used' })),
          redactorIn: () => Effect.fail(new TestFailure({ message: 'not used' })),
          cutRedactor: () => Effect.fail(new TestFailure({ message: 'not used' })),
          ...store
        })
      ),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () => Effect.succeed({ workspaceRole })
        })
      )
    ),
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
        getAgentSession: () => Promise.resolve(null)
      }
    } as never
  })

describe('Secret routes', () => {
  it.effect("sets a Secret with the actor's Workspace role and answers with its metadata only", () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const app = yield* appWith(
        {
          set: input =>
            Effect.sync(() => {
              calls.push({ ...input, value: Redacted.value(input.value), redacted: Redacted.isRedacted(input.value) })

              return summary
            })
        },
        'member'
      )

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/secrets/GRAFANA_TOKEN', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ value: 'glsa_secret', teamId: 'team-1', hosts: ['grafana.example.com'] })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.text())).not.toContain('glsa_secret')
      expect(calls).toEqual([
        {
          workspaceId: 'ws_1',
          teamId: 'team-1',
          name: 'GRAFANA_TOKEN',
          value: 'glsa_secret',
          redacted: true,
          hosts: ['grafana.example.com'],
          actor: { actorType: 'human', actorId: 'user_1', workspaceRole: 'member' }
        }
      ])
    })
  )

  it.effect('refuses a host that is not a host name, with the Secret unchanged', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const app = yield* appWith({ set: input => Effect.sync(() => (calls.push(input), summary)) }, 'member')

      for (const hosts of [['https://grafana.example.com'], ['grafana.example.com/path'], ['*']]) {
        const response = yield* Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/workspaces/ws_1/secrets/GRAFANA_TOKEN', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({ value: 'glsa_secret', teamId: 'team-1', hosts })
            })
          )
        )

        expect(response.status).toBe(400)
        expect(yield* Effect.promise(() => response.text())).not.toContain('glsa_secret')
      }

      expect(calls).toEqual([])
    })
  )

  it.effect('answers 403 when the store refuses the scope, and 400 for a name a Loop could not read', () =>
    Effect.gen(function* () {
      const app = yield* appWith(
        { set: () => Effect.fail(new ApplicationError('forbidden', 'Workspace owner or admin required')) },
        'member'
      )

      const put = (name: string) =>
        Effect.promise(() =>
          app.handle(
            new Request(`http://localhost/v1/workspaces/ws_1/secrets/${name}`, {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({ value: 'glsa_secret' })
            })
          )
        )

      const tooLong = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/secrets/SHARED', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ value: `glsa_${'x'.repeat(70_000)}` })
          })
        )
      )

      const wrongType = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/secrets/SHARED', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({ value: 42, note: 'glsa_secret' })
          })
        )
      )

      for (const refused of [tooLong, wrongType]) {
        expect(refused.status).toBe(400)
        expect(yield* Effect.promise(() => refused.text())).not.toContain('glsa_')
      }

      expect((yield* put('SHARED')).status).toBe(403)
      expect((yield* put('not-a-name')).status).toBe(400)
    })
  )

  it.effect("lists and deletes a Team's Secrets by query", () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const app = yield* appWith(
        {
          list: scope => Effect.sync(() => (calls.push(['list', scope]), [summary])),
          remove: input => Effect.sync(() => void calls.push(['remove', input.teamId, input.name]))
        },
        'member'
      )

      const listed = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/workspaces/ws_1/secrets?teamId=team-1'))
      )

      const removed = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/workspaces/ws_1/secrets/GRAFANA_TOKEN?teamId=team-1', {
            method: 'DELETE'
          })
        )
      )

      expect(yield* Effect.promise(() => listed.json())).toEqual({ items: [summary] })
      expect(yield* Effect.promise(() => removed.json())).toEqual({ removed: 'GRAFANA_TOKEN' })
      expect(calls).toEqual([
        ['list', { workspaceId: 'ws_1', teamId: 'team-1' }],
        ['remove', 'team-1', 'GRAFANA_TOKEN']
      ])
    })
  )

  it.effect("sets and deletes a Deploy Target's Secret, and refuses half a target or hosts with one", () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const deployTarget = { repoBindingId: 'repo-1', target: 'npm' }

      const app = yield* appWith(
        {
          set: input => Effect.sync(() => (calls.push(['set', input.deployTarget]), { ...summary, deployTarget })),
          remove: input => Effect.sync(() => void calls.push(['remove', input.deployTarget]))
        },
        'admin'
      )

      const put = (body: { readonly hosts?: readonly string[] }) =>
        Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/workspaces/ws_1/secrets/NPM_TOKEN', {
              method: 'PUT',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({ value: 'npm_secret', deployTarget, ...body })
            })
          )
        )

      const remove = (query: string) =>
        Effect.promise(() =>
          app.handle(
            new Request(`http://localhost/v1/workspaces/ws_1/secrets/NPM_TOKEN?${query}`, { method: 'DELETE' })
          )
        )

      expect((yield* put({})).status).toBe(200)
      expect((yield* put({ hosts: ['registry.npmjs.org'] })).status).toBe(400)
      expect((yield* remove('repoBindingId=repo-1&deployTarget=npm')).status).toBe(200)
      expect((yield* remove('deployTarget=npm')).status).toBe(400)
      expect((yield* remove('repoBindingId=repo-1')).status).toBe(400)
      expect(calls).toEqual([
        ['set', deployTarget],
        ['remove', deployTarget]
      ])
    })
  )
})
