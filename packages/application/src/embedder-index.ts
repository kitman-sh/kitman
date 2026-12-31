import { MaxEmbedderDimensions } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import * as SqlClient from 'effect/sql/SqlClient'
import { ApplicationError } from './errors'

const IndexPrefix = 'context_embeddings_hnsw_'

const MaxPgIdentifierLength = 63

const HashSuffixLength = 16

/** Validates an Embedder id before using it in SQL identifiers, literals, or advisory locks. */
export const validateEmbedderId = (embedderId: string): Effect.Effect<string, ApplicationError> =>
  embedderId.length === 0 || embedderId.length > 200 || embedderId.includes('\0')
    ? Effect.fail(new ApplicationError('invalid_embedder_id', 'Embedder id must be 1-200 characters with no NUL byte'))
    : Effect.succeed(embedderId)

/** Validates Embedder vector dimensions against pgvector's HNSW halfvec limit (1..4000). */
export const validateEmbedderDimensions = (dimensions: number): Effect.Effect<number, ApplicationError> =>
  !Number.isInteger(dimensions) || dimensions < 1 || dimensions > MaxEmbedderDimensions
    ? Effect.fail(
        new ApplicationError(
          'invalid_embedder_dimensions',
          `Embedder dimensions must be an integer between 1 and ${MaxEmbedderDimensions}`
        )
      )
    : Effect.succeed(dimensions)

/** Quotes a PostgreSQL identifier safely, rejecting NUL bytes. */
export const quoteSqlIdentifier = (identifier: string): string => {
  if (identifier.length === 0 || identifier.includes('\0'))
    throw new Error('SQL identifier must be non-empty and contain no NUL bytes')

  return `"${identifier.replaceAll('"', '""')}"`
}

/** Quotes a PostgreSQL string literal safely using escape string syntax, independent of `standard_conforming_strings`. */
export const quoteSqlLiteral = (value: string): string => {
  if (value.includes('\0')) throw new Error('SQL string literal must contain no NUL bytes')

  return `E'${value.replaceAll('\\', '\\\\').replaceAll("'", "''")}'`
}

/** Formats and validates a vector as a pgvector literal matching `dimensions`. */
export const formatHalfvec = (vector: readonly number[], dimensions: number): Effect.Effect<string, ApplicationError> =>
  Effect.gen(function* () {
    yield* validateEmbedderDimensions(dimensions)

    if (vector.length !== dimensions)
      return yield* new ApplicationError(
        'invalid_embedding_vector',
        `Expected ${dimensions} dimensions, received ${vector.length}`
      )

    for (const component of vector)
      if (!Number.isFinite(component))
        return yield* new ApplicationError('invalid_embedding_vector', 'Embedding vector values must be finite numbers')

    return `[${vector.join(',')}]`
  })

/**
 * Deterministic, collision-resistant PostgreSQL index name derived from `embedderId`.
 * Always matches `^[a-z0-9_]+$` and fits within PostgreSQL's 63-byte identifier limit.
 */
export const embedderIndexName = (embedderId: string): string => {
  if (embedderId.length === 0 || embedderId.includes('\0'))
    throw new Error('Embedder id must be non-empty and contain no NUL bytes')

  const hash = digestSha256(embedderId, 'hex').slice(0, HashSuffixLength)
  const slugMax = MaxPgIdentifierLength - IndexPrefix.length - 1 - HashSuffixLength

  const slug = embedderId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, slugMax)

  return slug.length > 0 ? `${IndexPrefix}${slug}_${hash}` : `${IndexPrefix}${hash}`
}

/** Pattern matching identifiers produced by `embedderIndexName(embedderId)`, including a slug truncated at `_`. */
export const embedderIndexNamePattern = /^context_embeddings_hnsw_(?:[a-z0-9][a-z0-9_]{0,21}_)?[a-f0-9]{16}$/u

/** Returns true only for identifiers matching `embedderIndexName`'s exact format and 63-byte PostgreSQL limit. */
export const isEmbedderIndexName = (indexName: string): boolean =>
  indexName.length <= MaxPgIdentifierLength && embedderIndexNamePattern.test(indexName)

export interface EnsureEmbedderIndexResult {
  readonly indexName: string
  readonly status: 'existing' | 'created' | 'rebuilt'
}

export interface DropEmbedderIndexResult {
  readonly indexName: string
  readonly dropped: boolean
}

export interface ReconcileEmbedderIndexesResult {
  readonly dropped: readonly string[]
}

export interface EmbedderIndexValue {
  /**
   * Ensures the per-Embedder partial HNSW index exists and is valid, under a session-level advisory lock.
   * Drops an invalid index left by an interrupted `CREATE INDEX CONCURRENTLY` and recreates it.
   * Must be called outside a transaction block.
   */
  readonly ensure: (input: {
    readonly embedderId: string
    readonly dimensions: number
  }) => Effect.Effect<EnsureEmbedderIndexResult, Error>
  /**
   * Drops the per-Embedder partial HNSW index concurrently under the same per-Embedder advisory lock.
   * Must be called outside a transaction block.
   */
  readonly drop: (input: { readonly embedderId: string }) => Effect.Effect<DropEmbedderIndexResult, Error>
  /**
   * Drops every per-Embedder HNSW index on `context_embeddings` whose Embedder row no longer exists.
   * Strictly validates index names against `isEmbedderIndexName` so non-Embedder indexes are never touched.
   * Must be called outside a transaction block.
   */
  readonly reconcileOrphaned: Effect.Effect<ReconcileEmbedderIndexesResult, Error>
}

export class EmbedderIndex extends Context.Service<EmbedderIndex, EmbedderIndexValue>()('EmbedderIndex') {}

