import { currentDate } from '@kitman/core/time'
import { embedderKindEnumerations, embedders, embeddingSources } from '@kitman/db'
import { type EnqueueEmbeddingSourceInput, upsertEmbeddingSourcesForEmbedderIn } from '@kitman/db/embeddings'
import { and, asc, eq, inArray, isNotNull, ne, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { KitmanDb } from './db'
import { EmbedderIndex } from './embedder-index'
import {
  type EmbeddingSourceKindHandler,
  EmbeddingSourceRegistry,
  type EmbeddingSourceRegistryValue
} from './embedding-work-units'
import type { Transaction } from './program-journal'

/** Default page cap per `(embedder, kind)` per worker tick so large backfills yield fairly across Workspaces. */
export const DefaultEmbedderEnumerateMaxPagesPerKind = 50

export interface ActiveEmbedderRef {
  readonly id: string
  readonly workspaceId: string
  readonly spaceKey: string
  readonly model: string
  readonly revision: string
  readonly dimensions: number
  readonly state: 'active'
}

/** Returns the Workspace's single `'active'` Embedder, or `undefined` when reads should run `lexical_only`. */
export const readActiveEmbedderIn = (
  tx: Transaction,
  workspaceId: string
): Effect.Effect<ActiveEmbedderRef | undefined, Error> =>
  tx
    .select({
      id: embedders.id,
      workspaceId: embedders.workspaceId,
      spaceKey: embedders.spaceKey,
      model: embedders.model,
      revision: embedders.revision,
      dimensions: embedders.dimensions
    })
    .from(embedders)
    .where(and(eq(embedders.workspaceId, workspaceId), eq(embedders.state, 'active')))
    .limit(1)
    .pipe(
      Effect.map(rows => {
        const row = rows[0]

        return row === undefined ? undefined : { ...row, state: 'active' as const }
      })
    )

const enumerableHandlersOf = (
  registry: EmbeddingSourceRegistryValue
): readonly (EmbeddingSourceKindHandler & {
  readonly enumerate: NonNullable<EmbeddingSourceKindHandler['enumerate']>
})[] => {
  const result: (EmbeddingSourceKindHandler & {
    readonly enumerate: NonNullable<EmbeddingSourceKindHandler['enumerate']>
  })[] = []

  for (const kind of registry.kinds()) {
    const handler = registry.get(kind)

    if (handler?.enumerate !== undefined) {
      result.push({
        ...handler,
        enumerate: handler.enumerate
      })
    }
  }

  return result
}

export type EnumerateEmbedderKindPageResult =
  | { readonly status: 'skipped_retired' }
  | { readonly status: 'locked' }
  | { readonly status: 'completed' }
  | {
      readonly status: 'progressed'
      readonly enqueued: number
      readonly completed: boolean
      readonly nextAfter?: string | undefined
    }

/**
 * Enumerates one page of a source kind for a single non-retired Embedder inside an existing transaction.
 * Lock order: `embedders` (`FOR SHARE`) -> `embedder_kind_enumerations` (`FOR UPDATE SKIP LOCKED`) -> `teams` (`FOR SHARE SKIP LOCKED`) -> `embedding_sources`.
 */
export const enumerateEmbedderKindPageIn = (
  tx: Transaction,
  input: {
    readonly embedderId: string
    readonly workspaceId: string
    readonly handler: EmbeddingSourceKindHandler & {
      readonly enumerate: NonNullable<EmbeddingSourceKindHandler['enumerate']>
    }
    readonly now?: Date | undefined
  }
): Effect.Effect<EnumerateEmbedderKindPageResult, Error> =>
  Effect.gen(function* () {
    const [embedder] = yield* tx
      .select({ id: embedders.id })
      .from(embedders)
      .where(and(eq(embedders.id, input.embedderId), ne(embedders.state, 'retired')))
      .for('share')
      .limit(1)

    if (embedder === undefined) return { status: 'skipped_retired' as const }

    yield* tx
      .insert(embedderKindEnumerations)
      .values({
        embedderId: input.embedderId,
        kind: input.handler.kind,
        cursor: null,
        completedAt: null
      })
      .onConflictDoNothing()

    const [progress] = yield* tx
      .select()
      .from(embedderKindEnumerations)
      .where(
        and(
          eq(embedderKindEnumerations.embedderId, input.embedderId),
          eq(embedderKindEnumerations.kind, input.handler.kind)
        )
      )
      .for('update', { skipLocked: true })
      .limit(1)

    if (progress === undefined) return { status: 'locked' as const }

    if (progress.completedAt !== null) return { status: 'completed' as const }

    const now = input.now ?? (yield* currentDate)
    const page = yield* input.handler.enumerate(tx, input.workspaceId, progress.cursor ?? undefined)
    const enqueueInputs: EnqueueEmbeddingSourceInput[] = []

    for (const sourceId of page.ids) {
      const read = yield* input.handler.read(tx, sourceId)

      if (read.status === 'missing' || !read.eligible) continue

      enqueueInputs.push({
        workspaceId: input.workspaceId,
        sourceType: input.handler.kind,
        sourceId,
        parentType: read.parent.parentType,
        parentId: read.parent.parentId,
        ownerTeamId: read.effectiveTeamId,
        now
      })
    }

    const upsertResult = yield* upsertEmbeddingSourcesForEmbedderIn(tx, input.embedderId, enqueueInputs, {
      skipLocked: true
    })

    if (upsertResult.status === 'locked') return { status: 'locked' as const }

    const completed = page.nextAfter === undefined

    yield* tx
      .update(embedderKindEnumerations)
      .set({
        cursor: page.nextAfter ?? page.ids.at(-1) ?? progress.cursor,
        ...(completed ? { completedAt: now } : undefined)
      })
      .where(
        and(
          eq(embedderKindEnumerations.embedderId, input.embedderId),
          eq(embedderKindEnumerations.kind, input.handler.kind)
        )
      )

    return {
      status: 'progressed' as const,
      enqueued: enqueueInputs.length,
      completed,
      ...(page.nextAfter === undefined ? undefined : { nextAfter: page.nextAfter })
    }
  })

export type SwapEmbedderResult =
  | { readonly swapped: false; readonly reason: 'not_backfilling' | 'enumeration_incomplete' | 'queue_not_empty' }
  | { readonly swapped: true; readonly activatedId: string; readonly retiredIds: readonly string[] }

/**
 * Performs the fenced blue/green swap in one transaction.
 * Locks every `embedders` row for the Workspace `FOR UPDATE`, re-checks that all registered enumerable kinds have
 * completed enumeration and that no source is `'pending'`, `'stale'`, or leased (failed sources do not hold the swap),
 * then promotes `embedderId` to `'active'` and retires the previous `'active'` Embedder(s).
 */
export const trySwapEmbedderIn = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly embedderId: string
    readonly registry: EmbeddingSourceRegistryValue
    readonly now?: Date | undefined
  }
): Effect.Effect<SwapEmbedderResult, Error> =>
  Effect.gen(function* () {
    const workspaceEmbedders = yield* tx
      .select({ id: embedders.id, state: embedders.state })
      .from(embedders)
      .where(eq(embedders.workspaceId, input.workspaceId))
      .orderBy(asc(embedders.id))
      .for('update')

    const target = workspaceEmbedders.find(row => row.id === input.embedderId)

    if (target === undefined || target.state !== 'backfilling') {
      return { swapped: false as const, reason: 'not_backfilling' as const }
    }

    const requiredKinds = enumerableHandlersOf(input.registry).map(handler => handler.kind)

    if (requiredKinds.length > 0) {
      const completedRows = yield* tx
        .select({ kind: embedderKindEnumerations.kind })
        .from(embedderKindEnumerations)
        .where(
          and(
            eq(embedderKindEnumerations.embedderId, input.embedderId),
            inArray(embedderKindEnumerations.kind, requiredKinds),
            isNotNull(embedderKindEnumerations.completedAt)
          )
        )

      const completedKinds = new Set(completedRows.map(row => row.kind))

      if (requiredKinds.some(kind => !completedKinds.has(kind))) {
        return { swapped: false as const, reason: 'enumeration_incomplete' as const }
      }
    }

    const [blockingSource] = yield* tx
      .select({ sourceId: embeddingSources.sourceId })
      .from(embeddingSources)
      .where(
        and(
          eq(embeddingSources.embedderId, input.embedderId),
          or(inArray(embeddingSources.status, ['pending', 'stale']), isNotNull(embeddingSources.leaseWorkUnitId))
        )
      )
      .limit(1)

    if (blockingSource !== undefined) {
      return { swapped: false as const, reason: 'queue_not_empty' as const }
    }

    const now = input.now ?? (yield* currentDate)

    const retiredIds = workspaceEmbedders
      .filter(row => row.id !== input.embedderId && row.state === 'active')
      .map(row => row.id)

    if (retiredIds.length > 0) {
      yield* tx.update(embedders).set({ state: 'retired', updatedAt: now }).where(inArray(embedders.id, retiredIds))
    }

    yield* tx.update(embedders).set({ state: 'active', updatedAt: now }).where(eq(embedders.id, input.embedderId))

    return { swapped: true as const, activatedId: input.embedderId, retiredIds }
  })

