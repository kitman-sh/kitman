import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import { and, asc, eq, inArray, isNotNull, ne, or, sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import type * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import {
  contextEmbeddings,
  decisions,
  embedders,
  embeddingSources,
  memories,
  missions,
  repoBindings,
  runArtifacts,
  tasks,
  teams,
  visions,
  workUnits
} from './schema'

type Database = Effect.Success<ReturnType<typeof PgDrizzle.makeWithDefaults>>

export type EmbeddingDb = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

/** Identifies one embeddable source within a Workspace. */
export interface EmbeddingSourceRef {
  readonly workspaceId: string
  readonly sourceType: string
  readonly sourceId: string
}

export interface EnqueueEmbeddingSourceInput extends EmbeddingSourceRef {
  readonly parentType: string
  readonly parentId: string
  readonly ownerTeamId: string | null
  readonly now?: Date | undefined
}

const embeddingSourceConflictSet = {
  parentType: sql`excluded.parent_type`,
  parentId: sql`excluded.parent_id`,
  ownerTeamId: sql`excluded.owner_team_id`,
  status: sql`CASE WHEN EXISTS (
    SELECT 1 FROM ${contextEmbeddings}
    WHERE ${contextEmbeddings.embedderId} = ${embeddingSources.embedderId}
      AND ${contextEmbeddings.workspaceId} = ${embeddingSources.workspaceId}
      AND ${contextEmbeddings.sourceType} = ${embeddingSources.sourceType}
      AND ${contextEmbeddings.sourceId} = ${embeddingSources.sourceId}
  ) THEN 'stale' ELSE 'pending' END`,
  generation: sql`${embeddingSources.generation} + 1`,
  error: null,
  enqueuedAt: sql`CASE WHEN ${embeddingSources.status} IN ('pending', 'stale') THEN ${embeddingSources.enqueuedAt} ELSE excluded.enqueued_at END`
}

const embeddingEnqueueChunkSize = 500

const clearedEmbeddingLease = {
  leaseOwnerId: null,
  leaseRunnerReplicaId: null,
  leaseId: null,
  fencingToken: null,
  capacitySlot: null,
  leaseExpiresAt: null,
  lastHeartbeatAt: null,
  claimIdempotencyKey: null
} as const

const stripQueryFromPayload = (payload: RuntimeType.JsonValue): RuntimeType.JsonValue => {
  if (!RuntimeType.isJsonObject(payload)) return payload

  if (payload['purpose'] !== 'query' || (!('query' in payload) && !('resultVector' in payload))) return payload

  const { query: _query, resultVector: _resultVector, ...rest } = payload

  return rest
}

/**
 * SQL predicate matching rows whose owning Team is NOT an opted-out Private Team.
 * Workspace-owned rows (`teamIdCol IS NULL`) always pass.
 */
export const teamAllowsEmbedding = (teamIdCol: AnyPgColumn | SQL): SQL =>
  sql`(${teamIdCol} IS NULL OR NOT EXISTS (
    SELECT 1 FROM ${teams} AS embed_opt_out_team
    WHERE embed_opt_out_team.id = ${teamIdCol}
      AND embed_opt_out_team.visibility = 'private'
      AND embed_opt_out_team.embedding_opted_out = true
  ))`

/**
 * Shared opt-out check for embedding admission, settlement, `similar-api`, and `query-embedding`.
 * - `teamId === null` (Workspace scope) returns `false`.
 * - A missing or cross-Workspace `teamId` fails closed and returns `true`.
 * - Returns `true` only when the Team is `private` with `embedding_opted_out = true`.
 */
export const isTeamEmbeddingOptedOutIn = (
  db: EmbeddingDb,
  workspaceId: string,
  teamId: string | null
): Effect.Effect<boolean, Error> => {
  if (teamId === null) return Effect.succeed(false)

  return db
    .select({ visibility: teams.visibility, embeddingOptedOut: teams.embeddingOptedOut })
    .from(teams)
    .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))
    .limit(1)
    .pipe(
      Effect.map(([row]) => (row === undefined ? true : row.visibility === 'private' && row.embeddingOptedOut === true))
    )
}

export type TeamEmbeddingLockState = 'allowed' | 'opted_out' | 'locked' | 'missing'

/**
 * Locks the specified non-null `teams` rows `FOR SHARE` in `teams.id` order to serialize writes against
 * `optOutTeamEmbeddingIn` and `setVisibility` (`FOR UPDATE`).
 * Returns the set of Team IDs that are opted out (private with `embedding_opted_out = true`) or missing / in another Workspace.
 * Callers must acquire this BEFORE locking `work_units`, `embedding_sources`, or `context_embeddings`.
 */
export const lockTeamsForShareIn = (
  db: EmbeddingDb,
  workspaceId: string,
  teamIds: readonly (string | null | undefined)[]
): Effect.Effect<ReadonlySet<string>, Error> => {
  const uniqueIds = [...new Set(teamIds.filter((id): id is string => id != null))].sort()

  if (uniqueIds.length === 0) return Effect.succeed(new Set())

  return db
    .select({ id: teams.id, visibility: teams.visibility, embeddingOptedOut: teams.embeddingOptedOut })
    .from(teams)
    .where(and(eq(teams.organizationId, workspaceId), inArray(teams.id, uniqueIds)))
    .orderBy(asc(teams.id))
    .for('share')
    .pipe(
      Effect.map(rows => {
        const byId = new Map(rows.map(row => [row.id, row]))
        const optedOut = new Set<string>()

        for (const id of uniqueIds) {
          const row = byId.get(id)

          if (row === undefined || (row.visibility === 'private' && row.embeddingOptedOut)) {
            optedOut.add(id)
          }
        }

        return optedOut
      })
    )
}

/**
 * Checks whether a Team allows embedding while holding a non-blocking `FOR SHARE SKIP LOCKED` lock on its `teams` row.
 * Used by claim admission and completion settlement to avoid AB-BA deadlocks with `optOutTeamEmbeddingIn`
 * (`teams` -> `work_units` -> `embedding_sources` -> `context_embeddings`).
 */
