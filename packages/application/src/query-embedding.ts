import { createId, EmbeddingWorkUnitPayload, MaxEmbedderDimensions, type ActorType } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import {
  embedders,
  members,
  runnerEmbedderReports,
  runnerReplicas,
  runners,
  runnerTeamGrants,
  runnerWorkspaceAttachments,
  teamMembers,
  teams,
  workUnits
} from '@kitman/db'
import { isTeamEmbeddingOptedOutIn } from '@kitman/db/embeddings'
import { readableTeam, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, exists, gte, isNotNull, isNull, lte, ne, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { KitmanDb, type KitmanDbValue } from './db'
import {
  cancelEmbeddingIn,
  enqueueQueryEmbeddingIn,
  QueryEmbeddingWaiters,
  type QueryEmbeddingSettlement,
  type QueryEmbeddingWaitersValue
} from './embedding-work-units'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import { takesWork } from './runner-eligibility'

/**
 * Request latency bound for waiting on a Runner to embed search text.
 * Decides only whether to fall back to words; never reads a similarity score.
 */
export const QueryEmbeddingWait = Duration.seconds(5)

/**
 * Fallback DB poll cadence while waiting for a query Work Unit to settle.
 * Single-process completions wake immediately via `QueryEmbeddingWaiters` before the first poll fires;
 * cross-replica completions and direct SQL cancellations (`optOutTeamEmbeddingIn`) wake within one interval.
 */
export const QueryEmbeddingPollInterval = Duration.millis(100)

const parseWorkUnitPayload = Schema.decodeUnknownOption(EmbeddingWorkUnitPayload)

export interface QueryEmbeddingActor {
  readonly actorType: ActorType
  readonly actorId: string
  readonly delegatedByUserId?: string | undefined
}

export type QueryEmbeddingScope = 'workspace' | { readonly teamId: string }

export type QueryEmbeddingFallbackReason = 'no_embedder' | 'opted_out' | 'no_runner' | 'timed_out'

export interface QueryEmbeddingInput {
  readonly actor: QueryEmbeddingActor
  readonly workspaceId: string
  readonly scope: QueryEmbeddingScope
  readonly text: string
}

export type QueryEmbeddingResult =
  | {
      readonly ok: true
      readonly vector: readonly number[]
      readonly embedderId: string
      readonly spaceKey: string
      readonly dimensions: number
      readonly unitId: string
    }
  | {
      readonly ok: false
      readonly reason: QueryEmbeddingFallbackReason
    }

export interface QueryEmbeddingValue {
  readonly embed: (input: QueryEmbeddingInput) => Effect.Effect<QueryEmbeddingResult, Error>
}

export class QueryEmbedding extends Context.Service<QueryEmbedding, QueryEmbeddingValue>()('QueryEmbedding') {}

export interface QueryEmbeddingWakeSignal {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly workUnitId: string
  readonly spaceKey: string
  readonly runnerIds: readonly string[]
}

export interface QueryEmbeddingWakeValue {
  /**
   * Optional explicit wake hook called after a query Work Unit commits.
   * On Postgres, the `work_units_work_signal` trigger already emits `kitman_work_signal_fanout`
   * to wake connected Runner RPC signal streams; this hook lets callers add targeted waking or test stubs.
   */
  readonly wake: (signal: QueryEmbeddingWakeSignal) => Effect.Effect<void>
}

export class QueryEmbeddingWake extends Context.Service<QueryEmbeddingWake, QueryEmbeddingWakeValue>()(
  'QueryEmbeddingWake'
) {}

/**
 * Returns IDs of online, accepting Runners in `workspaceId` with an available report for `spaceKey`
 * that are permitted to claim a query unit for `teamId` (`null` = Workspace scope).
 * Mirrors `RunnerService.claimEmbedding` and `embeddingTeamReachWhere` so we never enqueue or wait
 * when no online Runner can claim the query.
 */
export const eligibleQueryEmbeddingRunnersIn = (
  tx: Pick<Transaction, 'select' | 'selectDistinct'>,
  input: {
    readonly workspaceId: string
    readonly teamId: string | null
    readonly spaceKey: string
    readonly now: Date
  }
): Effect.Effect<readonly string[], Error> => {
  const teamReach =
    input.teamId === null
      ? and(eq(runners.scopeKind, 'workspace'), eq(runners.teamAccessMode, 'all'))
      : and(
          or(
            and(eq(runners.scopeKind, 'team'), eq(runners.scopeTeamId, input.teamId)),
            eq(runners.teamAccessMode, 'all'),
            and(
              eq(runners.teamAccessMode, 'selected'),
              exists(
                tx
                  .select({ teamId: runnerTeamGrants.teamId })
                  .from(runnerTeamGrants)
                  .where(
                    and(
                      eq(runnerTeamGrants.runnerId, runners.id),
                      eq(runnerTeamGrants.workspaceId, input.workspaceId),
                      eq(runnerTeamGrants.teamId, input.teamId)
                    )
                  )
              )
            )
          ),
          or(
            ne(runners.scopeKind, 'personal'),
            sql`NOT EXISTS (
              SELECT 1 FROM ${teams} AS query_team
              WHERE query_team.id = ${input.teamId}
                AND query_team.visibility = 'private'
                AND NOT EXISTS (
                  SELECT 1 FROM ${teamMembers} AS query_team_member
                  WHERE query_team_member.team_id = query_team.id
                    AND query_team_member.user_id = ${runners.ownerUserId}
                )
            )`
          )
        )

  return tx
    .selectDistinct({ runnerId: runners.id })
    .from(runners)
    .innerJoin(runnerReplicas, eq(runnerReplicas.runnerId, runners.id))
    .innerJoin(runnerEmbedderReports, eq(runnerEmbedderReports.replicaId, runnerReplicas.id))
    .where(
      and(
        eq(runners.workspaceId, input.workspaceId),
        isNull(runners.role),
        takesWork(input.now),
        eq(runnerEmbedderReports.workspaceId, input.workspaceId),
        eq(runnerEmbedderReports.spaceKey, input.spaceKey),
        eq(runnerEmbedderReports.status, 'available'),
        gte(runnerEmbedderReports.dimensions, 1),
        lte(runnerEmbedderReports.dimensions, MaxEmbedderDimensions),
        gte(runnerEmbedderReports.maxInputs, 1),
        teamReach
      )
    )
    .pipe(Effect.map(rows => rows.map(row => row.runnerId)))
}

const requireQueryEmbeddingReaderIn = (
  tx: Pick<Transaction, 'select'>,
  workspaceId: string,
  actor: QueryEmbeddingActor
): Effect.Effect<TeamReaderValue, Error> =>
  Effect.gen(function* () {
    if (actor.actorType === 'human' || actor.actorType === 'delegated_agent') {
      const userId = actor.actorType === 'human' ? actor.actorId : actor.delegatedByUserId

      if (userId === undefined || userId.length === 0) {
        return yield* new ApplicationError('forbidden', 'Workspace membership required')
      }

      const [membership] = yield* tx
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.organizationId, workspaceId), eq(members.userId, userId)))
        .limit(1)

      if (membership === undefined) {
        return yield* new ApplicationError('forbidden', 'Workspace membership required')
      }

      return { person: userId }
    }

    // Autonomous agent: must be a provisioned active Runner belonging to (or attached to) this Workspace.
    const [runner] = yield* tx
      .select({
        id: runners.id,
        workspaceId: runners.workspaceId,
        scopeKind: runners.scopeKind,
        ownerUserId: runners.ownerUserId
      })
      .from(runners)
      .where(
        and(
          eq(runners.agentIdentityId, actor.actorId),
          isNotNull(runners.credentialProvisionedAt),
          eq(runners.status, 'active')
        )
      )
      .limit(1)

    if (runner === undefined) {
      return yield* new ApplicationError('forbidden', 'Workspace membership required')
    }

    if (runner.workspaceId !== workspaceId) {
      if (runner.scopeKind !== 'personal' || runner.ownerUserId === null) {
        return yield* new ApplicationError('forbidden', 'Workspace membership required')
      }

      const [attachment] = yield* tx
        .select({ runnerId: runnerWorkspaceAttachments.runnerId })
        .from(runnerWorkspaceAttachments)
        .where(
          and(
            eq(runnerWorkspaceAttachments.runnerId, runner.id),
            eq(runnerWorkspaceAttachments.workspaceId, workspaceId)
          )
        )
        .limit(1)

      if (attachment === undefined) {
        return yield* new ApplicationError('forbidden', 'Workspace membership required')
      }
    }

    if (runner.scopeKind === 'personal') {
      if (runner.ownerUserId === null) {
        return yield* new ApplicationError('forbidden', 'Workspace membership required')
      }

      const [ownerMembership] = yield* tx
        .select({ id: members.id })
        .from(members)
        .where(and(eq(members.organizationId, workspaceId), eq(members.userId, runner.ownerUserId)))
        .limit(1)

      if (ownerMembership === undefined) {
        return yield* new ApplicationError('forbidden', 'Workspace membership required')
      }

      return { person: runner.ownerUserId }
    }

    return { person: undefined, runner: runner.id }
  })

