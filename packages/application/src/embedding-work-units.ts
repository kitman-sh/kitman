import {
  createId,
  EmbeddingWorkUnitPayload,
  type EmbeddingClaimResult,
  type EmbeddingClaimSource,
  type EmbeddingClaimUnit,
  type EmbeddingCompleteInput,
  type EmbeddingCompleteResult,
  type EmbeddingIndexPayloadSource,
  type EmbeddingQueryPayload,
  type EmbeddingSliceMeta,
  type EmbeddingSliceText
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import {
  contextEmbeddings,
  embedders,
  embeddingSources,
  embeddingTurns,
  embeddingUsage,
  members,
  runners,
  runnerWorkspaceAttachments,
  teams,
  workUnits
} from '@kitman/db'
import { lockTeamForEmbeddingIn, retargetEmbeddingSourceIn, teamAllowsEmbedding } from '@kitman/db/embeddings'
import { and, asc, eq, inArray, isNotNull, isNull, lte, ne, not, or, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { KitmanDb, type KitmanDbValue } from './db'
import { formatHalfvec } from './embedder-index'
import { deleteSourceIn, replaceSlicesIn } from './embedding-store'
import { ApplicationError } from './errors'
import { leaseExpiry, nextFencingToken } from './lease'
import type { Transaction } from './program-journal'
import { noLease, reachesEveryTeam, type TeamReach } from './program-run/shared'
import { embeddingHolderServes, ownerReadsTeam, takesAnyWork, teamReadableBy } from './runner-eligibility'

export { isTeamEmbeddingOptedOutIn, teamAllowsEmbedding } from '@kitman/db/embeddings'

export interface EmbeddingSourceParent {
  readonly parentType: string
  readonly parentId: string
}

export type EmbeddingSourceReadResult =
  | {
      readonly status: 'found'
      readonly effectiveTeamId: string | null
      readonly eligible: boolean
      readonly slices: readonly EmbeddingSliceText[]
      readonly parent: EmbeddingSourceParent
      readonly slicerVersion?: string | undefined
      readonly contentHash?: string | undefined
    }
  | { readonly status: 'missing' }

export interface EmbeddingSourceEnumeratePage {
  readonly ids: readonly string[]
  readonly nextAfter?: string | undefined
}

export interface EmbeddingSourceKindHandler {
  readonly kind: string
  readonly read: (tx: Transaction, sourceId: string) => Effect.Effect<EmbeddingSourceReadResult, Error>
  readonly enumerate?: (
    tx: Transaction,
    workspaceId: string,
    after?: string
  ) => Effect.Effect<EmbeddingSourceEnumeratePage, Error>
}

export interface EmbeddingSourceRegistryValue {
  readonly get: (kind: string) => EmbeddingSourceKindHandler | undefined
  readonly kinds: () => readonly string[]
}

export class EmbeddingSourceRegistry extends Context.Service<EmbeddingSourceRegistry, EmbeddingSourceRegistryValue>()(
  'EmbeddingSourceRegistry'
) {}

export const makeEmbeddingSourceRegistry = (
  handlers: readonly EmbeddingSourceKindHandler[]
): EmbeddingSourceRegistryValue => {
  const map = new Map<string, EmbeddingSourceKindHandler>()

  for (const handler of handlers) {
    if (map.has(handler.kind)) throw new Error(`Duplicate embedding source kind registered: ${handler.kind}`)

    map.set(handler.kind, handler)
  }

  return {
    get: kind => map.get(kind),
    kinds: () => [...map.keys()]
  }
}

export const emptyEmbeddingSourceRegistry: EmbeddingSourceRegistryValue = {
  get: () => undefined,
  kinds: () => []
}

export const EmbeddingSourceRegistryLive = (
  handlers: readonly EmbeddingSourceKindHandler[] = []
): Layer.Layer<EmbeddingSourceRegistry> => Layer.succeed(EmbeddingSourceRegistry, makeEmbeddingSourceRegistry(handlers))

export interface EmbeddingClaimReach extends TeamReach {
  readonly runnerId: string
  readonly runnerReplicaId: string
  readonly spaceKeys: readonly string[]
  readonly maxInputs: number
  readonly personalOwnerUserId?: string | undefined
  /**
   * Workspaces eligible for fair `embedding_turns` selection; defaults to `[workspaceId]`.
   * Cross-workspace entries (different from `workspaceId`) are filtered to Workspaces where this personal Runner has
   * an active attachment and its owner is still a member.
   */
  readonly workspaceIds?: readonly string[] | undefined
  readonly leaseDurationSeconds?: number | undefined
  readonly now?: Date | undefined
}

export interface EmbeddingCompleteRequest extends EmbeddingCompleteInput {
  readonly runnerId?: string | undefined
  readonly now?: Date | undefined
}

export interface EnqueueQueryEmbeddingInput {
  readonly id?: string | undefined
  readonly workspaceId: string
  readonly teamId: string | null
  readonly embedderId: string
  readonly spaceKey: string
  readonly query: string
  readonly now?: Date | undefined
}

export type QueryEmbeddingSettlement =
  | { readonly status: 'completed'; readonly vector: readonly number[] }
  | { readonly status: 'failed'; readonly reason: string }
  | { readonly status: 'canceled' }

export interface QueryEmbeddingWaitersValue {
  /** Registers a waiter for `unitId` before the enqueue transaction commits. */
  readonly register: (unitId: string) => Effect.Effect<Deferred.Deferred<QueryEmbeddingSettlement>>
  /** Resolves a waiting `unitId` after settlement commits; no-op when nobody is waiting. */
  readonly resolve: (unitId: string, settlement: QueryEmbeddingSettlement) => Effect.Effect<void>
  /** Removes a waiter on completion, timeout, cancellation, or rollback. */
  readonly unregister: (unitId: string) => Effect.Effect<void>
}

export class QueryEmbeddingWaiters extends Context.Service<QueryEmbeddingWaiters, QueryEmbeddingWaitersValue>()(
  'QueryEmbeddingWaiters'
) {}

export const makeQueryEmbeddingWaiters = (): QueryEmbeddingWaitersValue => {
  const waiters = new Map<string, Deferred.Deferred<QueryEmbeddingSettlement>>()

  return {
    register: unitId =>
      Effect.sync(() => {
        const deferred = Deferred.makeUnsafe<QueryEmbeddingSettlement>()
        waiters.set(unitId, deferred)

        return deferred
      }),
    resolve: (unitId, settlement) =>
      Effect.sync(() => {
        const deferred = waiters.get(unitId)

        if (deferred === undefined) return
        waiters.delete(unitId)
        Deferred.doneUnsafe(deferred, Exit.succeed(settlement))
      }),
    unregister: unitId =>
      Effect.sync(() => {
        waiters.delete(unitId)
      })
  }
}

export const QueryEmbeddingWaitersLive: Layer.Layer<QueryEmbeddingWaiters> = Layer.sync(
  QueryEmbeddingWaiters,
  makeQueryEmbeddingWaiters
)

export interface EmbeddingWorkUnitsStoreValue {
  readonly claimEmbedding: (input: EmbeddingClaimReach) => Effect.Effect<EmbeddingClaimResult, Error>
  readonly completeEmbedding: (input: EmbeddingCompleteRequest) => Effect.Effect<EmbeddingCompleteResult, Error>
  readonly cancelEmbedding: (unitId: string, now?: Date) => Effect.Effect<boolean, Error>
  readonly enqueueQueryEmbedding: (input: EnqueueQueryEmbeddingInput) => Effect.Effect<string, Error>
}

export class EmbeddingWorkUnitsStore extends Context.Service<EmbeddingWorkUnitsStore, EmbeddingWorkUnitsStoreValue>()(
  'EmbeddingWorkUnitsStore'
) {}

const defaultSlicerVersion = '1'

const parsePayload = Schema.decodeUnknownOption(EmbeddingWorkUnitPayload)

const sourceKey = (sourceType: string, sourceId: string) => `${sourceType}\0${sourceId}`

const candidateKey = (embedderId: string, sourceType: string, sourceId: string) =>
  `${embedderId}\0${sourceType}\0${sourceId}`

const candidateWorkspacesOf = (input: EmbeddingClaimReach): readonly string[] => [
  ...new Set(
    input.workspaceIds !== undefined && input.workspaceIds.length > 0 ? input.workspaceIds : [input.workspaceId]
  )
]

/**
 * Same `TeamReach` rule a Run Work Unit with `team_id` uses, adapted for run-independent embedding rows:
 * - Workspace-owned (`team_id IS NULL`): served only when `wholeWorkspace === true` (no Run requester exists).
 * - Team-owned (`team_id IS NOT NULL`): served when in the Runner's served Teams (and readable by a personal Runner's owner).
 */
const embeddingTeamReachWhere = (
  workspaceIdCol: typeof workUnits.workspaceId | typeof embeddingSources.workspaceId,
  teamIdCol: typeof workUnits.teamId | typeof embeddingSources.ownerTeamId,
  input: EmbeddingClaimReach
): SQL => {
  const teamMatch = reachesEveryTeam(input)
    ? sql`${teamIdCol} = ANY(ARRAY(SELECT ${teams.id} FROM ${teams} WHERE ${teams.organizationId} = ${workspaceIdCol}))`
    : input.teamIds.length === 0
      ? sql`false`
      : inArray(teamIdCol, [...input.teamIds])

  const teamPart =
    input.personalOwnerUserId === undefined
      ? teamMatch
      : (and(teamMatch, teamReadableBy(teamIdCol, input.personalOwnerUserId)) ?? sql`false`)

  const workspacePart = input.wholeWorkspace === true ? isNull(teamIdCol) : sql`false`

  return and(takesAnyWork(input.runnerId), or(teamPart, workspacePart)) ?? sql`false`
}

/** Checks freshly read `effectiveTeamId` against the same `TeamReach` rule used to route claims. */
const runnerMayServeEmbeddingTeam = (
  tx: Transaction,
  workspaceId: string,
  effectiveTeamId: string | null,
  input: EmbeddingClaimReach
): Effect.Effect<boolean, Error> => {
  if (effectiveTeamId === null) return Effect.succeed(input.wholeWorkspace === true)

  return Effect.gen(function* () {
    const [team] = yield* tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.id, effectiveTeamId), eq(teams.organizationId, workspaceId)))
      .limit(1)

    if (team === undefined) return false

    if (!reachesEveryTeam(input) && !input.teamIds.includes(effectiveTeamId)) return false

    if (input.personalOwnerUserId !== undefined)
      return yield* ownerReadsTeam(tx, effectiveTeamId, input.personalOwnerUserId)

    return true
  })
}

