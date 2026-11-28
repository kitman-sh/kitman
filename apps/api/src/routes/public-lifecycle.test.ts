import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import { toOpenAPISchema } from '@elysia/openapi'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, test, it } from '@effect/vitest'
import { createApp } from '../app'
import { ScheduleHost } from '@kitman/application'
import { ScheduleVersionStore } from '@kitman/application'
import type { AppConfigValue } from '../infra/config'
import { kitmanApiContract } from '../contract'
import { TeamService } from '../services/team-context.service'
import { WorkspaceAccessService } from '../services/workspace-access.service'

const config: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  webAppUrl: 'http://localhost:3010',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

const authenticatedAuth = {
  handler: () => new Response('auth'),
  api: {
    getSession: () =>
      Promise.resolve({ user: { id: 'user-1' }, session: { activeOrganizationId: 'workspace-1' } } as const),
    getAgentSession: () => Promise.resolve(null)
  }
}

function appFor(
  auth: typeof authenticatedAuth = authenticatedAuth,
  scheduleStore = ScheduleVersionStore.of({
    listTeam: () => Effect.succeed([]),
    publish: () => Effect.fail(new TestFailure({ message: 'not used' })),
    listCurrent: () => Effect.fail(new TestFailure({ message: 'not used' }))
  }),
  scheduleHost = ScheduleHost.of({
    tick: () => Effect.fail(new TestFailure({ message: 'not used' })),
    test: () => Effect.fail(new TestFailure({ message: 'not used' }))
  })
) {
  const context = Context.make(
    TeamService,
    // SAFETY: test double; only the members this test exercises are provided.
    TeamService.of({
      get: (teamId: string) =>
        // SAFETY: test double; only the members this test exercises are provided.
        Effect.succeed({ id: teamId, workspaceId: 'workspace-1' } as never)
    } as never)
  ).pipe(
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' })
      })
    )
  )

  return createApp({
    context: context.pipe(Context.add(ScheduleVersionStore, scheduleStore), Context.add(ScheduleHost, scheduleHost)),
    config,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: auth as never
  })
}

