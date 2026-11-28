import { PgClient } from '@effect/sql-pg'
import { waitingOnFrom } from '@kitman/core/waiting-on'
import { taskRelations } from '@kitman/db'
import { openBlockers } from '@kitman/db/task-blockers'
import { TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { TaskRelationRepository } from '../application'
import { TaskId, TaskRelation, TaskRelationId } from '../domain'
import { TasksDb } from './db'

const relationFromRow = (row: typeof taskRelations.$inferSelect) =>
  new TaskRelation({
    id: TaskRelationId.make(row.id),
    workspaceId: row.workspaceId,
    kind: row.kind,
    taskId: TaskId.make(row.taskId),
    relatedTaskId: TaskId.make(row.relatedTaskId),
    creator: { type: row.createdByActorType, id: row.createdByActorId },
    createdAt: row.createdAt
  })

export const TaskRelationRepositoryLive = Layer.effect(
  TaskRelationRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb
    const pg = yield* PgClient.PgClient

    const lockGraph = (workspaceId: string) =>
      db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`kitman:task-graph:${workspaceId}`}, 0))`)

    return TaskRelationRepository.of({
      ofTask: taskId =>
        db
          .select()
          .from(taskRelations)
          .where(or(eq(taskRelations.taskId, taskId), eq(taskRelations.relatedTaskId, taskId)))
          .orderBy(asc(taskRelations.createdAt), asc(taskRelations.id))
          .pipe(
            Effect.map(rows => rows.map(relationFromRow)),
            Effect.orDie
          ),
      find: relationId =>
        db
          .select()
          .from(taskRelations)
          .where(eq(taskRelations.id, relationId))
          .pipe(
            Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), relationFromRow)),
            Effect.orDie
          ),
      dependantsOf: taskId =>
        db
          .select({ id: taskRelations.relatedTaskId })
          .from(taskRelations)
          .where(and(eq(taskRelations.kind, 'blocks'), eq(taskRelations.taskId, taskId)))
          .pipe(
            Effect.map(rows => rows.map(row => TaskId.make(row.id))),
            Effect.orDie
          ),
      blocked: taskIds =>
        taskIds.length === 0
          ? Effect.succeed(new Set())
          : openBlockers(db, taskIds).pipe(
              Effect.map(rows => new Set(rows.map(row => TaskId.make(row.dependantId)))),
              Effect.orDie
            ),
      waitingOn: taskIds =>
        taskIds.length === 0
          ? Effect.succeed(new Map())
          : Effect.flatMap(TeamReader, reader => openBlockers(db, taskIds, reader)).pipe(
              Effect.map(
                rows =>
                  new Map(
                    [...new Set(rows.map(row => row.dependantId))].map(id => [
                      TaskId.make(id),
                      waitingOnFrom(rows.filter(row => row.dependantId === id))
                    ])
                  )
              ),
              Effect.orDie
            ),
      around: edge =>
        Effect.gen(function* () {
          yield* lockGraph(edge.workspaceId)

          const between = yield* db
            .select()
            .from(taskRelations)
            .where(
              or(
                and(eq(taskRelations.taskId, edge.taskId), eq(taskRelations.relatedTaskId, edge.relatedTaskId)),
                and(eq(taskRelations.taskId, edge.relatedTaskId), eq(taskRelations.relatedTaskId, edge.taskId))
              )
            )

          const below = yield* pg<{ readonly task_id: string; readonly related_task_id: string }>`
            WITH RECURSIVE below (task_id, related_task_id) AS (
              SELECT task_id, related_task_id FROM task_relations WHERE kind = 'blocks' AND task_id = ${edge.relatedTaskId}
              UNION
              SELECT next.task_id, next.related_task_id FROM task_relations next
              JOIN below ON next.task_id = below.related_task_id
              WHERE next.kind = 'blocks'
            )
            SELECT task_id, related_task_id FROM below`

          return [
            ...between.map(relationFromRow),
            ...below.map(row => ({
              kind: 'blocks' as const,
              taskId: TaskId.make(row.task_id),
              relatedTaskId: TaskId.make(row.related_task_id)
            }))
          ]
        }).pipe(Effect.orDie),
      parentsAbove: (workspaceId, taskId) =>
        Effect.gen(function* () {
          yield* lockGraph(workspaceId)

          const above = yield* pg<{ readonly id: string; readonly parent_id: string }>`
            WITH RECURSIVE above (id, parent_id) AS (
              SELECT id, parent_id FROM tasks WHERE id = ${taskId} AND parent_id IS NOT NULL
              UNION
              SELECT parent.id, parent.parent_id FROM tasks parent
              JOIN above ON parent.id = above.parent_id
              WHERE parent.parent_id IS NOT NULL
            )
            SELECT id, parent_id FROM above`

          return new Map(above.map(row => [TaskId.make(row.id), TaskId.make(row.parent_id)]))
        }).pipe(Effect.orDie),
      insert: relation =>
        db
          .insert(taskRelations)
          .values({
            id: relation.id,
            workspaceId: relation.workspaceId,
            kind: relation.kind,
            taskId: relation.taskId,
            relatedTaskId: relation.relatedTaskId,
            createdByActorType: relation.creator.type,
            createdByActorId: relation.creator.id,
            createdAt: relation.createdAt
          })
          .pipe(Effect.asVoid, Effect.orDie),
      delete: relationId =>
        db.delete(taskRelations).where(eq(taskRelations.id, relationId)).pipe(Effect.asVoid, Effect.orDie)
    })
  })
)