export const lockTeamForEmbeddingIn = (
  db: EmbeddingDb,
  workspaceId: string,
  teamId: string | null
): Effect.Effect<TeamEmbeddingLockState, Error> => {
  if (teamId === null) return Effect.succeed('allowed' as const)

  return Effect.gen(function* () {
    const [locked] = yield* db
      .select({ visibility: teams.visibility, embeddingOptedOut: teams.embeddingOptedOut })
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))
      .for('share', { skipLocked: true })
      .limit(1)

    if (locked !== undefined) {
      return locked.visibility === 'private' && locked.embeddingOptedOut ? ('opted_out' as const) : ('allowed' as const)
    }

    const [existsRow] = yield* db
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))
      .limit(1)

    return existsRow === undefined ? ('missing' as const) : ('locked' as const)
  })
}

type FilterOptedOutInputsResult =
  | { readonly status: 'ok'; readonly eligible: readonly EnqueueEmbeddingSourceInput[] }
  | { readonly status: 'locked' }

const filterOptedOutInputsIn = (
  db: EmbeddingDb,
  inputs: readonly EnqueueEmbeddingSourceInput[],
  options?: { readonly skipLocked?: boolean }
): Effect.Effect<FilterOptedOutInputsResult, Error> =>
  Effect.gen(function* () {
    const teamIds = [
      ...new Set(inputs.flatMap(input => (input.ownerTeamId === null ? [] : [input.ownerTeamId])))
    ].sort()

    if (teamIds.length === 0) return { status: 'ok' as const, eligible: inputs }

    const workspaceIds = [...new Set(inputs.map(input => input.workspaceId))].sort()

    const baseQuery = db
      .select({
        id: teams.id,
        workspaceId: teams.organizationId,
        visibility: teams.visibility,
        embeddingOptedOut: teams.embeddingOptedOut
      })
      .from(teams)
      .where(and(inArray(teams.id, teamIds), inArray(teams.organizationId, workspaceIds)))
      .orderBy(asc(teams.id))

    const teamRows = yield* options?.skipLocked ? baseQuery.for('share', { skipLocked: true }) : baseQuery.for('share')

    if (options?.skipLocked) {
      const lockedKeys = new Set(teamRows.map(row => `${row.workspaceId}\0${row.id}`))
      const missingPairs = new Map<string, { readonly workspaceId: string; readonly teamId: string }>()

      for (const input of inputs) {
        if (input.ownerTeamId === null) continue

        const key = `${input.workspaceId}\0${input.ownerTeamId}`

        if (!lockedKeys.has(key)) {
          missingPairs.set(key, { workspaceId: input.workspaceId, teamId: input.ownerTeamId })
        }
      }

      if (missingPairs.size > 0) {
        const missingTeamIds = [...new Set([...missingPairs.values()].map(pair => pair.teamId))]
        const missingWorkspaceIds = [...new Set([...missingPairs.values()].map(pair => pair.workspaceId))]

        const existingRows = yield* db
          .select({ id: teams.id, workspaceId: teams.organizationId })
          .from(teams)
          .where(and(inArray(teams.id, missingTeamIds), inArray(teams.organizationId, missingWorkspaceIds)))

        if (existingRows.some(row => missingPairs.has(`${row.workspaceId}\0${row.id}`))) {
          return { status: 'locked' as const }
        }
      }
    }

    const allowed = new Set(
      teamRows
        .filter(row => !(row.visibility === 'private' && row.embeddingOptedOut))
        .map(row => `${row.workspaceId}\0${row.id}`)
    )

    return {
      status: 'ok' as const,
      eligible: inputs.filter(
        input => input.ownerTeamId === null || allowed.has(`${input.workspaceId}\0${input.ownerTeamId}`)
      )
    }
  })

export type UpsertEmbeddingSourcesForEmbedderResult = { readonly status: 'upserted' } | { readonly status: 'locked' }

export const RUN_ARTIFACT_PARENT_TYPE = 'run_artifact'

export const RUN_OUTPUT_SOURCE_TYPE = 'run_output'

export const REVIEW_FINDING_SOURCE_TYPE = 'review_finding'

export const REVIEW_FINDING_ARTIFACT_KIND = 'review-findings'

/** Matches `EmbeddingSourceItem.sourceId` max length in `@kitman/core`. */
export const MAX_EMBEDDING_SOURCE_ID_LENGTH = 200

/** Explicit allowlist of `run_artifacts.kind` values eligible for `run_output` embedding. */
export const ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS = [
  'summary',
  'research_report',
  'investigation_conclusion',
  'plan_spec',
  'release_notes',
  'tidy_report',
  'sweep_report'
] as const

export type AllowedRunOutputArtifactKind = (typeof ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS)[number]

const allowedRunOutputArtifactKindSet = new Set<string>(ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS)

/** Returns true only for artifact kinds explicitly allowed for `run_output` embedding. */
export const isAllowedRunOutputArtifactKind = (kind: string): kind is AllowedRunOutputArtifactKind =>
  allowedRunOutputArtifactKindSet.has(kind)

export interface ExtractedReviewFinding {
  readonly id: string
  readonly detail: string
}

const normalizeEmbeddingText = (value: string): string => value.replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim()

/** Formats a `review_finding` source ID as `<artifactId>:<findingId>`. */
export const formatReviewFindingSourceId = (artifactId: string, findingId: string): string =>
  `${artifactId}:${findingId}`

/** Parses `<artifactId>:<findingId>` on the first colon so finding IDs containing colons (e.g. `file.ts:42`) stay intact. */
export const parseReviewFindingSourceId = (
  sourceId: string
): { readonly artifactId: string; readonly findingId: string } | undefined => {
  const separator = sourceId.indexOf(':')

  if (separator <= 0 || separator === sourceId.length - 1) return undefined

  const artifactId = sourceId.slice(0, separator)
  const findingId = sourceId.slice(separator + 1)

  if (artifactId.trim().length === 0 || findingId.trim().length === 0) return undefined

  return { artifactId, findingId }
}