export interface RetireEmbedderResult {
  readonly embedderId: string
  readonly indexDropped: boolean
  readonly rowDeleted: boolean
}

/**
 * Drops a `'retired'` Embedder's HNSW index outside any transaction, then deletes its row
 * (cascading `context_embeddings`, `embedding_sources`, `embedder_kind_enumerations`, and `embedding_usage`).
 * Each step is idempotent so a crash between steps completes cleanly on the next pass.
 */
export const retireEmbedder = (
  embedderId: string
): Effect.Effect<RetireEmbedderResult, Error, KitmanDb | EmbedderIndex> =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const index = yield* EmbedderIndex
    const dropped = yield* index.drop({ embedderId })

    const deleted = yield* db
      .delete(embedders)
      .where(and(eq(embedders.id, embedderId), eq(embedders.state, 'retired')))
      .returning({ id: embedders.id })

    return {
      embedderId,
      indexDropped: dropped.dropped,
      rowDeleted: deleted.length > 0
    }
  })

export interface EmbedderLifecyclePassResult {
  readonly enumeratedPages: number
  readonly ensuredIndexes: readonly string[]
  readonly swapped: readonly { readonly activatedId: string; readonly retiredIds: readonly string[] }[]
  readonly retired: readonly RetireEmbedderResult[]
}

