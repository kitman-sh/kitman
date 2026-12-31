import type {
  EmbedderFailedKindGroup,
  EmbedderFailedSource,
  EmbeddingSourceTarget,
  WorkspaceEmbedderRetryResult
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { contextEmbeddings, embedders, embeddingSources, teams } from '@kitman/db'
import { lockTeamForEmbeddingIn } from '@kitman/db/embeddings'
import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'
import { deleteSourceIn } from './embedding-store'
import type { EmbeddingSourceRegistryValue } from './embedding-work-units'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { SimilarKindHandler, SimilarKindRegistryValue, SimilarSourceRecord } from './similar'
import { isMemoryReadableBy } from './similar-memory'

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)

export interface ListFailedEmbeddingSourcesInput {
  readonly db: KitmanDbValue
  readonly workspaceId: string
  readonly reader: TeamReaderValue
  readonly similarRegistry: SimilarKindRegistryValue
}

export interface ListFailedEmbeddingSourcesResult {
  readonly byKind: readonly EmbedderFailedKindGroup[]
  readonly total: number
}

const readAuthorizedRecords = (
  handler: SimilarKindHandler,
  workspaceId: string,
  ids: readonly string[],
  reader: TeamReaderValue
): Effect.Effect<ReadonlyMap<string, SimilarSourceRecord>, Error> => {
  const uniqueIds = [...new Set(ids)]

  if (uniqueIds.length === 0) return Effect.succeed(new Map())

  if (handler.readMany !== undefined) {
    return handler.readMany({ workspaceId, ids: uniqueIds }).pipe(Effect.provideService(TeamReader, reader))
  }

  return Effect.gen(function* () {
    const found = new Map<string, SimilarSourceRecord>()

    for (const id of uniqueIds) {
      const record = yield* handler.read({ workspaceId, id })

      if (record !== undefined) found.set(id, record)
    }

    return found
  }).pipe(Effect.provideService(TeamReader, reader))
}

/**
 * Lists failed embedding sources for non-retired Embedders in `workspaceId`, grouped by source kind.
 * Pre-filters by `readableTeam` in SQL and re-reads every source through its kind's `similar()` reader
 * under `reader`; unreadable, missing, unregistered, or ineligible sources are omitted.
 */
export const listFailedEmbeddingSources = (
  input: ListFailedEmbeddingSourcesInput
): Effect.Effect<ListFailedEmbeddingSourcesResult, Error> =>
  Effect.gen(function* () {
    const failedRows = yield* input.db
      .select({
        embedderId: embeddingSources.embedderId,
        embedderState: embedders.state,
        sourceType: embeddingSources.sourceType,
        sourceId: embeddingSources.sourceId,
        error: embeddingSources.error,
        generation: embeddingSources.generation,
        enqueuedAt: embeddingSources.enqueuedAt
      })
      .from(embeddingSources)
      .innerJoin(embedders, eq(embedders.id, embeddingSources.embedderId))
      .where(
        and(
          eq(embeddingSources.workspaceId, input.workspaceId),
          eq(embeddingSources.status, 'failed'),
          inArray(embedders.state, ['active', 'backfilling']),
          readableTeam(embeddingSources.ownerTeamId, input.reader)
        )
      )
      .orderBy(
        asc(embeddingSources.sourceType),
        asc(embeddingSources.enqueuedAt),
        asc(embeddingSources.sourceId),
        asc(embeddingSources.embedderId)
      )

    if (failedRows.length === 0) return { byKind: [], total: 0 }

    const rowsByKind = new Map<string, (typeof failedRows)[number][]>()

    for (const row of failedRows) {
      const existing = rowsByKind.get(row.sourceType)

      if (existing === undefined) rowsByKind.set(row.sourceType, [row])
      else existing.push(row)
    }

    const byKind: EmbedderFailedKindGroup[] = []
    let total = 0

    for (const kind of [...rowsByKind.keys()].sort(compareText)) {
      const handler = input.similarRegistry.get(kind)

      if (handler === undefined) continue

      const rows = rowsByKind.get(kind) ?? []

      const authorized = yield* readAuthorizedRecords(
        handler,
        input.workspaceId,
        rows.map(row => row.sourceId),
        input.reader
      )

      const sources: EmbedderFailedSource[] = []

      for (const row of rows) {
        if (row.embedderState !== 'active' && row.embedderState !== 'backfilling') continue

        const record = authorized.get(row.sourceId)

        if (record === undefined) continue

        sources.push({
          embedderId: row.embedderId,
          embedderState: row.embedderState,
          sourceType: row.sourceType,
          sourceId: row.sourceId,
          title: record.title,
          link: record.link,
          error: row.error,
          generation: row.generation.toString(),
          enqueuedAt: row.enqueuedAt.toISOString()
        })
      }

      if (sources.length === 0) continue

      byKind.push({ kind, sources })
      total += sources.length
    }

    return { byKind, total }
  })