const recordEmbeddingTurnIn = (tx: Transaction, workspaceId: string, now: Date) =>
  tx
    .insert(embeddingTurns)
    .values({ workspaceId, lastClaimedAt: now })
    .onConflictDoUpdate({
      target: embeddingTurns.workspaceId,
      set: { lastClaimedAt: now }
    })

const clearedQueryPayload = (payload: EmbeddingQueryPayload): EmbeddingQueryPayload => ({
  purpose: 'query',
  embedderId: payload.embedderId,
  spaceKey: payload.spaceKey
})

const claimQueryUnitIn = (
  tx: Transaction,
  input: EmbeddingClaimReach,
  workspaces: readonly string[],
  now: Date
): Effect.Effect<EmbeddingClaimUnit | undefined, Error> =>
  Effect.gen(function* () {
    const rows = yield* tx
      .select({ unit: workUnits, dimensions: embedders.dimensions })
      .from(workUnits)
      .innerJoin(embedders, sql`${embedders.id} = ${workUnits.payloadJson}->>'embedderId'`)
      .where(
        and(
          sql`${workUnits.kind} = 'embedding'`,
          sql`${workUnits.status} = 'active'`,
          isNull(workUnits.leaseId),
          sql`${workUnits.payloadJson}->>'purpose' = 'query'`,
          inArray(sql`${workUnits.payloadJson}->>'spaceKey'`, [...input.spaceKeys]),
          inArray(workUnits.workspaceId, [...workspaces]),
          eq(embedders.state, 'active'),
          embeddingTeamReachWhere(workUnits.workspaceId, workUnits.teamId, input),
          teamAllowsEmbedding(workUnits.teamId)
        )
      )
      .orderBy(asc(workUnits.createdAt), asc(workUnits.id))
      .for('update', { of: workUnits, skipLocked: true })
      .limit(1)

    const match = rows[0]

    if (match === undefined) return undefined

    const teamState = yield* lockTeamForEmbeddingIn(tx, match.unit.workspaceId, match.unit.teamId)

    if (teamState !== 'allowed') return undefined

    const payloadOpt = parsePayload(match.unit.payloadJson)

    if (Option.isNone(payloadOpt) || payloadOpt.value.purpose !== 'query') return undefined
    const payload = payloadOpt.value

    if (payload.query === undefined) return undefined

    const leaseId = createId()

    const fencingToken = yield* nextFencingToken({
      leaseOwnerId: match.unit.leaseOwnerId,
      leaseRunnerReplicaId: match.unit.leaseRunnerReplicaId,
      leaseId: match.unit.leaseId,
      fencingToken: match.unit.fencingToken,
      capacitySlot: match.unit.capacitySlot
    })

    const leaseExpiresAt = leaseExpiry(now, input.leaseDurationSeconds)

    const [leased] = yield* tx
      .update(workUnits)
      .set({
        leaseOwnerId: input.runnerId,
        leaseRunnerReplicaId: input.runnerReplicaId,
        leaseId,
        fencingToken,
        capacitySlot: null,
        leaseExpiresAt,
        lastHeartbeatAt: now,
        claimIdempotencyKey: null,
        leaseAttempt: match.unit.leaseAttempt + 1,
        updatedAt: now
      })
      .where(eq(workUnits.id, match.unit.id))
      .returning()

    if (leased === undefined) return undefined

    yield* recordEmbeddingTurnIn(tx, match.unit.workspaceId, now)

    return {
      id: leased.id,
      workspaceId: leased.workspaceId,
      teamId: leased.teamId,
      embedderId: payload.embedderId,
      spaceKey: payload.spaceKey,
      dimensions: match.dimensions,
      purpose: 'query',
      fencingToken,
      leaseId,
      leaseExpiresAt: leaseExpiresAt.toISOString(),
      query: payload.query
    }
  })

