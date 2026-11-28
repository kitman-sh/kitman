import { describe, expect, it } from '@effect/vitest'
import { Owners, type OwnersValue } from '@kitman/application'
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

const appRecording = (moves: Parameters<OwnersValue['move']>[0][]) =>
  createApp({
    context: Context.empty().pipe(
      Context.add(
        Owners,
        Owners.of({
          move: input =>
            Effect.sync(() => {
              moves.push(input)

              return { kind: input.ref.kind, id: 'moved', team: input.team }
            })
        })
      ),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'admin' }) })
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

const patch = (path: string, body: { readonly team?: string | null }) =>
  new Request(`http://localhost/v1/workspaces/ws_1/${path}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: encodeJsonStringSync(body)
  })

describe('Owner routes', () => {
  it.effect('moves each kind as the person behind the actor, with their Workspace role', () =>
    Effect.gen(function* () {
      const moves: Parameters<OwnersValue['move']>[0][] = []
      const app = yield* appRecording(moves)

      for (const request of [
        patch('repo-bindings/repo-1/owner', { team: 'team-1' }),
        patch('memories/memory-1/owner', { team: null }),
        patch('decisions/decision-1/owner', { team: 'team-1' }),
        patch('secrets/GRAFANA_TOKEN/owner?teamId=team-1', { team: null })
      ])
        expect((yield* Effect.promise(() => app.handle(request))).status).toBe(200)

      expect(moves.map(move => [move.ref, move.team])).toEqual([
        [{ kind: 'repository', id: 'repo-1' }, 'team-1'],
        [{ kind: 'memory', id: 'memory-1' }, null],
        [{ kind: 'decision', id: 'decision-1' }, 'team-1'],
        [{ kind: 'secret', name: 'GRAFANA_TOKEN', team: 'team-1' }, null]
      ])
      expect(moves[0]).toMatchObject({
        workspaceId: 'ws_1',
        actor: { actorType: 'human', actorId: 'user_1', userId: 'user_1', workspaceRole: 'admin' }
      })
    })
  )

  it.effect('refuses a body without a team', () =>
    Effect.gen(function* () {
      const app = yield* appRecording([])

      expect((yield* Effect.promise(() => app.handle(patch('memories/memory-1/owner', {})))).status).toBe(400)
    })
  )
})
