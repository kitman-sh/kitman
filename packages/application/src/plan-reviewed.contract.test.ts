import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { changeRequests, members, organizations, repoBindings, runs, stepAttempts, users } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor, type TaskOrigin } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { admitIn } from './program-run.store'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const workspaceId = `plan-reviewed-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.mergeAll(database, TasksLive.pipe(Layer.provide(admission))).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const both = { implementer: 'implementer', 'planned-implementer': 'planned-implementer' }

const manifest = (
  loop: string,
  properties: Record<string, { readonly type: string }>,
  agents: Record<string, string>
) => ({
  id: loop,
  agents,
  capabilities: [],
  checkout: 'write',
  input: { type: 'object', properties: { taskId: { type: 'string' }, ...properties } }
})

const seed = Effect.gen(function* () {
  const db = yield* KitmanDb
  const ada = UserId.make(`${workspaceId}-ada`)
  const now = toDate(wallClockMillis())

  yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
  yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
  yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

  for (const [loopSlug, properties, agents] of [
    ['build', { planReviewed: { type: 'boolean' } }, both],
    ['fork', { planReviewed: { type: 'boolean' } }, { implementer: 'careful-implementer' }],
    ['errand', {}, both]
  ] as const)
    yield* deployedLoop({
      workspaceId,
      deployedForUserId: ada,
      digest: digestSha256(`${workspaceId}:${loopSlug}`, 'hex'),
      loopSlug,
      manifest: manifest(loopSlug, properties, agents),
      bundle: loopSlug
    })

  const actor: Actor = { type: 'human', id: ada }
  const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Reviewed', member: ada, actor })

  yield* db.insert(repoBindings).values({
    id: `${workspaceId}-repo`,
    workspaceId,
    teamId: team.id,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: workspaceId,
    name: 'platform',
    defaultTargetBranch: 'master',
    createdAt: now,
    updatedAt: now
  })

  return { ada, actor, team }
})

let seeded: Effect.Success<typeof seed>

const filed = (reviewed: boolean): TaskOrigin => ({
  kind: 'plan_ticket',
  runId: 'plan-1',
  ticketKey: 'api',
  ...(reviewed ? { planReviewed: true } : undefined)
})

/** Starts a Loop on a Task, as a Child Run of `parent` when given, and reads the Input its Run was given. */
const start = (
  loop: string,
  taskId: string,
  input: Record<string, JsonValue> = {},
  parent?: typeof runs.$inferSelect
) =>
  Effect.gen(function* () {
    const { ada, team } = seeded

    const [row] = yield* run(
      Effect.flatMap(KitmanDb, db =>
        db
          .transaction(tx =>
            admitIn(tx, {
              workspaceId,
              teamId: team.id,
              loop,
              input: parent === undefined ? { taskId, ...input } : input,
              taskId,
              actor: { actorType: 'human', actorId: ada },
              requestedByUserId: ada,
              ...(parent === undefined
                ? undefined
                : { parent: { runId: parent.id, deferredName: `call/${createId()}`, granted: [] } })
            })
          )
          .pipe(Effect.flatMap(admitted => db.select().from(runs).where(eq(runs.id, admitted.id))))
      )
    )

    return row ?? (yield* Effect.die('no Run'))
  })

const newTask = (origin: TaskOrigin) =>
  run(
    Effect.flatMap(TaskCommands, commands =>
      commands.create({ workspaceId, teamId: seeded.team.id, title: 'Add the API', origin, actor: seeded.actor })
    )
  )

const settled = (row: typeof runs.$inferSelect) =>
  run(Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'failed' }).where(eq(runs.id, row.id))))

/** A person's open ChangeRequest, which no Run of any Task wrote. */
const openChangeRequest = Effect.suspend(() => {
  const id = createId()
  const now = toDate(wallClockMillis())

  return run(
    Effect.flatMap(KitmanDb, db =>
      db.insert(changeRequests).values({
        id,
        workspaceId,
        teamId: seeded.team.id,
        repoBindingId: `${workspaceId}-repo`,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: workspaceId,
        repositoryName: 'platform',
        providerRepositoryId: `${workspaceId}/platform`,
        url: `https://gitlab.com/${workspaceId}/platform/-/merge_requests/${id}`,
        externalId: id,
        title: 'By hand',
        sourceBranch: 'by-hand',
        targetBranch: 'master',
        status: 'open',
        lastObservedAt: now,
        createdByActorType: 'human',
        createdByActorId: seeded.ada,
        createdAt: now,
        updatedAt: now
      })
    )
  ).pipe(Effect.as(id))
})