interface AcceptedSource {
  readonly source: typeof embeddingSources.$inferSelect
  readonly slices: readonly EmbeddingSliceText[]
  readonly slicerVersion: string
  readonly contentHash?: string | undefined
}

const authorizedWorkspacesOf = (
  tx: Transaction,
  input: EmbeddingClaimReach
): Effect.Effect<readonly string[], Error> => {
  const requested = candidateWorkspacesOf(input)
  const crossWorkspaces = requested.filter(workspaceId => workspaceId !== input.workspaceId)

  if (crossWorkspaces.length === 0) return Effect.succeed(requested)

  return Effect.gen(function* () {
    const attached = yield* tx
      .select({ workspaceId: runnerWorkspaceAttachments.workspaceId })
      .from(runnerWorkspaceAttachments)
      .innerJoin(runners, eq(runners.id, runnerWorkspaceAttachments.runnerId))
      .innerJoin(
        members,
        and(eq(members.organizationId, runnerWorkspaceAttachments.workspaceId), eq(members.userId, runners.ownerUserId))
      )
      .where(
        and(
          eq(runners.id, input.runnerId),
          eq(runners.scopeKind, 'personal'),
          inArray(runnerWorkspaceAttachments.workspaceId, [...crossWorkspaces])
        )
      )

    const allowed = new Set(attached.map(row => row.workspaceId))

    return requested.filter(workspaceId => workspaceId === input.workspaceId || allowed.has(workspaceId))
  })
}

const sameTeam = (a: string | null, b: string | null) => a === b

