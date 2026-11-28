import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as TestClock from 'effect/testing/TestClock'
import { LabelCommands, TaskCommands, TaskQueries, TeamCommands } from './application'
import { UserId, type Actor, type Task, type Team } from './domain'
import { TasksLive } from './infrastructure'

const admin: Actor = { type: 'system', id: 'contract-test' }

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `triage-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

/** A Workspace with Ada in its first Team, and Bob in the Workspace but not the Team. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const [ada, bob] = ['ada', 'bob'].map(person => UserId.make(`${workspaceId}-${person}`))

    if (ada === undefined || bob === undefined) return yield* Effect.die('no people')

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    for (const person of [ada, bob]) {
      yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
        VALUES (${person}, ${person}, ${`${person}@example.com`}, true, now(), now())`
      yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
        VALUES (${`${person}-member`}, ${workspaceId}, ${person}, 'member', now())`
    }

    const as = (person: UserId): Actor => ({ type: 'human', id: person })
    const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })

    const request = (title: string) =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({ workspaceId, teamId: team.id, title, origin: { kind: 'manual' }, actor: as(bob) })
      )

    const triage = (includeSnoozed = false) =>
      Effect.map(
        Effect.flatMap(TaskQueries, queries => queries.triage({ workspaceId, person: ada, includeSnoozed })),
        list => list.items.map(item => item.title)
      )

    const historyOf = (task: Task) =>
      Effect.map(
        Effect.flatMap(TaskQueries, queries => queries.history({ workspaceId, taskId: task.id })),
        history => history.items.map(entry => ({ ...entry.change, cause: entry.cause.kind }))
      )

    const change = (task: Task) => ({ workspaceId, taskId: task.id, actor: as(ada) })

    return { workspaceId, ada, bob, as, team, request, triage, historyOf, change }
  })

const stateNamed = (team: Team, name: string) => {
  const state = team.states.find(candidate => candidate.name === name)

  if (state === undefined) throw new Error(`${team.key} has no ${name}`)

  return state
}

const hourFromNow = Effect.map(Clock.currentTimeMillis, millis => new Date(millis + 3_600_000))

contract('Triage through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('routes a non-member’s Task to Triage, and a member’s own Task where it was asked', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, as, team, request, triage } = yield* workspace('Routing')
        const requested = yield* request('From Bob')

        const own = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: team.id,
          title: 'From Ada',
          origin: { kind: 'manual' },
          actor: as(ada)
        })

        const fromTriageView = yield* (yield* TaskCommands).create({
          workspaceId,
          teamId: team.id,
          title: 'Ada’s intake',
          fromTriage: true,
          origin: { kind: 'manual' },
          actor: as(ada)
        })

        expect([requested.stateCategory, requested.triageReason]).toEqual(['triage', 'non_member'])
        expect([own.stateCategory, own.triageReason]).toEqual(['backlog', undefined])
        expect(fromTriageView.triageReason).toBe('from_triage')
        expect(yield* triage()).toEqual(['From Bob', 'Ada’s intake'])
      })
    )

    it.effect('accepts, declines and marks duplicate, each with history', () =>
      Effect.gen(function* () {
        const { team, request, triage, historyOf, change } = yield* workspace('Actions')
        const commands = yield* TaskCommands
        const [first, second, third, fourth] = yield* Effect.forEach(['One', 'Two', 'Three', 'Four'], request)

        if (first === undefined || second === undefined || third === undefined || fourth === undefined)
          return yield* Effect.die('no Tasks')

        const accepted = yield* commands.accept(change(first))
        const chosen = yield* commands.accept({ ...change(second), stateId: stateNamed(team, 'Todo').id })
        const declined = yield* commands.decline({ ...change(third), reason: 'Not ours' })
        const duplicate = yield* commands.markDuplicate({ ...change(fourth), canonicalTaskId: first.id })

        expect(accepted.stateId).toBe(team.defaultStateId)
        expect(accepted.triagedAt).toBeDefined()
        expect(chosen.stateId).toBe(stateNamed(team, 'Todo').id)
        expect(declined.stateId).toBe(stateNamed(team, 'Canceled').id)
        expect(duplicate.stateCategory).toBe('duplicate')
        expect(yield* triage()).toEqual([])

        expect((yield* historyOf(declined)).at(-1)).toMatchObject({
          event: 'TaskStateChanged',
          fromStateId: stateNamed(team, 'Triage').id,
          toStateId: stateNamed(team, 'Canceled').id,
          reason: 'Not ours',
          cause: 'person'
        })
        expect((yield* historyOf(accepted)).find(entry => entry.event === 'TaskStateChanged')).toMatchObject({
          event: 'TaskStateChanged',
          toStateId: team.defaultStateId
        })
        expect(yield* Effect.flip(commands.accept(change(accepted)))).toMatchObject({ _tag: 'TriageRefused' })
      })
    )

    it.effect('snoozes and unsnoozes with history, hiding a snoozed Task unless asked for', () =>
      Effect.gen(function* () {
        const { ada, request, triage, historyOf, change } = yield* workspace('Snooze')
        const commands = yield* TaskCommands
        const task = yield* request('Later')
        const until = yield* hourFromNow
        const snoozed = yield* commands.snooze({ ...change(task), until })

        expect([snoozed.snoozedUntil, snoozed.snoozedBy]).toEqual([until, ada])
        expect(yield* triage()).toEqual([])
        expect(yield* triage(true)).toEqual(['Later'])

        yield* commands.unsnooze(change(task))

        expect((yield* commands.unsnooze(change(task))).snoozedUntil).toBeUndefined()
        expect(yield* triage()).toEqual(['Later'])
        expect((yield* historyOf(task)).map(entry => entry.event)).toEqual([
          'TaskCreated',
          'TaskSnoozed',
          'TaskUnsnoozed'
        ])
      })
    )

    it.effect('wakes a snoozed Task on an edit, a Label or an assignee, and once its snooze has passed', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, request, triage, historyOf, change } = yield* workspace('Wake')
        const commands = yield* TaskCommands
        const label = yield* (yield* LabelCommands).create({ actor: admin, workspaceId, name: 'later' })

        const [edited, labeled, assigned, waited] = yield* Effect.forEach(
          ['Edited', 'Labeled', 'Assigned', 'Waited'],
          request
        )

        if (edited === undefined || labeled === undefined || assigned === undefined || waited === undefined)
          return yield* Effect.die('no Tasks')

        const until = yield* hourFromNow

        for (const task of [edited, labeled, assigned, waited]) yield* commands.snooze({ ...change(task), until })

        expect(yield* triage()).toEqual([])

        yield* commands.edit({ ...change(edited), title: 'Edited again' })
        yield* commands.addLabels({ ...change(labeled), labelIds: [label.id] })
        yield* commands.assign({ ...change(assigned), assigneeId: ada })

        expect(yield* triage()).toEqual(['Edited again', 'Labeled', 'Assigned'])
        expect((yield* historyOf(labeled)).map(entry => entry.event)).toEqual([
          'TaskCreated',
          'TaskSnoozed',
          'TaskLabelsChanged',
          'TaskUnsnoozed'
        ])

        yield* TestClock.adjust('2 hours')

        expect(yield* triage()).toEqual(['Edited again', 'Labeled', 'Assigned', 'Waited'])
      })
    )

    it.effect('turning Triage off moves its Tasks to the default state, caused by the workflow change', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, as, team, request, triage, historyOf } = yield* workspace('Disable')
        const task = yield* request('Waiting')
        const teams = yield* TeamCommands
        const disabled = yield* teams.setTriageEnabled({ workspaceId, teamId: team.id, enabled: false, actor: as(ada) })

        expect(disabled.triageEnabled).toBe(false)
        expect(disabled.states.some(state => state.category === 'triage')).toBe(false)
        expect(yield* triage()).toEqual([])

        const moved = yield* (yield* TaskQueries).get({ workspaceId, ref: task.id })

        expect(moved.state.id).toBe(team.defaultStateId)
        expect((yield* historyOf(task)).at(-1)).toMatchObject({
          event: 'TaskStateChanged',
          toStateId: team.defaultStateId,
          cause: 'workflow'
        })
        expect((yield* request('After')).stateCategory).toBe('backlog')

        const enabled = yield* teams.setTriageEnabled({ workspaceId, teamId: team.id, enabled: true, actor: as(ada) })

        expect(enabled.states[0]?.category).toBe('triage')
        expect((yield* request('Again')).stateCategory).toBe('triage')
      })
    )
  })
})
