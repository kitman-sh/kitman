import type { TeamReference } from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from './app'
import type { AppConfigValue } from './infra/config'
import { TeamService } from './services/team-context.service'
import { WorkspaceAccessService } from './services/workspace-access.service'

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const api: TeamReference = { id: 'api', workspaceId: 'ws_1', name: 'API', key: 'ONE' }

const app = createApp({
  context: Context.make(
    TeamService,
    TeamService.of({
      listDirectory: () => Effect.succeed([api]),
      get: () => Effect.succeed(api)
    })
  ).pipe(
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' }) })
    )
  ),
  config,
  // SAFETY: test double; only the members this test exercises are provided.
  auth: {
    handler: () => new Response('auth'),
    api: {
      getSession: () => Promise.resolve({ user: { id: 'ada' }, session: { activeOrganizationId: 'ws_1' } }),
      getAgentSession: () => Promise.resolve(null)
    }
  } as never
})

const get = (path: string) =>
  Effect.flatMap(app, served => Effect.promise(() => served.handle(new Request(`http://localhost/v1${path}`))))

describe('Team routes', () => {
  it.effect('keep no alias at the old Project and Codebase paths', () =>
    Effect.gen(function* () {
      for (const path of ['/projects/api', '/projects/api/kits', '/workspaces/ws_1/codebases', '/codebases/api'])
        expect((yield* get(path)).status).toBe(404)
    })
  )
})
