import { canonicalSha256, createId } from '@kitman/core'
import {
  lifecycleCases,
  lifecycleResidue,
  lifecycleTombstones,
  runFiles,
  runs,
  stepAttemptCheckpoints,
  stepAttempts,
  storageDisposals,
  taskAssets,
  tasks,
  workspaceStorage,
  type RunFilePurpose,
  type StoragePurpose
} from '@kitman/db'
import { and, asc, count, eq, gt, inArray, isNotNull, lt, lte, ne, notExists, or, sql, type SQL } from 'drizzle-orm'
import { currentDate, toDate } from '@kitman/core/time'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import * as Schema from 'effect/Schema'
import { KitmanDb, type KitmanDbValue } from './db'
import { appendLifecycleTransition } from './lifecycle-transition'
import { ObjectStorage, type ObjectStorageValue } from './object-storage'
import type { Transaction } from './program-journal'
import { announceRunFile } from './run-file-uploads'

export type { StoragePurpose } from '@kitman/db'

export class StorageQuotaExceeded extends Schema.TaggedError<StorageQuotaExceeded>()('StorageQuotaExceeded', {
  quotaBytes: Schema.Int,
  usedBytes: Schema.Int,
  requestedBytes: Schema.Int
}) {
  override get message() {
    return `This upload needs ${this.requestedBytes} bytes, and the Workspace already holds ${this.usedBytes} of its ${this.quotaBytes}-byte storage quota`
  }
}

const columns = {
  run_file: { used: 'runFileUsedBytes', reserved: 'runFileReservedBytes' },
  task_asset: { used: 'taskAssetUsedBytes', reserved: 'taskAssetReservedBytes' },
  checkpoint: { used: 'checkpointUsedBytes', reserved: 'checkpointReservedBytes' }
} as const

const heldBytes = sql.join(
  Object.values(columns).flatMap(({ used, reserved }) => [workspaceStorage[used], workspaceStorage[reserved]]),
  sql` + `
)

/** The ledger column a Run File's bytes count in. */
export const ledgerPurpose = (purpose: RunFilePurpose): StoragePurpose =>
  purpose === 'checkpoint' ? 'checkpoint' : 'run_file'

type LedgerChange = { readonly workspaceId: string; readonly purpose: StoragePurpose; readonly bytes: number }

const atLeastZero = (value: SQL) => sql`GREATEST(${value}, 0)`

const ensureLedger = (tx: Transaction, workspaceId: string) =>
  tx.insert(workspaceStorage).values({ workspaceId }).onConflictDoNothing()

const changeLedger = (
  tx: Transaction,
  workspaceId: string,
  set: Partial<Record<(typeof columns)[StoragePurpose][keyof (typeof columns)[StoragePurpose]], SQL>>
) =>
  tx
    .update(workspaceStorage)
    .set({ ...set, updatedAt: sql`now()` })
    .where(eq(workspaceStorage.workspaceId, workspaceId))

/** Holds bytes for an upload, refused when the Workspace's used and reserved bytes would pass its quota. */
export const reserveStorage = (tx: Transaction, input: LedgerChange & { readonly quotaBytes: number }) =>
  Effect.gen(function* () {
    const column = columns[input.purpose].reserved
    yield* ensureLedger(tx, input.workspaceId)

    const [reserved] = yield* tx
      .update(workspaceStorage)
      .set({ [column]: sql`${workspaceStorage[column]} + ${input.bytes}`, updatedAt: sql`now()` })
      .where(
        and(
          eq(workspaceStorage.workspaceId, input.workspaceId),
          sql`${heldBytes} + ${input.bytes} <= ${input.quotaBytes}`
        )
      )
      .returning({ workspaceId: workspaceStorage.workspaceId })

    if (reserved !== undefined) return

    const [held] = yield* tx
      .select({ bytes: heldBytes.mapWith(Number) })
      .from(workspaceStorage)
      .where(eq(workspaceStorage.workspaceId, input.workspaceId))

    return yield* new StorageQuotaExceeded({
      quotaBytes: input.quotaBytes,
      usedBytes: held?.bytes ?? 0,
      requestedBytes: input.bytes
    })
  })

