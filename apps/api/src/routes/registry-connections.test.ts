import { describe, expect, it } from '@effect/vitest'
import { ApplicationError, RegistryConnectionStore, type RegistryConnectionStoreValue } from '@kitman/application'
import type { RegistryConnectionSummary } from '@kitman/core'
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

const summary: RegistryConnectionSummary = {
  name: 'images',
  scope: 'team',
  teamId: 'team-1',
  host: 'registry.gitlab.com',
  pathPrefix: 'acme/app',
  username: 'deployer',
  setByActorType: 'human',
  setByActorId: 'user_1',
  setAt: '2026-12-24T00:00:00.000Z'
}

const appWith = (store: Partial<RegistryConnectionStoreValue>, hiddenTeamIds?: ReadonlySet<string>) =>
  createApp({
    context: Context.empty().pipe(
      Context.add(
        RegistryConnectionStore,
        RegistryConnectionStore.of({
          add: () => Effect.fail(new TestFailure({ message: 'not used' })),
          remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          pushToken: () => Effect.fail(new TestFailure({ message: 'not used' })),
          ...store
        })
      ),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () =>
            Effect.succeed({
              workspaceRole: 'member',
              ...(hiddenTeamIds === undefined ? undefined : { hiddenTeamIds })
            })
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

type Body = Readonly<Record<string, string>>

const request = (method: string, path: string, body?: Body) =>
  new Request(`http://localhost/v1/workspaces/ws_1/${path}`, {
    method,
    ...(body === undefined
      ? undefined
      : { headers: { 'content-type': 'application/json' }, body: encodeJsonStringSync(body) })
  })

const added = {
  host: 'registry.gitlab.com',
  pathPrefix: 'acme/app',
  username: 'deployer',
  credential: 'gldt-credential',
  teamId: 'team-1'
}

describe('Registry Connection routes', () => {
  it.effect("adds a Team's connection as the actor, with the credential redacted, and answers without it", () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const app = yield* appWith({
        add: input =>
          Effect.sync(() => {
            calls.push({
              ...input,
              credential: Redacted.value(input.credential),
              redacted: Redacted.isRedacted(input.credential)
            })

            return summary
          })
      })

      const response = yield* Effect.promise(() => app.handle(request('PUT', 'registry-connections/images', added)))

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual(summary)
      expect(calls).toEqual([
        {
          ...added,
          workspaceId: 'ws_1',
          name: 'images',
          redacted: true,
          actor: { actorType: 'human', actorId: 'user_1', userId: 'user_1', workspaceRole: 'member' }
        }
      ])
    })
  )

  it.effect("answers 400 with the registry's status when it refuses the credential", () =>
    Effect.gen(function* () {
      const message = 'registry.gitlab.com answered 403 when deployer asked to push to acme/app'
      const app = yield* appWith({ add: () => Effect.fail(new ApplicationError('registry_refused', message)) })
      const response = yield* Effect.promise(() => app.handle(request('PUT', 'registry-connections/images', added)))

      expect(response.status).toBe(400)
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        error: { code: 'registry_refused', message }
      })
    })
  )

  it.effect('refuses a host, path or user name no registry has, never quoting the credential', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ add: () => Effect.succeed(summary) })

      for (const change of [
        { host: 'https://registry.gitlab.com' },
        { host: 'registry.gitlab.com/acme' },
        { host: 'Registry.gitlab.com' },
        { host: 'registry.gitlab.com:99999' },
        { host: '*.gitlab.com' },
        { pathPrefix: 'acme/app:push' },
        { pathPrefix: '/acme' },
        { repository: 'acme/../other' },
        { username: 'deployer:x' },
        { credential: '' }
      ]) {
        const response = yield* Effect.promise(() =>
          app.handle(request('PUT', 'registry-connections/images', { ...added, ...change }))
        )

        expect([change, response.status]).toEqual([change, 400])
        expect(yield* Effect.promise(() => response.text())).not.toContain('gldt-credential')
      }

      expect(
        (yield* Effect.promise(() => app.handle(request('PUT', 'registry-connections/-images', added)))).status
      ).toBe(400)
    })
  )

  it.effect("removes and lists a Team's connections, and hides a private Team's", () =>
    Effect.gen(function* () {
      const removed: unknown[] = []

      const app = yield* appWith(
        {
          remove: input => Effect.sync(() => void removed.push([input.teamId, input.name])),
          list: input =>
            Effect.succeed(input.teamId === 'team-1' && input.hiddenTeamIds?.has('team-2') ? [summary] : [])
        },
        new Set(['team-2'])
      )

      const deleted = yield* Effect.promise(() =>
        app.handle(request('DELETE', 'registry-connections/images?teamId=team-1'))
      )

      const listed = yield* Effect.promise(() => app.handle(request('GET', 'registry-connections?teamId=team-1')))
      const hidden = yield* Effect.promise(() => app.handle(request('GET', 'registry-connections?teamId=team-2')))

      expect(yield* Effect.promise(() => deleted.json())).toEqual({ removed: 'images' })
      expect(removed).toEqual([['team-1', 'images']])
      expect(yield* Effect.promise(() => listed.json())).toEqual({ items: [summary] })
      expect(hidden.status).toBe(404)
    })
  )
})