/**
 * Extracts valid, deduplicated findings from a `review-findings` artifact's `data_json`.
 * Malformed entries, missing/blank IDs, and blank details are skipped safely.
 */
export const extractReviewFindingsFromData = (
  data: RuntimeType.JsonValue | null | undefined
): readonly ExtractedReviewFinding[] => {
  if (data === null || data === undefined || !RuntimeType.isJsonObject(data)) return []

  const rawFindings = data['findings']

  if (!Array.isArray(rawFindings)) return []

  const extracted: ExtractedReviewFinding[] = []
  const seen = new Set<string>()

  for (const entry of rawFindings) {
    if (!RuntimeType.isJsonObject(entry)) continue

    const rawId = entry['id']
    const rawDetail = entry['detail']

    if (!RuntimeType.isString(rawId) || !RuntimeType.isString(rawDetail)) continue

    const id = rawId.trim()
    const detail = normalizeEmbeddingText(rawDetail)

    if (id.length === 0 || detail.length === 0 || seen.has(id)) continue

    seen.add(id)
    extracted.push({ id, detail })
  }

  return extracted
}

/** Builds `embedding_sources` enqueue inputs for each valid finding in a `review-findings` artifact. */
export const reviewFindingEnqueueInputs = (input: {
  readonly workspaceId: string
  readonly artifactId: string
  readonly ownerTeamId: string | null
  readonly data: RuntimeType.JsonValue | null | undefined
  readonly now?: Date | undefined
}): readonly EnqueueEmbeddingSourceInput[] =>
  extractReviewFindingsFromData(input.data).flatMap(finding => {
    const sourceId = formatReviewFindingSourceId(input.artifactId, finding.id)

    if (sourceId.length > MAX_EMBEDDING_SOURCE_ID_LENGTH) return []

    return [
      {
        workspaceId: input.workspaceId,
        sourceType: REVIEW_FINDING_SOURCE_TYPE,
        sourceId,
        parentType: RUN_ARTIFACT_PARENT_TYPE,
        parentId: input.artifactId,
        ownerTeamId: input.ownerTeamId,
        now: input.now
      }
    ]
  })

const upsertDedupedEmbeddingSourcesForEmbedderIn = (
  db: EmbeddingDb,
  embedderId: string,
  eligible: readonly EnqueueEmbeddingSourceInput[]
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (eligible.length === 0) return

    const deduped = new Map<string, EnqueueEmbeddingSourceInput>()

    for (const input of eligible) deduped.set(`${input.sourceType}\0${input.sourceId}`, input)

    const values = [...deduped.values()].map(input => ({
      workspaceId: input.workspaceId,
      embedderId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      parentType: input.parentType,
      parentId: input.parentId,
      ownerTeamId: input.ownerTeamId,
      status: 'pending' as const,
      generation: 1n,
      enqueuedAt: input.now ?? sql`now()`
    }))

    for (let offset = 0; offset < values.length; offset += embeddingEnqueueChunkSize) {
      yield* db
        .insert(embeddingSources)
        .values(values.slice(offset, offset + embeddingEnqueueChunkSize))
        .onConflictDoUpdate({
          target: [embeddingSources.embedderId, embeddingSources.sourceType, embeddingSources.sourceId],
          set: embeddingSourceConflictSet
        })
    }
  })

/**
 * Upserts `embedding_sources` for a batch of sources belonging to one Embedder, using the same coalescing rules as
 * `enqueueEmbeddingSourceIn` (`pending` vs `stale`, `generation + 1`, keeps `enqueued_at` when already queued).
 * Filters out any input belonging to an opted-out Private Team (and fails closed for missing / cross-Workspace Teams).
 * Callers must already hold a `FOR SHARE` lock on the non-retired `embedders` row inside the same transaction.
 * When `options.skipLocked` is true, locks `teams` with `FOR SHARE SKIP LOCKED` and returns `{ status: 'locked' }`
 * without upserting if any referenced existing Team row is currently locked (preserving the global lock order and
 * preventing `embedders -> teams` vs `teams -> embedders` deadlocks).
 */
export const upsertEmbeddingSourcesForEmbedderIn = (
  db: EmbeddingDb,
  embedderId: string,
  inputs: readonly EnqueueEmbeddingSourceInput[],
  options?: { readonly skipLocked?: boolean }
): Effect.Effect<UpsertEmbeddingSourcesForEmbedderResult, Error> =>
  Effect.gen(function* () {
    if (inputs.length === 0) return { status: 'upserted' as const }

    const filtered = yield* filterOptedOutInputsIn(db, inputs, options)

    if (filtered.status === 'locked') return { status: 'locked' as const }

    yield* upsertDedupedEmbeddingSourcesForEmbedderIn(db, embedderId, filtered.eligible)

    return { status: 'upserted' as const }
  })

/**
 * Upserts `embedding_sources` for a batch of sources across every non-retired Embedder in each Workspace.
 * Strictly preserves `teams` (`FOR SHARE`, sorted) -> `embedders` (`FOR SHARE`, sorted) -> `embedding_sources`
 * lock ordering even when enqueueing multiple sources at once.
 */
