import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import {
  InboxQueries,
  type MilestoneSource,
  Notifications,
  TaskCommands,
  TaskProgress,
  TaskQueries,
  TeamCommands
} from './application'
import { UserId, type Actor, type Task, type TaskMilestone } from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `progress-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A Workspace with Ada and Bob in it, and a Team with the default workflow. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const ada = UserId.make(`${workspaceId}-ada`)
    const bob = UserId.make(`${workspaceId}-bob`)

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    for (const userId of [ada, bob]) {
      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
        VALUES (${userId}, ${userId}, ${`${userId}@example.com`}, true, now(), now())`
      yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
        VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, 'member', now())`
    }

    const as = (userId: UserId): Actor => ({ type: 'human', id: userId })
    const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })
    const stateNamed = (state: string) => team.states.find(candidate => candidate.name === state)?.id

    const create = (fields: { readonly title: string; readonly assigneeId?: UserId } = { title: 'Ship it' }) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({ workspaceId, teamId: team.id, origin: { kind: 'manual' }, actor: as(ada), ...fields })
      )

    const stateOf = (task: Task) =>
      Effect.flatMap(TaskQueries, queries =>
        Effect.map(queries.get({ workspaceId, ref: task.id }), found => found.state.name)
      )

    const moves = (task: Task) =>
      Effect.flatMap(TaskQueries, queries =>
        Effect.map(queries.history({ workspaceId, taskId: task.id }), history =>
          history.items.flatMap(({ change, cause }) =>
            change.event === 'TaskStateChanged'
              ? [{ to: team.states.find(state => state.id === change.toStateId)?.name, cause }]
              : []
          )
        )
      )

    const apply = (task: Task, milestone: TaskMilestone, source: MilestoneSource = { kind: 'run', id: 'run-1' }) =>
      Effect.flatMap(TaskProgress, progress => progress.applyMilestone({ taskId: task.id, milestone, source }))

    return { workspaceId, ada, bob, as, team, stateNamed, create, stateOf, moves, apply }
  })

contract('TaskProgress through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect(
      'moves a Task to the state its Team maps each milestone to, with its Run or ChangeRequest as the cause',
      () =>
        Effect.gen(function* () {
          const { create, apply, stateOf, moves } = yield* workspace('Mapped')
          const task = yield* create()
          const changeRequest = { kind: 'change_request' as const, id: 'cr-1' }

          expect(yield* apply(task, 'started')).toBe(true)
          expect(yield* stateOf(task)).toBe('In Progress')
          expect(yield* apply(task, 'completed')).toBe(true)
          expect(yield* stateOf(task)).toBe('In Review')
          yield* apply(task, 'change_request_opened', changeRequest)
          expect(yield* apply(task, 'merged', changeRequest)).toBe(true)
          expect(yield* stateOf(task)).toBe('Done')

          expect(yield* moves(task)).toEqual([
            { to: 'In Progress', cause: { kind: 'run', runId: 'run-1', milestone: 'started' } },
            { to: 'In Review', cause: { kind: 'run', runId: 'run-1', milestone: 'completed' } },
            { to: 'Done', cause: { kind: 'change_request', changeRequestId: 'cr-1', milestone: 'merged' } }
          ])
        })
    )

    it.effect('moves a Task once per Release that ships it, naming the Release in its history', () =>
      Effect.gen(function* () {
        const { workspaceId, team, as, ada, create, apply, stateOf, moves } = yield* workspace('Released')
        const task = yield* create()
        const release = { kind: 'release' as const, id: 'release-1' }

        yield* apply(task, 'merged', { kind: 'change_request', id: 'cr-1' })
        expect(yield* apply(task, 'released', release)).toBe(false)

        const shipped = yield* (yield* TeamCommands).addState({
          workspaceId,
          teamId: team.id,
          actor: as(ada),
          name: 'Released',
          category: 'completed',
          color: '#6366f1'
        })

        const releasedState = shipped.states.find(state => state.name === 'Released')?.id

        if (releasedState === undefined) return yield* Effect.die('no Released state')

        yield* (yield* TeamCommands).setMilestoneMapping({
          workspaceId,
          teamId: team.id,
          actor: as(ada),
          milestoneMapping: { ...team.milestoneMapping, released: releasedState }
        })

        const later = { ...release, id: 'release-2' }

        expect(yield* apply(task, 'released', later)).toBe(true)
        expect(yield* apply(task, 'released', later)).toBe(false)
        expect(yield* stateOf(task)).toBe('Released')
        expect((yield* moves(task)).at(-1)?.cause).toEqual({
          kind: 'release',
          releaseId: 'release-2',
          milestone: 'released'
        })
      })
    )

    it.effect('moves a Task for a failed Run only once the Team maps failing', () =>
      Effect.gen(function* () {
        const { workspaceId, team, as, ada, stateNamed, create, apply, stateOf, moves } = yield* workspace('Failing')
        const unmapped = yield* create()

        expect(yield* apply(unmapped, 'failed')).toBe(false)
        expect(yield* moves(unmapped)).toEqual([])

        const todo = stateNamed('Todo')

        if (todo === undefined) return yield* Effect.die('no Todo state')

        yield* (yield* TeamCommands).setMilestoneMapping({
          workspaceId,
          teamId: team.id,
          actor: as(ada),
          milestoneMapping: { ...team.milestoneMapping, failed: todo }
        })

        const mapped = yield* create()

        expect(yield* apply(mapped, 'failed', { kind: 'run', id: 'run-2' })).toBe(true)
        expect(yield* stateOf(mapped)).toBe('Todo')
      })
    )

    it.effect('applies a milestone once per Task, source and milestone', () =>
      Effect.gen(function* () {
        const { workspaceId, as, ada, stateNamed, create, apply, moves } = yield* workspace('Once')
        const task = yield* create()

        yield* apply(task, 'started')
        const backlog = stateNamed('Backlog')

        if (backlog === undefined) return yield* Effect.die('no Backlog state')
        yield* (yield* TaskCommands).changeState({ workspaceId, taskId: task.id, stateId: backlog, actor: as(ada) })

        expect(yield* apply(task, 'started')).toBe(false)
        expect((yield* moves(task)).map(move => move.to)).toEqual(['In Progress', 'Backlog'])
        expect(yield* apply(task, 'started', { kind: 'run', id: 'run-2' })).toBe(true)
      })
    )

    it.effect.each(['Done', 'Canceled', 'Duplicate'])('never moves a Task back out of %s', state =>
      Effect.gen(function* () {
        const { workspaceId, as, ada, stateNamed, create, apply, stateOf } = yield* workspace(`Settled-${state}`)
        const task = yield* create()
        const settled = stateNamed(state)

        if (settled === undefined) return yield* Effect.die(`no ${state} state`)
        yield* (yield* TaskCommands).changeState({ workspaceId, taskId: task.id, stateId: settled, actor: as(ada) })

        expect(yield* apply(task, 'started')).toBe(false)
        expect(yield* stateOf(task)).toBe(state)
      })
    )

    it.effect("moves a reverted Task from Done back to its Team's first started state, with its Run as the cause", () =>
      Effect.gen(function* () {
        const { workspaceId, as, ada, stateNamed, create, stateOf, moves } = yield* workspace('Reopened')
        const task = yield* create()
        const done = stateNamed('Done')

        if (done === undefined) return yield* Effect.die('no Done state')
        yield* (yield* TaskCommands).changeState({ workspaceId, taskId: task.id, stateId: done, actor: as(ada) })

        const reopen = Effect.flatMap(TaskProgress, progress => progress.reopen({ taskId: task.id, runId: 'run-9' }))

        expect((yield* reopen)?.name).toBe('In Progress')
        expect(yield* stateOf(task)).toBe('In Progress')
        expect((yield* moves(task)).at(-1)).toEqual({ to: 'In Progress', cause: { kind: 'run', runId: 'run-9' } })
        expect(yield* reopen).toBeUndefined()
      })
    )

    it.effect("tells a Task's subscribers about its Run and ChangeRequest, but not the person who acted", () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, as, create } = yield* workspace('News')
        const task = yield* create({ title: 'Watched', assigneeId: bob })
        const notifications = yield* Notifications

        yield* notifications.aboutTask({
          taskId: task.id,
          kind: 'run_progress',
          cause: 'run-1:started',
          payload: { loopTitle: 'Build', cause: 'started' },
          actor: as(ada)
        })
        yield* notifications.aboutTask({
          taskId: task.id,
          kind: 'change_request_update',
          cause: 'cr-1:merged',
          payload: { cause: 'merged' },
          actor: as(bob)
        })

        const kinds = (userId: UserId) =>
          Effect.flatMap(InboxQueries, queries =>
            Effect.map(queries.items({ workspaceId, userId, filter: 'inbox' }), items =>
              items
                .flatMap(item => item.notifications.map(notification => notification.kind))
                .filter(kind => kind !== 'assigned')
            )
          )

        expect(yield* kinds(bob)).toEqual(['run_progress'])
        expect(yield* kinds(ada)).toEqual(['change_request_update'])
      })
    )
  })
})
