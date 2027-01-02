import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { actorEntities, createId, idsNamedIn } from '@kitman/core'
import { toJsonObject } from '@kitman/core/runtime-type'
import {
  appliedTaskMilestones,
  deletedTaskKeys,
  releases,
  repoBindings,
  taskHistory,
  taskKeys,
  taskLabels,
  tasks,
  taskTeams,
  taskTypes,
  workflowStates,
  workFollows
} from '@kitman/db'
import { cursorInstantOf, isCursorInstant } from '@kitman/db/cursor-instant'
import { entityRefsOf } from '@kitman/db/entity-refs'
import {
  enqueueEmbeddingSourceIn,
  enqueueParentMovedOutEmbeddingSourcesIn,
  lockTeamsForShareIn,
  retargetParentEmbeddingSourcesIn
} from '@kitman/db/embeddings'
import { and, asc, desc, eq, getTableColumns, inArray, isNull, lte, ne, notInArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as SqlClient from 'effect/sql/SqlClient'
import {
  AuditLog,
  auditVerb,
  CatalogMeasures,
  MissionEvents,
  Notifications,
  TaskChange,
  taskChange,
  TaskEventAdmission,
  TaskEventSink,
  TaskKeyRegistry,
  TaskRepository,
  type MyTasksRelation,
  type RecordedTaskEvent
} from '../application'
import {
  MissionId,
  LabelId,
  MilestoneId,
  priorityFromValue,
  priorityValue,
  Task,
  TaskChangeCause,
  TaskId,
  TaskOrigin,
  TaskTypeId,
  TeamId,
  UserId,
  WorkflowStateId,
  type TaskQuery
} from '../domain'
import { TasksDb } from './db'
import { taskDeliveryRanks } from './task-delivery-sql'
import { appendToLiveOutbox } from './task-live'
import { makeMissionCompletion } from './mission-completion'
import { gatherBeforeCommit, type Gathering } from '@kitman/db/pg'
import { allCatalogMeasures, isClosedCategory, type CatalogMeasureKey, type TaskEvent } from '../domain'
import {
  afterCursor,
  cursorOf,
  encodeCursor,
  filterSql,
  orderSql,
  readsDelivery,
  statesMatchedSql
} from './task-query-sql'

type TaskRow = Omit<typeof tasks.$inferSelect, 'search'> & { readonly labelIds: readonly string[] }

const labelIds = sql<
  readonly string[]
>`coalesce((SELECT jsonb_agg(${taskLabels.labelId} ORDER BY ${taskLabels.createdAt}, ${taskLabels.labelId}) FROM ${taskLabels} WHERE ${taskLabels.taskId} = ${tasks.id}), '[]'::jsonb)`

const { search: _search, ...baseTaskColumns } = getTableColumns(tasks)

const taskColumns = { ...baseTaskColumns, labelIds }

// Whether the last row is closed, its updated_at to the microsecond, as now() writes it, and its id.
const MineCursor = Schema.fromJsonString(Schema.Tuple([Schema.Boolean, Schema.String, Schema.String]))

const closed = sql<boolean>`(${tasks.stateCategory} IN ('completed', 'canceled', 'duplicate'))`

const relationWhere = (workspaceId: string, userId: string, relation: MyTasksRelation) => {
  switch (relation) {
    case 'assigned':
      return eq(tasks.assigneeId, userId)
    case 'created':
      return and(eq(tasks.creatorActorType, 'human'), eq(tasks.creatorActorId, userId))
    case 'subscribed':
      return inArray(
        tasks.id,
        sql`(SELECT ${workFollows.targetJson}->>'taskId' FROM ${workFollows} WHERE ${and(
          eq(workFollows.workspaceId, workspaceId),
          eq(workFollows.actorType, 'human'),
          eq(workFollows.actorId, userId),
          eq(workFollows.targetKind, 'task'),
          ne(workFollows.preset, 'unsubscribed')
        )})`
      )
  }
}

const changedColumns = (task: Task) =>
  Effect.map(Schema.encodeEffect(TaskOrigin)(task.origin), origin => ({
    teamId: task.teamId,
    number: task.number,
    repoBindingId: task.repoBindingId ?? null,
    title: task.title,
    description: task.description ?? null,
    acceptanceCriteriaJson: [...task.acceptanceCriteria],
    promise: task.promise ?? null,
    outOfScopeJson: [...task.outOfScope],
    plannedPathsJson: [...task.plannedPaths],
    domain: task.domain ?? null,
    typeId: task.typeId,
    stateId: task.stateId,
    stateCategory: task.stateCategory,
    categorySince: task.categorySince ?? null,
    priority: priorityValue(task.priority),
    assigneeId: task.assigneeId ?? null,
    originJson: origin,
    parentId: task.parentId ?? null,
    missionId: task.projectId ?? null,
    milestoneId: task.milestoneId ?? null,
    sortKey: task.sortKey,
    startedAt: task.startedAt ?? null,
    completedAt: task.completedAt ?? null,
    canceledAt: task.canceledAt ?? null,
    triagedAt: task.triagedAt ?? null,
    triageReason: task.triageReason ?? null,
    snoozedUntil: task.snoozedUntil ?? null,
    snoozedBy: task.snoozedBy ?? null,
    revision: task.revision,
    updatedAt: task.updatedAt
  }))

export const taskFromRow = (row: TaskRow) =>
  new Task({
    id: TaskId.make(row.id),
    workspaceId: row.workspaceId,
    teamId: TeamId.make(row.teamId),
    number: row.number,
    key: row.taskKey,
    title: row.title,
    ...(row.description === null ? undefined : { description: row.description }),
    acceptanceCriteria: row.acceptanceCriteriaJson,
    ...(row.promise === null ? undefined : { promise: row.promise }),
    outOfScope: row.outOfScopeJson,
    plannedPaths: row.plannedPathsJson,
    ...(row.domain === null ? undefined : { domain: row.domain }),
    typeId: TaskTypeId.make(row.typeId),
    stateId: WorkflowStateId.make(row.stateId),
    stateCategory: row.stateCategory,
    ...(row.categorySince === null ? undefined : { categorySince: row.categorySince }),
    priority: priorityFromValue(row.priority),
    ...(row.assigneeId === null ? undefined : { assigneeId: UserId.make(row.assigneeId) }),
    creator: { type: row.creatorActorType, id: row.creatorActorId },
    origin: Schema.decodeUnknownSync(TaskOrigin)(row.originJson),
    ...(row.repoBindingId === null ? undefined : { repoBindingId: row.repoBindingId }),
    ...(row.parentId === null ? undefined : { parentId: TaskId.make(row.parentId) }),
    labelIds: row.labelIds.map(labelId => LabelId.make(labelId)),
    ...(row.missionId === null ? undefined : { projectId: MissionId.make(row.missionId) }),
    ...(row.milestoneId === null ? undefined : { milestoneId: MilestoneId.make(row.milestoneId) }),
    sortKey: row.sortKey,
    ...(row.startedAt === null ? undefined : { startedAt: row.startedAt }),
    ...(row.completedAt === null ? undefined : { completedAt: row.completedAt }),
    ...(row.canceledAt === null ? undefined : { canceledAt: row.canceledAt }),
    ...(row.triagedAt === null ? undefined : { triagedAt: row.triagedAt }),
    ...(row.triageReason === null ? undefined : { triageReason: row.triageReason }),
    ...(row.snoozedUntil === null ? undefined : { snoozedUntil: row.snoozedUntil }),
    ...(row.snoozedBy === null ? undefined : { snoozedBy: row.snoozedBy }),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: row.revision
  })

export const TaskRepositoryLive = Layer.effect(
  TaskRepository,
  Effect.gen(function* () {
    const db = yield* TasksDb
    const client = yield* SqlClient.SqlClient

    const delivering = (workspaceId: string, query: TaskQuery, reader: TeamReaderValue | undefined) =>
      readsDelivery(query) ? db.with(taskDeliveryRanks(db, workspaceId, reader)) : db

    const insertLabels = (task: Task) =>
      task.labelIds.length === 0
        ? Effect.void
        : db
            .insert(taskLabels)
            .values(task.labelIds.map(labelId => ({ taskId: task.id, labelId })))
            .onConflictDoNothing()

    const saveLabels = (task: Task) =>
      Effect.gen(function* () {
        yield* db
          .delete(taskLabels)
          .where(
            and(
              eq(taskLabels.taskId, task.id),
              task.labelIds.length === 0 ? undefined : notInArray(taskLabels.labelId, [...task.labelIds])
            )
          )

        yield* insertLabels(task)
      })

    /** The repository and tag of each Release, leaving out one of a Team the reader may not see. */
    const releaseNames = (releaseIds: readonly string[]) =>
      Effect.gen(function* () {
        if (releaseIds.length === 0) return new Map<string, { readonly repository: string; readonly tag: string }>()
        const reader = yield* TeamReader

        const rows = yield* db
          .select({ id: releases.id, tag: releases.tag, owner: repoBindings.owner, name: repoBindings.name })
          .from(releases)
          .innerJoin(repoBindings, eq(repoBindings.id, releases.repoBindingId))
          .where(and(inArray(releases.id, [...releaseIds]), readableTeam(releases.teamId, reader)))

        return new Map(rows.map(({ id, tag, owner, name }) => [id, { repository: `${owner}/${name}`, tag }]))
      })

    return TaskRepository.of({
      find: taskId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select(taskColumns)
            .from(tasks)
            .where(and(eq(tasks.id, taskId), readableTeam(tasks.teamId, reader)))
        ).pipe(
          Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), taskFromRow)),
          Effect.orDie
        ),
      findAll: taskIds =>
        taskIds.length === 0
          ? Effect.succeed([])
          : Effect.flatMap(TeamReader, reader =>
              db
                .select(taskColumns)
                .from(tasks)
                .where(and(inArray(tasks.id, [...taskIds]), readableTeam(tasks.teamId, reader)))
            ).pipe(
              Effect.map(rows => rows.map(taskFromRow)),
              Effect.orDie
            ),
      lockAll: taskIds =>
        taskIds.length === 0
          ? Effect.succeed([])
          : db
              .select(taskColumns)
              .from(tasks)
              .where(inArray(tasks.id, [...taskIds]))
              .orderBy(asc(tasks.id))
              .for('no key update')
              .pipe(
                Effect.map(rows => rows.map(taskFromRow)),
                Effect.orDie
              ),
      search: input =>
        Effect.gen(function* () {
          const pattern = input.text.replaceAll(/[\\%_]/g, character => `\\${character}`)

          // Unprepared, so Postgres plans it for this Workspace and text. A prepared statement's generic plan sizes
          // every Workspace by the average, reads a large one's Tasks through its workspace index and filters them all.
          // Each arm reads its trigram index; the keys come back as an array so the two OR into one bitmap.
          const found = yield* client<{ readonly id: string }>`
            SELECT t.id FROM tasks t
            WHERE t.workspace_id = ${input.workspaceId}
              AND (t.title ILIKE ${`%${pattern}%`} OR t.id = ANY(ARRAY(
                SELECT k.task_id FROM task_keys k
                WHERE k.workspace_id = ${input.workspaceId} AND k.key ILIKE ${`${pattern}%`}
              )))
            ORDER BY t.updated_at DESC, t.id ASC
            LIMIT ${input.limit}`.unprepared

          if (found.length === 0) return []

          const reader = yield* TeamReader

          const rows = yield* db
            .select(taskColumns)
            .from(tasks)
            .where(
              and(
                inArray(
                  tasks.id,
                  found.map(row => row.id)
                ),
                readableTeam(tasks.teamId, reader)
              )
            )

          const byId = new Map(rows.map(row => [row.id, row]))

          return found.flatMap(({ id }) => {
            const row = byId.get(id)

            return row === undefined ? [] : [taskFromRow(row)]
          })
        }).pipe(Effect.orDie),
      subTasks: parentId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select(taskColumns)
            .from(tasks)
            .where(and(eq(tasks.parentId, parentId), readableTeam(tasks.teamId, reader)))
            .orderBy(asc(tasks.createdAt), asc(tasks.id))
        ).pipe(
          Effect.map(rows => rows.map(taskFromRow)),
          Effect.orDie
        ),
      nextNumber: teamId =>
        db
          .update(taskTeams)
          .set({ nextTaskNumber: sql`${taskTeams.nextTaskNumber} + 1` })
          .where(eq(taskTeams.teamId, teamId))
          .returning({ next: taskTeams.nextTaskNumber })
          .pipe(
            Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), found => found.next - 1)),
            Effect.orDie
          ),
      peekNumber: teamId =>
        db
          .select({ next: taskTeams.nextTaskNumber })
          .from(taskTeams)
          .where(eq(taskTeams.teamId, teamId))
          .pipe(
            Effect.flatMap(([row]) =>
              row === undefined ? Effect.die(`Team ${teamId} has no task record`) : Effect.succeed(row.next)
            ),
            Effect.orDie
          ),
      rekey: task =>
        Effect.gen(function* () {
          yield* db.update(tasks).set({ taskKey: task.key }).where(eq(tasks.id, task.id))
          yield* db
            .update(taskKeys)
            .set({ current: false })
            .where(and(eq(taskKeys.taskId, task.id), eq(taskKeys.current, true)))
          yield* db.insert(taskKeys).values({
            workspaceId: task.workspaceId,
            key: task.key,
            taskId: task.id,
            current: true
          })
        }).pipe(Effect.orDie),
      insert: task =>
        Effect.gen(function* () {
          yield* db.insert(tasks).values({
            ...(yield* changedColumns(task)),
            id: task.id,
            workspaceId: task.workspaceId,
            taskKey: task.key,
            creatorActorType: task.creator.type,
            creatorActorId: task.creator.id,
            createdAt: task.createdAt
          })
          yield* db.insert(taskKeys).values({
            workspaceId: task.workspaceId,
            key: task.key,
            taskId: task.id,
            current: true
          })
          // A new Task has no labels to remove.
          yield* insertLabels(task)
        }).pipe(Effect.orDie),
      lastTeamOf: (workspaceId, creatorId) =>
        db
          .select({ teamId: tasks.teamId })
          .from(tasks)
          .where(and(eq(tasks.workspaceId, workspaceId), eq(tasks.creatorActorId, creatorId)))
          .orderBy(desc(tasks.createdAt), desc(tasks.id))
          .limit(1)
          .pipe(
            Effect.map(([row]) => Option.map(Option.fromUndefinedOr(row), found => TeamId.make(found.teamId))),
            Effect.orDie
          ),
      update: (task, previousRevision) =>
        Effect.gen(function* () {
          const saved = yield* db
            .update(tasks)
            .set(yield* changedColumns(task))
            .where(and(eq(tasks.id, task.id), eq(tasks.revision, previousRevision)))
            .returning({ labelIds })

          const [before] = saved
          const kept = new Set(before?.labelIds)

          if (
            before !== undefined &&
            (kept.size !== task.labelIds.length || task.labelIds.some(labelId => !kept.has(labelId)))
          )
            yield* saveLabels(task)

          return before !== undefined
        }).pipe(Effect.orDie),
      repositoryInWorkspace: (workspaceId, repoBindingId) =>
        db
          .select({ id: repoBindings.id })
          .from(repoBindings)
          .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.workspaceId, workspaceId)))
          .pipe(
            Effect.map(rows => rows.length > 0),
            Effect.orDie
          ),
      query: input =>
        Effect.gen(function* () {
          const reader = yield* TeamReader

          // Ordering ids first leaves the columns and labels to the page's rows: built for every Task before the
          // sort, a large team's list spent most of its time casting timestamps of rows it never returned.
          const page = db
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.workspaceId, input.workspaceId),
                readableTeam(tasks.teamId, reader),
                input.teamIds === undefined ? undefined : inArray(tasks.teamId, [...input.teamIds]),
                input.stateId === undefined ? undefined : eq(tasks.stateId, input.stateId),
                filterSql(input.query, {
                  workspaceId: input.workspaceId,
                  ...(input.person === undefined ? undefined : { person: input.person })
                }),
                afterCursor(input.query, input.workspaceId, input.cursor)
              )
            )
            .orderBy(...orderSql(input.query, input.workspaceId))
            .limit(input.limit + 1)
            .as('page')

          const rows = yield* delivering(input.workspaceId, input.query, reader)
            .select({ task: tasks, labelIds, position: cursorOf(input.query, input.workspaceId) })
            .from(page)
            .innerJoin(tasks, eq(tasks.id, page.id))
            .orderBy(...orderSql(input.query, input.workspaceId))

          const items = rows.slice(0, input.limit)
          const last = items.at(-1)

          return {
            items: items.map(row => taskFromRow({ ...row.task, labelIds: row.labelIds })),
            ...(rows.length > input.limit && last !== undefined
              ? { nextCursor: encodeCursor(last.position) }
              : undefined)
          }
        }).pipe(Effect.orDie),
      columns: input =>
        Effect.gen(function* () {
          if (input.stateIds.length === 0) return new Map()

          const reader = yield* TeamReader

          // Each column orders and limits its own ids, so Postgres keeps only a column's page in its sort rather
          // than sorting every Task of the Team, and skips the columns the query's categories exclude.
          const page = db
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.workspaceId, input.workspaceId),
                eq(tasks.teamId, input.teamId),
                readableTeam(tasks.teamId, reader),
                eq(tasks.stateId, workflowStates.id),
                filterSql(input.query, {
                  workspaceId: input.workspaceId,
                  ...(input.person === undefined ? undefined : { person: input.person })
                })
              )
            )
            .orderBy(...orderSql(input.query, input.workspaceId))
            .limit(input.limit + 1)
            .as('page')

          // An array, as in search: joined, the planner may sort every Task in the database and compare each with the pages.
          const pages = db
            .select({ id: page.id })
            .from(workflowStates)
            .crossJoinLateral(page)
            .where(and(inArray(workflowStates.id, [...input.stateIds]), statesMatchedSql(input.query)))

          const rows = yield* delivering(input.workspaceId, input.query, reader)
            .select({ task: tasks, labelIds, position: cursorOf(input.query, input.workspaceId) })
            .from(tasks)
            .where(sql`${tasks.id} = ANY(ARRAY(${pages}))`)
            .orderBy(asc(tasks.stateId), ...orderSql(input.query, input.workspaceId))

          const columns = new Map<WorkflowStateId, { items: Task[]; nextCursor?: string }>()
          const lastPositions = new Map<WorkflowStateId, string>()

          for (const row of rows) {
            const stateId = WorkflowStateId.make(row.task.stateId)
            const column = columns.get(stateId) ?? { items: [] }

            columns.set(stateId, column)

            // The one row past the limit only says a next page exists; it starts after the column's last row.
            if (column.items.length === input.limit)
              column.nextCursor = encodeCursor(lastPositions.get(stateId) ?? row.position)
            else {
              column.items.push(taskFromRow({ ...row.task, labelIds: row.labelIds }))
              lastPositions.set(stateId, row.position)
            }
          }

          return columns
        }).pipe(Effect.orDie),
      mine: input =>
        Effect.gen(function* () {
          const reader = yield* TeamReader

          const after =
            input.cursor === undefined
              ? Option.none()
              : Schema.decodeOption(MineCursor)(Buffer.from(input.cursor, 'base64url').toString()).pipe(
                  Option.filter(([, updatedAt]) => isCursorInstant(updatedAt))
                )

          // Ids first, as in query: no index orders a person's assigned or followed Tasks.
          const page = db
            .select({ id: tasks.id, closed: sql<boolean>`${closed}`.as('closed') })
            .from(tasks)
            .where(
              and(
                eq(tasks.workspaceId, input.workspaceId),
                readableTeam(tasks.teamId, reader),
                relationWhere(input.workspaceId, input.userId, input.relation),
                Option.isSome(after)
                  ? sql`(${closed} > ${after.value[0]} OR (${closed} = ${after.value[0]} AND (${tasks.updatedAt}, ${tasks.id}) < (${after.value[1]}::timestamp, ${after.value[2]})))`
                  : undefined
              )
            )
            .orderBy(asc(closed), desc(tasks.updatedAt), desc(tasks.id))
            .limit(input.limit + 1)
            .as('page')

          const rows = yield* db
            .select({ ...taskColumns, closed: page.closed, cursorAt: cursorInstantOf(tasks.updatedAt) })
            .from(page)
            .innerJoin(tasks, eq(tasks.id, page.id))
            .orderBy(asc(page.closed), desc(tasks.updatedAt), desc(tasks.id))

          const items = rows.slice(0, input.limit)
          const last = items.at(-1)

          const nextCursor =
            rows.length > input.limit && last !== undefined
              ? Buffer.from(yield* Schema.encodeEffect(MineCursor)([last.closed, last.cursorAt, last.id])).toString(
                  'base64url'
                )
              : undefined

          return {
            items: items.map(taskFromRow),
            ...(nextCursor === undefined ? undefined : { nextCursor })
          }
        }).pipe(Effect.orDie),
      appliedTriageRules: taskIds =>
        Effect.gen(function* () {
          if (taskIds.length === 0) return new Map()

          const rows = yield* db
            .select({ taskId: taskHistory.taskId, name: sql<string>`${taskHistory.payloadJson}->>'ruleName'` })
            .from(taskHistory)
            .where(and(inArray(taskHistory.taskId, [...taskIds]), eq(taskHistory.event, 'TriageRuleApplied')))
            .orderBy(asc(taskHistory.taskId), asc(taskHistory.sequence))

          const applied = new Map<TaskId, string[]>()

          for (const row of rows) {
            const taskId = TaskId.make(row.taskId)
            const names = applied.get(taskId)

            if (names === undefined) applied.set(taskId, [row.name])
            else names.push(row.name)
          }

          return applied
        }).pipe(Effect.orDie),
      history: taskId =>
        Effect.gen(function* () {
          const rows = yield* db
            .select()
            .from(taskHistory)
            .where(eq(taskHistory.taskId, taskId))
            .orderBy(asc(taskHistory.sequence))

          const entries = yield* Effect.forEach(rows, row =>
            Effect.gen(function* () {
              const payload = yield* Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Unknown))(
                row.payloadJson
              )

              return {
                id: row.id,
                sequence: row.sequence,
                actor: { type: row.actorType, id: row.actorId },
                cause: yield* Schema.decodeUnknownEffect(TaskChangeCause)(row.causeJson),
                occurredAt: row.occurredAt.toISOString(),
                change: yield* Schema.decodeUnknownEffect(TaskChange)({
                  ...payload,
                  event: row.event
                })
              }
            })
          )

          const named = yield* releaseNames(
            entries.flatMap(({ cause }) => (cause.kind === 'release' ? [cause.releaseId] : []))
          )

          const idsOf = ({ actor, cause, change }: (typeof entries)[number]) => [
            ...actorEntities(actor),
            ...idsNamedIn(toJsonObject(cause)),
            ...idsNamedIn(toJsonObject(change))
          ]

          const [task] = yield* db.select({ workspaceId: tasks.workspaceId }).from(tasks).where(eq(tasks.id, taskId))

          const refsOf = yield* entityRefsOf(db, entries.flatMap(idsOf), {
            workspaceId: task?.workspaceId ?? '',
            reader: yield* TeamReader
          })

          return entries.map(entry => {
            const release = entry.cause.kind === 'release' ? named.get(entry.cause.releaseId) : undefined
            const refs = refsOf(idsOf(entry))

            return release === undefined || entry.cause.kind !== 'release'
              ? { ...entry, refs }
              : { ...entry, cause: { ...entry.cause, release }, refs }
          })
        }).pipe(Effect.orDie),
      inTriage: input =>
        input.teamIds.length === 0
          ? Effect.succeed([])
          : Effect.flatMap(TeamReader, reader =>
              db
                .select(taskColumns)
                .from(tasks)
                .where(
                  and(
                    inArray(tasks.teamId, [...input.teamIds]),
                    readableTeam(tasks.teamId, reader),
                    eq(tasks.stateCategory, 'triage'),
                    input.includeSnoozed
                      ? undefined
                      : or(isNull(tasks.snoozedUntil), lte(tasks.snoozedUntil, input.now))
                  )
                )
                .orderBy(asc(tasks.createdAt), asc(tasks.id))
                .limit(input.limit)
            ).pipe(
              Effect.map(rows => rows.map(taskFromRow)),
              Effect.orDie
            ),
      inState: (teamId, stateId) =>
        db
          .select(taskColumns)
          .from(tasks)
          // A Task's state is always its Team's (tasks_state_team_fkey); the Team lets an index find them.
          .where(and(eq(tasks.teamId, teamId), eq(tasks.stateId, stateId)))
          .orderBy(asc(tasks.id))
          .for('update')
          .pipe(
            Effect.map(rows => rows.map(taskFromRow)),
            Effect.orDie
          ),
      ofType: typeId =>
        db
          .select(taskColumns)
          .from(tasks)
          .where(eq(tasks.typeId, typeId))
          .orderBy(asc(tasks.id))
          .for('update')
          .pipe(
            Effect.map(rows => rows.map(taskFromRow)),
            Effect.orDie
          ),
      inProject: projectId =>
        db
          .select(taskColumns)
          .from(tasks)
          .where(eq(tasks.missionId, projectId))
          .orderBy(asc(tasks.createdAt), asc(tasks.id))
          .for('update')
          .pipe(
            Effect.map(rows => rows.map(taskFromRow)),
            Effect.orDie
          ),
      ofProject: projectId =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select(taskColumns)
            .from(tasks)
            .where(and(eq(tasks.missionId, projectId), readableTeam(tasks.teamId, reader)))
            .orderBy(asc(tasks.createdAt), asc(tasks.id))
        ).pipe(
          Effect.map(rows => rows.map(taskFromRow)),
          Effect.orDie
        ),
      countByState: teamId =>
        db
          .select({ stateId: tasks.stateId, count: sql<number>`count(*)::int` })
          .from(tasks)
          .where(eq(tasks.teamId, teamId))
          .groupBy(tasks.stateId)
          .pipe(
            Effect.map(rows => new Map(rows.map(row => [row.stateId, row.count]))),
            Effect.orDie
          ),
      countOpenByTeam: teamIds =>
        teamIds.length === 0
          ? Effect.succeed(new Map())
          : Effect.flatMap(TeamReader, reader =>
              db
                .select({ teamId: tasks.teamId, count: sql<number>`count(*)::int` })
                .from(tasks)
                .where(and(inArray(tasks.teamId, [...teamIds]), readableTeam(tasks.teamId, reader), sql`NOT ${closed}`))
                .groupBy(tasks.teamId)
            ).pipe(
              Effect.map(rows => new Map(rows.map(row => [TeamId.make(row.teamId), row.count]))),
              Effect.orDie
            ),
      claimMilestone: input =>
        db
          .insert(appliedTaskMilestones)
          .values({
            taskId: input.taskId,
            sourceKind: input.source.kind,
            sourceId: input.source.id,
            milestone: input.milestone
          })
          .onConflictDoNothing()
          .returning({ taskId: appliedTaskMilestones.taskId })
          .pipe(
            Effect.map(claimed => claimed.length > 0),
            Effect.orDie
          )
    })
  })
)

