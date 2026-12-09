import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { members, missions, organizations, runs, users, visions } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TasksLive, NotificationsPgLive } from '@kitman/tasks/infrastructure'
import { TeamCommands } from '@kitman/tasks/application'
import { UserId } from '@kitman/tasks/domain'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ProgramRunStoreLive } from './program-run.store'
import { RunLauncherLive } from './run-launcher'
import { RunOperations, RunOperationsLive } from './run-operations'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `run-subject-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const noticed = NotificationsPgLive.pipe(Layer.provide(client))

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    RunOperationsLive,
    Layer.provideMerge(
      ProgramRunStoreLive,
      Layer.mergeAll(
        database,
        noticed,
        TasksLive.pipe(Layer.provide(RunLauncherLive.pipe(Layer.provide(Layer.merge(database, noticed)))))
      )
    )
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const refusal = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.map(
    Effect.promise(() => runtime.runPromiseExit(Effect.flip(effect))),
    exit => (Exit.isSuccess(exit) ? exit.value : undefined)
  )

const workspaceId = `${id}-workspace`

const ada = UserId.make(`${id}-ada`)

const visionId = `${id}-vision`

const otherVisionId = `${id}-other-vision`

const missionId = `${id}-mission`

/** A private Mission Ada is not a member of. */
const hiddenMissionId = `${id}-hidden-mission`

const seed = run(
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())

    yield* db.insert(organizations).values({ id: workspaceId, name: 'Subjects', slug: workspaceId, createdAt: now })
    yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.com` })
    yield* db.insert(members).values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })
    yield* deployedLoop({
      workspaceId,
      digest: digestSha256(`${workspaceId}:plan`, 'hex'),
      loopSlug: 'plan',
      manifest: {
        id: 'plan',
        capabilities: [],
        checkout: 'none',
        input: { type: 'object', properties: { missionId: { type: 'string' } } }
      },
      bundle: 'plan'
    })
    yield* db.insert(visions).values([
      { id: visionId, workspaceId, name: 'Calm delivery', status: 'active' },
      { id: otherVisionId, workspaceId, name: 'Hidden', status: 'active', visibility: 'private' }
    ])
    yield* db.insert(missions).values([
      { id: missionId, workspaceId, name: 'Stable API', status: 'active', visionId },
      { id: hiddenMissionId, workspaceId, name: 'Secret launch', status: 'active', visibility: 'private' }
    ])

    return yield* (yield* TeamCommands).createFirstTeam({
      workspaceId,
      name: 'Subjects',
      member: ada,
      actor: { type: 'human', id: ada }
    })
  })
)

const request = (
  teamId: string,
  fields: { readonly input?: Record<string, string>; readonly missionId?: string; readonly visionId?: string }
) => ({
  workspaceId,
  teamId,
  loop: 'plan',
  ...fields,
  actor: { actorType: 'human' as const, actorId: ada },
  requestedByUserId: ada,
  authorize: () => Effect.void
})

const contextOf = (runId: string) =>
  run(
    Effect.flatMap(KitmanDb, db => db.select({ context: runs.contextJson }).from(runs).where(eq(runs.id, runId)))
  ).pipe(Effect.map(([row]) => row?.context))

contract('The Mission or Vision a Run with no Task is started for, on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect("takes the Loop Input's missionId, as Plan in file mode passes it, with the Mission's Vision", () =>
    Effect.gen(function* () {
      const team = yield* seed

      const fromInput = yield* run(
        Effect.flatMap(RunOperations, operations => operations.start(request(team.id, { input: { missionId } })))
      )

      expect(yield* contextOf(fromInput.run.id)).toMatchObject({
        mission: { id: missionId, name: 'Stable API' },
        vision: { id: visionId, name: 'Calm delivery' }
      })

      // A Mission wins, so a Vision named beside it is neither checked nor kept.
      const both = yield* run(
        Effect.flatMap(RunOperations, operations =>
          operations.start(request(team.id, { missionId, visionId: otherVisionId }))
        )
      )

      expect((yield* contextOf(both.run.id))?.vision).toEqual({ id: visionId, name: 'Calm delivery' })

      // Preview refuses what start refuses: a Mission the requester cannot see.
      for (const hidden of [
        { input: { missionId: hiddenMissionId } },
        { missionId: hiddenMissionId },
        { visionId: otherVisionId }
      ]) {
        expect(
          yield* refusal(Effect.flatMap(RunOperations, operations => operations.preview(request(team.id, hidden))))
        ).toMatchObject({ message: expect.stringMatching(/not found/) })
        expect(
          yield* refusal(Effect.flatMap(RunOperations, operations => operations.start(request(team.id, hidden))))
        ).toMatchObject({ message: expect.stringMatching(/not found/) })
      }
    })
  )
})
