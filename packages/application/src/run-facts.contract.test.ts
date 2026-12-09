import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, organizations, runs, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { RunFacts } from '@kitman/oversight'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { runFactsOn } from './oversight'
import { admitIn } from './program-run.store'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `run-facts-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, TasksLive.pipe(Layer.provide(admission))).pipe(Layer.provideMerge(client))
)

const ada = UserId.make(`${workspaceId}-ada`)

const actor: Actor = { type: 'human', id: ada }

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

  for (const [loop, reviewsScope] of [
    ['build', true],
    ['hillclimb', undefined]
  ] as const)
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${workspaceId}:${loop}`, 'hex'),
      loopSlug: loop,
      manifest: {
        id: loop,
        capabilities: ['agent_work'],
        checkout: 'none',
        input: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'] },
        intent: 'task',
        ...(reviewsScope === undefined ? undefined : { reviewsScope })
      },
      bundle: loop
    })

  const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Reviewers', member: ada, actor })

  return yield* (yield* TaskCommands).create({
    workspaceId,
    teamId: team.id,
    title: 'Sign in',
    acceptanceCriteria: criteria,
    origin: { kind: 'manual' },
    actor
  })
})

const criteria = ['Login works', 'Logout works']

let task: Effect.Success<typeof seed>

const revision = 'delivered-head'

const judgedOutput = { revision, scope: { met: true, unmet: [], judged: { head: revision, criteria } } }

// RunFacts reads only the stored status and Output, so the fixture writes them rather than running the Loop.
const factsOf = (loop: string, status: 'completed' | 'running', output: JsonValue) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb

    const admitted = yield* db.transaction(tx =>
      admitIn(tx, {
        workspaceId,
        teamId: task.teamId,
        loop,
        input: { taskId: task.id },
        taskId: task.id,
        actor: { actorType: 'human', actorId: ada },
        requestedByUserId: ada
      })
    )

    yield* db.update(runs).set({ status, outputJson: output }).where(eq(runs.id, admitted.id))

    return yield* Effect.flatMap(RunFacts, facts => facts.run(admitted.id)).pipe(Effect.provide(runFactsOn(db)))
  })

contract("runFactsOn's reviewedCriteria on Postgres", () => {
  beforeAll(() => runtime.runPromise(seed).then(created => void (task = created)))

  afterAll(() => runtime.dispose())

  it.live("is the record's criteria for a completed Run of a Loop whose deployed manifest has reviewsScope", () =>
    Effect.gen(function* () {
      const facts = yield* Effect.promise(() => runtime.runPromise(factsOf('build', 'completed', judgedOutput)))

      expect(facts.reviewedCriteria).toEqual(criteria)
    })
  )

  it.live('is absent for a Run that has not completed, or of a Loop whose manifest lacks reviewsScope', () =>
    Effect.gen(function* () {
      const running = yield* Effect.promise(() => runtime.runPromise(factsOf('build', 'running', judgedOutput)))
      const hillclimb = yield* Effect.promise(() => runtime.runPromise(factsOf('hillclimb', 'completed', judgedOutput)))

      expect(running).not.toHaveProperty('reviewedCriteria')
      expect(hillclimb).not.toHaveProperty('reviewedCriteria')
    })
  )

  it.live('is absent for a scope with no record, or a record of another head', () =>
    Effect.gen(function* () {
      const carried = yield* Effect.promise(() =>
        runtime.runPromise(factsOf('build', 'completed', { revision, scope: { met: true, unmet: [] } }))
      )

      const older = yield* Effect.promise(() =>
        runtime.runPromise(
          factsOf('build', 'completed', {
            revision,
            scope: { ...judgedOutput.scope, judged: { head: 'older', criteria } }
          })
        )
      )

      expect(carried).not.toHaveProperty('reviewedCriteria')
      expect(older).not.toHaveProperty('reviewedCriteria')
    })
  )
})