/** A completed upload's reserved bytes become used. */
export const convertStorage = (tx: Transaction, input: LedgerChange) => {
  const { used, reserved } = columns[input.purpose]

  return changeLedger(tx, input.workspaceId, {
    [used]: sql`${workspaceStorage[used]} + ${input.bytes}`,
    [reserved]: atLeastZero(sql`${workspaceStorage[reserved]} - ${input.bytes}`)
  })
}

/** A rejected or abandoned upload's reserved bytes go. */
export const releaseStorage = (tx: Transaction, input: LedgerChange) => {
  const { reserved } = columns[input.purpose]

  return changeLedger(tx, input.workspaceId, {
    [reserved]: atLeastZero(sql`${workspaceStorage[reserved]} - ${input.bytes}`)
  })
}

/** Counts bytes stored without a reservation, never refused; negative `bytes` count a smaller replacement. */
export const useStorage = (tx: Transaction, input: LedgerChange) =>
  Effect.andThen(ensureLedger(tx, input.workspaceId), () => {
    const { used } = columns[input.purpose]

    return changeLedger(tx, input.workspaceId, { [used]: atLeastZero(sql`${workspaceStorage[used]} + ${input.bytes}`) })
  })

const freeStorage = (tx: Transaction, input: LedgerChange) => {
  const { used } = columns[input.purpose]

  return changeLedger(tx, input.workspaceId, { [used]: atLeastZero(sql`${workspaceStorage[used]} - ${input.bytes}`) })
}

export type WorkspaceStorageUsage = Record<
  StoragePurpose,
  { readonly usedBytes: number; readonly reservedBytes: number }
>

export const workspaceStorageUsage = (db: Transaction, workspaceId: string) =>
  Effect.map(
    db.select().from(workspaceStorage).where(eq(workspaceStorage.workspaceId, workspaceId)),
    ([row]): WorkspaceStorageUsage => {
      const of = (purpose: StoragePurpose) => ({
        usedBytes: row?.[columns[purpose].used] ?? 0,
        reservedBytes: row?.[columns[purpose].reserved] ?? 0
      })

      return { run_file: of('run_file'), task_asset: of('task_asset'), checkpoint: of('checkpoint') }
    }
  )

export const runFileRetention = (db: Transaction, workspaceId: string) =>
  Effect.map(
    db
      .select({ days: workspaceStorage.runFileRetentionDays })
      .from(workspaceStorage)
      .where(eq(workspaceStorage.workspaceId, workspaceId)),
    ([row]) => row?.days ?? null
  )

export const setRunFileRetention = (tx: Transaction, workspaceId: string, days: number | null) =>
  tx
    .insert(workspaceStorage)
    .values({ workspaceId, runFileRetentionDays: days })
    .onConflictDoUpdate({
      target: workspaceStorage.workspaceId,
      set: { runFileRetentionDays: days, updatedAt: sql`now()` }
    })

const expiredReason = 'retention'

const day = 24 * 60 * 60 * 1000

/** A Workspace's available evidence files whose Run settled more than `days` before `now`. */
const pastRetention = (workspaceId: string, days: number, now: Date) =>
  and(
    eq(runFiles.workspaceId, workspaceId),
    eq(runFiles.status, 'available'),
    eq(runFiles.purpose, 'evidence'),
    inArray(
      runFiles.runId,
      sql`(SELECT ${runs.id} FROM ${runs} WHERE ${and(
        eq(runs.workspaceId, workspaceId),
        inArray(runs.status, ['completed', 'failed', 'canceled', 'expired']),
        lt(runs.completedAt, toDate(now.getTime() - days * day))
      )})`
    )
  )

