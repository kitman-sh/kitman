import { afterAll, describe, expect, it } from '@effect/vitest'
import { canonicalSha256, createId, type Event } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  changeRequests,
  members,
  organizations,
  missionMembers as projectMembers,
  missions as projects,
  repoBindings,
  runnerReplicas,
  runners,
  runs,
  tasks,
  taskTypes,
  teamDeliverySettings,
  teamMembers,
  teams,
  users,
  visions,
  workspaceReleaseSettings
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seedTeam } from '@kitman/db/test-tasks'
import { MissionCommands as ProjectCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from './db'
import { deployedLoop } from './deployed-loop.test-support'
import { ProgramRunStore, ProgramRunStoreLive } from './program-run.store'
import { runContextIn, type RunContextRequest } from './run-context'
import { TaskEventAdmissionLive } from './task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `run-context-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const admission = TaskEventAdmissionLive.pipe(
  Layer.provide(Layer.merge(database, NotificationsPgLive.pipe(Layer.provide(client))))
)

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    ProgramRunStoreLive,
    Layer.mergeAll(database, NotificationsPgLive, TasksLive.pipe(Layer.provide(admission)))
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** An Event of `eventType` carrying `data`, from a webhook unless a Schedule or Kitman itself recorded it. */
const eventOf = (
  workspaceId: string,
  eventType: string,
  data: { readonly [key: string]: string | { readonly [key: string]: string } },
  from: 'webhook' | 'schedule' | 'domain' = 'webhook'
): Event => {
  const key = createId()
  const at = toDate(wallClockMillis()).toISOString()
  const eventId = `${workspaceId}-event-${key}`
  const bodyDigest = canonicalSha256({ key })
  const signature = { scheme: 'hmac' as const, keyRef: 'tracker', verified: true as const, verifiedAt: at, bodyDigest }
  const producer = { kind: 'task_management', id: workspaceId }

  const origins = {
    schedule: {
      sourceKind: 'schedule',
      source: {
        kind: 'schedule',
        scheduleId: `${workspaceId}-schedule`,
        scheduleVersion: 1,
        bindingId: `${workspaceId}-binding`,
        fireIndex: '1',
        scheduledAt: at,
        timezone: 'UTC',
        misfireDisposition: 'on_time'
      },
      auth: { mode: 'transactional_outbox', producer, transactionId: eventId }
    },
    domain: {
      sourceKind: 'domain',
      source: {
        kind: 'domain',
        producer,
        transactionId: eventId,
        eventId,
        aggregate: { kind: 'mission', id: workspaceId },
        aggregateVersion: 1
      },
      auth: { mode: 'transactional_outbox', producer, transactionId: eventId }
    },
    webhook: {
      sourceKind: 'webhook',
      source: {
        kind: 'webhook',
        integrationId: `${workspaceId}-tracker`,
        provider: 'linear',
        normalizedEventName: eventType,
        bodyDigest,
        signature
      },
      auth: { mode: 'verified_signature', signature }
    }
  } as const

  const origin = origins[from]

  return {
    contractVersion: 'run.v1',
    id: eventId,
    workspaceId,
    eventType,
    ...origin,
    correlation: {},
    occurredAt: at,
    receivedAt: at,
    ordering: { key, guarantee: 'arrival', gapPolicy: 'process_arrival' },
    payload: {
      schema: { kind: 'typebox_ref', name: 'Fixture', version: '1', sha256: 'b'.repeat(64) },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope: 'tracker', keyDigest: canonicalSha256({ key }), basis: 'provider_delivery' },
    createdAt: at
  }
}

