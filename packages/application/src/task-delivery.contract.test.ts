import { PgClient } from '@effect/sql-pg'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, LiveEventTypes } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import { changeRequests, liveEvents } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import * as ChangeRequestTasks from './change-request-tasks'
import { KitmanDb, KitmanDbLive } from './db'
import { recordMergeIn } from './program-run.store'
import { announceDelivery, mergedAfter } from './task-delivery'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-delivery-${createId()}`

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

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const observedOpen = toDate('2026-11-01T10:00:00.000Z')

/** A Workspace with a Team's Task, and a ChangeRequest last reported open at `observedOpen`, not linked to it. */
const seed = Effect.fnUntraced(function* (name: string) {
  const workspaceId = `${id}-${name}`
  const changeRequestId = `${workspaceId}-cr`
  const sql = yield* PgClient.PgClient
  const db = yield* KitmanDb
  const ada = UserId.make(`${workspaceId}-ada`)
  const actor: Actor = { type: 'human', id: ada }
  const repoBindingId = `${workspaceId}-repo`

  yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`
  yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
    VALUES (${ada}, 'Ada', ${`${ada}@example.com`}, true, now(), now())`
  yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
    VALUES (${`${ada}-member`}, ${workspaceId}, ${ada}, 'member', now())`

  const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name: 'Platform', member: ada, actor })

  yield* sql`INSERT INTO repo_bindings (id, workspace_id, team_id, provider, host, owner, name, default_target_branch)
    VALUES (${repoBindingId}, ${workspaceId}, ${team.id}, 'gitlab', 'gitlab.com', 'acme', 'platform', 'main')`

  yield* db.insert(changeRequests).values({
    id: changeRequestId,
    workspaceId,
    teamId: team.id,
    repoBindingId,
    provider: 'gitlab',
    host: 'gitlab.com',
    owner: 'acme',
    repositoryName: 'platform',
    providerRepositoryId: 'acme/platform',
    url: 'https://gitlab.com/acme/platform/-/merge_requests/1',
    externalId: '1',
    title: 'Totals',
    sourceBranch: 'totals',
    targetBranch: 'main',
    status: 'open',
    mergedAfter: observedOpen,
    lastObservedAt: observedOpen,
    createdByActorType: 'agent',
    createdByActorId: 'run:build',
    createdAt: observedOpen,
    updatedAt: observedOpen
  })

  const task = yield* (yield* TaskCommands).create({
    workspaceId,
    teamId: team.id,
    title: 'Totals',
    origin: { kind: 'manual' },
    actor
  })

  const link = {
    changeRequestId,
    workspaceId,
    teamId: team.id,
    taskId: task.id,
    actor: { type: 'human', id: 'provider:gitlab' }
  } as const

  const announced = run(
    Effect.flatMap(KitmanDb, db =>
      db
        .select({ teamId: liveEvents.teamId, keys: liveEvents.invalidationKeys })
        .from(liveEvents)
        .where(and(eq(liveEvents.workspaceId, workspaceId), eq(liveEvents.type, LiveEventTypes.TaskDeliveryChanged)))
    )
  )

  const changeRequest = run(
    Effect.flatMap(KitmanDb, db => db.select().from(changeRequests).where(eq(changeRequests.id, changeRequestId)))
  ).pipe(Effect.map(([row]) => row))

  return { workspaceId, changeRequestId, link, announced, changeRequest }
})

describe('when a ChangeRequest was last known not to have merged', () => {
  const earlier = toDate('2026-11-01T09:00:00.000Z')
  const later = toDate('2026-11-02T09:00:00.000Z')
  const open = { status: 'open', mergedAfter: observedOpen } as const
  const merged = { status: 'merged', mergedAfter: observedOpen } as const

  it('is the latest report that it had not, whichever came last', () => {
    expect(mergedAfter(undefined, 'open', later)).toBe(later)
    expect(mergedAfter(open, 'closed', later)).toBe(later)
    expect(mergedAfter(open, 'open', earlier)).toBe(observedOpen)
  })

  it('stays as it was from its merge on, whatever a later report says', () => {
    expect(mergedAfter(open, 'merged', later)).toBe(observedOpen)
    expect(mergedAfter(merged, 'closed', later)).toBe(observedOpen)
    expect(mergedAfter(undefined, 'merged', later)).toBeNull()
  })
})