export interface EmbedderLifecyclePassOptions {
  readonly workspaceId?: string | undefined
  readonly maxPagesPerKind?: number | undefined
  readonly now?: Date | undefined
}

/**
 * One worker pass over all non-retired and retired Embedders:
 * 1. Ensures each `'backfilling'` Embedder's HNSW index (recovering any interrupted build).
 * 2. Enumerates every registered enumerable kind lacking a completed row in `embedder_kind_enumerations`
 *    for both `'backfilling'` and `'active'` Embedders, committing cursor progress per page.
 * 3. Runs the fenced blue/green swap for each `'backfilling'` Embedder whose index is valid, enumerations are
 *    complete, and queue is drained (excluding failed sources).
 * 4. Drops the index and deletes the row for every `'retired'` Embedder.
 */
export const runEmbedderLifecyclePass = (
  options?: EmbedderLifecyclePassOptions
): Effect.Effect<EmbedderLifecyclePassResult, Error, KitmanDb | EmbedderIndex | EmbeddingSourceRegistry> =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const index = yield* EmbedderIndex
    const registry = yield* EmbeddingSourceRegistry
    const maxPagesPerKind = options?.maxPagesPerKind ?? DefaultEmbedderEnumerateMaxPagesPerKind
    const handlers = enumerableHandlersOf(registry)

    const liveEmbedders = yield* db
      .select({
        id: embedders.id,
        workspaceId: embedders.workspaceId,
        dimensions: embedders.dimensions,
        state: embedders.state
      })
      .from(embedders)
      .where(
        options?.workspaceId === undefined
          ? ne(embedders.state, 'retired')
          : and(ne(embedders.state, 'retired'), eq(embedders.workspaceId, options.workspaceId))
      )
      .orderBy(asc(embedders.createdAt), asc(embedders.id))

    let enumeratedPages = 0
    const ensuredIndexes: string[] = []
    const swapped: { readonly activatedId: string; readonly retiredIds: readonly string[] }[] = []

    for (const embedder of liveEmbedders) {
      let indexReady = embedder.state === 'active'

      if (embedder.state === 'backfilling') {
        const ensureResult = yield* index.ensure({ embedderId: embedder.id, dimensions: embedder.dimensions }).pipe(
          Effect.tap(result =>
            Effect.sync(() => {
              if (result.status !== 'existing') ensuredIndexes.push(embedder.id)
            })
          ),
          Effect.as(true),
          Effect.catch(error =>
            Effect.logWarning('embedder_lifecycle.ensure_index_failed', {
              embedderId: embedder.id,
              error: error instanceof Error ? error.message : String(error)
            }).pipe(Effect.as(false))
          )
        )

        indexReady = ensureResult
      }

      if (handlers.length > 0) {
        const completedRows = yield* db
          .select({ kind: embedderKindEnumerations.kind })
          .from(embedderKindEnumerations)
          .where(
            and(eq(embedderKindEnumerations.embedderId, embedder.id), isNotNull(embedderKindEnumerations.completedAt))
          )

        const completedKinds = new Set(completedRows.map(row => row.kind))

        for (const handler of handlers) {
          if (completedKinds.has(handler.kind)) continue

          for (let page = 0; page < maxPagesPerKind; page += 1) {
            const pageResult = yield* db
              .transaction(tx =>
                enumerateEmbedderKindPageIn(tx, {
                  embedderId: embedder.id,
                  workspaceId: embedder.workspaceId,
                  handler,
                  now: options?.now
                })
              )
              .pipe(
                Effect.catch(error =>
                  Effect.logWarning('embedder_lifecycle.enumerate_failed', {
                    embedderId: embedder.id,
                    kind: handler.kind,
                    error: error instanceof Error ? error.message : String(error)
                  }).pipe(Effect.as(undefined))
                )
              )

            if (pageResult === undefined || pageResult.status !== 'progressed') break

            enumeratedPages += 1

            if (pageResult.completed) break
          }
        }
      }

      if (embedder.state === 'backfilling' && indexReady) {
        const swapResult = yield* db
          .transaction(tx =>
            trySwapEmbedderIn(tx, {
              workspaceId: embedder.workspaceId,
              embedderId: embedder.id,
              registry,
              now: options?.now
            })
          )
          .pipe(
            Effect.catch(error =>
              Effect.logWarning('embedder_lifecycle.swap_failed', {
                embedderId: embedder.id,
                error: error instanceof Error ? error.message : String(error)
              }).pipe(Effect.as(undefined))
            )
          )

        if (swapResult?.swapped === true) {
          swapped.push({ activatedId: swapResult.activatedId, retiredIds: swapResult.retiredIds })
        }
      }
    }

    const retiredRows = yield* db
      .select({ id: embedders.id })
      .from(embedders)
      .where(
        options?.workspaceId === undefined
          ? eq(embedders.state, 'retired')
          : and(eq(embedders.state, 'retired'), eq(embedders.workspaceId, options.workspaceId))
      )
      .orderBy(asc(embedders.id))

    const retired: RetireEmbedderResult[] = []

    for (const row of retiredRows) {
      const result = yield* retireEmbedder(row.id).pipe(
        Effect.catch(error =>
          Effect.logWarning('embedder_lifecycle.retire_failed', {
            embedderId: row.id,
            error: error instanceof Error ? error.message : String(error)
          }).pipe(Effect.as(undefined))
        )
      )

      if (result !== undefined) retired.push(result)
    }

    return {
      enumeratedPages,
      ensuredIndexes,
      swapped,
      retired
    }
  })
