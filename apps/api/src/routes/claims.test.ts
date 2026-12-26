import { describe, expect, it } from '@effect/vitest'
import { ProgramRunStore, type ProgramRunStoreValue } from '@kitman/application'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { ForbiddenError } from '../http-error'
import { ChangeRequestService, type ChangeRequestServiceValue } from '../services/change-request.service'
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

const appWith = (
  store: Partial<ProgramRunStoreValue>,
  members: string[],
  changeRequests: Partial<ChangeRequestServiceValue> = {},
  hiddenTeamIds?: ReadonlySet<string>
) =>
  createApp({
    context: Context.empty().pipe(
      // SAFETY: test double; only the members this test exercises are provided.
      Context.add(ProgramRunStore, ProgramRunStore.of(store as never)),
      // SAFETY: test double; only the members this test exercises are provided.
      Context.add(ChangeRequestService, changeRequests as ChangeRequestServiceValue),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: (_actor, workspaceId) =>
            Effect.sync(() => members.push(workspaceId)).pipe(
              Effect.as({ workspaceRole: 'member', ...(hiddenTeamIds === undefined ? undefined : { hiddenTeamIds }) })
            )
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

const post = (path: string, body?: { readonly reason: string }) =>
  new Request(`http://localhost/v1${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? undefined : { body: encodeJsonStringSync(body) })
  })

const changeRequest = (status: string) => ({
  id: 'cr_1',
  workspaceId: 'ws_1',
  repoBindingId: 'repo_1',
  targetBranch: 'release/0.14.0',
  status
})

describe('Claim routes', () => {
  it.effect('a Workspace member holds a resource with why, as themselves', () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const members: string[] = []

      const app = yield* appWith({ holdClaim: input => Effect.sync(() => void calls.push(input)) }, members)

      const response = yield* Effect.promise(() =>
        app.handle(post('/workspaces/ws_1/claims/merge%3Arepo_1%3Amain/hold', { reason: '0.14.0-rc.1 is cut' }))
      )

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({ held: 'merge:repo_1:main' })
      expect(members).toEqual(['ws_1'])
      expect(calls).toEqual([
        {
          workspaceId: 'ws_1',
          resource: 'merge:repo_1:main',
          reason: '0.14.0-rc.1 is cut',
          actor: { actorType: 'human', actorId: 'user_1' }
        }
      ])
      expect(
        (yield* Effect.promise(() => app.handle(post('/workspaces/ws_1/claims/stage/hold', { reason: '' })))).status
      ).toBe(400)
      expect(calls).toHaveLength(1)
    })
  )

  it.effect('tells the store the private Teams the person is not in, to hold and to let go of a turn', () =>
    Effect.gen(function* () {
      const hiddenTeamIds = new Set(['team_private'])
      const calls: { readonly hiddenTeamIds?: ReadonlySet<string> }[] = []

      const record = (input: { readonly hiddenTeamIds?: ReadonlySet<string> }) =>
        Effect.sync(() => void calls.push(input))

      const app = yield* appWith({ holdClaim: record, releaseClaim: record }, [], {}, hiddenTeamIds)

      yield* Effect.promise(() =>
        app.handle(post('/workspaces/ws_1/claims/merge%3Arepo_1%3Amain/hold', { reason: 'rc.1 is cut' }))
      )
      yield* Effect.promise(() =>
        app.handle(post('/workspaces/ws_1/claims/merge%3Arepo_1%3Amain/release', { reason: 'rc.1 shipped' }))
      )

      expect(calls.map(call => call.hiddenTeamIds)).toEqual([hiddenTeamIds, hiddenTeamIds])
    })
  )

  it.effect("names a typed branch's merge turn as Conductor does, to hold and to let go", () =>
    Effect.gen(function* () {
      const calls: { readonly resource: string }[] = []
      const record = (input: { readonly resource: string }) => Effect.sync(() => void calls.push(input))
      const app = yield* appWith({ holdClaim: record, releaseClaim: record }, [])
      const typed = encodeURIComponent('merge:repo_1:Release/0.14.0')

      const held = yield* Effect.promise(() =>
        app.handle(post(`/workspaces/ws_1/claims/${typed}/hold`, { reason: 'rc.1 is cut' }))
      )

      expect(yield* Effect.promise(() => held.json())).toEqual({ held: 'merge:repo_1:release-0.14.0' })

      const released = yield* Effect.promise(() =>
        app.handle(post(`/workspaces/ws_1/claims/${typed}/release`, { reason: '0.14.0 shipped' }))
      )

      expect(yield* Effect.promise(() => released.json())).toEqual({ released: 'merge:repo_1:release-0.14.0' })
      expect(calls.map(call => call.resource)).toEqual(['merge:repo_1:release-0.14.0', 'merge:repo_1:release-0.14.0'])
      expect(
        (yield* Effect.promise(() => app.handle(post('/workspaces/ws_1/claims/%2Fstage/hold', { reason: 'Mine' }))))
          .status
      ).toBe(400)
    })
  )

  it.effect("lets a ChangeRequest through its target branch's held merge turn, and refuses a merged one", () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      let status = 'open'

      const app = yield* appWith({ letThrough: input => Effect.sync(() => void calls.push(input)) }, [], {
        // SAFETY: test double; only the fields the route reads are provided.
        get: () => Effect.sync(() => changeRequest(status) as never)
      })

      const response = yield* Effect.promise(() => app.handle(post('/change-requests/cr_1/merge-through')))

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({
        resource: 'merge:repo_1:release-0.14.0',
        changeRequestId: 'cr_1'
      })
      expect(calls).toEqual([
        {
          workspaceId: 'ws_1',
          resource: 'merge:repo_1:release-0.14.0',
          changeRequestId: 'cr_1',
          actor: { actorType: 'human', actorId: 'user_1' }
        }
      ])

      status = 'merged'
      expect((yield* Effect.promise(() => app.handle(post('/change-requests/cr_1/merge-through')))).status).toBe(409)
      expect(calls).toHaveLength(1)
    })
  )

  it.effect('hides a ChangeRequest the person may not see from merge-through', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ letThrough: () => Effect.die('not reached') }, [], {
        get: () => Effect.fail(new ForbiddenError('No'))
      })

      expect((yield* Effect.promise(() => app.handle(post('/change-requests/cr_1/merge-through')))).status).toBe(404)
    })
  )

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
