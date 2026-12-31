import { createId } from '@kitman/core'
import { contextEmbeddings, embeddingSources } from '@kitman/db'
import { retargetEmbeddingSourceIn, type EmbeddingSourceRef } from '@kitman/db/embeddings'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { formatHalfvec, quoteSqlLiteral, validateEmbedderDimensions, validateEmbedderId } from './embedder-index'
import { ApplicationError } from './errors'
import type { Transaction } from './program-journal'

declare const embeddingCursorBrand: unique symbol

/**
 * Opaque continuation handle for `EmbeddingStore.nearest`.
 * Distance and key state are stored privately inside `packages/application` and never exposed on this value.
 */
export interface EmbeddingCursor {
  readonly [embeddingCursorBrand]: 'EmbeddingCursor'
}

interface EmbeddingCursorState {
  readonly embedderId: string
  readonly workspaceId: string
  readonly dimensions: number
  readonly kinds: readonly string[]
  readonly distance: string
  readonly sourceType: string
  readonly sourceId: string
  readonly sliceId: string
}

const cursorStates = new WeakMap<EmbeddingCursor, EmbeddingCursorState>()

const normalizeKinds = (kinds: readonly string[]): readonly string[] => [...new Set(kinds)].sort()

const sameKinds = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((kind, index) => kind === b[index])

const makeCursor = (state: EmbeddingCursorState): EmbeddingCursor => {
  // SAFETY: Empty frozen object carries the unique brand symbol; state lives exclusively in `cursorStates`.
  const token = Object.freeze({}) as EmbeddingCursor

  cursorStates.set(token, state)

  return token
}

const readCursor = (
  cursor: EmbeddingCursor | undefined,
  embedderId: string,
  workspaceId: string,
  dimensions: number,
  kinds: readonly string[]
): Effect.Effect<EmbeddingCursorState | undefined, ApplicationError> => {
  if (cursor === undefined) return Effect.undefined

  const state = cursorStates.get(cursor)

  if (
    state === undefined ||
    state.embedderId !== embedderId ||
    state.workspaceId !== workspaceId ||
    state.dimensions !== dimensions ||
    !sameKinds(state.kinds, kinds)
  )
    return Effect.fail(new ApplicationError('invalid_embedding_cursor', 'Embedding continuation cursor is invalid'))

  return Effect.succeed(state)
}

export interface EmbeddingSourceInput extends EmbeddingSourceRef {
  readonly parentType: string
  readonly parentId: string
  readonly ownerTeamId: string | null
}

export interface EmbeddingEmbedderRef {
  readonly embedderId: string
  readonly dimensions: number
  readonly slicerVersion: string
}

export interface EmbeddingSliceInput {
  readonly sliceKind: string
  readonly sliceId: string
  readonly contentHash: string
  readonly embedding: readonly number[]
}

/** Ranked slice reference returned by `EmbeddingStore.nearest`. Carries no distance or similarity score. */
export interface EmbeddingSliceRef {
  readonly sourceType: string
  readonly sourceId: string
  readonly sliceKind: string
  readonly sliceId: string
  readonly ownerTeamId: string | null
  readonly parentType: string
  readonly parentId: string
  readonly contentHash: string
  readonly slicerVersion: string
}

export interface EmbeddingNearestInput {
  readonly embedderId: string
  readonly dimensions: number
  readonly vector: readonly number[]
  readonly workspaceId: string
  readonly visibleTeamIds: readonly string[]
  readonly kinds: readonly string[]
  readonly sourcePredicate?: SQL | undefined
  readonly limit: number
  readonly after?: EmbeddingCursor | undefined
}

export interface EmbeddingNearestPage {
  readonly slices: readonly EmbeddingSliceRef[]
  readonly cursor: EmbeddingCursor | undefined
  readonly exhausted: boolean
}