export interface RetryFailedEmbeddingSourcesInput {
  readonly db: KitmanDbValue
  readonly workspaceId: string
  readonly reader: TeamReaderValue
  readonly canRetryAll: boolean
  readonly source?: EmbeddingSourceTarget | undefined
  readonly embeddingRegistry: EmbeddingSourceRegistryValue
  readonly similarRegistry: SimilarKindRegistryValue
  readonly now?: Date | undefined
}

const isTeamReadableIn = (
  db: KitmanDbValue | Parameters<Parameters<KitmanDbValue['transaction']>[0]>[0],
  workspaceId: string,
  teamId: string | null,
  reader: TeamReaderValue
): Effect.Effect<boolean, Error> => {
  if (teamId === null) return Effect.succeed(true)

  return db
    .select({ id: teams.id })
    .from(teams)
    .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId), readableTeam(teams.id, reader)))
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))
}

/**
 * Retries failed embedding sources in `workspaceId` (all failed sources for owners/admins, or a single source).
 * Re-reads each source through `embeddingRegistry`: missing, deleted, rejected, or opted-out sources are deleted
 * instead of re-queued; eligible sources become `pending` with an incremented `generation` and cleared `error`.
 *
 * Non-admin callers may retry only a single source they can read; unreadable or missing sources fail with
 * `ApplicationNotFoundError`.
 */