export const enqueueEmbeddingSourcesIn = (
  db: EmbeddingDb,
  inputs: readonly EnqueueEmbeddingSourceInput[]
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (inputs.length === 0) return

    const byWorkspace = new Map<string, EnqueueEmbeddingSourceInput[]>()

    for (const input of inputs) {
      const list = byWorkspace.get(input.workspaceId)

      if (list === undefined) byWorkspace.set(input.workspaceId, [input])
      else list.push(input)
    }

    for (const workspaceId of [...byWorkspace.keys()].sort()) {
      const workspaceInputs = byWorkspace.get(workspaceId) ?? []
      const teamIds = workspaceInputs.flatMap(input => (input.ownerTeamId === null ? [] : [input.ownerTeamId]))
      const optedOut = teamIds.length === 0 ? new Set<string>() : yield* lockTeamsForShareIn(db, workspaceId, teamIds)

      const eligible = workspaceInputs.filter(input => input.ownerTeamId === null || !optedOut.has(input.ownerTeamId))

      if (eligible.length === 0) continue

      const activeEmbedders = yield* db
        .select({ id: embedders.id })
        .from(embedders)
        .where(and(eq(embedders.workspaceId, workspaceId), ne(embedders.state, 'retired')))
        .orderBy(asc(embedders.id))
        .for('share')

      if (activeEmbedders.length === 0) continue

      for (const embedder of activeEmbedders) {
        yield* upsertDedupedEmbeddingSourcesForEmbedderIn(db, embedder.id, eligible)
      }
    }
  })

/**
 * Upserts `embedding_sources` for every non-retired Embedder in the Workspace, taking a `SHARE` lock on those
 * `embedders` rows so activation/backfill sees consistent rows.
 * - Skips enqueueing when `ownerTeamId` is an opted-out Private Team.
 * - `status` is `'pending'` when the source has no stored vectors for that Embedder, `'stale'` when it does.
 * - `generation` increments on conflict.
 * - `enqueued_at` is kept when already queued (`pending` or `stale`).
 * - A Workspace with no non-retired Embedder enqueues nothing.
 * Call inside the same transaction as the source's own write.
 */
export const enqueueEmbeddingSourceIn = (db: EmbeddingDb, input: EnqueueEmbeddingSourceInput) =>
  enqueueEmbeddingSourcesIn(db, [input])

/**
 * Cancels the specified active embedding `work_units`, clears any query text in their payload, and releases any
 * `embedding_sources` leased to them. Locks `work_units` in `id` order before updating `embedding_sources` to match
 * the global `teams` -> `work_units` -> `embedding_sources` -> `context_embeddings` lock order.
 */
export const cancelEmbeddingWorkUnitsByIdsIn = (
  db: EmbeddingDb,
  unitIds: readonly string[],
  now: Date,
  options?: { readonly skipLocked?: boolean }
): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const uniqueIds = [...new Set(unitIds)].sort()

    if (uniqueIds.length === 0) return 0

    const query = db
      .select({ id: workUnits.id, payloadJson: workUnits.payloadJson })
      .from(workUnits)
      .where(
        and(inArray(workUnits.id, uniqueIds), sql`${workUnits.kind} = 'embedding'`, eq(workUnits.status, 'active'))
      )
      .orderBy(asc(workUnits.id))

    const activeUnits = yield* options?.skipLocked ? query.for('update', { skipLocked: true }) : query.for('update')

    if (activeUnits.length === 0) return 0

    const activeIds = activeUnits.map(unit => unit.id)

    yield* db
      .update(embeddingSources)
      .set({ leaseWorkUnitId: null })
      .where(inArray(embeddingSources.leaseWorkUnitId, activeIds))

    for (const unit of activeUnits) {
      yield* db
        .update(workUnits)
        .set({
          ...clearedEmbeddingLease,
          payloadJson: stripQueryFromPayload(unit.payloadJson),
          status: 'canceled',
          settledAt: now,
          updatedAt: now
        })
        .where(eq(workUnits.id, unit.id))
    }

    return activeUnits.length
  })

export type OptOutTeamEmbeddingResult =
  | { readonly status: 'not_found' }
  | { readonly status: 'not_private' }
  | { readonly status: 'opted_out'; readonly alreadyOptedOut: boolean; readonly canceledUnits: number }

/**
 * Opts a Private Team out of embedding in one transaction:
 * 1. Locks the `teams` row `FOR UPDATE` and sets `embedding_opted_out = true`
 * 2. Cancels all queued and leased embedding `work_units` for that `team_id` (clearing query text & lease fields)
 * 3. Deletes all `embedding_sources` rows for that Team
 * 4. Deletes all `context_embeddings` rows for that Team
 * Strictly maintains the `teams` -> `work_units` -> `embedding_sources` -> `context_embeddings` lock order.
 */
export const optOutTeamEmbeddingIn = (
  db: EmbeddingDb,
  workspaceId: string,
  teamId: string,
  now: Date
): Effect.Effect<OptOutTeamEmbeddingResult, Error> =>
  Effect.gen(function* () {
    const [team] = yield* db
      .select({ id: teams.id, visibility: teams.visibility, embeddingOptedOut: teams.embeddingOptedOut })
      .from(teams)
      .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))
      .for('update')
      .limit(1)

    if (team === undefined) return { status: 'not_found' as const }

    if (team.visibility !== 'private') return { status: 'not_private' as const }

    const alreadyOptedOut = team.embeddingOptedOut

    yield* db.update(teams).set({ embeddingOptedOut: true, updatedAt: now }).where(eq(teams.id, team.id))

    const activeUnits = yield* db
      .select({ id: workUnits.id, payloadJson: workUnits.payloadJson })
      .from(workUnits)
      .where(
        and(
          eq(workUnits.workspaceId, workspaceId),
          eq(workUnits.teamId, team.id),
          sql`${workUnits.kind} = 'embedding'`,
          eq(workUnits.status, 'active')
        )
      )
      .orderBy(asc(workUnits.id))
      .for('update')

    for (const unit of activeUnits) {
      yield* db
        .update(workUnits)
        .set({
          ...clearedEmbeddingLease,
          payloadJson: stripQueryFromPayload(unit.payloadJson),
          status: 'canceled',
          settledAt: now,
          updatedAt: now
        })
        .where(eq(workUnits.id, unit.id))
    }

    yield* db
      .delete(embeddingSources)
      .where(and(eq(embeddingSources.workspaceId, workspaceId), eq(embeddingSources.ownerTeamId, team.id)))

    yield* db
      .delete(contextEmbeddings)
      .where(and(eq(contextEmbeddings.workspaceId, workspaceId), eq(contextEmbeddings.ownerTeamId, team.id)))

    return { status: 'opted_out' as const, alreadyOptedOut, canceledUnits: activeUnits.length }
  })

