import { describe, expect, it } from '@effect/vitest'
import { ProgramRunStore, type ProgramRunStoreValue } from '@kitman/application'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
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

const appWith = (store: Partial<ProgramRunStoreValue>, members: string[]) =>
  createApp({
    context: Context.empty().pipe(
      // SAFETY: test double; only the members this test exercises are provided.
      Context.add(ProgramRunStore, ProgramRunStore.of(store as never)),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: (_actor, workspaceId) =>
            Effect.sync(() => members.push(workspaceId)).pipe(Effect.as({ workspaceRole: 'member' }))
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

const release = (body: { readonly reason?: string }) =>
  new Request('http://localhost/v1/workspaces/ws_1/claims/stage/release', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: encodeJsonStringSync(body)
  })

describe('Claim routes', () => {
  it.effect('a Workspace member releases a held resource with why, as themselves', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const members: string[] = []

      const app = yield* appWith({ releaseClaim: input => Effect.sync(() => void calls.push(input)) }, members)

      const response = yield* Effect.promise(() => app.handle(release({ reason: 'Rolled back by hand' })))

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({ released: 'stage' })
      expect(members).toEqual(['ws_1'])
      expect(calls).toEqual([
        {
          workspaceId: 'ws_1',
          resource: 'stage',
          reason: 'Rolled back by hand',
          actor: { actorType: 'human', actorId: 'user_1' }
        }
      ])
    })
  )

  it.effect('refuses a release without a reason before the store', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const app = yield* appWith({ releaseClaim: input => Effect.sync(() => void calls.push(input)) }, [])

      expect((yield* Effect.promise(() => app.handle(release({ reason: '' })))).status).toBe(400)
      expect((yield* Effect.promise(() => app.handle(release({})))).status).toBe(400)
      expect(calls).toEqual([])
    })
  )
})
