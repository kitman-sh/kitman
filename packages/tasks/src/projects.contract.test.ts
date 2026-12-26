import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { TeamReader } from '@kitman/db/team-reader'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import { TestClock } from 'effect/testing'
import { MissionCommands, MissionQueries, TaskCommands, TaskQueries, TeamCommands } from './application'
import {
  GateTaskNotAllowed,
  GateTaskNotInMission,
  InvalidPlannedVersion,
  LeadTransferNotAllowed,
  TargetDateMoveRefused,
  PlannedVersionNotAllowed,
  MissionNotFound,
  MemberNotInWorkspace,
  MilestoneId,
  MilestoneNotInMission,
  MissionNotDone,
  UserId,
  type Actor,
  type StateCategory,
  type Team
} from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `projects-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const stateIn = (team: Team, category: StateCategory) => {
  const state = team.states.find(candidate => candidate.category === category)

  if (state === undefined) throw new Error(`${team.key} has no ${category} state`)

  return state.id
}

/** A Workspace with Ada in it and two Teams. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`
    const ada = UserId.make(`${workspaceId}-ada`)

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`
    yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
      VALUES (${ada}, 'Ada', ${`${ada}@example.com`}, true, now(), now())`
    yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
      VALUES (${`${ada}-member`}, ${workspaceId}, ${ada}, 'member', now())`

    const actor: Actor = { type: 'human', id: ada }
    const teams = yield* TeamCommands
    const first = yield* teams.createFirstTeam({ workspaceId, name, member: ada, actor })
    const second = yield* teams.create({ workspaceId, name: `${name} Design`, creator: ada, actor })

    const task = (team: Team, title: string, category: StateCategory = 'unstarted') =>
      Effect.flatMap(TaskCommands, commands =>
        commands.create({
          workspaceId,
          teamId: team.id,
          title,
          stateId: stateIn(team, category),
          origin: { kind: 'manual' },
          actor
        })
      )

    return { workspaceId, ada, actor, first, second, task }
  })

contract('Projects through the application services on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, client), { timeout: 60_000 })(it => {
    it.effect('makes, edits and lists Projects and their ordered Milestones', () =>
      Effect.gen(function* () {
        const { workspaceId, ada, actor } = yield* workspace('Shaping')
        const other = yield* workspace('Elsewhere')
        const commands = yield* MissionCommands
        const queries = yield* MissionQueries

        const launch = yield* commands.create({ workspaceId, name: 'Launch', targetDate: '2026-12-01', actor })

        expect(launch).toMatchObject({ name: 'Launch', status: 'planned', leadId: ada, milestones: [], revision: 1 })

        const alpha = yield* commands.addMilestone({ workspaceId, projectId: launch.id, name: 'Alpha', actor })

        const beta = yield* commands.addMilestone({
          workspaceId,
          projectId: launch.id,
          name: 'Beta',
          targetDate: '2026-11-01',
          actor
        })

        yield* commands.updateMilestone({
          workspaceId,
          projectId: launch.id,
          milestoneId: alpha.milestones[0]?.id ?? MilestoneId.make(''),
          name: 'Alpha one',
          actor
        })

        const [alphaId, betaId] = beta.milestones.map(milestone => milestone.id)

        if (alphaId === undefined || betaId === undefined) throw new Error('two Milestones were expected')

        const reordered = yield* commands.reorderMilestones({
          workspaceId,
          projectId: launch.id,
          milestoneIds: [betaId, alphaId],
          actor
        })

        expect(reordered.milestones.map(milestone => [milestone.name, milestone.position])).toEqual([
          ['Beta', 0],
          ['Alpha one', 1]
        ])

        const updated = yield* commands.update({
          workspaceId,
          projectId: launch.id,
          status: 'active',
          description: 'Ship v1',
          targetDate: null,
          actor
        })

        expect(updated).toMatchObject({ status: 'active', description: 'Ship v1', revision: 6 })
        expect(updated).not.toHaveProperty('targetDate')
        expect(
          yield* Effect.flip(commands.update({ workspaceId, projectId: launch.id, leadId: other.ada, actor }))
        ).toEqual(new MemberNotInWorkspace({ userId: other.ada }))
        expect(
          yield* Effect.flip(
            commands.reorderMilestones({
              workspaceId,
              projectId: launch.id,
              milestoneIds: [MilestoneId.make('stray')],
              actor
            })
          )
        ).toEqual(new MilestoneNotInMission({ milestoneId: 'stray', projectId: launch.id }))
        expect(yield* Effect.flip(queries.get({ workspaceId: other.workspaceId, projectId: launch.id }))).toEqual(
          new MissionNotFound({ projectId: launch.id })
        )
        expect((yield* queries.list({ workspaceId })).items.map(item => item.name)).toEqual(['Launch'])
        expect((yield* queries.list({ workspaceId: other.workspaceId })).items).toEqual([])
      })
    )

    it.effect('lets anyone set a lead-less Mission a lead, but only its lead or an admin replace one', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, actor, ada } = yield* workspace('Leads')
        const bob = UserId.make(`${workspaceId}-bob`)
        const eve = UserId.make(`${workspaceId}-eve`)

        for (const [person, role] of [
          [bob, 'member'],
          [eve, 'admin']
        ] as const) {
          yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
            VALUES (${person}, ${person}, ${`${person}@example.com`}, true, now(), now())`
          yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
            VALUES (${`${person}-member`}, ${workspaceId}, ${person}, ${role}, now())`
        }

        const commands = yield* MissionCommands
        const bobActs: Actor = { type: 'human', id: bob }
        const launch = yield* commands.create({ workspaceId, name: 'Lead-less', actor: bobActs, leadId: bob })
        const projectId = launch.id

        expect(yield* Effect.flip(commands.update({ workspaceId, projectId, leadId: ada, actor }))).toEqual(
          new LeadTransferNotAllowed({ projectId })
        )
        expect(yield* Effect.flip(commands.update({ workspaceId, projectId, leadId: null, actor }))).toEqual(
          new LeadTransferNotAllowed({ projectId })
        )
        expect(yield* commands.update({ workspaceId, projectId, leadId: ada, actor: bobActs })).toMatchObject({
          leadId: ada
        })
        expect(
          yield* commands.update({ workspaceId, projectId, leadId: bob, actor: { type: 'human', id: eve } })
        ).toMatchObject({ leadId: bob })

        const unled = yield* commands.create({ workspaceId, name: 'Unled', actor: bobActs })

        const unledLead = (yield* commands.update({ workspaceId, projectId: unled.id, leadId: ada, actor: bobActs }))
          .leadId

        expect(unledLead).toBe(ada)
      })
    )

    it.effect('moves a target date asked about only while it is unchanged, for its lead or an admin', () =>
      Effect.gen(function* () {
        const sql = yield* PgClient.PgClient
        const { workspaceId, actor, ada } = yield* workspace('Deadlines')
        const bob = UserId.make(`${workspaceId}-bob`)

        yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${bob}, 'Bob', ${`${bob}@example.com`}, true, now(), now())`
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${bob}-member`}, ${workspaceId}, ${bob}, 'member', now())`

        const commands = yield* MissionCommands
        const queries = yield* MissionQueries
        const pmOf = (person: UserId): Actor => ({ type: 'agent', id: 'run:pm', onBehalfOf: person })

        const { id: projectId } = yield* commands.create({
          workspaceId,
          name: 'Launch',
          targetDate: '2026-12-01',
          actor
        })

        const move = (person: UserId, targetDateAsked: string) =>
          commands.update({
            workspaceId,
            projectId,
            targetDate: '2026-12-20',
            targetDateAsked,
            actor: pmOf(person)
          })

        expect(yield* Effect.flip(move(ada, '2026-11-01'))).toEqual(
          new TargetDateMoveRefused({ projectId, cause: 'target_date_changed' })
        )
        expect(yield* Effect.flip(move(bob, '2026-12-01'))).toEqual(
          new TargetDateMoveRefused({ projectId, cause: 'not_allowed' })
        )
        expect(yield* queries.get({ workspaceId, projectId })).toMatchObject({ targetDate: '2026-12-01' })
        expect(yield* move(ada, '2026-12-01')).toMatchObject({ targetDate: '2026-12-20' })
      })
    )

    it.effect(
      'lets its lead set and read its planned version, refusing anyone else and a version that is not full semver',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { workspaceId, actor } = yield* workspace('Versioning')
          const bob = UserId.make(`${workspaceId}-bob`)

          yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${bob}, 'Bob', ${`${bob}@example.com`}, true, now(), now())`
          yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${bob}-member`}, ${workspaceId}, ${bob}, 'member', now())`

          const commands = yield* MissionCommands
          const queries = yield* MissionQueries
          const launch = yield* commands.create({ workspaceId, name: 'Builds that finish', actor })
          const projectId = launch.id

          expect(launch).not.toHaveProperty('plannedVersion')
          expect(yield* commands.update({ workspaceId, projectId, plannedVersion: 'v0.12.0', actor })).toMatchObject({
            name: 'Builds that finish',
            plannedVersion: 'v0.12.0'
          })
          expect(yield* queries.get({ workspaceId, projectId })).toMatchObject({ plannedVersion: 'v0.12.0' })

          for (const plannedVersion of ['0.12', '0.12.0-rc.1', '0.12.0 Builds', 'Release 0.12.0'])
            expect(yield* Effect.flip(commands.update({ workspaceId, projectId, plannedVersion, actor }))).toEqual(
              new InvalidPlannedVersion({ plannedVersion })
            )

          expect(
            yield* Effect.flip(
              commands.update({ workspaceId, projectId, plannedVersion: '0.13.0', actor: { type: 'human', id: bob } })
            )
          ).toEqual(new PlannedVersionNotAllowed({ projectId }))
          expect(yield* queries.get({ workspaceId, projectId })).toMatchObject({ plannedVersion: 'v0.12.0' })

          expect(yield* commands.update({ workspaceId, projectId, plannedVersion: null, actor })).not.toHaveProperty(
            'plannedVersion'
          )
        })
    )

    it.effect(
      "sets and reads a Mission's Promise and gate Task, refuses a gate outside it, and clears the gate as it leaves",
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { workspaceId, ada, actor, first, task } = yield* workspace('Gating')
          const bob = UserId.make(`${workspaceId}-bob`)

          yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${bob}, 'Bob', ${`${bob}@example.com`}, true, now(), now())`
          yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${bob}-member`}, ${workspaceId}, ${bob}, 'member', now())`

          const commands = yield* MissionCommands
          const queries = yield* MissionQueries
          const tasks = yield* TaskCommands

          const launch = yield* commands.create({ workspaceId, name: 'Launch', promise: '  Builds finish  ', actor })
          const other = yield* commands.create({ workspaceId, name: 'Other', actor })
          const projectId = launch.id

          expect(launch).toMatchObject({ promise: 'Builds finish', leadId: ada })

          const gate = yield* task(first, 'Prove builds finish')
          const stray = yield* task(first, 'Elsewhere')

          yield* tasks.plan({ workspaceId, taskId: gate.id, actor, projectId })

          expect(yield* commands.update({ workspaceId, projectId, gateTaskId: gate.id, actor })).toMatchObject({
            promise: 'Builds finish',
            gateTaskId: gate.id
          })
          expect(yield* queries.get({ workspaceId, projectId })).toMatchObject({ gateTaskId: gate.id })

          const outside = yield* Effect.flip(commands.update({ workspaceId, projectId, gateTaskId: stray.id, actor }))

          expect(outside).toEqual(
            new GateTaskNotInMission({ taskId: stray.id, missionId: projectId, missionName: 'Launch' })
          )
          expect(outside.message).toContain('Launch')
          expect(
            yield* Effect.flip(
              commands.update({ workspaceId, projectId, promise: 'Other', actor: { type: 'human', id: bob } })
            )
          ).toEqual(new GateTaskNotAllowed({ missionId: projectId }))

          // Moving the gate to another Mission clears it; the Mission stays open.
          yield* tasks.plan({ workspaceId, taskId: gate.id, actor, projectId: other.id })

          const left = yield* queries.get({ workspaceId, projectId })

          expect(left).not.toHaveProperty('gateTaskId')
          expect(left.status).toBe('planned')

          yield* commands.update({ workspaceId, projectId: other.id, gateTaskId: gate.id, actor })
          yield* sql`DELETE FROM tasks WHERE id = ${gate.id}`

          expect(yield* queries.get({ workspaceId, projectId: other.id })).not.toHaveProperty('gateTaskId')

          expect(yield* commands.update({ workspaceId, projectId, promise: '', actor })).not.toHaveProperty('promise')
        })
    )

    it.effect(
      'hides a gate Task in a Team the reader cannot see, and lets only the lead or an admin hand on the lead',
      () =>
        Effect.gen(function* () {
          const sql = yield* PgClient.PgClient
          const { workspaceId, ada, actor, first, second, task } = yield* workspace('Hidden gate')
          const bob = UserId.make(`${workspaceId}-bob`)
          const asBob = { type: 'human', id: bob } as const

          yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${bob}, 'Bob', ${`${bob}@example.com`}, true, now(), now())`
          yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${bob}-member`}, ${workspaceId}, ${bob}, 'member', now())`
          yield* sql`UPDATE teams SET visibility = 'private' WHERE id = ${second.id}`

          const commands = yield* MissionCommands
          const queries = yield* MissionQueries
          const tasks = yield* TaskCommands
          const launch = yield* commands.create({ workspaceId, name: 'Launch', actor })
          const projectId = launch.id
          const gate = yield* task(second, 'Prove it', 'started')
          const hidden = yield* task(second, 'Behind the curtain', 'started')
          const open = yield* task(first, 'In the open', 'started')

          for (const each of [gate, hidden, open]) yield* tasks.plan({ workspaceId, taskId: each.id, actor, projectId })

          yield* commands.update({ workspaceId, projectId, gateTaskId: gate.id, status: 'active', actor })

          const as = <A, E, R>(person: UserId, effect: Effect.Effect<A, E, R>) =>
            Effect.provideService(effect, TeamReader, { person })

          expect(yield* as(ada, queries.get({ workspaceId, projectId }))).toMatchObject({ gateTaskId: gate.id })
          expect(yield* as(bob, queries.get({ workspaceId, projectId }))).not.toHaveProperty('gateTaskId')
          expect(
            (yield* as(bob, queries.list({ workspaceId }))).items.find(mission => mission.id === projectId)
          ).not.toHaveProperty('gateTaskId')

          const completing = (person: UserId) =>
            as(
              person,
              Effect.flip(
                commands.update({ workspaceId, projectId, status: 'completed', actor: { type: 'human', id: person } })
              )
            )

          expect(yield* completing(bob)).toEqual(new MissionNotDone({ missionId: projectId, notClosed: 1 }))
          expect(yield* completing(ada)).toEqual(
            new MissionNotDone({
              missionId: projectId,
              gateState: second.states.find(state => state.category === 'started')?.name ?? '',
              notClosed: 2
            })
          )

          expect(yield* Effect.flip(commands.update({ workspaceId, projectId, leadId: bob, actor: asBob }))).toEqual(
            new LeadTransferNotAllowed({ projectId })
          )

          expect(yield* commands.update({ workspaceId, projectId, leadId: bob, actor })).toMatchObject({ leadId: bob })
          expect(yield* Effect.flip(commands.update({ workspaceId, projectId, promise: 'Mine again', actor }))).toEqual(
            new GateTaskNotAllowed({ missionId: projectId })
          )
          expect(yield* commands.update({ workspaceId, projectId, promise: 'Shipped', actor: asBob })).toMatchObject({
            promise: 'Shipped'
          })
        })
    )

    it.effect('plans a Task into a Project and Milestone, writing history', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first, task } = yield* workspace('Planning')
        const commands = yield* MissionCommands
        const tasks = yield* TaskCommands

        const launch = yield* commands.create({ workspaceId, name: 'Launch', actor })
        const other = yield* commands.create({ workspaceId, name: 'Other', actor })
        const withAlpha = yield* commands.addMilestone({ workspaceId, projectId: launch.id, name: 'Alpha', actor })
        const alpha = withAlpha.milestones[0]?.id ?? MilestoneId.make('')
        const made = yield* task(first, 'Plan me')
        const change = { workspaceId, taskId: made.id, actor }

        yield* tasks.plan({ ...change, projectId: launch.id, milestoneId: alpha })

        expect(yield* Effect.flip(tasks.plan({ ...change, projectId: other.id, milestoneId: alpha }))).toEqual(
          new MilestoneNotInMission({ milestoneId: alpha, projectId: other.id })
        )
        expect(yield* (yield* TaskQueries).get({ workspaceId, ref: made.key })).toMatchObject({
          projectId: launch.id,
          milestoneId: alpha
        })

        yield* tasks.plan(change)

        expect(
          (yield* (yield* TaskQueries).history({ workspaceId, taskId: made.id })).items.map(entry => entry.change)
        ).toEqual([
          { event: 'TaskCreated', title: 'Plan me', stateId: made.stateId },
          { event: 'TaskPlanned', projectId: launch.id, milestoneId: alpha },
          { event: 'TaskPlanned', previousProjectId: launch.id, previousMilestoneId: alpha }
        ])
      })
    )

    it.effect('moves a batch of Tasks into a Mission, keeping a Milestone there, and out of it naming none', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first, task } = yield* workspace('Batch planning')
        const commands = yield* MissionCommands
        const tasks = yield* TaskCommands
        const queries = yield* TaskQueries

        const launch = yield* commands.create({ workspaceId, name: 'Launch', actor })
        const withAlpha = yield* commands.addMilestone({ workspaceId, projectId: launch.id, name: 'Alpha', actor })
        const alpha = withAlpha.milestones[0]?.id ?? MilestoneId.make('')
        const planned = yield* task(first, 'In Alpha')
        const loose = yield* task(first, 'In none')
        const taskIds = [planned.id, loose.id]

        yield* tasks.plan({ workspaceId, taskId: planned.id, actor, projectId: launch.id, milestoneId: alpha })

        const moved = yield* tasks.batch({
          workspaceId,
          taskIds,
          actor,
          command: { kind: 'setMission', missionId: launch.id }
        })

        expect(moved.map(each => [each.projectId, each.milestoneId])).toEqual([
          [launch.id, alpha],
          [launch.id, undefined]
        ])

        yield* tasks.batch({ workspaceId, taskIds, actor, command: { kind: 'setMission' } })

        const after = yield* Effect.forEach(taskIds, taskId => queries.get({ workspaceId, ref: taskId }))

        expect(after.map(each => [each.projectId, each.milestoneId])).toEqual([
          [undefined, undefined],
          [undefined, undefined]
        ])
      })
    )

    it.effect("lists a Project's Tasks without waiting for an edit of one of them", () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first, task } = yield* workspace('Reading')
        const sql = yield* PgClient.PgClient
        const launch = yield* (yield* MissionCommands).create({ workspaceId, name: 'Launch', actor })
        const made = yield* task(first, 'Being edited')

        yield* (yield* TaskCommands).plan({ workspaceId, taskId: made.id, actor, projectId: launch.id })
        const locked = yield* Deferred.make<void>()
        const done = yield* Deferred.make<void>()

        const editing = yield* Effect.forkChild(
          sql.withTransaction(
            Effect.gen(function* () {
              yield* sql`SELECT id FROM tasks WHERE id = ${made.id} FOR UPDATE`
              yield* Deferred.succeed(locked, undefined)
              yield* Deferred.await(done)
            })
          )
        )

        yield* Deferred.await(locked)

        const listed = yield* (yield* MissionQueries)
          .tasks({ workspaceId, projectId: launch.id })
          .pipe(Effect.timeoutOption('2 seconds'), TestClock.withLive)

        yield* Deferred.succeed(done, undefined)
        yield* Fiber.join(editing)

        expect(Option.map(listed, ({ items }) => items.map(item => item.id))).toEqual(Option.some([made.id]))
      })
    )

    it.effect('deleting a Milestone or a Project clears it from its Tasks, with history', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first, task } = yield* workspace('Deleting')
        const commands = yield* MissionCommands
        const tasks = yield* TaskCommands
        const queries = yield* TaskQueries

        const launch = yield* commands.create({ workspaceId, name: 'Launch', actor })
        yield* commands.addMilestone({ workspaceId, projectId: launch.id, name: 'Alpha', actor })
        const both = yield* commands.addMilestone({ workspaceId, projectId: launch.id, name: 'Beta', actor })
        const [alpha, beta] = both.milestones.map(milestone => milestone.id)

        if (alpha === undefined || beta === undefined) throw new Error('two Milestones were expected')

        const inAlpha = yield* task(first, 'In Alpha')
        const inBeta = yield* task(first, 'In Beta')

        yield* tasks.plan({ workspaceId, taskId: inAlpha.id, actor, projectId: launch.id, milestoneId: alpha })
        yield* tasks.plan({ workspaceId, taskId: inBeta.id, actor, projectId: launch.id, milestoneId: beta })

        yield* commands.deleteMilestone({ workspaceId, projectId: launch.id, milestoneId: alpha, actor })

        const afterMilestone = yield* queries.get({ workspaceId, ref: inAlpha.id })

        expect(afterMilestone.projectId).toBe(launch.id)
        expect(afterMilestone).not.toHaveProperty('milestoneId')
        expect((yield* queries.get({ workspaceId, ref: inBeta.id })).milestoneId).toBe(beta)

        yield* commands.delete({ workspaceId, projectId: launch.id, actor })

        for (const planned of [inAlpha, inBeta]) {
          const cleared = yield* queries.get({ workspaceId, ref: planned.id })

          expect(cleared).not.toHaveProperty('projectId')
          expect(cleared).not.toHaveProperty('milestoneId')
        }

        expect(
          (yield* queries.history({ workspaceId, taskId: inAlpha.id })).items.map(entry => entry.change).slice(1)
        ).toEqual([
          { event: 'TaskPlanned', projectId: launch.id, milestoneId: alpha },
          {
            event: 'TaskPlanned',
            projectId: launch.id,
            previousProjectId: launch.id,
            previousMilestoneId: alpha
          },
          { event: 'TaskPlanned', previousProjectId: launch.id }
        ])
        expect(yield* Effect.flip((yield* MissionQueries).get({ workspaceId, projectId: launch.id }))).toEqual(
          new MissionNotFound({ projectId: launch.id })
        )
      })
    )

    it.effect('reports progress overall, per Milestone and per Team across two Teams', () =>
      Effect.gen(function* () {
        const { workspaceId, actor, first, second, task } = yield* workspace('Progress')
        const commands = yield* MissionCommands
        const tasks = yield* TaskCommands
        const queries = yield* MissionQueries

        const launch = yield* commands.create({ workspaceId, name: 'Launch', actor })
        yield* commands.addMilestone({ workspaceId, projectId: launch.id, name: 'Alpha', actor })
        const both = yield* commands.addMilestone({ workspaceId, projectId: launch.id, name: 'Empty', actor })
        const [alpha, empty] = both.milestones.map(milestone => milestone.id)

        if (alpha === undefined || empty === undefined) throw new Error('two Milestones were expected')

        const planned = [
          yield* task(first, 'Done', 'completed'),
          yield* task(first, 'Doing', 'started'),
          yield* task(first, 'Dropped', 'canceled'),
          yield* task(second, 'Designed', 'completed'),
          yield* task(second, 'Copy', 'duplicate')
        ]

        for (const made of planned)
          yield* tasks.plan({ workspaceId, taskId: made.id, actor, projectId: launch.id, milestoneId: alpha })

        yield* task(first, 'Unplanned', 'completed')

        const progress = yield* queries.progress({ workspaceId, projectId: launch.id })

        expect(progress.overall).toEqual({ completed: 2, total: 3 })
        expect(progress.milestones).toEqual([
          { milestoneId: alpha, completed: 2, total: 3 },
          { milestoneId: empty, completed: 0, total: 0 }
        ])
        expect(progress.teams.toSorted((left, right) => left.name.localeCompare(right.name))).toEqual([
          { teamId: first.id, name: first.name, completed: 1, total: 2 },
          { teamId: second.id, name: second.name, completed: 1, total: 1 }
        ])
        expect((yield* queries.list({ workspaceId })).items[0]?.progress).toEqual({ completed: 2, total: 3 })
        expect((yield* queries.tasks({ workspaceId, projectId: launch.id })).items).toHaveLength(5)
      })
    )
  })
})