const claimWorkspaceIndexIn = (
  tx: Transaction,
  workspaceId: string,
  input: EmbeddingClaimReach,
  registry: EmbeddingSourceRegistryValue,
  now: Date
): Effect.Effect<EmbeddingClaimUnit | undefined, Error> =>
  Effect.gen(function* () {
    const pageSize = Math.max(input.maxInputs * 4, 64)
    const visited = new Set<string>()

    let cursor:
      | {
          readonly enqueuedAtText: string
          readonly sourceType: string
          readonly sourceId: string
          readonly embedderId: string
        }
      | undefined

    for (;;) {
      const queuedRows = yield* tx
        .select({
          source: embeddingSources,
          enqueuedAtText: sql<string>`${embeddingSources.enqueuedAt}::text`,
          spaceKey: embedders.spaceKey,
          dimensions: embedders.dimensions
        })
        .from(embeddingSources)
        .innerJoin(embedders, eq(embedders.id, embeddingSources.embedderId))
        .where(
          and(
            eq(embeddingSources.workspaceId, workspaceId),
            inArray(embeddingSources.status, ['pending', 'stale']),
            isNull(embeddingSources.leaseWorkUnitId),
            ne(embedders.state, 'retired'),
            inArray(embedders.spaceKey, [...input.spaceKeys]),
            embeddingTeamReachWhere(embeddingSources.workspaceId, embeddingSources.ownerTeamId, input),
            teamAllowsEmbedding(embeddingSources.ownerTeamId),
            cursor === undefined
              ? undefined
              : sql`(${embeddingSources.enqueuedAt}, ${embeddingSources.sourceType}, ${embeddingSources.sourceId}, ${embeddingSources.embedderId}) > (${cursor.enqueuedAtText}::timestamp, ${cursor.sourceType}, ${cursor.sourceId}, ${cursor.embedderId})`
          )
        )
        .orderBy(
          asc(embeddingSources.enqueuedAt),
          asc(embeddingSources.sourceType),
          asc(embeddingSources.sourceId),
          asc(embeddingSources.embedderId)
        )
        .for('update', { of: embeddingSources, skipLocked: true })
        .limit(pageSize)

      if (queuedRows.length === 0) return undefined

      for (;;) {
        const seed = queuedRows.find(
          row => !visited.has(candidateKey(row.source.embedderId, row.source.sourceType, row.source.sourceId))
        )

        if (seed === undefined) break

        const unitTeamId = seed.source.ownerTeamId
        const embedderId = seed.source.embedderId
        const spaceKey = seed.spaceKey
        const dimensions = seed.dimensions

        const sameBatch = queuedRows.filter(
          row =>
            row.source.embedderId === embedderId &&
            sameTeam(row.source.ownerTeamId, unitTeamId) &&
            !visited.has(candidateKey(row.source.embedderId, row.source.sourceType, row.source.sourceId))
        )

        const accepted: AcceptedSource[] = []
        let usedSlices = 0

        for (const candidate of sameBatch) {
          const key = candidateKey(candidate.source.embedderId, candidate.source.sourceType, candidate.source.sourceId)

          visited.add(key)

          const handler = registry.get(candidate.source.sourceType)

          if (handler === undefined) continue

          const readResult = yield* handler.read(tx, candidate.source.sourceId)

          if (readResult.status === 'missing' || !readResult.eligible) {
            yield* deleteSourceIn(
              tx,
              {
                workspaceId: candidate.source.workspaceId,
                sourceType: candidate.source.sourceType,
                sourceId: candidate.source.sourceId
              },
              candidate.source.embedderId
            )
            continue
          }

          // Self-heal owner_team_id drift (e.g. a concurrent parent move and enqueue under READ COMMITTED).
          // Uses non-blocking FOR SHARE SKIP LOCKED on the target Team to preserve deadlock freedom while holding embedding_sources.
          if (!sameTeam(readResult.effectiveTeamId, candidate.source.ownerTeamId)) {
            const targetTeamState = yield* lockTeamForEmbeddingIn(tx, workspaceId, readResult.effectiveTeamId)

            if (targetTeamState === 'locked') continue

            if (targetTeamState === 'missing' || targetTeamState === 'opted_out') {
              yield* deleteSourceIn(
                tx,
                {
                  workspaceId: candidate.source.workspaceId,
                  sourceType: candidate.source.sourceType,
                  sourceId: candidate.source.sourceId
                },
                candidate.source.embedderId
              )
              continue
            }

            yield* retargetEmbeddingSourceIn(
              tx,
              {
                workspaceId: candidate.source.workspaceId,
                sourceType: candidate.source.sourceType,
                sourceId: candidate.source.sourceId
              },
              readResult.effectiveTeamId,
              candidate.source.embedderId,
              now,
              { targetTeamOptedOut: false }
            )
            continue
          }

          // Re-check Private Team opt-out with a non-blocking FOR SHARE SKIP LOCKED lock (deadlock-free).
          const teamState = yield* lockTeamForEmbeddingIn(tx, workspaceId, readResult.effectiveTeamId)

          if (teamState === 'missing') {
            yield* deleteSourceIn(
              tx,
              {
                workspaceId: candidate.source.workspaceId,
                sourceType: candidate.source.sourceType,
                sourceId: candidate.source.sourceId
              },
              candidate.source.embedderId
            )
            continue
          }

          if (teamState !== 'allowed') continue

          // Hard invariant: never mix two Teams, nor a Team with Workspace-owned sources.
          if (
            !sameTeam(readResult.effectiveTeamId, unitTeamId) ||
            !(yield* runnerMayServeEmbeddingTeam(tx, workspaceId, readResult.effectiveTeamId, input))
          ) {
            continue
          }

          if (
            candidate.source.status === 'stale' &&
            readResult.contentHash !== undefined &&
            candidate.source.contentHash !== null &&
            candidate.source.contentHash === readResult.contentHash
          ) {
            yield* tx
              .update(embeddingSources)
              .set({ status: 'active', error: null, leaseWorkUnitId: null })
              .where(
                and(
                  eq(embeddingSources.embedderId, candidate.source.embedderId),
                  eq(embeddingSources.sourceType, candidate.source.sourceType),
                  eq(embeddingSources.sourceId, candidate.source.sourceId),
                  eq(embeddingSources.generation, candidate.source.generation)
                )
              )
            continue
          }

          const sliceCount = readResult.slices.length

          if (sliceCount === 0) continue

          if (accepted.length > 0 && usedSlices + sliceCount > input.maxInputs) {
            break
          }

          accepted.push({
            source: candidate.source,
            slices: readResult.slices,
            slicerVersion: readResult.slicerVersion ?? defaultSlicerVersion,
            contentHash: readResult.contentHash
          })
          usedSlices += sliceCount

          // An oversized source goes alone; stop once maxInputs is reached or exceeded.
          if (usedSlices >= input.maxInputs) break
        }

        if (accepted.length === 0) continue

        const unitId = createId()
        const leaseId = createId()

        const fencingToken = yield* nextFencingToken({
          leaseOwnerId: null,
          leaseRunnerReplicaId: null,
          leaseId: null,
          fencingToken: null,
          capacitySlot: null
        })

        const leaseExpiresAt = leaseExpiry(now, input.leaseDurationSeconds)

        const payloadSources: EmbeddingIndexPayloadSource[] = accepted.map(item => ({
          sourceType: item.source.sourceType,
          sourceId: item.source.sourceId,
          generation: item.source.generation.toString(),
          slicerVersion: item.slicerVersion,
          ...(item.contentHash === undefined ? undefined : { contentHash: item.contentHash }),
          slices: item.slices.map<EmbeddingSliceMeta>(slice => ({
            sliceKind: slice.sliceKind,
            sliceId: slice.sliceId,
            contentHash: slice.contentHash
          }))
        }))

        yield* tx.insert(workUnits).values({
          id: unitId,
          workspaceId,
          teamId: unitTeamId,
          runId: null,
          kind: 'embedding',
          resourceClass: 'io',
          status: 'active',
          payloadJson: {
            purpose: 'index',
            embedderId,
            spaceKey,
            sources: payloadSources
          },
          leaseOwnerId: input.runnerId,
          leaseRunnerReplicaId: input.runnerReplicaId,
          leaseId,
          fencingToken,
          capacitySlot: null,
          leaseExpiresAt,
          lastHeartbeatAt: now,
          claimIdempotencyKey: null,
          leaseAttempt: 1,
          createdAt: now,
          updatedAt: now
        })

        if (accepted.length > 0)
          yield* tx
            .update(embeddingSources)
            .set({ leaseWorkUnitId: unitId })
            .where(
              and(
                isNull(embeddingSources.leaseWorkUnitId),
                or(
                  ...accepted.map(item =>
                    and(
                      eq(embeddingSources.embedderId, item.source.embedderId),
                      eq(embeddingSources.sourceType, item.source.sourceType),
                      eq(embeddingSources.sourceId, item.source.sourceId),
                      eq(embeddingSources.generation, item.source.generation)
                    )
                  )
                )
              )
            )

        yield* recordEmbeddingTurnIn(tx, workspaceId, now)

        const sources: EmbeddingClaimSource[] = accepted.map(item => ({
          sourceType: item.source.sourceType,
          sourceId: item.source.sourceId,
          generation: item.source.generation.toString(),
          slices: item.slices
        }))

        return {
          id: unitId,
          workspaceId,
          teamId: unitTeamId,
          embedderId,
          spaceKey,
          dimensions,
          purpose: 'index',
          fencingToken,
          leaseId,
          leaseExpiresAt: leaseExpiresAt.toISOString(),
          sources
        }
      }

      if (queuedRows.length < pageSize) return undefined

      const last = queuedRows[queuedRows.length - 1]

      if (last === undefined) return undefined

      cursor = {
        enqueuedAtText: last.enqueuedAtText,
        sourceType: last.source.sourceType,
        sourceId: last.source.sourceId,
        embedderId: last.source.embedderId
      }
    }
  })

