import { toDate } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import { type LiveEvent } from '@kitman/core'
import { teams, taskRelations, tasks } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { Db } from '../infra/db'
import { LiveEventService, type LiveEventServiceValue } from './live-event.service'
import { TaskDependencyService, TaskDependencyServiceLive } from './task-dependency.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { objectProperty, queryChunks, stringChunk, paramValue } from '../test/fake-sql'
import { ForbiddenError } from '../http-error'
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
    title: 'Dependent Task',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: toDate(0),
    updatedAt: toDate(0),
    ...overrides
  })

const blocksRow = (overrides: Partial<typeof taskRelations.$inferSelect> = {}): typeof taskRelations.$inferSelect => ({
  id: 'dependency-1',
  workspaceId: 'ws_1',
  kind: 'blocks',
  taskId: 'task-2',
  relatedTaskId: 'task-1',
  createdByActorType: 'agent',
  createdByActorId: 'agent-1',
  createdAt: toDate(0),
  ...overrides
})

type FakeSelectRow = TeamRow | typeof tasks.$inferSelect | typeof taskRelations.$inferSelect

type FakeEqCheck = { readonly column: unknown; readonly values: readonly unknown[] }

function collectEqChecks<ConditionType>(condition: ConditionType, checks: FakeEqCheck[] = []): readonly FakeEqCheck[] {
  const chunks = queryChunks(condition)

  if (!chunks) return checks

  for (let index = 0; index < chunks.length - 2; index += 1) {
    const operator = stringChunk(chunks[index + 1])
    const operand = chunks[index + 2]

    if (operator === ' = ') checks.push({ column: chunks[index], values: [paramValue(operand)] })

    if (operator === ' in ' && Array.isArray(operand))
      checks.push({ column: chunks[index], values: operand.map(item => paramValue(item)) })
  }

  for (const chunk of chunks) collectEqChecks(chunk, checks)

  return checks
}

function propertyEquals(row: FakeSelectRow, key: string, values: readonly unknown[]) {
  return values.includes(objectProperty(row, key))
}

function matchesEqCheck(row: FakeSelectRow, check: FakeEqCheck) {
  if (check.column === teams.id) return propertyEquals(row, 'id', check.values)

  if (check.column === tasks.id) return propertyEquals(row, 'id', check.values)

  if (check.column === taskRelations.id) return propertyEquals(row, 'id', check.values)

  if (check.column === taskRelations.kind) return propertyEquals(row, 'kind', check.values)

  if (check.column === taskRelations.taskId) return propertyEquals(row, 'taskId', check.values)

  if (check.column === taskRelations.relatedTaskId) return propertyEquals(row, 'relatedTaskId', check.values)

  throw new Error('Unsupported fake DB predicate')
}

function matchesWhere<ConditionType>(row: FakeSelectRow, condition: ConditionType) {
  if (condition === undefined) return true
  const checks = collectEqChecks(condition)

  if (checks.length === 0) return true

  return checks.every(check => matchesEqCheck(row, check))
}

function queryRows<ConditionType>(rows: readonly FakeSelectRow[], condition: ConditionType) {
  const selectedRows = () => rows.filter(row => matchesWhere(row, condition))
  const effect = Effect.succeed(selectedRows())

  return Object.assign(effect, {
    limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit)),
    orderBy: () => ({
      limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit))
    })
  })
}

