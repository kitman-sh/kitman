import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { Task, TaskProjectedStatus } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { McpPlatformLive } from '@kitman/mcp'
import { KitmanClient } from '@kitman-sh/sdk'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import pg from 'pg'
import { createAgentAuthOnExecute } from './auth/auth'
import { codeMode } from './code-mode.test-support'
import {
  type App,
  appFor,
  baseUrl,
  clientOf,
  connectionTo,
  keepAlive,
  root,
  seeded,
  signIn
} from './qa-seed.test-support'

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

/** A Task as any read gives it. */
const ReadTask = Schema.Struct({ id: Schema.String, projectedStatus: TaskProjectedStatus })

const TaskRows = Schema.Struct({ items: Schema.Array(ReadTask) })

const cliToken = 'qa-cli-token'

/** `app` on a port of this machine, where `cliToken` stands for the signed-in `cookie`, as the CLI sends only a token. */
const served = (app: App, cookie: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      Bun.serve({
        port: 0,
        fetch: request => {
          if (request.headers.get('authorization') !== `Bearer ${cliToken}`) return new Response(null, { status: 401 })

          const { pathname, search } = new URL(request.url)

          return app.handle(new Request(new URL(pathname + search, baseUrl), { headers: { cookie } }))
        }
      })
    ),
    server => Effect.promise(() => server.stop(true))
  )

/** Runs the `kitman` CLI of this checkout as a signed-in person with `teamId` active, and answers what it prints. */
const kitmanCli = (apiUrl: string, activeWorkspaceId: string, activeTeamId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-qa-cli-' })

    const store = (name: string, value: Parameters<typeof encodeJsonStringSync>[0]) =>
      fs.writeFileString(`${home}/kitman/${name}`, encodeJsonStringSync(value))

    yield* fs.makeDirectory(`${home}/kitman`)
    yield* store('config.json', { apiUrl, activeWorkspaceId, activeTeamId })
    yield* store('auth.json', { sessions: { [apiUrl]: { accessToken: cliToken } } })

    return (...args: readonly string[]) =>
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make('bun', [`${root}/apps/cli/src/index.ts`, ...args], {
            cwd: home,
            env: { HOME: home, XDG_CONFIG_HOME: home, KITMAN_API_URL: apiUrl },
            extendEnv: true
          })
        )

        const [status, stdout, stderr] = yield* Effect.all(
          [
            child.exitCode,
            Stream.mkString(Stream.decodeText(child.stdout)),
            Stream.mkString(Stream.decodeText(child.stderr))
          ],
          { concurrency: 3 }
        )

        return status === 0 ? stdout : yield* Effect.die(new Error(stdout + stderr))
      }).pipe(Effect.scoped)
  })