export interface EmbeddingStoreValue {
  /** Replaces all stored slices for `(embedder, source)` in a single transaction. */
  readonly replaceSlices: (
    source: EmbeddingSourceInput,
    embedder: EmbeddingEmbedderRef,
    slices: readonly EmbeddingSliceInput[]
  ) => Effect.Effect<void, Error>
  /** Deletes stored slices (and tracking rows) for a source, optionally scoped to one Embedder. */
  readonly deleteSource: (source: EmbeddingSourceRef, embedderId?: string) => Effect.Effect<void, Error>
  /** Updates `owner_team_id` in both `context_embeddings` and `embedding_sources` in one transaction. */
  readonly retarget: (source: EmbeddingSourceRef, ownerTeamId: string | null) => Effect.Effect<void, Error>
  /**
   * Returns up to `limit` nearest slice references for one Embedder using `hnsw.iterative_scan = relaxed_order`
   * with `owner_team_id` pre-filtering, reordered by exact distance then `(source_type, source_id, slice_id)`.
   */
  readonly nearest: (input: EmbeddingNearestInput) => Effect.Effect<EmbeddingNearestPage, Error>
}

export class EmbeddingStore extends Context.Service<EmbeddingStore, EmbeddingStoreValue>()('EmbeddingStore') {}

interface NearestRow {
  readonly source_type: string
  readonly source_id: string
  readonly slice_kind: string
  readonly slice_id: string
  readonly owner_team_id: string | null
  readonly parent_type: string
  readonly parent_id: string
  readonly content_hash: string
  readonly slicer_version: string
  readonly distance: string
}

/** Replaces all stored slices for `(embedder, source)` inside an existing transaction. */
export const replaceSlicesIn = (
  tx: Transaction,
  source: EmbeddingSourceInput,
  embedder: EmbeddingEmbedderRef,
  slices: readonly EmbeddingSliceInput[]
) =>
  Effect.gen(function* () {
    const validEmbedderId = yield* validateEmbedderId(embedder.embedderId)
    const validDimensions = yield* validateEmbedderDimensions(embedder.dimensions)

    for (const slice of slices) yield* formatHalfvec(slice.embedding, validDimensions)

    yield* tx
      .delete(contextEmbeddings)
      .where(
        and(
          eq(contextEmbeddings.embedderId, validEmbedderId),
          eq(contextEmbeddings.workspaceId, source.workspaceId),
          eq(contextEmbeddings.sourceType, source.sourceType),
          eq(contextEmbeddings.sourceId, source.sourceId)
        )
      )

    if (slices.length === 0) return

    yield* tx.insert(contextEmbeddings).values(
      slices.map(slice => ({
        id: createId(),
        workspaceId: source.workspaceId,
        ownerTeamId: source.ownerTeamId,
        embedderId: validEmbedderId,
        sourceType: source.sourceType,
        sourceId: source.sourceId,
        parentType: source.parentType,
        parentId: source.parentId,
        sliceKind: slice.sliceKind,
        sliceId: slice.sliceId,
        contentHash: slice.contentHash,
        slicerVersion: embedder.slicerVersion,
        embedding: slice.embedding
      }))
    )
  })

/**
 * Deletes tracking rows and stored slices for a source inside an existing transaction.
 * Deletes `embedding_sources` first to maintain the `embedding_sources` -> `context_embeddings` lock order.
 */