/** A Workspace with Ada, a Team owning a repository, a Runner, a writing Loop, and a Task in a Project's Milestone. */
const workspace = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const runnerId = `${workspaceId}-runner`
      const replica = `${workspaceId}-replica`
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: ada, name: 'Ada', email: `${ada}@example.com` })
      yield* db
        .insert(members)
        .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

      yield* deployedLoop({
        workspaceId,
        deployedForUserId: ada,
        digest: digestSha256(`${workspaceId}:build`, 'hex'),
        loopSlug: 'build',
        manifest: {
          id: 'build',
          capabilities: [],
          checkout: 'write',
          input: { type: 'object', properties: { taskId: { type: 'string' } } }
        },
        bundle: 'build'
      })

      const actor: Actor = { type: 'human', id: ada }
      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })
      const repoBindingId = `${workspaceId}-repo`

      yield* db.insert(repoBindings).values({
        id: repoBindingId,
        workspaceId,
        teamId: team.id,
        provider: 'gitlab',
        host: 'gitlab.com',
        owner: workspaceId,
        name: 'platform',
        defaultTargetBranch: 'master',
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(teamDeliverySettings).values({ teamId: team.id, workspaceId, delivery: 'auto' })

      const hostId = `${workspaceId}-host`
      const agentId = `${workspaceId}-agent`

      yield* db.insert(agentHosts).values({ id: hostId, createdAt: now, updatedAt: now })
      yield* db.insert(agents).values({
        id: agentId,
        name: 'runner',
        hostId,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId, runnerId }),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: agentId,
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        name: 'Runner',
        status: 'active',
        capabilitiesJson: {
          harnesses: [],
          configWriters: [],
          sandboxBackends: [],
          deliveryTools: [],
          bun: { available: true },
          secretProviderTypes: [],
          resourceLimits: {}
        },
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runnerReplicas).values({
        id: replica,
        workspaceId,
        runnerId,
        name: replica,
        status: 'active',
        healthStatus: 'healthy',
        drainState: 'accepting',
        capacityJson: {},
        lastHeartbeatAt: now,
        createdAt: now,
        updatedAt: now
      })

      const projectCommands = yield* ProjectCommands
      const project = yield* projectCommands.create({ workspaceId, actor, name: '0.14.0 - Release flows' })
      const planned = yield* projectCommands.addMilestone({ workspaceId, projectId: project.id, actor, name: 'First' })
      const [milestone] = planned.milestones

      if (milestone === undefined) return yield* Effect.die('no Milestone')

      const commands = yield* TaskCommands

      const task = yield* commands.create({
        workspaceId,
        teamId: team.id,
        title: 'Read the context',
        origin: { kind: 'manual' },
        actor
      })

      yield* commands.plan({ workspaceId, taskId: task.id, projectId: project.id, milestoneId: milestone.id, actor })

      const [type] = yield* db
        .select({ id: taskTypes.id, name: taskTypes.name, outcome: taskTypes.outcome })
        .from(tasks)
        .innerJoin(taskTypes, eq(taskTypes.id, tasks.typeId))
        .where(eq(tasks.id, task.id))

      if (type === undefined) return yield* Effect.die('no Task Type')

      const admit = Effect.flatMap(ProgramRunStore, store =>
        store.admit({
          workspaceId,
          teamId: team.id,
          loop: 'build',
          input: { taskId: task.id },
          taskId: task.id,
          actor: { actorType: 'human', actorId: ada },
          requestedByUserId: ada
        })
      ).pipe(
        Effect.flatMap(admitted =>
          Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, admitted.id)))
        ),
        Effect.flatMap(([row]) => (row === undefined ? Effect.die('no Run') : Effect.succeed(row)))
      )

      /** Claims orchestration leases until one is `runId`'s, and gives back its Work Unit. */
      const claim = (runId: string) =>
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          for (let tries = 0; tries < 20; tries++) {
            const claimed = yield* store.claimOrchestration({
              workspaceId,
              teamIds: [team.id],
              runnerId,
              runnerReplicaId: replica,
              capacitySlot: 'slot-1',
              idempotencyKey: createId(),
              leaseDurationSeconds: 60
            })

            if (claimed === undefined || claimed.runId === runId) return claimed
          }

          return undefined
        })

      /** The context Kitman takes for a Run of the Task in Ada's Team, with `request` over that. */
      const contextOf = (request: Partial<RunContextRequest> = {}) =>
        Effect.flatMap(KitmanDb, db =>
          runContextIn(db, {
            workspaceId,
            teamId: team.id,
            taskId: task.id,
            input: { taskId: task.id },
            requestedByUserId: ada,
            branch: 'kitman/run',
            base: { baseBranch: undefined, layer: 'default' },
            ...request
          })
        )

      return { workspaceId, ada, team, repoBindingId, project, milestone, task, type, admit, claim, contextOf }
    })
  )

