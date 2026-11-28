import { currentDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  createId,
  findForbiddenStepAttemptDeliverySummaryPath,
  LiveEventTypes,
  type TaskLink,
  type TaskLinkCreate,
  type TaskLinkList as TaskLinkListSchema
} from '@kitman/core'
import { taskLinks, taskThreadEntries } from '@kitman/db'
import { desc, eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, InternalError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { createDomainChangeModule } from './domain-change'
import { taskLiveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { createDbTaskAccessModule } from './task-access'
import { WorkspaceAccessService } from './workspace-access.service'
import { threadActorFields } from './task-thread.service'

type TaskLinkListValue = (typeof TaskLinkListSchema)['Type']

interface TaskLinkCreateResult {
  readonly link: TaskLink
  readonly threadEntryId: string
}

interface TaskLinkListOptions {
  readonly limit?: number
}

interface TaskLinkServiceValue {
  readonly create: (
    actor: ActorContext,
    taskId: string,
    input: TaskLinkCreate
  ) => Effect.Effect<TaskLinkCreateResult, Error>
  readonly list: (
    actor: ActorContext,
    taskId: string,
    options?: TaskLinkListOptions
  ) => Effect.Effect<TaskLinkListValue, Error>
  readonly delete: (actor: ActorContext, linkId: string) => Effect.Effect<{ readonly deleted: true }, Error>
}

export class TaskLinkService extends Context.Service<TaskLinkService, TaskLinkServiceValue>()('TaskLinkService') {}

type TaskLinkRow = typeof taskLinks.$inferSelect

function toTaskLinkValue(row: TaskLinkRow): TaskLink {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    taskId: row.taskId,
    kind: row.kind,
    url: row.url,
    ...(row.title === null ? undefined : { title: row.title }),
    ...(row.provider === null ? undefined : { provider: row.provider }),
    ...(row.externalId === null ? undefined : { externalId: row.externalId }),
    metadata: row.metadataJson,
    // SAFETY: the column only stores values this service writes from the same domain union.
    createdByActorType: row.createdByActorType as TaskLink['createdByActorType'],
    createdByActorId: row.createdByActorId,
    createdAt: row.createdAt.toISOString()
  }
}

const GitSshArtifactUrl = /^git@[A-Za-z0-9.-]+:(?:[A-Za-z0-9][A-Za-z0-9._-]*\/)+[A-Za-z0-9][A-Za-z0-9._-]*(?:\.git)?$/

function assertValidUrl(value: string) {
  if (GitSshArtifactUrl.test(value)) return

  try {
    const url = new URL(value)

    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('Unsupported URL protocol')
  } catch {
    throw new BadRequestError('Delivery artifact URL must be a valid HTTP(S) URL or git@ repository URL')
  }
}

type DeliveryArtifactMetadata = { readonly [field: string]: JsonValue }

function assertSafeDeliveryMetadata(metadata: DeliveryArtifactMetadata | undefined) {
  const forbiddenPath = metadata === undefined ? undefined : findForbiddenStepAttemptDeliverySummaryPath(metadata)

  if (forbiddenPath !== undefined)
    throw new BadRequestError(`Delivery artifact metadata contains unsafe raw output at ${forbiddenPath}`)
}

export const TaskLinkServiceLive = Layer.effect(
  TaskLinkService,
  Effect.gen(function* () {
    const db = yield* Db
    const liveEvents = yield* LiveEventService
    const domainChanges = createDomainChangeModule(liveEvents)
    const workspaceAccess = yield* WorkspaceAccessService

    const taskAccess = createDbTaskAccessModule(db, workspaceAccess)

    return TaskLinkService.of({
      create: (actor, taskId, input) =>
        Effect.gen(function* () {
          assertValidUrl(input.url)
          const metadata = input.metadata === undefined ? undefined : RuntimeType.toJsonObject(input.metadata)
          assertSafeDeliveryMetadata(metadata)
          const { task: item } = yield* taskAccess.require(actor, taskId)

          const created = yield* domainChanges.commit<{
            link: TaskLinkRow
            threadEntry: typeof taskThreadEntries.$inferSelect
          }>({
            actor,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [link] = yield* tx
                  .insert(taskLinks)
                  .values({
                    id: createId(),
                    workspaceId: item.workspaceId,
                    taskId: item.id,
                    kind: input.kind,
                    url: input.url,
                    ...(input.title === undefined ? undefined : { title: input.title }),
                    ...(input.provider === undefined ? undefined : { provider: input.provider }),
                    ...(input.externalId === undefined ? undefined : { externalId: input.externalId }),
                    metadataJson: metadata ?? {},
                    createdByActorType: actor.actorType,
                    createdByActorId: actor.actorId
                  })
                  .returning()

                if (!link) return yield* Effect.die(new Error('Task link insert did not return a row'))

                const [threadEntry] = yield* tx
                  .insert(taskThreadEntries)
                  .values({
                    id: createId(),
                    workspaceId: item.workspaceId,
                    taskId: item.id,
                    kind: 'link',
                    content: input.title ?? input.url,
                    metadataJson: {
                      linkId: link.id,
                      kind: input.kind,
                      url: input.url,
                      ...(input.provider === undefined ? undefined : { provider: input.provider }),
                      ...(input.externalId === undefined ? undefined : { externalId: input.externalId })
                    },
                    ...threadActorFields(actor)
                  })
                  .returning()

                if (!threadEntry)
                  return yield* Effect.die(new Error('Task link thread entry insert did not return a row'))

                return {
                  result: { link, threadEntry },
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.TaskLinkCreated,
                      actor,
                      workspaceId: link.workspaceId,
                      teamId: item.teamId,
                      taskId: link.taskId,
                      source: `/workspaces/${link.workspaceId}/tasks/${link.taskId}/links/${link.id}`,
                      subject: link.id,
                      time: link.createdAt,
                      data: {
                        linkId: link.id,
                        kind: link.kind,
                        ...(link.provider === null ? undefined : { provider: link.provider }),
                        ...(link.externalId === null ? undefined : { externalId: link.externalId })
                      }
                    })
                  ]
                }
              })
          })

          if (created === undefined)
            return yield* new InternalError({ message: 'Task link creation did not return all rows' })
          const { link, threadEntry } = created

          return { link: toTaskLinkValue(link), threadEntryId: threadEntry.id }
        }),
      list: (actor, taskId, options) =>
        Effect.gen(function* () {
          yield* taskAccess.require(actor, taskId)
          const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100)

          const rows = yield* db
            .select()
            .from(taskLinks)
            .where(eq(taskLinks.taskId, taskId))
            .orderBy(desc(taskLinks.createdAt), desc(taskLinks.id))
            .limit(limit)

          return { items: rows.map(toTaskLinkValue) }
        }),
      delete: (actor, linkId) =>
        Effect.gen(function* () {
          const [link] = yield* db.select().from(taskLinks).where(eq(taskLinks.id, linkId)).limit(1)

          if (!link) return yield* new NotFoundError('Task link not found')
          const { task } = yield* taskAccess.require(actor, link.taskId)
          yield* domainChanges.commit({
            actor,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                yield* tx.delete(taskLinks).where(eq(taskLinks.id, linkId))

                return {
                  result: undefined,
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.TaskLinkDeleted,
                      actor,
                      workspaceId: link.workspaceId,
                      teamId: task.teamId,
                      taskId: link.taskId,
                      source: `/workspaces/${link.workspaceId}/tasks/${link.taskId}/links/${link.id}`,
                      subject: link.id,
                      time: yield* currentDate,
                      data: { linkId: link.id, kind: link.kind }
                    })
                  ]
                }
              })
          })

          return { deleted: true as const }
        })
    })
  })
)
