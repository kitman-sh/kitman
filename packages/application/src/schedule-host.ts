import {
  enumerateScheduleCandidates,
  scheduleTestCandidate,
  type ScheduleCursor,
  type ScheduleVersion
} from '@kitman/core'
import {
  eventDispatches,
  eventLoopStarts,
  events,
  runs,
  scheduleCursors,
  scheduleVersions,
  visionMeasures
} from '@kitman/db'
import { and, desc, eq, inArray, isNotNull, isNull, ne, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { toDate } from '@kitman/core/time'
import { KitmanDb } from './db'
import { ApplicationError } from './errors'
import { EventService, type EventAdmission } from './event.service'
import { scheduleIngressForDecision, ScheduleDispatcher } from './schedule-dispatcher'
import { CatalogMeasures } from '@kitman/tasks/application'
import * as Option from 'effect/Option'

/** Taken by a tick and by the worker dispatching a queued fire, so each sees what the other started. */
export const scheduleBindingLock = (workspaceId: string, bindingId: string) =>
  `schedule_host:${workspaceId}:${bindingId}`

type ScheduleHostTickInput = {
  readonly now: string
  readonly receivedAt: string
  /** Optional shard scope. Omit only for the worker that owns all workspaces. */
  readonly workspaceId?: string
}

type ScheduleHostTickResult = {
  readonly checked: number
  readonly admitted: number
}

type ScheduleHostTestInput = {
  readonly workspaceId: string
  readonly teamId: string
  readonly loopId: string
  readonly scheduleId: string
  readonly idempotencyKey: string
  readonly receivedAt: string
}

type ScheduleHostTestResult = {
  readonly schedule: ScheduleVersion
  readonly admission: EventAdmission
}

type ScheduleHostValue = {
  /** Evaluates every current, enabled Schedule once. Callers own pacing and process supervision. */
  readonly tick: (input: ScheduleHostTickInput) => Effect.Effect<ScheduleHostTickResult, Error>
  /** Admits one explicit, idempotent test occurrence without changing calendar cursor state. */
  readonly test: (input: ScheduleHostTestInput) => Effect.Effect<ScheduleHostTestResult, Error>
}

export class ScheduleHost extends Context.Service<ScheduleHost, ScheduleHostValue>()('ScheduleHost') {}

function fromRow(row: typeof scheduleVersions.$inferSelect): ScheduleVersion {
  return {
    contractVersion: 'schedule.v1',
    id: row.id,
    scheduleId: row.scheduleId,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    ...(row.loopId === null ? undefined : { loopId: row.loopId }),
    ...(row.name === null ? undefined : { name: row.name }),
    version: row.version,
    status: row.status,
    timezone: row.timezone,
    rule: row.ruleJson,
    misfirePolicy: row.misfirePolicy,
    overlapPolicy: row.overlapPolicy,
    maxCatchUp: row.maxCatchUp,
    ...(row.misfireGraceSeconds === 0 ? undefined : { misfireGraceSeconds: row.misfireGraceSeconds }),
    ...(row.inputSchemaJson === null ? undefined : { inputSchemaRef: row.inputSchemaJson }),
    ...(row.inputJson === null ? undefined : { input: row.inputJson }),
    createdAt: row.createdAt.toISOString()
  }
}

function latestScheduleVersions(rows: readonly (typeof scheduleVersions.$inferSelect)[]) {
  const effectiveBySchedule = new Map<string, typeof scheduleVersions.$inferSelect>()

  for (const row of [...rows].sort((left, right) => right.version - left.version)) {
    if (effectiveBySchedule.has(row.scheduleId) || row.status === 'draft') continue
    effectiveBySchedule.set(row.scheduleId, row)
  }

  return [...effectiveBySchedule.values()]
}

function latestPublishedBoundSchedules(rows: readonly (typeof scheduleVersions.$inferSelect)[]) {
  return latestScheduleVersions(rows).filter(row => row.status === 'published' && row.loopId !== null)
}

function latestBoundSchedule(rows: readonly (typeof scheduleVersions.$inferSelect)[]) {
  return rows
    .filter(row => row.status === 'published' || row.status === 'disabled')
    .reduce<typeof scheduleVersions.$inferSelect | undefined>(
      (current, row) => (current === undefined || row.version > current.version ? row : current),
      undefined
    )
}

function cursorFromRow(row: typeof scheduleCursors.$inferSelect | undefined): ScheduleCursor {
  if (row === undefined) return {}

  return {
    ...(row.lastEvaluatedAt === null ? undefined : { lastEvaluatedAt: row.lastEvaluatedAt.toISOString() }),
    ...(row.lastFireKey === null ? undefined : { lastFireKey: row.lastFireKey }),
    resourceVersion: row.resourceVersion
  }
}

export const ScheduleHostLive = Layer.effect(
  ScheduleHost,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const dispatcher = yield* ScheduleDispatcher
    const eventService = yield* EventService
    // Task management records catalog measures; a host without it fires only Loops' Schedules.
    const catalog = Option.getOrUndefined(yield* Effect.serviceOption(CatalogMeasures))

    const test: ScheduleHostValue['test'] = input =>
      Effect.gen(function* () {
        const rows = yield* db
          .select()
          .from(scheduleVersions)
          .where(
            and(
              eq(scheduleVersions.workspaceId, input.workspaceId),
              eq(scheduleVersions.teamId, input.teamId),
              eq(scheduleVersions.loopId, input.loopId),
              eq(scheduleVersions.scheduleId, input.scheduleId)
            )
          )

        const row = latestBoundSchedule(rows)

        if (row === undefined) return yield* new ApplicationError('not_found', 'Schedule is not bound to this Loop')
        const version = fromRow(row)

        const candidate = scheduleTestCandidate({
          version,
          idempotencyKey: input.idempotencyKey,
          requestedAt: input.receivedAt
        })

        const result = yield* dispatcher.dispatch({
          version,
          bindingId: candidate.bindingId,
          loopId: input.loopId,
          candidates: [candidate],
          now: input.receivedAt,
          receivedAt: input.receivedAt,
          cursor: {},
          advanceCursor: false
        })

        const decision = result.decisions[0]

        if (decision === undefined || !decision.shouldIngress)
          return yield* new ApplicationError('schedule_not_admitted', 'Schedule test was not admitted')

        const ingress = scheduleIngressForDecision({
          version,
          candidate: decision,
          disposition: decision.disposition,
          loopId: input.loopId,
          receivedAt: input.receivedAt
        })

        const admission = yield* eventService.ingest({
          ingress,
          authorization: {
            workspaceId: input.workspaceId,
            teamId: input.teamId,
            trustedSource: true,
            canWrite: true
          }
        })

        return { schedule: version, admission }
      })

    const tick = (input: ScheduleHostTickInput) =>
      Effect.gen(function* () {
        // Each Schedule's newest version that is not a draft decides whether it fires. Versions are immutable, so
        // every edit adds one, and the tick reads only the newest.
        const rows = yield* db
          .selectDistinctOn([scheduleVersions.scheduleId])
          .from(scheduleVersions)
          .where(
            and(
              ne(scheduleVersions.status, 'draft'),
              input.workspaceId === undefined ? undefined : eq(scheduleVersions.workspaceId, input.workspaceId)
            )
          )
          .orderBy(scheduleVersions.scheduleId, desc(scheduleVersions.version))

        const schedules = latestPublishedBoundSchedules(rows)
        let admitted = 0

        // Cursors only move forward, so one read outside the locks shows every Schedule with nothing due.
        const cursors =
          schedules.length === 0
            ? []
            : yield* db
                .select()
                .from(scheduleCursors)
                .where(
                  inArray(
                    scheduleCursors.scheduleVersionId,
                    schedules.map(row => row.id)
                  )
                )

        const cursorOf = new Map(cursors.map(row => [`${row.scheduleVersionId}:${row.bindingId}`, row]))

        for (const row of schedules) {
          const loopId = row.loopId

          if (loopId === null) continue
          const version = fromRow(row)
          const bindingId = version.id

          const due = enumerateScheduleCandidates({
            version,
            bindingId,
            from: cursorFromRow(cursorOf.get(`${version.id}:${bindingId}`)).lastEvaluatedAt ?? version.createdAt,
            to: input.now
          })

          if (due.length === 0) continue
          admitted += yield* db.transaction(tx =>
            Effect.gen(function* () {
              yield* tx.execute(
                sql`select pg_advisory_xact_lock(hashtextextended(${scheduleBindingLock(version.workspaceId, bindingId)}, 0))`
              )
              let admittedForSchedule = 0

              const [cursorRow] = yield* tx
                .select()
                .from(scheduleCursors)
                .where(and(eq(scheduleCursors.scheduleVersionId, version.id), eq(scheduleCursors.bindingId, bindingId)))
                .limit(1)

              const cursor = cursorFromRow(cursorRow)

              const candidates = enumerateScheduleCandidates({
                version,
                bindingId,
                from: cursor.lastEvaluatedAt ?? version.createdAt,
                to: input.now
              })

              const programActivity = yield* tx
                .select({ id: runs.id })
                .from(events)
                .innerJoin(eventLoopStarts, eq(eventLoopStarts.eventId, events.id))
                .innerJoin(runs, eq(runs.id, eventLoopStarts.runId))
                .where(
                  and(
                    eq(events.workspaceId, version.workspaceId),
                    eq(events.sourceKind, 'schedule'),
                    sql`${events.sourceJson}->>'scheduleId' = ${version.scheduleId}`,
                    sql`${events.sourceJson}->>'bindingId' = ${bindingId}`,
                    inArray(runs.status, ['pending', 'running', 'blocked'])
                  )
                )
                .limit(1)

              // A fire the admission gate queued counts as the Run it will start.
              const queuedFires =
                programActivity.length > 0
                  ? []
                  : yield* tx
                      .select({ id: events.id })
                      .from(events)
                      .innerJoin(eventDispatches, eq(eventDispatches.eventId, events.id))
                      .where(
                        and(
                          eq(events.workspaceId, version.workspaceId),
                          eq(events.sourceKind, 'schedule'),
                          sql`${events.sourceJson}->>'scheduleId' = ${version.scheduleId}`,
                          sql`${events.sourceJson}->>'bindingId' = ${bindingId}`,
                          isNotNull(eventDispatches.queuedAt),
                          isNull(eventDispatches.dispatchedAt)
                        )
                      )
                      .limit(1)

              const activeBindingRuns = new Set(programActivity.length + queuedFires.length > 0 ? [bindingId] : [])

              const result = yield* dispatcher.dispatch({
                version,
                bindingId,
                loopId,
                candidates,
                now: input.now,
                receivedAt: input.receivedAt,
                cursor,
                activeBindingRuns,
                advanceCursor: false
              })

              for (const decision of result.decisions) {
                if (!decision.shouldIngress) continue

                const ingress = scheduleIngressForDecision({
                  version,
                  candidate: decision,
                  disposition: decision.disposition,
                  loopId,
                  receivedAt: input.receivedAt
                })

                const admission = yield* eventService.ingest({
                  ingress,
                  authorization: {
                    workspaceId: version.workspaceId,
                    ...(version.teamId === undefined ? undefined : { teamId: version.teamId }),
                    trustedSource: true,
                    canWrite: true
                  }
                })

                admittedForSchedule += admission.starts.filter(start => 'runId' in start).length
              }

              yield* dispatcher.dispatch({
                version,
                bindingId,
                loopId,
                candidates,
                now: input.now,
                receivedAt: input.receivedAt,
                cursor,
                activeBindingRuns
              })

              return admittedForSchedule
            })
          )
        }

        const recorded = catalog === undefined ? 0 : yield* recordMeasures(catalog, latestScheduleVersions(rows), input)

        return { checked: schedules.length + recorded, admitted }
      })

    /** Records each catalog measure on its recording Schedule's fires that are due; how many Schedules it checked. */
    const recordMeasures = (
      catalog: CatalogMeasures['Service'],
      rows: readonly (typeof scheduleVersions.$inferSelect)[],
      input: ScheduleHostTickInput
    ) =>
      Effect.gen(function* () {
        const loopless = rows.filter(row => row.status === 'published' && row.loopId === null)

        const live =
          loopless.length === 0
            ? new Set<string | null>()
            : new Set(
                (yield* db
                  .select({ scheduleId: visionMeasures.recordScheduleId })
                  .from(visionMeasures)
                  .where(
                    inArray(
                      visionMeasures.recordScheduleId,
                      loopless.map(row => row.scheduleId)
                    )
                  )).map(row => row.scheduleId)
              )

        const measureSchedules = loopless.filter(row => live.has(row.scheduleId))

        for (const row of measureSchedules) {
          const version = fromRow(row)
          const bindingId = version.id

          yield* db
            .transaction(tx =>
              Effect.gen(function* () {
                yield* tx.execute(
                  sql`select pg_advisory_xact_lock(hashtextextended(${scheduleBindingLock(version.workspaceId, bindingId)}, 0))`
                )

                const [cursorRow] = yield* tx
                  .select()
                  .from(scheduleCursors)
                  .where(
                    and(eq(scheduleCursors.scheduleVersionId, version.id), eq(scheduleCursors.bindingId, bindingId))
                  )
                  .limit(1)

                const cursor = cursorFromRow(cursorRow)

                const candidates = enumerateScheduleCandidates({
                  version,
                  bindingId,
                  from: cursor.lastEvaluatedAt ?? version.createdAt,
                  to: input.now
                })

                if (candidates.length === 0) return

                const planned = { version, bindingId, candidates, now: input.now, receivedAt: input.receivedAt, cursor }
                const result = yield* dispatcher.dispatch({ ...planned, advanceCursor: false })

                yield* Effect.forEach(
                  result.decisions,
                  decision =>
                    !decision.shouldIngress || decision.scheduledAt === undefined
                      ? Effect.void
                      : catalog.recordScheduled({
                          scheduleId: version.scheduleId,
                          versionId: version.id,
                          fireKey: decision.fireKey,
                          at: toDate(decision.scheduledAt)
                        }),
                  { discard: true }
                )

                yield* dispatcher.dispatch(planned)
              })
            )
            .pipe(
              // One Schedule that cannot be read leaves the others to fire.
              Effect.catchCause(cause =>
                Effect.logError('A measure recording Schedule failed', { scheduleId: version.scheduleId }, cause)
              )
            )
        }

        return measureSchedules.length
      })

    return ScheduleHost.of({ tick, test })
  })
)