/**
 * Enqueues every eligible source owned by `teamId` (Tasks, accepted team/task/repository-scoped Memories, and
 * team/task-scoped Decisions) across all non-retired Embedders in the Workspace.
 * Used when a Private Team opts back in, or stops being private (`private -> workspace`).
 */
export const enqueueTeamEmbeddingSourcesIn = (
  db: EmbeddingDb,
  workspaceId: string,
  teamId: string,
  now?: Date
): Effect.Effect<number, Error> =>
  Effect.gen(function* () {
    const optedOut = yield* lockTeamsForShareIn(db, workspaceId, [teamId])

    if (optedOut.has(teamId)) return 0

    const activeEmbedders = yield* db
      .select({ id: embedders.id })
      .from(embedders)
      .where(and(eq(embedders.workspaceId, workspaceId), ne(embedders.state, 'retired')))
      .orderBy(asc(embedders.id))
      .for('share')

    if (activeEmbedders.length === 0) return 0

    const [taskRows, memoryRows, decisionRows, runOutputRows, reviewFindingArtifactRows] = yield* Effect.all([
      db
        .select({ id: tasks.id })
        .from(tasks)
        .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.teamId, teamId))),
      db
        .select({ id: memories.id })
        .from(memories)
        .where(
          and(
            eq(memories.workspaceId, workspaceId),
            eq(memories.status, 'accepted'),
            or(
              and(eq(memories.scopeType, 'team'), eq(memories.scopeId, teamId)),
              and(
                eq(memories.scopeType, 'task'),
                sql`${memories.scopeId} IN (SELECT ${tasks.id} FROM ${tasks} WHERE ${tasks.workspaceId} = ${workspaceId} AND ${tasks.teamId} = ${teamId})`
              ),
              and(
                eq(memories.scopeType, 'repository'),
                sql`${memories.scopeId} IN (SELECT ${repoBindings.id} FROM ${repoBindings} WHERE ${repoBindings.workspaceId} = ${workspaceId} AND ${repoBindings.teamId} = ${teamId})`
              )
            )
          )
        ),
      db
        .select({ id: decisions.id })
        .from(decisions)
        .where(
          and(
            eq(decisions.workspaceId, workspaceId),
            or(
              and(eq(decisions.scopeType, 'team'), eq(decisions.scopeId, teamId)),
              and(
                eq(decisions.scopeType, 'task'),
                sql`${decisions.scopeId} IN (SELECT ${tasks.id} FROM ${tasks} WHERE ${tasks.workspaceId} = ${workspaceId} AND ${tasks.teamId} = ${teamId})`
              )
            )
          )
        ),
      db
        .select({ id: runArtifacts.id })
        .from(runArtifacts)
        .where(
          and(
            eq(runArtifacts.workspaceId, workspaceId),
            eq(runArtifacts.teamId, teamId),
            inArray(runArtifacts.kind, [...ALLOWED_RUN_OUTPUT_ARTIFACT_KINDS])
          )
        ),
      db
        .select({ id: runArtifacts.id, dataJson: runArtifacts.dataJson })
        .from(runArtifacts)
        .where(
          and(
            eq(runArtifacts.workspaceId, workspaceId),
            eq(runArtifacts.teamId, teamId),
            eq(runArtifacts.kind, REVIEW_FINDING_ARTIFACT_KIND)
          )
        )
    ])

    const entries: EnqueueEmbeddingSourceInput[] = [
      ...taskRows.map(row => ({
        workspaceId,
        sourceType: 'task',
        sourceId: row.id,
        parentType: 'task',
        parentId: row.id,
        ownerTeamId: teamId,
        now
      })),
      ...memoryRows.map(row => ({
        workspaceId,
        sourceType: 'memory',
        sourceId: row.id,
        parentType: 'memory',
        parentId: row.id,
        ownerTeamId: teamId,
        now
      })),
      ...decisionRows.map(row => ({
        workspaceId,
        sourceType: 'decision',
        sourceId: row.id,
        parentType: 'decision',
        parentId: row.id,
        ownerTeamId: teamId,
        now
      })),
      ...runOutputRows.map(row => ({
        workspaceId,
        sourceType: RUN_OUTPUT_SOURCE_TYPE,
        sourceId: row.id,
        parentType: RUN_ARTIFACT_PARENT_TYPE,
        parentId: row.id,
        ownerTeamId: teamId,
        now
      })),
      ...reviewFindingArtifactRows.flatMap(row =>
        reviewFindingEnqueueInputs({
          workspaceId,
          artifactId: row.id,
          ownerTeamId: teamId,
          data: row.dataJson,
          now
        })
      )
    ]

    if (entries.length === 0) return 0

    for (const embedder of activeEmbedders) {
      yield* upsertEmbeddingSourcesForEmbedderIn(db, embedder.id, entries)
    }

    return entries.length
  })

/**
 * Enqueues accepted child Memories and Decisions scoped to a moved Task or Repository under its new `ownerTeamId`.
 * Used when a parent moves OUT of an opted-out Private Team (where no `embedding_sources` rows existed to retarget).
 */
