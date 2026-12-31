import {
  createId,
  SimilarDefaultLimit,
  SimilarLegDepth,
  SimilarMaxLimit,
  SimilarRrfK,
  type SimilarClickInput,
  type SimilarClickRecord,
  type SimilarClickResult,
  type SimilarFilter,
  type SimilarImpressionRef,
  type SimilarInput,
  type SimilarItem,
  type SimilarKind,
  type SimilarLexicalReason,
  type SimilarMatchedBy,
  type SimilarMode,
  type SimilarOwner,
  type SimilarResult,
  type SimilarScope
} from '@kitman/core'
import { digestSha256, hmacSha256, timingSafeEqualText } from '@kitman/core/crypto'
import { decodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { contextEmbeddings, embedders, runArtifacts, runs, similarClicks, similarImpressions, teams } from '@kitman/db'
import {
  isTeamEmbeddingOptedOutIn,
  REVIEW_FINDING_ARTIFACT_KIND,
  REVIEW_FINDING_SOURCE_TYPE
} from '@kitman/db/embeddings'
import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, ne, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Option from 'effect/Option'
import { KitmanDb, type KitmanDbValue } from './db'
import { EmbeddingStore, type EmbeddingCursor, type EmbeddingStoreValue } from './embedding-store'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import { QueryEmbedding, type QueryEmbeddingActor, type QueryEmbeddingValue } from './query-embedding'

const SimilarCursorVersion = 1

const MinPageFetch = 32

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

/** Authorized source record returned by a kind handler's reader. */
export interface SimilarSourceRecord {
  readonly kind: SimilarKind
  readonly id: string
  readonly title: string
  readonly owner: SimilarOwner
  readonly ownerTeamId: string | null
  readonly link: string
  /** Joined searchable text used for the lexical leg when this source is the seed. */
  readonly text: string
}

export interface SimilarLexicalCursor {
  readonly rank: number
  readonly id: string
}

export interface SimilarLexicalQuery {
  readonly workspaceId: string
  readonly scope: SimilarScope
  readonly text: string
  readonly exclude?: { readonly kind: SimilarKind; readonly id: string } | undefined
  readonly filter?: SimilarFilter | undefined
  readonly limit: number
  readonly after?: SimilarLexicalCursor | undefined
}

export interface SimilarLexicalHit {
  readonly kind: SimilarKind
  readonly id: string
  /** Postgres full-text rank score (`float8`), higher is better. Internal only; never returned by `similar()`. */
  readonly rank: number
  /** Optional kind-specific tie-breaker used when `rank` ties (e.g. `ordinal` within a `review_finding` artifact). */
  readonly tieBreak?: string | undefined
}

/** Normalizes a source label/excerpt for `SimilarItem.title` within the 500-character contract ceiling. */
export const formatSimilarTitle = (text: string, fallback: string): string => {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const chosen = normalized.length > 0 ? normalized : fallback

  return chosen.length <= 500 ? chosen : `${chosen.slice(0, 497)}...`
}

/** Builds a `LATERAL` subquery yielding an OR-ed English `tsquery` from the deduplicated lexemes of `text`. */
export const similarOrTsQuery = (text: string): SQL => sql`
  LATERAL (
    SELECT string_agg(format('%L', lexeme), ' | ')::tsquery AS tsq
    FROM unnest(tsvector_to_array(to_tsvector('english', ${text}))) AS lexeme
  ) AS query
`

/**
 * Registry contract for a source kind served by `similar()`.
 * KIT-879 registers `task`; KIT-880 registers `memory`, `decision`, `run_output`, and `review_finding`.
 */
export interface SimilarKindHandler {
  readonly kind: SimilarKind
  /**
   * Reads a single source through its live reader under the caller's `TeamReader`.
   * Missing, wrong-Workspace, and unreadable MUST all return `undefined`.
   */
  readonly read: (input: {
    readonly workspaceId: string
    readonly id: string
  }) => Effect.Effect<SimilarSourceRecord | undefined, Error>
  /**
   * Optional batch reader for candidate authorization re-reads. Defaults to calling `read` per id.
   * Missing, wrong-Workspace, and unreadable IDs MUST be omitted from the returned map.
   */
  readonly readMany?: (input: {
    readonly workspaceId: string
    readonly ids: readonly string[]
  }) => Effect.Effect<ReadonlyMap<string, SimilarSourceRecord>, Error>
  /**
   * Queries lexical candidates inside `scope`, excluding `exclude`, ordered by `rank DESC, id ASC`.
   */
  readonly lexical: (input: SimilarLexicalQuery) => Effect.Effect<readonly SimilarLexicalHit[], Error>
}

export interface SimilarKindRegistryValue {
  readonly get: (kind: string) => SimilarKindHandler | undefined
  readonly kinds: () => readonly SimilarKind[]
}

export class SimilarKindRegistry extends Context.Service<SimilarKindRegistry, SimilarKindRegistryValue>()(
  'SimilarKindRegistry'
) {}

export const makeSimilarKindRegistry = (handlers: readonly SimilarKindHandler[]): SimilarKindRegistryValue => {
  const byKind = new Map<string, SimilarKindHandler>()

  for (const handler of handlers) {
    if (byKind.has(handler.kind)) {
      throw new Error(`Duplicate similar kind handler: ${handler.kind}`)
    }

    byKind.set(handler.kind, handler)
  }

  return {
    get: kind => byKind.get(kind),
    kinds: () => [...byKind.values()].map(handler => handler.kind)
  }
}

export const SimilarKindRegistryLive = (handlers: readonly SimilarKindHandler[]): Layer.Layer<SimilarKindRegistry> =>
  Layer.succeed(SimilarKindRegistry, makeSimilarKindRegistry(handlers))

export interface SimilarSeedVector {
  readonly sliceId: string
  readonly vector: readonly number[]
}

export interface SimilarSeedVectorReader {
  readonly readSeedVectors: (input: {
    readonly embedderId: string
    readonly workspaceId: string
    readonly kind: SimilarKind
    readonly id: string
  }) => Effect.Effect<readonly SimilarSeedVector[], Error>
}

export interface SimilarServiceInput extends SimilarInput {
  readonly workspaceId: string
  readonly actor: QueryEmbeddingActor
}

export interface SimilarClickServiceInput extends SimilarClickInput {
  readonly workspaceId: string
  readonly actor: QueryEmbeddingActor
}

export interface SimilarServiceValue {
  readonly find: (input: SimilarServiceInput) => Effect.Effect<SimilarResult, Error>
  readonly recordClick: (input: SimilarClickServiceInput) => Effect.Effect<SimilarClickResult, Error>
}

export class SimilarService extends Context.Service<SimilarService, SimilarServiceValue>()('SimilarService') {}

const toClickRecord = (row: typeof similarClicks.$inferSelect): SimilarClickRecord => ({
  id: row.id,
  workspaceId: row.workspaceId,
  impressionId: row.impressionId,
  actorType: row.actorType,
  actorId: row.actorId,
  refKind: row.refKind,
  refId: row.refId,
  rank: row.rank,
  createdAt: row.createdAt.toISOString()
})

const SimilarCursorPayloadSchema = Schema.Struct({
  v: Schema.Literal(SimilarCursorVersion),
  s: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  k: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  i: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  r: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  e: Schema.NullOr(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  m: Schema.Literals(['hybrid', 'lexical_only']),
  d: Schema.String.check(Schema.isMinLength(1))
})

type SimilarCursorPayload = (typeof SimilarCursorPayloadSchema)['Type']

const decodeCursorPayload = Schema.decodeUnknownOption(SimilarCursorPayloadSchema)

const cursorKey = (kind: string, id: string) => `${kind}\0${id}`

const cursorActorKey = (reader: TeamReaderValue | undefined): string => {
  if (reader === undefined) return 'system'

  if (reader.person !== undefined) return `person:${reader.person}`

  return reader.runner === undefined ? 'anon' : `runner:${reader.runner}`
}

const normalizeFilter = (filter: SimilarFilter | undefined): SimilarFilter | undefined => {
  if (filter === undefined) return undefined

  if (filter.repoBindingId === undefined && filter.excludeRootRunId === undefined) return undefined

  return {
    ...(filter.repoBindingId === undefined ? undefined : { repoBindingId: filter.repoBindingId }),
    ...(filter.excludeRootRunId === undefined ? undefined : { excludeRootRunId: filter.excludeRootRunId })
  }
}

const computeRequestDigest = (
  input: SimilarServiceInput,
  sortedKinds: readonly SimilarKind[],
  filter: SimilarFilter | undefined,
  reader: TeamReaderValue | undefined
): string =>
  digestSha256(
    JSON.stringify({
      workspaceId: input.workspaceId,
      scope: input.scope === 'workspace' ? 'workspace' : { teamId: input.scope.teamId },
      to: 'text' in input.to ? { text: input.to.text } : { kind: input.to.kind, id: input.to.id },
      kinds: sortedKinds,
      ...(filter === undefined ? undefined : { filter }),
      actor: cursorActorKey(reader)
    }),
    'base64url'
  )

const signCursorPayload = (secret: string, payload: SimilarCursorPayload): string => {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const signature = hmacSha256(secret, encoded, 'base64url')

  return `${encoded}.${signature}`
}

const verifyCursor = (
  secret: string,
  cursor: string,
  requestDigest: string
): Effect.Effect<SimilarCursorPayload, ApplicationError> =>
  Effect.suspend(() => {
    const dot = cursor.indexOf('.')

    if (dot <= 0 || dot === cursor.length - 1 || cursor.indexOf('.', dot + 1) !== -1) {
      return Effect.fail(new ApplicationError('invalid_cursor', 'The similar continuation cursor is invalid.'))
    }

    const encoded = cursor.slice(0, dot)
    const signature = cursor.slice(dot + 1)
    const expected = hmacSha256(secret, encoded, 'base64url')

    if (!timingSafeEqualText(signature, expected)) {
      return Effect.fail(new ApplicationError('invalid_cursor', 'The similar continuation cursor is invalid.'))
    }

    let parsed: unknown

    try {
      parsed = decodeJsonStringSync(Buffer.from(encoded, 'base64url').toString('utf8'))
    } catch {
      return Effect.fail(new ApplicationError('invalid_cursor', 'The similar continuation cursor is invalid.'))
    }

    const payload = decodeCursorPayload(parsed)

    if (Option.isNone(payload) || payload.value.d !== requestDigest) {
      return Effect.fail(
        new ApplicationError('invalid_cursor', 'The similar continuation cursor is invalid for this request.')
      )
    }

    return Effect.succeed(payload.value)
  })

const readAuthorizedBatch = (
  handler: SimilarKindHandler,
  workspaceId: string,
  ids: readonly string[]
): Effect.Effect<ReadonlyMap<string, SimilarSourceRecord>, Error> => {
  if (ids.length === 0) return Effect.succeed(new Map())

  const uniqueIds = [...new Set(ids)]

  if (handler.readMany !== undefined) {
    return handler.readMany({ workspaceId, ids: uniqueIds })
  }

  return Effect.gen(function* () {
    const found = new Map<string, SimilarSourceRecord>()

    for (const id of uniqueIds) {
      const record = yield* handler.read({ workspaceId, id })

      if (record !== undefined) found.set(id, record)
    }

    return found
  })
}

const defaultSeedVectorReader = (db: KitmanDbValue): SimilarSeedVectorReader => ({
  readSeedVectors: ({ embedderId, workspaceId, kind, id }) =>
    db
      .select({
        sliceId: contextEmbeddings.sliceId,
        embedding: sql<string>`${contextEmbeddings.embedding}::text`
      })
      .from(contextEmbeddings)
      .where(
        and(
          eq(contextEmbeddings.embedderId, embedderId),
          eq(contextEmbeddings.workspaceId, workspaceId),
          eq(contextEmbeddings.sourceType, kind),
          eq(contextEmbeddings.sourceId, id)
        )
      )
      .orderBy(asc(contextEmbeddings.sliceId))
      .pipe(
        Effect.map(rows =>
          rows.map(row => {
            const parsed: unknown = decodeJsonStringSync(row.embedding)

            return {
              sliceId: row.sliceId,
              vector: Array.isArray(parsed) ? parsed.filter(RuntimeType.isNumber) : []
            }
          })
        )
      )
})

const readActiveEmbedder = (db: KitmanDbValue, workspaceId: string) =>
  db
    .select({
      id: embedders.id,
      dimensions: embedders.dimensions
    })
    .from(embedders)
    .where(and(eq(embedders.workspaceId, workspaceId), eq(embedders.state, 'active')))
    .orderBy(asc(embedders.id))
    .limit(1)
    .pipe(Effect.map(([row]) => row))

const readVisibleTeamIds = (db: KitmanDbValue, workspaceId: string, reader: TeamReaderValue | undefined) =>
  db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.organizationId, workspaceId), readableTeam(teams.id, reader)))
    .pipe(Effect.map(rows => rows.map(row => row.id)))