/** Claims the next eligible embedding Work Unit (query-first, then fair Workspace index work) in one transaction. */
export const claimEmbeddingIn = (
  tx: Transaction,
  input: EmbeddingClaimReach,
  registry: EmbeddingSourceRegistryValue
): Effect.Effect<EmbeddingClaimResult, Error> =>
  Effect.gen(function* () {
    if (input.spaceKeys.length === 0 || input.maxInputs < 1) return {}

    const now = input.now ?? (yield* currentDate)
    const workspaces = yield* authorizedWorkspacesOf(tx, input)

    if (workspaces.length === 0) return {}

    // 1. Serve `query` units first, oldest first.
    const queryUnit = yield* claimQueryUnitIn(tx, input, workspaces, now)

    if (queryUnit !== undefined) return { workUnit: queryUnit }

    // 2. Fair Workspace ordering across Workspaces with queued sources (never claimed first).
    const candidateWorkspaces = yield* tx
      .select({
        workspaceId: embeddingSources.workspaceId,
        lastClaimedAt: embeddingTurns.lastClaimedAt
      })
      .from(embeddingSources)
      .innerJoin(embedders, eq(embedders.id, embeddingSources.embedderId))
      .leftJoin(embeddingTurns, eq(embeddingTurns.workspaceId, embeddingSources.workspaceId))
      .where(
        and(
          inArray(embeddingSources.workspaceId, [...workspaces]),
          inArray(embeddingSources.status, ['pending', 'stale']),
          isNull(embeddingSources.leaseWorkUnitId),
          ne(embedders.state, 'retired'),
          inArray(embedders.spaceKey, [...input.spaceKeys]),
          embeddingTeamReachWhere(embeddingSources.workspaceId, embeddingSources.ownerTeamId, input),
          teamAllowsEmbedding(embeddingSources.ownerTeamId)
        )
      )
      .groupBy(embeddingSources.workspaceId, embeddingTurns.lastClaimedAt)
      .orderBy(sql`${embeddingTurns.lastClaimedAt} ASC NULLS FIRST`, asc(embeddingSources.workspaceId))

    for (const candidate of candidateWorkspaces) {
      const unit = yield* claimWorkspaceIndexIn(tx, candidate.workspaceId, input, registry, now)

      if (unit !== undefined) return { workUnit: unit }
    }

    return {}
  })

const recordUsageIn = (
  tx: Transaction,
  params: {
    readonly workspaceId: string
    readonly embedderId: string
    readonly purpose: 'index' | 'query'
    readonly day: string
    readonly usage: EmbeddingCompleteInput['usage']
  }
) => {
  const inputTokens = params.usage?.inputTokens ?? 0
  const unreported = params.usage === null ? 1 : 0

  return tx
    .insert(embeddingUsage)
    .values({
      workspaceId: params.workspaceId,
      embedderId: params.embedderId,
      day: params.day,
      purpose: params.purpose,
      requests: 1,
      inputTokens,
      unreportedRequests: unreported
    })
    .onConflictDoUpdate({
      target: [embeddingUsage.embedderId, embeddingUsage.day, embeddingUsage.purpose],
      set: {
        requests: sql`${embeddingUsage.requests} + 1`,
        inputTokens: sql`${embeddingUsage.inputTokens} + ${inputTokens}`,
        unreportedRequests: sql`${embeddingUsage.unreportedRequests} + ${unreported}`
      }
    })
}

const releaseSourcesOfUnitIn = (tx: Transaction, unitId: string) =>
  tx.update(embeddingSources).set({ leaseWorkUnitId: null }).where(eq(embeddingSources.leaseWorkUnitId, unitId))