export const enqueueParentMovedOutEmbeddingSourcesIn = (
  db: EmbeddingDb,
  input: RetargetParentInput & { readonly now?: Date | undefined }
): Effect.Effect<void, Error> =>
  Effect.gen(function* () {
    if (input.ownerTeamId !== null) {
      const optedOut = yield* lockTeamsForShareIn(db, input.workspaceId, [input.ownerTeamId])

      if (optedOut.has(input.ownerTeamId)) return
    }

    const activeEmbedders = yield* db
      .select({ id: embedders.id })
      .from(embedders)
      .where(and(eq(embedders.workspaceId, input.workspaceId), ne(embedders.state, 'retired')))
      .orderBy(asc(embedders.id))
      .for('share')

    if (activeEmbedders.length === 0) return

    const memoryRows = yield* db
      .select({ id: memories.id })
      .from(memories)
      .where(
        and(
          eq(memories.workspaceId, input.workspaceId),
          eq(memories.status, 'accepted'),
          eq(memories.scopeType, input.parentType),
          eq(memories.scopeId, input.parentId)
        )
      )

    const decisionRows =
      input.parentType === 'task'
        ? yield* db
            .select({ id: decisions.id })
            .from(decisions)
            .where(
              and(
                eq(decisions.workspaceId, input.workspaceId),
                eq(decisions.scopeType, 'task'),
                eq(decisions.scopeId, input.parentId)
              )
            )
        : []

    const entries: EnqueueEmbeddingSourceInput[] = [
      ...memoryRows.map(row => ({
        workspaceId: input.workspaceId,
        sourceType: 'memory',
        sourceId: row.id,
        parentType: 'memory',
        parentId: row.id,
        ownerTeamId: input.ownerTeamId,
        now: input.now
      })),
      ...decisionRows.map(row => ({
        workspaceId: input.workspaceId,
        sourceType: 'decision',
        sourceId: row.id,
        parentType: 'decision',
        parentId: row.id,
        ownerTeamId: input.ownerTeamId,
        now: input.now
      }))
    ]

    if (entries.length === 0) return

    for (const embedder of activeEmbedders) {
      yield* upsertEmbeddingSourcesForEmbedderIn(db, embedder.id, entries)
    }
  })

export type EffectiveTeamResolution =
  | { readonly eligible: true; readonly effectiveTeamId: string | null }
  | { readonly eligible: false }

const resolveTeamIn = (
  db: EmbeddingDb,
  workspaceId: string,
  teamId: string
): Effect.Effect<EffectiveTeamResolution, Error> =>
  db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))
    .limit(1)
    .pipe(
      Effect.map(([row]) =>
        row === undefined ? { eligible: false as const } : { eligible: true as const, effectiveTeamId: row.id }
      )
    )

const resolveTaskTeamIn = (
  db: EmbeddingDb,
  workspaceId: string,
  taskId: string
): Effect.Effect<EffectiveTeamResolution, Error> =>
  db
    .select({ teamId: tasks.teamId })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
    .limit(1)
    .pipe(
      Effect.map(([row]) =>
        row === undefined ? { eligible: false as const } : { eligible: true as const, effectiveTeamId: row.teamId }
      )
    )

/**
 * Resolves the effective owning Team (or `null` for Workspace-owned) of a Memory from its scope.
 * Fails closed (`eligible: false`) for private or missing Missions/Visions, missing Teams/Tasks/repositories,
 * mismatched Workspace scopes, or unknown scope types.
 */
export const resolveMemoryEffectiveTeamIn = (
  db: EmbeddingDb,
  workspaceId: string,
  scopeType: string,
  scopeId: string
): Effect.Effect<EffectiveTeamResolution, Error> => {
  switch (scopeType) {
    case 'workspace':
      return Effect.succeed(scopeId === workspaceId ? { eligible: true, effectiveTeamId: null } : { eligible: false })
    case 'team':
      return resolveTeamIn(db, workspaceId, scopeId)
    case 'task':
      return resolveTaskTeamIn(db, workspaceId, scopeId)
    case 'repository':
      return db
        .select({ teamId: repoBindings.teamId })
        .from(repoBindings)
        .where(and(eq(repoBindings.id, scopeId), eq(repoBindings.workspaceId, workspaceId)))
        .limit(1)
        .pipe(
          Effect.map(([row]) =>
            row === undefined ? { eligible: false as const } : { eligible: true as const, effectiveTeamId: row.teamId }
          )
        )
    case 'mission':
      return db
        .select({ visibility: missions.visibility })
        .from(missions)
        .where(and(eq(missions.id, scopeId), eq(missions.workspaceId, workspaceId)))
        .limit(1)
        .pipe(
          Effect.map(([row]) =>
            row?.visibility === 'workspace'
              ? { eligible: true as const, effectiveTeamId: null }
              : { eligible: false as const }
          )
        )
    case 'vision':
      return db
        .select({ visibility: visions.visibility })
        .from(visions)
        .where(and(eq(visions.id, scopeId), eq(visions.workspaceId, workspaceId)))
        .limit(1)
        .pipe(
          Effect.map(([row]) =>
            row?.visibility === 'workspace'
              ? { eligible: true as const, effectiveTeamId: null }
              : { eligible: false as const }
          )
        )
    case 'loop':
    case 'kit':
      return Effect.succeed({ eligible: true, effectiveTeamId: null })
    default:
      return Effect.succeed({ eligible: false })
  }
}

/**
 * Resolves the effective owning Team (or `null` for Workspace-owned) of a Decision from its scope.
 * Fails closed (`eligible: false`) for missing Teams/Tasks, mismatched Workspace scopes, or unknown scope types.
 */
export const resolveDecisionEffectiveTeamIn = (
  db: EmbeddingDb,
  workspaceId: string,
  scopeType: string,
  scopeId: string
): Effect.Effect<EffectiveTeamResolution, Error> => {
  switch (scopeType) {
    case 'workspace':
      return Effect.succeed(scopeId === workspaceId ? { eligible: true, effectiveTeamId: null } : { eligible: false })
    case 'team':
      return resolveTeamIn(db, workspaceId, scopeId)
    case 'task':
      return resolveTaskTeamIn(db, workspaceId, scopeId)
    case 'kit':
      return Effect.succeed({ eligible: true, effectiveTeamId: null })
    default:
      return Effect.succeed({ eligible: false })
  }
}

