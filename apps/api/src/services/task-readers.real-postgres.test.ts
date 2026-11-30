import { beforeAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  labels,
  organizations,
  repoBindings,
  taskKeys,
  taskLabels,
  taskRelations,
  tasks
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTask, seedTeam, type SeedState } from '@kitman/db/test-tasks'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { Db, DbLive } from '../infra/db'
import { GlobalSearchService, GlobalSearchServiceLive } from './global-search.service'
import { TeamService, TeamServiceLive } from './team-context.service'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `task-readers-${process.pid}-${wallClockMillis()}-${createId()}`

const workspaceId = `${id}-workspace`

const teamId = `${id}-team`

const taskId = (number: number) => `${id}-task-${number}`

contract('Task readers against Postgres', () => {
  const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })
  const database = DbLive.pipe(Layer.provideMerge(client))

  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      database,
      GlobalSearchServiceLive.pipe(Layer.provide(database)),
      TeamServiceLive.pipe(Layer.provide(database))
    )
  )

  const run = <A, E>(effect: Effect.Effect<A, E, Db | GlobalSearchService | TeamService>) =>
    Effect.promise(() => runtime.runPromise(effect))

  beforeAll(() =>
    runtime.runPromise(
      Effect.gen(function* () {
        const db = yield* Db
        const now = toDate(wallClockMillis())

        yield* db
          .insert(organizations)
          .values({ id: workspaceId, name: workspaceId, slug: workspaceId, createdAt: now })
        yield* seedTeam(db, { workspaceId, teamId, key: 'RDR' })

        const seeds: readonly (readonly [number, string, SeedState, boolean])[] = [
          [1, 'Rotate the secrets', 'Backlog', true],
          [2, 'Ship the API', 'In Progress', true],
          [3, 'Retire the old importer', 'Done', true],
          [4, 'Dropped idea', 'Canceled', true],
          [5, 'Same as the API', 'Duplicate', true],
          [6, 'Plan the offsite', 'Backlog', false],
          [7, 'Fix the build', 'Backlog', true],
          [8, 'Land the fix', 'In Progress', true]
        ]

        for (const [number, title, state, inTeam] of seeds) {
          yield* seedTask(db, {
            id: taskId(number),
            workspaceId,
            teamId,
            key: 'RDR',
            number,
            title,
            state,
            ...(inTeam ? { teamId } : undefined)
          })
        }

        yield* db.insert(taskKeys).values({ workspaceId, key: 'ENG-77', taskId: taskId(3), current: false })
        yield* db
          .update(tasks)
          .set({ description: 'Mind the quarterly budget' })
          .where(eq(tasks.id, taskId(6)))
        yield* db
          .insert(labels)
          .values({ id: `${id}-label`, workspaceId, name: 'Hotfix', color: '#000000', createdAt: now, updatedAt: now })
        yield* db.insert(taskLabels).values({ taskId: taskId(4), labelId: `${id}-label` })
        yield* db.insert(taskRelations).values(
          (
            [
              [1, 2],
              [7, 8],
              [7, 2]
            ] as const
          ).map(([blocked, blocker], index): typeof taskRelations.$inferInsert => ({
            id: `${id}-relation-${index}`,
            workspaceId,
            kind: index === 2 ? 'related' : 'blocks',
            taskId: taskId(blocker),
            relatedTaskId: taskId(blocked),
            createdByActorType: 'system',
            createdByActorId: 'test',
            createdAt: now
          }))
        )
        yield* db.insert(repoBindings).values({
          id: `${id}-repo`,
          workspaceId,
          teamId,
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          name: 'readers',
          defaultTargetBranch: 'main'
        })
        yield* db.insert(changeRequests).values({
          id: `${id}-landed`,
          workspaceId,
          teamId,
          repoBindingId: `${id}-repo`,
          provider: 'github',
          host: 'github.com',
          owner: 'kitman',
          repositoryName: 'readers',
          providerRepositoryId: '1',
          url: 'https://github.com/kitman/readers/pull/1',
          externalId: '1',
          title: 'Land the fix',
          sourceBranch: 'rdr-8',
          targetBranch: 'main',
          status: 'merged',
          lastObservedAt: now,
          createdByActorType: 'agent',
          createdByActorId: 'test'
        })
        yield* db.insert(changeRequestTasks).values({
          changeRequestId: `${id}-landed`,
          taskId: taskId(8),
          workspaceId,
          linkedByActorType: 'agent',
          linkedByActorId: 'test'
        })
      })
    )
  )

  const search = (query: string) =>
    run(
      Effect.flatMap(GlobalSearchService, service =>
        service.search({ workspaceId, teamId, query, includeRunners: false })
      )
    ).pipe(Effect.map(page => page.items.filter(item => item.kind === 'task')))

  it.effect.each([
    { query: 'rdr-2', found: 2, by: 'its key in any case' },
    { query: 'ENG-77', found: 3, by: 'a key it had before' },
    { query: 'secrets', found: 1, by: 'its title' },
    { query: 'RDR-6', found: 6, by: 'its key' },
    { query: 'quarterly', found: 6, by: 'its description' },
    { query: 'hotfi', found: 4, by: 'a label name' }
  ])('finds a Task by $by', ({ query, found }) =>
    Effect.gen(function* () {
      const [first] = yield* search(query)

      expect(first).toMatchObject({
        id: taskId(found),
        subtitle: expect.stringMatching(new RegExp(`^RDR-${found} / `)),
        task: {
          key: `RDR-${found}`,
          state: { name: expect.any(String), category: expect.any(String), color: expect.any(String) }
        }
      })
    })
  )

  it.effect('finds a Team for a scope check without counting its Tasks', () =>
    Effect.gen(function* () {
      const team = yield* run(Effect.flatMap(TeamService, service => service.get(teamId, workspaceId)))

      expect(team).toMatchObject({ id: teamId, workspaceId })
      expect(team).not.toHaveProperty('openTaskCount')
    })
  )
})
