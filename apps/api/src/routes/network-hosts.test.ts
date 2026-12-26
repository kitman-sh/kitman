import { describe, expect, it } from '@effect/vitest'
import { NetworkHostStore, type NetworkHostStoreValue } from '@kitman/application'
import type { NetworkHostSummary } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import { TeamReader } from '@kitman/db/team-reader'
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

const summary: NetworkHostSummary = {
  host: 'github.com',
  effect: 'allow',
  teamId: 'team-1',
  addedByActorType: 'human',
  addedByActorId: 'user_1',
  addedAt: '2026-11-08T00:00:00.000Z'
}

const appWith = (store: Partial<NetworkHostStoreValue>) =>
  createApp({
    context: Context.empty().pipe(
      Context.add(
        NetworkHostStore,
        NetworkHostStore.of({
          add: () => Effect.fail(new TestFailure({ message: 'not used' })),
          remove: () => Effect.fail(new TestFailure({ message: 'not used' })),
          list: () => Effect.fail(new TestFailure({ message: 'not used' })),
          allowed: () => Effect.fail(new TestFailure({ message: 'not used' })),
          ...store
        })
      ),
      Context.add(
        WorkspaceAccessService,
        WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' }) })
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

describe('Network host routes', () => {
  it.effect("adds a Team's host as the actor, with their person and Workspace role", () =>
    Effect.gen(function* () {
      const calls: unknown[] = []

      const app = yield* appWith({
        add: input => Effect.sync(() => (calls.push(input), summary))
      })

      const response = yield* Effect.promise(() =>
        app.handle(request('PUT', 'network-hosts/github.com', { teamId: 'team-1' }))
      )

      expect(response.status).toBe(200)
      expect(calls).toEqual([
        {
          workspaceId: 'ws_1',
          teamId: 'team-1',
          host: 'github.com',
          actor: { actorType: 'human', actorId: 'user_1', userId: 'user_1', workspaceRole: 'member' }
        }
      ])
    })
  )

  it.effect("blocks, unblocks and lists the Workspace's hosts, and passes on who asks", () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const blocked: NetworkHostSummary = { ...summary, host: '*.leak.example', effect: 'block' }

      const app = yield* appWith({
        add: ({ actor: _actor, ...input }) => Effect.sync(() => (calls.push(['add', input]), blocked)),
        remove: ({ actor: _actor, ...input }) => Effect.sync(() => void calls.push(['remove', input])),
        list: input => Effect.sync(() => (calls.push(['list', input]), [blocked]))
      })

      const send = (method: string, path: string, body?: Body) =>
        Effect.map(
          Effect.promise(() => app.handle(request(method, path, body))),
          response => response.status
        )

      const change = { workspaceId: 'ws_1', level: 'workspace', effect: 'block' }

      expect(yield* send('PUT', 'network-hosts/*.leak.example', { level: 'workspace', effect: 'block' })).toBe(200)
      expect(yield* send('DELETE', 'network-hosts/*.leak.example?level=workspace&effect=block')).toBe(200)
      expect(yield* send('GET', 'network-hosts?level=workspace&effect=block')).toBe(200)
      expect(calls).toEqual([
        ['add', { ...change, host: '*.leak.example' }],
        ['remove', { ...change, host: '*.leak.example' }],
        ['list', change]
      ])
    })
  )

  it.effect("adds, removes and lists a Run's host, listing it for the person who asks", () =>
    Effect.gen(function* () {
      const calls: unknown[] = []
      const { teamId: _teamId, ...levelless } = summary
      const ofRun: NetworkHostSummary = { ...levelless, runId: 'run-1' }

      const app = yield* appWith({
        add: ({ actor: _actor, ...input }) => Effect.sync(() => (calls.push(['add', input]), ofRun)),
        remove: ({ actor: _actor, ...input }) => Effect.sync(() => void calls.push(['remove', input])),
        list: input => TeamReader.pipe(Effect.map(reader => (calls.push(['list', input, reader]), [ofRun])))
      })

      const send = (method: string, path: string, body?: Body) =>
        Effect.promise(() => app.handle(request(method, path, body)))

      const change = { workspaceId: 'ws_1', runId: 'run-1' }

      expect((yield* send('PUT', 'network-hosts/github.com', { runId: 'run-1' })).status).toBe(200)
      expect((yield* send('DELETE', 'network-hosts/github.com?runId=run-1')).status).toBe(200)

      const listed = yield* send('GET', 'network-hosts?runId=run-1')

      expect(yield* Effect.promise(() => listed.json())).toEqual({ items: [ofRun] })
      expect(calls).toEqual([
        ['add', { ...change, host: 'github.com' }],
        ['remove', { ...change, host: 'github.com' }],
        ['list', change, { person: 'user_1' }]
      ])
    })
  )

  it.effect('refuses `open`, a host srt refuses, and a change that names no level or several', () =>
    Effect.gen(function* () {
      const app = yield* appWith({ add: () => Effect.succeed(summary) })

      const put = (host: string, body: Body) =>
        Effect.promise(() => app.handle(request('PUT', `network-hosts/${host}`, body)))

      expect((yield* put('open', { teamId: 'team-1' })).status).toBe(400)
      expect((yield* put('OPEN', { teamId: 'team-1' })).status).toBe(400)
      expect((yield* put('*', { teamId: 'team-1' })).status).toBe(400)
      expect((yield* put('*.com', { teamId: 'team-1' })).status).toBe(400)
      expect((yield* put('intranet', { teamId: 'team-1' })).status).toBe(400)
      expect((yield* put('a.com:080', { teamId: 'team-1' })).status).toBe(400)
      expect((yield* put('a.com:99999', { teamId: 'team-1' })).status).toBe(400)
      expect((yield* put('github.com', {})).status).toBe(400)
      expect((yield* put('github.com', { repoBindingId: 'repo-1' })).status).toBe(400)
      expect((yield* put('github.com', { teamId: 'team-1', level: 'workspace' })).status).toBe(400)
      expect((yield* put('github.com', { teamId: 'team-1', runId: 'run-1' })).status).toBe(400)
      expect((yield* put('github.com', { teamId: 'team-1', effect: 'open' })).status).toBe(400)
    })
  )

  it.effect("removes a Team's host and lists a Team's", () =>
    Effect.gen(function* () {
      const removed: unknown[] = []

      const app = yield* appWith({
        remove: input =>
          Effect.sync(() => void removed.push({ host: input.host, teamId: 'teamId' in input && input.teamId })),
        list: input => Effect.succeed(input.teamId === 'team-1' ? [summary] : [])
      })

      const deleted = yield* Effect.promise(() =>
        app.handle(request('DELETE', 'network-hosts/*.rune.dev?teamId=team-1'))
      )

      expect(deleted.status).toBe(200)
      expect(removed).toEqual([{ host: '*.rune.dev', teamId: 'team-1' }])

      const listed = yield* Effect.promise(() => app.handle(request('GET', 'network-hosts?teamId=team-1')))

      expect(yield* Effect.promise(() => listed.json())).toEqual({ items: [summary] })
    })
  )
})
