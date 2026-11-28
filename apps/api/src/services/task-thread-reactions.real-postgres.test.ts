import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { liveEvents, notifications, organizations } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { Db, DbLive } from '../infra/db'
import { LiveEventFanoutNoop } from './live-event-fanout.service'
import { LiveEventServiceLive } from './live-event.service'
import { TaskThreadService, TaskThreadServiceLive } from './task-thread.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `reactions-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const taskId = `${id}-task`

const person = (name: string): ActorContext => ({
  actorType: 'human',
  actorId: `${id}-${name}`,
  userId: `${id}-${name}`
})

const [ada, ben, cleo] = [person('ada'), person('ben'), person('cleo')]

contract('Reactions on a thread entry against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = DbLive.pipe(Layer.provideMerge(client))

  const access = Layer.succeed(
    WorkspaceAccessService,
    WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' }) })
  )

  const live = LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, LiveEventFanoutNoop)))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      TaskThreadServiceLive.pipe(
        Layer.provide(Layer.mergeAll(database, access, live, TasksLive.pipe(Layer.provide(client))))
      )
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, Db | TaskThreadService>) =>
    Effect.promise(() => runtime.runPromise(effect))

  const thread = Effect.flatMap(TaskThreadService, service => service.list(ada, taskId))

  const react = (actor: ActorContext, entryId: string, reacted: boolean) =>
    Effect.flatMap(TaskThreadService, service =>
      service.react(actor, taskId, entryId, { reaction: 'thumbs_up', reacted })
    )

  const notificationsOfTask = Effect.flatMap(Db, db =>
    db
      .select({ id: notifications.id })
      .from(notifications)
      .where(and(eq(notifications.subjectKind, 'task'), eq(notifications.subjectId, taskId)))
  )

  it.effect('counts one reaction per person and emoji, removes only the reactor’s own, and notifies nobody', () =>
    Effect.gen(function* () {
      yield* run(
        Effect.gen(function* () {
          const db = yield* Db

          yield* db
            .insert(organizations)
            .values({ id: workspaceId, name: id, slug: id, createdAt: toDate(wallClockMillis()) })
          yield* seedTeam(db, { workspaceId, teamId: `${id}-team`, key: 'RCT' })
          yield* seedTask(db, { id: taskId, workspaceId, teamId: `${id}-team`, key: 'RCT', number: 1 })
        })
      )

      // Cleo's comment makes her a subscriber, so a reaction that notified would reach her.
      yield* run(
        Effect.flatMap(TaskThreadService, service => service.create(cleo, taskId, { kind: 'note', content: 'Looking' }))
      )

      const entry = yield* run(
        Effect.flatMap(TaskThreadService, service => service.create(ben, taskId, { kind: 'note', content: 'Fixed it' }))
      )

      const notifiedBefore = (yield* run(notificationsOfTask)).length

      const reactors = (reacted: { readonly reactions?: readonly { readonly actors: readonly unknown[] }[] }) =>
        reacted.reactions?.flatMap(reaction => reaction.actors)

      yield* run(react(ada, entry.id, true))

      expect(reactors(yield* run(react(ada, entry.id, true)))).toEqual([{ actorType: 'human', actorId: ada.actorId }])

      expect((yield* run(react(ben, entry.id, true))).reactions).toEqual([
        {
          reaction: 'thumbs_up',
          actors: [
            { actorType: 'human', actorId: ada.actorId },
            { actorType: 'human', actorId: ben.actorId }
          ]
        }
      ])

      expect((yield* run(react(ada, entry.id, false))).reactions).toEqual([
        { reaction: 'thumbs_up', actors: [{ actorType: 'human', actorId: ben.actorId }] }
      ])

      const listed = (yield* run(thread)).items.find(item => item.id === entry.id)

      expect(listed?.reactions).toEqual([
        { reaction: 'thumbs_up', actors: [{ actorType: 'human', actorId: ben.actorId }] }
      ])
      expect((yield* run(notificationsOfTask)).length).toBe(notifiedBefore)

      const reactionEvents = yield* run(
        Effect.flatMap(Db, db =>
          db
            .select({ type: liveEvents.type, keys: liveEvents.invalidationKeys })
            .from(liveEvents)
            .where(
              and(
                eq(liveEvents.taskId, taskId),
                eq(liveEvents.type, 'dev.kitman.task.thread_entry.reaction.changed.v1')
              )
            )
        )
      )

      expect(reactionEvents).toHaveLength(4)
      expect(reactionEvents[0]?.keys).toEqual([`task:${taskId}`, `task:${taskId}:timeline`])
    })
  )
})