export const TaskKeyRegistryLive = Layer.effect(
  TaskKeyRegistry,
  Effect.gen(function* () {
    const db = yield* TasksDb

    return TaskKeyRegistry.of({
      resolve: (workspaceId, key) =>
        db
          .select({ taskId: tasks.id, key: tasks.taskKey })
          .from(taskKeys)
          .innerJoin(tasks, eq(tasks.id, taskKeys.taskId))
          .where(and(eq(taskKeys.workspaceId, workspaceId), eq(taskKeys.key, key)))
          .pipe(
            Effect.map(([row]) =>
              Option.map(Option.fromUndefinedOr(row), found => ({
                taskId: TaskId.make(found.taskId),
                key: found.key
              }))
            ),
            Effect.orDie
          ),
      deleted: (workspaceId, ref) =>
        Effect.flatMap(TeamReader, reader =>
          db
            .select({ taskId: deletedTaskKeys.taskId })
            .from(deletedTaskKeys)
            .where(
              and(
                eq(deletedTaskKeys.workspaceId, workspaceId),
                or(eq(deletedTaskKeys.key, ref.key), eq(deletedTaskKeys.taskId, ref.taskId)),
                readableTeam(deletedTaskKeys.teamId, reader)
              )
            )
            .limit(1)
        ).pipe(
          Effect.map(rows => rows.length > 0),
          Effect.orDie
        ),
      rekeyTeam: (teamId, teamKey) =>
        Effect.gen(function* () {
          yield* db
            .update(taskKeys)
            .set({ current: false })
            .where(
              and(
                eq(taskKeys.current, true),
                inArray(taskKeys.taskId, db.select({ id: tasks.id }).from(tasks).where(eq(tasks.teamId, teamId)))
              )
            )

          const rekeyed = yield* db
            .update(tasks)
            .set({
              taskKey: sql`${teamKey} || '-' || ${tasks.number}`,
              updatedAt: sql`now()`
            })
            .where(eq(tasks.teamId, teamId))
            .returning({
              id: tasks.id,
              workspaceId: tasks.workspaceId,
              key: tasks.taskKey
            })

          if (rekeyed.length > 0)
            yield* db.insert(taskKeys).values(
              rekeyed.map(task => ({
                workspaceId: task.workspaceId,
                key: task.key,
                taskId: task.id,
                current: true
              }))
            )
        }).pipe(Effect.orDie)
    })
  })
)

