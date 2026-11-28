import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import { ForbiddenError } from '../http-error'
import { toDate } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import { LiveEventTypes, type LiveEvent, type TaskThreadEntry } from '@kitman/core'
import { teams, taskThreadEntries, tasks, workSessions } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { LiveEventService, type LiveEventServiceValue } from './live-event.service'
import { Notifications, TaskCommands } from '@kitman/tasks/application'
import { silentNotifications } from '../notifications.test-support'
import { TaskThreadService, TaskThreadServiceLive } from './task-thread.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { objectProperty, queryChunks, stringChunk, paramValue } from '../test/fake-sql'
import { taskRowFixture } from '../test/task-fixtures'

const delegatedActor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode'
}

type TeamRow = { readonly id: string; readonly workspaceId: string; readonly name: string }

const teamRow = (overrides: Partial<TeamRow> = {}): TeamRow => ({
  id: 'team-1',
  workspaceId: 'ws_1',
  name: 'Team One',
  ...overrides
})

const taskRow = (overrides: Partial<typeof tasks.$inferSelect> = {}): typeof tasks.$inferSelect =>
  taskRowFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    title: 'Wire Task thread',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: toDate(0),
    updatedAt: toDate(0),
    ...overrides
  })

const sessionRow = (overrides: Partial<typeof workSessions.$inferSelect> = {}): typeof workSessions.$inferSelect => ({
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'agent',
  actorId: 'agent-identity-1',
  actorName: null,
  delegatedByUserId: null,
  agentName: 'Hermes',
  agentIdentityId: 'agent-identity-1',
  runtimeMetadataJson: { profile: 'local-tui' },
  modelMetadataJson: { provider: 'openai', name: 'gpt-5.5', id: 'openai/gpt-5.5' },
  status: 'active',
  summary: null,
  startedAt: toDate(0),
  endedAt: null,
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

const threadEntryRow = (
  overrides: Partial<typeof taskThreadEntries.$inferSelect> = {}
): typeof taskThreadEntries.$inferSelect => ({
  id: 'thread-entry-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  sessionId: null,
  replyToEntryId: null,
  kind: 'note',
  content: 'Starting work.',
  metadataJson: {},
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  createdAt: toDate(0),
  ...overrides
})

type FakeSelectRow =
  | TeamRow
  | typeof tasks.$inferSelect
  | typeof workSessions.$inferSelect
  | typeof taskThreadEntries.$inferSelect

type FakeEqCheck = { readonly column: unknown; readonly value: unknown }

function collectEqChecks<ConditionType>(condition: ConditionType, checks: FakeEqCheck[] = []): readonly FakeEqCheck[] {
  const chunks = queryChunks(condition)

  if (!chunks) return checks

  for (let index = 0; index < chunks.length - 2; index += 1) {
    if (stringChunk(chunks[index + 1]) === ' = ') {
      checks.push({ column: chunks[index], value: paramValue(chunks[index + 2]) })
    }
  }

  for (const chunk of chunks) collectEqChecks(chunk, checks)

  return checks
}

function propertyEquals<ValueType>(row: FakeSelectRow, key: string, value: ValueType) {
  return objectProperty(row, key) === value
}

function comparableValue<ColumnType>(row: FakeSelectRow, column: ColumnType) {
  if (column === teams.id) return objectProperty(row, 'id')

  if (column === tasks.id) return objectProperty(row, 'id')

  if (column === workSessions.id) return objectProperty(row, 'id')

  if (column === taskThreadEntries.id) return objectProperty(row, 'id')

  if (column === taskThreadEntries.taskId) return objectProperty(row, 'taskId')

  throw new Error('Unsupported fake DB predicate')
}

function valuesEqual<LeftType, RightType>(left: LeftType, right: RightType) {
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime()

  return Object.is(left, right)
}

function matchesEqCheck(row: FakeSelectRow, check: FakeEqCheck) {
  if (check.column === teams.id) return propertyEquals(row, 'id', check.value)

  if (check.column === tasks.id) return propertyEquals(row, 'id', check.value)

  if (check.column === workSessions.id) return propertyEquals(row, 'id', check.value)

  if (check.column === taskThreadEntries.id) return propertyEquals(row, 'id', check.value)

  if (check.column === taskThreadEntries.taskId) return propertyEquals(row, 'taskId', check.value)

  throw new Error('Unsupported fake DB predicate')
}

function conditionFromChunks(chunks: readonly unknown[]) {
  return { queryChunks: chunks }
}

function evaluateComparison(row: FakeSelectRow, chunks: readonly unknown[]) {
  for (let index = 0; index < chunks.length - 2; index += 1) {
    const operator = stringChunk(chunks[index + 1])

    if (operator === ' = ') return valuesEqual(comparableValue(row, chunks[index]), paramValue(chunks[index + 2]))
  }

  return undefined
}

function evaluateCondition<ConditionType>(row: FakeSelectRow, condition: ConditionType): boolean {
  const chunks = queryChunks(condition)

  if (!chunks) return true

  if (chunks.length === 1) return evaluateCondition(row, chunks[0])

  // Drizzle renders and/or as "((", left, ") and (", right, "))"; parentheses are only grouping.
  const keyword = <ChunkType>(chunk: ChunkType) => stringChunk(chunk)?.replace(/[()]/gu, '').trim()

  if (chunks.length >= 3 && keyword(chunks[0]) === '' && keyword(chunks.at(-1)) === '') {
    return evaluateCondition(row, conditionFromChunks(chunks.slice(1, -1)))
  }

  const orIndex = chunks.findIndex(chunk => keyword(chunk) === 'or')

  if (orIndex > 0) {
    return (
      evaluateCondition(row, conditionFromChunks(chunks.slice(0, orIndex))) ||
      evaluateCondition(row, conditionFromChunks(chunks.slice(orIndex + 1)))
    )
  }

  const andIndex = chunks.findIndex(chunk => keyword(chunk) === 'and')

  if (andIndex > 0) {
    return (
      evaluateCondition(row, conditionFromChunks(chunks.slice(0, andIndex))) &&
      evaluateCondition(row, conditionFromChunks(chunks.slice(andIndex + 1)))
    )
  }

  const comparison = evaluateComparison(row, chunks)

  if (comparison !== undefined) return comparison

  const checks = collectEqChecks(condition)

  if (checks.length === 0) return true

  return checks.every(check => matchesEqCheck(row, check))
}

function matchesWhere<ConditionType>(row: FakeSelectRow, condition: ConditionType) {
  if (condition === undefined) return true

  return evaluateCondition(row, condition)
}

function queryRows<ConditionType>(rows: readonly FakeSelectRow[], condition: ConditionType) {
  const selectedRows = () => rows.filter(row => matchesWhere(row, condition))
  const effect = Effect.succeed(selectedRows())

  return Object.assign(effect, {
    limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit)),
    orderBy: () =>
      Object.assign(Effect.succeed(selectedRows()), {
        limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit))
      })
  })
}

