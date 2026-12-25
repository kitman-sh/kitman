import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { createId } from '@kitman/core'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TeamReader } from '@kitman/db/team-reader'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import { TestClock } from 'effect/testing'
import { TaskCommands, TaskKeys, TaskQueries, TeamCommands } from './application'
import {
  MemberNotInWorkspace,
  RepositoryNotFound,
  presetQuery,
  StateNotInTeam,
  TaskChanged,
  type TaskId,
  TaskNotFound,
  TaskScopeMissing,
  TeamId,
  TeamKey,
  TeamNotFound,
  UserId,
  WorkflowStateId,
  type Actor,
  type StateCategory,
  type Team
} from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `tasks-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A Workspace with Ada and Bob in it and a first Team, Acme, that only Ada joined. */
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

    const actor: Actor = { type: 'human', id: ada }

    const first = yield* (yield* TeamCommands).createFirstTeam({
      workspaceId,
      name,
      member: ada,
      actor
    })

    return { workspaceId, ada, bob, actor, first }
  })

const stateIn = (team: Team, category: StateCategory) => {
  const state = team.states.find(candidate => candidate.category === category)

  if (state === undefined) throw new Error(`${team.key} has no ${category} state`)

  return state.id
}

contract('Tasks through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('numbers concurrent Tasks one after another in their Team', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Concurrent')
        const commands = yield* TaskCommands

        const made = yield* Effect.forEach(
          Array.from({ length: 8 }, (_, index) => `Task ${index}`),
          title =>
            commands.create({
              workspaceId,
              teamId: first.id,
              title,
              origin: { kind: 'manual' },
              actor
            }),
          { concurrency: 'unbounded' }
        )

        expect(made.map(task => task.number).toSorted((left, right) => left - right)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
        expect(new Set(made.map(task => task.key)).size).toBe(8)
      })
    )

    it.effect('refuses a Team it does not know or another Workspace has, and leaves that Team its numbers', () =>
      Effect.gen(function* () {
        const { workspaceId, actor } = yield* workspace('Elsewhere')
        const other = yield* workspace('Other')
        const commands = yield* TaskCommands

        const create = (teamId: TeamId) =>
          Effect.flip(commands.create({ workspaceId, teamId, title: 'Lost', origin: { kind: 'manual' }, actor }))

        expect(yield* create(TeamId.make(`${workspaceId}-nowhere`))).toBeInstanceOf(TeamNotFound)
        expect(yield* create(other.first.id)).toBeInstanceOf(TeamNotFound)

        const theirs = yield* commands.create({
          workspaceId: other.workspaceId,
          teamId: other.first.id,
          title: 'First',
          origin: { kind: 'manual' },
          actor: other.actor
        })

        expect(theirs.number).toBe(1)
      })
    )

    it.effect('numbers a Task under the key its Team has once the number is taken, not the key it had before', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, actor, first } = yield* workspace('Racing')
        const locked = yield* Deferred.make<number>()
        const release = yield* Deferred.make<void>()

        const rekeying = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const [{ pid } = { pid: 0 }] = yield* sql<{ readonly pid: number }>`SELECT pg_backend_pid() AS pid`

              yield* sql`UPDATE task_teams SET key = 'RCX' WHERE team_id = ${first.id}`
              yield* Deferred.succeed(locked, pid)
              yield* Deferred.await(release)
            })
          )
          .pipe(Effect.forkChild)

        const holderPid = yield* Deferred.await(locked)

        const creating = yield* (yield* TaskCommands)
          .create({ workspaceId, teamId: first.id, title: 'Racing', origin: { kind: 'manual' }, actor })
          .pipe(Effect.forkChild)

        const waiting = sql<{ readonly waiting: number }>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE ${holderPid}::int = ANY(pg_blocking_pids(pid))`

        while ((yield* waiting)[0]?.waiting === 0) yield* Effect.yieldNow

        yield* Deferred.succeed(release, undefined)
        yield* Fiber.join(rekeying)

        expect((yield* Fiber.join(creating)).key).toBe('RCX-1')
      })
    )

    it.effect("lands a Task in its Team's default state, and records who made it and why", () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, ada, actor, first } = yield* workspace('History')

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: first.id,
          title: 'Write the history',
          acceptanceCriteria: ['It is written'],
          origin: { kind: 'launch', runId: 'run-1' },
          actor
        })

        expect(task).toMatchObject({
          key: 'HIS-1',
          stateCategory: 'backlog',
          priority: 'none',
          creator: actor
        })
        expect(task.repoBindingId).toBeUndefined()
        expect(
          yield* sql<{
            readonly event: string
            readonly actor: string
            readonly cause: unknown
          }>`
            SELECT event, actor_id AS actor, cause_json AS cause FROM task_history WHERE task_id = ${task.id}`
        ).toEqual([
          {
            event: 'TaskCreated',
            actor: ada,
            cause: { kind: 'person', userId: ada }
          }
        ])
      })
    )

    it.effect("refuses a state outside the Task's Team", () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Refused')

        const refused = yield* Effect.flip(
          (yield* TaskCommands).create({
            workspaceId,
            teamId: first.id,
            title: 'Somewhere else',
            stateId: WorkflowStateId.make('not-a-state'),
            origin: { kind: 'manual' },
            actor
          })
        )

        expect(refused).toEqual(new StateNotInTeam({ stateId: 'not-a-state', teamId: first.id }))
      })
    )

    it.effect('re-keys every Task in a Team when its key changes, and resolves the old keys too', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Rekey')
        const commands = yield* TaskCommands
        const keys = yield* TaskKeys

        const task = yield* commands.create({
          workspaceId,
          teamId: first.id,
          title: 'Keep me',
          origin: { kind: 'manual' },
          actor
        })

        yield* (yield* TeamCommands).update({
          teamId: first.id,
          workspaceId,
          key: TeamKey.make('PLT'),
          actor
        })

        expect(yield* keys.resolve(workspaceId, 'PLT-1')).toEqual({
          taskId: task.id,
          key: 'PLT-1'
        })
        expect(yield* keys.resolve(workspaceId, 'rek-1')).toEqual({
          taskId: task.id,
          key: 'PLT-1'
        })
        expect(yield* Effect.flip(keys.resolve(workspaceId, 'PLT-2'))).toBeInstanceOf(TaskNotFound)
        expect(yield* Effect.flip(keys.resolve(`${workspaceId}-elsewhere`, 'PLT-1'))).toBeInstanceOf(TaskNotFound)
      })
    )

    it.effect(
      'chooses the requested Team, else the last Team the person made a Task in, else the first they joined, else the first Team',
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, bob, actor, first } = yield* workspace('Choice')
          const commands = yield* TaskCommands
          const teams = yield* TeamCommands

          const second = yield* teams.create({
            workspaceId,
            name: 'Second',
            creator: ada,
            actor
          })

          const third = yield* teams.create({
            workspaceId,
            name: 'Third',
            creator: bob,
            actor
          })

          expect(
            yield* commands.chooseTeam({
              workspaceId,
              requested: third.id,
              person: ada
            })
          ).toBe(third.id)
          expect(yield* commands.chooseTeam({ workspaceId, person: ada })).toBe(first.id)

          yield* commands.create({
            workspaceId,
            teamId: second.id,
            title: 'Recent',
            origin: { kind: 'manual' },
            actor
          })

          expect(yield* commands.chooseTeam({ workspaceId, person: ada })).toBe(second.id)
          expect(yield* commands.chooseTeam({ workspaceId, person: bob })).toBe(third.id)
          expect(yield* commands.chooseTeam({ workspaceId })).toBe(first.id)
        })
    )

    it.effect('changes a Task through every command, writing one history entry for each', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, ada, bob, actor, first } = yield* workspace('Changes')
        const commands = yield* TaskCommands
        const repoBindingId = `${workspaceId}-web`

        yield* sql`INSERT INTO repo_bindings (id, workspace_id, provider, host, owner, name, default_target_branch) VALUES (${repoBindingId}, ${workspaceId}, 'gitlab', 'gitlab.com', 'acme', ${repoBindingId}, 'main')`

        const created = yield* commands.create({
          workspaceId,
          teamId: first.id,
          title: 'Draft',
          origin: { kind: 'manual' },
          actor
        })

        const other = yield* commands.create({
          workspaceId,
          teamId: first.id,
          title: 'Next',
          origin: { kind: 'manual' },
          actor
        })

        const change = { workspaceId, taskId: created.id, actor }

        const edited = yield* commands.edit({
          ...change,
          title: 'Ship it',
          description: 'All of it',
          expectedRevision: created.revision,
          acceptanceCriteria: ['It ships']
        })

        yield* commands.changeState({
          ...change,
          stateId: stateIn(first, 'started')
        })
        yield* commands.setPriority({ ...change, priority: 'high' })
        yield* commands.assign({ ...change, assigneeId: bob })
        yield* commands.unassign(change)
        yield* commands.setRepository({ ...change, repoBindingId })
        yield* commands.setRepository(change)

        const reordered = yield* commands.reorder({
          ...change,
          afterTaskId: other.id
        })

        expect(edited).toMatchObject({
          title: 'Ship it',
          description: 'All of it',
          acceptanceCriteria: ['It ships']
        })
        expect(reordered).toMatchObject({
          title: 'Ship it',
          stateCategory: 'started',
          priority: 'high'
        })
        expect(reordered.assigneeId).toBeUndefined()
        expect(reordered.repoBindingId).toBeUndefined()
        expect(reordered.sortKey > other.sortKey).toBe(true)
        expect(reordered.revision).toBe(created.revision + 8)

        const history = yield* (yield* TaskQueries).history({
          workspaceId,
          taskId: created.id
        })

        expect(history.items.map(entry => entry.change)).toEqual([
          {
            event: 'TaskCreated',
            title: 'Draft',
            stateId: stateIn(first, 'backlog')
          },
          {
            event: 'TaskEdited',
            title: 'Ship it',
            description: 'All of it',
            acceptanceCriteria: ['It ships']
          },
          {
            event: 'TaskStateChanged',
            fromStateId: stateIn(first, 'backlog'),
            toStateId: stateIn(first, 'started')
          },
          { event: 'TaskPrioritySet', from: 'none', to: 'high' },
          { event: 'TaskAssigned', assigneeId: bob },
          { event: 'TaskUnassigned', previousAssigneeId: bob },
          { event: 'TaskRepositorySet', repoBindingId },
          { event: 'TaskRepositorySet', previousRepoBindingId: repoBindingId },
          { event: 'TaskReordered', sortKey: reordered.sortKey }
        ])
        expect(history.items[2]?.refs).toEqual(
          expect.arrayContaining([
            { id: ada, kind: 'person', name: expect.any(String) },
            { id: stateIn(first, 'backlog'), kind: 'workflow_state', name: 'Backlog' },
            { id: stateIn(first, 'started'), kind: 'workflow_state', name: 'In Progress' }
          ])
        )
        expect(history.items.map(entry => entry.sequence)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
        expect(new Set(history.items.map(entry => entry.actor.id))).toEqual(new Set([ada]))
        expect(history.items[1]?.cause).toEqual({
          kind: 'person',
          userId: ada
        })
      })
    )

    it.effect("keeps a Task's Promise and Out of scope list, and records each edit of them", () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Promises')
        const commands = yield* TaskCommands
        const queries = yield* TaskQueries

        const created = yield* commands.create({
          workspaceId,
          teamId: first.id,
          title: 'Export invoices',
          promise: 'A Team can export its invoices as CSV.',
          outOfScope: ['PDF', 'Invoices before 2025'],
          origin: { kind: 'manual' },
          actor
        })

        const read = queries.get({ workspaceId, ref: created.key })

        expect(yield* read).toMatchObject({
          promise: 'A Team can export its invoices as CSV.',
          outOfScope: ['PDF', 'Invoices before 2025']
        })

        const change = { workspaceId, taskId: created.id, actor }

        yield* commands.edit({ ...change, promise: 'Anyone can export their invoices as CSV.' })
        yield* commands.edit({ ...change, outOfScope: ['PDF'] })
        yield* commands.edit({ ...change, title: 'Export every invoice' })

        expect(yield* read).toMatchObject({
          title: 'Export every invoice',
          promise: 'Anyone can export their invoices as CSV.',
          outOfScope: ['PDF']
        })

        yield* commands.edit({ ...change, promise: '', outOfScope: [] })

        const cleared = yield* read

        expect(cleared).not.toHaveProperty('promise')
        expect(cleared).not.toHaveProperty('outOfScope')

        const history = yield* queries.history({ workspaceId, taskId: created.id })

        expect(history.items.slice(1).map(entry => entry.change)).toEqual([
          { event: 'TaskEdited', promise: 'Anyone can export their invoices as CSV.' },
          { event: 'TaskEdited', outOfScope: ['PDF'] },
          { event: 'TaskEdited', title: 'Export every invoice' },
          { event: 'TaskEdited', promise: '', outOfScope: [] }
        ])
      })
    )

    it.effect('reads a Task made without a Promise or Out of scope list with neither', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Plain')

        const created = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: first.id,
          title: 'Tidy up',
          origin: { kind: 'manual' },
          actor
        })

        const read = yield* (yield* TaskQueries).get({ workspaceId, ref: created.key })

        expect(read).not.toHaveProperty('promise')
        expect(read).not.toHaveProperty('outOfScope')
      })
    )

    describe('a Team whose agents must state a Task’s scope', () => {
      const agent: Actor = { type: 'agent', id: 'agent-1' }

      const requireScope = (team: Team) =>
        Effect.flatMap(
          PgClient.PgClient,
          sql =>
            sql`INSERT INTO team_delivery_settings (team_id, workspace_id, agents_state_scope)
              VALUES (${team.id}, ${team.workspaceId}, true)`
        )

      it.effect('refuses an agent’s Task without a Promise, with the scoping text, and takes the retry', () =>
        Effect.gen(function* () {
          const { workspaceId, ada, first } = yield* workspace('Stated')
          const commands = yield* TaskCommands
          yield* requireScope(first)

          const delegated: Actor = { type: 'agent', id: 'tool-1', onBehalfOf: ada }

          const create = (input: { readonly promise?: string; readonly actor?: Actor }) =>
            commands.create({
              workspaceId,
              teamId: first.id,
              title: 'Export invoices',
              origin: { kind: 'manual' },
              actor: agent,
              ...input
            })

          const refused = yield* Effect.flip(create({}))

          expect(refused).toBeInstanceOf(TaskScopeMissing)
          expect(refused).toMatchObject({ teamId: first.id, missing: ['promise'] })
          expect(refused.message).toContain('`promise` is missing')

          const guide = Schema.is(TaskScopeMissing)(refused) ? refused.guide : ''

          expect(guide).toContain('# Scope a Task')
          expect(guide).toContain('When the Promise is open-ended, list them in `outOfScope`')

          expect(yield* Effect.flip(create({ promise: ' \n' }))).toBeInstanceOf(TaskScopeMissing)
          expect(yield* Effect.flip(create({ actor: delegated }))).toBeInstanceOf(TaskScopeMissing)

          const created = yield* create({ promise: 'A Team can export every invoice as CSV.' })

          expect(created).toMatchObject({ number: 1, promise: 'A Team can export every invoice as CSV.' })
        })
      )

      it.effect('takes a bare Task from a person, an Event, an alert, launch words or a plan ticket', () =>
        Effect.gen(function* () {
          const { workspaceId, actor, first } = yield* workspace('Exempt')
          const commands = yield* TaskCommands
          yield* requireScope(first)

          const bare = { workspaceId, teamId: first.id, title: 'Tidy up' }

          const made = [
            yield* commands.create({ ...bare, origin: { kind: 'manual' }, actor }),
            yield* commands.create({ ...bare, origin: { kind: 'event', eventId: 'event-1' }, actor: agent }),
            yield* commands.create({ ...bare, origin: { kind: 'alert', fingerprint: 'alert-1' }, actor: agent }),
            yield* commands.create({ ...bare, origin: { kind: 'launch', runId: 'run-1' }, actor: agent }),
            yield* commands.create({
              ...bare,
              origin: { kind: 'plan_ticket', runId: 'run-1', ticketKey: 'first' },
              actor: agent
            })
          ]

          expect(made.map(task => task.number)).toEqual([1, 2, 3, 4, 5])
        })
      )

      it.effect('changes nothing for another Team, nor for one that turned the setting off', () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { workspaceId, ada, actor, first } = yield* workspace('Requiring')
          const commands = yield* TaskCommands
          yield* requireScope(first)

          const second = yield* (yield* TeamCommands).create({ workspaceId, name: 'Second', creator: ada, actor })

          const create = (teamId: TeamId) =>
            commands.create({ workspaceId, teamId, title: 'Tidy up', origin: { kind: 'manual' }, actor: agent })

          expect((yield* create(second.id)).number).toBe(1)
          expect(yield* Effect.flip(create(first.id))).toBeInstanceOf(TaskScopeMissing)

          yield* sql`UPDATE team_delivery_settings SET agents_state_scope = false WHERE team_id = ${first.id}`

          expect((yield* create(first.id)).number).toBe(1)
        })
      )
    })

    it.effect('stamps when a Task started, completed or was canceled, and clears the end it left', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Lifecycle')
        const commands = yield* TaskCommands

        const task = yield* commands.create({
          workspaceId,
          teamId: first.id,
          title: 'Go',
          origin: { kind: 'manual' },
          actor
        })

        const change = { workspaceId, taskId: task.id, actor }

        const started = yield* commands.changeState({
          ...change,
          stateId: stateIn(first, 'started')
        })

        const completed = yield* commands.changeState({
          ...change,
          stateId: stateIn(first, 'completed')
        })

        const canceled = yield* commands.changeState({
          ...change,
          stateId: stateIn(first, 'canceled')
        })

        const reopened = yield* commands.changeState({
          ...change,
          stateId: stateIn(first, 'unstarted')
        })

        expect(task.startedAt).toBeUndefined()
        expect(started.startedAt).toBeInstanceOf(Date)
        expect(completed.completedAt).toBeInstanceOf(Date)
        expect([canceled.completedAt, canceled.canceledAt]).toEqual([undefined, expect.any(Date)])
        expect([reopened.startedAt, reopened.completedAt, reopened.canceledAt]).toEqual([
          started.startedAt,
          undefined,
          undefined
        ])
      })
    )

    it.effect('keeps since across a move between two started states, and takes the time of a move to Done', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Since')
        const commands = yield* TaskCommands
        const queries = yield* TaskQueries

        const { id: taskId } = yield* commands.create({
          workspaceId,
          teamId: first.id,
          title: 'Go',
          origin: { kind: 'manual' },
          actor
        })

        const [progress, review] = first.states.filter(state => state.category === 'started')
        const states = [progress?.id, review?.id, stateIn(first, 'completed')]
        const shown = []

        for (const stateId of states) {
          yield* TestClock.adjust('1 hour')
          yield* commands.changeState({ workspaceId, taskId, actor, stateId: stateId ?? WorkflowStateId.make('none') })
          shown.push((yield* queries.get({ workspaceId, ref: taskId })).projectedStatus)
        }

        const moves = (yield* queries.history({ workspaceId, taskId })).items
          .filter(entry => entry.change.event === 'TaskStateChanged')
          .map(entry => entry.occurredAt)
          .toSorted()

        expect(new Set(moves).size).toBe(3)
        expect(shown.map(({ kind, word, since }) => ({ kind, word, since }))).toEqual([
          { kind: 'started', word: progress?.name, since: moves[0] },
          { kind: 'started', word: review?.name, since: moves[0] },
          { kind: 'completed', word: 'Done', since: moves[2] }
        ])
      })
    )

    it.effect(
      'refuses a state outside the Team, a stale description, someone outside the Workspace and an unknown Repository',
      () =>
        Effect.gen(function* () {
          const { workspaceId, actor, first } = yield* workspace('Refusals')
          const commands = yield* TaskCommands

          const task = yield* commands.create({
            workspaceId,
            teamId: first.id,
            title: 'Hold',
            origin: { kind: 'manual' },
            actor
          })

          const change = { workspaceId, taskId: task.id, actor }

          yield* commands.edit({
            ...change,
            description: 'First',
            expectedRevision: task.revision
          })

          expect(
            yield* Effect.flip(
              commands.changeState({
                ...change,
                stateId: WorkflowStateId.make('elsewhere')
              })
            )
          ).toEqual(new StateNotInTeam({ stateId: 'elsewhere', teamId: first.id }))
          expect(
            yield* Effect.flip(
              commands.edit({
                ...change,
                description: 'Second',
                expectedRevision: task.revision
              })
            )
          ).toEqual(new TaskChanged({ taskId: task.id, revision: task.revision + 1 }))
          expect(
            yield* Effect.flip(
              commands.assign({
                ...change,
                assigneeId: UserId.make('stranger')
              })
            )
          ).toBeInstanceOf(MemberNotInWorkspace)
          expect(
            yield* Effect.flip(
              commands.create({
                workspaceId,
                teamId: first.id,
                title: 'Handed to a stranger',
                assigneeId: UserId.make('stranger'),
                origin: { kind: 'manual' },
                actor
              })
            )
          ).toBeInstanceOf(MemberNotInWorkspace)
          expect(yield* Effect.flip(commands.setRepository({ ...change, repoBindingId: 'nowhere' }))).toBeInstanceOf(
            RepositoryNotFound
          )
          expect(
            yield* Effect.flip(
              commands.setPriority({
                ...change,
                workspaceId: `${workspaceId}-elsewhere`,
                priority: 'low'
              })
            )
          ).toBeInstanceOf(TaskNotFound)
        })
    )

    it.effect("lists a Team's Tasks by state in category order, a page at a time, for each tab", () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Listing')
        const commands = yield* TaskCommands
        const queries = yield* TaskQueries

        const make = (title: string, category: StateCategory) =>
          commands.create({
            workspaceId,
            teamId: first.id,
            title,
            stateId: stateIn(first, category),
            origin: { kind: 'manual' },
            actor
          })

        yield* make('Done', 'completed')
        yield* make('Doing', 'started')
        yield* make('Later', 'backlog')
        yield* make('Next', 'unstarted')
        yield* make('Sort', 'triage')
        const soon = yield* make('Soon', 'unstarted')

        yield* commands.reorder({
          workspaceId,
          taskId: soon.id,
          actor,
          beforeTaskId: (yield* queries.get({
            workspaceId,
            ref: `${first.key}-4`
          })).id
        })

        const titles = (tab: 'active' | 'backlog' | 'all') =>
          Effect.map(queries.list({ workspaceId, teamId: first.id, query: presetQuery(tab) }), list =>
            list.items.map(task => task.title)
          )

        expect(yield* titles('active')).toEqual(['Soon', 'Next', 'Doing'])
        expect(yield* titles('backlog')).toEqual(['Later'])
        expect(yield* titles('all')).toEqual(['Later', 'Soon', 'Next', 'Doing', 'Done'])

        const firstPage = yield* queries.list({
          workspaceId,
          teamId: first.id,
          query: presetQuery('all'),
          limit: 2
        })

        const secondPage = yield* queries.list({
          workspaceId,
          teamId: first.id,
          query: presetQuery('all'),
          limit: 2,
          ...(firstPage.nextCursor === undefined ? undefined : { cursor: firstPage.nextCursor })
        })

        expect(firstPage.items.map(task => task.title)).toEqual(['Later', 'Soon'])
        expect(secondPage.items.map(task => task.title)).toEqual(['Next', 'Doing'])
        expect(secondPage.nextCursor).toBeDefined()
        expect(firstPage.states.map(state => state.category)).not.toContain('triage')
      })
    )

    it.effect(
      'offers a picker the Tasks any key of which starts with the text, or whose title has it, in its Workspace only',
      () =>
        Effect.gen(function* () {
          const mine = yield* workspace('Picker')
          const theirs = yield* workspace('Picked')
          const commands = yield* TaskCommands

          const make = (found: typeof mine, title: string) =>
            commands.create({
              workspaceId: found.workspaceId,
              teamId: found.first.id,
              title,
              origin: { kind: 'manual' },
              actor: found.actor
            })

          const renamed = yield* make(mine, 'Renamed')
          const titled = yield* make(mine, 'Pick a colour')

          yield* make(theirs, 'Elsewhere')

          yield* (yield* TeamCommands).update({
            teamId: mine.first.id,
            workspaceId: mine.workspaceId,
            key: TeamKey.make('NEW'),
            actor: mine.actor
          })

          const titles = (query: string) =>
            Effect.map(
              Effect.flatMap(TaskQueries, queries => queries.search({ workspaceId: mine.workspaceId, query })),
              found => found.items.map(item => item.title).toSorted()
            )

          // Both Workspaces' Teams started as PIC; this Workspace's Tasks still answer to that former key, theirs don't.
          expect([mine.first.key, theirs.first.key]).toEqual(['PIC', 'PIC'])
          expect(yield* titles('pic-')).toEqual([titled.title, renamed.title].toSorted())
          expect(yield* titles('NEW-1')).toEqual([renamed.title])
          expect(yield* titles('colour')).toEqual([titled.title])
        })
    )

    it.effect('gets a Task by its id or any key it has had, with its current key', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Lookup')

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: first.id,
          title: 'Find me',
          origin: { kind: 'manual' },
          actor
        })

        const queries = yield* TaskQueries

        yield* (yield* TeamCommands).update({
          teamId: first.id,
          workspaceId,
          key: TeamKey.make('FND'),
          actor
        })

        yield* (yield* PgClient.PgClient)`INSERT INTO task_keys (workspace_id, key, task_id, current)
          VALUES (${workspaceId}, 'PLATFORM-1', ${task.id}, false)`

        expect(yield* queries.get({ workspaceId, ref: 'loo-1' })).toMatchObject({ id: task.id, key: 'FND-1' })
        expect(yield* queries.get({ workspaceId, ref: 'platform-1' })).toMatchObject({ id: task.id, key: 'FND-1' })
        expect(yield* queries.get({ workspaceId, ref: task.id })).toMatchObject({
          key: 'FND-1',
          team: { key: 'FND' },
          state: { category: 'backlog' }
        })
        expect(
          yield* Effect.flip(
            queries.get({
              workspaceId: `${workspaceId}-elsewhere`,
              ref: task.id
            })
          )
        ).toBeInstanceOf(TaskNotFound)
      })
    )

    it.effect("resolves a Task's id from any key it has had, and takes a ref no key matches as the id", () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Resolve')

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: first.id,
          title: 'Name me',
          origin: { kind: 'manual' },
          actor
        })

        const queries = yield* TaskQueries

        expect(yield* queries.resolve({ workspaceId, ref: task.key.toLowerCase() })).toBe(task.id)
        expect(yield* queries.resolve({ workspaceId, ref: task.id })).toBe(task.id)
        expect(yield* queries.resolve({ workspaceId, ref: `${first.key}-999` })).toBe(`${first.key}-999`)
      })
    )

    it.effect('tells a Task that was deleted, by any key it had or its id, from a key no Task ever had', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Deleted')
        const sql = yield* PgClient.PgClient

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: first.id,
          title: 'Delete me',
          origin: { kind: 'manual' },
          actor
        })

        yield* (yield* TeamCommands).update({ teamId: first.id, workspaceId, key: TeamKey.make('GON'), actor })

        yield* sql`DELETE FROM tasks WHERE id = ${task.id}`

        const missing = (ref: string) =>
          Effect.flip(Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref })))

        expect(yield* missing(task.key)).toEqual(new TaskNotFound({ taskId: task.key, deleted: true }))
        expect(yield* missing(` ${task.key.toLowerCase()} `)).toMatchObject({ deleted: true })
        expect(yield* missing(`GON-${task.number}`)).toMatchObject({ deleted: true })
        expect(yield* missing(task.id)).toEqual(new TaskNotFound({ taskId: task.id, deleted: true }))
        expect(yield* missing('GON-99999')).toEqual(new TaskNotFound({ taskId: 'GON-99999' }))
        expect(yield* missing('GON-99999999999999999999')).toEqual(
          new TaskNotFound({ taskId: 'GON-99999999999999999999' })
        )
        expect(yield* missing(`NOPE-${task.number}`)).toEqual(new TaskNotFound({ taskId: `NOPE-${task.number}` }))
      })
    )

    it.effect('says no Task had a key its Team takes only after the Task under that number left it', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, actor, first } = yield* workspace('Rekeyed')
        const commands = yield* TaskCommands
        const teams = yield* TeamCommands
        const sql = yield* PgClient.PgClient

        const make = (title: string) =>
          commands.create({ workspaceId, teamId: first.id, title, origin: { kind: 'manual' }, actor })

        const deleted = yield* make('Deleted')
        const moved = yield* make('Moved')
        const other = yield* teams.create({ workspaceId, name: 'Other', key: TeamKey.make('OTH'), creator: ada, actor })

        yield* sql`DELETE FROM tasks WHERE id = ${deleted.id}`
        yield* commands.moveToTeam({ workspaceId, taskId: moved.id, actor, teamId: other.id })
        yield* teams.update({ teamId: first.id, workspaceId, key: TeamKey.make('NEW'), actor })

        const missing = (ref: string) =>
          Effect.flip(Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref })))

        expect(yield* missing(`NEW-${deleted.number}`)).toEqual(new TaskNotFound({ taskId: `NEW-${deleted.number}` }))
        expect(yield* missing(`NEW-${moved.number}`)).toEqual(new TaskNotFound({ taskId: `NEW-${moved.number}` }))
        expect(yield* missing(deleted.key)).toMatchObject({ deleted: true })
      })
    )

    it.effect('tells only the members of a private Team that one of its Tasks was deleted', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, actor, first } = yield* workspace('Secret')
        const sql = yield* PgClient.PgClient

        const task = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: first.id,
          title: 'Hidden',
          origin: { kind: 'manual' },
          actor
        })

        yield* (yield* TeamCommands).setVisibility({ teamId: first.id, workspaceId, visibility: 'private', actor })
        yield* sql`DELETE FROM tasks WHERE id = ${task.id}`

        const missingFor = (person: UserId, ref: string) =>
          Effect.flip(Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref }))).pipe(
            Effect.provideService(TeamReader, { person })
          )

        expect(yield* missingFor(ada, task.key)).toMatchObject({ deleted: true })
        expect(yield* missingFor(bob, task.key)).toEqual(new TaskNotFound({ taskId: task.key }))
        expect(yield* missingFor(bob, task.id)).toEqual(new TaskNotFound({ taskId: task.id }))
      })
    )

    it.effect(
      'still says the Tasks of a deleted Workspace-visible Team were deleted, whether gone before it or with it',
      () =>
        Effect.gen(function* () {
          const { workspaceId, ada, bob, actor, first } = yield* workspace('Disbanded')
          const sql = yield* PgClient.PgClient
          const commands = yield* TaskCommands

          const make = (title: string) =>
            commands.create({ workspaceId, teamId: first.id, title, origin: { kind: 'manual' }, actor })

          const deleted = yield* make('Deleted first')
          const kept = yield* make('Deleted with its Team')

          yield* sql`DELETE FROM tasks WHERE id = ${deleted.id}`
          yield* sql`DELETE FROM teams WHERE id = ${first.id}`

          const missingFor = (person: UserId, ref: string) =>
            Effect.flip(Effect.flatMap(TaskQueries, queries => queries.get({ workspaceId, ref }))).pipe(
              Effect.provideService(TeamReader, { person })
            )

          for (const person of [ada, bob]) {
            expect(yield* missingFor(person, deleted.key)).toMatchObject({ deleted: true })
            expect(yield* missingFor(person, kept.key)).toMatchObject({ deleted: true })
            expect(yield* missingFor(person, kept.id)).toMatchObject({ deleted: true })
          }
        })
    )

    it.effect('forgets the deleted Tasks of a private Team once the Team is deleted', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first } = yield* workspace('Disbanded in secret')
        const sql = yield* PgClient.PgClient
        const commands = yield* TaskCommands

        const make = (title: string) =>
          commands.create({ workspaceId, teamId: first.id, title, origin: { kind: 'manual' }, actor })

        const deleted = yield* make('Deleted first')
        const kept = yield* make('Deleted with its Team')

        yield* (yield* TeamCommands).setVisibility({ teamId: first.id, workspaceId, visibility: 'private', actor })
        yield* sql`DELETE FROM tasks WHERE id = ${deleted.id}`
        yield* sql`DELETE FROM teams WHERE id = ${first.id}`

        const left = yield* sql<{ readonly taskId: string }>`
          SELECT task_id FROM deleted_task_keys WHERE task_id IN (${deleted.id}, ${kept.id})`

        expect(left).toEqual([])
      })
    )

    it.effect('lists the Tasks assigned to a person, those they made and those they follow, latest change first', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, bob, actor, first } = yield* workspace('Mine')
        const commands = yield* TaskCommands
        const queries = yield* TaskQueries
        const sql = yield* PgClient.PgClient

        const make = (title: string, by: Actor) =>
          Effect.andThen(
            TestClock.adjust('1 second'),
            commands.create({ workspaceId, teamId: first.id, title, origin: { kind: 'manual' }, actor: by })
          )

        const byAda = yield* make('Made by Ada', actor)
        const forBob = yield* make('For Bob', actor)
        const byBob = yield* make('Made by Bob', { type: 'human', id: bob })
        const followed = yield* make('Followed by Bob', actor)

        yield* TestClock.adjust('1 second')
        yield* commands.assign({ workspaceId, taskId: byBob.id, assigneeId: bob, actor })
        yield* TestClock.adjust('1 second')
        yield* commands.assign({ workspaceId, taskId: forBob.id, assigneeId: bob, actor })
        yield* sql`INSERT INTO work_follows (id, workspace_id, actor_type, actor_id, target_kind, target_key, target_json, preset)
          VALUES (${createId()}, ${workspaceId}, 'human', ${bob}, 'task', ${`task:${followed.id}`},
            ${sql.json({ kind: 'task', taskId: followed.id })}, 'all')`

        const titles = (relation: 'assigned' | 'created' | 'subscribed', userId = bob) =>
          Effect.map(queries.mine({ workspaceId, userId, relation }), page => page.items.map(task => task.title))

        expect(yield* titles('assigned')).toEqual(['For Bob', 'Made by Bob'])
        expect(yield* titles('created')).toEqual(['Made by Bob'])
        expect(yield* titles('subscribed')).toEqual(['Followed by Bob'])
        expect(yield* titles('created', ada)).toEqual(['For Bob', 'Followed by Bob', 'Made by Ada'])
        expect(yield* titles('assigned', ada)).toEqual([])

        const firstPage = yield* queries.mine({ workspaceId, userId: ada, relation: 'created', limit: 2 })
        const nextCursor = firstPage.nextCursor

        if (nextCursor === undefined) throw new Error('expected a second page')

        const secondPage = yield* queries.mine({ workspaceId, userId: ada, relation: 'created', cursor: nextCursor })

        expect(secondPage.items.map(task => task.id)).toEqual([byAda.id])
        expect(firstPage.items[0]).toMatchObject({ team: { id: first.id }, state: { category: 'backlog' } })

        // One instant to the microsecond, as one statement's now() writes it: each page continues inside it.
        yield* sql`UPDATE tasks SET updated_at = '2026-06-25 10:00:00.123456'
          WHERE id IN (${byAda.id}, ${forBob.id}, ${followed.id})`

        const seen: string[] = []
        let cursor: string | undefined

        do {
          const page = yield* queries.mine({
            workspaceId,
            userId: ada,
            relation: 'created',
            limit: 1,
            ...(cursor === undefined ? undefined : { cursor })
          })

          seen.push(...page.items.map(task => task.id))
          cursor = page.nextCursor
        } while (cursor !== undefined)

        expect(seen).toEqual([byAda.id, forBob.id, followed.id].toSorted().toReversed())
      })
    )

    it.effect('pages the Tasks assigned to a person open ones first, however long ago they changed', () =>
      Effect.gen(function* () {
        const { workspaceId, bob, actor, first } = yield* workspace('Open first')
        const commands = yield* TaskCommands
        const queries = yield* TaskQueries

        const assigned = (title: string) =>
          Effect.gen(function* () {
            yield* TestClock.adjust('1 second')

            const task = yield* commands.create({
              workspaceId,
              teamId: first.id,
              title,
              origin: { kind: 'manual' },
              actor
            })

            yield* commands.assign({ workspaceId, taskId: task.id, assigneeId: bob, actor })

            return task
          })

        const close = (taskId: TaskId, category: StateCategory) =>
          Effect.andThen(
            TestClock.adjust('1 second'),
            commands.changeState({ workspaceId, taskId, actor, stateId: stateIn(first, category) })
          )

        const older = yield* assigned('Older open')
        const done = yield* assigned('Done')
        const canceled = yield* assigned('Canceled')
        const newer = yield* assigned('Newer open')

        yield* close(done.id, 'completed')
        yield* close(canceled.id, 'canceled')

        const titles: string[] = []
        let cursor: string | undefined

        do {
          const page = yield* queries.mine({
            workspaceId,
            userId: bob,
            relation: 'assigned',
            limit: 1,
            ...(cursor === undefined ? undefined : { cursor })
          })

          titles.push(...page.items.map(task => task.title))
          cursor = page.nextCursor
        } while (cursor !== undefined)

        expect(titles).toEqual([newer.title, older.title, canceled.title, done.title])
      })
    )
  })
})