/** Ends a Run with one agent Step, which a Runner claimed unless told not to. */
const ended = (
  row: typeof runs.$inferSelect,
  { checkout, claimed = true }: { readonly checkout: 'read' | 'write'; readonly claimed?: boolean }
) =>
  run(
    Effect.flatMap(KitmanDb, db =>
      Effect.gen(function* () {
        const now = toDate(wallClockMillis())

        yield* db.insert(stepAttempts).values({
          id: createId(),
          workspaceId,
          teamId: row.teamId,
          taskId: row.taskId,
          runId: row.id,
          stepKey: 'implement',
          sequence: 0,
          required: true,
          outputRejections: 0,
          reviewEvidenceJson: [],
          attempt: 1,
          status: 'failed',
          inputManifestJson: { manifestVersion: 1, assembledAt: now.toISOString(), entries: [] },
          executionJson: { agent: { id: 'implementer' }, metadata: { role: 'implementer' } },
          deferredName: 'agent_work/implement',
          checkout,
          ...(claimed ? { startedAt: now } : undefined),
          createdAt: now,
          updatedAt: now
        })
      })
    )
  ).pipe(Effect.andThen(settled(row)))

contract('a plan-reviewed Task’s first implementation', () => {
  beforeAll(() => runtime.runPromise(seed).then(made => void (seeded = made)))
  afterAll(() => runtime.dispose())

  it.effect('is told to the Loop whose Input declares planReviewed, on a Task plan review passed', () =>
    Effect.gen(function* () {
      const reviewed = yield* newTask(filed(true))

      expect((yield* start('build', reviewed.id)).inputJson).toEqual({ taskId: reviewed.id, planReviewed: true })
      expect((yield* start('errand', (yield* newTask(filed(true))).id)).inputJson).not.toHaveProperty('planReviewed')
      expect((yield* start('fork', (yield* newTask(filed(true))).id)).inputJson).not.toHaveProperty('planReviewed')
    })
  )

  it.effect('is told on no other Task, whatever a caller gives', () =>
    Effect.gen(function* () {
      for (const origin of [filed(false), { kind: 'manual' as const }]) {
        const task = yield* newTask(origin)

        expect((yield* start('build', task.id, { planReviewed: true })).inputJson).toEqual({ taskId: task.id })
      }
    })
  )

  it.effect('is not a Run that fixes work already there, or that only inherits its Task', () =>
    Effect.gen(function* () {
      const task = yield* newTask(filed(true))
      const changeRequestId = yield* openChangeRequest
      const elsewhere = yield* start('errand', (yield* newTask(filed(false))).id)

      yield* settled(elsewhere)

      for (const existing of [
        { changeRequestId },
        { branch: elsewhere.branch ?? '' },
        { continuing: { changeRequestId } },
        { earlier: [] },
        { reviewed: 'a'.repeat(40) },
        { scope: { unmet: [] } }
      ]) {
        const fixing = yield* start('build', task.id, existing)

        expect(fixing.inputJson).not.toHaveProperty('planReviewed')
        yield* settled(fixing)
      }

      const review = yield* start('errand', task.id)

      for (const inherited of [{ words: 'Fix it', changeRequestId }, { words: 'Build from it' }]) {
        const child = yield* start('build', task.id, inherited, review)

        expect(child).toMatchObject({ taskId: task.id })
        expect(child.inputJson).not.toHaveProperty('planReviewed')
        yield* settled(child)
      }

      const named = yield* start('build', task.id, { taskId: task.id }, review)

      expect(named.inputJson).toMatchObject({ planReviewed: true })
      yield* settled(named)
      yield* settled(review)

      expect((yield* start('build', task.id)).inputJson).toMatchObject({ planReviewed: true })
    })
  )

  it.effect('is one Run: a second start on the Task is not told while the first has not settled', () =>
    Effect.gen(function* () {
      const task = yield* newTask(filed(true))
      const [first, second] = yield* Effect.all([start('build', task.id), start('build', task.id)], { concurrency: 2 })
      const told = [first, second].filter(row => JSON.stringify(row.inputJson).includes('planReviewed'))

      expect(told).toHaveLength(1)
    })
  )

  it.effect('is over once an agent of any Run worked on the Task in a write checkout', () =>
    Effect.gen(function* () {
      const task = yield* newTask(filed(true))

      // None of these implemented anything: the first was never claimed, the second could not write.
      yield* ended(yield* start('build', task.id), { checkout: 'write', claimed: false })
      yield* ended(yield* start('errand', task.id), { checkout: 'read' })

      const first = yield* start('build', task.id)

      expect(first.inputJson).toMatchObject({ planReviewed: true })
      yield* ended(first, { checkout: 'write' })
      expect((yield* start('build', task.id)).inputJson).not.toHaveProperty('planReviewed')

      const errand = yield* newTask(filed(true))

      yield* ended(yield* start('errand', errand.id), { checkout: 'write' })
      expect((yield* start('build', errand.id)).inputJson).not.toHaveProperty('planReviewed')
    })
  )
})
