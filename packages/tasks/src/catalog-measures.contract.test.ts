import { PgClient } from '@effect/sql-pg'
import { describe, expect, layer } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import { TestClock } from 'effect/testing'
import {
  CatalogMeasures,
  MissionCommands,
  TaskCommands,
  TaskTypeCommands,
  TeamCommands,
  VisionCommands,
  VisionEventAdmission,
  VisionMeasures,
  type MeasureMoved
} from './application'
import {
  CatalogMeasureFixed,
  MeasureNotCatalog,
  MeasuresNotAllowed,
  MeasureUnitMissing,
  UserId,
  WorkflowStateId,
  type Actor,
  type CatalogMeasureKey,
  type MeasureId,
  type MissionId,
  type TaskId,
  type TeamId
} from './domain'
import { TasksLive } from './infrastructure'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `catalog-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const moved: MeasureMoved[] = []

const admission = Layer.succeed(VisionEventAdmission)({
  measureMoved: event => Effect.sync(() => void moved.push(event)),
  statusChanged: () => Effect.void,
  ownerChanged: () => Effect.void
})

const hours = (n: number) => TestClock.adjust(`${n} hours`)

/** A Workspace with Ada, who owns an active Vision and leads a public Mission in it, Grace, an admin, and Bob, a member. */
const workspace = (name: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const workspaceId = `${id}-${name}`

    const person = (who: string, role: string) =>
      Effect.gen(function* () {
        const userId = UserId.make(`${workspaceId}-${who}`)

        yield* sql`INSERT INTO users (id, name, email, email_verified, created_at, updated_at)
          VALUES (${userId}, ${who}, ${`${userId}@example.com`}, true, now(), now())`
        yield* sql`INSERT INTO members (id, organization_id, user_id, role, created_at)
          VALUES (${`${userId}-member`}, ${workspaceId}, ${userId}, ${role}, now())`

        return { type: 'human', id: userId } satisfies Actor
      })

    yield* sql`INSERT INTO organizations (id, name, slug, created_at) VALUES (${workspaceId}, ${name}, ${workspaceId}, now())`

    const ada = yield* person('ada', 'member')
    const grace = yield* person('grace', 'admin')
    const bob = yield* person('bob', 'member')

    const team = yield* (yield* TeamCommands).createFirstTeam({
      workspaceId,
      name: `Team ${name}`,
      member: UserId.make(ada.id),
      actor: ada
    })

    yield* (yield* TeamCommands).addMember({ workspaceId, teamId: team.id, userId: UserId.make(bob.id), actor: ada })

    const states = yield* sql<{
      id: string
      category: string
    }>`SELECT id, category FROM workflow_states WHERE team_id = ${team.id} ORDER BY position`

    const state = (category: string) =>
      WorkflowStateId.make(states.find(found => found.category === category)?.id ?? '')

    const pickup = state('unstarted')

    yield* sql`UPDATE workflow_states SET agent_pickup = true WHERE id = ${pickup}`

    const vision = yield* (yield* VisionCommands).create({ workspaceId, name: 'Growth', status: 'active', actor: ada })
    const mission = yield* (yield* MissionCommands).create({ workspaceId, name: 'Launch', actor: ada })

    yield* (yield* VisionCommands).linkProject({ workspaceId, visionId: vision.id, projectId: mission.id, actor: ada })

    return {
      workspaceId,
      ada,
      grace,
      bob,
      teamId: team.id,
      visionId: vision.id,
      missionId: mission.id,
      backlog: state('backlog'),
      pickup,
      started: state('started'),
      done: state('completed'),
      canceled: state('canceled')
    }
  })

type Space = Effect.Success<ReturnType<typeof workspace>>

const measureOf = (space: Space, source: CatalogMeasureKey) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    const measure = yield* (yield* VisionMeasures).add({
      workspaceId: space.workspaceId,
      visionId: space.visionId,
      actor: space.ada,
      name: source,
      target: source === 'open_bugs' ? 0 : 10,
      source
    })

    // The database dates it by its own clock, which the test's does not follow.
    yield* sql`UPDATE vision_measures SET created_at = (${atOf(yield* Clock.currentTimeMillis)}::timestamptz AT TIME ZONE 'UTC') WHERE id = ${measure.id}`

    return measure
  })

const valuesOf = (space: Space, measureId: string) =>
  Effect.map(
    Effect.flatMap(VisionMeasures, measures =>
      measures.list({ workspaceId: space.workspaceId, visionId: space.visionId })
    ),
    list => list.items.find(item => item.id === measureId)?.values.map(value => value.value) ?? []
  )

const movesOf = (measureId: string) => moved.flatMap(event => (event.measureId === measureId ? [event.value] : []))

const task = (
  space: Space,
  input: { readonly projectId?: MissionId; readonly outcome?: 'bug'; readonly teamId?: TeamId }
) =>
  Effect.flatMap(TaskCommands, tasks =>
    tasks.create({
      workspaceId: space.workspaceId,
      teamId: input.teamId ?? space.teamId,
      title: 'Work',
      origin: { kind: 'manual' },
      actor: space.ada,
      ...(input.projectId === undefined ? undefined : { projectId: input.projectId }),
      ...(input.outcome === undefined ? undefined : { outcome: input.outcome })
    })
  )

const move = (space: Space, taskId: TaskId, stateId: WorkflowStateId) =>
  Effect.flatMap(TaskCommands, tasks =>
    tasks.changeState({ workspaceId: space.workspaceId, taskId, stateId, actor: space.ada })
  )

/** A task_releases row for the Task in `missionId`, released now; the release store's own hook is the application's to test. */
const releaseRow = (space: Space, taskId: TaskId, missionId: MissionId) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const now = new Date(yield* Clock.currentTimeMillis)

    yield* sql`INSERT INTO task_releases (id, workspace_id, task_id, mission_id, vision_id, release_tag, released_at, created_at)
      VALUES (${`task-release-${createId()}`}, ${space.workspaceId}, ${taskId}, ${missionId}, ${space.visionId}, '1.0.0', (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC'), now())`
  })

const update = (space: Space, measureId: string, settings: { readonly window?: { readonly seconds: number } }) =>
  Effect.flatMap(VisionMeasures, measures =>
    measures.update({
      workspaceId: space.workspaceId,
      visionId: space.visionId,
      // SAFETY: the id is one this test's Vision returned.
      measureId: measureId as never,
      actor: space.ada,
      ...settings
    })
  )

const privateMission = (space: Space, name: string) =>
  Effect.gen(function* () {
    const missions = yield* MissionCommands
    const mission = yield* missions.create({ workspaceId: space.workspaceId, name, actor: space.ada })

    yield* missions.update({
      workspaceId: space.workspaceId,
      projectId: mission.id,
      visibility: 'private',
      actor: space.ada
    })
    yield* (yield* VisionCommands).linkProject({
      workspaceId: space.workspaceId,
      visionId: space.visionId,
      projectId: mission.id,
      actor: space.ada
    })

    return mission
  })

