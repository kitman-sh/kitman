import { testPostgresUrl } from '@kitman/db/test-postgres'
import { createId } from '@kitman/core'
import { currentDate, toDate } from '@kitman/core/time'
import { PgClient } from '@effect/sql-pg'
import { canonicalSha256, type TriggerIngress } from '@kitman/core'
import { organizations, teams, scheduleVersions } from '@kitman/db'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { KitmanDb, KitmanDbLive } from './db'
import { EventService, type EventServiceValue } from './event.service'
import { ScheduleDispatcher, type ScheduleDispatcherValue, type ScheduleDispatchInput } from './schedule-dispatcher'
import { ScheduleHost, ScheduleHostLive } from './schedule-host'

const postgresUrl = testPostgresUrl

const contract = postgresUrl === undefined ? describe.skip : describe

const fixtureId = createId()

const workspaceId = `schedule-host-workspace-${fixtureId}`

const teamId = `schedule-host-team-${fixtureId}`

const loopId = `schedule-host-loop-${fixtureId}`

const scheduleId = `schedule-host-schedule-${fixtureId}`

const versionId = `schedule-host-version-${fixtureId}`

contract('ScheduleHost durability contract', () => {
  const client = PgClient.layer({ url: Redacted.make(postgresUrl ?? 'postgres://unused') })
  const database = KitmanDbLive.pipe(Layer.provide(client))
  const dispatched: ScheduleDispatchInput[] = []
  const ingresses: TriggerIngress[] = []

  const dispatcher = ScheduleDispatcher.of({
    dispatch: input =>
      Effect.sync(() => {
        dispatched.push(input)

        return {
          decisions: input.candidates.map(candidate => ({ ...candidate, disposition: 'on_time', shouldIngress: true })),
          cursorAdvanced: true
        }
      })
  } satisfies ScheduleDispatcherValue)

  const eventServiceStub = EventService.of({
    ingest: input =>
      Effect.sync(() => {
        ingresses.push(input.ingress)

        return { event: input.ingress.event, starts: [] }
      })
  } satisfies EventServiceValue)

  const dependencies = Layer.mergeAll(
    database,
    Layer.succeed(ScheduleDispatcher, dispatcher),
    Layer.succeed(EventService, eventServiceStub)
  )

  const runtime = ManagedRuntime.make(Layer.merge(database, ScheduleHostLive.pipe(Layer.provide(dependencies))))

  afterAll(() => Promise.try(() => runtime.dispose()))

  it.effect(
    'drives only the current published Schedule version through EventService',
    () =>
      Effect.gen(function* () {
        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb
              const now = yield* currentDate
              yield* db
                .insert(organizations)
                .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
              yield* db.insert(teams).values({
                id: teamId,
                organizationId: workspaceId,
                name: teamId,
                createdAt: now,
                updatedAt: now
              })
              yield* db.insert(scheduleVersions).values({
                id: versionId,
                scheduleId,
                workspaceId,
                teamId,
                loopId,
                version: 1,
                status: 'published',
                timezone: 'UTC',
                ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
                misfirePolicy: 'skip',
                overlapPolicy: 'allow',
                maxCatchUp: 0,
                misfireGraceSeconds: 0,
                inputSchemaJson: { kind: 'typebox_ref', name: 'ScheduledInput', version: '1' },
                inputJson: 'scheduled value',
                definitionDigest: canonicalSha256({ fixtureId, kind: 'schedule-host' }),
                createdByActorType: 'human',
                createdByActorId: 'schedule-host-user',
                createdAt: toDate('2026-07-12T09:00:00.000Z'),
                publishedAt: toDate('2026-07-12T09:00:00.000Z')
              })
              yield* db.insert(scheduleVersions).values({
                id: `${versionId}-draft`,
                scheduleId,
                workspaceId,
                teamId,
                loopId,
                version: 2,
                status: 'draft',
                timezone: 'UTC',
                ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
                misfirePolicy: 'skip',
                overlapPolicy: 'allow',
                maxCatchUp: 0,
                misfireGraceSeconds: 0,
                definitionDigest: canonicalSha256({ fixtureId, kind: 'schedule-host', status: 'draft' }),
                createdByActorType: 'human',
                createdByActorId: 'schedule-host-user',
                createdAt: toDate('2026-07-12T09:01:00.000Z'),
                publishedAt: null
              })
            })
          )
        )

        const early = yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const host = yield* ScheduleHost

              return yield* host.tick({
                now: '2026-07-12T09:30:00.000Z',
                receivedAt: '2026-07-12T09:30:00.000Z',
                workspaceId
              })
            })
          )
        )

        // Nothing is due before 10:00, so the Schedule is checked without being dispatched.
        expect(early.checked).toBeGreaterThanOrEqual(1)
        expect(dispatched.some(input => input.version.id === versionId)).toBe(false)

        const result = yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const host = yield* ScheduleHost

              return yield* host.tick({
                now: '2026-07-12T10:01:00.000Z',
                receivedAt: '2026-07-12T10:01:00.000Z',
                workspaceId
              })
            })
          )
        )

        expect(result.checked).toBeGreaterThanOrEqual(1)
        expect(dispatched.some(input => input.version.id === versionId && input.loopId === loopId)).toBe(true)
        expect(
          ingresses.some(ingress => ingress.event.subject?.kind === 'loop' && ingress.event.subject.id === loopId)
        ).toBe(true)
        expect(ingresses.find(ingress => ingress.event.subject?.id === loopId)?.event.payload).toMatchObject({
          schema: { name: 'ScheduledInput' },
          data: 'scheduled value'
        })

        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb
              yield* db.insert(scheduleVersions).values({
                id: `${versionId}-disabled`,
                scheduleId,
                workspaceId,
                teamId,
                loopId,
                version: 3,
                status: 'disabled',
                timezone: 'UTC',
                ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
                misfirePolicy: 'skip',
                overlapPolicy: 'allow',
                maxCatchUp: 0,
                misfireGraceSeconds: 0,
                definitionDigest: canonicalSha256({ fixtureId, kind: 'schedule-host', status: 'disabled' }),
                createdByActorType: 'human',
                createdByActorId: 'schedule-host-user',
                createdAt: toDate('2026-07-12T10:02:00.000Z'),
                publishedAt: null
              })
            })
          )
        )

        const afterDisable = yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const host = yield* ScheduleHost

              return yield* host.tick({
                now: '2026-07-13T10:01:00.000Z',
                receivedAt: '2026-07-13T10:01:00.000Z',
                workspaceId
              })
            })
          )
        )

        expect(afterDisable).toEqual({ checked: 0, admitted: 0 })

        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb
              yield* db.insert(scheduleVersions).values({
                id: `${versionId}-archived`,
                scheduleId,
                workspaceId,
                teamId,
                loopId,
                version: 4,
                status: 'archived',
                timezone: 'UTC',
                ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
                misfirePolicy: 'skip',
                overlapPolicy: 'allow',
                maxCatchUp: 0,
                misfireGraceSeconds: 0,
                definitionDigest: canonicalSha256({ fixtureId, kind: 'schedule-host', status: 'archived' }),
                createdByActorType: 'human',
                createdByActorId: 'schedule-host-user',
                createdAt: toDate('2026-07-12T10:03:00.000Z'),
                publishedAt: null
              })
            })
          )
        )

        const afterArchive = yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const host = yield* ScheduleHost

              return yield* host.tick({
                now: '2026-07-14T10:01:00.000Z',
                receivedAt: '2026-07-14T10:01:00.000Z',
                workspaceId
              })
            })
          )
        )

        expect(afterArchive).toEqual({ checked: 0, admitted: 0 })

        const tested = yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const host = yield* ScheduleHost

              return yield* host.test({
                workspaceId,
                teamId,
                loopId,
                scheduleId,
                idempotencyKey: 'schedule-host-test-1',
                receivedAt: '2026-07-13T11:00:00.000Z'
              })
            })
          )
        )

        expect(tested.schedule).toMatchObject({ id: `${versionId}-disabled`, status: 'disabled' })
        expect(dispatched.at(-1)).toMatchObject({ advanceCursor: false })
        expect(ingresses.at(-1)?.event.source.kind).toBe('schedule')

        yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const db = yield* KitmanDb
              yield* db.insert(scheduleVersions).values({
                id: `${versionId}-unbound`,
                scheduleId: `${scheduleId}-unbound`,
                workspaceId,
                teamId,
                loopId: null,
                version: 1,
                status: 'published',
                timezone: 'UTC',
                ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
                misfirePolicy: 'skip',
                overlapPolicy: 'allow',
                maxCatchUp: 0,
                misfireGraceSeconds: 0,
                definitionDigest: canonicalSha256({ fixtureId, kind: 'unbound-schedule' }),
                createdByActorType: 'human',
                createdByActorId: 'schedule-host-user',
                createdAt: toDate('2026-07-12T09:00:00.000Z'),
                publishedAt: toDate('2026-07-12T09:00:00.000Z')
              })
              yield* db.insert(scheduleVersions).values({
                id: `${versionId}-valid`,
                scheduleId: `${scheduleId}-valid`,
                workspaceId,
                teamId,
                loopId,
                version: 1,
                status: 'published',
                timezone: 'UTC',
                ruleJson: { frequency: 'daily', hour: 10, minute: 0 },
                misfirePolicy: 'fire_once',
                overlapPolicy: 'allow',
                maxCatchUp: 0,
                misfireGraceSeconds: 0,
                definitionDigest: canonicalSha256({ fixtureId, kind: 'valid-schedule' }),
                createdByActorType: 'human',
                createdByActorId: 'schedule-host-user',
                createdAt: toDate('2026-07-12T09:00:00.000Z'),
                publishedAt: toDate('2026-07-12T09:00:00.000Z')
              })
            })
          )
        )

        const isolated = yield* Effect.promise(() =>
          runtime.runPromise(
            Effect.gen(function* () {
              const host = yield* ScheduleHost

              return yield* host.tick({
                now: '2026-07-13T10:01:00.000Z',
                receivedAt: '2026-07-13T10:01:00.000Z',
                workspaceId
              })
            })
          )
        )

        expect(isolated).toEqual({ checked: 1, admitted: 0 })
        expect(dispatched.at(-1)?.version.scheduleId).toBe(`${scheduleId}-valid`)
      }),
    15_000
  )
})