const withEmbedderLock = <A, E, R>(
  client: SqlClient.SqlClient,
  embedderId: string,
  use: (conn: Effect.Success<typeof client.reserve>) => Effect.Effect<A, E, R>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const conn = yield* client.reserve
      const lockKey = `kitman:embedder_index:${embedderId}`

      return yield* Effect.acquireUseRelease(
        conn.execute('SELECT pg_advisory_lock(hashtextextended($1, 0))', [lockKey], undefined),
        () => use(conn),
        () => Effect.ignore(conn.execute('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [lockKey], undefined))
      )
    })
  )

const readIndexState = (
  conn: Effect.Success<SqlClient.SqlClient['reserve']>,
  indexName: string
): Effect.Effect<{ readonly valid: boolean } | undefined, Error> =>
  conn
    .execute(
      `SELECT i.indisvalid AS valid
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       JOIN pg_index i ON i.indexrelid = c.oid
       WHERE n.nspname = current_schema()
         AND c.relname = $1
         AND i.indrelid = to_regclass(format('%I.context_embeddings', current_schema()))`,
      [indexName],
      undefined
    )
    .pipe(
      Effect.map(rows => {
        const row = rows[0]

        if (!Predicate.isObject(row) || !Predicate.hasProperty(row, 'valid')) return undefined

        return { valid: row.valid === true }
      })
    )

/** Constructs an `EmbedderIndex` bound to the given `SqlClient`. */
export const makeEmbedderIndex = (client: SqlClient.SqlClient): EmbedderIndexValue =>
  EmbedderIndex.of({
    ensure: ({ embedderId, dimensions }) =>
      Effect.gen(function* () {
        const validId = yield* validateEmbedderId(embedderId)
        const validDimensions = yield* validateEmbedderDimensions(dimensions)
        const indexName = embedderIndexName(validId)
        const quotedIndex = quoteSqlIdentifier(indexName)
        const quotedEmbedder = quoteSqlLiteral(validId)

        return yield* withEmbedderLock(client, validId, conn =>
          Effect.gen(function* () {
            const existing = yield* readIndexState(conn, indexName)

            if (existing?.valid === true) return { indexName, status: 'existing' as const }

            const replacedInvalid = existing !== undefined && !existing.valid

            if (replacedInvalid)
              yield* conn.executeUnprepared(`DROP INDEX CONCURRENTLY IF EXISTS ${quotedIndex}`, [], undefined)

            yield* conn.executeUnprepared(
              `CREATE INDEX CONCURRENTLY ${quotedIndex} ON "context_embeddings" USING hnsw ((("embedding"::halfvec(${validDimensions}))) halfvec_cosine_ops) WHERE "embedder_id" = ${quotedEmbedder}`,
              [],
              undefined
            )

            return { indexName, status: replacedInvalid ? ('rebuilt' as const) : ('created' as const) }
          })
        )
      }),
    drop: ({ embedderId }) =>
      Effect.gen(function* () {
        const validId = yield* validateEmbedderId(embedderId)
        const indexName = embedderIndexName(validId)
        const quotedIndex = quoteSqlIdentifier(indexName)

        return yield* withEmbedderLock(client, validId, conn =>
          Effect.gen(function* () {
            const existing = yield* readIndexState(conn, indexName)

            if (existing === undefined) return { indexName, dropped: false }

            yield* conn.executeUnprepared(`DROP INDEX CONCURRENTLY IF EXISTS ${quotedIndex}`, [], undefined)

            return { indexName, dropped: true }
          })
        )
      }),
    reconcileOrphaned: Effect.scoped(
      Effect.gen(function* () {
        const conn = yield* client.reserve

        // Read candidate indexes before live Embedder ids: any Embedder inserted after the index read is absent
        // from the candidate list, while any Embedder whose index was already present is visible in the id read.
        const candidateRows = yield* conn.execute(
          `SELECT c.relname AS index_name
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
           JOIN pg_index i ON i.indexrelid = c.oid
           JOIN pg_am am ON am.oid = c.relam
           WHERE n.nspname = current_schema()
             AND i.indrelid = to_regclass(format('%I.context_embeddings', current_schema()))
             AND am.amname = 'hnsw'
             AND c.relname LIKE $1 ESCAPE '\\'
           ORDER BY c.relname`,
          [`${IndexPrefix.replaceAll('_', '\\_')}%`],
          undefined
        )

        const candidateNames = candidateRows.flatMap(row =>
          Predicate.isObject(row) &&
          Predicate.hasProperty(row, 'index_name') &&
          Predicate.isString(row.index_name) &&
          isEmbedderIndexName(row.index_name)
            ? [row.index_name]
            : []
        )

        if (candidateNames.length === 0) return { dropped: [] }

        const liveRows = yield* conn.execute('SELECT id FROM embedders', [], undefined)

        const liveIndexNames = new Set(
          liveRows.flatMap(row =>
            Predicate.isObject(row) && Predicate.hasProperty(row, 'id') && Predicate.isString(row.id)
              ? [embedderIndexName(row.id)]
              : []
          )
        )

        const orphaned = candidateNames.filter(name => !liveIndexNames.has(name))
        const dropped: string[] = []

        for (const indexName of orphaned) {
          if (!isEmbedderIndexName(indexName)) continue
          yield* conn.executeUnprepared(
            `DROP INDEX CONCURRENTLY IF EXISTS ${quoteSqlIdentifier(indexName)}`,
            [],
            undefined
          )
          dropped.push(indexName)
        }

        return { dropped }
      })
    )
  })

export const EmbedderIndexLive = Layer.effect(EmbedderIndex, Effect.map(SqlClient.SqlClient, makeEmbedderIndex))
