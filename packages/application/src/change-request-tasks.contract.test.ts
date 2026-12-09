import { afterAll, beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { changeRequests, changeRequestTasks, organizations, repoBindings, teams } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import type { Notifications } from '@kitman/tasks/application'
import { NotificationsPgLive } from '@kitman/tasks/infrastructure'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { linkByHand, linkBySignal, tasksOf } from './change-request-tasks'
import { KitmanDb, KitmanDbLive } from './db'
import { ApplicationError } from './errors'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `cr-tasks-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const actor = { type: 'human' as const, id: 'user-1' }

/** A Team with one ChangeRequest and one Task. */
const team = (name: string, key: string, visibility: 'workspace' | 'private') =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const now = toDate(wallClockMillis())
    const teamId = `${id}-${name}`

    yield* seedTeam(db, { workspaceId, teamId, key })
    yield* db.update(teams).set({ visibility }).where(eq(teams.id, teamId))
    yield* db.insert(repoBindings).values({
      id: `${teamId}-repo`,
      workspaceId,
      teamId,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: `acme-${id}`,
      name,
      defaultTargetBranch: 'main',
      createdAt: now,
      updatedAt: now
    })
    yield* db.insert(changeRequests).values({
      id: `${teamId}-cr`,
      workspaceId,
      teamId,
      repoBindingId: `${teamId}-repo`,
      provider: 'gitlab',
      host: 'gitlab.com',
      owner: `acme-${id}`,
      repositoryName: name,
      providerRepositoryId: name,
      url: `https://gitlab.com/acme/${name}/-/merge_requests/1`,
      externalId: '1',
      title: `${name} change`,
      sourceBranch: 'fix',
      targetBranch: 'main',
      status: 'open',
      lastObservedAt: now,
      createdByActorType: 'human',
      createdByActorId: 'user-1',
      createdAt: now,
      updatedAt: now
    })
    yield* seedTask(db, { id: `${teamId}-task`, workspaceId, teamId, key, number: 1, title: `${name} task` })

    return { teamId, changeRequestId: `${teamId}-cr`, taskId: `${teamId}-task` }
  })

contract('ChangeRequest ↔ Task links', () => {
  const runtime = ManagedRuntime.make(
    Layer.merge(KitmanDbLive, NotificationsPgLive).pipe(
      Layer.provide(kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') }))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, KitmanDb | Notifications>) =>
    Effect.promise(() => runtime.runPromise(effect))

  type Side = { readonly teamId: string; readonly changeRequestId: string; readonly taskId: string }

  /** A link from one Team's ChangeRequest to another's (or the same) Task. */
  const link = (from: Side, to: Side) => ({
    changeRequestId: from.changeRequestId,
    teamId: from.teamId,
    taskId: to.taskId,
    workspaceId,
    actor
  })

  let open: Side
  let other: Side
  let secret: Side

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* KitmanDb

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: toDate(wallClockMillis()) })
        open = yield* team('open', 'OPN', 'workspace')
        other = yield* team('other', 'OTH', 'workspace')
        secret = yield* team('secret', 'SEC', 'private')
      })
    )
  )

  afterAll(() =>
    runtime
      .runPromise(Effect.flatMap(KitmanDb, db => db.delete(organizations).where(eq(organizations.id, workspaceId))))
      .finally(() => runtime.dispose())
  )

  const signalled = (from: Side, to: Side) => run(Effect.flatMap(KitmanDb, db => linkBySignal(db, link(from, to))))

  it.live("links a Task to its own private Team's ChangeRequest, and across Teams the Workspace sees", () =>
    Effect.gen(function* () {
      expect(yield* signalled(secret, secret)).toBe(true)
      expect(yield* signalled(open, other)).toBe(true)
    })
  )

  it.live("never links a private Team's work to another Team's, by signal or by hand", () =>
    Effect.gen(function* () {
      expect(yield* signalled(secret, open)).toBe(false)
      expect(yield* signalled(open, secret)).toBe(false)

      const byHand = yield* run(Effect.flatMap(KitmanDb, db => Effect.flip(linkByHand(db, link(open, secret)))))

      expect(byHand).toBeInstanceOf(ApplicationError)
      expect(byHand).toMatchObject({ code: 'private_team_link' })
      expect(yield* run(Effect.flatMap(KitmanDb, db => tasksOf(db, open.changeRequestId)))).not.toContain(secret.taskId)
      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.select().from(changeRequestTasks).where(eq(changeRequestTasks.changeRequestId, secret.changeRequestId))
          )
        )
      ).not.toContainEqual(expect.objectContaining({ taskId: open.taskId }))
    })
  )
})
