import { and, eq } from 'drizzle-orm'
import type * as PgDrizzle from 'drizzle-orm/effect-postgres'
import * as Effect from 'effect/Effect'
import { contextEmbeddings, embeddingSources } from './schema'

type Database = Effect.Success<ReturnType<typeof PgDrizzle.makeWithDefaults>>

export type EmbeddingDb = Database | Parameters<Parameters<Database['transaction']>[0]>[0]

/** Identifies one embeddable source within a Workspace. */
export interface EmbeddingSourceRef {
  readonly workspaceId: string
  readonly sourceType: string
  readonly sourceId: string
}

/**
 * Updates `owner_team_id` for a source in both `context_embeddings` and `embedding_sources`.
 * Call inside the same transaction as the source's own owner update.
 */
export const retargetEmbeddingSourceIn = (db: EmbeddingDb, source: EmbeddingSourceRef, ownerTeamId: string | null) =>
  Effect.gen(function* () {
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
  })
