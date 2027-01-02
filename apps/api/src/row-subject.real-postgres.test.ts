import * as BunServices from '@effect/platform-bun/BunServices'
import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { InboxList, ReviewQueue } from '@kitman/core'
import { encodeJsonStringSync } from '@kitman/core/json'
import { scratchDatabaseUrl } from '@kitman/db/migration-test-support'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { McpPlatformLive } from '@kitman/mcp'
import { KitmanClient } from '@kitman-sh/sdk'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import pg from 'pg'
import { codeMode } from './code-mode.test-support'
import { appFor, clientOf, connectionTo, keepAlive, seeded, signIn } from './qa-seed.test-support'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const waitingTask = 'PLAT-1005'

const askingTask = 'PLAT-1000'

const taskOnlyChangeRequest = 'task-only-change-request'

const forgeConnection = 'forge-connection-1'

/** The seeded QA Workspace as its owner reads it, with a Task Notification, a notice, a person's ChangeRequest and a Memory. */
const seededWorkspace = Effect.gen(function* () {
  const url = yield* scratchDatabaseUrl('row_subject')
  yield* seeded(url)
  yield* keepAlive(url, 10_000)
  const app = yield* appFor(url)
  const cookie = yield* signIn(app, 'qa@kitman.test')
  const owner = clientOf(app, { cookie })
  const workspaceId = (yield* owner.listWorkspaces()).items[0]?.id ?? ''
  const { id: taskId } = yield* owner.getTeamTask(workspaceId, waitingTask)

  const { items: runs } = yield* owner.listRuns(workspaceId, { limit: 100 })
  const asking = runs.find(({ task, run }) => task?.key === askingTask && run.loopId === 'build')

  yield* owner.proposeMemory(workspaceId, {
    content: 'Name versions in full semver.',
    scopeType: 'task',
    scopeId: taskId
  })

  yield* Effect.acquireUseRelease(
    Effect.gen(function* () {
      const client = new pg.Client({ connectionString: url })
      yield* Effect.promise(() => client.connect())

      return client
    }),
    client =>
      Effect.gen(function* () {
        const query = (statement: string, values: readonly string[]) =>
          Effect.promise(() => client.query(statement, [...values]))

        const notify = (kind: string, subjectKind: string, subjectId: string, payload: Record<string, string>) =>
          query(
            `insert into notifications (id, recipient_user_id, workspace_id, kind, subject_kind, subject_id, cause, payload_json)
             select $2 || '-notification', id, $1, $3, $4, $2, 'told', $5::jsonb from users where email = 'qa@kitman.test'`,
            [workspaceId, subjectId, kind, subjectKind, encodeJsonStringSync(payload)]
          )

        // An owner's own Memory is accepted as they propose it.
        yield* query("update memories set status = 'proposed' where workspace_id = $1 and scope_id = $2", [
          workspaceId,
          taskId
        ])
        yield* notify('commented', 'task', taskId, { taskKey: waitingTask, runId: asking?.run.id ?? '' })
        yield* notify('forge_tokens_needed', 'forge_connection', forgeConnection, { host: 'gitlab.example' })

        yield* query(
          `insert into change_requests
           select (jsonb_populate_record(opened, jsonb_build_object(
             'id', $2::text, 'external_id', $2::text, 'url', 'https://github.com/acme/platform/pull/9000',
             'step_attempt_id', null, 'created_by_actor_type', 'human', 'created_by_actor_id', 'someone-else'
           ))).* from change_requests opened where workspace_id = $1 and status = 'open' limit 1`,
          [workspaceId, taskOnlyChangeRequest]
        )
        yield* query(
          `insert into change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id)
           values ($1, $2, $3, 'human', 'someone-else')`,
          [taskOnlyChangeRequest, taskId, workspaceId]
        )
      }),
    client => Effect.promise(() => client.end())
  )

  return { app, cookie, owner, workspaceId, taskId }
})

contract('What Inbox and Review rows are about', () => {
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

  it.effect("gives an Inbox row its Run's, Task's or Runner's current status, and a notice none", () =>
    Effect.gen(function* () {
      const { owner, workspaceId, taskId } = qa
      const { items } = yield* owner.listInbox(workspaceId)
      const about = (kind: string) => items.flatMap(({ subject }) => (subject.kind === kind ? [subject] : []))
      const [run] = about('run')
      const [runner] = about('runner')

      expect(run).toEqual({
        kind: 'run',
        id: run?.id,
        run: (yield* owner.getRun(run?.id ?? '')).projectedStatus
      })
      expect(about('task')).toEqual([
        { kind: 'task', id: taskId, task: (yield* owner.getTeamTask(workspaceId, taskId)).projectedStatus }
      ])
      expect(about('task')[0]?.task?.reason).toMatch(/^Waiting on /)

      const runners = (yield* owner.listRunners(workspaceId)).items

      expect(runner?.runner?.kind).toBe('needs-attention')
      expect(runner).toEqual({
        kind: 'runner',
        id: runner?.id,
        runner: runners.find(({ id }) => id === runner?.id)?.projectedStatus
      })
      expect(about('forge_connection')).toEqual([{ kind: 'forge_connection', id: forgeConnection }])
    })
  )

  it.effect("gives a Review item its Run's and its Task's current status, and a Memory none", () =>
    Effect.gen(function* () {
      const { owner, workspaceId, taskId } = qa
      const { items } = yield* owner.showReviewQueue(workspaceId)
      const asked = items.find(({ kind }) => kind === 'question')
      const taskOnly = items.find(({ key }) => key === `change_request:${taskOnlyChangeRequest}`)
      const memory = items.find(({ kind }) => kind === 'memory')

      expect(asked?.task?.key).toBe(askingTask)
      expect(asked?.subject).toEqual({
        run: (yield* owner.getRun(asked?.run?.id ?? '')).projectedStatus,
        task: (yield* owner.getTeamTask(workspaceId, askingTask)).projectedStatus
      })
      expect(asked?.subject.run?.kind).toBe('needs_you')
      expect(taskOnly?.subject).toEqual({ task: (yield* owner.getTeamTask(workspaceId, taskId)).projectedStatus })
      expect(memory?.task?.id).toBe(taskId)
      expect(memory?.subject).toEqual({})
    })
  )

  it.live(
    'gives the same subjects in the MCP Code Mode reads',
    () =>
      Effect.gen(function* () {
        const { app, cookie, owner, workspaceId } = qa
        const execute = yield* codeMode(new KitmanClient(connectionTo(app, { cookie })))

        const answer = yield* execute(
          `async ({ kitman }) => {
          const input = ${encodeJsonStringSync({ workspaceId })}
          const [inbox, review] = await Promise.all([kitman.inbox.list(input), kitman.inbox.reviewQueue(input)])
          return { inbox: inbox.data, review: review.data }
        }`,
          { full: true }
        )

        const { result } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ result: Schema.Struct({ inbox: InboxList, review: ReviewQueue }) })
        )(answer)

        const subjectsOf = (rows: { readonly items: readonly { readonly subject: object }[] }) =>
          rows.items.map(({ subject }) => subject)

        expect(subjectsOf(result.inbox)).toEqual(subjectsOf(yield* owner.listInbox(workspaceId)))
        expect(subjectsOf(result.review)).toEqual(subjectsOf(yield* owner.showReviewQueue(workspaceId)))
      }).pipe(Effect.scoped, Effect.provide(McpPlatformLive)),
    120_000
  )
})