export const countPastRetention = (db: Transaction, workspaceId: string, days: number | null, now: Date) =>
  days === null
    ? Effect.succeed(0)
    : Effect.map(
        db
          .select({ files: count() })
          .from(runFiles)
          .where(pastRetention(workspaceId, days, now)),
        ([counted]) => counted?.files ?? 0
      )

/**
 * Marks every Workspace's Run Files past its retention for disposal, which makes them `expired`. Checkpoint files are
 * never expired.
 */
export const expireRunFiles = (db: KitmanDbValue, now: Date) =>
  Effect.gen(function* () {
    const retained = yield* db
      .select({ workspaceId: workspaceStorage.workspaceId, days: workspaceStorage.runFileRetentionDays })
      .from(workspaceStorage)
      .where(isNotNull(workspaceStorage.runFileRetentionDays))

    yield* Effect.forEach(
      retained.flatMap(({ workspaceId, days }) => (days === null ? [] : [{ workspaceId, days }])),
      ({ workspaceId, days }) =>
        db.transaction(tx =>
          Effect.gen(function* () {
            const expiring = yield* tx
              .update(runFiles)
              .set({ status: 'removing', reason: expiredReason, updatedAt: now })
              .where(pastRetention(workspaceId, days, now))
              .returning({ objectKey: runFiles.objectKey, byteSize: runFiles.byteSize })

            yield* markForDisposal(
              tx,
              expiring.map(file => ({
                workspaceId,
                objectKey: file.objectKey,
                bytes: file.byteSize,
                purpose: 'run_file'
              }))
            )
          })
        ),
      { discard: true }
    )
  })

export type StorageDisposal = {
  readonly workspaceId: string
  /** A key ending in `/` deletes everything under that prefix. */
  readonly objectKey: string
  /** The used bytes deleting the object frees. */
  readonly bytes: number
  readonly purpose?: StoragePurpose
  /** An unfinished multipart upload to the key, aborted first. */
  readonly uploadId?: string | null
}

/** Queues objects for the worker to delete; an object already queued keeps its entry. Answers each entry's id. */
export const markForDisposal = (tx: Transaction, entries: readonly StorageDisposal[]) =>
  entries.length === 0
    ? Effect.succeed([])
    : Effect.map(
        tx
          .insert(storageDisposals)
          .values(
            entries.map(entry => ({
              id: createId(),
              workspaceId: entry.workspaceId,
              objectKey: entry.objectKey,
              bytes: entry.bytes,
              purpose: entry.purpose ?? null,
              uploadId: entry.uploadId ?? null
            }))
          )
          .onConflictDoUpdate({ target: storageDisposals.objectKey, set: { objectKey: sql`excluded.object_key` } })
          .returning({ id: storageDisposals.id }),
        rows => rows.map(row => row.id)
      )

/** How a lifecycle case names one of its queued objects as residue. */
export const disposalResidueRef = (disposalId: string) => `storage-disposal:${disposalId}`

export const disposalResidueKind = 'storage_object'

/**
 * Marks every object a Workspace, Team or Task holds for disposal: its Task assets and checkpoint sessions, and for
 * a Workspace everything under its prefixes. Answers the queued entries' ids.
 */
