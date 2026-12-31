import { and, asc, eq, ne, or, sql } from 'drizzle-orm'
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
  tasks,
  teams,
  visions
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

/**
 * Upserts `embedding_sources` for a batch of sources belonging to one Embedder, using the same coalescing rules as
 * `enqueueEmbeddingSourceIn` (`pending` vs `stale`, `generation + 1`, keeps `enqueued_at` when already queued).
 * Callers must already hold a `FOR SHARE` lock on the non-retired `embedders` row inside the same transaction.
 */
export const upsertEmbeddingSourcesForEmbedderIn = (
  db: EmbeddingDb,
  embedderId: string,
  inputs: readonly EnqueueEmbeddingSourceInput[]
) => {
  if (inputs.length === 0) return Effect.void

  const deduped = new Map<string, EnqueueEmbeddingSourceInput>()

  for (const input of inputs) deduped.set(`${input.sourceType}\0${input.sourceId}`, input)

  return db
    .insert(embeddingSources)
    .values(
      [...deduped.values()].map(input => ({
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
    )
    .onConflictDoUpdate({
      target: [embeddingSources.embedderId, embeddingSources.sourceType, embeddingSources.sourceId],
      set: embeddingSourceConflictSet
    })
}

/**
 * Upserts `embedding_sources` for every non-retired Embedder in the Workspace, taking a `SHARE` lock on those
 * `embedders` rows so activation/backfill sees consistent rows.
 * - `status` is `'pending'` when the source has no stored vectors for that Embedder, `'stale'` when it does.
 * - `generation` increments on conflict.
 * - `enqueued_at` is kept when already queued (`pending` or `stale`).
 * - A Workspace with no non-retired Embedder enqueues nothing.
 * Call inside the same transaction as the source's own write.
 */
export const enqueueEmbeddingSourceIn = (db: EmbeddingDb, input: EnqueueEmbeddingSourceInput) =>
  Effect.gen(function* () {
    const activeEmbedders = yield* db
      .select({ id: embedders.id })
      .from(embedders)
      .where(and(eq(embedders.workspaceId, input.workspaceId), ne(embedders.state, 'retired')))
      .orderBy(asc(embedders.id))
      .for('share')

    if (activeEmbedders.length === 0) return

    const enqueuedAt = input.now ?? sql`now()`

    yield* db
      .insert(embeddingSources)
      .values(
        activeEmbedders.map(embedder => ({
          workspaceId: input.workspaceId,
          embedderId: embedder.id,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          parentType: input.parentType,
          parentId: input.parentId,
          ownerTeamId: input.ownerTeamId,
          status: 'pending' as const,
          generation: 1n,
          enqueuedAt
        }))
      )
      .onConflictDoUpdate({
        target: [embeddingSources.embedderId, embeddingSources.sourceType, embeddingSources.sourceId],
        set: embeddingSourceConflictSet
      })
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
 * Updates `owner_team_id` for a source (optionally scoped to one Embedder) in both `embedding_sources` and
 * `context_embeddings`, clearing any leased unit and incrementing `generation` when leased so an in-flight Runner
 * from the old Team is fenced out.
 * Updates `embedding_sources` first to match the lock order used by claim/complete/delete paths.
 * Call inside the same transaction as the source's own owner update (or when self-healing drift on an already-locked row).
 */
export const retargetEmbeddingSourceIn = (
  db: EmbeddingDb,
  source: EmbeddingSourceRef,
  ownerTeamId: string | null,
  embedderId?: string
) =>
  Effect.gen(function* () {
    yield* db
      .update(embeddingSources)
      .set({ ownerTeamId, ...retargetSourceSet })
      .where(
        and(
          eq(embeddingSources.workspaceId, source.workspaceId),
          eq(embeddingSources.sourceType, source.sourceType),
          eq(embeddingSources.sourceId, source.sourceId),
          embedderId === undefined ? undefined : eq(embeddingSources.embedderId, embedderId)
        )
      )

    yield* db
      .update(contextEmbeddings)
      .set({ ownerTeamId })
      .where(
        and(
          eq(contextEmbeddings.workspaceId, source.workspaceId),
          eq(contextEmbeddings.sourceType, source.sourceType),
          eq(contextEmbeddings.sourceId, source.sourceId),
          embedderId === undefined ? undefined : eq(contextEmbeddings.embedderId, embedderId)
        )
      )
  })

export interface RetargetParentInput {
  readonly workspaceId: string
  readonly parentType: 'task' | 'repository'
  readonly parentId: string
  readonly ownerTeamId: string | null
}

/**
 * Updates `owner_team_id` for a moved parent (when `parentType === 'task'`) and every Memory or Decision scoped to it,
 * clearing any leased unit and incrementing `generation` when leased so an in-flight Runner from the old Team is
 * fenced out. Updates `embedding_sources` first to match the `embedding_sources` -> `context_embeddings` lock order.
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

    yield* db
      .update(embeddingSources)
      .set({ ownerTeamId: input.ownerTeamId, ...retargetSourceSet })
      .where(
        and(
          eq(embeddingSources.workspaceId, input.workspaceId),
          scopeMatch(embeddingSources.sourceType, embeddingSources.sourceId)
        )
      )

    yield* db
      .update(contextEmbeddings)
      .set({ ownerTeamId: input.ownerTeamId })
      .where(
        and(
          eq(contextEmbeddings.workspaceId, input.workspaceId),
          scopeMatch(contextEmbeddings.sourceType, contextEmbeddings.sourceId)
        )
      )
  })
