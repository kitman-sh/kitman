import { and, asc, eq, ne, sql } from 'drizzle-orm'
import type * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import { contextEmbeddings, embedders, embeddingSources } from './schema'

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

/**
 * Updates `owner_team_id` for a source in both `embedding_sources` and `context_embeddings`.
 * Updates `embedding_sources` first to match the lock order used by claim/complete/delete paths.
 * Call inside the same transaction as the source's own owner update.
 */
export const retargetEmbeddingSourceIn = (db: EmbeddingDb, source: EmbeddingSourceRef, ownerTeamId: string | null) =>
  Effect.gen(function* () {
    yield* db
      .update(embeddingSources)
      .set({ ownerTeamId })
      .where(
        and(
          eq(embeddingSources.workspaceId, source.workspaceId),
          eq(embeddingSources.sourceType, source.sourceType),
          eq(embeddingSources.sourceId, source.sourceId)
        )
      )

    yield* db
      .update(contextEmbeddings)
      .set({ ownerTeamId })
      .where(
        and(
          eq(contextEmbeddings.workspaceId, source.workspaceId),
          eq(contextEmbeddings.sourceType, source.sourceType),
          eq(contextEmbeddings.sourceId, source.sourceId)
        )
      )
  })