export const markScopeForDisposal = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly kind: 'workspace' | 'team' | 'task'; readonly id: string }
) =>
  Effect.gen(function* () {
    const { workspaceId } = scope

    const assetScope = Match.value(scope.kind).pipe(
      Match.when('workspace', () => undefined),
      Match.when('task', () => eq(taskAssets.taskId, scope.id)),
      Match.when('team', () =>
        inArray(
          taskAssets.taskId,
          tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.teamId, scope.id)))
        )
      ),
      Match.exhaustive
    )

    const assets = yield* tx
      .select({
        id: taskAssets.id,
        objectKey: taskAssets.objectKey,
        byteSize: taskAssets.byteSize,
        status: taskAssets.status
      })
      .from(taskAssets)
      .where(and(eq(taskAssets.workspaceId, workspaceId), ne(taskAssets.status, 'deleted'), assetScope))

    if (assets.length > 0)
      yield* tx
        .update(taskAssets)
        .set({ status: 'deleted', deletedAt: sql`now()`, updatedAt: sql`now()` })
        .where(
          inArray(
            taskAssets.id,
            assets.map(asset => asset.id)
          )
        )

    const attemptScope = Match.value(scope.kind).pipe(
      Match.when('workspace', () => undefined),
      Match.when('task', () => eq(stepAttempts.taskId, scope.id)),
      Match.when('team', () => eq(stepAttempts.teamId, scope.id)),
      Match.exhaustive
    )

    // Their files go with the scope's Run Files below.
    const sessions = yield* tx
      .select({ stepAttemptId: stepAttemptCheckpoints.stepAttemptId })
      .from(stepAttemptCheckpoints)
      .innerJoin(stepAttempts, eq(stepAttempts.id, stepAttemptCheckpoints.stepAttemptId))
      .where(
        and(
          eq(stepAttemptCheckpoints.workspaceId, workspaceId),
          sql`${stepAttemptCheckpoints.sessionFileId} IS NOT NULL`,
          attemptScope
        )
      )

    if (sessions.length > 0)
      yield* tx
        .update(stepAttemptCheckpoints)
        .set({ sessionFileId: null, harness: null, sessionId: null, sessionName: null })
        .where(
          inArray(
            stepAttemptCheckpoints.stepAttemptId,
            sessions.map(session => session.stepAttemptId)
          )
        )

    const fileScope = Match.value(scope.kind).pipe(
      Match.when('workspace', () => undefined),
      Match.when('task', () => eq(runFiles.taskId, scope.id)),
      Match.when('team', () => eq(runFiles.teamId, scope.id)),
      Match.exhaustive
    )

    const files = yield* tx
      .select({
        id: runFiles.id,
        objectKey: runFiles.objectKey,
        byteSize: runFiles.byteSize,
        status: runFiles.status,
        purpose: runFiles.purpose,
        uploadId: runFiles.uploadId
      })
      .from(runFiles)
      .where(
        and(eq(runFiles.workspaceId, workspaceId), inArray(runFiles.status, ['uploading', 'available']), fileScope)
      )

    if (files.length > 0)
      yield* tx
        .update(runFiles)
        .set({ status: 'removing', updatedAt: sql`now()` })
        .where(
          inArray(
            runFiles.id,
            files.map(file => file.id)
          )
        )

    const pendingBytes = assets.reduce((sum, asset) => sum + (asset.status === 'pending' ? asset.byteSize : 0), 0)

    const ids = yield* markForDisposal(tx, [
      ...assets.map(asset => ({
        workspaceId,
        objectKey: asset.objectKey,
        bytes: asset.status === 'available' ? asset.byteSize : 0,
        purpose: 'task_asset' as const
      })),
      ...files.map(file => ({
        workspaceId,
        objectKey: file.objectKey,
        bytes: file.status === 'available' ? file.byteSize : 0,
        purpose: ledgerPurpose(file.purpose),
        uploadId: file.uploadId
      })),
      ...(scope.kind === 'workspace'
        ? [`workspaces/${workspaceId}/`, `step-checkpoints/${workspaceId}/`].map(objectKey => ({
            workspaceId,
            objectKey,
            bytes: 0
          }))
        : [])
    ])

    if (pendingBytes > 0) yield* releaseStorage(tx, { workspaceId, purpose: 'task_asset', bytes: pendingBytes })

    for (const file of files)
      if (file.status === 'uploading')
        yield* releaseStorage(tx, { workspaceId, purpose: ledgerPurpose(file.purpose), bytes: file.byteSize })

    // Objects a removal, retention, replacement or rejection queued earlier are the scope's residue too.
    const queuedEarlier = yield* tx
      .select({ id: storageDisposals.id })
      .from(storageDisposals)
      .where(
        and(
          eq(storageDisposals.workspaceId, workspaceId),
          scope.kind === 'workspace'
            ? undefined
            : or(
                inArray(
                  storageDisposals.objectKey,
                  tx
                    .select({ objectKey: taskAssets.objectKey })
                    .from(taskAssets)
                    .where(and(eq(taskAssets.workspaceId, workspaceId), assetScope))
                ),
                inArray(
                  storageDisposals.objectKey,
                  tx
                    .select({ objectKey: runFiles.objectKey })
                    .from(runFiles)
                    .where(and(eq(runFiles.workspaceId, workspaceId), fileScope))
                )
              )
        )
      )

    return [...new Set([...ids, ...queuedEarlier.map(entry => entry.id)])]
  })