describe('public lifecycle HTTP contract', () => {
  test('publishes versioned OpenAPI resources for the canonical lifecycle', () => {
    const schema = toOpenAPISchema(kitmanApiContract)
    const paths = Object.keys(schema.paths)

    expect(paths).toEqual(
      expect.arrayContaining([
        '/v1/events',
        '/v1/schedules/{scheduleId}/versions',
        '/v1/teams/{teamId}/loops/{loopId}/schedules/{scheduleId}/test',
        '/v1/deliveries',
        '/v1/evidence'
      ])
    )
  })

  it.effect('tests one bound Schedule through the canonical host without enabling it', () =>
    Effect.gen(function* () {
      // SAFETY: test double; only the members this test exercises are provided.
      const calls = [] as unknown[]

      const app = yield* appFor(
        authenticatedAuth,
        undefined,
        ScheduleHost.of({
          tick: () => Effect.fail(new TestFailure({ message: 'not used' })),
          test: input =>
            Effect.sync(() => {
              calls.push(input)

              // SAFETY: test double; only the members this test exercises are provided.
              return {
                schedule: { id: 'schedule-version-1', scheduleId: input.scheduleId, status: 'disabled' },
                admission: { runs: [{ id: 'run-1' }] }
              } as never
            })
        })
      )

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/teams/team-1/loops/loop-1/schedules/schedule-1/test', {
            method: 'POST',
            headers: { 'idempotency-key': 'schedule-test-1' }
          })
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({ admission: { runs: [{ id: 'run-1' }] } })
      )
      expect(calls).toMatchObject([
        {
          workspaceId: 'workspace-1',
          teamId: 'team-1',
          loopId: 'loop-1',
          scheduleId: 'schedule-1',
          idempotencyKey: 'schedule-test-1'
        }
      ])
    })
  )

  it.effect('publishes an immutable disabled Schedule version as the future-admission off switch', () =>
    Effect.gen(function* () {
      // SAFETY: test double; only the members this test exercises are provided.
      const published = [] as unknown[]

      const app = yield* appFor(
        authenticatedAuth,
        ScheduleVersionStore.of({
          listTeam: () => Effect.succeed([]),
          publish: input =>
            Effect.sync(() => {
              published.push(input)

              return {
                contractVersion: 'schedule.v1' as const,
                id: 'schedule-version-2',
                scheduleId: input.scheduleId,
                workspaceId: input.workspaceId,
                ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
                loopId: input.loopId,
                version: 2,
                status: input.status ?? 'published',
                timezone: input.timezone,
                rule: input.rule,
                misfirePolicy: input.misfirePolicy,
                overlapPolicy: input.overlapPolicy,
                maxCatchUp: input.maxCatchUp,
                createdAt: '2026-09-07T00:00:00.000Z'
              }
            }),
          listCurrent: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/schedules/schedule-1/versions', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'idempotency-key': 'disable-schedule-1' },
            body: encodeJsonStringSync({
              workspaceId: 'workspace-1',
              teamId: 'team-1',
              loopId: 'loop-1',
              status: 'disabled',
              timezone: 'UTC',
              rule: { frequency: 'daily', hour: 9, minute: 0 },
              misfirePolicy: 'skip',
              overlapPolicy: 'allow',
              maxCatchUp: 0
            })
          })
        )
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() => expect(response.json()).resolves.toMatchObject({ status: 'disabled', version: 2 }))
      expect(published).toMatchObject([{ scheduleId: 'schedule-1', status: 'disabled' }])
    })
  )

  it.effect('persists a Schedule version with the input its Loop decodes when the Schedule starts it', () =>
    Effect.gen(function* () {
      const published: unknown[] = []

      const app = yield* appFor(
        authenticatedAuth,
        ScheduleVersionStore.of({
          listTeam: () => Effect.succeed([]),
          publish: input =>
            Effect.sync(() => {
              published.push(input)

              return {
                ...input,
                contractVersion: 'schedule.v1' as const,
                id: 'version-1',
                version: 1,
                status: 'published' as const,
                createdAt: '2026-09-09T00:00:00.000Z'
              }
            }),
          listCurrent: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/schedules/schedule-input/versions', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'idempotency-key': 'schedule-input-1' },
            body: encodeJsonStringSync({
              workspaceId: 'workspace-1',
              teamId: 'team-1',
              loopId: 'loop-1',
              timezone: 'UTC',
              rule: { frequency: 'daily', hour: 9, minute: 0 },
              misfirePolicy: 'skip',
              overlapPolicy: 'allow',
              maxCatchUp: 0,
              input: { taskId: 'task-1' }
            })
          })
        )
      )

      expect(response.status).toBe(200)
      expect(published).toMatchObject([{ input: { taskId: 'task-1' } }])
    })
  )

  it.effect('rejects an invalid weekly Schedule rule before it reaches durable publication', () =>
    Effect.gen(function* () {
      // SAFETY: test double; only the members this test exercises are provided.
      const published = [] as unknown[]

      const app = yield* appFor(
        authenticatedAuth,
        ScheduleVersionStore.of({
          listTeam: () => Effect.succeed([]),
          publish: input =>
            Effect.sync(() => {
              published.push(input)
              throw new Error('not reached')
            }),
          listCurrent: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/schedules/schedule-1/versions', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'idempotency-key': 'invalid-schedule-1' },
            body: encodeJsonStringSync({
              workspaceId: 'workspace-1',
              teamId: 'team-1',
              loopId: 'loop-1',
              timezone: 'UTC',
              rule: { frequency: 'weekly', hour: 9, minute: 0, daysOfWeek: [] },
              misfirePolicy: 'skip',
              overlapPolicy: 'allow',
              maxCatchUp: 0
            })
          })
        )
      )

      expect(response.status).toBe(400)
      expect(published).toEqual([])
    })
  )

  it.effect('lists only each Loop Schedule current immutable version', () =>
    Effect.gen(function* () {
      // SAFETY: test double; only the members this test exercises are provided.
      const reads = [] as unknown[]

      const app = yield* appFor(
        authenticatedAuth,
        ScheduleVersionStore.of({
          listTeam: () => Effect.succeed([]),
          publish: () => Effect.fail(new TestFailure({ message: 'not used' })),
          listCurrent: input =>
            Effect.sync(() => {
              reads.push(input)

              return [
                {
                  contractVersion: 'schedule.v1' as const,
                  id: 'schedule-version-2',
                  scheduleId: 'schedule-1',
                  workspaceId: input.workspaceId,
                  teamId: input.teamId,
                  ...(input.loopId === undefined ? undefined : { loopId: input.loopId }),
                  version: 2,
                  status: 'disabled' as const,
                  timezone: 'UTC',
                  rule: { frequency: 'daily' as const, hour: 9, minute: 0 },
                  misfirePolicy: 'skip' as const,
                  overlapPolicy: 'allow' as const,
                  maxCatchUp: 0,
                  createdAt: '2026-09-07T00:00:00.000Z'
                }
              ]
            })
        })
      )

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/loops/loop-1/schedules'))
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject([{ scheduleId: 'schedule-1', version: 2, status: 'disabled' }])
      )
      expect(reads).toEqual([{ workspaceId: 'workspace-1', teamId: 'team-1', loopId: 'loop-1' }])
    })
  )

  it.effect("lists a Team's Schedules, a Kit-owned one with its Kit", () =>
    Effect.gen(function* () {
      const owned = {
        contractVersion: 'schedule.v1' as const,
        id: 'schedule-version-3',
        scheduleId: 'schedule-1',
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        loopId: 'loop-1',
        name: 'Triage',
        version: 3,
        status: 'published' as const,
        timezone: 'UTC',
        rule: { cron: '*/15 * * * *' },
        misfirePolicy: 'skip' as const,
        overlapPolicy: 'skip' as const,
        maxCatchUp: 5,
        createdAt: '2026-09-07T00:00:00.000Z'
      }

      const app = yield* appFor(
        authenticatedAuth,
        ScheduleVersionStore.of({
          listTeam: () =>
            Effect.succeed([
              { ...owned, kit: '@acme/ops' },
              { ...owned, scheduleId: 'schedule-2' }
            ]),
          publish: () => Effect.fail(new TestFailure({ message: 'not used' })),
          listCurrent: () => Effect.fail(new TestFailure({ message: 'not used' }))
        })
      )

      const response = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/teams/team-1/schedules'))
      )

      expect(response.status).toBe(200)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toEqual([
          { ...owned, kit: '@acme/ops' },
          { ...owned, scheduleId: 'schedule-2' }
        ])
      )
    })
  )

  it.effect('requires idempotency before dispatching a lifecycle mutation', () =>
    Effect.gen(function* () {
      const app = yield* appFor()

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/schedules/schedule-1/versions', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}'
          })
        )
      )

      expect(response.status).toBe(400)
      yield* Effect.promise(() =>
        expect(response.json()).resolves.toMatchObject({
          error: {
            contractVersion: 'run.v1',
            code: 'VALIDATION_FAILED'
          }
        })
      )
    })
  )
})
