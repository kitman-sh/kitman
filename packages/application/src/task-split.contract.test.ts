import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, questions, runs, tasks, teams, users, workflowStates } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor, type Task } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import type { JsonValue } from '@kitman/core/runtime-type'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { admitIn } from './program-run.store'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `task-split-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, NotificationsPgLive, TasksLive.pipe(Layer.provide(admission))).pipe(
    Layer.provideMerge(client)
  )
)

const ada = UserId.make(`${workspaceId}-ada`)

const bo = UserId.make(`${workspaceId}-bo`)

const manifest = (id: string, input: { readonly [field: string]: { readonly type: string } }) => ({
  id,
  capabilities: [],
  checkout: 'none',
  input: { type: 'object', properties: { taskId: { type: 'string' }, ...input } }
})

contract('a Run told what splits did to its Task', () => {
  afterAll(() => runtime.dispose())

  it.effect('sets taskSplit and taskSplitAsked from split-off Tasks and split Questions, never from the caller', () =>
    Effect.promise(() =>
      runtime.runPromise(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())

          yield* db.insert(organizations).values({ id: workspaceId, name: 'Split', slug: workspaceId, createdAt: now })

          for (const id of [ada, bo]) {
            yield* db.insert(users).values({ id, name: id, email: `${id}@example.com` })
            yield* db
              .insert(members)
              .values({ id: `${id}-member`, organizationId: workspaceId, userId: id, createdAt: now })
          }

          for (const declared of [
            manifest('review', { taskSplit: { type: 'array' }, taskSplitAsked: { type: 'array' } }),
            manifest('errand', {})
          ])
            yield* deployedLoop({
              workspaceId,
              deployedForUserId: ada,
              digest: digestSha256(`${workspaceId}:${declared.id}`, 'hex'),
              loopSlug: declared.id,
              manifest: declared,
              bundle: declared.id
            })

          const actor: Actor = { type: 'human', id: ada }
          const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Split', member: ada, actor })
          const hidden = yield* (yield* TeamCommands).create({ workspaceId, name: 'Hidden', creator: ada, actor })
          yield* db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, hidden.id))
          const commands = yield* TaskCommands

          const newTask = (title: string, acceptanceCriteria: readonly string[], teamId = team.id) =>
            commands.create({ workspaceId, teamId, title, origin: { kind: 'manual' }, actor, acceptanceCriteria })

          const splitOff = (source: Task, criteria: readonly string[]) =>
            commands.create({
              workspaceId,
              teamId: team.id,
              title: `Split of ${source.title}`,
              origin: {
                kind: 'follow_up',
                runId: 'run',
                sourceTaskId: source.id,
                followUpKind: 'split',
                digest: createId(),
                split: { criteria }
              },
              actor,
              acceptanceCriteria: criteria
            })

          const setCategory = (task: Task, stateCategory: 'completed' | 'canceled') =>
            db.update(tasks).set({ stateCategory }).where(eq(tasks.id, task.id))

          const admit = (
            loop: string,
            task: Task | undefined,
            input: { readonly [field: string]: JsonValue },
            parent?: string
          ) =>
            db.transaction(tx =>
              admitIn(tx, {
                workspaceId,
                teamId: team.id,
                loop,
                input,
                ...(task === undefined ? undefined : { taskId: task.id }),
                actor: { actorType: 'human', actorId: ada },
                requestedByUserId: ada,
                ...(parent === undefined
                  ? undefined
                  : { parent: { runId: parent, deferredName: 'review', granted: [] } })
              })
            )

          const inputOf = (task: Task | undefined, loop = 'review') =>
            Effect.gen(function* () {
              const admitted = yield* admit(loop, task, {
                words: 'Review it',
                taskSplit: [{ criteria: ['Made up'] }],
                taskSplitAsked: ['Made up']
              })

              const [row] = yield* db.select({ input: runs.inputJson }).from(runs).where(eq(runs.id, admitted.id))

              return row?.input
            })

          const ask = (task: Task, entries: readonly (readonly string[])[], answer?: string) =>
            Effect.gen(function* () {
              const asking = yield* admit('errand', undefined, { words: 'Ask' })

              const answerJson =
                answer === undefined
                  ? null
                  : { value: answer, answeredByUserId: ada, answeredAt: now.toISOString(), idempotencyKey: createId() }

              yield* db.insert(questions).values({
                id: createId(),
                workspaceId,
                teamId: team.id,
                taskId: task.id,
                runId: asking.id,
                stepKey: 'implement',
                waitId: createId(),
                prompt: 'Split the Task?',
                options: ['Split', 'Build it whole'],
                splitJson: {
                  taskId: task.id,
                  entries: entries.map((criteria, at) => ({ title: `Part ${at}`, promise: 'It works.', criteria }))
                },
                responderPolicyJson: { eligibleMemberIds: [ada], allowWorkspaceAdmins: true },
                status: answerJson === null ? 'open' : 'answered',
                answerJson
              })
            })

          // No split-off Task.
          const plain = yield* newTask('Plain', ['A', 'B'])
          expect(yield* inputOf(plain)).toEqual({ words: 'Review it', taskSplit: [], taskSplitAsked: [] })

          // Open and completed split-off Tasks count; a canceled one does not.
          const source = yield* newTask('Source', ['A', 'B', 'C', 'D', 'E'])
          const open = yield* splitOff(source, ['B'])
          const done = yield* splitOff(source, ['C', 'Gone'])
          const canceled = yield* splitOff(source, ['D'])
          yield* setCategory(done, 'completed')
          yield* setCategory(canceled, 'canceled')

          const expected = [
            { taskId: open.id, taskKey: open.key, criteria: ['B'] },
            { taskId: done.id, taskKey: done.key, criteria: ['C'] }
          ]

          expect(yield* inputOf(source)).toEqual({ words: 'Review it', taskSplit: expected, taskSplitAsked: [] })

          // A person's edit of a split-off Task's criteria moves nothing.
          yield* db
            .update(tasks)
            .set({ acceptanceCriteriaJson: ['A', 'E'] })
            .where(eq(tasks.id, open.id))
          expect(yield* inputOf(source)).toEqual({ words: 'Review it', taskSplit: expected, taskSplitAsked: [] })

          // A Child Run on the same Task gets the same value; a Loop that declares neither keeps the caller's.
          const parent = yield* admit('errand', undefined, { words: 'Start it' })
          const child = yield* admit('review', source, { words: 'Review it', taskSplit: 'x' }, parent.id)
          const [childRow] = yield* db.select({ input: runs.inputJson }).from(runs).where(eq(runs.id, child.id))
          expect(childRow?.input).toEqual({ words: 'Review it', taskSplit: expected, taskSplitAsked: [] })
          expect(yield* inputOf(source, 'errand')).toEqual({
            words: 'Review it',
            taskSplit: [{ criteria: ['Made up'] }],
            taskSplitAsked: ['Made up']
          })

          // No Task: the caller's values are dropped.
          expect(yield* inputOf(undefined)).toEqual({ words: 'Review it' })

          // Split Questions: answered whole, approved with one entry filed, and open.
          const asked = yield* newTask('Asked', ['P', 'Q', 'R', 'S', 'T'])
          yield* ask(asked, [['Q']], 'Build it whole')
          expect(yield* inputOf(asked)).toEqual({ words: 'Review it', taskSplit: [], taskSplitAsked: ['Q'] })

          yield* ask(asked, [['R'], ['S']], 'Split')
          const filed = yield* splitOff(asked, ['R'])
          yield* ask(asked, [['P']])
          expect(yield* inputOf(asked)).toEqual({
            words: 'Review it',
            taskSplit: [{ taskId: filed.id, taskKey: filed.key, criteria: ['R'] }],
            taskSplitAsked: ['P', 'Q', 'S']
          })

          // Criteria are matched as the split code matches them: trimmed.
          const padded = yield* newTask('Padded', ['K', 'L', 'M'])
          yield* db
            .update(tasks)
            .set({ acceptanceCriteriaJson: ['K', ' L ', 'M ', '  '] })
            .where(eq(tasks.id, padded.id))
          const paddedOff = yield* splitOff(padded, ['L'])
          yield* ask(padded, [['M']], 'Build it whole')
          expect(yield* inputOf(padded)).toEqual({
            words: 'Review it',
            taskSplit: [{ taskId: paddedOff.id, taskKey: paddedOff.key, criteria: ['L'] }],
            taskSplitAsked: ['M']
          })

          // A split-off Task moved to a private Team keeps its criteria moved, unnamed.
          const [hiddenState] = yield* db
            .select({ id: workflowStates.id, category: workflowStates.category })
            .from(workflowStates)
            .where(and(eq(workflowStates.teamId, hidden.id), eq(workflowStates.category, 'backlog')))
            .limit(1)

          yield* db
            .update(tasks)
            .set({ teamId: hidden.id, number: 9_999, stateId: hiddenState?.id, stateCategory: 'backlog' })
            .where(eq(tasks.id, filed.id))
          expect(yield* inputOf(asked)).toEqual({
            words: 'Review it',
            taskSplit: [{ criteria: ['R'] }],
            taskSplitAsked: ['P', 'Q', 'S']
          })

          // A Task of a private Team gets neither, though it has a split-off Task.
          const secret = yield* newTask('Secret', ['X', 'Y'], hidden.id)
          yield* splitOff(secret, ['X'])
          yield* ask(secret, [['Y']], 'Build it whole')

          const privately = yield* db.transaction(tx =>
            admitIn(tx, {
              workspaceId,
              teamId: hidden.id,
              loop: 'review',
              input: { words: 'Review it', taskSplit: [], taskSplitAsked: [] },
              taskId: secret.id,
              actor: { actorType: 'human', actorId: ada },
              requestedByUserId: ada
            })
          )

          const [privateRow] = yield* db.select({ input: runs.inputJson }).from(runs).where(eq(runs.id, privately.id))
          expect(privateRow?.input).toEqual({ words: 'Review it' })

          // A ChangeRequest in the Input that does not deliver the Task: neither.
          const [named] = yield* db
            .select({ input: runs.inputJson })
            .from(runs)
            .where(
              eq(
                runs.id,
                (yield* admit('review', source, { words: 'Review it', changeRequestId: 'not-delivering' })).id
              )
            )

          expect(named?.input).toEqual({ words: 'Review it', changeRequestId: 'not-delivering' })
        })
      )
    )
  )
})
