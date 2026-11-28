import { currentDate } from '@kitman/core/time'
import {
  createId,
  LiveEventTypes,
  type TaskAsset,
  type TaskAssetCompleteResponse,
  type TaskAssetCreate,
  type TaskAssetList as TaskAssetListSchema,
  type TaskAssetDeleteResponse,
  type TaskAssetDownloadUrlResponse,
  type TaskAssetUploadResponse
} from '@kitman/core'
import { WorkspaceStorage } from '@kitman/application'
import { taskAssets, taskThreadEntries, workSessions, type tasks } from '@kitman/db'
import { and, desc, eq, ne } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, InternalError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { AssetStorageService, type AssetStorageUrl } from './asset-storage.service'
import { createDomainChangeModule } from './domain-change'
import { taskLiveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { createDbTaskAccessModule } from './task-access'
import { WorkspaceAccessService } from './workspace-access.service'
import { threadActorFields } from './task-thread.service'

type TaskAssetListValue = (typeof TaskAssetListSchema)['Type']

export interface TaskAssetListOptions {
  readonly limit?: number
}

export interface TaskAssetDeleteOptions {
  readonly requireCreatedByActor?: boolean
}

interface TaskAssetServiceValue {
  readonly createUpload: (
    actor: ActorContext,
    taskId: string,
    input: TaskAssetCreate
  ) => Effect.Effect<TaskAssetUploadResponse, Error>
  readonly list: (
    actor: ActorContext,
    taskId: string,
    options?: TaskAssetListOptions
  ) => Effect.Effect<TaskAssetListValue, Error>
  readonly complete: (actor: ActorContext, assetId: string) => Effect.Effect<TaskAssetCompleteResponse, Error>
  readonly getDownloadUrl: (actor: ActorContext, assetId: string) => Effect.Effect<TaskAssetDownloadUrlResponse, Error>
  readonly delete: (
    actor: ActorContext,
    assetId: string,
    options?: TaskAssetDeleteOptions
  ) => Effect.Effect<TaskAssetDeleteResponse, Error>
}

export class TaskAssetService extends Context.Service<TaskAssetService, TaskAssetServiceValue>()('TaskAssetService') {}

type TaskAssetRow = typeof taskAssets.$inferSelect

type TaskRow = typeof tasks.$inferSelect

function toAssetValue(row: TaskAssetRow): TaskAsset {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
    filename: row.filename,
    contentType: row.contentType,
    byteSize: row.byteSize,
    checksumSha256: row.checksumSha256,
    ...(row.description === null ? undefined : { description: row.description }),
    // SAFETY: the column only stores values this service writes from the same domain union.
    status: row.status as TaskAsset['status'],
    // SAFETY: the column only stores values this service writes from the same domain union.
    createdByActorType: row.createdByActorType as TaskAsset['createdByActorType'],
    createdByActorId: row.createdByActorId,
    ...(row.delegatedByUserId === null ? undefined : { delegatedByUserId: row.delegatedByUserId }),
    ...(row.deletedAt === null ? undefined : { deletedAt: row.deletedAt.toISOString() }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function assetDeletedEvent(actor: ActorContext, task: TaskRow, asset: TaskAssetRow) {
  return taskLiveEvent({
    type: LiveEventTypes.TaskAssetDeleted,
    actor,
    workspaceId: asset.workspaceId,
    teamId: task.teamId,
    taskId: asset.taskId,
    ...(asset.sessionId === null ? undefined : { sessionId: asset.sessionId }),
    source: `/workspaces/${asset.workspaceId}/tasks/${asset.taskId}/assets/${asset.id}`,
    subject: asset.id,
    time: asset.updatedAt,
    data: { assetId: asset.id, status: asset.status }
  })
}

function storageUrlValue(url: AssetStorageUrl) {
  return {
    method: url.method,
    url: url.url,
    expiresAt: url.expiresAt.toISOString(),
    ...(url.headers === undefined ? undefined : { headers: url.headers })
  }
}

function sanitizeFilename(filename: string) {
  const name = filename.split(/[\\/]/).at(-1)?.trim() ?? ''
  const sanitized = name.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '')

  return sanitized || 'asset'
}

function objectKeyFor(item: TaskRow, assetId: string, filename: string) {
  return `workspaces/${item.workspaceId}/tasks/${item.id}/assets/${assetId}/${sanitizeFilename(filename)}`
}

function actorOwnsAsset(actor: ActorContext, asset: TaskAssetRow) {
  return asset.createdByActorType === actor.actorType && asset.createdByActorId === actor.actorId
}

function hideForbiddenAssetAccess<A, R>(effect: Effect.Effect<A, Error, R>) {
  return Effect.catchIf(
    effect,
    error => error instanceof ForbiddenError,
    () => Effect.fail(new NotFoundError('Task asset not found'))
  )
}

function validateChecksum(value: string) {
  if (!/^[a-fA-F0-9]{64}$/.test(value)) throw new BadRequestError('Asset checksumSha256 must be a SHA-256 hex digest')
}

export const TaskAssetServiceLive = Layer.effect(
  TaskAssetService,
  Effect.gen(function* () {
    const db = yield* Db
    const storage = yield* AssetStorageService
    const liveEvents = yield* LiveEventService
    const domainChanges = createDomainChangeModule(liveEvents)
    const workspaceAccess = yield* WorkspaceAccessService
    const ledger = yield* WorkspaceStorage

    const taskAccess = createDbTaskAccessModule(db, workspaceAccess)

    const requireAssetAccess = (actor: ActorContext, assetId: string) =>
      Effect.gen(function* () {
        const [asset] = yield* db.select().from(taskAssets).where(eq(taskAssets.id, assetId)).limit(1)

        if (!asset) return yield* new NotFoundError('Task asset not found')

        const { task } = yield* hideForbiddenAssetAccess(taskAccess.require(actor, asset.taskId))

        return { asset, task }
      })

    const requireSessionOnTask = (item: TaskRow, sessionId: string) =>
      Effect.gen(function* () {
        const [session] = yield* db.select().from(workSessions).where(eq(workSessions.id, sessionId)).limit(1)

        if (!session || session.workspaceId !== item.workspaceId || session.taskId !== item.id) {
          return yield* new NotFoundError('Session not found')
        }
      })

    return TaskAssetService.of({
      createUpload: (actor, taskId, input) =>
        Effect.gen(function* () {
          validateChecksum(input.checksumSha256)

          if (input.byteSize > storage.maxBytes)
            return yield* new BadRequestError(`Asset byteSize exceeds maximum of ${storage.maxBytes}`)
          const { task: item } = yield* taskAccess.require(actor, taskId)

          if (input.sessionId !== undefined) yield* requireSessionOnTask(item, input.sessionId)

          const assetId = createId()
          const objectKey = objectKeyFor(item, assetId, input.filename)

          const upload = yield* storage.createUploadUrl({
            objectKey,
            contentType: input.contentType,
            byteSize: input.byteSize
          })

          const asset = yield* domainChanges.commit<TaskAssetRow>({
            actor,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                yield* ledger.reserve(tx, {
                  workspaceId: item.workspaceId,
                  purpose: 'task_asset',
                  bytes: input.byteSize
                })

                const [asset] = yield* tx
                  .insert(taskAssets)
                  .values({
                    id: assetId,
                    workspaceId: item.workspaceId,
                    taskId: item.id,
                    ...(input.sessionId === undefined ? undefined : { sessionId: input.sessionId }),
                    storageProvider: storage.provider,
                    bucket: storage.bucket,
                    objectKey,
                    filename: input.filename,
                    contentType: input.contentType,
                    byteSize: input.byteSize,
                    checksumSha256: input.checksumSha256.toLowerCase(),
                    ...(input.description === undefined ? undefined : { description: input.description }),
                    status: 'pending',
                    uploadExpiresAt: upload.expiresAt,
                    createdByActorType: actor.actorType,
                    createdByActorId: actor.actorId,
                    delegatedByUserId: actor.actorType === 'delegated_agent' ? actor.delegatedByUserId : null
                  })
                  .returning()

                if (!asset) return yield* Effect.die(new Error('Task asset insert did not return a row'))

                return {
                  result: asset,
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.TaskAssetCreated,
                      actor,
                      workspaceId: asset.workspaceId,
                      teamId: item.teamId,
                      taskId: asset.taskId,
                      ...(asset.sessionId === null ? undefined : { sessionId: asset.sessionId }),
                      source: `/workspaces/${asset.workspaceId}/tasks/${asset.taskId}/assets/${asset.id}`,
                      subject: asset.id,
                      time: asset.createdAt,
                      data: {
                        assetId: asset.id,
                        status: asset.status,
                        filename: asset.filename,
                        contentType: asset.contentType,
                        byteSize: asset.byteSize
                      }
                    })
                  ]
                }
              })
          })

          if (asset === undefined)
            return yield* new InternalError({ message: 'Task asset creation did not return a row' })

          return { asset: toAssetValue(asset), upload: storageUrlValue(upload) }
        }),
      list: (actor, taskId, options) =>
        Effect.gen(function* () {
          yield* taskAccess.require(actor, taskId)
          const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100)

          const rows = yield* db
            .select()
            .from(taskAssets)
            .where(and(eq(taskAssets.taskId, taskId), ne(taskAssets.status, 'deleted')))
            .orderBy(desc(taskAssets.createdAt), desc(taskAssets.id))
            .limit(limit)

          return { items: rows.map(toAssetValue) }
        }),
      complete: (actor, assetId) =>
        Effect.gen(function* () {
          const { asset, task } = yield* requireAssetAccess(actor, assetId)

          if (asset.status === 'deleted') return yield* new NotFoundError('Task asset not found')

          if (asset.status !== 'pending') return yield* new BadRequestError('Only pending Task assets can be completed')

          const digest = yield* storage.digest({ objectKey: asset.objectKey })

          if (digest === undefined) return yield* new BadRequestError('Uploaded asset object was not found')

          const mismatch =
            digest.byteSize !== asset.byteSize
              ? 'Uploaded asset byte size does not match declared byteSize'
              : digest.sha256 !== asset.checksumSha256.toLowerCase()
                ? 'Uploaded asset checksum does not match declared checksumSha256'
                : undefined

          if (mismatch !== undefined) {
            yield* domainChanges.commit({
              actor,
              mutate: ({ db: tx }) =>
                Effect.gen(function* () {
                  const now = yield* currentDate

                  const [rejected] = yield* tx
                    .update(taskAssets)
                    .set({ status: 'deleted', deletedAt: now, updatedAt: now })
                    .where(and(eq(taskAssets.id, asset.id), eq(taskAssets.status, 'pending')))
                    .returning()

                  if (rejected === undefined) return { result: undefined, events: [] }

                  yield* ledger.markForDisposal(tx, [
                    { workspaceId: asset.workspaceId, objectKey: asset.objectKey, bytes: 0, purpose: 'task_asset' }
                  ])
                  yield* ledger.release(tx, {
                    workspaceId: asset.workspaceId,
                    purpose: 'task_asset',
                    bytes: asset.byteSize
                  })

                  return { result: undefined, events: [assetDeletedEvent(actor, task, rejected)] }
                })
            })

            return yield* new BadRequestError(mismatch)
          }

          const updated = yield* domainChanges.commit<TaskAssetRow>({
            actor,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [updatedAsset] = yield* tx
                  .update(taskAssets)
                  .set({ status: 'available', updatedAt: yield* currentDate })
                  .where(and(eq(taskAssets.id, asset.id), eq(taskAssets.status, 'pending')))
                  .returning()

                if (!updatedAsset) return yield* new BadRequestError('Only pending Task assets can be completed')

                yield* ledger.convert(tx, {
                  workspaceId: asset.workspaceId,
                  purpose: 'task_asset',
                  bytes: asset.byteSize
                })

                yield* tx
                  .insert(taskThreadEntries)
                  .values({
                    id: createId(),
                    workspaceId: asset.workspaceId,
                    taskId: asset.taskId,
                    ...(asset.sessionId === null ? undefined : { sessionId: asset.sessionId }),
                    kind: 'file_reference',
                    content: `File available: ${asset.filename}`,
                    metadataJson: {
                      assetId: asset.id,
                      filename: asset.filename,
                      contentType: asset.contentType,
                      byteSize: asset.byteSize,
                      checksumSha256: asset.checksumSha256,
                      ...(asset.description === null ? undefined : { description: asset.description })
                    },
                    ...threadActorFields(actor)
                  })
                  .returning()

                return {
                  result: updatedAsset,
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.TaskAssetAvailable,
                      actor,
                      workspaceId: updatedAsset.workspaceId,
                      teamId: task.teamId,
                      taskId: updatedAsset.taskId,
                      ...(updatedAsset.sessionId === null ? undefined : { sessionId: updatedAsset.sessionId }),
                      source: `/workspaces/${updatedAsset.workspaceId}/tasks/${updatedAsset.taskId}/assets/${updatedAsset.id}`,
                      subject: updatedAsset.id,
                      time: updatedAsset.updatedAt,
                      data: { assetId: updatedAsset.id, status: updatedAsset.status }
                    })
                  ]
                }
              })
          })

          if (updated === undefined) return yield* new NotFoundError('Task asset update did not return a row')

          return { asset: toAssetValue(updated) }
        }),
      getDownloadUrl: (actor, assetId) =>
        Effect.gen(function* () {
          const { asset } = yield* requireAssetAccess(actor, assetId)

          if (asset.status === 'deleted') return yield* new NotFoundError('Task asset not found')

          if (asset.status !== 'available')
            return yield* new BadRequestError('Only available Task assets can be downloaded')

          const download = yield* storage.createDownloadUrl({
            objectKey: asset.objectKey,
            filename: asset.filename,
            contentType: asset.contentType
          })

          return { download: storageUrlValue(download) }
        }),
      delete: (actor, assetId, options) =>
        Effect.gen(function* () {
          const { asset, task } = yield* requireAssetAccess(actor, assetId)

          if (options?.requireCreatedByActor === true && !actorOwnsAsset(actor, asset)) {
            return yield* new ForbiddenError('Only the creating actor can delete this Task asset')
          }

          if (asset.status !== 'deleted') {
            yield* domainChanges.commit({
              actor,
              mutate: ({ db: tx }) =>
                Effect.gen(function* () {
                  const now = yield* currentDate

                  const [current] = yield* tx.select().from(taskAssets).where(eq(taskAssets.id, asset.id)).for('update')

                  // Another delete got there first.
                  if (current === undefined || current.status === 'deleted') return { result: undefined, events: [] }

                  const stored = current.status === 'available'

                  const [updated] = yield* tx
                    .update(taskAssets)
                    .set({ status: 'deleted', deletedAt: now, updatedAt: now })
                    .where(eq(taskAssets.id, asset.id))
                    .returning()

                  if (!updated) return { result: undefined, events: [] }

                  // A pending upload's object may be there too; its bytes were only reserved.
                  yield* ledger.markForDisposal(tx, [
                    {
                      workspaceId: asset.workspaceId,
                      objectKey: asset.objectKey,
                      bytes: stored ? asset.byteSize : 0,
                      purpose: 'task_asset'
                    }
                  ])

                  if (!stored)
                    yield* ledger.release(tx, {
                      workspaceId: asset.workspaceId,
                      purpose: 'task_asset',
                      bytes: asset.byteSize
                    })

                  return { result: undefined, events: [assetDeletedEvent(actor, task, updated)] }
                })
            })
          }

          return { deleted: true as const }
        })
    })
  })
)