/** The seeded QA Workspace with its Runners kept online, as its owner reads it. */
const seededWorkspace = Effect.gen(function* () {
  const url = yield* scratchDatabaseUrl('task_status')
  yield* seeded(url)
  yield* keepAlive(url, 10_000)
  const app = yield* appFor(url)
  const cookie = yield* signIn(app, 'qa@kitman.test')
  const owner = clientOf(app, { cookie })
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

  const { id: taskId, team, projectId } = yield* owner.getTeamTask(workspaceId, seededTasks.needsYou)
  yield* owner.followWork(workspaceId, { target: { kind: 'task', taskId } })
  const view = yield* owner.createSavedView(workspaceId, { name: 'Everything', scope: 'personal', query: every })

  return {
    app,
    cookie,
    owner,
    workspaceId,
    personId: person?.id ?? '',
    teamId: team.id,
    missionId: projectId ?? '',
    viewId: view.id
  }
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

  /** Each Task of the seeded Team's list with its status, which every other read must repeat. */
  const listedStatuses = Effect.suspend(() =>
    Effect.map(
      qa.owner.listTeamTasks(qa.workspaceId, qa.teamId, { query: every, limit: 200 }),
      listed => new Map(listed.items.map(task => [task.id, task.projectedStatus]))
    )
  )

  /** Holds each named read to some Tasks of the Team, every one with the status the Team's list gives it. */
  const expectAgreement = (
    statuses: Effect.Success<typeof listedStatuses>,
    reads: Readonly<Record<string, readonly (typeof ReadTask)['Type'][]>>
  ) => {
    for (const [name, items] of Object.entries(reads)) {
      const ours = items.filter(task => statuses.has(task.id))

      expect([name, ours.length]).not.toEqual([name, 0])
      expect([name, ours.map(task => task.projectedStatus)]).toEqual([name, ours.map(task => statuses.get(task.id))])
    }
  }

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

  it.effect('gives a Task the same projection in every API read of it', () =>
    Effect.gen(function* () {
      const { owner, workspaceId, teamId, missionId, viewId } = qa
      const statuses = yield* listedStatuses

      expect(statuses.size).toBeGreaterThan(40)

      for (const key of Object.values(seededTasks)) {
        const task = yield* read(key)

        expect(task.projectedStatus.since).toEqual(expect.any(String))
        expectAgreement(statuses, { [key]: [task], [`${key} by id`]: [yield* owner.getTask(task.id)] })
      }

      expectAgreement(statuses, {
        board: (yield* owner.getTeamTaskBoard(workspaceId, teamId, { query: every })).columns.flatMap(
          column => column.items
        ),
        tasks: (yield* owner.listTasks(teamId, { limit: 100 })).items,
        assigned: (yield* owner.listMyAssignedTasks(workspaceId)).items,
        created: (yield* owner.listMyCreatedTasks(workspaceId)).items,
        subscribed: (yield* owner.listMySubscribedTasks(workspaceId)).items,
        savedView: (yield* owner.runSavedView(workspaceId, viewId)).items,
        triage: (yield* owner.listTriage(workspaceId, { teamId })).items,
        mission: (yield* owner.listMissionTasks(workspaceId, missionId)).items
      })
    })
  )

  it.live(
    'gives a Task the same projection in kitman task list and show --json',
    () =>
      Effect.gen(function* () {
        const statuses = yield* listedStatuses
        const server = yield* served(qa.app, qa.cookie)
        const kitman = yield* kitmanCli(`http://127.0.0.1:${server.port}`, qa.workspaceId, qa.teamId)

        const tasksOf = (...args: readonly string[]) =>
          Effect.flatMap(kitman(...args, '--json'), Schema.decodeUnknownEffect(Schema.fromJsonString(TaskRows)))

        expectAgreement(statuses, { list: (yield* tasksOf('task', 'list')).items })

        for (const key of Object.values(seededTasks)) {
          const { items } = yield* tasksOf('task', 'show', key)

          expect(items.map(task => task.id)).toEqual([(yield* read(key)).id])
          expectAgreement(statuses, { [key]: items })
        }
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    120_000
  )

  it.live(
    'gives a Task the same projection in every MCP Code Mode read of it',
    () =>
      Effect.gen(function* () {
        const { app, cookie, workspaceId, teamId, missionId, viewId } = qa
        const statuses = yield* listedStatuses
        const { id: taskId } = yield* read(seededTasks.needsYou)
        const execute = yield* codeMode(new KitmanClient(connectionTo(app, { cookie })))
        const input = encodeJsonStringSync({ workspaceId, teamId, missionId, viewId, taskId, query: every })

        const answer = yield* execute(`async ({ kitman }) => {
          const { workspaceId, teamId, missionId, viewId, taskId, query } = ${input}
          const shown = tasks => tasks.map(({ id, projectedStatus }) => ({ id, projectedStatus }))
          const answered = async call => {
            const { ok, data, error } = await call
            if (!ok) throw new Error(error.message)
            return data
          }
          const itemsOf = async call => shown((await answered(call)).items)
          const board = await answered(kitman.teamTasks.board({ workspaceId, teamId, options: { query } }))

          return {
            teamTasks: await itemsOf(kitman.teamTasks.list({ workspaceId, teamId, options: { query, limit: '200' } })),
            board: shown(board.columns.flatMap(column => column.items)),
            teamTask: shown([await answered(kitman.teamTasks.get({ workspaceId, taskIdOrKey: taskId }))]),
            tasks: await itemsOf(kitman.tasks.list({ teamId })),
            task: shown([await answered(kitman.tasks.get({ taskId }))]),
            assigned: await itemsOf(kitman.myTasks.assigned({ workspaceId })),
            created: await itemsOf(kitman.myTasks.created({ workspaceId })),
            subscribed: await itemsOf(kitman.myTasks.subscribed({ workspaceId })),
            savedView: await itemsOf(kitman.savedViews.run({ workspaceId, viewId })),
            triage: await itemsOf(kitman.teamTasks.triage.list({ workspaceId, options: { teamId } })),
            mission: await itemsOf(kitman.missions.tasks({ workspaceId, missionId }))
          }
        }`)

        const { result } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ result: Schema.Record(Schema.String, Schema.Array(ReadTask)) })
        )(answer)

        expect(Object.keys(result)).toHaveLength(11)
        expectAgreement(statuses, result)
      }).pipe(Effect.scoped, Effect.provide(McpPlatformLive)),
    120_000
  )

  it.effect("gives a Task the same projection in an agent's kitman_get_task", () =>
    Effect.gen(function* () {
      const { id: taskId, projectedStatus } = yield* read(seededTasks.needsYou)

      const tool = yield* Effect.promise(() =>
        createAgentAuthOnExecute()({
          agentSession: { user: { id: qa.personId }, agent: { id: 'agent-1', name: 'OpenCode', mode: 'delegated' } },
          capability: 'kitman_get_task',
          arguments: { taskId }
        })
      )

      const { task } = yield* Schema.decodeUnknownEffect(Schema.Struct({ task: Task }))(tool)

      expect(task.projectedStatus).toEqual(projectedStatus)
    })
  )
})