const retryDelayMillis = (attempts: number) => Math.min(30_000 * 2 ** attempts, 3_600_000)

const disposalActor = { actorType: 'agent', actorId: 'kitman-disposal' } as const

/** Resolves the entry's residue on lifecycle cases, and moves a case it was the last unknown residue of on. */
const resolveResidue = (tx: Transaction, entry: typeof storageDisposals.$inferSelect, now: Date) =>
  Effect.gen(function* () {
    const resourceRef = disposalResidueRef(entry.id)

    const naming = and(
      eq(lifecycleResidue.resourceKind, disposalResidueKind),
      eq(lifecycleResidue.resourceRef, resourceRef)
    )

    const holders = yield* tx
      .selectDistinct({ caseId: lifecycleResidue.caseId })
      .from(lifecycleResidue)
      .where(and(naming, eq(lifecycleResidue.disposition, 'unknown')))

    if (holders.length === 0) return

    const caseIds = holders.map(holder => holder.caseId).sort()

    const cases = yield* tx
      .select()
      .from(lifecycleCases)
      .where(inArray(lifecycleCases.id, caseIds))
      .orderBy(asc(lifecycleCases.id))
      .for('update')

    yield* tx
      .update(lifecycleResidue)
      .set({ disposition: 'deleted', receiptDigest: canonicalSha256({ resourceRef, objectKey: entry.objectKey }) })
      .where(and(naming, inArray(lifecycleResidue.caseId, caseIds)))

    for (const row of cases) {
      const erasedWithResidue = row.state === 'erased' && row.residueUnknown

      if (row.state !== 'residue_unknown' && !erasedWithResidue) continue

      const [unresolved] = yield* tx
        .select({ id: lifecycleResidue.id })
        .from(lifecycleResidue)
        .where(and(eq(lifecycleResidue.caseId, row.id), eq(lifecycleResidue.disposition, 'unknown')))
        .limit(1)

      if (unresolved !== undefined) continue

      // An erased case has no state left to move to; its last object gone, it and its tombstone say so.
      if (erasedWithResidue) {
        yield* tx
          .update(lifecycleCases)
          .set({ residueUnknown: false, updatedAt: now })
          .where(eq(lifecycleCases.id, row.id))
        yield* tx
          .update(lifecycleTombstones)
          .set({ residueDisposition: 'deleted' })
          .where(eq(lifecycleTombstones.caseId, row.id))
        continue
      }

      yield* tx
        .update(lifecycleCases)
        .set({ state: 'draining', residueUnknown: false, resourceVersion: row.resourceVersion + 1, updatedAt: now })
        .where(eq(lifecycleCases.id, row.id))
      yield* appendLifecycleTransition(tx, {
        caseId: row.id,
        fromState: row.state,
        toState: 'draining',
        resourceVersionBefore: row.resourceVersion,
        resourceVersionAfter: row.resourceVersion + 1,
        requestDigest: canonicalSha256({ caseId: row.id, resourceRef }),
        reasonClass: 'residue_reconciled',
        actor: disposalActor,
        metadata: { workspaceId: row.workspaceId, residueUnknown: false },
        now
      })
    }
  })

