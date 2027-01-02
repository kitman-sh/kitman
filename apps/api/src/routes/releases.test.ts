import { describe, expect, it } from '@effect/vitest'
import { KitmanDb } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { createApp } from '../app'
import type { AppConfigValue } from '../infra/config'
import { ReleaseCommandReader } from '../services/deploy-files'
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

const bindingRow = (id: string, teamId: string | null = null) => ({
  id,
  workspaceId: 'ws_1',
  teamId,
  provider: 'github',
  host: 'github.com',
  owner: 'acme',
  name: 'platform',
  pathPrefix: null,
  defaultTargetBranch: 'main'
})

const makeApp = (options: {
  readonly binding: ReturnType<typeof bindingRow> | undefined
  readonly hiddenTeamIds?: ReadonlySet<string>
  readonly releaseCommand?: {
    readonly status: 'none' | 'configured' | 'unread'
    readonly command?: string
    readonly configFile?: string
    readonly reason?: string
  }
  readonly onRead?: () => void
}) => {
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => Effect.succeed(options.binding === undefined ? [] : [options.binding])
        })
      })
    })
  }

  return createApp({
    context: Context.empty().pipe(
      // SAFETY: test double; only the members this test exercises are provided.
      Context.add(KitmanDb, db as never),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({
          requireWorkspaceMember: () =>
            Effect.succeed({
              workspaceRole: 'member',
              hiddenTeamIds: options.hiddenTeamIds ?? new Set<string>()
            })
        })
      ),
      Context.add(
        ReleaseCommandReader,
        ReleaseCommandReader.of({
          forBinding: () =>
            Effect.sync(() => {
              options.onRead?.()

              // SAFETY: test double returns a valid RepositoryReleaseCommand shape.
              return (options.releaseCommand ?? { status: 'none' }) as never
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
}

const getReleaseCommand = (repoBindingId: string) =>
  new Request(`http://localhost/v1/workspaces/ws_1/repo-bindings/${repoBindingId}/release-command`)

describe('release command route', () => {
  it.effect('returns configured commands.release for a visible repository binding', () =>
    Effect.gen(function* () {
      const app = yield* makeApp({
        binding: bindingRow('repo-1'),
        releaseCommand: { status: 'configured', command: 'bun run release', configFile: 'kitman.config.ts' }
      })

      const response = yield* Effect.promise(() => app.handle(getReleaseCommand('repo-1')))

      expect(response.status).toBe(200)
      expect(yield* Effect.promise(() => response.json())).toEqual({
        repoBindingId: 'repo-1',
        repository: 'acme/platform',
        releaseCommand: { status: 'configured', command: 'bun run release', configFile: 'kitman.config.ts' }
      })
    })
  )

  it.effect('returns 404 without calling the forge when the repository binding is absent or hidden', () =>
    Effect.gen(function* () {
      let readCount = 0

      const app = yield* makeApp({
        binding: undefined,
        hiddenTeamIds: new Set(['private-team']),
        onRead: () => {
          readCount += 1
        }
      })

      const response = yield* Effect.promise(() => app.handle(getReleaseCommand('private-repo')))

      expect(response.status).toBe(404)
      expect(readCount).toBe(0)
    })
  )
})