contract('A Run’s context, on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect('gives a Run its Task, Project, Milestone, Team, repository, branches, starter and release trigger', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, repoBindingId, project, milestone, task, type, admit } = yield* workspace('Facts')

      const row = yield* run(admit)

      expect(row.contextJson).toEqual({
        runId: row.id,
        rootRunId: row.id,
        task: {
          id: task.id,
          key: task.key,
          title: 'Read the context',
          type: { id: type.id, name: type.name },
          ...(type.outcome === null ? undefined : { outcome: type.outcome })
        },
        mission: { id: project.id, name: '0.14.0 - Release flows' },
        milestone: { id: milestone.id, name: 'First' },
        team: { id: team.id, key: team.key, delivery: 'auto' },
        repository: {
          repoBinding: {
            id: repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: workspaceId,
            name: 'platform'
          },
          defaultBranch: 'master'
        },
        branch: row.branch,
        baseBranch: { branch: 'master', layer: 'default' },
        startedBy: { kind: 'person', userId: ada, attended: true },
        releaseTrigger: { trigger: 'merge', layer: 'workspace' }
      })
      expect(row.inputJson).not.toHaveProperty('releaseWhen')
      expect(row.inputJson).not.toHaveProperty('continuing')
    })
  )

  it.effect('hands a replay the context the Run was admitted with, though its Task and Project changed since', () =>
    Effect.gen(function* () {
      const { task, project, admit, claim } = yield* workspace('Replay')

      const row = yield* run(admit)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.all([
            db.update(tasks).set({ title: 'Renamed' }).where(eq(tasks.id, task.id)),
            db
              .update(projects)
              .set({ name: '0.15.0 - Later', releaseTrigger: 'mission' })
              .where(eq(projects.id, project.id))
          ])
        )
      )

      const claimed = yield* run(claim(row.id))

      expect(claimed?.context).toEqual(row.contextJson)
      expect(claimed?.context).toMatchObject({
        task: { title: 'Read the context' },
        mission: { name: '0.14.0 - Release flows' },
        releaseTrigger: { trigger: 'merge', layer: 'workspace' }
      })
    })
  )

  it.effect('leaves out a private Project’s and Milestone’s names for a Run whose readers may not read them', () =>
    Effect.gen(function* () {
      const { project, milestone, admit } = yield* workspace('Private')

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, project.id))
        )
      )

      // The Team is the Workspace's to read, and a member of nothing private stands for its readers.
      const row = yield* run(admit)

      expect(row.contextJson?.mission).toEqual({ id: project.id })
      expect(row.contextJson?.milestone).toEqual({ id: milestone.id })
      expect(row.contextJson?.task?.title).toBe('Read the context')
    })
  )

  it.effect(
    'gives a Run with no Task the Mission it was started for and that Mission’s Vision, or the Vision alone',
    () =>
      Effect.gen(function* () {
        const { workspaceId, project, contextOf } = yield* workspace('Subjects')
        const visionId = `${workspaceId}-vision`

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.andThen(
              db.insert(visions).values({ id: visionId, workspaceId, name: 'Calm delivery', status: 'active' }),
              db.update(projects).set({ visionId }).where(eq(projects.id, project.id))
            )
          )
        )

        const forMission = yield* run(contextOf({ taskId: undefined, input: {}, missionId: project.id }))
        const forVision = yield* run(contextOf({ taskId: undefined, input: {}, visionId }))

        expect(forMission.mission).toEqual({ id: project.id, name: '0.14.0 - Release flows' })
        expect(forMission.vision).toEqual({ id: visionId, name: 'Calm delivery' })
        expect(forVision.mission).toBeUndefined()
        expect(forVision.vision).toEqual({ id: visionId, name: 'Calm delivery' })
      })
  )

  it.effect('says an Event, with its payload and When Clause, started a Run nobody attends', () =>
    Effect.gen(function* () {
      const { workspaceId, task, contextOf } = yield* workspace('Event')
      const event = eventOf(workspaceId, 'task.moved', { taskId: task.id })

      const context = yield* run(contextOf({ automatic: { event, when: { name: 'on-move' } } }))

      expect(context.startedBy).toEqual({
        kind: 'event',
        eventId: event.id,
        type: 'task.moved',
        payload: { taskId: task.id },
        whenClause: 'on-move',
        attended: false
      })
    })
  )

  it.effect('says a Schedule started a Run nobody attends', () =>
    Effect.gen(function* () {
      const { workspaceId, contextOf } = yield* workspace('Schedule')
      const event = eventOf(workspaceId, 'schedule.fired', {}, 'schedule')

      const context = yield* run(contextOf({ automatic: { event } }))

      expect(context.startedBy).toEqual({
        kind: 'schedule',
        scheduleId: `${workspaceId}-schedule`,
        eventId: event.id,
        attended: false
      })
    })
  )

  it.effect('says a Child Run’s parent started it, attended as its root Run is', () =>
    Effect.gen(function* () {
      const { admit, contextOf } = yield* workspace('Child')
      const parent = yield* run(admit)

      const context = yield* run(contextOf({ parentRunId: parent.id }))

      expect(context.startedBy).toEqual({ kind: 'run', runId: parent.id, attended: true })

      const event = eventOf(parent.workspaceId, 'task.moved', {})

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db
            .update(runs)
            .set({ triggerJson: { ...parent.triggerJson, event: 'task.moved' } })
            .where(eq(runs.id, parent.id))
        )
      )

      const unattended = yield* run(contextOf({ parentRunId: parent.id, automatic: { event } }))

      expect(unattended.startedBy).toEqual({ kind: 'run', runId: parent.id, attended: false })
    })
  )

  it.effect('leaves out the key and title of a Task in a private Team the Run’s readers may not read', () =>
    Effect.gen(function* () {
      const { workspaceId, team, task, contextOf } = yield* workspace('Hidden task')
      const otherTeamId = `${workspaceId}-other`

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.andThen(
            seedTeam(db, { workspaceId, teamId: otherTeamId, key: 'OTH' }),
            db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, team.id))
          )
        )
      )

      const context = yield* run(contextOf({ teamId: otherTeamId }))

      expect(context.task).not.toHaveProperty('key')
      expect(context.task).not.toHaveProperty('title')
      expect(context.task?.id).toBe(task.id)
    })
  )

  it.effect('in a private Team, shows a private Project’s name only while every member may read it', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, project, contextOf } = yield* workspace('Private team')
      const now = toDate(wallClockMillis())

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.all([
            db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, team.id)),
            db.update(projects).set({ visibility: 'private' }).where(eq(projects.id, project.id)),
            db.insert(projectMembers).values({ missionId: project.id, userId: ada }).onConflictDoNothing()
          ])
        )
      )

      const shown = yield* run(contextOf())

      expect(shown.mission).toEqual({ id: project.id, name: '0.14.0 - Release flows' })
      expect(shown.task?.title).toBe('Read the context')

      const grace = UserId.make(`${workspaceId}-grace`)

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.andThen(
            db.insert(users).values({ id: grace, name: 'Grace', email: `${grace}@example.com` }),
            db.insert(teamMembers).values({ id: `${grace}-team`, teamId: team.id, userId: grace, createdAt: now })
          )
        )
      )

      const hidden = yield* run(contextOf())

      expect(hidden.mission).toEqual({ id: project.id })
    })
  )

  it.effect('releases a Task in no Project on merge under a milestone or project trigger, saying why', () =>
    Effect.gen(function* () {
      const { workspaceId, task, contextOf } = yield* workspace('No Project')

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.andThen(
            db.insert(workspaceReleaseSettings).values({ workspaceId, releaseTrigger: 'milestone' }),
            db.update(tasks).set({ missionId: null, milestoneId: null }).where(eq(tasks.id, task.id))
          )
        )
      )

      const context = yield* run(contextOf())

      expect(context.mission).toBeUndefined()
      expect(context.releaseTrigger).toEqual({
        trigger: 'milestone',
        layer: 'workspace',
        fallback: { trigger: 'merge', reason: 'no_mission' }
      })

      // A Run's own trigger is kept as it is.
      const own = yield* run(contextOf({ input: { taskId: task.id, releaseTrigger: 'mission' } }))

      expect(own.releaseTrigger).toEqual({ trigger: 'mission', layer: 'run' })
    })
  )

  it.effect('keeps a milestone trigger for a Task in a Project', () =>
    Effect.gen(function* () {
      const { workspaceId, contextOf } = yield* workspace('In a Project')

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(workspaceReleaseSettings).values({ workspaceId, releaseTrigger: 'milestone' })
        )
      )

      expect((yield* run(contextOf())).releaseTrigger).toEqual({ trigger: 'milestone', layer: 'workspace' })
    })
  )

  it.effect('gives a Release with no Task the Project and Milestone the release.due Kitman recorded ships', () =>
    Effect.gen(function* () {
      const { workspaceId, project, milestone, contextOf } = yield* workspace('Release scope')
      const releaseScope = { kind: 'milestone', missionId: project.id, milestoneId: milestone.id }
      const recorded = eventOf(workspaceId, 'release.due', { releaseScope }, 'domain')

      const context = yield* run(
        contextOf({ taskId: undefined, input: { releaseScope }, automatic: { event: recorded } })
      )

      expect(context.task).toBeUndefined()
      expect(context.mission).toEqual({ id: project.id, name: '0.14.0 - Release flows' })
      expect(context.milestone).toEqual({ id: milestone.id, name: 'First' })

      // A webhook naming the same scope is not trusted to say what a Run ships.
      const forged = eventOf(workspaceId, 'release.due', { releaseScope })

      const untrusted = yield* run(
        contextOf({ taskId: undefined, input: { releaseScope }, automatic: { event: forged } })
      )

      expect(untrusted.mission).toBeUndefined()
    })
  )

  it.effect('fills `releaseWhen` and `continuing` in the Input of a Loop built before 0.15.0, as 0.14.x did', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, repoBindingId, task } = yield* workspace('Before 0.15.0')

      const admitConductor = (input: { readonly [field: string]: JsonValue }) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId: team.id,
            loop: 'conductor',
            input: { taskId: task.id, ...input },
            taskId: task.id,
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada
          })
        ).pipe(
          Effect.flatMap(admitted =>
            Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, admitted.id)))
          ),
          Effect.flatMap(([row]) => (row === undefined ? Effect.die('no Run') : Effect.succeed(row)))
        )

      const changeRequestId = `${workspaceId}-cr`

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb
          const now = toDate(wallClockMillis())

          yield* db.insert(workspaceReleaseSettings).values({ workspaceId, releaseTrigger: 'milestone' })
          yield* deployedLoop({
            workspaceId,
            deployedForUserId: ada,
            digest: digestSha256(`${workspaceId}:conductor`, 'hex'),
            loopSlug: 'conductor',
            manifest: {
              id: 'conductor',
              version: '0.14.5',
              capabilities: [],
              checkout: 'write',
              input: {
                type: 'object',
                properties: {
                  taskId: { type: 'string' },
                  changeRequestId: { type: 'string' },
                  releaseWhen: { type: 'object' },
                  continuing: { type: 'object' }
                }
              }
            },
            bundle: 'conductor'
          })
          yield* db.insert(changeRequests).values({
            id: changeRequestId,
            workspaceId,
            teamId: team.id,
            repoBindingId,
            provider: 'gitlab',
            host: 'gitlab.com',
            owner: workspaceId,
            repositoryName: 'platform',
            providerRepositoryId: '42',
            url: 'https://gitlab.com/acme/platform/-/merge_requests/7',
            externalId: '7',
            title: 'Read the context',
            sourceBranch: 'feature/read-context',
            targetBranch: 'master',
            status: 'open',
            lastObservedAt: now,
            createdByActorType: 'human',
            createdByActorId: ada,
            createdAt: now,
            updatedAt: now
          })
        })
      )

      // A caller's own `releaseWhen` never stood: Kitman resolved it.
      const fresh = yield* run(admitConductor({ releaseWhen: { trigger: 'manual', layer: 'run' } }))

      expect(fresh.contextJson?.releaseTrigger).toEqual({ trigger: 'milestone', layer: 'workspace' })
      expect(fresh.inputJson).toEqual({ taskId: task.id, releaseWhen: { trigger: 'milestone', layer: 'workspace' } })

      yield* run(
        Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, fresh.id)))
      )

      const continued = yield* run(admitConductor({ changeRequestId }))

      expect(continued.inputJson).toMatchObject({
        releaseWhen: { trigger: 'milestone', layer: 'workspace' },
        continuing: {
          changeRequestId,
          number: '7',
          branch: 'feature/read-context',
          targetBranch: 'master',
          defaultBranch: 'master'
        }
      })
      expect(continued.inputJson).toMatchObject({ continuing: continued.contextJson?.continuing ?? {} })

      yield* run(
        Effect.flatMap(KitmanDb, db =>
          Effect.andThen(
            db.update(runs).set({ status: 'completed' }).where(eq(runs.id, continued.id)),
            db.update(tasks).set({ missionId: null, milestoneId: null }).where(eq(tasks.id, task.id))
          )
        )
      )

      // It knows no fallback, so it gets the trigger the Run releases on.
      const inNoProject = yield* run(admitConductor({}))

      expect(inNoProject.contextJson?.releaseTrigger).toMatchObject({ fallback: { trigger: 'merge' } })
      expect(inNoProject.inputJson).toMatchObject({ releaseWhen: { trigger: 'merge', layer: 'workspace' } })
    })
  )

  it.effect('gives a Loop built before 0.15.0 a `releaseWhen` it understands under `manual`', () =>
    Effect.gen(function* () {
      const { workspaceId, ada, team, task } = yield* workspace('Manual before 0.15.0')

      const admitted = (loop: string, automatic?: { readonly event: Event }) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.admit({
            workspaceId,
            teamId: team.id,
            loop,
            input: { taskId: task.id },
            taskId: task.id,
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada,
            ...(automatic === undefined ? undefined : { automatic })
          })
        ).pipe(
          Effect.flatMap(started =>
            Effect.flatMap(KitmanDb, db => db.select().from(runs).where(eq(runs.id, started.id)))
          ),
          Effect.flatMap(([row]) => (row === undefined ? Effect.die('no Run') : Effect.succeed(row))),
          Effect.tap(row =>
            Effect.flatMap(KitmanDb, db => db.update(runs).set({ status: 'completed' }).where(eq(runs.id, row.id)))
          )
        )

      const deployed = (loop: string, properties: { readonly [field: string]: JsonValue }) =>
        deployedLoop({
          workspaceId,
          deployedForUserId: ada,
          digest: digestSha256(`${workspaceId}:${loop}`, 'hex'),
          loopSlug: loop,
          manifest: {
            id: loop,
            version: '0.14.5',
            capabilities: [],
            checkout: 'read',
            input: {
              type: 'object',
              properties: { taskId: { type: 'string' }, releaseWhen: { type: 'object' }, ...properties }
            }
          },
          bundle: loop
        })

      yield* run(
        Effect.gen(function* () {
          const db = yield* KitmanDb

          yield* db.insert(workspaceReleaseSettings).values({ workspaceId, releaseTrigger: 'manual' })
          yield* deployed('release', { releaseScope: { type: 'object' } })
          yield* deployed('conductor', {})
        })
      )

      // A Release a person starts releases, as one told no trigger did.
      const started = yield* run(admitted('release'))

      expect(started.contextJson?.releaseTrigger).toEqual({ trigger: 'manual', layer: 'workspace' })
      expect(started.inputJson).not.toHaveProperty('releaseWhen')

      // One a ready ChangeRequest starts, and a Conductor's merge, release nothing.
      const ready = yield* run(
        admitted('release', { event: eventOf(workspaceId, 'change_request.ready', { taskId: task.id }) })
      )

      expect(ready.inputJson).toMatchObject({ releaseWhen: { trigger: 'mission', layer: 'workspace' } })
      expect((yield* run(admitted('conductor'))).inputJson).toMatchObject({
        releaseWhen: { trigger: 'mission', layer: 'workspace' }
      })
    })
  )
})
