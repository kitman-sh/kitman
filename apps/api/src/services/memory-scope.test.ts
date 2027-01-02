import { toDate } from '@kitman/core/time'
import { type memories, repoBindings, teams, tasks } from '@kitman/db'
import * as Effect from 'effect/Effect'
import { describe, expect, it, test } from '@effect/vitest'
import { NotFoundError } from '../http-error'
import { taskRowFixture } from '../test/task-fixtures'
import { createMemoryScopeModule } from './memory-scope'

type TeamRow = { readonly id: string; readonly workspaceId: string; readonly name: string }

const teamRow = (id: string): TeamRow => ({ id, workspaceId: 'ws_1', name: 'Team One' })

const memoryRow = (scopeType: string, scopeId: string, status: string = 'accepted'): typeof memories.$inferSelect => ({
  id: 'memory-1',
  workspaceId: 'ws_1',
  scopeType,
  scopeId,
  kind: 'rule',
  content: 'Use the team vocabulary.',
  status,
  confidence: 'medium',
  sourceType: 'user',
  sourceId: null,
  createdByActorType: 'human',
  createdByActorId: 'user-1',
  approvedByUserId: 'user-1',
  search: '',
  createdAt: toDate(0),
  updatedAt: toDate(1)
})

const teamTask = taskRowFixture({ id: 'task-1', workspaceId: 'ws_1', teamId: 'team-1' })

function createDb(input: {
  readonly teams?: readonly TeamRow[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  readonly repositories?: readonly { readonly id: string }[]
}) {
  const rowsFor = <TableType>(table: TableType): readonly unknown[] => {
    if (table === teams) return input.teams ?? []

    if (table === tasks) return input.tasks ?? []

    if (table === repoBindings) return input.repositories ?? []

    return []
  }

  const db = {
    select: () => ({
      from: <TableType>(table: TableType) => ({
        where: () => ({ limit: (limit: number) => Effect.succeed(rowsFor(table).slice(0, limit)) })
      })
    })
  }

  // SAFETY: test double; only the query shape the module uses is provided.
  return db as never
}

const db = createDb({
  teams: [teamRow('team-1')],
  tasks: [teamTask],
  repositories: [{ id: 'repo-1' }]
})

const scope = createMemoryScopeModule(db)

const change = { reason: 'memory_accepted', changedEntityType: 'memory', changedEntityId: 'memory-1' }

describe('Memory scope target', () => {
  it.effect.each([
    ['workspace', 'ws_1'],
    ['repository', 'repo-1'],
    ['loop', 'build'],
    ['kit', '@acme/review'],
    ['team', 'team-1'],
    ['task', 'task-1']
  ] as const)('finds the %s', ([scopeType, scopeId]) =>
    Effect.gen(function* () {
      expect((yield* scope.target('ws_1', scopeType, scopeId)).id).toBe(scopeId)
    })
  )

  it.effect.each([
    ['workspace', 'Workspace not found'],
    ['repository', 'Repository not found'],
    ['team', 'Team not found'],
    ['task', 'Task not found']
  ] as const)('fails for a missing %s', ([scopeType, message]) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(scope.target('ws_1', scopeType, 'missing'))

      expect(error).toBeInstanceOf(NotFoundError)
      expect(error.message).toBe(message)
    })
  )
})

describe('Memory event scope', () => {
  it.effect.each([
    ['a Team', 'team', 'team-1', { teamId: 'team-1' }],
    ['a Task with a Team', 'task', 'task-1', { teamId: 'team-1', taskId: 'task-1' }],
    ['a Kit', 'kit', '@acme/review', {}]
  ] as const)('for %s', ([, scopeType, scopeId, expected]) =>
    Effect.gen(function* () {
      expect(yield* scope.eventScope('ws_1', scopeType, scopeId)).toEqual(expected)
    })
  )
})

describe('Memory reach', () => {
  const time = toDate(1)

  it.effect('an accepted Task Memory invalidates its Task', () =>
    Effect.gen(function* () {
      expect(yield* scope.reach(db, memoryRow('task', 'task-1'), change, time)).toEqual([
        { kind: 'task', task: teamTask, change, time }
      ])
    })
  )

  it.effect('an accepted Team Memory invalidates its Team', () =>
    Effect.gen(function* () {
      expect(yield* scope.reach(db, memoryRow('team', 'team-1'), change, time)).toEqual([
        { kind: 'team', workspaceId: 'ws_1', teamId: 'team-1', change, time }
      ])
    })
  )

  it.effect.each([
    ['Workspace', 'workspace', 'ws_1'],
    ['repository', 'repository', 'repo-1'],
    ['Loop', 'loop', 'build'],
    ['Kit', 'kit', '@acme/review']
  ] as const)('an accepted %s Memory invalidates every Team in the Workspace', ([, scopeType, scopeId]) =>
    Effect.gen(function* () {
      const twoTeams = createDb({ teams: [teamRow('team-1'), teamRow('team-2')] })

      expect(yield* scope.reach(twoTeams, memoryRow(scopeType, scopeId), change, time)).toEqual([
        { kind: 'team', workspaceId: 'ws_1', teamId: 'team-1', change, time },
        { kind: 'team', workspaceId: 'ws_1', teamId: 'team-2', change, time }
      ])
    })
  )

  it.effect.each([
    ['workspace', 'ws_1'],
    ['repository', 'repo-1'],
    ['loop', 'build'],
    ['kit', '@acme/review'],
    ['team', 'team-1'],
    ['task', 'task-1']
  ] as const)('a Taste Memory of a %s invalidates nothing', ([scopeType, scopeId]) =>
    Effect.gen(function* () {
      const taste = { ...memoryRow(scopeType, scopeId), kind: 'taste' as const }

      expect(yield* scope.reach(db, taste, change, time)).toEqual([])
    })
  )

  it.effect('a deprecated Memory reaches as an accepted one does', () =>
    Effect.gen(function* () {
      expect(yield* scope.reach(db, memoryRow('team', 'team-1', 'deprecated'), change, time)).toHaveLength(1)
    })
  )
})

describe('applicable Memory scopes', () => {
  test('a Task with Kits and a Team: the Workspace, each Kit, then the Team, then the Task', () => {
    expect(
      scope.applicableScopes({
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        kitNames: ['@acme/review', '@acme/house-style']
      })
    ).toEqual([
      { scopeType: 'workspace', scopeId: 'ws_1' },
      { scopeType: 'kit', scopeId: '@acme/review' },
      { scopeType: 'kit', scopeId: '@acme/house-style' },
      { scopeType: 'team', scopeId: 'team-1' },
      { scopeType: 'task', scopeId: 'task-1' }
    ])
  })

  test("a Run's repository and Loop follow the Workspace", () => {
    expect(
      scope.applicableScopes({
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        kitNames: [],
        repoBindingId: 'repo-1',
        loopId: 'build'
      })
    ).toEqual([
      { scopeType: 'workspace', scopeId: 'ws_1' },
      { scopeType: 'repository', scopeId: 'repo-1' },
      { scopeType: 'loop', scopeId: 'build' },
      { scopeType: 'team', scopeId: 'team-1' },
      { scopeType: 'task', scopeId: 'task-1' }
    ])
  })

  test('a Task without a Team', () => {
    expect(scope.applicableScopes({ workspaceId: 'ws_1', teamId: undefined, taskId: 'task-2', kitNames: [] })).toEqual([
      { scopeType: 'workspace', scopeId: 'ws_1' },
      { scopeType: 'task', scopeId: 'task-2' }
    ])
  })
})