/**
 * Deletes tracking rows and stored slices for a source inside an existing transaction.
 * Deletes `embedding_sources` first to maintain the `embedding_sources` -> `context_embeddings` lock order.
 */
export const deleteEmbeddingSourceIn = (db: EmbeddingDb, source: EmbeddingSourceRef, embedderId?: string) =>
  Effect.gen(function* () {
    yield* db
      .delete(embeddingSources)
      .where(
        and(
          eq(embeddingSources.workspaceId, source.workspaceId),
          eq(embeddingSources.sourceType, source.sourceType),
          eq(embeddingSources.sourceId, source.sourceId),
          embedderId === undefined ? undefined : eq(embeddingSources.embedderId, embedderId)
        )
      )

    yield* db
      .delete(contextEmbeddings)
      .where(
        and(
          eq(contextEmbeddings.workspaceId, source.workspaceId),
          eq(contextEmbeddings.sourceType, source.sourceType),
          eq(contextEmbeddings.sourceId, source.sourceId),
          embedderId === undefined ? undefined : eq(contextEmbeddings.embedderId, embedderId)
        )
      )
  })

/**
 * Deletes tracking rows and stored slices for every Memory scoped to a Mission or Vision.
 * Deletes `embedding_sources` first to maintain the `embedding_sources` -> `context_embeddings` lock order.
 */
export const deleteEmbeddingSourcesForMemoryScopeIn = (
  db: EmbeddingDb,
  workspaceId: string,
  scopeType: 'mission' | 'vision',
  scopeId: string
) =>
  Effect.gen(function* () {
    const memoryIds = sql`SELECT ${memories.id} FROM ${memories} WHERE ${memories.workspaceId} = ${workspaceId} AND ${memories.scopeType} = ${scopeType} AND ${memories.scopeId} = ${scopeId}`

    yield* db
      .delete(embeddingSources)
      .where(
        and(
          eq(embeddingSources.workspaceId, workspaceId),
          eq(embeddingSources.sourceType, 'memory'),
          sql`${embeddingSources.sourceId} IN (${memoryIds})`
        )
      )

    yield* db
      .delete(contextEmbeddings)
      .where(
        and(
          eq(contextEmbeddings.workspaceId, workspaceId),
          eq(contextEmbeddings.sourceType, 'memory'),
          sql`${contextEmbeddings.sourceId} IN (${memoryIds})`
        )
      )
  })

/**
 * Enqueues every accepted Memory scoped to a Mission or Vision as Workspace-owned (`ownerTeamId: null`).
 * Used when a Mission or Vision changes visibility from `'private'` to `'workspace'`.
 */
export const enqueueAcceptedMemoriesForScopeIn = (
  db: EmbeddingDb,
  input: {
    readonly workspaceId: string
    readonly scopeType: 'mission' | 'vision'
    readonly scopeId: string
    readonly now?: Date | undefined
  }
) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ id: memories.id })
      .from(memories)
      .where(
        and(
          eq(memories.workspaceId, input.workspaceId),
          eq(memories.scopeType, input.scopeType),
          eq(memories.scopeId, input.scopeId),
          eq(memories.status, 'accepted')
        )
      )

    if (rows.length === 0) return

    const activeEmbedders = yield* db
      .select({ id: embedders.id })
      .from(embedders)
      .where(and(eq(embedders.workspaceId, input.workspaceId), ne(embedders.state, 'retired')))
      .orderBy(asc(embedders.id))
      .for('share')

    if (activeEmbedders.length === 0) return

    const entries: EnqueueEmbeddingSourceInput[] = rows.map(row => ({
      workspaceId: input.workspaceId,
      sourceType: 'memory',
      sourceId: row.id,
      parentType: 'memory',
      parentId: row.id,
      ownerTeamId: null,
      now: input.now
    }))

    for (const embedder of activeEmbedders) {
      yield* upsertEmbeddingSourcesForEmbedderIn(db, embedder.id, entries)
    }
  })

const retargetSourceSet = {
  leaseWorkUnitId: null,
  generation: sql`CASE WHEN ${embeddingSources.leaseWorkUnitId} IS NOT NULL THEN ${embeddingSources.generation} + 1 ELSE ${embeddingSources.generation} END`
}

/**
 * Cancels leased embedding `work_units`, deletes matching `embedding_sources`, and deletes matching
 * `context_embeddings` in the global `work_units` -> `embedding_sources` -> `context_embeddings` lock order.
 * Any racing lease acquired after the initial scan is canceled with `SKIP LOCKED` to avoid AB-BA deadlocks with
 * `completeEmbeddingIn`.
 */
export const deleteAndCancelSourcesIn = (
  db: EmbeddingDb,
  sourceFilter: SQL | undefined,
  vectorFilter: SQL | undefined,
  now?: Date
) =>
  Effect.gen(function* () {
    const leasedRows = yield* db
      .selectDistinct({ leaseWorkUnitId: embeddingSources.leaseWorkUnitId })
      .from(embeddingSources)
      .where(and(sourceFilter, isNotNull(embeddingSources.leaseWorkUnitId)))

    const leasedIds = leasedRows.flatMap(row => (row.leaseWorkUnitId === null ? [] : [row.leaseWorkUnitId]))
    const cancelAt = now ?? (yield* currentDate)

    if (leasedIds.length > 0) yield* cancelEmbeddingWorkUnitsByIdsIn(db, leasedIds, cancelAt)

    const deletedRows = yield* db
      .delete(embeddingSources)
      .where(sourceFilter)
      .returning({ leaseWorkUnitId: embeddingSources.leaseWorkUnitId })

    const racingIds = deletedRows.flatMap(row =>
      row.leaseWorkUnitId !== null && !leasedIds.includes(row.leaseWorkUnitId) ? [row.leaseWorkUnitId] : []
    )

    if (racingIds.length > 0) {
      // Use SKIP LOCKED so we never acquire a blocking work_units lock after holding embedding_sources DELETE locks,
      // preventing AB-BA deadlocks with completeEmbeddingIn (work_units -> embedding_sources).
      // Any skipped unit is already inside completeEmbeddingIn, which sees the deleted source and writes zero vectors.
      yield* cancelEmbeddingWorkUnitsByIdsIn(db, racingIds, cancelAt, { skipLocked: true })
    }

    yield* db.delete(contextEmbeddings).where(vectorFilter)
  })