export interface MakeQueryEmbeddingOptions {
  readonly db: KitmanDbValue
  readonly waiters: QueryEmbeddingWaitersValue
  readonly wake?: QueryEmbeddingWakeValue | undefined
  readonly wait?: Duration.Input | undefined
  readonly pollInterval?: Duration.Input | undefined
}

export const makeQueryEmbedding = (options: MakeQueryEmbeddingOptions): QueryEmbeddingValue => {
  const waitDuration = Duration.fromInputUnsafe(options.wait ?? QueryEmbeddingWait)
  const pollInterval = Duration.fromInputUnsafe(options.pollInterval ?? QueryEmbeddingPollInterval)

  return {
    embed: input =>
      Effect.suspend(() => {
        const teamId = input.scope === 'workspace' ? null : input.scope.teamId
        const unitId = createId()
        let enqueued = false
        let settled = false

        const cancelUnit = () =>
          Effect.flatMap(currentDate, cancelNow =>
            options.db.transaction(tx => cancelEmbeddingIn(tx, unitId, cancelNow))
          )

        const clearQueryResultVector = () =>
          Effect.ignore(
            options.db
              .update(workUnits)
              .set({ payloadJson: sql`${workUnits.payloadJson} - 'resultVector'` })
              .where(and(eq(workUnits.id, unitId), sql`${workUnits.payloadJson} ? 'resultVector'`))
          )

        const readSettledUnit = (): Effect.Effect<Option.Option<QueryEmbeddingSettlement>, Error> =>
          Effect.gen(function* () {
            const [row] = yield* options.db
              .select({
                status: workUnits.status,
                payloadJson: workUnits.payloadJson
              })
              .from(workUnits)
              .where(eq(workUnits.id, unitId))
              .limit(1)

            if (row === undefined) {
              return Option.some<QueryEmbeddingSettlement>({ status: 'failed', reason: 'missing' })
            }

            if (row.status === 'active') {
              return Option.none()
            }

            if (row.status === 'canceled') {
              return Option.some<QueryEmbeddingSettlement>({ status: 'canceled' })
            }

            if (row.status === 'completed') {
              const payload = parseWorkUnitPayload(row.payloadJson)

              if (
                Option.isSome(payload) &&
                payload.value.purpose === 'query' &&
                payload.value.resultVector !== undefined
              ) {
                yield* clearQueryResultVector()

                return Option.some<QueryEmbeddingSettlement>({
                  status: 'completed',
                  vector: payload.value.resultVector
                })
              }

              return Option.some<QueryEmbeddingSettlement>({ status: 'failed', reason: 'missing_vector' })
            }

            return Option.some<QueryEmbeddingSettlement>({ status: 'failed', reason: row.status })
          })

        const pollUntilSettled: Effect.Effect<QueryEmbeddingSettlement, Error> = Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(pollInterval)
            const polled = yield* readSettledUnit()

            if (Option.isSome(polled)) return polled.value
          }
        })

        return Effect.acquireUseRelease(
          options.waiters.register(unitId),
          deferred =>
            Effect.gen(function* () {
              const now = yield* currentDate

              const prepared = yield* options.db.transaction(tx =>
                Effect.gen(function* () {
                  // Fail closed on Workspace membership before inspecting Teams, embedders, or Runners.
                  const teamReader = yield* requireQueryEmbeddingReaderIn(tx, input.workspaceId, input.actor)

                  // Global lock ordering: teams -> embedders -> work_units (KIT-876).
                  if (teamId !== null) {
                    // Lock FOR SHARE first so Postgres EPQ refreshes visibility and embedding_opted_out
                    // if a concurrent visibility flip or opt-out holds FOR UPDATE.
                    const [team] = yield* tx
                      .select({
                        id: teams.id,
                        visibility: teams.visibility,
                        embeddingOptedOut: teams.embeddingOptedOut
                      })
                      .from(teams)
                      .where(and(eq(teams.id, teamId), eq(teams.organizationId, input.workspaceId)))
                      .for('share')
                      .limit(1)

                    if (team === undefined) {
                      return yield* new ApplicationNotFoundError('Team not found')
                    }

                    if (team.visibility === 'private') {
                      // Separate statement so READ COMMITTED gets a fresh snapshot after acquiring FOR SHARE.
                      const [readable] = yield* tx
                        .select({ id: teams.id })
                        .from(teams)
                        .where(and(eq(teams.id, team.id), readableTeam(teams.id, teamReader)))
                        .limit(1)

                      if (readable === undefined) {
                        return yield* new ApplicationNotFoundError('Team not found')
                      }
                    }

                    if (team.visibility === 'private' && team.embeddingOptedOut) {
                      return { kind: 'fallback' as const, reason: 'opted_out' as const }
                    }
                  }

                  const [activeEmbedder] = yield* tx
                    .select({
                      id: embedders.id,
                      spaceKey: embedders.spaceKey,
                      dimensions: embedders.dimensions
                    })
                    .from(embedders)
                    .where(and(eq(embedders.workspaceId, input.workspaceId), eq(embedders.state, 'active')))
                    .orderBy(asc(embedders.id))
                    .for('share')
                    .limit(1)

                  if (activeEmbedder === undefined) {
                    return { kind: 'fallback' as const, reason: 'no_embedder' as const }
                  }

                  const runnerIds = yield* eligibleQueryEmbeddingRunnersIn(tx, {
                    workspaceId: input.workspaceId,
                    teamId,
                    spaceKey: activeEmbedder.spaceKey,
                    now
                  })

                  if (runnerIds.length === 0) {
                    return { kind: 'fallback' as const, reason: 'no_runner' as const }
                  }

                  yield* enqueueQueryEmbeddingIn(tx, {
                    id: unitId,
                    workspaceId: input.workspaceId,
                    teamId,
                    embedderId: activeEmbedder.id,
                    spaceKey: activeEmbedder.spaceKey,
                    query: input.text,
                    now
                  })

                  return {
                    kind: 'enqueued' as const,
                    embedder: activeEmbedder,
                    runnerIds
                  }
                })
              )

              if (prepared.kind === 'fallback') {
                return { ok: false as const, reason: prepared.reason }
              }

              enqueued = true

              const finishSettlement = (
                settlement: QueryEmbeddingSettlement
              ): Effect.Effect<QueryEmbeddingResult, Error> =>
                Effect.gen(function* () {
                  if (settlement.status === 'completed') {
                    yield* clearQueryResultVector()

                    if (teamId !== null && (yield* isTeamEmbeddingOptedOutIn(options.db, input.workspaceId, teamId))) {
                      return { ok: false as const, reason: 'opted_out' as const }
                    }

                    return {
                      ok: true as const,
                      vector: settlement.vector,
                      embedderId: prepared.embedder.id,
                      spaceKey: prepared.embedder.spaceKey,
                      dimensions: prepared.embedder.dimensions,
                      unitId
                    }
                  }

                  if (settlement.status === 'canceled') {
                    if (teamId !== null && (yield* isTeamEmbeddingOptedOutIn(options.db, input.workspaceId, teamId))) {
                      return { ok: false as const, reason: 'opted_out' as const }
                    }

                    return { ok: false as const, reason: 'timed_out' as const }
                  }

                  return { ok: false as const, reason: 'no_runner' as const }
                })

              if (options.wake !== undefined) {
                yield* options.wake.wake({
                  workspaceId: input.workspaceId,
                  teamId,
                  workUnitId: unitId,
                  spaceKey: prepared.embedder.spaceKey,
                  runnerIds: prepared.runnerIds
                })
              }

              const waited = yield* Effect.timeoutOption(
                Effect.raceFirst(Deferred.await(deferred), pollUntilSettled),
                waitDuration
              )

              if (Option.isNone(waited)) {
                const canceled = yield* cancelUnit()
                settled = true

                if (canceled) return { ok: false as const, reason: 'timed_out' as const }

                // Unit settled between timeout firing and cancel taking the row lock.
                // Check any already-resolved local waiter first, then read the terminal DB row immediately.
                const local = yield* Deferred.poll(deferred)
                const settledRow = Option.isSome(local) ? Option.some(yield* local.value) : yield* readSettledUnit()

                if (Option.isSome(settledRow)) {
                  return yield* finishSettlement(settledRow.value)
                }

                if (teamId !== null && (yield* isTeamEmbeddingOptedOutIn(options.db, input.workspaceId, teamId))) {
                  return { ok: false as const, reason: 'opted_out' as const }
                }

                return { ok: false as const, reason: 'timed_out' as const }
              }

              settled = true

              return yield* finishSettlement(waited.value)
            }),
          () =>
            Effect.gen(function* () {
              yield* options.waiters.unregister(unitId)

              if (enqueued && !settled) {
                yield* Effect.ignore(cancelUnit())
              }
            })
        )
      })
  }
}

export const QueryEmbeddingLive: Layer.Layer<QueryEmbedding, never, KitmanDb | QueryEmbeddingWaiters> = Layer.effect(
  QueryEmbedding,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const waiters = yield* QueryEmbeddingWaiters
    const wake = Option.getOrUndefined(yield* Effect.serviceOption(QueryEmbeddingWake))

    return QueryEmbedding.of(makeQueryEmbedding({ db, waiters, wake }))
  })
)
