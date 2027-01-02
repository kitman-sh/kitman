import {
  createId,
  type SimilarClickInput,
  type SimilarClickRecord,
  type SimilarClickResult,
  type SimilarResult
} from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { experiments, signals, similarClicks, similarImpressions, tasks } from '@kitman/db'
import { recordOrSupersedeSignalIn } from '@kitman/db/signals'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { EmbeddingStore } from './embedding-store'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-run/agent-step-unit'
import { QueryEmbedding, type QueryEmbeddingActor } from './query-embedding'
import {
  findSimilarIn,
  type SimilarFindOptions,
  type SimilarKindHandler,
  type SimilarKindRegistryValue,
  type SimilarServiceInput
} from './similar-find'

export type {
  SimilarKindHandler,
  SimilarKindRegistryValue,
  SimilarLexicalCursor,
  SimilarLexicalHit,
  SimilarLexicalQuery,
  SimilarSeedVector,
  SimilarSeedVectorReader,
  SimilarServiceInput,
  SimilarSourceRecord
} from './similar-find'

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

export interface SimilarClickServiceInput extends SimilarClickInput {
  readonly workspaceId: string
  readonly actor: QueryEmbeddingActor
}

export interface SimilarServiceValue {
  readonly find: (input: SimilarServiceInput) => Effect.Effect<SimilarResult, Error>
  /**
   * Same as `find`, running DB reads strictly inside `tx` (using kind-handler `*In` methods and
   * `embeddingStore.nearestIn` when provided) so callers inside an open transaction never acquire
   * a second connection from the outer pool or see a skewed snapshot.
   */
  readonly findIn?: (tx: Transaction, input: SimilarServiceInput) => Effect.Effect<SimilarResult, Error>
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

export interface MakeSimilarServiceOptions extends SimilarFindOptions {
  readonly db: Transaction
}

export const makeSimilarService = (options: MakeSimilarServiceOptions): SimilarServiceValue =>
  SimilarService.of({
    find: input => findSimilarIn(options.db, input, options, false),
    findIn: (tx, input) => findSimilarIn(tx, input, options, true),

    recordClick: input =>
      Effect.gen(function* () {
        const [impression] = yield* options.db
          .select({
            id: similarImpressions.id,
            actorType: similarImpressions.actorType,
            actorId: similarImpressions.actorId,
            callSite: similarImpressions.callSite,
            unitKind: similarImpressions.unitKind,
            unitId: similarImpressions.unitId,
            experimentId: similarImpressions.experimentId,
            arm: similarImpressions.arm,
            assignedMode: similarImpressions.assignedMode,
            mode: similarImpressions.mode,
            lexicalReason: similarImpressions.lexicalReason,
            experimentTeamId: experiments.teamId
          })
          .from(similarImpressions)
          .leftJoin(
            experiments,
            and(eq(experiments.id, similarImpressions.experimentId), eq(experiments.workspaceId, input.workspaceId))
          )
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

        const now = toDate(wallClockMillis())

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
            createdAt: now
          })
          .onConflictDoNothing({
            target: [similarClicks.impressionId, similarClicks.refKind, similarClicks.refId]
          })
          .returning()

        if (inserted !== undefined) {
          if (impression.experimentId !== null) {
            const [initialSignal] = yield* options.db
              .select({ teamId: signals.teamId })
              .from(signals)
              .where(
                and(
                  eq(signals.workspaceId, input.workspaceId),
                  eq(signals.subjectKind, 'impression'),
                  eq(signals.subjectId, impression.id),
                  eq(signals.name, 'similar.click'),
                  eq(signals.key, impression.id)
                )
              )
              .limit(1)

            const fallbackTaskTeamId =
              initialSignal === undefined && impression.unitKind === 'task' && impression.unitId !== null
                ? yield* options.db
                    .select({ teamId: tasks.teamId })
                    .from(tasks)
                    .where(and(eq(tasks.id, impression.unitId), eq(tasks.workspaceId, input.workspaceId)))
                    .limit(1)
                    .pipe(Effect.map(([row]) => row?.teamId ?? null))
                : null

            yield* recordOrSupersedeSignalIn(options.db, {
              workspaceId: input.workspaceId,
              teamId: initialSignal?.teamId ?? fallbackTaskTeamId ?? impression.experimentTeamId ?? null,
              subjectKind: 'impression',
              subjectId: impression.id,
              name: 'similar.click',
              value: { kind: 'boolean', value: true },
              at: now,
              source: 'similar.click',
              key: impression.id,
              attributionJson: {
                kind: 'similar',
                callSite: impression.callSite,
                impressionId: impression.id,
                ...(impression.unitKind === null ? undefined : { unitKind: impression.unitKind }),
                ...(impression.unitId === null ? undefined : { unitId: impression.unitId }),
                experimentId: impression.experimentId,
                ...(impression.arm === null ? undefined : { arm: impression.arm }),
                ...(impression.assignedMode === null ? undefined : { assignedMode: impression.assignedMode }),
                servedMode: impression.mode,
                ...(impression.lexicalReason === null ? undefined : { lexicalReason: impression.lexicalReason })
              }
            })
          }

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