function createDb(input: {
  readonly teams?: readonly TeamRow[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  readonly sessions?: readonly (typeof workSessions.$inferSelect)[]
  readonly threadEntries?: readonly (typeof taskThreadEntries.$inferSelect)[]
  readonly insertedThreadEntries?: (typeof taskThreadEntries.$inferInsert)[]
}) {
  const rowsFor = <TableType>(table: TableType) => {
    if (table === teams) return [...(input.teams ?? [])]

    if (table === tasks) return [...(input.tasks ?? [])]

    if (table === workSessions) return [...(input.sessions ?? [])]

    if (table === taskThreadEntries) return [...(input.threadEntries ?? [])]

    return []
  }

  return {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: <ConditionType>(condition: ConditionType) => queryRows(rowsFor(table), condition)
      })
    }),
    insert: <TableType>(table: TableType) => {
      expect(table).toBe(taskThreadEntries)

      return {
        values: (values: typeof taskThreadEntries.$inferInsert) => ({
          returning: () => {
            input.insertedThreadEntries?.push(values)

            return Effect.succeed([
              threadEntryRow({
                id: values.id,
                workspaceId: values.workspaceId,
                taskId: values.taskId,
                sessionId: values.sessionId ?? null,
                replyToEntryId: values.replyToEntryId ?? null,
                kind: values.kind,
                content: values.content,
                metadataJson: values.metadataJson ?? {},
                actorType: values.actorType,
                actorId: values.actorId,
                delegatedByUserId: values.delegatedByUserId ?? null,
                createdAt: values.createdAt ?? toDate(0)
              })
            ])
          }
        })
      }
    }
  }
}

function createLiveEventService<DbType>(db: DbType, events: LiveEvent[]): LiveEventServiceValue {
  const append = (event: LiveEvent) =>
    Effect.sync(() => {
      events.push(event)

      return event
    })

  const appendMany = (batch: readonly LiveEvent[]) => Effect.forEach(batch, append, { concurrency: 1 })

  return {
    append,
    replay: () => Effect.fail(new TestFailure({ message: 'not used' })),
    // SAFETY: test double; only the members this test exercises are provided.
    withTransaction: operation => operation({ db: db as never, append, appendMany })
  }
}

function createService(input: {
  readonly db: unknown
  readonly workspaceRole?: string
  readonly member?: boolean
  readonly liveEvents?: LiveEvent[]
}) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, input.db as never),
    Context.add(LiveEventService, LiveEventService.of(createLiveEventService(input.db, input.liveEvents ?? []))),
    Context.add(Notifications, silentNotifications),
    // SAFETY: test double; only the members this service calls are provided.
    Context.add(TaskCommands, { unsnooze: () => Effect.succeed({}) } as never),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () =>
          input.member === false
            ? Effect.fail(new ForbiddenError('Workspace membership required'))
            : Effect.succeed(input.workspaceRole === undefined ? {} : { workspaceRole: input.workspaceRole })
      })
    )
  )

  return Effect.runPromise(TaskThreadService.pipe(Effect.provide(TaskThreadServiceLive), Effect.provide(context)))
}