interface FusedEntry {
  readonly record: SimilarSourceRecord
  readonly fusedScore: number
  readonly matchedBy: SimilarMatchedBy
}

const compareFused = (
  left: { readonly fusedScore: number; readonly kind: string; readonly id: string },
  right: { readonly fusedScore: number; readonly kind: string; readonly id: string }
): number => {
  if (left.fusedScore !== right.fusedScore) return right.fusedScore - left.fusedScore

  const kindOrder = compareText(left.kind, right.kind)

  if (kindOrder !== 0) return kindOrder

  return compareText(left.id, right.id)
}

export interface MakeSimilarServiceOptions {
  readonly db: KitmanDbValue
  readonly registry: SimilarKindRegistryValue
  readonly embeddingStore: EmbeddingStoreValue
  readonly queryEmbedding: QueryEmbeddingValue
  readonly cursorSecret: string
  readonly seedVectorReader?: SimilarSeedVectorReader | undefined
}

export const makeSimilarService = (options: MakeSimilarServiceOptions): SimilarServiceValue => {
  const seedVectorReader = options.seedVectorReader ?? defaultSeedVectorReader(options.db)

  return SimilarService.of({
    find: input =>
      Effect.gen(function* () {
        const reader = yield* TeamReader
        const limit = input.limit ?? SimilarDefaultLimit

        if (!Number.isSafeInteger(limit) || limit < 1 || limit > SimilarMaxLimit) {
          return yield* new ApplicationError(
            'invalid_similar_input',
            `Similar limit must be between 1 and ${SimilarMaxLimit}.`
          )
        }

        if (input.kinds.length === 0) {
          return yield* new ApplicationError('invalid_similar_input', 'At least one kind must be requested.')
        }

        const sortedKinds = [...new Set(input.kinds)].sort(compareText)

        for (const kind of sortedKinds) {
          if (options.registry.get(kind) === undefined) {
            return yield* new ApplicationError('invalid_similar_input', `Unsupported similar kind: ${kind}.`)
          }
        }

        const filter = normalizeFilter(input.filter)

        if (filter !== undefined && sortedKinds.some(kind => kind !== REVIEW_FINDING_SOURCE_TYPE)) {
          return yield* new ApplicationError(
            'invalid_similar_input',
            'Similar filter is only supported for the review_finding kind.'
          )
        }

        if ('text' in input.to && input.to.text.trim().length === 0) {
          return yield* new ApplicationError('invalid_similar_input', 'Query text must not be blank.')
        }

        const requestDigest = computeRequestDigest(input, sortedKinds, filter, reader)

        // Validate cursor syntax, HMAC signature, and request digest before any DB/store/Runner work.
        const decodedCursor =
          input.cursor === undefined
            ? undefined
            : yield* verifyCursor(options.cursorSecret, input.cursor, requestDigest)

        const scopeTeamId = input.scope === 'workspace' ? null : input.scope.teamId

        if (scopeTeamId !== null) {
          const [team] = yield* options.db
            .select({ id: teams.id })
            .from(teams)
            .where(
              and(
                eq(teams.id, scopeTeamId),
                eq(teams.organizationId, input.workspaceId),
                readableTeam(teams.id, reader)
              )
            )
            .limit(1)

          if (team === undefined) {
            return yield* new ApplicationNotFoundError('Not found')
          }
        }

        // Per-request cache of records already authorized through their live kind reader under `reader`.
        const authorizedCache = new Map<string, SimilarSourceRecord>()

        let exclude: { readonly kind: SimilarKind; readonly id: string } | undefined
        let lexicalText: string
        let mode: SimilarMode
        let lexicalReason: SimilarLexicalReason | undefined
        let embedderId: string | null = null
        let dimensions: number | undefined
        let seedVectors: readonly (readonly number[])[] = []

        if ('text' in input.to) {
          lexicalText = input.to.text

          const queryResult = yield* options.queryEmbedding.embed({
            actor: input.actor,
            workspaceId: input.workspaceId,
            scope: input.scope,
            text: input.to.text
          })

          if (queryResult.ok) {
            mode = 'hybrid'
            embedderId = queryResult.embedderId
            dimensions = queryResult.dimensions
            seedVectors = [queryResult.vector]
          } else {
            mode = 'lexical_only'
            lexicalReason = queryResult.reason

            if (queryResult.reason !== 'no_embedder') {
              const active = yield* readActiveEmbedder(options.db, input.workspaceId)

              embedderId = active?.id ?? null
            }
          }
        } else {
          // Read the seed through its live reader BEFORE touching `embedders`, opt-out flags, or `context_embeddings`.
          const seedHandler = options.registry.get(input.to.kind)

          if (seedHandler === undefined) {
            return yield* new ApplicationError('invalid_similar_input', `Unsupported similar kind: ${input.to.kind}.`)
          }

          const seed = yield* seedHandler.read({ workspaceId: input.workspaceId, id: input.to.id })

          if (seed === undefined) {
            return yield* new ApplicationNotFoundError('Not found')
          }

          exclude = { kind: seed.kind, id: seed.id }
          lexicalText = seed.text

          const active = yield* readActiveEmbedder(options.db, input.workspaceId)

          if (active === undefined) {
            mode = 'lexical_only'
            lexicalReason = 'no_embedder'
            embedderId = null
          } else {
            embedderId = active.id
            dimensions = active.dimensions

            const scopeOptedOut =
              scopeTeamId !== null && (yield* isTeamEmbeddingOptedOutIn(options.db, input.workspaceId, scopeTeamId))

            const seedOptedOut =
              !scopeOptedOut &&
              seed.ownerTeamId !== null &&
              (yield* isTeamEmbeddingOptedOutIn(options.db, input.workspaceId, seed.ownerTeamId))

            if (scopeOptedOut || seedOptedOut) {
              mode = 'lexical_only'
              lexicalReason = 'opted_out'
            } else {
              const slices = yield* seedVectorReader.readSeedVectors({
                embedderId: active.id,
                workspaceId: input.workspaceId,
                kind: seed.kind,
                id: seed.id
              })

              if (slices.length === 0) {
                mode = 'lexical_only'
                lexicalReason = 'no_vectors'
              } else {
                mode = 'hybrid'
                seedVectors = slices.map(slice => slice.vector)
              }
            }
          }
        }

        // Refuse cursors whose Embedder or retrieval mode no longer matches (e.g. Embedder swap or fallback change).
        if (decodedCursor !== undefined && (decodedCursor.e !== embedderId || decodedCursor.m !== mode)) {
          return yield* new ApplicationError(
            'cursor_expired',
            'The similar continuation cursor has expired because the Embedder or retrieval mode changed.'
          )
        }

        const requestedKinds = new Set<string>(sortedKinds)

        const isExcluded = (kind: string, id: string) =>
          exclude !== undefined && exclude.kind === kind && exclude.id === id

        const authorizeCandidates = (
          candidates: readonly { readonly kind: string; readonly id: string }[]
        ): Effect.Effect<void, Error> =>
          Effect.gen(function* () {
            const byKind = new Map<string, string[]>()

            for (const candidate of candidates) {
              if (!requestedKinds.has(candidate.kind) || isExcluded(candidate.kind, candidate.id)) continue

              const key = cursorKey(candidate.kind, candidate.id)

              if (authorizedCache.has(key)) continue

              const list = byKind.get(candidate.kind)

              if (list === undefined) byKind.set(candidate.kind, [candidate.id])
              else list.push(candidate.id)
            }

            for (const [kind, ids] of byKind) {
              const handler = options.registry.get(kind)

              if (handler === undefined) continue

              const records = yield* readAuthorizedBatch(handler, input.workspaceId, ids)

              for (const [id, record] of records) {
                authorizedCache.set(cursorKey(kind, id), record)
              }
            }
          })

        // --- Lexical leg: read up to D = 160 authorized hits ---
        const lexicalPerKind: SimilarLexicalHit[] = []

        for (const kind of sortedKinds) {
          const handler = options.registry.get(kind)

          if (handler === undefined) continue

          const kindAuthorized: SimilarLexicalHit[] = []
          let after: SimilarLexicalCursor | undefined

          while (kindAuthorized.length < SimilarLegDepth) {
            const remaining = SimilarLegDepth - kindAuthorized.length
            const pageSize = Math.min(SimilarLegDepth, Math.max(remaining, MinPageFetch))

            const page = yield* handler.lexical({
              workspaceId: input.workspaceId,
              scope: input.scope,
              text: lexicalText,
              exclude,
              filter,
              limit: pageSize,
              after
            })

            if (page.length === 0) break

            yield* authorizeCandidates(page)

            for (const hit of page) {
              if (kindAuthorized.length >= SimilarLegDepth) break

              if (isExcluded(hit.kind, hit.id)) continue

              if (!authorizedCache.has(cursorKey(hit.kind, hit.id))) continue

              kindAuthorized.push({
                kind: hit.kind,
                id: hit.id,
                rank: hit.rank,
                ...(hit.tieBreak === undefined ? undefined : { tieBreak: hit.tieBreak })
              })
            }

            if (page.length < pageSize) break

            const last = page.at(-1)

            if (last === undefined) break

            after = { rank: last.rank, id: last.id }
          }

          lexicalPerKind.push(...kindAuthorized)
        }

        lexicalPerKind.sort((left, right) => {
          if (left.rank !== right.rank) return right.rank - left.rank

          const kindOrder = compareText(left.kind, right.kind)

          if (kindOrder !== 0) return kindOrder

          if (left.tieBreak !== undefined && right.tieBreak !== undefined) {
            const tieOrder = compareText(left.tieBreak, right.tieBreak)

            if (tieOrder !== 0) return tieOrder
          }

          return compareText(left.id, right.id)
        })

        const lexicalRanked = lexicalPerKind.slice(0, SimilarLegDepth)
        const lexicalRankByKey = new Map<string, number>()

        for (const [index, hit] of lexicalRanked.entries()) {
          lexicalRankByKey.set(cursorKey(hit.kind, hit.id), index + 1)
        }

        // --- Vector leg: only when mode === 'hybrid' ---
        const vectorRankByKey = new Map<string, number>()

        if (mode === 'hybrid' && embedderId !== null && dimensions !== undefined && seedVectors.length > 0) {
          const visibleTeamIds =
            scopeTeamId !== null ? [scopeTeamId] : yield* readVisibleTeamIds(options.db, input.workspaceId, reader)

          const predicates: SQL[] = []

          if (scopeTeamId !== null) {
            predicates.push(sql`owner_team_id = ${scopeTeamId}`)
          }

          if (exclude !== undefined) {
            predicates.push(sql`NOT (source_type = ${exclude.kind} AND source_id = ${exclude.id})`)
          }

          if (filter !== undefined) {
            const reviewFindingFilterParts: SQL[] = [
              eq(runArtifacts.id, contextEmbeddings.parentId),
              eq(runArtifacts.workspaceId, input.workspaceId),
              eq(runs.workspaceId, input.workspaceId),
              eq(runArtifacts.kind, REVIEW_FINDING_ARTIFACT_KIND)
            ]

            if (filter.repoBindingId !== undefined) {
              reviewFindingFilterParts.push(eq(runs.repoBindingId, filter.repoBindingId))
            }

            if (filter.excludeRootRunId !== undefined) {
              reviewFindingFilterParts.push(ne(runArtifacts.rootRunId, filter.excludeRootRunId))
            }

            predicates.push(sql`(
              source_type <> ${REVIEW_FINDING_SOURCE_TYPE}
              OR EXISTS (
                SELECT 1
                FROM ${runArtifacts}
                INNER JOIN ${runs} ON ${runs.id} = ${runArtifacts.runId}
                WHERE ${and(...reviewFindingFilterParts)}
              )
            )`)
          }

          const sourcePredicate =
            predicates.length === 0 ? undefined : predicates.reduce((acc, part) => sql`(${acc}) AND (${part})`)

          const bestRankAcrossSlices = new Map<
            string,
            { readonly kind: string; readonly id: string; readonly rank: number }
          >()

          for (const seedVector of seedVectors) {
            const sliceSeen = new Map<string, number>()
            let after: EmbeddingCursor | undefined

            while (sliceSeen.size < SimilarLegDepth) {
              const remaining = SimilarLegDepth - sliceSeen.size
              const pageSize = Math.min(SimilarLegDepth, Math.max(remaining, MinPageFetch))

              const page = yield* options.embeddingStore.nearest({
                embedderId,
                dimensions,
                vector: seedVector,
                workspaceId: input.workspaceId,
                visibleTeamIds,
                kinds: sortedKinds,
                sourcePredicate,
                limit: pageSize,
                after
              })

              if (page.slices.length === 0) break

              yield* authorizeCandidates(page.slices.map(slice => ({ kind: slice.sourceType, id: slice.sourceId })))

              for (const slice of page.slices) {
                if (sliceSeen.size >= SimilarLegDepth) break

                if (!requestedKinds.has(slice.sourceType) || isExcluded(slice.sourceType, slice.sourceId)) continue

                const key = cursorKey(slice.sourceType, slice.sourceId)

                if (sliceSeen.has(key)) continue

                if (!authorizedCache.has(key)) continue

                const sliceRank = sliceSeen.size + 1

                sliceSeen.set(key, sliceRank)

                const existing = bestRankAcrossSlices.get(key)

                if (existing === undefined || sliceRank < existing.rank) {
                  bestRankAcrossSlices.set(key, { kind: slice.sourceType, id: slice.sourceId, rank: sliceRank })
                }
              }

              if (page.exhausted || page.cursor === undefined) break

              after = page.cursor
            }
          }

          const vectorRanked = [...bestRankAcrossSlices.values()]
            .sort((left, right) => {
              if (left.rank !== right.rank) return left.rank - right.rank

              const kindOrder = compareText(left.kind, right.kind)

              if (kindOrder !== 0) return kindOrder

              return compareText(left.id, right.id)
            })
            .slice(0, SimilarLegDepth)

          for (const [index, hit] of vectorRanked.entries()) {
            vectorRankByKey.set(cursorKey(hit.kind, hit.id), index + 1)
          }
        }

        // --- RRF Fusion (k = 60) ---
        const allKeys = new Set<string>([...lexicalRankByKey.keys(), ...vectorRankByKey.keys()])
        const fused: FusedEntry[] = []

        for (const key of allKeys) {
          const record = authorizedCache.get(key)

          if (record === undefined) continue

          const lexRank = lexicalRankByKey.get(key)
          const vecRank = vectorRankByKey.get(key)

          const fusedScore =
            (lexRank === undefined ? 0 : 1 / (SimilarRrfK + lexRank)) +
            (vecRank === undefined ? 0 : 1 / (SimilarRrfK + vecRank))

          const matchedBy: SimilarMatchedBy =
            lexRank !== undefined && vecRank !== undefined ? 'both' : lexRank !== undefined ? 'lexical' : 'vector'

          fused.push({ record, fusedScore, matchedBy })
        }

        fused.sort((left, right) =>
          compareFused(
            { fusedScore: left.fusedScore, kind: left.record.kind, id: left.record.id },
            { fusedScore: right.fusedScore, kind: right.record.kind, id: right.record.id }
          )
        )

        const remaining =
          decodedCursor === undefined
            ? fused
            : fused.filter(
                entry =>
                  compareFused(
                    { fusedScore: entry.fusedScore, kind: entry.record.kind, id: entry.record.id },
                    { fusedScore: decodedCursor.s, kind: decodedCursor.k, id: decodedCursor.i }
                  ) > 0
              )

        const page = remaining.slice(0, limit)
        const hasNextPage = remaining.length > limit
        const rankOffset = decodedCursor?.r ?? 0

        const items: SimilarItem[] = page.map((entry, index) => ({
          kind: entry.record.kind,
          id: entry.record.id,
          title: entry.record.title,
          owner: entry.record.owner,
          link: entry.record.link,
          matchedBy: entry.matchedBy,
          rank: rankOffset + index + 1
        }))

        const last = page.at(-1)

        const pageInfo =
          hasNextPage && last !== undefined
            ? {
                limit,
                hasNextPage: true as const,
                nextCursor: signCursorPayload(options.cursorSecret, {
                  v: SimilarCursorVersion,
                  s: last.fusedScore,
                  k: last.record.kind,
                  i: last.record.id,
                  r: rankOffset + page.length,
                  e: embedderId,
                  m: mode,
                  d: requestDigest
                })
              }
            : { limit, hasNextPage: false as const }

        const resolvedLexicalReason = mode === 'hybrid' ? undefined : (lexicalReason ?? 'no_embedder')

        let impressionId: string | undefined

        if (input.callSite !== undefined) {
          impressionId = createId()
          const unitKind = input.unit !== undefined ? input.unit.kind : 'kind' in input.to ? input.to.kind : null
          const unitId = input.unit !== undefined ? input.unit.id : 'kind' in input.to ? input.to.id : null

          const returnedRefsJson: readonly SimilarImpressionRef[] = items.map(item => ({
            kind: item.kind,
            id: item.id,
            rank: item.rank
          }))

          yield* options.db.insert(similarImpressions).values({
            id: impressionId,
            workspaceId: input.workspaceId,
            actorType: input.actor.actorType,
            actorId: input.actor.actorId,
            callSite: input.callSite,
            unitKind,
            unitId,
            arm: input.arm ?? null,
            mode,
            lexicalReason: resolvedLexicalReason ?? null,
            returnedRefsJson,
            createdAt: toDate(wallClockMillis())
          })
        }

        if (mode === 'hybrid') {
          return {
            items,
            mode: 'hybrid',
            pageInfo,
            ...(impressionId === undefined ? undefined : { impressionId })
          }
        }

        return {
          items,
          mode: 'lexical_only',
          lexicalReason: resolvedLexicalReason ?? 'no_embedder',
          pageInfo,
          ...(impressionId === undefined ? undefined : { impressionId })
        }
      }),

    recordClick: input =>
      Effect.gen(function* () {
        const [impression] = yield* options.db
          .select({
            id: similarImpressions.id,
            actorType: similarImpressions.actorType,
            actorId: similarImpressions.actorId
          })
          .from(similarImpressions)
          .where(
            and(eq(similarImpressions.id, input.impressionId), eq(similarImpressions.workspaceId, input.workspaceId))
          )
          .limit(1)

        if (impression === undefined) {
          return yield* new ApplicationNotFoundError('Impression not found')
        }

        if (impression.actorType !== input.actor.actorType || impression.actorId !== input.actor.actorId) {
          return yield* new ApplicationError(
            'forbidden',
            'Only the actor who received this impression may record a click on it.'
          )
        }

        const [inserted] = yield* options.db
          .insert(similarClicks)
          .values({
            id: createId(),
            workspaceId: input.workspaceId,
            impressionId: input.impressionId,
            actorType: input.actor.actorType,
            actorId: input.actor.actorId,
            refKind: input.ref.kind,
            refId: input.ref.id,
            rank: input.rank,
            createdAt: toDate(wallClockMillis())
          })
          .onConflictDoNothing({
            target: [similarClicks.impressionId, similarClicks.refKind, similarClicks.refId]
          })
          .returning()

        if (inserted !== undefined) {
          return { click: toClickRecord(inserted), recorded: true }
        }

        const [existing] = yield* options.db
          .select()
          .from(similarClicks)
          .where(
            and(
              eq(similarClicks.workspaceId, input.workspaceId),
              eq(similarClicks.impressionId, input.impressionId),
              eq(similarClicks.refKind, input.ref.kind),
              eq(similarClicks.refId, input.ref.id)
            )
          )
          .limit(1)

        if (existing === undefined) {
          return yield* new ApplicationNotFoundError('Click could not be recorded')
        }

        return { click: toClickRecord(existing), recorded: false }
      })
  })
}

export const makeSimilarServiceLive = (options: {
  readonly cursorSecret: string
  readonly handlers: readonly SimilarKindHandler[]
}): Layer.Layer<SimilarService, never, KitmanDb | EmbeddingStore | QueryEmbedding> =>
  Layer.effect(
    SimilarService,
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const embeddingStore = yield* EmbeddingStore
      const queryEmbedding = yield* QueryEmbedding

      return makeSimilarService({
        db,
        registry: makeSimilarKindRegistry(options.handlers),
        embeddingStore,
        queryEmbedding,
        cursorSecret: options.cursorSecret
      })
    })
  )