const privateTeam = (space: Space, name: string) =>
  Effect.gen(function* () {
    const teams = yield* TeamCommands

    const team = yield* teams.create({
      workspaceId: space.workspaceId,
      name,
      creator: UserId.make(space.ada.id),
      actor: space.ada
    })

    yield* teams.setVisibility({
      workspaceId: space.workspaceId,
      teamId: team.id,
      visibility: 'private',
      actor: space.ada
    })

    return team
  })

const atOf = (millis: number) => new Date(millis).toISOString()

/** A Run of the Task as its row says, ended now when it is no longer running. */
const runOf = (
  space: Space,
  input: {
    readonly taskId: string
    readonly status: 'completed' | 'failed' | 'running'
    readonly teamId?: string
    readonly parentRunId?: string
    readonly unsettled?: boolean
  }
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const runId = `run-${createId()}`
    const now = atOf(yield* Clock.currentTimeMillis)
    const output = input.unsettled === true ? JSON.stringify({ unsettled: ['The docs'] }) : null

    yield* sql`INSERT INTO runs (id, workspace_id, team_id, task_id, loop_id, resource_version, claimable, status, trigger_json, state_json, output_json, parent_run_id, parent_deferred_name, completed_at, created_at, updated_at)
      VALUES (${runId}, ${space.workspaceId}, ${input.teamId ?? space.teamId}, ${input.taskId}, ${input.parentRunId === undefined ? 'build' : 'child'}, 1, false, ${input.status}, '{}'::jsonb, '{}'::jsonb, ${output}::jsonb, ${input.parentRunId ?? null}, ${input.parentRunId === undefined ? null : runId}, (${input.status === 'running' ? null : now}::timestamptz AT TIME ZONE 'UTC'), now(), now())`

    return runId
  })

/** Recomputes build_finish_rate for the Build's end, keyed by `key`. */
const ended = (space: Space, input: { readonly taskId: string; readonly runId: string; readonly key: string }) =>
  Effect.gen(function* () {
    const at = new Date(yield* Clock.currentTimeMillis)

    yield* (yield* CatalogMeasures).recompute(
      [{ kind: 'task', taskId: input.taskId, build: { runId: input.runId, teamId: space.teamId } }],
      { key: input.key, at, measures: ['build_finish_rate'], readAsOf: true }
    )
  })

/** A full Release in `teamId`, and a ChangeRequest in `changeTeamId` linked to the Task, with its task_releases row. */
const deliveredRow = (
  space: Space,
  taskId: TaskId,
  input: {
    readonly releaseTeamId?: string
    readonly changeTeamId?: string
    readonly changeStatus?: 'open' | 'merged'
    readonly unlinked?: boolean
  }
) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const now = atOf(yield* Clock.currentTimeMillis)
    const repoBindingId = createId()
    const releaseId = createId()
    const rowId = `task-release-${createId()}`

    yield* sql`INSERT INTO repo_bindings (id, workspace_id, provider, host, owner, name, default_target_branch)
      VALUES (${repoBindingId}, ${space.workspaceId}, 'gitlab', 'gitlab.example.com', 'acme', ${repoBindingId}, 'main')`
    yield* sql`INSERT INTO releases (id, workspace_id, team_id, repo_binding_id, tag, version, prerelease, source, published_at)
      VALUES (${releaseId}, ${space.workspaceId}, ${input.releaseTeamId ?? null}, ${repoBindingId}, 'v1.0.0', '1.0.0', false, 'forge', now())`

    if (input.changeTeamId !== undefined) {
      const changeRequestId = createId()

      yield* sql`INSERT INTO change_requests (id, workspace_id, team_id, repo_binding_id, provider, host, owner, repository_name, provider_repository_id, url, external_id, title, source_branch, target_branch, status, last_observed_at, created_by_actor_type, created_by_actor_id)
        VALUES (${changeRequestId}, ${space.workspaceId}, ${input.changeTeamId}, ${repoBindingId}, 'gitlab', 'gitlab.example.com', 'acme', ${repoBindingId}, '1', 'https://gitlab.example.com/acme/merge_requests/1', '1', 'Work', 'work', 'main', ${input.changeStatus ?? 'merged'}, now(), 'human', ${space.ada.id})`
      yield* sql`INSERT INTO change_request_tasks (change_request_id, task_id, workspace_id, linked_by_actor_type, linked_by_actor_id, unlinked_at)
        VALUES (${changeRequestId}, ${taskId}, ${space.workspaceId}, 'human', ${space.ada.id}, ${input.unlinked === true ? sql`now()` : null})`
    }

    yield* sql`INSERT INTO task_releases (id, workspace_id, task_id, mission_id, vision_id, release_id, release_tag, released_at, created_at)
      VALUES (${rowId}, ${space.workspaceId}, ${taskId}, ${space.missionId}, ${space.visionId}, ${releaseId}, 'v1.0.0', (${now}::timestamptz AT TIME ZONE 'UTC'), now())`

    yield* (yield* CatalogMeasures).recompute([{ kind: 'release', rowId }], {
      key: `${rowId}-written`,
      at: new Date(now),
      measures: ['released_tasks'],
      readAsOf: true
    })
  })

const now = Effect.map(Clock.currentTimeMillis, millis => new Date(millis))

/** Puts the measure on a published hourly recording Schedule; the result handles one of its fires. */
const recordingSchedule = (space: Space, measureId: MeasureId) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient
    const catalog = yield* CatalogMeasures

    const set = yield* (yield* VisionMeasures).update({
      workspaceId: space.workspaceId,
      visionId: space.visionId,
      measureId,
      actor: space.ada,
      record: { cron: '0 * * * *', timezone: 'UTC' }
    })

    const scheduleId = set.record !== undefined && set.record !== 'auto' ? set.record.scheduleId : ''
    const versionId = createId()

    yield* sql`INSERT INTO schedule_versions (id, schedule_id, workspace_id, version, status, timezone, rule_json, misfire_policy, overlap_policy, max_catch_up, definition_digest, created_by_actor_type, created_by_actor_id, created_at, published_at)
      VALUES (${versionId}, ${scheduleId}, ${space.workspaceId}, 1, 'published', 'UTC', '{"cron":"0 * * * *"}'::jsonb, 'fire_once', 'allow', 1, ${digestSha256(versionId, 'hex')}, 'human', ${space.ada.id}, now(), now())`

    return (fireKey: string, at: Date) => catalog.recordScheduled({ scheduleId, versionId, fireKey, at })
  })

/** The space with a Vision of Ada's that has no Mission yet, inactive. */
const emptyVision = (space: Space) =>
  Effect.gen(function* () {
    const visions = yield* VisionCommands
    const vision = yield* visions.create({ workspaceId: space.workspaceId, name: 'Empty', actor: space.ada })

    return { ...space, visionId: vision.id }
  })

const activate = (space: Space) =>
  Effect.flatMap(VisionCommands, visions =>
    visions.update({ workspaceId: space.workspaceId, visionId: space.visionId, status: 'active', actor: space.ada })
  )

const unlinkedMission = (space: Space, name: string) =>
  Effect.flatMap(MissionCommands, missions =>
    missions.create({ workspaceId: space.workspaceId, name, actor: space.ada })
  )

