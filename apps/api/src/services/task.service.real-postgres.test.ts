import { describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { liveEvents, organizations, taskLinks, tasks, taskThreadEntries } from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam } from '@kitman/db/test-tasks'
import { eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { Db, DbLive } from '../infra/db'
import { GlobalSearchService, GlobalSearchServiceLive } from './global-search.service'
import { LiveEventFanoutNoop } from './live-event-fanout.service'
import { LiveEventServiceLive } from './live-event.service'
import { TaskLinkService, TaskLinkServiceLive } from './task-link.service'
import { TaskService, TaskServiceLive } from './task.service'
import { TasksLive } from '@kitman/tasks/infrastructure'
import { TaskThreadService, TaskThreadServiceLive } from './task-thread.service'
import { WorkspaceAccessService } from './workspace-access.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-service-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const actor: ActorContext = { actorType: 'human', actorId: `${id}-ada`, userId: `${id}-ada` }

contract('TaskService against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = DbLive.pipe(Layer.provideMerge(client))

  const access = Layer.succeed(
    WorkspaceAccessService,
    WorkspaceAccessService.of({ requireWorkspaceMember: () => Effect.succeed({ workspaceRole: 'member' }) })
  )

  const live = LiveEventServiceLive.pipe(Layer.provide(Layer.mergeAll(database, access, LiveEventFanoutNoop)))
  const taskManagement = TasksLive.pipe(Layer.provide(client))
  const subResources = Layer.mergeAll(database, access, live, taskManagement)

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      TaskServiceLive.pipe(Layer.provide(Layer.merge(database, taskManagement))),
      GlobalSearchServiceLive.pipe(Layer.provide(database)),
      TaskThreadServiceLive.pipe(Layer.provide(subResources)),
      TaskLinkServiceLive.pipe(Layer.provide(subResources))
    )
  )

  const run = <A, E>(
    effect: Effect.Effect<A, E, Db | TaskService | TaskThreadService | TaskLinkService | GlobalSearchService>
  ) => Effect.promise(() => runtime.runPromise(effect))

  const seed = Effect.gen(function* () {
    const db = yield* Db
    const now = toDate(wallClockMillis())

    yield* db.insert(organizations).values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
    yield* seedTeam(db, { workspaceId, teamId, key: 'TSV' })
    yield* seedTask(db, {
      id: `${id}-started`,
      workspaceId,
      teamId,
      key: 'TSV',
      number: 1,
      title: 'Fix login',
      acceptanceCriteria: ['SSO users can log in'],
      promise: 'Every SSO user can log in.',
      outOfScope: ['SAML'],
      plannedPaths: ['apps/api/src/auth/auth.ts', 'packages/core/src/task.ts'],
      labels: ['bug'],
      state: 'In Progress',
      createdAt: toDate(now.getTime() + 2)
    })
    yield* seedTask(db, {
      id: `${id}-backlog`,
      workspaceId,
      teamId,
      key: 'TSV',
      number: 2,
      title: 'Add SSO to the admin app',
      description: 'Add SSO to the admin app',
      createdAt: toDate(now.getTime() + 1)
    })
    yield* seedTask(db, {
      id: `${id}-done`,
      workspaceId,
      teamId,
      key: 'TSV',
      number: 3,
      title: 'Write the login migration',
      state: 'Done',
      createdAt: now
    })
  })

  it.effect("reads a Team's Tasks with their Team key and state, most recently changed first, a page at a time", () =>
    Effect.gen(function* () {
      yield* run(seed)

      const first = yield* run(Effect.flatMap(TaskService, service => service.list(teamId, { limit: 2 })))

      expect(first.items.map(task => task.id)).toEqual([`${id}-started`, `${id}-backlog`])
      expect(first.items[0]).toMatchObject({
        taskKey: 'TSV-1',
        teamId,
        number: 1,
        state: { id: `${teamId}:In Progress`, name: 'In Progress', category: 'started' },
        priority: 'none',
        origin: { kind: 'manual' },
        labels: ['bug'],
        acceptanceCriteria: ['SSO users can log in'],
        promise: 'Every SSO user can log in.',
        outOfScope: ['SAML'],
        plannedPaths: ['apps/api/src/auth/auth.ts', 'packages/core/src/task.ts']
      })
      expect(first.items[1]?.plannedPaths).toBeUndefined()
      expect(first.items[1]).not.toHaveProperty('promise')
      expect(first.items[1]).not.toHaveProperty('outOfScope')
      expect(first.items[1]).toMatchObject({ taskKey: 'TSV-2', state: { name: 'Backlog', category: 'backlog' } })

      const second = yield* run(
        Effect.flatMap(TaskService, service => service.list(teamId, { limit: 2, cursor: first.nextCursor ?? '' }))
      )

      expect(second.items.map(task => task.id)).toEqual([`${id}-done`])
      expect(second.nextCursor).toBeUndefined()
    })
  )

  it.effect('pages through Tasks changed within the same millisecond without skipping one', () =>
    Effect.gen(function* () {
      yield* run(
        Effect.gen(function* () {
          const db = yield* Db

          for (const [number, suffix] of [
            [4, 'a'],
            [5, 'b']
          ] as const) {
            yield* seedTask(db, {
              id: `${id}-same-ms-${suffix}`,
              workspaceId,
              teamId,
              key: 'TSV',
              number,
              title: `Same millisecond ${suffix}`
            })
          }

          yield* db
            .update(tasks)
            .set({ updatedAt: sql`timestamp '2999-01-01 00:00:00.123100'` })
            .where(eq(tasks.id, `${id}-same-ms-a`))
          yield* db
            .update(tasks)
            .set({ updatedAt: sql`timestamp '2999-01-01 00:00:00.123900'` })
            .where(eq(tasks.id, `${id}-same-ms-b`))
        })
      )

      const first = yield* run(Effect.flatMap(TaskService, service => service.list(teamId, { limit: 1 })))

      const second = yield* run(
        Effect.flatMap(TaskService, service => service.list(teamId, { limit: 1, cursor: first.nextCursor ?? '' }))
      )

      expect([...first.items, ...second.items].map(task => task.id).sort()).toEqual([
        `${id}-same-ms-a`,
        `${id}-same-ms-b`
      ])
    })
  )

  it.effect('reads one Task, and refuses one that does not exist', () =>
    Effect.gen(function* () {
      const task = yield* run(Effect.flatMap(TaskService, service => service.get(`${id}-done`)))

      expect(task).toMatchObject({ taskKey: 'TSV-3', state: { name: 'Done', category: 'completed' } })
      expect(
        Exit.isFailure(yield* Effect.exit(run(Effect.flatMap(TaskService, service => service.get(`${id}-missing`)))))
      ).toBe(true)
    })
  )

  it.effect("narrows a Team's Tasks to those whose title contains a name or whose key is it, ignoring case", () =>
    Effect.gen(function* () {
      const named = (text: string) =>
        run(Effect.flatMap(TaskService, service => service.list(teamId, { named: text }))).pipe(
          Effect.map(page => page.items.map(task => task.id))
        )

      expect(yield* named('LOGIN')).toEqual([`${id}-started`, `${id}-done`])
      expect(yield* named('tsv-2')).toEqual([`${id}-backlog`])
      expect(yield* named('100%')).toEqual([])
    })
  )

  it.effect("narrows a Team's Tasks to those whose title, description, a key or a Label contains a text", () =>
    Effect.gen(function* () {
      const containing = (text: string) =>
        run(Effect.flatMap(TaskService, service => service.list(teamId, { containing: text }))).pipe(
          Effect.map(page => page.items.map(task => task.id))
        )

      expect(yield* containing('sv-3')).toEqual([`${id}-done`])
      expect(yield* containing('BU')).toEqual([`${id}-started`])
      expect(yield* containing('admin')).toEqual([`${id}-backlog`])
      expect(yield* containing('migration')).toEqual([`${id}-done`])
      expect(yield* containing('_')).toEqual([])
    })
  )

  it.effect('finds a Task by the name of a Label it has', () =>
    Effect.gen(function* () {
      const found = yield* run(
        Effect.flatMap(GlobalSearchService, service =>
          service.search({ workspaceId, teamId, query: 'BUG', includeRunners: false })
        )
      )

      expect(found.items.map(item => item.id)).toEqual([`${id}-started`])
    })
  )

  it.effect('keeps a comment and a link on a Task in no repository, published to its Team', () =>
    Effect.gen(function* () {
      const taskId = `${id}-repositoryless`

      yield* run(
        Effect.flatMap(Db, db =>
          seedTask(db, { id: taskId, workspaceId, teamId, key: 'TSV', number: 6, title: 'Outside any repository' })
        )
      )

      const comment = yield* run(
        Effect.flatMap(TaskThreadService, service =>
          service.create(actor, taskId, { kind: 'note', content: 'Started looking' })
        )
      )

      const link = yield* run(
        Effect.flatMap(TaskLinkService, service =>
          service.create(actor, taskId, { kind: 'reference', url: 'https://example.com/spec' })
        )
      )

      expect(comment).toMatchObject({ taskId, workspaceId, content: 'Started looking' })
      expect(link.link).toMatchObject({ taskId, workspaceId, url: 'https://example.com/spec' })
      expect(yield* run(Effect.flatMap(TaskService, service => service.get(taskId)))).not.toHaveProperty(
        'repoBindingId'
      )

      const stored = yield* run(
        Effect.gen(function* () {
          const db = yield* Db

          return {
            entries: yield* db.select().from(taskThreadEntries).where(eq(taskThreadEntries.taskId, taskId)),
            links: yield* db.select().from(taskLinks).where(eq(taskLinks.taskId, taskId)),
            events: yield* db.select().from(liveEvents).where(eq(liveEvents.taskId, taskId))
          }
        })
      )

      expect(stored.entries.map(entry => entry.kind).sort()).toEqual(['link', 'note'])
      expect(stored.links).toHaveLength(1)
      expect(stored.events.map(event => event.teamId)).toEqual([teamId, teamId])
    })
  )
})