function createDb(input: {
  readonly teams?: readonly TeamRow[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  readonly dependencies?: readonly (typeof taskRelations.$inferSelect)[]
}) {
  const dependencies = [...(input.dependencies ?? [])]

  const rowsFor = <TableType>(table: TableType) => {
    if (table === teams) return [...(input.teams ?? [])]

    if (table === tasks) return [...(input.tasks ?? [])]

    if (table === taskRelations) return [...dependencies]

    return []
  }

  const db = {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: <ConditionType>(condition: ConditionType) => queryRows(rowsFor(table), condition),
        // The Task's state name is the part of its seeded state id after the Team.
        innerJoin: () => ({
          where: <ConditionType>(condition: ConditionType) =>
            queryRows(
              (input.tasks ?? []).map(row => ({ ...row, task: row, stateName: row.stateId.split(':')[1] })),
              condition
            )
        })
      })
    }),
    transaction: <A, E>(run: <TxType>(tx: TxType) => Effect.Effect<A, E>) => run(db)
  }

  return db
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
  readonly memberOf?: readonly string[]
  readonly onMembershipCheck?: () => void
  readonly liveEvents?: LiveEvent[]
}) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, input.db as never),
    Context.add(LiveEventService, LiveEventService.of(createLiveEventService(input.db, input.liveEvents ?? []))),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: (_actor, workspaceId) =>
          Effect.suspend(() => {
            input.onMembershipCheck?.()

            return input.member === false || (input.memberOf !== undefined && !input.memberOf.includes(workspaceId))
              ? Effect.fail(new ForbiddenError('Workspace membership required'))
              : Effect.succeed(input.workspaceRole === undefined ? {} : { workspaceRole: input.workspaceRole })
          })
      })
    )
  )

  return Effect.runPromise(
    TaskDependencyService.pipe(Effect.provide(TaskDependencyServiceLive), Effect.provide(context))
  )
}

describe('TaskDependencyServiceLive', () => {
  it.effect('lists the Tasks blocking a Task, with their key, title and state, as its build order', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          db: createDb({
            teams: [teamRow(), teamRow({ id: 'team-2' })],
            tasks: [
              taskRow(),
              taskRow({
                id: 'task-2',
                taskKey: 'KIT-2',
                teamId: 'team-2',
                title: 'Ship the API',
                stateId: 'team-1:Done',
                stateCategory: 'completed'
              })
            ],
            dependencies: [blocksRow(), blocksRow({ id: 'related-1', kind: 'related' })]
          })
        })
      )

      const result = yield* service.list(delegatedActor, 'task-1')

      expect(result.items).toEqual([
        {
          id: 'dependency-1',
          workspaceId: 'ws_1',
          dependentTask: expect.objectContaining({ redacted: false, taskId: 'task-1' }),
          blockingTask: {
            redacted: false,
            taskId: 'task-2',
            teamId: 'team-2',
            taskKey: 'KIT-2',
            title: 'Ship the API',
            state: { id: 'team-1:Done', name: 'Done', category: 'completed' }
          },
          createdAt: toDate(0).toISOString(),
          updatedAt: toDate(0).toISOString()
        }
      ])
    })
  )

  it.effect('reads each blocking Task once and redacts the ones in a Workspace the reader is not in', () =>
    Effect.gen(function* () {
      let membershipChecks = 0

      const service = yield* Effect.promise(() =>
        createService({
          memberOf: ['ws_1'],
          db: createDb({
            teams: [teamRow()],
            tasks: [
              taskRow(),
              taskRow({ id: 'task-2', taskKey: 'KIT-2', title: 'Two' }),
              taskRow({ id: 'task-3', taskKey: 'KIT-3', title: 'Three' }),
              taskRow({ id: 'task-4', taskKey: 'KIT-4', title: 'Unrelated' }),
              taskRow({
                id: 'foreign',
                workspaceId: 'ws_2',
                teamId: 'team-9',
                taskKey: 'OUT-1',
                title: 'Hidden'
              })
            ],
            dependencies: [
              blocksRow(),
              blocksRow({ id: 'dependency-2', taskId: 'task-3' }),
              blocksRow({ id: 'dependency-3', taskId: 'foreign' })
            ]
          }),
          onMembershipCheck: () => {
            membershipChecks += 1
          }
        })
      )

      const result = yield* service.list(delegatedActor, 'task-1')

      expect(result.items.map(item => [item.id, item.dependentTask.taskId, item.blockingTask])).toEqual([
        ['dependency-1', 'task-1', expect.objectContaining({ redacted: false, taskId: 'task-2', title: 'Two' })],
        ['dependency-2', 'task-1', expect.objectContaining({ redacted: false, taskId: 'task-3', title: 'Three' })],
        ['dependency-3', 'task-1', { redacted: true, taskId: 'foreign', teamId: 'team-9' }]
      ])
      expect(membershipChecks).toBe(2)
    })
  )
})