/** Settles an embedding Work Unit in one fenced transaction. Replay or late completion is a no-op. */
export const completeEmbeddingIn = (
  tx: Transaction,
  input: EmbeddingCompleteRequest,
  registry?: EmbeddingSourceRegistryValue
): Effect.Effect<EmbeddingCompleteResult, Error> =>
  Effect.gen(function* () {
    const [unit] = yield* tx
      .select()
      .from(workUnits)
      .where(and(eq(workUnits.id, input.unitId), sql`${workUnits.kind} = 'embedding'`))
      .for('update')
      .limit(1)

    if (
      unit === undefined ||
      unit.status !== 'active' ||
      unit.fencingToken !== input.fencingToken ||
      (input.runnerId !== undefined && unit.leaseOwnerId !== input.runnerId)
    ) {
      return { settled: false }
    }

    const payloadOpt = parsePayload(unit.payloadJson)

    if (Option.isNone(payloadOpt)) {
      return yield* new ApplicationError('invalid_embedding_payload', 'Embedding Work Unit payload is invalid')
    }

    const payload = payloadOpt.value
    const now = input.now ?? (yield* currentDate)
    const day = now.toISOString().slice(0, 10)
    const nextPayload = payload.purpose === 'query' ? clearedQueryPayload(payload) : unit.payloadJson

    const [embedder] = yield* tx
      .select({ id: embedders.id, dimensions: embedders.dimensions })
      .from(embedders)
      .where(eq(embedders.id, payload.embedderId))
      .limit(1)

    if (embedder === undefined) {
      if (payload.purpose === 'index') yield* releaseSourcesOfUnitIn(tx, unit.id)

      yield* tx
        .update(workUnits)
        .set({ ...noLease, payloadJson: nextPayload, status: 'failed', settledAt: now, updatedAt: now })
        .where(eq(workUnits.id, unit.id))

      yield* recordUsageIn(tx, {
        workspaceId: unit.workspaceId,
        embedderId: payload.embedderId,
        purpose: payload.purpose,
        day,
        usage: input.usage
      })

      return { settled: true, status: 'failed', reason: 'embedder_missing' }
    }

    // Error releases the unit without failing sources or changing Embedder/Workspace state.
    if (input.error !== undefined) {
      if (payload.purpose === 'index') yield* releaseSourcesOfUnitIn(tx, unit.id)

      yield* tx
        .update(workUnits)
        .set({ ...noLease, payloadJson: nextPayload, status: 'failed', settledAt: now, updatedAt: now })
        .where(eq(workUnits.id, unit.id))

      yield* recordUsageIn(tx, {
        workspaceId: unit.workspaceId,
        embedderId: embedder.id,
        purpose: payload.purpose,
        day,
        usage: input.usage
      })

      return { settled: true, status: 'failed', reason: input.error.code }
    }

    // Check every vector's length and finiteness before writing anything.
    const dimensionValid = yield* Effect.forEach(input.results, result =>
      formatHalfvec(result.vector, embedder.dimensions).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
    )

    if (dimensionValid.some(valid => !valid)) {
      if (payload.purpose === 'index') yield* releaseSourcesOfUnitIn(tx, unit.id)

      yield* tx
        .update(workUnits)
        .set({ ...noLease, payloadJson: nextPayload, status: 'failed', settledAt: now, updatedAt: now })
        .where(eq(workUnits.id, unit.id))

      yield* recordUsageIn(tx, {
        workspaceId: unit.workspaceId,
        embedderId: embedder.id,
        purpose: payload.purpose,
        day,
        usage: input.usage
      })

      return { settled: true, status: 'failed', reason: 'dimension_mismatch' }
    }

    if (payload.purpose === 'query') {
      if (input.results.length !== 1 || input.results[0] === undefined) {
        yield* tx
          .update(workUnits)
          .set({ ...noLease, payloadJson: nextPayload, status: 'failed', settledAt: now, updatedAt: now })
          .where(eq(workUnits.id, unit.id))

        yield* recordUsageIn(tx, {
          workspaceId: unit.workspaceId,
          embedderId: embedder.id,
          purpose: 'query',
          day,
          usage: input.usage
        })

        return { settled: true, status: 'failed', reason: 'invalid_query_result' }
      }

      yield* recordUsageIn(tx, {
        workspaceId: unit.workspaceId,
        embedderId: embedder.id,
        purpose: 'query',
        day,
        usage: input.usage
      })

      yield* tx
        .update(workUnits)
        .set({
          ...noLease,
          payloadJson: {
            ...clearedQueryPayload(payload),
            resultVector: [...input.results[0].vector]
          },
          status: 'completed',
          settledAt: now,
          updatedAt: now
        })
        .where(eq(workUnits.id, unit.id))

      return { settled: true, status: 'completed' }
    }

    // Index unit: process only the sources captured in this unit's payload.
    const resultsBySource = new Map<string, (typeof input.results)[number][]>()

    for (const item of input.results) {
      const key = sourceKey(item.sourceType, item.sourceId)
      const list = resultsBySource.get(key)

      if (list === undefined) resultsBySource.set(key, [item])
      else list.push(item)
    }

    const refusedBySource = new Map<string, string>()

    for (const item of input.refused) refusedBySource.set(sourceKey(item.sourceType, item.sourceId), item.reason)

    for (const claimedSource of payload.sources) {
      const key = sourceKey(claimedSource.sourceType, claimedSource.sourceId)
      const expectedGeneration = BigInt(claimedSource.generation)

      const [current] = yield* tx
        .select()
        .from(embeddingSources)
        .where(
          and(
            eq(embeddingSources.embedderId, embedder.id),
            eq(embeddingSources.sourceType, claimedSource.sourceType),
            eq(embeddingSources.sourceId, claimedSource.sourceId)
          )
        )
        .for('update')
        .limit(1)

      if (current === undefined) {
        // Source removed since claim: drop vectors (and ensure none remain for this embedder+source).
        yield* tx
          .delete(contextEmbeddings)
          .where(
            and(
              eq(contextEmbeddings.embedderId, embedder.id),
              eq(contextEmbeddings.workspaceId, unit.workspaceId),
              eq(contextEmbeddings.sourceType, claimedSource.sourceType),
              eq(contextEmbeddings.sourceId, claimedSource.sourceId)
            )
          )
        continue
      }

      if (current.generation !== expectedGeneration) {
        // Generation advanced since claim: drop vectors and leave queued.
        if (current.leaseWorkUnitId === unit.id) {
          yield* tx
            .update(embeddingSources)
            .set({ leaseWorkUnitId: null })
            .where(
              and(
                eq(embeddingSources.embedderId, embedder.id),
                eq(embeddingSources.sourceType, claimedSource.sourceType),
                eq(embeddingSources.sourceId, claimedSource.sourceId),
                eq(embeddingSources.leaseWorkUnitId, unit.id)
              )
            )
        }

        continue
      }

      const handler = registry?.get(claimedSource.sourceType)

      if (handler !== undefined) {
        const currentSource = yield* handler.read(tx, claimedSource.sourceId)

        if (currentSource.status === 'missing' || !currentSource.eligible) {
          yield* deleteSourceIn(
            tx,
            {
              workspaceId: unit.workspaceId,
              sourceType: claimedSource.sourceType,
              sourceId: claimedSource.sourceId
            },
            embedder.id
          )
          continue
        }

        // Defense-in-depth: retarget and skip without writing stale-team vectors if owner_team_id drifted.
        // Uses non-blocking FOR SHARE SKIP LOCKED on the target Team to preserve deadlock freedom while holding work_units/embedding_sources.
        if (!sameTeam(currentSource.effectiveTeamId, current.ownerTeamId)) {
          const targetTeamState = yield* lockTeamForEmbeddingIn(tx, unit.workspaceId, currentSource.effectiveTeamId)

          if (targetTeamState === 'locked') {
            if (current.leaseWorkUnitId === unit.id) {
              yield* tx
                .update(embeddingSources)
                .set({ leaseWorkUnitId: null })
                .where(
                  and(
                    eq(embeddingSources.embedderId, embedder.id),
                    eq(embeddingSources.sourceType, claimedSource.sourceType),
                    eq(embeddingSources.sourceId, claimedSource.sourceId),
                    eq(embeddingSources.leaseWorkUnitId, unit.id)
                  )
                )
            }

            continue
          }

          if (targetTeamState === 'missing' || targetTeamState === 'opted_out') {
            yield* deleteSourceIn(
              tx,
              {
                workspaceId: unit.workspaceId,
                sourceType: claimedSource.sourceType,
                sourceId: claimedSource.sourceId
              },
              embedder.id
            )
            continue
          }

          yield* retargetEmbeddingSourceIn(
            tx,
            {
              workspaceId: unit.workspaceId,
              sourceType: claimedSource.sourceType,
              sourceId: claimedSource.sourceId
            },
            currentSource.effectiveTeamId,
            embedder.id,
            now,
            { targetTeamOptedOut: false }
          )
          continue
        }
      }

      // Re-check Private Team opt-out on the effective Team with FOR SHARE SKIP LOCKED (deadlock-free).
      const teamState = yield* lockTeamForEmbeddingIn(tx, unit.workspaceId, current.ownerTeamId)

      if (teamState === 'missing' || teamState === 'opted_out') {
        yield* deleteSourceIn(
          tx,
          {
            workspaceId: unit.workspaceId,
            sourceType: claimedSource.sourceType,
            sourceId: claimedSource.sourceId
          },
          embedder.id
        )
        continue
      }

      if (teamState === 'locked') {
        if (current.leaseWorkUnitId === unit.id) {
          yield* tx
            .update(embeddingSources)
            .set({ leaseWorkUnitId: null })
            .where(
              and(
                eq(embeddingSources.embedderId, embedder.id),
                eq(embeddingSources.sourceType, claimedSource.sourceType),
                eq(embeddingSources.sourceId, claimedSource.sourceId),
                eq(embeddingSources.leaseWorkUnitId, unit.id)
              )
            )
        }

        continue
      }

      const refusalReason = refusedBySource.get(key)

      if (refusalReason !== undefined) {
        yield* tx
          .update(embeddingSources)
          .set({ status: 'failed', error: refusalReason, leaseWorkUnitId: null })
          .where(
            and(
              eq(embeddingSources.embedderId, embedder.id),
              eq(embeddingSources.sourceType, claimedSource.sourceType),
              eq(embeddingSources.sourceId, claimedSource.sourceId)
            )
          )
        continue
      }

      const sourceResults = resultsBySource.get(key) ?? []
      const sliceMetaById = new Map<string, EmbeddingSliceMeta>()

      for (const meta of claimedSource.slices ?? []) sliceMetaById.set(meta.sliceId, meta)

      const seenSliceIds = new Set<string>()
      let slicesMatch = true

      if (claimedSource.slices !== undefined) {
        for (const item of sourceResults) {
          if (!sliceMetaById.has(item.sliceId) || seenSliceIds.has(item.sliceId)) {
            slicesMatch = false
            break
          }

          seenSliceIds.add(item.sliceId)
        }

        if (seenSliceIds.size !== sliceMetaById.size) slicesMatch = false
      } else if (sourceResults.length > 0) {
        slicesMatch = false
      }

      if (!slicesMatch) {
        // Missing, partial, duplicate, or unexpected slices without refusal: leave queued without overwriting vectors.
        yield* tx
          .update(embeddingSources)
          .set({ leaseWorkUnitId: null })
          .where(
            and(
              eq(embeddingSources.embedderId, embedder.id),
              eq(embeddingSources.sourceType, claimedSource.sourceType),
              eq(embeddingSources.sourceId, claimedSource.sourceId),
              eq(embeddingSources.leaseWorkUnitId, unit.id)
            )
          )
        continue
      }

      yield* replaceSlicesIn(
        tx,
        {
          workspaceId: current.workspaceId,
          ownerTeamId: current.ownerTeamId,
          sourceType: current.sourceType,
          sourceId: current.sourceId,
          parentType: current.parentType,
          parentId: current.parentId
        },
        {
          embedderId: embedder.id,
          dimensions: embedder.dimensions,
          slicerVersion: claimedSource.slicerVersion ?? defaultSlicerVersion
        },
        sourceResults.flatMap(item => {
          const meta = sliceMetaById.get(item.sliceId)

          if (meta === undefined) return []

          return [
            {
              sliceKind: meta.sliceKind,
              sliceId: item.sliceId,
              contentHash: meta.contentHash,
              embedding: item.vector
            }
          ]
        })
      )

      yield* tx
        .update(embeddingSources)
        .set({
          status: 'active',
          error: null,
          embeddedAt: now,
          leaseWorkUnitId: null,
          ...(claimedSource.contentHash === undefined ? undefined : { contentHash: claimedSource.contentHash })
        })
        .where(
          and(
            eq(embeddingSources.embedderId, embedder.id),
            eq(embeddingSources.sourceType, claimedSource.sourceType),
            eq(embeddingSources.sourceId, claimedSource.sourceId)
          )
        )
    }

    // Ensure no source remains leased to this settled unit.
    yield* releaseSourcesOfUnitIn(tx, unit.id)

    yield* recordUsageIn(tx, {
      workspaceId: unit.workspaceId,
      embedderId: embedder.id,
      purpose: 'index',
      day,
      usage: input.usage
    })

    const [completed] = yield* tx
      .update(workUnits)
      .set({ ...noLease, status: 'completed', settledAt: now, updatedAt: now })
      .where(and(eq(workUnits.id, unit.id), eq(workUnits.status, 'active')))
      .returning({ id: workUnits.id })

    if (completed === undefined) return { settled: false }

    return { settled: true, status: 'completed' }
  })

