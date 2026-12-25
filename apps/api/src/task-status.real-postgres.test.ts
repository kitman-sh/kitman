import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { Task } from '@kitman/core'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import pg from 'pg'
import { createAgentAuthOnExecute } from './auth/auth'
import { appFor, keepAlive, login, seeded } from './qa-seed.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

/** Seeded Tasks, by what their status shows. */
const seededTasks = {
  needsYou: 'PLAT-1000',
  waiting: 'PLAT-1005',
  triage: 'PLAT-1003',
  failed: 'PLAT-1014',
  done: 'PLAT-1041'
} as const

const every = {
  filter: { match: 'all', conditions: [] },
  grouping: 'none',
  ordering: 'key',
  layout: 'list',
  includeTriage: true
} as const

/** The seeded QA Workspace with its Runners kept online, as its owner reads it. */
const seededWorkspace = Effect.gen(function* () {
  const url = yield* scratchDatabaseUrl('task_status')
  yield* seeded(url)
  yield* keepAlive(url, 10_000)
  const owner = yield* login(yield* appFor(url), 'qa@kitman.test')
  const workspaceId = (yield* owner.listWorkspaces()).items[0]?.id ?? ''

  const [person] = yield* Effect.acquireUseRelease(
    Effect.gen(function* () {
      const client = new pg.Client({ connectionString: url })
      yield* Effect.promise(() => client.connect())

      return client
    }),
    client =>
      Effect.promise(() => client.query<{ id: string }>("select id from users where email = 'qa@kitman.test'")).pipe(
        Effect.map(found => found.rows)
      ),
    client => Effect.promise(() => client.end())
  )

  return { owner, workspaceId, personId: person?.id ?? '' }
})

contract('Projected status of the seeded Tasks', () => {
  const scope = Scope.makeUnsafe()
  let qa: Effect.Success<typeof seededWorkspace>

  beforeAll(
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const services = yield* Layer.buildWithScope(BunServices.layer, scope)

          qa = yield* seededWorkspace.pipe(Scope.provide(scope), Effect.provide(services))
        })
      ),
    300_000
  )

  afterAll(() => Effect.runPromise(Scope.close(scope, Exit.void)), 60_000)

  const read = (key: string) => qa.owner.getTeamTask(qa.workspaceId, key)

  it.effect('says what each Task needs, waits on or is done with', () =>
    Effect.gen(function* () {
      expect((yield* read(seededTasks.needsYou)).projectedStatus).toMatchObject({
        entity: 'task',
        kind: 'needs-you',
        role: 'attention',
        word: 'Needs you',
        action: { kind: 'answer' },
        facts: { openQuestions: 1 }
      })
      expect((yield* read(seededTasks.waiting)).projectedStatus).toMatchObject({
        kind: 'unstarted',
        word: 'Ready for agents',
        reason: expect.stringMatching(/^Waiting on PLAT-\d+$/)
      })
      expect((yield* read(seededTasks.triage)).projectedStatus).toMatchObject({ kind: 'triage', word: 'Triage' })
      expect((yield* read(seededTasks.failed)).projectedStatus.reason).toEqual(expect.any(String))
      expect((yield* read(seededTasks.done)).projectedStatus).toMatchObject({ kind: 'completed', word: 'Done' })
    })
  )

  it.effect('gives a Task the same projection in every read of it', () =>
    Effect.gen(function* () {
      const { owner, workspaceId, personId } = qa
      const { id: taskId, team, projectId } = yield* read(seededTasks.needsYou)
      const listed = yield* owner.listTeamTasks(workspaceId, team.id, { query: every, limit: 200 })
      const statuses = new Map(listed.items.map(task => [task.id, task.projectedStatus]))

      expect(statuses.size).toBeGreaterThan(40)

      for (const key of Object.values(seededTasks)) {
        const task = yield* read(key)

        expect(task.projectedStatus.since).toEqual(expect.any(String))
        expect(statuses.get(task.id)).toEqual(task.projectedStatus)
        expect((yield* owner.getTask(task.id)).projectedStatus).toEqual(task.projectedStatus)
      }

      const view = yield* owner.createSavedView(workspaceId, { name: 'Everything', scope: 'personal', query: every })

      const reads = {
        board: (yield* owner.getTeamTaskBoard(workspaceId, team.id, { query: every })).columns.flatMap(
          column => column.items
        ),
        assigned: (yield* owner.listMyAssignedTasks(workspaceId)).items,
        created: (yield* owner.listMyCreatedTasks(workspaceId)).items,
        savedView: (yield* owner.runSavedView(workspaceId, view.id)).items,
        triage: (yield* owner.listTriage(workspaceId, { teamId: team.id })).items,
        mission: (yield* owner.listMissionTasks(workspaceId, projectId ?? '')).items,
        cli: (yield* owner.listTasks(team.id, { limit: 100 })).items
      }

      for (const [name, items] of Object.entries(reads)) {
        const ours = items.filter(task => statuses.has(task.id))

        expect([name, ours.length]).not.toEqual([name, 0])
        expect([name, ours.map(task => task.projectedStatus)]).toEqual([name, ours.map(task => statuses.get(task.id))])
      }

      const tool = yield* Effect.promise(() =>
        createAgentAuthOnExecute()({
          agentSession: { user: { id: personId }, agent: { id: 'agent-1', name: 'OpenCode', mode: 'delegated' } },
          capability: 'kitman_get_task',
          arguments: { taskId }
        })
      )

      const { task } = yield* Schema.decodeUnknownEffect(Schema.Struct({ task: Task }))(tool)

      expect(task.projectedStatus).toEqual(statuses.get(taskId))
    })
  )
})