const link = (space: Space, missionId: MissionId) =>
  Effect.flatMap(VisionCommands, visions =>
    visions.linkProject({
      workspaceId: space.workspaceId,
      visionId: space.visionId,
      projectId: missionId,
      actor: space.ada
    })
  )

const plan = (space: Space, taskId: TaskId, missionId: MissionId) =>
  Effect.flatMap(TaskCommands, tasks =>
    tasks.plan({ workspaceId: space.workspaceId, taskId, projectId: missionId, actor: space.ada })
  )

const awaitedOf = (space: Space, measureId: string) =>
  Effect.map(
    Effect.flatMap(CatalogMeasures, catalog => catalog.awaited(space.visionId)),
    reasons => reasons.get(measureId)
  )

/** The triggers the measure handled, without the changes only a Schedule fire asks about. */
const handledOf = (measureId: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    const rows = yield* sql<{
      key: string
    }>`SELECT trigger_key AS key FROM vision_measure_triggers WHERE measure_id = ${measureId} AND NOT starts_with(trigger_key, 'unreadable-') ORDER BY trigger_key`

    return rows.map(row => row.key)
  })

/** As if Kitman had never recorded the measure's values. */
const loseValues = (measureId: string) =>
  Effect.gen(function* () {
    const sql = yield* PgClient.PgClient

    yield* sql`DELETE FROM vision_measure_values WHERE measure_id = ${measureId}`
    yield* sql`UPDATE vision_measures SET value_count = 0 WHERE id = ${measureId}`
  })

const bugTypeOf = (space: Space) =>
  Effect.map(
    Effect.flatMap(
      PgClient.PgClient,
      sql =>
        sql<{ id: string }>`SELECT id FROM task_types WHERE workspace_id = ${space.workspaceId} AND outcome = 'bug'`
    ),
    // SAFETY: read from the Workspace's Task Types.
    rows => rows[0]?.id as never
  )