/** A held embedding lease to take back: it ran out, or its Runner no longer serves its Workspace/Team. */
export const lapsedEmbeddingLease = (now: Date) =>
  and(isNotNull(workUnits.leaseId), or(lte(workUnits.leaseExpiresAt, now), not(embeddingHolderServes(workUnits))))

/** Locks expired active embedding Work Units for the expired-lease sweep. */
export const lockExpiredEmbeddings = (tx: Transaction, now: Date, workspaceIds?: readonly string[]) =>
  workspaceIds !== undefined && workspaceIds.length === 0
    ? Effect.succeed([])
    : tx
        .select()
        .from(workUnits)
        .where(
          and(
            sql`${workUnits.kind} = 'embedding' AND ${workUnits.status} = 'active'`,
            lapsedEmbeddingLease(now),
            workspaceIds === undefined ? undefined : inArray(workUnits.workspaceId, [...workspaceIds])
          )
        )
        .orderBy(asc(workUnits.id))
        .for('update', { skipLocked: true })
        .limit(100)

const settleEmbeddingWithoutOutcomeIn = (
  tx: Transaction,
  unit: typeof workUnits.$inferSelect,
  status: 'failed' | 'canceled',
  now: Date
) =>
  Effect.gen(function* () {
    const payloadOpt = parsePayload(unit.payloadJson)

    const nextPayload =
      Option.isSome(payloadOpt) && payloadOpt.value.purpose === 'query'
        ? clearedQueryPayload(payloadOpt.value)
        : unit.payloadJson

    yield* releaseSourcesOfUnitIn(tx, unit.id)

    yield* tx
      .update(workUnits)
      .set({ ...noLease, payloadJson: nextPayload, status, settledAt: now, updatedAt: now })
      .where(eq(workUnits.id, unit.id))
  })

