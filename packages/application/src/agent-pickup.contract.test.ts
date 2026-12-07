import { PgClient } from '@effect/sql-pg'
import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  members,
  notifications,
  organizations,
  missions as projects,
  repoBindings,
  runs,
  taskTypes,
  teamDeliverySettings,
  users
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import {
  PickupRetry,
  MissionCommands as ProjectCommands,
  TaskCommands,
  TaskQueries,
  TaskTypeCommands,
  TeamCommands
} from '@kitman/tasks/application'
import { TaskTypeId, UserId, type Actor, type MissionId as ProjectId, type Task } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { admitIn } from './program-run.store'
import { ProgramEvents, ProgramEventsLive } from './program-events'
import { RunLauncherLive } from './run-launcher'
import { TaskEventAdmissionLive } from './task-events'

const admin: Actor = { type: 'system', id: 'contract-test' }

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `agent-pickup-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const orchestration = Layer.merge(TaskEventAdmissionLive, RunLauncherLive).pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const noticed = NotificationsPgLive.pipe(Layer.provide(client))

const runtime = ManagedRuntime.make(
  Layer.mergeAll(
    database,
    TasksLive.pipe(Layer.provide(orchestration)),
    ProgramEventsLive.pipe(Layer.provide(Layer.merge(database, noticed)))
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

const buildManifest = (checkout: 'write' | 'none') => ({
  id: 'build',
  capabilities: [],
  checkout,
  input: {
    type: 'object',
    properties: { taskId: { type: 'string' }, deliversTo: { type: 'object' } },
    required: ['taskId']
  }
})

/** A Workspace with Ada and Bob, a first Team owning a repository (or the Workspace owning it, or none), and Build and Research deployed. */
const workspace = (
  name: string,
  options: { readonly build?: 'write' | 'none'; readonly repository?: 'team' | 'workspace' | 'none' } = {}
) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const bob = UserId.make(`${workspaceId}-bob`)
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })

      for (const person of [ada, bob]) {
        yield* db.insert(users).values({ id: person, name: person, email: `${person}@example.com` })
        yield* db
          .insert(members)
          .values({ id: `${person}-member`, organizationId: workspaceId, userId: person, createdAt: now })
      }

      for (const [loopSlug, manifest] of [
        ['build', buildManifest(options.build ?? 'write')],
        ['research', { id: 'research', capabilities: [], checkout: 'none', input: buildManifest('none').input }]
      ] as const)
        yield* deployedLoop({
          workspaceId,
          digest: digestSha256(`${workspaceId}:${loopSlug}`, 'hex'),
          loopSlug,
          manifest,
          bundle: loopSlug
        })

      const as = (person: UserId): Actor => ({ type: 'human', id: person })
      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })
      const teamId = team.id
      const repoBindingId = `${workspaceId}-repo`

      const bindRepository = (owner: 'team' | 'workspace') =>
        db.insert(repoBindings).values({
          id: repoBindingId,
          workspaceId,
          ...(owner === 'workspace' ? undefined : { teamId }),
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: workspaceId,
          name: 'platform',
          defaultTargetBranch: 'master',
          createdAt: now,
          updatedAt: now
        })

      if (options.repository !== 'none') yield* bindRepository(options.repository ?? 'team')

      const stateNamed = (stateName: string) => {
        const found = team.states.find(state => state.name === stateName)

        if (found === undefined) throw new Error(`no ${stateName}`)

        return found.id
      }

      const typeNamed = (typeName: string) =>
        Effect.map(
          db
            .select({ id: taskTypes.id })
            .from(taskTypes)
            .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.name, typeName))),
          ([type]) => TaskTypeId.make(type?.id ?? '')
        )

      const newTask = (input: {
        readonly type: string
        readonly repository?: boolean
        readonly state?: string
        readonly actor?: Actor
        readonly projectId?: ProjectId
      }) =>
        Effect.flatMap(typeNamed(input.type), typeId =>
          Effect.flatMap(TaskCommands, commands =>
            commands.create({
              workspaceId,
              teamId: team.id,
              ...(input.repository === true ? { repoBindingId } : undefined),
              ...(input.state === undefined ? undefined : { stateId: stateNamed(input.state) }),
              ...(input.projectId === undefined ? undefined : { projectId: input.projectId }),
              title: `A ${input.type}`,
              typeId,
              origin: { kind: 'manual' },
              actor: input.actor ?? as(bob)
            })
          )
        )

      const move = (task: Task, stateName: string, by: UserId = ada) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({ workspaceId, taskId: task.id, stateId: stateNamed(stateName), actor: as(by) })
        ).pipe(Effect.orDie)

      const runsOf = (task: Task) =>
        db
          .select({
            loopId: runs.loopId,
            teamId: runs.teamId,
            status: runs.status,
            inputJson: runs.inputJson,
            triggerJson: runs.triggerJson
          })
          .from(runs)
          .where(eq(runs.taskId, task.id))

      const blocked = (task: Task) =>
        db
          .select({
            recipient: notifications.recipientUserId,
            payload: notifications.payloadJson,
            resolvedAt: notifications.resolvedAt
          })
          .from(notifications)
          .where(
            and(
              eq(notifications.subjectKind, 'task'),
              eq(notifications.subjectId, task.id),
              eq(notifications.kind, 'start_blocked')
            )
          )

      /** What `loops.automaticStarts` lists for the Team, oldest first. */
      const automaticStarts = Effect.map(
        Effect.flatMap(ProgramEvents, events => events.starts({ workspaceId, teamId })),
        starts =>
          starts.toReversed().map(({ eventType, loop, runId, rejection }) => ({ eventType, loop, runId, rejection }))
      )

      const runIdsOf = (task: Task) =>
        Effect.map(db.select({ id: runs.id }).from(runs).where(eq(runs.taskId, task.id)), rows =>
          rows.map(row => row.id)
        )

      const deleteState = (stateName: string, replacement: string) =>
        Effect.flatMap(TeamCommands, commands =>
          commands.deleteState({
            workspaceId,
            teamId: team.id,
            stateId: stateNamed(stateName),
            replacementStateId: stateNamed(replacement),
            actor: as(ada)
          })
        ).pipe(Effect.orDie)

      return {
        workspaceId,
        teamId,
        repoBindingId,
        bindRepository,
        ada,
        bob,
        team,
        newTask,
        move,
        deleteState,
        runsOf,
        blocked,
        stateNamed,
        automaticStarts,
        runIdsOf
      }
    })
  )

contract('agent pickup on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect('admits Build for a Bug moved to Ready for agents, in the move’s transaction, owned by the mover', () =>
    Effect.gen(function* () {
      const { ada, teamId, newTask, move, runsOf } = yield* workspace('Bug')

      const rolledBack = yield* run(newTask({ type: 'Bug' }))

      yield* run(
        Effect.flatMap(PgClient.PgClient, sql =>
          sql.withTransaction(Effect.andThen(move(rolledBack, 'Ready for agents'), Effect.fail('rolled back')))
        ).pipe(Effect.ignore)
      )

      expect(yield* run(runsOf(rolledBack))).toEqual([])

      const bug = yield* run(newTask({ type: 'Bug' }))
      const moved = yield* run(move(bug, 'Ready for agents'))
      const started = yield* run(runsOf(bug))

      expect(started).toMatchObject([{ loopId: 'build', teamId, status: 'running', inputJson: { taskId: bug.id } }])
      expect(started[0]?.triggerJson.metadata.requestedByUserId).toBe(ada)
      expect(moved.stateId).not.toBe(bug.stateId)
    })
  )

  it.effect('admits Research for an Investigation in its Team, which needs no repository', () =>
    Effect.gen(function* () {
      const { teamId, newTask, move, runsOf, blocked } = yield* workspace('Investigation', { repository: 'none' })
      const investigation = yield* run(newTask({ type: 'Investigation' }))

      yield* run(move(investigation, 'Ready for agents'))

      expect(yield* run(runsOf(investigation))).toMatchObject([{ loopId: 'research', teamId }])
      expect(yield* run(blocked(investigation))).toEqual([])
    })
  )

  it.effect('starts nothing for a Task that already has an unfinished Run', () =>
    Effect.gen(function* () {
      const { newTask, move, runsOf, runIdsOf, blocked, automaticStarts } = yield* workspace('Running')
      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Ready for agents'))
      yield* run(move(bug, 'Todo'))
      yield* run(move(bug, 'Ready for agents'))

      const [first] = yield* run(runIdsOf(bug))

      expect(yield* run(runsOf(bug))).toHaveLength(1)
      expect(yield* run(blocked(bug))).toEqual([])
      expect(yield* run(automaticStarts)).toEqual([
        { eventType: 'task.picked_up', loop: 'build', runId: first, rejection: undefined },
        {
          eventType: 'task.picked_up',
          loop: 'build',
          runId: undefined,
          rejection: `${bug.key} already has Run ${first}, which has not settled`
        }
      ])
    })
  )

  it.effect('starts Build for a Task created in Ready for agents, and lists the start as automatic', () =>
    Effect.gen(function* () {
      const { ada, teamId, newTask, runsOf, runIdsOf, automaticStarts } = yield* workspace('Created')
      const bug = yield* run(newTask({ type: 'Bug', state: 'Ready for agents', actor: { type: 'human', id: ada } }))
      const started = yield* run(runsOf(bug))

      expect(started).toMatchObject([{ loopId: 'build', teamId, status: 'running', inputJson: { taskId: bug.id } }])
      expect(started[0]?.triggerJson.metadata.requestedByUserId).toBe(ada)
      expect(yield* run(automaticStarts)).toEqual([
        { eventType: 'task.picked_up', loop: 'build', runId: (yield* run(runIdsOf(bug)))[0], rejection: undefined }
      ])
    })
  )

  it.effect('starts a Task created in Ready for agents with a Project toward where that Project delivers', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, newTask, runsOf } = yield* workspace('Projected')
      const actor: Actor = { type: 'human', id: ada }

      const project = yield* run(
        Effect.gen(function* () {
          const made = yield* (yield* ProjectCommands).create({ workspaceId, actor, name: '0.11.0' })

          yield* (yield* KitmanDb)
            .update(projects)
            .set({ deliveryTarget: 'epic_branch' })
            .where(eq(projects.id, made.id))

          return made
        }).pipe(Effect.orDie)
      )

      const bug = yield* run(newTask({ type: 'Bug', state: 'Ready for agents', actor, projectId: project.id }))

      expect(yield* run(runsOf(bug))).toMatchObject([
        { loopId: 'build', inputJson: { deliversTo: { target: 'epic_branch', layer: 'mission' } } }
      ])
    })
  )

  it.effect('tells the Team and records why when nobody would own a Task an agent hands to agents', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, newTask, runsOf, blocked, stateNamed, automaticStarts } = yield* workspace('Unowned')
      const agent: Actor = { type: 'agent', id: 'an-agent' }
      const bug = yield* run(newTask({ type: 'Bug', actor: agent }))

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({ workspaceId, taskId: bug.id, stateId: stateNamed('Ready for agents'), actor: agent })
        ).pipe(Effect.orDie)
      )

      expect(yield* run(runsOf(bug))).toEqual([])
      expect(yield* run(blocked(bug))).toMatchObject([{ recipient: ada, payload: { missing: ['owner'] } }])
      expect(yield* run(automaticStarts)).toEqual([
        {
          eventType: 'task.picked_up',
          loop: 'build',
          runId: undefined,
          rejection: `${bug.key} has nobody to own its Run: no person moved it or is assigned it, and no person or Run created it`
        }
      ])
    })
  )

  it.effect('gives the Run to the person a tool moved a Task for', () =>
    Effect.gen(function* () {
      const { workspaceId, bob, newTask, runsOf, stateNamed } = yield* workspace('Tool')
      const tool: Actor = { type: 'agent', id: 'a-tool', onBehalfOf: bob }
      const bug = yield* run(newTask({ type: 'Bug', actor: { type: 'agent', id: 'a-tool' } }))

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({ workspaceId, taskId: bug.id, stateId: stateNamed('Ready for agents'), actor: tool })
        ).pipe(Effect.orDie)
      )

      expect((yield* run(runsOf(bug)))[0]?.triggerJson.metadata.requestedByUserId).toBe(bob)
    })
  )

  it.effect('gives the Run to the owner of the Run whose agent moved it, before its assignee, or made it', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, bob, newTask, move, runsOf, runIdsOf, stateNamed } = yield* workspace('RunAgent')
      const planned = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(planned, 'Ready for agents'))

      const [planRun] = yield* run(runIdsOf(planned))
      const planAgent: Actor = { type: 'agent', id: `run:${planRun}` }

      const changeState = (task: Task, actor: Actor) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({ workspaceId, taskId: task.id, stateId: stateNamed('Ready for agents'), actor })
        ).pipe(Effect.orDie)

      const moved = yield* run(newTask({ type: 'Bug', actor: { type: 'agent', id: 'an-agent' } }))
      const made = yield* run(newTask({ type: 'Bug', actor: planAgent }))
      const assigned = yield* run(newTask({ type: 'Bug' }))

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.assign({ workspaceId, taskId: assigned.id, assigneeId: bob, actor: { type: 'human', id: bob } })
        ).pipe(Effect.orDie)
      )
      yield* run(changeState(moved, planAgent))
      yield* run(changeState(made, { type: 'agent', id: 'an-agent' }))
      yield* run(changeState(assigned, planAgent))

      expect((yield* run(runsOf(moved)))[0]?.triggerJson.metadata.requestedByUserId).toBe(ada)
      expect((yield* run(runsOf(made)))[0]?.triggerJson.metadata.requestedByUserId).toBe(ada)
      expect((yield* run(runsOf(assigned)))[0]?.triggerJson.metadata.requestedByUserId).toBe(ada)
    })
  )

  it.effect('asks the mover in their Inbox when the Type has no default Loop, leaving the Task in the state', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, newTask, move, runsOf, blocked, stateNamed, automaticStarts } =
        yield* workspace('Loopless')

      yield* run(
        Effect.flatMap(TaskTypeCommands, commands =>
          commands.create({ actor: admin, workspaceId, name: 'Query' })
        ).pipe(Effect.orDie)
      )

      const query = yield* run(newTask({ type: 'Query' }))
      const moved = yield* run(move(query, 'Ready for agents'))

      expect(moved.stateId).toBe(stateNamed('Ready for agents'))
      expect(yield* run(runsOf(query))).toEqual([])
      expect(yield* run(blocked(query))).toMatchObject([
        { recipient: ada, payload: { taskKey: query.key, missing: ['loop'] }, resolvedAt: null }
      ])
      expect(yield* run(automaticStarts)).toEqual([
        {
          eventType: 'task.picked_up',
          loop: '-',
          runId: undefined,
          rejection: `${query.key}'s Task Type has no default Loop`
        }
      ])
    })
  )

  it.effect('asks for a repository when Build would run on a Task that names none, in a Team that owns none', () =>
    Effect.gen(function* () {
      const { bob, newTask, move, runsOf, blocked, stateNamed } = yield* workspace('Repositoryless', {
        repository: 'workspace'
      })

      const bug = yield* run(newTask({ type: 'Bug' }))
      const moved = yield* run(move(bug, 'Ready for agents', bob))

      expect(moved.stateId).toBe(stateNamed('Ready for agents'))
      expect(yield* run(runsOf(bug))).toEqual([])
      expect(yield* run(blocked(bug))).toMatchObject([{ recipient: bob, payload: { missing: ['repository'] } }])
    })
  )

  it.effect('asks the owner of the Run whose agent moved a Task for the repository its Build needs', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, bob, newTask, blocked, stateNamed } = yield* workspace('RunRepositoryless', {
        repository: 'workspace'
      })

      const planned = yield* run(newTask({ type: 'Investigation' }))

      const planRun = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            admitIn(tx, {
              workspaceId,
              teamId,
              loop: 'research',
              input: { taskId: planned.id },
              taskId: planned.id,
              actor: { actorType: 'human', actorId: bob },
              requestedByUserId: bob
            })
          )
        )
      )

      const bug = yield* run(newTask({ type: 'Bug', actor: { type: 'agent', id: 'an-agent' } }))

      yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({
            workspaceId,
            taskId: bug.id,
            stateId: stateNamed('Ready for agents'),
            actor: { type: 'agent', id: `run:${planRun.id}` }
          })
        ).pipe(Effect.orDie)
      )

      expect(yield* run(blocked(bug))).toMatchObject([{ recipient: bob, payload: { missing: ['repository'] } }])
    })
  )

  it.effect('admits Build for a Task that names a Workspace repository its Team does not own', () =>
    Effect.gen(function* () {
      const { teamId, repoBindingId, newTask, move, runsOf, blocked } = yield* workspace('Named', {
        repository: 'workspace'
      })

      const bug = yield* run(newTask({ type: 'Bug', repository: true }))

      yield* run(move(bug, 'Ready for agents'))

      expect(yield* run(blocked(bug))).toEqual([])
      expect(yield* run(runsOf(bug))).toMatchObject([{ loopId: 'build', teamId, status: 'running' }])
      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.select({ repoBindingId: runs.repoBindingId }).from(runs).where(eq(runs.taskId, bug.id))
          )
        )
      ).toEqual([{ repoBindingId }])
    })
  )

  it.effect("admits Build for a Task whose Team's default is a Workspace repository", () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, repoBindingId, newTask, move, runsOf, blocked } = yield* workspace('Defaulted', {
        repository: 'workspace'
      })

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(teamDeliverySettings).values({ teamId, workspaceId, defaultRepoBindingId: repoBindingId })
        )
      )

      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Ready for agents'))

      expect(yield* run(blocked(bug))).toEqual([])
      expect(yield* run(runsOf(bug))).toMatchObject([{ loopId: 'build', teamId, status: 'running' }])
    })
  )

  it.effect('resolves the ask when a Run starts for the Task', () =>
    Effect.gen(function* () {
      const { workspaceId, teamId, repoBindingId, ada, newTask, move, blocked } = yield* workspace('Started', {
        repository: 'workspace'
      })

      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Ready for agents'))

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.transaction(tx =>
            admitIn(tx, {
              workspaceId,
              teamId,
              loop: 'build',
              input: { taskId: bug.id, repoBindingId },
              taskId: bug.id,
              actor: { actorType: 'human', actorId: ada },
              requestedByUserId: ada
            })
          )
        )
      )

      expect((yield* run(blocked(bug)))[0]?.resolvedAt).toBeInstanceOf(Date)
    })
  )

  it.effect('resolves the ask when the Task leaves the pickup state', () =>
    Effect.gen(function* () {
      const { newTask, move, blocked } = yield* workspace('Left', { repository: 'none' })
      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Ready for agents'))
      expect((yield* run(blocked(bug)))[0]?.resolvedAt).toBeNull()

      yield* run(move(bug, 'Todo'))
      expect((yield* run(blocked(bug)))[0]?.resolvedAt).toBeInstanceOf(Date)
    })
  )

  it.effect(
    'shows on the Task, its board card and its list row why agents cannot start it, until that is settled or moot',
    () =>
      Effect.gen(function* () {
        const { workspaceId, teamId, repoBindingId, ada, newTask, move, stateNamed } = yield* workspace('Shown', {
          repository: 'workspace'
        })

        const query = {
          filter: { match: 'all', conditions: [] },
          grouping: 'none',
          ordering: 'manual',
          layout: 'board',
          includeTriage: false
        } as const

        const shown = (task: Task) =>
          Effect.flatMap(TaskQueries, queries =>
            Effect.all({
              task: Effect.map(queries.get({ workspaceId, ref: task.id }), view => view.cannotStart),
              board: Effect.map(
                queries.board({ workspaceId, teamId, query }),
                board => board.columns.flatMap(column => column.items).find(item => item.id === task.id)?.cannotStart
              ),
              list: Effect.map(
                queries.list({ workspaceId, teamId, query }),
                list => list.items.find(item => item.id === task.id)?.cannotStart
              )
            })
          ).pipe(Effect.orDie)

        const left = yield* run(newTask({ type: 'Bug' }))
        const started = yield* run(newTask({ type: 'Bug' }))
        const unmarked = yield* run(newTask({ type: 'Bug' }))

        yield* run(move(left, 'Ready for agents'))
        yield* run(move(started, 'Ready for agents'))
        yield* run(move(unmarked, 'Ready for agents'))

        const missing = { missing: ['repository'] }

        expect(yield* run(shown(left))).toEqual({ task: missing, board: missing, list: missing })
        expect(yield* run(shown(unmarked))).toEqual({ task: missing, board: missing, list: missing })

        yield* run(move(left, 'Todo'))
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              admitIn(tx, {
                workspaceId,
                teamId,
                loop: 'build',
                input: { taskId: started.id, repoBindingId },
                taskId: started.id,
                actor: { actorType: 'human', actorId: ada },
                requestedByUserId: ada
              })
            )
          )
        )

        const settled = { task: undefined, board: undefined, list: undefined }

        expect(yield* run(shown(left))).toEqual(settled)
        expect(yield* run(shown(started))).toEqual(settled)

        yield* run(
          Effect.flatMap(TeamCommands, commands =>
            commands.updateState({
              workspaceId,
              teamId,
              stateId: stateNamed('Ready for agents'),
              agentPickup: false,
              actor: { type: 'human', id: ada }
            })
          ).pipe(Effect.orDie)
        )
        expect(yield* run(shown(unmarked))).toEqual(settled)
      })
  )

  const retryPickups = Effect.flatMap(PickupRetry, pickups => pickups.retry)

  it.effect('starts a Task whose Build was refused once a deploy lets it start, and shows the refusal until then', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, newTask, move, runsOf, blocked, automaticStarts } = yield* workspace('Refused')

      const deploy = (secrets: readonly string[]) =>
        deployedLoop({
          workspaceId,
          digest: digestSha256(`${workspaceId}:build:${secrets.join()}`, 'hex'),
          loopSlug: 'build',
          manifest: { ...buildManifest('write'), secrets: [...secrets] },
          bundle: 'build'
        })

      yield* run(deploy(['DEPLOY_TOKEN']))

      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Ready for agents'))

      const shown = Effect.flatMap(TaskQueries, queries =>
        Effect.map(queries.get({ workspaceId, ref: bug.id }), view => view.cannotStart)
      ).pipe(Effect.orDie)

      const refusal = yield* run(shown)
      const refusedStarts = yield* run(automaticStarts)
      const asked = yield* run(blocked(bug))

      expect(refusal?.reason).toContain('DEPLOY_TOKEN')
      expect(refusedStarts).toMatchObject([{ eventType: 'task.picked_up', loop: 'build', runId: undefined }])

      yield* run(retryPickups)

      expect(yield* run(runsOf(bug))).toEqual([])
      expect(yield* run(shown)).toEqual(refusal)
      expect(yield* run(automaticStarts)).toEqual(refusedStarts)
      expect(yield* run(blocked(bug))).toEqual(asked)

      yield* run(deploy(['RELEASE_TOKEN']))
      yield* run(retryPickups)

      const changed = yield* run(shown)
      const notices = yield* run(blocked(bug))

      expect(changed?.reason).toContain('RELEASE_TOKEN')
      expect(notices.filter(notice => notice.resolvedAt === null)).toMatchObject([
        { payload: { cause: changed?.reason } }
      ])
      expect(notices).toHaveLength(asked.length + 1)
      expect(yield* run(automaticStarts)).toEqual(refusedStarts)

      yield* run(retryPickups)

      expect(yield* run(blocked(bug))).toEqual(notices)

      yield* run(deploy([]))
      yield* run(retryPickups)

      const started = yield* run(runsOf(bug))

      expect(started).toMatchObject([{ loopId: 'build', status: 'running' }])
      expect(started[0]?.triggerJson.metadata.requestedByUserId).toBe(ada)
      expect((yield* run(automaticStarts)).at(-1)).toMatchObject({
        eventType: 'task.retried',
        loop: 'build',
        rejection: undefined
      })
      expect(yield* run(shown)).toBeUndefined()

      yield* run(retryPickups)

      expect(yield* run(runsOf(bug))).toHaveLength(1)
    })
  )

  it.effect('starts a Task that had no repository once one is bound', () =>
    Effect.gen(function* () {
      const { newTask, move, runsOf, bindRepository } = yield* workspace('Unbound', { repository: 'none' })
      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Ready for agents'))
      yield* run(bindRepository('team'))
      yield* run(retryPickups)

      expect(yield* run(runsOf(bug))).toMatchObject([{ loopId: 'build', status: 'running' }])
    })
  )

  it.effect('leaves alone a refused Task that left its pickup state', () =>
    Effect.gen(function* () {
      const { newTask, move, runsOf, bindRepository } = yield* workspace('Moved away', { repository: 'none' })
      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Ready for agents'))
      yield* run(move(bug, 'Todo'))
      yield* run(bindRepository('team'))
      yield* run(retryPickups)

      expect(yield* run(runsOf(bug))).toEqual([])
    })
  )

  it.effect('starts agents on Tasks a deleted state hands to a pickup state', () =>
    Effect.gen(function* () {
      const { ada, newTask, move, deleteState, runsOf } = yield* workspace('Replaced')
      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Todo'))
      yield* run(deleteState('Todo', 'Ready for agents'))

      const started = yield* run(runsOf(bug))

      expect(started).toMatchObject([{ loopId: 'build', status: 'running' }])
      expect(started[0]?.triggerJson.metadata.requestedByUserId).toBe(ada)
    })
  )

  it.effect('resolves the ask when the pickup state is deleted', () =>
    Effect.gen(function* () {
      const { newTask, move, deleteState, blocked } = yield* workspace('Deleted', { repository: 'none' })
      const bug = yield* run(newTask({ type: 'Bug' }))

      yield* run(move(bug, 'Ready for agents'))
      yield* run(deleteState('Ready for agents', 'Todo'))

      expect((yield* run(blocked(bug)))[0]?.resolvedAt).toBeInstanceOf(Date)
    })
  )
})