const settleDisposal = (tx: Transaction, entry: typeof storageDisposals.$inferSelect, now: Date) =>
  Effect.gen(function* () {
    const [removed] = yield* tx
      .delete(storageDisposals)
      .where(eq(storageDisposals.id, entry.id))
      .returning({ id: storageDisposals.id })

    if (removed === undefined) return

    yield* resolveResidue(tx, entry, now)

    const settled = yield* tx
      .update(runFiles)
      .set({
        status: sql`CASE WHEN ${runFiles.removedBy} IS NULL AND ${runFiles.reason} = ${expiredReason} THEN 'expired' ELSE 'removed' END`,
        removedAt: sql`coalesce(${runFiles.removedAt}, ${now})`,
        updatedAt: now
      })
      .where(
        and(
          eq(runFiles.workspaceId, entry.workspaceId),
          eq(runFiles.objectKey, entry.objectKey),
          sql`${runFiles.status} = 'removing'`
        )
      )
      .returning()

    yield* Effect.forEach(settled, file => announceRunFile(tx, file), { discard: true })

    if (entry.purpose !== null && entry.bytes > 0)
      yield* freeStorage(tx, { workspaceId: entry.workspaceId, purpose: entry.purpose, bytes: entry.bytes })
  })

/**
 * Deletes the objects due for disposal. Each one's bytes are freed and its entry removed only once its delete
 * succeeds; a failed delete is tried again later, each time after a longer wait.
 */
export const disposeStorage = (
  db: KitmanDbValue,
  objects: ObjectStorageValue,
  options: { readonly now: Date; readonly limit?: number; readonly workspaceId?: string }
) =>
  Effect.gen(function* () {
    const due = yield* db
      .select()
      .from(storageDisposals)
      .where(
        and(
          lte(storageDisposals.nextAttemptAt, options.now),
          options.workspaceId === undefined ? undefined : eq(storageDisposals.workspaceId, options.workspaceId),
          // A live upload URL would put the object back after its delete.
          notExists(
            db
              .select({ id: runFiles.id })
              .from(runFiles)
              .where(
                and(
                  eq(runFiles.workspaceId, storageDisposals.workspaceId),
                  sql`starts_with(${runFiles.objectKey}, ${storageDisposals.objectKey})`,
                  gt(runFiles.slotExpiresAt, options.now)
                )
              )
          ),
          notExists(
            db
              .select({ id: taskAssets.id })
              .from(taskAssets)
              .where(
                and(
                  eq(taskAssets.workspaceId, storageDisposals.workspaceId),
                  sql`starts_with(${taskAssets.objectKey}, ${storageDisposals.objectKey})`,
                  gt(taskAssets.uploadExpiresAt, options.now)
                )
              )
          )
        )
      )
      .orderBy(asc(storageDisposals.nextAttemptAt), asc(storageDisposals.id))
      .limit(options.limit ?? 100)

    yield* Effect.forEach(
      due,
      entry =>
        (entry.uploadId === null
          ? Effect.void
          : objects.abortMultipart(entry.objectKey, { uploadId: entry.uploadId })
        ).pipe(
          Effect.andThen(
            entry.objectKey.endsWith('/') ? objects.deletePrefix(entry.objectKey) : objects.delete(entry.objectKey)
          ),
          Effect.andThen(db.transaction(tx => settleDisposal(tx, entry, options.now))),
          Effect.catch(error =>
            Effect.andThen(
              db
                .update(storageDisposals)
                .set({
                  attempts: entry.attempts + 1,
                  nextAttemptAt: toDate(options.now.getTime() + retryDelayMillis(entry.attempts))
                })
                .where(eq(storageDisposals.id, entry.id)),
              Effect.logWarning('storage_disposal_failed', error.message)
            )
          )
        ),
      { discard: true }
    )
  })