export const deleteSourceIn = (tx: Transaction, source: EmbeddingSourceRef, embedderId?: string) =>
  Effect.gen(function* () {
    yield* tx
      .delete(embeddingSources)
      .where(
        and(
          eq(embeddingSources.workspaceId, source.workspaceId),
          eq(embeddingSources.sourceType, source.sourceType),
          eq(embeddingSources.sourceId, source.sourceId),
          embedderId === undefined ? undefined : eq(embeddingSources.embedderId, embedderId)
        )
      )

    yield* tx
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

export const EmbeddingStoreLive = Layer.effect(
  EmbeddingStore,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    return EmbeddingStore.of({
      replaceSlices: (source, embedder, slices) => db.transaction(tx => replaceSlicesIn(tx, source, embedder, slices)),

      deleteSource: (source, embedderId) => db.transaction(tx => deleteSourceIn(tx, source, embedderId)),

      retarget: (source, ownerTeamId) => db.transaction(tx => retargetEmbeddingSourceIn(tx, source, ownerTeamId)),

      nearest: input =>
        Effect.gen(function* () {
          const validEmbedderId = yield* validateEmbedderId(input.embedderId)
          const validDimensions = yield* validateEmbedderDimensions(input.dimensions)
          const vectorLiteral = yield* formatHalfvec(input.vector, validDimensions)

          if (!Number.isInteger(input.limit) || input.limit < 1)
            return yield* new ApplicationError('invalid_embedding_limit', 'Limit must be a positive integer')

          const sortedKinds = normalizeKinds(input.kinds)
          const after = yield* readCursor(input.after, validEmbedderId, input.workspaceId, validDimensions, sortedKinds)

          if (sortedKinds.length === 0) return { slices: [], cursor: undefined, exhausted: true }

          const dimsSql = sql.raw(String(validDimensions))
          const embedderLiteralSql = sql.raw(quoteSqlLiteral(validEmbedderId))
          const distanceExpr = sql`((embedding::halfvec(${dimsSql})) <=> ${vectorLiteral}::halfvec(${dimsSql}))`

          const teamFilter =
            input.visibleTeamIds.length === 0
              ? sql`owner_team_id IS NULL`
              : sql`(owner_team_id IS NULL OR owner_team_id IN (${sql.join(
                  input.visibleTeamIds.map(id => sql`${id}`),
                  sql`, `
                )}))`

          const kindsFilter = sql`source_type IN (${sql.join(
            input.kinds.map(kind => sql`${kind}`),
            sql`, `
          )})`

          const predicateFilter = input.sourcePredicate === undefined ? sql`` : sql`AND (${input.sourcePredicate})`

          const afterFilter =
            after === undefined
              ? sql``
              : sql`AND (
                  ${distanceExpr} > ${after.distance}::float8
                  OR (
                    ${distanceExpr} = ${after.distance}::float8
                    AND (source_type, source_id, slice_id) > (${after.sourceType}, ${after.sourceId}, ${after.sliceId})
                  )
                )`

          const rows = yield* db.transaction(tx =>
            Effect.gen(function* () {
              // KIT-868 specifies `relaxed_order` (matching `strict_order` index plans on pgvector 0.8.7 while
              // avoiding strict-order recall/latency overhead). Trade-off: `relaxed_order` can emit tuples slightly
              // out of distance order across iterative batches, which may cause `FETCH FIRST ... WITH TIES` to stop
              // before a later batch's tied row and `afterFilter` to skip it across pages.
              yield* tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`)

              const result = yield* tx.execute<NearestRow>(sql`
                WITH relaxed_results AS MATERIALIZED (
                  SELECT
                    source_type,
                    source_id,
                    slice_kind,
                    slice_id,
                    owner_team_id,
                    parent_type,
                    parent_id,
                    content_hash,
                    slicer_version,
                    ${distanceExpr} AS distance
                  FROM context_embeddings
                  WHERE embedder_id = ${embedderLiteralSql}
                    AND workspace_id = ${input.workspaceId}
                    AND ${teamFilter}
                    AND ${kindsFilter}
                    ${predicateFilter}
                    ${afterFilter}
                  ORDER BY ${distanceExpr} ASC
                  FETCH FIRST ${input.limit} ROWS WITH TIES
                )
                SELECT
                  source_type,
                  source_id,
                  slice_kind,
                  slice_id,
                  owner_team_id,
                  parent_type,
                  parent_id,
                  content_hash,
                  slicer_version,
                  distance::text AS distance
                FROM relaxed_results
                ORDER BY distance + 0 ASC, source_type ASC, source_id ASC, slice_id ASC
              `)

              return result.rows
            })
          )

          const exhausted = rows.length < input.limit
          const pageRows = rows.slice(0, input.limit)
          const last = pageRows.at(-1)

          const slices: readonly EmbeddingSliceRef[] = pageRows.map(row => ({
            sourceType: row.source_type,
            sourceId: row.source_id,
            sliceKind: row.slice_kind,
            sliceId: row.slice_id,
            ownerTeamId: row.owner_team_id,
            parentType: row.parent_type,
            parentId: row.parent_id,
            contentHash: row.content_hash,
            slicerVersion: row.slicer_version
          }))

          const cursor =
            exhausted || last === undefined
              ? undefined
              : makeCursor({
                  embedderId: validEmbedderId,
                  workspaceId: input.workspaceId,
                  dimensions: validDimensions,
                  kinds: sortedKinds,
                  distance: last.distance,
                  sourceType: last.source_type,
                  sourceId: last.source_id,
                  sliceId: last.slice_id
                })

          return { slices, cursor, exhausted }
        })
    })
  })
)