describe('TaskThreadServiceLive', () => {
  it.effect('creates thread entries with actor attribution and source Session summary', () =>
    Effect.gen(function* () {
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []
      const events: LiveEvent[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            sessions: [sessionRow()],
            threadEntries: [threadEntryRow({ id: 'thread-entry-parent' })],
            insertedThreadEntries
          }),
          liveEvents: events
        })
      )

      const entry = yield* service.create(delegatedActor, 'task-1', {
        kind: 'finding',
        content: 'Found the route boundary.',
        sessionId: 'session-1',
        replyToEntryId: 'thread-entry-parent',
        metadata: { file: 'routes/tasks.ts' }
      })

      expect(entry).toMatchObject({
        id: insertedThreadEntries[0]?.id,
        workspaceId: 'ws_1',
        taskId: 'task-1',
        sessionId: 'session-1',
        replyToEntryId: 'thread-entry-parent',
        kind: 'finding',
        content: 'Found the route boundary.',
        metadata: { file: 'routes/tasks.ts' },
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1',
        sourceSession: {
          id: 'session-1',
          actorType: 'agent',
          agentIdentityId: 'agent-identity-1',
          agentName: 'Hermes',
          runtimeProfile: 'local-tui',
          modelProvider: 'openai',
          modelName: 'gpt-5.5',
          modelId: 'openai/gpt-5.5'
        }
      })
      expect(insertedThreadEntries[0]).toMatchObject({
        workspaceId: 'ws_1',
        taskId: 'task-1',
        sessionId: 'session-1',
        replyToEntryId: 'thread-entry-parent',
        kind: 'finding',
        content: 'Found the route boundary.',
        metadataJson: { file: 'routes/tasks.ts' },
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        delegatedByUserId: 'user-1'
      })
      expect(events[0]).toMatchObject({
        type: LiveEventTypes.TaskThreadEntryCreated,
        workspaceid: 'ws_1',
        teamid: 'team-1',
        taskid: 'task-1',
        sessionid: 'session-1',
        actorid: 'agent-1',
        actortype: 'delegated_agent',
        data: {
          kind: 'task_detail',
          operation: 'created',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          detailKind: 'thread_entry',
          detailId: entry.id,
          detailOperation: 'created'
        }
      })
      expect(encodeUnknownJsonStringSync(events[0]?.data)).not.toContain('Found the route boundary')
    })
  )

  it.effect('lists authorized Task thread entries with source Session summaries', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            sessions: [sessionRow()],
            threadEntries: [
              threadEntryRow({
                id: 'thread-entry-2',
                sessionId: 'session-1',
                kind: 'decision',
                content: 'Use the current service boundary.'
              }),
              threadEntryRow({
                id: 'thread-entry-1',
                sessionId: null,
                kind: 'question',
                content: 'Which branch should I target?'
              })
            ]
          })
        })
      )

      const result = yield* service.list(delegatedActor, 'task-1', { limit: 25 })

      expect(result.items.map((entry: TaskThreadEntry) => entry.id)).toEqual(['thread-entry-2', 'thread-entry-1'])
      expect(result.items[0]?.sourceSession).toMatchObject({
        id: 'session-1',
        agentName: 'Hermes',
        runtimeProfile: 'local-tui',
        modelName: 'gpt-5.5'
      })
      expect(result.items[1]?.sourceSession).toBeUndefined()
    })
  )

  it.effect('rejects source Session references outside the Task', () =>
    Effect.gen(function* () {
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            sessions: [sessionRow({ id: 'session-other', taskId: 'work-other' })],
            insertedThreadEntries
          })
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(delegatedActor, 'task-1', {
                kind: 'finding',
                content: 'Trying to cite another Task Session.',
                sessionId: 'session-other'
              })
            )
          )
        )
      ).toMatchObject({ code: 'not_found', status: 404 })
      expect(insertedThreadEntries).toEqual([])
    })
  )

  it.effect('rejects reply references outside the Task', () =>
    Effect.gen(function* () {
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            threadEntries: [threadEntryRow({ id: 'thread-entry-other', taskId: 'work-other' })],
            insertedThreadEntries
          })
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(delegatedActor, 'task-1', {
                kind: 'answer',
                content: 'Trying to answer another Task question.',
                replyToEntryId: 'thread-entry-other'
              })
            )
          )
        )
      ).toMatchObject({ code: 'not_found', status: 404 })
      expect(insertedThreadEntries).toEqual([])
    })
  )

  it.effect('rejects thread entry creation outside the Workspace', () =>
    Effect.gen(function* () {
      const insertedThreadEntries: (typeof taskThreadEntries.$inferInsert)[] = []

      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()],
            insertedThreadEntries
          }),
          member: false
        })
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.create(delegatedActor, 'task-1', {
                kind: 'note',
                content: 'Trying to write without Team access.'
              })
            )
          )
        )
      ).toMatchObject({ code: 'forbidden', status: 403 })
      expect(insertedThreadEntries).toEqual([])
    })
  )
})