/**
 * Updates `owner_team_id` for a source (optionally scoped to one Embedder) in both `embedding_sources` and
 * `context_embeddings`, clearing any leased unit and incrementing `generation` when leased so an in-flight Runner
 * from the old Team is fenced out. When moving into an opted-out Private Team, cancels any leased embedding unit and
 * deletes both `embedding_sources` and `context_embeddings` in the `work_units` -> `embedding_sources` ->
 * `context_embeddings` lock order.
 * Call inside the same transaction as the source's own owner update (or when self-healing drift on an already-locked row).
 */
export const retargetEmbeddingSourceIn = (
  db: EmbeddingDb,
  source: EmbeddingSourceRef,
  ownerTeamId: string | null,
  embedderId?: string,
  now?: Date,
  options?: { readonly targetTeamOptedOut?: boolean }
) =>
  Effect.gen(function* () {
    const sourceFilter = and(
      eq(embeddingSources.workspaceId, source.workspaceId),
      eq(embeddingSources.sourceType, source.sourceType),
      eq(embeddingSources.sourceId, source.sourceId),
      embedderId === undefined ? undefined : eq(embeddingSources.embedderId, embedderId)
    )

    const vectorFilter = and(
      eq(contextEmbeddings.workspaceId, source.workspaceId),
      eq(contextEmbeddings.sourceType, source.sourceType),
      eq(contextEmbeddings.sourceId, source.sourceId),
      embedderId === undefined ? undefined : eq(contextEmbeddings.embedderId, embedderId)
    )

    const targetOptedOut =
      ownerTeamId === null
        ? false
        : options?.targetTeamOptedOut !== undefined
          ? options.targetTeamOptedOut
          : (yield* lockTeamsForShareIn(db, source.workspaceId, [ownerTeamId])).has(ownerTeamId)

    if (targetOptedOut) {
      yield* deleteAndCancelSourcesIn(db, sourceFilter, vectorFilter, now)

      return
    }

    yield* db
      .update(embeddingSources)
      .set({ ownerTeamId, ...retargetSourceSet })
      .where(sourceFilter)

    yield* db.update(contextEmbeddings).set({ ownerTeamId }).where(vectorFilter)
  })

export interface RetargetParentInput {
  readonly workspaceId: string
  readonly parentType: 'task' | 'repository'
  readonly parentId: string
  readonly ownerTeamId: string | null
  readonly now?: Date | undefined
}

/**
 * Updates `owner_team_id` for a moved parent (when `parentType === 'task'`) and every Memory or Decision scoped to it,
 * clearing any leased unit and incrementing `generation` when leased so an in-flight Runner from the old Team is
 * fenced out. When moving into an opted-out Private Team, cancels any leased embedding unit and deletes both
 * `embedding_sources` and `context_embeddings` in the `work_units` -> `embedding_sources` -> `context_embeddings`
 * lock order.
 * Call inside the same transaction as the parent's Team move.
 */
export const retargetParentEmbeddingSourcesIn = (db: EmbeddingDb, input: RetargetParentInput) =>
  Effect.gen(function* () {
    const scopeMatch = (
      sourceTypeCol: typeof embeddingSources.sourceType | typeof contextEmbeddings.sourceType,
      sourceIdCol: typeof embeddingSources.sourceId | typeof contextEmbeddings.sourceId
    ) =>
      input.parentType === 'task'
        ? or(
            and(eq(sourceTypeCol, 'task'), eq(sourceIdCol, input.parentId)),
            and(
              eq(sourceTypeCol, 'memory'),
              sql`${sourceIdCol} IN (SELECT ${memories.id} FROM ${memories} WHERE ${memories.workspaceId} = ${input.workspaceId} AND ${memories.scopeType} = 'task' AND ${memories.scopeId} = ${input.parentId})`
            ),
            and(
              eq(sourceTypeCol, 'decision'),
              sql`${sourceIdCol} IN (SELECT ${decisions.id} FROM ${decisions} WHERE ${decisions.workspaceId} = ${input.workspaceId} AND ${decisions.scopeType} = 'task' AND ${decisions.scopeId} = ${input.parentId})`
            )
          )
        : and(
            eq(sourceTypeCol, 'memory'),
            sql`${sourceIdCol} IN (SELECT ${memories.id} FROM ${memories} WHERE ${memories.workspaceId} = ${input.workspaceId} AND ${memories.scopeType} = 'repository' AND ${memories.scopeId} = ${input.parentId})`
          )

    const sourceFilter = and(
      eq(embeddingSources.workspaceId, input.workspaceId),
      scopeMatch(embeddingSources.sourceType, embeddingSources.sourceId)
    )

    const vectorFilter = and(
      eq(contextEmbeddings.workspaceId, input.workspaceId),
      scopeMatch(contextEmbeddings.sourceType, contextEmbeddings.sourceId)
    )

    const targetOptedOut =
      input.ownerTeamId === null
        ? false
        : (yield* lockTeamsForShareIn(db, input.workspaceId, [input.ownerTeamId])).has(input.ownerTeamId)

    if (targetOptedOut) {
      yield* deleteAndCancelSourcesIn(db, sourceFilter, vectorFilter, input.now)

      return
    }

    yield* db
      .update(embeddingSources)
      .set({ ownerTeamId: input.ownerTeamId, ...retargetSourceSet })
      .where(sourceFilter)

    yield* db.update(contextEmbeddings).set({ ownerTeamId: input.ownerTeamId }).where(vectorFilter)
  })
