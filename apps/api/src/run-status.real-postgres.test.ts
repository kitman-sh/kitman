import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { runDisplaySince, TaskExecutionRecord, type RunDisplayState } from '@kitman/core'
import { toIso, wallClockMillis } from '@kitman/core/time'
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

/** The seeded Task whose newest Run is in each state. */
const seededTasks = {
  queued: 'PLAT-1019',
  running: 'PLAT-1011',
  needsYou: 'PLAT-1000',
  shepherded: 'PLAT-1006'
} as const

/** The seeded QA Workspace with its Runners kept online, as its owner reads it, and its database. */
const seededWorkspace = Effect.gen(function* () {
  const url = yield* scratchDatabaseUrl('run_status')
  yield* seeded(url)
  yield* keepAlive(url, 10_000)
  const owner = yield* login(yield* appFor(url), 'qa@kitman.test')
  const workspaceId = (yield* owner.listWorkspaces()).items[0]?.id ?? ''

  const database = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const client = new pg.Client({ connectionString: url })
      yield* Effect.promise(() => client.connect())

      return client
    }),
    client => Effect.promise(() => client.end())
  )

  const query = <Row extends pg.QueryResultRow>(statement: string, values: readonly string[] = []) =>
    Effect.promise(() => database.query<Row>(statement, [...values]).then(result => result.rows))

  return { owner, workspaceId, query }
})