contract('when Tasks are read again for their deliveries, on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect('a merge, its revision coming later, and a merged ChangeRequest linked or unlinked', () =>
    Effect.gen(function* () {
      const { workspaceId, changeRequestId, link, announced, changeRequest } = yield* run(seed('Merged'))

      const merge = (revision?: string) =>
        run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              recordMergeIn(tx, {
                workspaceId,
                changeRequestId,
                observationId: `${changeRequestId}:merged`,
                ...(revision === undefined ? undefined : { revision })
              })
            )
          )
        )

      const linkTask = run(
        Effect.flatMap(KitmanDb, db => db.transaction(tx => ChangeRequestTasks.linkByHand(tx, link)))
      )

      const unlinkTask = run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx => ChangeRequestTasks.unlink(tx, changeRequestId, link.taskId))
        )
      )

      // Linked while open, it is in no delivery.
      yield* linkTask
      expect(yield* announced).toEqual([])

      yield* merge()
      expect(yield* announced).toEqual([{ teamId: null, keys: [`workspace:${workspaceId}`] }])

      yield* merge('aaaaaa1')
      expect(yield* announced).toHaveLength(2)

      yield* merge('aaaaaa1')
      expect(yield* announced).toHaveLength(2)

      yield* unlinkTask
      expect(yield* announced).toHaveLength(3)

      yield* linkTask
      expect(yield* announced).toHaveLength(4)

      expect(yield* changeRequest).toMatchObject({
        status: 'merged',
        mergeRevision: 'aaaaaa1',
        mergedAfter: observedOpen
      })
    })
  )

  it.effect('what a delivery shows of a merged ChangeRequest, or reads its Releases by', () =>
    Effect.gen(function* () {
      const { announced, changeRequest } = yield* run(seed('Shown'))
      const open = yield* changeRequest

      if (open === undefined) return yield* Effect.die('no ChangeRequest')
      const merged = { ...open, status: 'merged' as const }

      const changes = [
        { teamId: null },
        { repoBindingId: 'other' },
        { externalId: '2' },
        { title: 'Sums' },
        { url: 'https://gitlab.com/acme/platform/-/merge_requests/2' },
        { targetBranch: 'next' },
        { mergeRevision: 'aaaaaa1' },
        { mergedAfter: toDate('2026-11-02T10:00:00.000Z') }
      ]

      const announce = (before: typeof open, after: typeof open) =>
        run(Effect.flatMap(KitmanDb, db => db.transaction(tx => announceDelivery(tx, before, after))))

      for (const [index, change] of changes.entries()) {
        yield* announce(open, { ...open, ...change })
        yield* announce(merged, { ...merged, sourceBranch: 'renamed' })
        expect(yield* announced).toHaveLength(index)

        yield* announce(merged, { ...merged, ...change })
        expect(yield* announced).toHaveLength(index + 1)
      }
    })
  )

  it.effect('a merged ChangeRequest a signal links', () =>
    Effect.gen(function* () {
      const { workspaceId, changeRequestId, link, announced } = yield* run(seed('Signalled'))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx => recordMergeIn(tx, { workspaceId, changeRequestId, observationId: 'merged' }))
        )
      )
      expect(yield* announced).toHaveLength(1)

      for (const _ of [1, 2])
        yield* run(Effect.flatMap(KitmanDb, db => db.transaction(tx => ChangeRequestTasks.linkBySignal(tx, link))))

      expect(yield* announced).toHaveLength(2)
    })
  )
})