/**
 * Measures checkpoint sessions kept with no digest from their objects, counting on the ledger only the bytes their
 * recorded size had not counted; one whose object is gone can no longer be resumed from, so it is removed and frees them.
 */
export const measureLegacyCheckpoints = (db: KitmanDbValue, objects: ObjectStorageValue, limit = 100) =>
  Effect.gen(function* () {
    const unmeasured = and(
      eq(runFiles.purpose, 'checkpoint'),
      eq(runFiles.status, 'available'),
      eq(runFiles.sha256, '')
    )

    const files = yield* db
      .select({
        id: runFiles.id,
        workspaceId: runFiles.workspaceId,
        objectKey: runFiles.objectKey,
        byteSize: runFiles.byteSize
      })
      .from(runFiles)
      .where(unmeasured)
      .limit(limit)

    yield* Effect.forEach(
      files,
      file =>
        objects.digest(file.objectKey).pipe(
          Effect.flatMap(digest =>
            db.transaction(tx =>
              Effect.gen(function* () {
                const now = yield* currentDate

                const [measured] = yield* tx
                  .update(runFiles)
                  .set(
                    digest === undefined
                      ? { status: 'removed', reason: 'missing', removedAt: now, updatedAt: now }
                      : { byteSize: digest.byteSize, sha256: digest.sha256, updatedAt: now }
                  )
                  .where(and(eq(runFiles.id, file.id), unmeasured))
                  .returning({ id: runFiles.id })

                if (measured !== undefined)
                  yield* useStorage(tx, {
                    workspaceId: file.workspaceId,
                    purpose: 'checkpoint',
                    bytes: (digest?.byteSize ?? 0) - file.byteSize
                  })
              })
            )
          ),
          Effect.catch(error => Effect.logWarning('legacy_checkpoint_unmeasured', error.message))
        ),
      { discard: true }
    )
  })

/**
 * The worker's pass: it expires Run Files past their Workspace's retention, disposes of the objects due, then measures
 * legacy checkpoint sessions.
 */
export class StorageDisposer extends Context.Service<
  StorageDisposer,
  { readonly dispose: Effect.Effect<void, Error> }
>()('StorageDisposer') {}

export const StorageDisposerLive = Layer.effect(
  StorageDisposer,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const objects = yield* ObjectStorage

    return {
      dispose: Effect.flatMap(currentDate, now =>
        expireRunFiles(db, now).pipe(
          Effect.andThen(disposeStorage(db, objects, { now })),
          Effect.andThen(measureLegacyCheckpoints(db, objects))
        )
      )
    }
  })
)

/** Task assets' quota on the Workspace storage ledger. */
export interface WorkspaceStorageValue {
  readonly quotaBytes: number
  readonly reserve: (tx: Transaction, input: LedgerChange) => Effect.Effect<void, StorageQuotaExceeded | Error>
  readonly convert: (tx: Transaction, input: LedgerChange) => Effect.Effect<void, Error>
  readonly release: (tx: Transaction, input: LedgerChange) => Effect.Effect<void, Error>
  readonly markForDisposal: (tx: Transaction, entries: readonly StorageDisposal[]) => Effect.Effect<unknown, Error>
}

export class WorkspaceStorage extends Context.Service<WorkspaceStorage, WorkspaceStorageValue>()('WorkspaceStorage') {}

export const defaultStorageQuotaBytes = 10 * 1024 ** 3

export const makeWorkspaceStorage = (quotaBytes: number): WorkspaceStorageValue => ({
  quotaBytes,
  reserve: (tx, input) => reserveStorage(tx, { ...input, quotaBytes }),
  convert: (tx, input) => Effect.asVoid(convertStorage(tx, input)),
  release: (tx, input) => Effect.asVoid(releaseStorage(tx, input)),
  markForDisposal
})