contract('Projected status of the seeded Runs', () => {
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

  /** The Task's newest Run of a Loop, as listRuns gives it. */
  const listed = (taskKey: string, loop = 'build') =>
    Effect.gen(function* () {
      const { items } = yield* qa.owner.listRuns(qa.workspaceId, { limit: 100 })
      const item = items.find(({ run, task }) => task?.key === taskKey && run.loopId === loop)

      if (item === undefined) return yield* Effect.die(new Error(`No ${loop} Run of ${taskKey}`))

      return item
    })

  it.effect('gives a queued, a running and a retried Run their words, facts and actions in listRuns', () =>
    Effect.gen(function* () {
      const queued = (yield* listed(seededTasks.queued)).projectedStatus

      expect(queued).toMatchObject({
        entity: 'run',
        kind: 'queued',
        word: 'Queued',
        reason: '2nd, behind 1 Review',
        facts: { queuePlace: 2, ahead: [{ loop: { title: 'Review' }, runs: 1 }] }
      })

      const running = (yield* listed(seededTasks.running)).projectedStatus

      expect(running.kind).toBe('running')
      expect(running.facts).not.toHaveProperty('queuePlace')
      expect((yield* listed(seededTasks.needsYou)).projectedStatus).toMatchObject({
        kind: 'needs_you',
        action: { kind: 'answer' }
      })
      expect((yield* listed(seededTasks.shepherded)).projectedStatus).toMatchObject({
        kind: 'succeeded',
        reason: '1 retry',
        facts: { retries: 1 }
      })
    })
  )

  it.effect('gives a Run the same projection in every read of it', () =>
    Effect.gen(function* () {
      const { owner, workspaceId } = qa
      const { run, projectedStatus } = yield* listed(seededTasks.needsYou)
      const taskId = run.taskId ?? ''

      expect(projectedStatus.kind).toBe('needs_you')
      expect((yield* owner.getRun(run.id)).projectedStatus).toEqual(projectedStatus)
      expect((yield* owner.showRun(run.id)).projectedStatus).toEqual(projectedStatus)
      expect((yield* owner.waitRun(run.id, { timeoutSeconds: 0 })).run.projectedStatus).toEqual(projectedStatus)

      const record = yield* owner.getTaskExecutionRecord(taskId, { limit: 100 })

      const runs = record.items.flatMap(entry => (entry.kind === 'run' ? [entry.run] : []))

      expect(runs.find(entry => entry.id === run.id)?.projectedStatus).toEqual(projectedStatus)

      expect((yield* owner.listTaskRuns(workspaceId, taskId)).items).toMatchObject([
        { run: { id: run.id }, projectedStatus }
      ])
      expect((yield* owner.listLatestTaskRuns(workspaceId, [taskId])).items).toMatchObject([
        { runId: run.id, projectedStatus, agent: { runId: run.id, projectedStatus } }
      ])

      const { needsYou, waitingOnYou, working, finished } = yield* owner.showMyTeams(workspaceId)
      const cards = [...needsYou, ...waitingOnYou, ...working, ...finished]

      expect(cards.find(card => card.id === taskId)?.runs).toMatchObject([{ id: run.id, projectedStatus }])
      expect(cards.flatMap(card => card.runs).length).toBeGreaterThan(1)
      expect(cards.flatMap(card => card.runs).filter(shown => shown.projectedStatus === undefined)).toEqual([])
    })
  )

  /** The Loop's working Runs in a private Team nobody is a member of, while `use` runs. */
  const inPrivateTeam = <A, E>(loop: string, use: Effect.Effect<A, E>) =>
    Effect.acquireUseRelease(
      Effect.gen(function* () {
        yield* qa.query(
          `insert into teams (id, name, organization_id, visibility, created_at) values ('private-team', 'Private', $1, 'private', now())`,
          [qa.workspaceId]
        )

        yield* qa.query(
          `insert into runner_team_grants (id, runner_id, workspace_id, team_id, created_at, updated_at)
           select distinct on (runner_id) 'private-' || runner_id, runner_id, workspace_id, 'private-team', now(), now()
             from runner_team_grants where workspace_id = $1`,
          [qa.workspaceId]
        )

        const moved = yield* qa.query<{ id: string; team: string }>(
          `select id, team_id as team from runs where loop_id = $1 and status = 'running'`,
          [loop]
        )

        yield* moveRuns(moved.map(({ id }) => ({ id, team: 'private-team' })))

        return moved
      }),
      () => use,
      moved => Effect.andThen(moveRuns(moved), qa.query(`delete from teams where id = 'private-team'`))
    )

  const moveRuns = (runs: readonly { readonly id: string; readonly team: string }[]) =>
    Effect.forEach(
      runs,
      ({ id, team }) =>
        Effect.andThen(
          qa.query('update runs set team_id = $2 where id = $1', [id, team]),
          qa.query('update work_units set team_id = $2 where run_id = $1', [id, team])
        ),
      { discard: true }
    )

  /** The Run in its Task's execution record, as a tool the owner delegated to reads it through Agent Auth. */
  const delegatedRead = (taskId: string, runId: string) =>
    Effect.gen(function* () {
      const [person] = yield* qa.query<{ id: string }>(`select id from users where email = 'qa@kitman.test'`)

      const record = yield* Effect.promise(() =>
        createAgentAuthOnExecute()({
          agentSession: { user: { id: person?.id }, agent: { id: 'agent-1', name: 'OpenCode', mode: 'delegated' } },
          capability: 'kitman_get_task_execution_record',
          arguments: { taskId, limit: 100 }
        })
      )

      const { items } = yield* Schema.decodeUnknownEffect(TaskExecutionRecord)(record)
      const entry = items.find(item => item.kind === 'run' && item.run.id === runId)

      return entry?.kind === 'run' ? entry.run : undefined
    })

  it.effect('tells a delegated agent only of Runs its person may read', () =>
    Effect.gen(function* () {
      const { run } = yield* listed(seededTasks.queued)
      const read = delegatedRead(run.taskId ?? '', run.id)

      expect((yield* read)?.projectedStatus?.reason).toBe('2nd, behind 1 Review')

      const behindPrivate = yield* inPrivateTeam('review', read)

      expect(behindPrivate?.projectedStatus).toMatchObject({
        kind: 'queued',
        reason: '1st in line among the Runs you can see',
        facts: { queuePlace: 1, unseenWork: true }
      })
      expect(behindPrivate?.projectedStatus?.facts).not.toHaveProperty('ahead')
    })
  )

  it.effect('gives a delegated agent no status of a Run its person may not read', () =>
    Effect.gen(function* () {
      const { run } = yield* listed(seededTasks.needsYou)
      const read = delegatedRead(run.taskId ?? '', run.id)

      expect((yield* read)?.projectedStatus?.kind).toBe('needs_you')

      const unread = yield* inPrivateTeam('build', read)

      expect(unread?.id).toBe(run.id)
      expect(unread?.projectedStatus).toBeUndefined()
    })
  )

  it.effect('gives the Runs each Runner works on their projection', () =>
    Effect.gen(function* () {
      const { run, projectedStatus } = yield* listed(seededTasks.running)
      const { items } = yield* qa.owner.listRunnerActivity(qa.workspaceId)

      const working = items.flatMap(activity => activity.working).filter(work => work.runId === run.id)

      expect(working.length).toBeGreaterThan(0)

      for (const work of working) expect(work.projectedStatus).toEqual(projectedStatus)
    })
  )

  it.effect("gives an Inbox row its Run's current projection, not that of an older notification", () =>
    Effect.gen(function* () {
      const { run, projectedStatus } = yield* listed(seededTasks.shepherded, 'shepherd')
      const { items } = yield* qa.owner.listInbox(qa.workspaceId)
      const row = items.find(({ subject }) => subject.kind === 'run' && subject.id === run.id)

      expect(row?.notifications.map(notification => notification.kind)).toEqual(
        expect.arrayContaining(['run_failed', 'run_finished'])
      )
      expect(projectedStatus.kind).toBe('succeeded')
      expect(row?.subject.run).toEqual(projectedStatus)
    })
  )

  it.effect.each([
    { task: seededTasks.queued, kind: 'queued', entered: 'runs.created_at' },
    { task: seededTasks.running, kind: 'running', entered: 'runs.started_at' },
    {
      task: seededTasks.needsYou,
      kind: 'needs_you',
      entered: '(select max(questions.created_at) from questions where questions.run_id = runs.id)'
    }
  ] satisfies { task: string; kind: RunDisplayState; entered: string }[])(
    'gives the $kind Run the since runDisplaySince reads from its rows',
    ({ task, kind, entered }) =>
      Effect.gen(function* () {
        const { run, projectedStatus } = yield* listed(task)

        const [row] = yield* qa.query<{ since: Date; entered: Date }>(
          `select display_since at time zone 'UTC' as since, ${entered} at time zone 'UTC' as entered from runs where id = $1`,
          [run.id]
        )

        const presences = yield* qa.query<{ from: Date; until: Date }>(
          `select greatest(replica.live_since, reach.created_at) at time zone 'UTC' as "from",
                  (replica.last_heartbeat_at + interval '2 minutes') at time zone 'UTC' as until
             from runner_replicas replica join runner_team_grants reach on reach.runner_id = replica.runner_id
            where reach.team_id = $1`,
          [run.teamId ?? '']
        )

        const since = runDisplaySince({
          run,
          state: kind,
          own: { kind, since: row?.since.toISOString() ?? null },
          questionsBelow: {},
          eligibleRunners: presences.map(({ from, until }) => ({
            from: from.toISOString(),
            until: until.toISOString(),
            untilKnown: true
          })),
          now: toIso(wallClockMillis())
        })

        expect(projectedStatus).toMatchObject({ kind, since })
        expect(since).toBe(row?.entered.toISOString())
      })
  )
})