export const TaskEventSinkLive = Layer.effect(
  TaskEventSink,
  Effect.gen(function* () {
    const db = yield* TasksDb
    const notifications = yield* Notifications
    const admission = yield* TaskEventAdmission
    const audit = yield* AuditLog
    const completion = yield* Effect.provideService(makeMissionCompletion, MissionEvents, yield* MissionEvents)
    const catalog = yield* CatalogMeasures

    const bugTypes = (typeIds: readonly string[]) =>
      Effect.map(
        db
          .select({ id: taskTypes.id })
          .from(taskTypes)
          .where(and(inArray(taskTypes.id, [...typeIds]), eq(taskTypes.outcome, 'bug'))),
        rows => new Set(rows.map(row => row.id))
      )

    const recomputeCatalog = ({ id, event }: RecordedTaskEvent) =>
      Effect.gen(function* () {
        const trigger = (measures: readonly CatalogMeasureKey[]) => ({ key: `task-${id}`, at: event.at, measures })
        const task = { kind: 'task', taskId: event.task.id } as const

        switch (event._tag) {
          case 'TaskCreated':
            return yield* catalog.recompute([task], { ...trigger(allCatalogMeasures), readAsOf: true })
          case 'TaskMovedTeam': {
            const released = { kind: 'released', taskId: event.task.id } as const

            return yield* catalog.recompute(
              [task, { ...task, teamId: event.fromTeamId }, released, { ...released, teamId: event.fromTeamId }],
              trigger(allCatalogMeasures)
            )
          }

          case 'TaskPlanned':
            return event.previousProjectId === event.projectId
              ? undefined
              : yield* catalog.recompute(
                  [
                    task,
                    ...(event.previousProjectId === undefined ? [] : [{ ...task, missionId: event.previousProjectId }])
                  ],
                  trigger(allCatalogMeasures)
                )
          case 'TaskTypeChanged': {
            const bugs = yield* bugTypes([event.typeId, event.previousTypeId])

            return bugs.has(event.typeId) === bugs.has(event.previousTypeId)
              ? undefined
              : yield* catalog.recompute([task], trigger(allCatalogMeasures))
          }

          case 'TaskStateChanged': {
            const measures: CatalogMeasureKey[] = []

            if (event.task.stateCategory === 'completed' && event.fromCategory !== 'completed')
              measures.push('task_lead_time')

            if (
              isClosedCategory(event.task.stateCategory) !== isClosedCategory(event.fromCategory) &&
              (yield* bugTypes([event.task.typeId])).size > 0
            )
              measures.push('open_bugs')

            return measures.length === 0
              ? undefined
              : yield* catalog.recompute([task], { ...trigger(measures), readAsOf: true })
          }

          default:
            return undefined
        }
      })

    const pickupOf = (stateId: string) =>
      Effect.map(
        db.select({ pickup: workflowStates.agentPickup }).from(workflowStates).where(eq(workflowStates.id, stateId)),
        ([state]) => state?.pickup === true
      )

    /** The state a move left and entered as they were then, which the catalog reads after the workflow changes. */
    const stateFacts = (event: TaskEvent) =>
      Effect.gen(function* () {
        switch (event._tag) {
          case 'TaskCreated':
            return { toCategory: event.task.stateCategory }
          case 'TaskStateChanged':
          case 'TaskMovedTeam':
            return {
              fromCategory: event.fromCategory,
              toCategory: event.task.stateCategory,
              toPickup: yield* pickupOf(event.toStateId)
            }
          default:
            return undefined
        }
      })

    // Every Mission a transaction's Tasks changed in, settled once after every Task write: a gate that left one is
    // cleared there, in the same transaction.
    const changedMissions: Gathering<{ readonly missionId: MissionId; readonly at: Date }> = {
      run: changes =>
        completion.settle(
          changes.map(change => change.missionId),
          { at: changes.map(change => change.at).reduce((last, at) => (at > last ? at : last)) }
        )
    }

    const missionsOf = (event: TaskEvent): readonly (MissionId | undefined)[] =>
      event._tag === 'TaskPlanned'
        ? [event.projectId, event.previousProjectId]
        : event._tag === 'TaskStateChanged' || event._tag === 'TaskMovedTeam' || event._tag === 'TaskCreated'
          ? [event.task.projectId]
          : []

    const settleMissions = (events: readonly TaskEvent[]) =>
      Effect.forEach(
        events.flatMap(event =>
          missionsOf(event).flatMap(missionId => (missionId === undefined ? [] : [{ missionId, at: event.at }]))
        ),
        change => gatherBeforeCommit(changedMissions, change),
        { discard: true }
      )

    return TaskEventSink.of({
      publish: events =>
        Effect.forEach(events, event =>
          Effect.gen(function* () {
            const { event: _, ...payload } = yield* Schema.encodeEffect(TaskChange)(taskChange(event))
            const cause = yield* Schema.encodeEffect(TaskChangeCause)(event.cause)
            const id = createId()

            yield* db.insert(taskHistory).values({
              id,
              taskId: event.task.id,
              sequence: sql`(SELECT coalesce(max(${taskHistory.sequence}), 0) + 1 FROM ${taskHistory} WHERE ${taskHistory.taskId} = ${event.task.id})`,
              event: event._tag,
              payloadJson: { ...payload, ...(yield* stateFacts(event)) },
              actorType: event.actor.type,
              actorId: event.actor.id,
              causeJson: cause,
              occurredAt: event.at
            })
            yield* audit.record({
              workspaceId: event.task.workspaceId,
              actor: event.actor,
              action: `task.${auditVerb(event._tag)}`,
              entity: { type: 'task', id: event.task.id }
            })

            if (event._tag === 'TaskMovedTeam' && event.fromTeamId !== event.task.teamId) {
              const optedOutTeams = yield* lockTeamsForShareIn(db, event.task.workspaceId, [
                event.fromTeamId,
                event.task.teamId
              ])

              const wasOptedOut = optedOutTeams.has(event.fromTeamId)

              yield* retargetParentEmbeddingSourcesIn(db, {
                workspaceId: event.task.workspaceId,
                parentType: 'task',
                parentId: event.task.id,
                ownerTeamId: event.task.teamId,
                now: event.at
              })
              yield* enqueueEmbeddingSourceIn(db, {
                workspaceId: event.task.workspaceId,
                sourceType: 'task',
                sourceId: event.task.id,
                parentType: 'task',
                parentId: event.task.id,
                ownerTeamId: event.task.teamId,
                now: event.at
              })

              if (wasOptedOut) {
                yield* enqueueParentMovedOutEmbeddingSourcesIn(db, {
                  workspaceId: event.task.workspaceId,
                  parentType: 'task',
                  parentId: event.task.id,
                  ownerTeamId: event.task.teamId,
                  now: event.at
                })
              }
            } else if (
              event._tag === 'TaskCreated' ||
              (event._tag === 'TaskEdited' &&
                (event.title !== undefined ||
                  event.description !== undefined ||
                  event.acceptanceCriteria !== undefined ||
                  event.promise !== undefined))
            ) {
              yield* enqueueEmbeddingSourceIn(db, {
                workspaceId: event.task.workspaceId,
                sourceType: 'task',
                sourceId: event.task.id,
                parentType: 'task',
                parentId: event.task.id,
                ownerTeamId: event.task.teamId,
                now: event.at
              })
            }

            return { id, event }
          })
        ).pipe(
          Effect.orDie,
          Effect.tap(notifications.taskEvents(events)),
          Effect.tap(recorded => Effect.orDie(Effect.forEach(recorded, recomputeCatalog, { discard: true }))),
          Effect.flatMap(admission.admit),
          Effect.tap(settleMissions(events)),
          // Queued for the end of the transaction, which may be a caller's: it takes the live commit lock.
          Effect.tap(Effect.orDie(appendToLiveOutbox(db, events)))
        )
    })
  })
)