export const retryFailedEmbeddingSources = (
  input: RetryFailedEmbeddingSourcesInput
): Effect.Effect<WorkspaceEmbedderRetryResult, Error> =>
  Effect.gen(function* () {
    const now = input.now ?? (yield* currentDate)
    const target = input.source

    if (target === undefined && !input.canRetryAll) {
      return yield* new ApplicationError('forbidden', 'Workspace owner/admin approval required')
    }

    let preCheckedSimilarReadable: boolean | undefined

    if (target !== undefined && !input.canRetryAll) {
      const existing = yield* input.db
        .select({
          embedderId: embeddingSources.embedderId,
          readable: sql<boolean>`${readableTeam(embeddingSources.ownerTeamId, input.reader) ?? sql`true`}`
        })
        .from(embeddingSources)
        .innerJoin(embedders, eq(embedders.id, embeddingSources.embedderId))
        .where(
          and(
            eq(embeddingSources.workspaceId, input.workspaceId),
            eq(embeddingSources.sourceType, target.sourceType),
            eq(embeddingSources.sourceId, target.sourceId),
            eq(embeddingSources.status, 'failed'),
            inArray(embedders.state, ['active', 'backfilling'])
          )
        )

      if (existing.length === 0 || existing.some(row => !row.readable)) {
        return yield* new ApplicationNotFoundError('Not found')
      }

      const similarHandler = input.similarRegistry.get(target.sourceType)

      if (similarHandler === undefined) {
        return yield* new ApplicationNotFoundError('Not found')
      }

      const record = yield* similarHandler
        .read({ workspaceId: input.workspaceId, id: target.sourceId })
        .pipe(Effect.provideService(TeamReader, input.reader))

      preCheckedSimilarReadable = record !== undefined
    }

    return yield* input.db.transaction(tx =>
      Effect.gen(function* () {
        const whereClause = and(
          eq(embeddingSources.workspaceId, input.workspaceId),
          eq(embeddingSources.status, 'failed'),
          isNull(embeddingSources.leaseWorkUnitId),
          inArray(embedders.state, ['active', 'backfilling']),
          target === undefined
            ? undefined
            : and(eq(embeddingSources.sourceType, target.sourceType), eq(embeddingSources.sourceId, target.sourceId))
        )

        const lockedRows = yield* tx
          .select({
            embedderId: embeddingSources.embedderId,
            sourceType: embeddingSources.sourceType,
            sourceId: embeddingSources.sourceId,
            ownerTeamId: embeddingSources.ownerTeamId
          })
          .from(embeddingSources)
          .innerJoin(embedders, eq(embedders.id, embeddingSources.embedderId))
          .where(whereClause)
          .orderBy(asc(embeddingSources.sourceType), asc(embeddingSources.sourceId), asc(embeddingSources.embedderId))
          .for('update', { of: embeddingSources, skipLocked: true })

        if (target !== undefined && lockedRows.length === 0) {
          const anyFailed = yield* tx
            .select({
              embedderId: embeddingSources.embedderId,
              readable: sql<boolean>`${readableTeam(embeddingSources.ownerTeamId, input.reader) ?? sql`true`}`
            })
            .from(embeddingSources)
            .innerJoin(embedders, eq(embedders.id, embeddingSources.embedderId))
            .where(
              and(
                eq(embeddingSources.workspaceId, input.workspaceId),
                eq(embeddingSources.sourceType, target.sourceType),
                eq(embeddingSources.sourceId, target.sourceId),
                eq(embeddingSources.status, 'failed'),
                inArray(embedders.state, ['active', 'backfilling'])
              )
            )

          if (anyFailed.length === 0 || (!input.canRetryAll && anyFailed.some(row => !row.readable))) {
            return yield* new ApplicationNotFoundError('Not found')
          }

          return { requeued: 0, removed: 0, skipped: anyFailed.length }
        }

        let requeued = 0
        let removed = 0
        let skipped = 0

        for (const row of lockedRows) {
          if (!input.canRetryAll && !(yield* isTeamReadableIn(tx, input.workspaceId, row.ownerTeamId, input.reader))) {
            return yield* new ApplicationNotFoundError('Not found')
          }

          const embedHandler = input.embeddingRegistry.get(row.sourceType)

          if (embedHandler === undefined) {
            if (!input.canRetryAll) return yield* new ApplicationNotFoundError('Not found')
            skipped += 1
            continue
          }

          const readResult = yield* embedHandler.read(tx, row.sourceId)

          if (readResult.status === 'missing' || !readResult.eligible) {
            if (!input.canRetryAll && row.sourceType === 'memory' && readResult.status === 'found') {
              const readableMemory = yield* isMemoryReadableBy(tx, input.workspaceId, row.sourceId, input.reader)

              if (!readableMemory) return yield* new ApplicationNotFoundError('Not found')
            }

            yield* deleteSourceIn(
              tx,
              { workspaceId: input.workspaceId, sourceType: row.sourceType, sourceId: row.sourceId },
              row.embedderId
            )
            removed += 1
            continue
          }

          if (!input.canRetryAll) {
            const effectiveReadable = yield* isTeamReadableIn(
              tx,
              input.workspaceId,
              readResult.effectiveTeamId,
              input.reader
            )

            if (!effectiveReadable || preCheckedSimilarReadable !== true) {
              return yield* new ApplicationNotFoundError('Not found')
            }
          }

          const teamState = yield* lockTeamForEmbeddingIn(tx, input.workspaceId, readResult.effectiveTeamId)

          if (teamState === 'missing' || teamState === 'opted_out') {
            yield* deleteSourceIn(
              tx,
              { workspaceId: input.workspaceId, sourceType: row.sourceType, sourceId: row.sourceId },
              row.embedderId
            )
            removed += 1
            continue
          }

          if (teamState === 'locked') {
            skipped += 1
            continue
          }

          const updated = yield* tx
            .update(embeddingSources)
            .set({
              status: 'pending',
              generation: sql`${embeddingSources.generation} + 1`,
              ownerTeamId: readResult.effectiveTeamId,
              error: null,
              enqueuedAt: now,
              leaseWorkUnitId: null
            })
            .where(
              and(
                eq(embeddingSources.embedderId, row.embedderId),
                eq(embeddingSources.workspaceId, input.workspaceId),
                eq(embeddingSources.sourceType, row.sourceType),
                eq(embeddingSources.sourceId, row.sourceId),
                eq(embeddingSources.status, 'failed'),
                isNull(embeddingSources.leaseWorkUnitId)
              )
            )
            .returning({ embedderId: embeddingSources.embedderId })

          if (updated.length === 0) {
            skipped += 1
            continue
          }

          if (readResult.effectiveTeamId !== row.ownerTeamId) {
            yield* tx
              .update(contextEmbeddings)
              .set({ ownerTeamId: readResult.effectiveTeamId })
              .where(
                and(
                  eq(contextEmbeddings.embedderId, row.embedderId),
                  eq(contextEmbeddings.workspaceId, input.workspaceId),
                  eq(contextEmbeddings.sourceType, row.sourceType),
                  eq(contextEmbeddings.sourceId, row.sourceId)
                )
              )
          }

          requeued += 1
        }

        return { requeued, removed, skipped }
      })
    )
  })