/** Settles an expired embedding unit as `failed`, returns leased sources to queued, and clears query text. */
export const expireEmbeddingLease = (tx: Transaction, unit: typeof workUnits.$inferSelect, now: Date) =>
  settleEmbeddingWithoutOutcomeIn(tx, unit, 'failed', now)

/** Cancels an active embedding unit, returns leased sources to queued, and clears query text. */
export const cancelEmbeddingIn = (tx: Transaction, unitId: string, now: Date): Effect.Effect<boolean, Error> =>
  Effect.gen(function* () {
    const [unit] = yield* tx
      .select()
      .from(workUnits)
      .where(and(eq(workUnits.id, unitId), sql`${workUnits.kind} = 'embedding'`))
      .for('update')
      .limit(1)

    if (unit === undefined || unit.status !== 'active') return false

    yield* settleEmbeddingWithoutOutcomeIn(tx, unit, 'canceled', now)

    return true
  })

/** Creates a queued `query` embedding Work Unit (`run_id = NULL`, `capacity_slot = NULL`). */
export const enqueueQueryEmbeddingIn = (tx: Transaction, input: EnqueueQueryEmbeddingInput) =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)
    const id = input.id ?? createId()

    yield* tx.insert(workUnits).values({
      id,
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      runId: null,
      kind: 'embedding',
      resourceClass: 'io',
      status: 'active',
      payloadJson: {
        purpose: 'query',
        embedderId: input.embedderId,
        spaceKey: input.spaceKey,
        query: input.query
      },
      capacitySlot: null,
      createdAt: now,
      updatedAt: now
    })

    return id
  })

export const embeddingWorkUnitsStore = (
  db: KitmanDbValue,
  registry: EmbeddingSourceRegistryValue = makeEmbeddingSourceRegistry([]),
  waiters?: QueryEmbeddingWaitersValue
): EmbeddingWorkUnitsStoreValue => ({
  claimEmbedding: input => db.transaction(tx => claimEmbeddingIn(tx, input, registry)),
  completeEmbedding: input =>
    db
      .transaction(tx => completeEmbeddingIn(tx, input, registry))
      .pipe(
        Effect.tap(result => {
          if (!result.settled || waiters === undefined) return Effect.void

          if (result.status === 'completed') {
            const single = input.results.length === 1 ? input.results[0] : undefined

            return single === undefined
              ? waiters.resolve(input.unitId, { status: 'failed', reason: 'invalid_query_result' })
              : waiters.resolve(input.unitId, { status: 'completed', vector: [...single.vector] })
          }

          return waiters.resolve(input.unitId, { status: 'failed', reason: result.reason ?? 'failed' })
        })
      ),
  cancelEmbedding: (unitId, candidateNow) =>
    Effect.flatMap(candidateNow === undefined ? currentDate : Effect.succeed(candidateNow), now =>
      db
        .transaction(tx => cancelEmbeddingIn(tx, unitId, now))
        .pipe(
          Effect.tap(canceled =>
            canceled && waiters !== undefined ? waiters.resolve(unitId, { status: 'canceled' }) : Effect.void
          )
        )
    ),
  enqueueQueryEmbedding: input => db.transaction(tx => enqueueQueryEmbeddingIn(tx, input))
})

export const EmbeddingWorkUnitsStoreLive = Layer.effect(
  EmbeddingWorkUnitsStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const registry = Option.getOrElse(yield* Effect.serviceOption(EmbeddingSourceRegistry), () =>
      makeEmbeddingSourceRegistry([])
    )

    const waiters = Option.getOrUndefined(yield* Effect.serviceOption(QueryEmbeddingWaiters))

    return EmbeddingWorkUnitsStore.of(embeddingWorkUnitsStore(db, registry, waiters))
  })
)