contract('Catalog measures on Postgres', () => {
  layer(Layer.provideMerge(TasksLive, Layer.merge(client, admission)), { timeout: 60_000 })(it => {
    it.effect('takes a catalog measure’s unit and direction from the catalog and refuses changing them', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Contract')
        const measures = yield* VisionMeasures
        const of = { workspaceId: space.workspaceId, visionId: space.visionId, actor: space.ada }

        expect(yield* measureOf(space, 'build_finish_rate')).toMatchObject({
          unit: '%',
          direction: 'up',
          source: 'build_finish_rate',
          window: 'auto',
          record: 'auto'
        })
        expect(
          yield* measures.add({
            ...of,
            name: 'Lead',
            target: 24,
            source: 'task_lead_time',
            unit: 'hours',
            direction: 'down'
          })
        ).toMatchObject({ unit: 'hours', direction: 'down' })

        const bugs = yield* measureOf(space, 'open_bugs')

        expect(bugs).toMatchObject({ unit: 'count', direction: 'down' })
        expect(
          yield* Effect.flip(
            measures.add({ ...of, name: 'Shipped', target: 5, source: 'released_tasks', unit: 'tasks' })
          )
        ).toBeInstanceOf(CatalogMeasureFixed)
        expect(
          yield* Effect.flip(
            measures.add({ ...of, name: 'Rate', target: 5, source: 'build_finish_rate', direction: 'down' })
          )
        ).toBeInstanceOf(CatalogMeasureFixed)
        expect(yield* Effect.flip(measures.update({ ...of, measureId: bugs.id, unit: 'bugs' }))).toBeInstanceOf(
          CatalogMeasureFixed
        )
        expect(yield* Effect.flip(measures.update({ ...of, measureId: bugs.id, direction: 'up' }))).toBeInstanceOf(
          CatalogMeasureFixed
        )
        expect(yield* measures.update({ ...of, measureId: bugs.id, target: 2, unit: 'count' })).toMatchObject({
          unit: 'count',
          direction: 'down',
          target: 2
        })
        expect(yield* Effect.flip(measures.add({ ...of, name: 'Users', target: 5 }))).toBeInstanceOf(MeasureUnitMissing)

        const users = yield* measures.add({ ...of, name: 'Users', target: 5, unit: 'users', direction: 'up' })

        expect(yield* Effect.flip(measures.update({ ...of, measureId: users.id, window: 'auto' }))).toBeInstanceOf(
          MeasureNotCatalog
        )
      })
    )

    it.effect(
      'records open_bugs when a Bug Task in the Vision opens, closes and reopens, firing vision.measure_moved',
      () =>
        Effect.gen(function* () {
          const space = yield* workspace('Bugs')
          const bugs = yield* measureOf(space, 'open_bugs')

          const first = yield* task(space, { projectId: space.missionId, outcome: 'bug' })

          yield* hours(1)
          yield* task(space, { projectId: space.missionId, outcome: 'bug' })
          yield* hours(1)
          yield* move(space, first.id, space.done)
          yield* hours(1)
          yield* move(space, first.id, space.started)
          yield* hours(1)
          // Neither a Task outside the Vision nor a state change that leaves it open moves it.
          yield* task(space, { outcome: 'bug' })
          yield* move(space, first.id, space.pickup)

          expect(yield* valuesOf(space, bugs.id)).toEqual([1, 2, 1, 2])
          expect(movesOf(bugs.id)).toEqual([2, 1, 2])
        })
    )

    it.effect('records task_lead_time when a Task completes, from its latest move into a pickup state', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Lead')
        const lead = yield* measureOf(space, 'task_lead_time')
        const first = yield* task(space, { projectId: space.missionId })
        const second = yield* task(space, { projectId: space.missionId })
        const unpicked = yield* task(space, { projectId: space.missionId })

        yield* move(space, first.id, space.pickup)
        yield* hours(1)
        yield* move(space, first.id, space.started)
        yield* move(space, first.id, space.pickup)
        yield* hours(2)
        yield* move(space, first.id, space.done)
        // No pickup move: left out, and nothing to record.
        yield* move(space, unpicked.id, space.done)
        yield* move(space, second.id, space.pickup)
        // The state stops being a pickup state after the move into it, which stays a pickup.
        yield* (yield* PgClient.PgClient)`UPDATE workflow_states SET agent_pickup = false WHERE id = ${space.pickup}`
        yield* hours(6)
        yield* move(space, second.id, space.done)

        expect(yield* valuesOf(space, lead.id)).toEqual([2, 4])
        expect(movesOf(lead.id)).toEqual([4])
      })
    )

    it.effect('recomputes when a Mission joins and leaves the Vision and when a Task is retyped as a Bug', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Population')
        const bugs = yield* measureOf(space, 'open_bugs')
        const visions = yield* VisionCommands

        const other = yield* (yield* MissionCommands).create({
          workspaceId: space.workspaceId,
          name: 'Other',
          actor: space.ada
        })

        const of = { workspaceId: space.workspaceId, visionId: space.visionId, projectId: other.id, actor: space.ada }

        yield* task(space, { projectId: space.missionId, outcome: 'bug' })
        yield* task(space, { projectId: other.id, outcome: 'bug' })
        yield* task(space, { projectId: other.id, outcome: 'bug' })
        yield* hours(1)
        yield* visions.linkProject(of)
        yield* hours(1)
        yield* visions.unlinkProject(of)

        const feature = yield* task(space, { projectId: space.missionId })

        const bugType = (yield* (yield* PgClient.PgClient)<{
          id: string
        }>`SELECT id FROM task_types WHERE workspace_id = ${space.workspaceId} AND outcome = 'bug'`)[0]?.id

        yield* hours(1)
        yield* (yield* TaskCommands).setType({
          workspaceId: space.workspaceId,
          taskId: feature.id,
          // SAFETY: read from the Workspace's Task Types.
          typeId: bugType as never,
          actor: space.ada
        })

        expect(yield* valuesOf(space, bugs.id)).toEqual([1, 3, 1, 2])
      })
    )

    it.effect(
      'recomputes when a Mission is deleted, a Task leaves for a private Team, or a Task Type becomes Bug',
      () =>
        Effect.gen(function* () {
          const space = yield* workspace('Leaving')
          const bugs = yield* measureOf(space, 'open_bugs')
          const missions = yield* MissionCommands

          const other = yield* missions.create({ workspaceId: space.workspaceId, name: 'Other', actor: space.ada })

          yield* (yield* VisionCommands).linkProject({
            workspaceId: space.workspaceId,
            visionId: space.visionId,
            projectId: other.id,
            actor: space.ada
          })

          const moving = yield* task(space, { projectId: space.missionId, outcome: 'bug' })

          yield* task(space, { projectId: other.id, outcome: 'bug' })
          yield* hours(1)
          yield* missions.delete({ workspaceId: space.workspaceId, projectId: other.id, actor: space.ada })

          const hidden = yield* privateTeam(space, 'Hidden')

          yield* hours(1)
          yield* (yield* TaskCommands).moveToTeam({
            workspaceId: space.workspaceId,
            taskId: moving.id,
            teamId: hidden.id,
            actor: space.ada
          })

          const types = yield* TaskTypeCommands
          const defect = yield* types.create({ workspaceId: space.workspaceId, name: 'Defect', actor: space.ada })

          yield* task(space, { projectId: space.missionId })

          yield* (yield* TaskCommands).setType({
            workspaceId: space.workspaceId,
            taskId: (yield* task(space, { projectId: space.missionId })).id,
            typeId: defect.id,
            actor: space.ada
          })
          yield* hours(1)
          yield* types.update({ workspaceId: space.workspaceId, typeId: defect.id, outcome: 'bug', actor: space.ada })

          // The empty Mission joining records the Vision's count before any bug.
          expect(yield* valuesOf(space, bugs.id)).toEqual([0, 1, 2, 1, 0, 1])
        })
    )

    it.effect(
      'counts only the public Mission and Teams of a public Vision: a bug opening in a private one records nothing',
      () =>
        Effect.gen(function* () {
          const space = yield* workspace('Private')
          const bugs = yield* measureOf(space, 'open_bugs')
          const secret = yield* privateMission(space, 'Secret')
          const hidden = yield* privateTeam(space, 'Hidden')

          yield* task(space, { projectId: space.missionId, outcome: 'bug' })

          const before = { bugs: yield* valuesOf(space, bugs.id), moved: moved.length }

          expect(before.bugs).toEqual([1])

          yield* hours(1)
          yield* task(space, { projectId: secret.id, outcome: 'bug' })
          yield* task(space, { projectId: space.missionId, outcome: 'bug', teamId: hidden.id })

          expect({ bugs: yield* valuesOf(space, bugs.id), moved: moved.length }).toEqual(before)
        })
    )

    it.effect('a change hidden from a reader of the Vision records nothing, though a duration has passed', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Unseen')
        const shipped = yield* measureOf(space, 'released_tasks')
        const missions = yield* MissionCommands
        const secret = yield* privateMission(space, 'Secret')
        const hidden = yield* privateTeam(space, 'Hidden')
        const work = yield* task(space, { projectId: space.missionId })

        yield* update(space, shipped.id, { window: { seconds: 3600 } })
        yield* releaseRow(space, work.id, space.missionId)
        // A visible Task joining records the release.
        yield* task(space, { projectId: space.missionId })
        expect(yield* valuesOf(space, shipped.id)).toEqual([0, 1])

        // The release has left the window, but only what every reader sees may say so.
        yield* hours(2)
        yield* missions.addMember({
          workspaceId: space.workspaceId,
          projectId: secret.id,
          userId: UserId.make(space.bob.id),
          actor: space.ada
        })
        yield* (yield* TeamCommands).addMember({
          workspaceId: space.workspaceId,
          teamId: hidden.id,
          userId: UserId.make(space.bob.id),
          actor: space.ada
        })

        // Who reads a public Team, Mission or Vision changes nothing every reader sees.
        const grace = UserId.make(space.grace.id)
        const of = { workspaceId: space.workspaceId, userId: grace, actor: space.ada }

        yield* (yield* TeamCommands).addMember({ ...of, teamId: space.teamId })
        yield* missions.addMember({ ...of, projectId: space.missionId })
        yield* (yield* VisionCommands).addMember({ ...of, visionId: space.visionId })

        const planned = yield* task(space, { projectId: secret.id, teamId: hidden.id })

        yield* (yield* TaskCommands).plan({
          workspaceId: space.workspaceId,
          taskId: planned.id,
          projectId: space.missionId,
          actor: space.ada
        })
        yield* (yield* TaskCommands).plan({
          workspaceId: space.workspaceId,
          taskId: planned.id,
          projectId: secret.id,
          actor: space.ada
        })
        expect(yield* valuesOf(space, shipped.id)).toEqual([0, 1])

        yield* task(space, { projectId: space.missionId })
        expect(yield* valuesOf(space, shipped.id)).toEqual([0, 1, 0])
      })
    )

    it.effect('a private Vision counts a private Team while every member of it can see the Team', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Members')
        const visions = yield* VisionCommands
        const teams = yield* TeamCommands
        const of = { workspaceId: space.workspaceId, visionId: space.visionId, actor: space.ada }

        yield* visions.update({ ...of, visibility: 'private' })
        yield* visions.addMember({ ...of, userId: UserId.make(space.bob.id) })

        const bugs = yield* measureOf(space, 'open_bugs')
        const hidden = yield* privateTeam(space, 'Hidden')

        yield* task(space, { projectId: space.missionId })
        yield* task(space, { projectId: space.missionId, outcome: 'bug', teamId: hidden.id })

        const bob = {
          workspaceId: space.workspaceId,
          teamId: hidden.id,
          userId: UserId.make(space.bob.id),
          actor: space.ada
        }

        yield* hours(1)
        yield* teams.addMember(bob)
        expect(yield* valuesOf(space, bugs.id)).toEqual([0, 1])

        // Bob can no longer see the count with the Team's bug, and the count without it is the one shown.
        yield* hours(1)
        yield* teams.removeMember(bob)
        expect(yield* valuesOf(space, bugs.id)).toEqual([0])
      })
    )

    it.effect('shows no value computed from a private Mission once a reader of the Vision cannot see it', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Widened')
        const visions = yield* VisionCommands
        const of = { workspaceId: space.workspaceId, visionId: space.visionId, actor: space.ada }

        yield* visions.update({ ...of, visibility: 'private' })

        const bugs = yield* measureOf(space, 'open_bugs')
        const secret = yield* privateMission(space, 'Secret')

        yield* task(space, { projectId: space.missionId })
        yield* hours(1)
        yield* task(space, { projectId: secret.id, outcome: 'bug' })
        expect(yield* valuesOf(space, bugs.id)).toEqual([0, 1])

        yield* hours(1)
        yield* visions.update({ ...of, visibility: 'workspace' })

        // The count with the private Mission is gone, and moved from no value it showed.
        expect(yield* valuesOf(space, bugs.id)).toEqual([0])
        expect(movesOf(bugs.id)).toEqual([1])
      })
    )

    it.effect('records nothing when the recomputed value equals the newest, and once for a trigger handled twice', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Once')
        const bugs = yield* measureOf(space, 'open_bugs')
        const catalog = yield* CatalogMeasures
        const work = yield* task(space, { projectId: space.missionId, outcome: 'bug' })
        const scope = [{ kind: 'task', taskId: work.id }] as const

        const fact = (key: string) =>
          Effect.map(Clock.currentTimeMillis, now => ({ key, at: new Date(now), measures: ['open_bugs'] as const }))

        const noOp = yield* fact('no-op')

        // Equal to the newest: nothing.
        yield* catalog.recompute(scope, noOp)
        expect(yield* valuesOf(space, bugs.id)).toEqual([1])

        yield* (yield* PgClient.PgClient)`UPDATE tasks SET state_category = 'canceled' WHERE id = ${work.id}`

        // Handled once already, though it recorded nothing then.
        yield* catalog.recompute(scope, noOp)
        expect(yield* valuesOf(space, bugs.id)).toEqual([1])

        const closed = yield* fact('closed')

        yield* catalog.recompute(scope, closed)
        yield* catalog.recompute(scope, closed)

        expect(yield* valuesOf(space, bugs.id)).toEqual([1, 0])
        expect(movesOf(bugs.id)).toEqual([0])
      })
    )

    it.effect('refuses setting window or record by a member who is neither the owner nor an admin', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Settings')
        const measures = yield* VisionMeasures
        const shipped = yield* measureOf(space, 'released_tasks')
        const of = { workspaceId: space.workspaceId, visionId: space.visionId, measureId: shipped.id }
        const schedule = { cron: '0 * * * *', timezone: 'UTC' }

        expect(
          yield* Effect.flip(measures.update({ ...of, actor: space.bob, window: { seconds: 3600 } }))
        ).toBeInstanceOf(MeasuresNotAllowed)
        expect(yield* Effect.flip(measures.update({ ...of, actor: space.bob, record: schedule }))).toBeInstanceOf(
          MeasuresNotAllowed
        )
        yield* measures.update({ ...of, actor: space.grace, window: { seconds: 2 * 3600 } })

        const set = yield* measures.update({ ...of, actor: space.ada, record: schedule })

        expect(set).toMatchObject({ window: { seconds: 7200 }, record: { scheduleId: expect.any(String) } })

        // A Schedule records it, so a change in its data alone does not.
        yield* task(space, { projectId: space.missionId })
        expect(yield* valuesOf(space, shipped.id)).toEqual([])

        expect(yield* measures.update({ ...of, actor: space.ada, record: 'auto', window: 'auto' })).toMatchObject({
          window: 'auto',
          record: 'auto'
        })
      })
    )

    it.effect('starts the auto window when the Vision last became active, after a pause and resume', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Resume')
        const lead = yield* measureOf(space, 'task_lead_time')
        const visions = yield* VisionCommands
        const of = { workspaceId: space.workspaceId, visionId: space.visionId, actor: space.ada }
        const first = yield* task(space, { projectId: space.missionId })
        const second = yield* task(space, { projectId: space.missionId })

        yield* move(space, first.id, space.pickup)
        yield* hours(5)
        yield* move(space, first.id, space.done)
        yield* hours(1)
        yield* visions.update({ ...of, status: 'paused' })
        yield* hours(1)
        yield* visions.update({ ...of, status: 'active' })

        const [resumed] = yield* (yield* PgClient.PgClient)<{
          at: number
        }>`SELECT extract(epoch FROM last_activated_at)::float8 * 1000 AS at FROM visions WHERE id = ${space.visionId}`

        expect(Number(resumed?.at)).toBe(yield* Clock.currentTimeMillis)

        yield* move(space, second.id, space.pickup)
        yield* hours(1)
        yield* move(space, second.id, space.done)

        // The first Task's five hours are before the new window.
        expect(yield* valuesOf(space, lead.id)).toEqual([5, 1])
      })
    )
    it.effect('an empty readable Mission joining or leaving the Vision recomputes it', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Empty')
        const shipped = yield* measureOf(space, 'released_tasks')
        const visions = yield* VisionCommands
        const work = yield* task(space, { projectId: space.missionId })

        const empty = yield* (yield* MissionCommands).create({
          workspaceId: space.workspaceId,
          name: 'Empty',
          actor: space.ada
        })

        const of = { workspaceId: space.workspaceId, visionId: space.visionId, projectId: empty.id, actor: space.ada }

        yield* update(space, shipped.id, { window: { seconds: 3600 } })
        yield* releaseRow(space, work.id, space.missionId)
        yield* visions.linkProject(of)
        yield* hours(2)
        yield* visions.unlinkProject(of)

        expect(yield* valuesOf(space, shipped.id)).toEqual([0, 1, 0])
      })
    )

    it.effect('a released Task’s Team becoming readable counts the release in the Mission it records', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Release team')
        const visions = yield* VisionCommands
        const teams = yield* TeamCommands
        const of = { workspaceId: space.workspaceId, visionId: space.visionId, actor: space.ada }

        yield* visions.update({ ...of, visibility: 'private' })
        yield* visions.addMember({ ...of, userId: UserId.make(space.bob.id) })

        const shipped = yield* measureOf(space, 'released_tasks')
        const hidden = yield* privateTeam(space, 'Hidden')

        const elsewhere = yield* (yield* MissionCommands).create({
          workspaceId: space.workspaceId,
          name: 'Elsewhere',
          actor: space.ada
        })

        const work = yield* task(space, { projectId: space.missionId, teamId: hidden.id })

        yield* releaseRow(space, work.id, space.missionId)
        yield* (yield* TaskCommands).plan({
          workspaceId: space.workspaceId,
          taskId: work.id,
          projectId: elsewhere.id,
          actor: space.ada
        })
        expect(yield* valuesOf(space, shipped.id)).toEqual([])

        const bob = {
          workspaceId: space.workspaceId,
          teamId: hidden.id,
          userId: UserId.make(space.bob.id),
          actor: space.ada
        }

        yield* hours(1)
        yield* teams.addMember(bob)
        expect(yield* valuesOf(space, shipped.id)).toEqual([1])

        yield* hours(1)
        yield* teams.removeMember(bob)
        expect(yield* valuesOf(space, shipped.id)).toEqual([0])

        yield* hours(1)
        yield* (yield* TaskCommands).moveToTeam({
          workspaceId: space.workspaceId,
          taskId: work.id,
          teamId: space.teamId,
          actor: space.ada
        })
        expect(yield* valuesOf(space, shipped.id)).toEqual([0, 1])
      })
    )

    it.effect('a new reader of a private Vision who sees all it counted records nothing', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Same readers')
        const visions = yield* VisionCommands
        const of = { workspaceId: space.workspaceId, visionId: space.visionId, actor: space.ada }
        const shipped = yield* measureOf(space, 'released_tasks')
        const work = yield* task(space, { projectId: space.missionId })

        yield* update(space, shipped.id, { window: { seconds: 3600 } })
        yield* releaseRow(space, work.id, space.missionId)
        // Ada alone reads it now, and sees all she did.
        yield* visions.update({ ...of, visibility: 'private' })
        expect(yield* valuesOf(space, shipped.id)).toEqual([0])

        yield* task(space, { projectId: space.missionId })
        expect(yield* valuesOf(space, shipped.id)).toEqual([0, 1])

        yield* hours(2)
        yield* visions.addMember({ ...of, userId: UserId.make(space.bob.id) })
        expect(yield* valuesOf(space, shipped.id)).toEqual([0, 1])
      })
    )
    it.effect(
      'counts a release only while every reader of the Vision sees the Release and ChangeRequests it came from',
      () =>
        Effect.gen(function* () {
          const space = yield* workspace('Delivered')
          const shipped = yield* measureOf(space, 'released_tasks')
          const hidden = yield* privateTeam(space, 'Hidden')
          const teams = yield* TeamCommands
          const moving = yield* task(space, { projectId: space.missionId, teamId: hidden.id })

          yield* task(space, { projectId: space.missionId })
          expect(yield* valuesOf(space, shipped.id)).toEqual([0])

          yield* hours(1)
          yield* deliveredRow(space, moving.id, { releaseTeamId: hidden.id })
          // The Task leaves the private Team; the Release it shipped in stays there.
          yield* (yield* TaskCommands).moveToTeam({
            workspaceId: space.workspaceId,
            taskId: moving.id,
            teamId: space.teamId,
            actor: space.ada
          })

          const linked = yield* task(space, { projectId: space.missionId })

          yield* hours(1)
          yield* deliveredRow(space, linked.id, { changeTeamId: hidden.id })
          expect(yield* valuesOf(space, shipped.id)).toEqual([0])
          expect(movesOf(shipped.id)).toEqual([])

          yield* hours(1)
          yield* teams.setVisibility({
            workspaceId: space.workspaceId,
            teamId: hidden.id,
            visibility: 'workspace',
            actor: space.ada
          })
          expect(yield* valuesOf(space, shipped.id)).toEqual([0, 2])
        })
    )

    it.effect('counts a release whatever open or unlinked ChangeRequests of a private Team its Task has', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Other changes')
        const shipped = yield* measureOf(space, 'released_tasks')
        const hidden = yield* privateTeam(space, 'Hidden')
        const opened = yield* task(space, { projectId: space.missionId })
        const unlinked = yield* task(space, { projectId: space.missionId })

        yield* hours(1)
        yield* deliveredRow(space, opened.id, { changeTeamId: hidden.id, changeStatus: 'open' })
        yield* deliveredRow(space, unlinked.id, { changeTeamId: hidden.id, unlinked: true })
        yield* task(space, { projectId: space.missionId })

        expect(yield* valuesOf(space, shipped.id)).toEqual([0, 1, 2])
      })
    )

    it.effect(
      'reads a Build as its readers do: a failed Child Run of a Task in a private Mission leaves it succeeded',
      () =>
        Effect.gen(function* () {
          const space = yield* workspace('Child mission')
          const rate = yield* measureOf(space, 'build_finish_rate')
          const secret = yield* privateMission(space, 'Secret')
          const work = yield* task(space, { projectId: space.missionId })
          const called = yield* task(space, { projectId: secret.id })
          const buildId = yield* runOf(space, { taskId: work.id, status: 'completed' })

          yield* runOf(space, { taskId: called.id, status: 'failed', parentRunId: buildId })
          yield* ended(space, { taskId: work.id, runId: buildId, key: 'child-mission' })

          expect(yield* valuesOf(space, rate.id)).toEqual([100])
        })
    )

    it.effect('keeps each value with only its own sources, so hiding a Build’s Team hides no bug count', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Own sources')
        const bugs = yield* measureOf(space, 'open_bugs')
        const rate = yield* measureOf(space, 'build_finish_rate')
        const teams = yield* TeamCommands

        const former = yield* teams.create({
          workspaceId: space.workspaceId,
          name: 'Former',
          creator: UserId.make(space.ada.id),
          actor: space.ada
        })

        const work = yield* task(space, { projectId: space.missionId })

        yield* runOf(space, { taskId: work.id, status: 'failed', teamId: former.id })
        yield* hours(1)
        // Retyped as a Bug, which records every measure at once.
        yield* (yield* TaskCommands).setType({
          workspaceId: space.workspaceId,
          taskId: work.id,
          typeId: yield* bugTypeOf(space),
          actor: space.ada
        })
        expect(yield* valuesOf(space, bugs.id)).toEqual([0, 1])
        expect(yield* valuesOf(space, rate.id)).toEqual([0])

        yield* teams.setVisibility({
          workspaceId: space.workspaceId,
          teamId: former.id,
          visibility: 'private',
          actor: space.ada
        })

        expect(yield* valuesOf(space, rate.id)).toEqual([])
        expect(yield* valuesOf(space, bugs.id)).toEqual([0, 1])
      })
    )

    it.effect('recomputes when the Vision’s readers change what they see at any depth below a Build', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Deep')
        const visions = yield* VisionCommands
        const of = { workspaceId: space.workspaceId, visionId: space.visionId, actor: space.ada }

        yield* visions.update({ ...of, visibility: 'private' })

        const rate = yield* measureOf(space, 'build_finish_rate')
        const hidden = yield* privateTeam(space, 'Hidden')
        const work = yield* task(space, { projectId: space.missionId })
        const failed = yield* runOf(space, { taskId: work.id, status: 'failed' })

        yield* ended(space, { taskId: work.id, runId: failed, key: 'failed' })

        const buildId = yield* runOf(space, { taskId: work.id, status: 'completed' })
        const childId = yield* runOf(space, { taskId: work.id, status: 'completed', parentRunId: buildId })

        // Ada, the Vision's one reader, sees the Team of the Run that left work unsettled: the Build is partial.
        yield* runOf(space, {
          taskId: work.id,
          status: 'completed',
          parentRunId: childId,
          teamId: hidden.id,
          unsettled: true
        })
        yield* hours(1)
        yield* ended(space, { taskId: work.id, runId: buildId, key: 'partial' })
        expect(yield* valuesOf(space, rate.id)).toEqual([0])

        yield* hours(1)
        yield* visions.update({ ...of, visibility: 'workspace' })
        expect(yield* valuesOf(space, rate.id)).toEqual([0, 50])
      })
    )

    it.effect('recomputes build_finish_rate when a failed Build resumed ends partial, taking its failure back', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Resumed')
        const rate = yield* measureOf(space, 'build_finish_rate')
        const work = yield* task(space, { projectId: space.missionId })
        const succeeded = yield* runOf(space, { taskId: work.id, status: 'completed' })

        yield* ended(space, { taskId: work.id, runId: succeeded, key: 'succeeded' })

        const failed = yield* runOf(space, { taskId: work.id, status: 'failed' })

        yield* ended(space, { taskId: work.id, runId: failed, key: 'failed' })
        expect(yield* valuesOf(space, rate.id)).toEqual([100, 50])

        yield* hours(1)
        yield* (yield* PgClient.PgClient)`UPDATE runs SET status = 'completed', output_json = '{"unsettled":["The docs"]}'::jsonb, completed_at = (${atOf(yield* Clock.currentTimeMillis)}::timestamptz AT TIME ZONE 'UTC') WHERE id = ${failed}`
        yield* ended(space, { taskId: work.id, runId: failed, key: 'partial' })

        expect(yield* valuesOf(space, rate.id)).toEqual([100, 50, 100])
      })
    )

    it.effect('records nothing for a Schedule fire handled after a change it cannot read as of the fire', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Late fire')
        const bugs = yield* measureOf(space, 'open_bugs')
        const fireAt = yield* recordingSchedule(space, bugs.id)
        const feature = yield* task(space, { projectId: space.missionId })

        yield* hours(1)

        const fire = new Date(yield* Clock.currentTimeMillis)

        // Retyped as a Bug three minutes after the fire, before the fire is handled.
        yield* TestClock.adjust('3 minutes')
        yield* (yield* TaskCommands).setType({
          workspaceId: space.workspaceId,
          taskId: feature.id,
          typeId: yield* bugTypeOf(space),
          actor: space.ada
        })

        yield* fireAt('late', fire)
        expect(yield* valuesOf(space, bugs.id)).toEqual([])

        yield* hours(1)
        yield* fireAt('next', yield* now)
        expect(yield* valuesOf(space, bugs.id)).toEqual([1])
      })
    )

    it.effect('takes lead time to the move into completed, not a later move between completed states', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Shipped')
        const lead = yield* measureOf(space, 'task_lead_time')
        const shippedState = WorkflowStateId.make(createId())

        yield* (yield* PgClient.PgClient)`INSERT INTO workflow_states (id, team_id, name, category, position, color)
          VALUES (${shippedState}, ${space.teamId}, 'Shipped', 'completed', 99, '#000000')`

        const first = yield* task(space, { projectId: space.missionId })
        const second = yield* task(space, { projectId: space.missionId })

        yield* move(space, first.id, space.pickup)
        yield* hours(2)
        yield* move(space, first.id, space.done)
        yield* hours(24)
        yield* move(space, first.id, shippedState)
        yield* move(space, second.id, space.pickup)
        yield* hours(4)
        yield* move(space, second.id, space.done)

        expect(yield* valuesOf(space, lead.id)).toEqual([2, 3])
      })
    )

    it.effect('marks no trigger handled for a Vision without a Mission, so none reads as a missed value', () =>
      Effect.gen(function* () {
        const space = yield* emptyVision(yield* workspace('No Mission'))
        const bugs = yield* measureOf(space, 'open_bugs')
        const shipped = yield* measureOf(space, 'released_tasks')

        yield* activate(space)
        expect([...(yield* handledOf(bugs.id)), ...(yield* handledOf(shipped.id))]).toEqual([])

        const mission = yield* unlinkedMission(space, 'Joined unseen')

        // Joined without Kitman recomputing.
        yield* (yield* PgClient.PgClient)`UPDATE missions SET vision_id = ${space.visionId} WHERE id = ${mission.id}`
        expect(yield* awaitedOf(space, bugs.id)).toEqual({ reason: 'no_change' })
        expect(yield* awaitedOf(space, shipped.id)).toEqual({ reason: 'no_change' })

        yield* hours(1)
        yield* task(space, { projectId: mission.id })
        expect(yield* valuesOf(space, bugs.id)).toEqual([0])
        expect(yield* valuesOf(space, shipped.id)).toEqual([0])
      })
    )

    for (const { source, happen, value, overdueReason } of [
      {
        source: 'build_finish_rate',
        happen: (space: Space, taskId: TaskId) => Effect.asVoid(runOf(space, { taskId, status: 'completed' })),
        value: 100,
        overdueReason:
          "A finished Build of a Task in this Vision's visible Missions fell in the window, so a value should have been recorded."
      },
      {
        source: 'released_tasks',
        happen: (space: Space, taskId: TaskId, missionId: MissionId) => releaseRow(space, taskId, missionId),
        value: 1,
        overdueReason:
          "A full Release of a Task in this Vision's visible Missions fell in the window, so a value should have been recorded."
      }
    ] as const) {
      it.effect(`awaits the next fire for ${source} after one skipped for a change it could not read`, () =>
        Effect.gen(function* () {
          const space = yield* workspace(`Skipped ${source}`)
          const measure = yield* measureOf(space, source)
          const fireAt = yield* recordingSchedule(space, measure.id)
          const work = yield* task(space, { projectId: space.missionId })
          const unplanned = yield* task(space, {})

          expect(yield* awaitedOf(space, measure.id)).toEqual({ reason: 'awaiting_schedule' })

          yield* hours(1)
          yield* happen(space, work.id, space.missionId)
          yield* hours(1)

          const fire = yield* now

          yield* TestClock.adjust('3 minutes')
          yield* plan(space, unplanned.id, space.missionId)
          yield* fireAt('late', fire)
          // Handled already, whatever a retry could read.
          yield* fireAt('late', yield* now)

          expect(yield* handledOf(measure.id)).toEqual(['schedule-skipped-late'])
          expect(yield* valuesOf(space, measure.id)).toEqual([])
          expect(yield* awaitedOf(space, measure.id)).toEqual({ reason: 'awaiting_schedule' })

          yield* hours(1)
          yield* fireAt('next', yield* now)
          expect(yield* valuesOf(space, measure.id)).toEqual([value])
        })
      )

      it.effect(`awaits the next fire for ${source} after one on a Vision without a Mission`, () =>
        Effect.gen(function* () {
          const space = yield* emptyVision(yield* workspace(`Empty ${source}`))
          const measure = yield* measureOf(space, source)
          const fireAt = yield* recordingSchedule(space, measure.id)

          yield* activate(space)
          yield* hours(1)
          yield* fireAt('empty', yield* now)

          expect(yield* handledOf(measure.id)).toEqual(['schedule-skipped-empty'])
          expect(yield* awaitedOf(space, measure.id)).toEqual({ reason: 'awaiting_schedule' })

          yield* hours(1)

          const mission = yield* unlinkedMission(space, 'Joined')

          yield* link(space, mission.id)

          const work = yield* task(space, { projectId: mission.id })

          yield* happen(space, work.id, mission.id)
          expect(yield* awaitedOf(space, measure.id)).toEqual({ reason: 'awaiting_schedule' })

          yield* hours(1)
          yield* fireAt('next', yield* now)
          expect(yield* valuesOf(space, measure.id)).toEqual([value])
        })
      )

      it.effect(`reads ${source} as overdue when a fire after its change left no value, until a Mission joins`, () =>
        Effect.gen(function* () {
          const space = yield* workspace(`Missed ${source}`)
          const measure = yield* measureOf(space, source)
          const fireAt = yield* recordingSchedule(space, measure.id)
          const work = yield* task(space, { projectId: space.missionId })

          yield* hours(1)
          yield* happen(space, work.id, space.missionId)
          yield* hours(1)
          yield* fireAt('missed', yield* now)
          expect(yield* valuesOf(space, measure.id)).toEqual([value])

          yield* loseValues(measure.id)
          expect(yield* handledOf(measure.id)).toEqual(['schedule-missed'])
          expect(yield* awaitedOf(space, measure.id)).toEqual({ reason: 'overdue', overdueReason })

          yield* hours(1)
          yield* link(space, (yield* unlinkedMission(space, 'Joined')).id)
          expect(yield* awaitedOf(space, measure.id)).toEqual({ reason: 'awaiting_schedule' })
        })
      )
    }

    it.effect('awaits the next fire for a Build that finished after the last one, which found none', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Later build')
        const rate = yield* measureOf(space, 'build_finish_rate')
        const fireAt = yield* recordingSchedule(space, rate.id)
        const work = yield* task(space, { projectId: space.missionId })

        yield* hours(1)
        yield* fireAt('first', yield* now)
        expect(yield* handledOf(rate.id)).toEqual(['schedule-first'])
        expect(yield* awaitedOf(space, rate.id)).toEqual({ reason: 'no_change' })

        yield* hours(1)
        yield* runOf(space, { taskId: work.id, status: 'completed' })
        expect(yield* awaitedOf(space, rate.id)).toEqual({ reason: 'awaiting_schedule' })

        // The first fire is handled already, so handling it again records nothing.
        yield* fireAt('first', yield* now)
        expect(yield* valuesOf(space, rate.id)).toEqual([])
      })
    )

    for (const { joining, join } of [
      { joining: 'a Mission linked', join: (space: Space, _: TaskId, missionId: MissionId) => link(space, missionId) },
      {
        joining: 'a Task planned',
        join: (space: Space, taskId: TaskId) => plan(space, taskId, space.missionId)
      }
    ])
      it.effect(`never reads a fire as missing a Build that ${joining} after it brought`, () =>
        Effect.gen(function* () {
          const space = yield* workspace(`After ${joining}`)
          const rate = yield* measureOf(space, 'build_finish_rate')
          const fireAt = yield* recordingSchedule(space, rate.id)
          const idle = yield* unlinkedMission(space, 'Idle')
          const built = yield* unlinkedMission(space, 'Built')
          const idleWork = yield* task(space, { projectId: idle.id })
          const builtWork = yield* task(space, { projectId: built.id })

          yield* hours(1)
          yield* runOf(space, { taskId: builtWork.id, status: 'completed' })
          yield* hours(1)
          yield* fireAt('before', yield* now)
          expect(yield* handledOf(rate.id)).toEqual(['schedule-before'])

          yield* hours(1)
          yield* join(space, idleWork.id, idle.id)
          expect(yield* awaitedOf(space, rate.id)).toEqual({ reason: 'no_change' })

          yield* hours(1)
          yield* join(space, builtWork.id, built.id)
          expect(yield* awaitedOf(space, rate.id)).toEqual({ reason: 'awaiting_schedule' })
        })
      )

    it.effect('records open_bugs on the first Bug Task planned into, retyped, closed or reopened in the Vision', () =>
      Effect.gen(function* () {
        const planned = yield* workspace('First planned')
        const plannedBugs = yield* measureOf(planned, 'open_bugs')
        const outside = yield* task(planned, { outcome: 'bug' })

        expect(yield* valuesOf(planned, plannedBugs.id)).toEqual([])
        yield* plan(planned, outside.id, planned.missionId)
        expect(yield* valuesOf(planned, plannedBugs.id)).toEqual([1])

        const retyped = yield* workspace('First retyped')
        const feature = yield* task(retyped, { projectId: retyped.missionId })
        const retypedBugs = yield* measureOf(retyped, 'open_bugs')

        yield* (yield* TaskCommands).setType({
          workspaceId: retyped.workspaceId,
          taskId: feature.id,
          typeId: yield* bugTypeOf(retyped),
          actor: retyped.ada
        })
        expect(yield* valuesOf(retyped, retypedBugs.id)).toEqual([1])

        const closed = yield* workspace('First closed')
        const bug = yield* task(closed, { projectId: closed.missionId, outcome: 'bug' })
        const closedBugs = yield* measureOf(closed, 'open_bugs')

        yield* move(closed, bug.id, closed.done)
        expect(yield* valuesOf(closed, closedBugs.id)).toEqual([0])

        const reopened = yield* workspace('First reopened')
        const fixed = yield* task(reopened, { projectId: reopened.missionId, outcome: 'bug' })

        yield* move(reopened, fixed.id, reopened.done)

        const reopenedBugs = yield* measureOf(reopened, 'open_bugs')

        yield* hours(1)
        yield* move(reopened, fixed.id, reopened.started)
        expect(yield* valuesOf(reopened, reopenedBugs.id)).toEqual([1])
      })
    )

    it.effect('records no open_bugs for a first Bug Task without a Mission, or in an unlinked or hidden one', () =>
      Effect.gen(function* () {
        const space = yield* workspace('Bugs elsewhere')
        const secret = yield* privateMission(space, 'Secret')
        const bugs = yield* measureOf(space, 'open_bugs')
        const unlinked = yield* unlinkedMission(space, 'Unlinked')

        yield* task(space, { outcome: 'bug' })
        yield* task(space, { projectId: unlinked.id, outcome: 'bug' })
        yield* task(space, { projectId: secret.id, outcome: 'bug' })

        expect(yield* valuesOf(space, bugs.id)).toEqual([])
      })
    )

    it.effect('records the first task_lead_time only once a Task that was picked up completes', () =>
      Effect.gen(function* () {
        const space = yield* workspace('First lead')
        const lead = yield* measureOf(space, 'task_lead_time')
        const unpicked = yield* task(space, { projectId: space.missionId })
        const picked = yield* task(space, { projectId: space.missionId })

        yield* move(space, unpicked.id, space.done)
        expect(yield* valuesOf(space, lead.id)).toEqual([])

        yield* move(space, picked.id, space.pickup)
        yield* hours(3)
        yield* move(space, picked.id, space.done)
        expect(yield* valuesOf(space, lead.id)).toEqual([3])
      })
    )
  })
})
