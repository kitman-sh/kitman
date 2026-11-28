import { currentDate } from '@kitman/core/time'
import {
  createId,
  LiveEventTypes,
  type TaskMember,
  type TaskMemberCreate,
  type TaskMemberDeleteResponse,
  type TaskMemberList
} from '@kitman/core'
import { questions, members, taskMembers, type tasks } from '@kitman/db'
import { and, count, eq, inArray } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, InternalError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { recordAuditEvent } from './audit.service'
import { createDomainChangeModule } from './domain-change'
import { taskLiveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { createDbTaskAccessModule } from './task-access'
import { requireWorkspaceOwnerOrAdminForActor, WorkspaceAccessService } from './workspace-access.service'

export interface TaskParticipationServiceValue {
  readonly listMembers: (actor: ActorContext, taskId: string) => Effect.Effect<TaskMemberList, Error>
  readonly addMember: (actor: ActorContext, taskId: string, input: TaskMemberCreate) => Effect.Effect<TaskMember, Error>
  readonly removeMember: (
    actor: ActorContext,
    taskId: string,
    memberId: string
  ) => Effect.Effect<TaskMemberDeleteResponse, Error>
  readonly listCardSummaries?: (
    taskIds: readonly string[]
  ) => Effect.Effect<ReadonlyMap<string, { readonly memberCount: number; readonly openQuestionCount: number }>, Error>
}

export class TaskParticipationService extends Context.Service<
  TaskParticipationService,
  TaskParticipationServiceValue
>()('TaskParticipationService') {}

type TaskRow = typeof tasks.$inferSelect

type TaskMemberRow = typeof taskMembers.$inferSelect

function taskMemberValue(row: TaskMemberRow): TaskMember {
  return {
    id: row.id,
    taskId: row.taskId,
    workspaceId: row.workspaceId,
    userId: row.userId,
    role: row.role,
    capabilities: row.capabilitiesJson,
    createdByActorType: row.createdByActorType,
    createdByActorId: row.createdByActorId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

export const TaskParticipationServiceLive = Layer.effect(
  TaskParticipationService,
  Effect.gen(function* () {
    const db = yield* Db
    const workspaceAccess = yield* WorkspaceAccessService
    const liveEvents = yield* LiveEventService
    const domainChanges = createDomainChangeModule(liveEvents)
    const taskAccess = createDbTaskAccessModule(db, workspaceAccess)

    const requireReadableTask = (actor: ActorContext, taskId: string) =>
      Effect.gen(function* () {
        const { task } = yield* taskAccess.require(actor, taskId)

        return task
      })

    const requireTaskAdministration = (actor: ActorContext, task: TaskRow) =>
      Effect.gen(function* () {
        if (actor.actorType === 'agent') return yield* new ForbiddenError('Agents cannot administer Task participation')
        yield* requireWorkspaceOwnerOrAdminForActor(workspaceAccess, actor, task.workspaceId)
      })

    return TaskParticipationService.of({
      listMembers: (actor, taskId) =>
        Effect.gen(function* () {
          yield* requireReadableTask(actor, taskId)
          const rows = yield* db.select().from(taskMembers).where(eq(taskMembers.taskId, taskId))

          return { items: rows.map(taskMemberValue) }
        }),
      listCardSummaries: taskIds =>
        Effect.gen(function* () {
          const uniqueTaskIds = [...new Set(taskIds)]

          if (uniqueTaskIds.length === 0) return new Map()

          const [memberCounts, openQuestionCounts] = yield* Effect.all(
            [
              db
                .select({ taskId: taskMembers.taskId, count: count() })
                .from(taskMembers)
                .where(inArray(taskMembers.taskId, uniqueTaskIds))
                .groupBy(taskMembers.taskId),
              db
                .select({ taskId: questions.taskId, count: count() })
                .from(questions)
                .where(and(inArray(questions.taskId, uniqueTaskIds), eq(questions.status, 'open')))
                .groupBy(questions.taskId)
            ],
            { concurrency: 'unbounded' }
          )

          const summaries = new Map<string, { memberCount: number; openQuestionCount: number }>()

          for (const taskId of uniqueTaskIds) summaries.set(taskId, { memberCount: 0, openQuestionCount: 0 })

          for (const row of memberCounts) {
            const summary = summaries.get(row.taskId)

            if (summary) summary.memberCount = row.count
          }

          for (const row of openQuestionCounts) {
            if (row.taskId === null) continue
            const summary = summaries.get(row.taskId)

            if (summary) summary.openQuestionCount = row.count
          }

          return summaries
        }),
      addMember: (actor, taskId, input) =>
        Effect.gen(function* () {
          const task = yield* requireReadableTask(actor, taskId)
          yield* requireTaskAdministration(actor, task)

          const eligible = yield* db
            .select({ id: members.id })
            .from(members)
            .where(and(eq(members.organizationId, task.workspaceId), eq(members.userId, input.userId)))
            .limit(1)

          if (eligible.length === 0)
            return yield* new BadRequestError('Task members must already belong to the Workspace')

          const now = yield* currentDate

          const member = yield* domainChanges.commit<TaskMemberRow>({
            actor,
            taskContext: task,
            change: result => ({
              reason: 'task_member_upserted',
              changedEntityType: 'task_member',
              changedEntityId: result.id
            }),
            time: now,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [inserted] = yield* tx
                  .insert(taskMembers)
                  .values({
                    id: createId(),
                    taskId: task.id,
                    workspaceId: task.workspaceId,
                    userId: input.userId,
                    role: input.role,
                    capabilitiesJson: [...input.capabilities],
                    createdByActorType: actor.actorType,
                    createdByActorId: actor.actorId,
                    createdAt: now,
                    updatedAt: now
                  })
                  .onConflictDoUpdate({
                    target: [taskMembers.taskId, taskMembers.userId],
                    set: { role: input.role, capabilitiesJson: [...input.capabilities], updatedAt: now }
                  })
                  .returning()

                if (!inserted) return yield* Effect.die(new Error('TaskMember upsert did not return a row'))
                yield* recordAuditEvent(tx, {
                  actor,
                  workspaceId: task.workspaceId,
                  action: 'task_member_upserted',
                  entityType: 'task_member',
                  entityId: inserted.id,
                  metadata: { taskId: task.id, userId: inserted.userId, role: inserted.role }
                })

                return {
                  result: inserted,
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.TaskMemberChanged,
                      actor,
                      workspaceId: task.workspaceId,
                      teamId: task.teamId,
                      taskId: task.id,
                      time: now,
                      source: `/tasks/${task.id}/members/${inserted.id}`,
                      subject: inserted.id,
                      data: { changedFields: ['members'] }
                    })
                  ]
                }
              })
          })

          if (member === undefined)
            return yield* new InternalError({ message: 'Task member mutation did not return a row' })

          return taskMemberValue(member)
        }),
      removeMember: (actor, taskId, memberId) =>
        Effect.gen(function* () {
          const task = yield* requireReadableTask(actor, taskId)
          yield* requireTaskAdministration(actor, task)
          const now = yield* currentDate

          return yield* domainChanges.commit<TaskMemberDeleteResponse>({
            actor,
            taskContext: task,
            change: { reason: 'task_member_removed', changedEntityType: 'task_member', changedEntityId: memberId },
            time: now,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const [removed] = yield* tx
                  .delete(taskMembers)
                  .where(and(eq(taskMembers.id, memberId), eq(taskMembers.taskId, task.id)))
                  .returning()

                if (!removed) return yield* new NotFoundError('TaskMember not found')
                yield* recordAuditEvent(tx, {
                  actor,
                  workspaceId: task.workspaceId,
                  action: 'task_member_removed',
                  entityType: 'task_member',
                  entityId: removed.id,
                  metadata: { taskId: task.id, userId: removed.userId }
                })

                return {
                  result: { id: removed.id },
                  events: [
                    taskLiveEvent({
                      type: LiveEventTypes.TaskMemberChanged,
                      actor,
                      workspaceId: task.workspaceId,
                      teamId: task.teamId,
                      taskId: task.id,
                      time: now,
                      source: `/tasks/${task.id}/members/${removed.id}`,
                      subject: removed.id,
                      data: { changedFields: ['members'] }
                    })
                  ]
                }
              })
          })
        })
    })
  })
)
