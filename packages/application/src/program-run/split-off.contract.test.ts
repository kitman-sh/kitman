import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  followUpCalls,
  members,
  organizations,
  questions,
  runnerReplicas,
  runners,
  runs,
  taskRelations,
  tasks,
  taskTeams,
  taskTypes,
  teams,
  users,
  workflowStates
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTeam } from '@kitman/db/test-tasks'
import { MissionCommands, TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { MissionId, TaskId, TaskTypeId, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, inArray, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Predicate from 'effect/Predicate'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, KitmanDbLive } from '../db'
import { deployedLoop } from '../deployed-loop.test-support'
import { ProgramEventsLive } from '../program-events'
import { admitIn, ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from '../program-run.store'
import { RunLauncherLive } from '../run-launcher'
import { RunOperations, RunOperationsLive } from '../run-operations'
import { TaskEventAdmissionLive } from '../task-events'
import { followUpDigest } from './plan-tasks'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `split-off-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const noticed = NotificationsPgLive.pipe(Layer.provide(client))

const orchestration = Layer.merge(TaskEventAdmissionLive, RunLauncherLive).pipe(
  Layer.provide(Layer.merge(database, noticed))
)

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    RunOperationsLive,
    Layer.provideMerge(
      ProgramRunStoreLive,
      Layer.mergeAll(
        database,
        noticed,
        TasksLive.pipe(Layer.provide(orchestration)),
        ProgramEventsLive.pipe(Layer.provide(Layer.merge(database, noticed)))
      )
    )
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** The refusal of a refused effect, without failing the test. */
const refusal = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.map(
    Effect.promise(() => runtime.runPromiseExit(Effect.flip(effect))),
    exit =>
      Exit.isSuccess(exit) && Predicate.hasProperty(exit.value, 'code')
        ? {
            code: exit.value.code,
            message: Predicate.hasProperty(exit.value, 'message') ? exit.value.message : undefined
          }
        : undefined
  )

const refusalCode = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
  effect: Effect.Effect<A, E, R>
) => Effect.map(refusal(effect), refused => refused?.code)

const backendPid = Effect.flatMap(KitmanDb, db =>
  db.execute<{ readonly pid: number }>(sql`select pg_backend_pid() as pid`)
).pipe(Effect.map(result => Number(result.rows[0]?.pid)))

/** Waits until a statement containing `text` is blocked by backend `blocker`. */
const waitingBehind = (blocker: number, text: string) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 500; tries++) {
      const { rows } = yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.execute<{ readonly pid: number }>(
            sql`select pid from pg_stat_activity
                where ${blocker}::int = any(pg_blocking_pids(pid)) and query ilike ${`%${text}%`}`
          )
        )
      )

      if (rows[0] !== undefined) return

      yield* Effect.sleep(20)
    }

    return yield* Effect.die(`nothing running ${text} waited for backend ${blocker}`)
  })

/** Runs `work` in a transaction it holds open until it is committed, and gives its backend. */
const holding = <A, E>(work: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>) =>
  Effect.gen(function* () {
    const ran = yield* Deferred.make<number>()
    const release = yield* Deferred.make<void>()

    const fiber = yield* Effect.forkChild(
      Effect.promise(() =>
        runtime.runPromiseExit(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(() =>
              Effect.gen(function* () {
                const pid = yield* backendPid
                const result = yield* work
                yield* Deferred.succeed(ran, pid)
                yield* Deferred.await(release)

                return result
              })
            )
          )
        )
      )
    )

    const pid = yield* Deferred.await(ran)

    return { pid, commit: Effect.andThen(Deferred.succeed(release, undefined), Fiber.join(fiber)) }
  })

const taskInput = {
  type: 'object',
  properties: { taskId: { type: 'string' } },
  required: ['taskId']
}

type Entry = { readonly title: string; readonly promise: string; readonly criteria: readonly string[] }

type Answer = 'split' | 'decision' | 'decision-label' | 'whole' | 'default' | 'auto' | 'open' | 'cancelled'

const entry = (title: string, ...criteria: readonly string[]): Entry => ({
  title,
  promise: `${title} works.`,
  criteria
})

let asked = 0

const workspace = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const now = toDate(wallClockMillis())
      const as = (person: UserId): Actor => ({ type: 'human', id: person })

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.com` })
      yield* db
        .insert(members)
        .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor: as(ada) })
      const runnerId = `${workspaceId}-runner`
      const replica = `${workspaceId}-replica`

      yield* db.insert(agentHosts).values({ id: `${workspaceId}-host`, createdAt: now, updatedAt: now })
      yield* db.insert(agents).values({
        id: `${workspaceId}-agent`,
        name: 'runner',
        hostId: `${workspaceId}-host`,
        mode: 'autonomous',
        publicKey: '{}',
        metadata: encodeJsonStringSync({ workspaceId, runnerId }),
        createdAt: now,
        updatedAt: now
      })
      yield* db.insert(runners).values({
        id: runnerId,
        workspaceId,
        agentIdentityId: `${workspaceId}-agent`,
        scopeKind: 'personal',
        ownerUserId: ada,
        teamAccessMode: 'all',
        name: 'Split runner',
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
      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(`${workspaceId}:show`, 'hex'),
        loopSlug: 'show',
        manifest: { id: 'show', capabilities: ['create_tasks'], checkout: 'none' },
        bundle: 'show'
      })
      yield* deployedLoop({
        workspaceId,
        digest: digestSha256(`${workspaceId}:build`, 'hex'),
        loopSlug: 'build',
        manifest: { id: 'build', capabilities: [], checkout: 'none', input: taskInput },
        bundle: 'build'
      })

      const stateNamed = (stateName: string) => {
        const found = team.states.find(state => state.name === stateName)

        if (found === undefined) throw new Error(`no ${stateName}`)

        return found.id
      }

      const newTask = (title: string, acceptanceCriteria: readonly string[]) =>
        Effect.gen(function* () {
          const [type] = yield* db
            .select({ id: taskTypes.id })
            .from(taskTypes)
            .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.isDefault, true)))

          return yield* (yield* TaskCommands).create({
            workspaceId,
            teamId: team.id,
            stateId: stateNamed('In Progress'),
            title,
            acceptanceCriteria,
            typeId: TaskTypeId.make(type?.id ?? ''),
            origin: { kind: 'manual' },
            actor: as(ada)
          })
        }).pipe(Effect.orDie)

      /** A Run of a Loop that may create Tasks, on `taskId`, leased as its program would hold it. */
      const lease = (taskId: string, pickedUp = false) =>
        Effect.gen(function* () {
          const store = yield* ProgramRunStore

          const admitted = yield* store.admit({
            workspaceId,
            teamId: team.id,
            loop: 'show',
            input: {},
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada
          })

          yield* db.update(runs).set({ taskId }).where(eq(runs.id, admitted.id))

          if (pickedUp) {
            const [admittedRun] = yield* db
              .select({ trigger: runs.triggerJson })
              .from(runs)
              .where(eq(runs.id, admitted.id))

            if (admittedRun !== undefined) {
              const { metadata: _, ...trigger } = admittedRun.trigger

              yield* db
                .update(runs)
                .set({ triggerJson: { ...trigger, event: 'task.picked_up', metadata: { requestedByUserId: ada } } })
                .where(eq(runs.id, admitted.id))
            }
          }

          const claimed = yield* store.claimOrchestration({
            workspaceId,
            teamIds: [team.id],
            runnerId,
            runnerReplicaId: replica,
            capacitySlot: `slot-${createId()}`,
            idempotencyKey: createId(),
            personalOwnerUserId: ada,
            leaseDurationSeconds: 60
          })

          if (claimed?.runId !== admitted.id) return yield* Effect.die(`no orchestration for ${admitted.id}`)

          const held: ProgramLease = {
            workUnitId: claimed.id,
            leaseOwnerId: claimed.lease.leaseOwnerId,
            runnerReplicaId: claimed.lease.runnerReplicaId,
            leaseId: claimed.lease.leaseId,
            attempt: claimed.lease.attempt,
            fencingToken: claimed.lease.fencingToken,
            capacitySlot: claimed.lease.capacitySlot
          }

          return { runId: admitted.id, lease: held }
        }).pipe(Effect.orDie)

      /** A split Question an agent Step of the Run asked about `taskId`, answered as `answer` says. */
      const ask = (runId: string, taskId: string, entries: readonly Entry[], answer: Answer) => {
        asked += 1

        const answeredAt = toDate(wallClockMillis()).toISOString()
        const idempotencyKey = createId()

        const answers = {
          split: { value: 'Split', answeredByUserId: ada },
          decision: { value: 'split', answeredByUserId: ada },
          'decision-label': { value: 'Split', answeredByUserId: ada },
          whole: { value: 'Build it whole', answeredByUserId: ada },
          default: { value: 'Split', byDefault: true },
          auto: { value: 'Split', byAuto: true },
          open: undefined,
          cancelled: undefined
        } as const

        const given = answers[answer]
        const answerJson = given === undefined ? null : { ...given, answeredAt, idempotencyKey }

        return db.insert(questions).values({
          id: createId(),
          workspaceId,
          teamId: team.id,
          taskId,
          runId,
          stepKey: 'implement',
          waitId: createId(),
          prompt: 'Split the Task?',
          ...(answer === 'decision' || answer === 'decision-label'
            ? {
                contract: 'decision' as const,
                decisionOptionsJson: [
                  { id: 'split', label: 'Split', consequence: 'The rest becomes a new Task.' },
                  { id: 'whole', label: 'Build it whole', consequence: 'Nothing moves.' }
                ],
                decisionRecommendationJson: { option: 'split', why: 'Two promises.' }
              }
            : { options: ['Split', 'Build it whole'] }),
          splitJson: { taskId, entries },
          responderPolicyJson: { eligibleMemberIds: [ada], allowWorkspaceAdmins: true },
          status: answerJson === null ? (answer === 'open' ? 'open' : 'no_longer_needed') : 'answered',
          closedBecause: answerJson === null && answer === 'cancelled' ? 'run_ended' : null,
          answerJson,
          createdAt: toDate(wallClockMillis() + asked)
        })
      }

      const splitOff = (held: ProgramLease, criteria: readonly string[], step = 'split') =>
        Effect.flatMap(ProgramRunStore, store =>
          store.splitOff(held, { step, criteria, body: 'Moved off the Task.', outcome: 'feature' })
        )

      /** A Run on `taskId` whose person approved `entries`. */
      const approved = (taskId: string, entries: readonly Entry[], pickedUp = false) =>
        Effect.gen(function* () {
          const leased = yield* lease(taskId, pickedUp)
          yield* ask(leased.runId, taskId, entries, 'split')

          return leased
        })

      const taskRow = (taskId: string) =>
        Effect.map(
          db
            .select({
              id: tasks.id,
              key: tasks.taskKey,
              teamId: tasks.teamId,
              title: tasks.title,
              promise: tasks.promise,
              description: tasks.description,
              stateId: tasks.stateId,
              projectId: tasks.missionId,
              milestoneId: tasks.milestoneId,
              triageReason: tasks.triageReason,
              acceptanceCriteria: tasks.acceptanceCriteriaJson,
              revision: tasks.revision,
              origin: tasks.originJson
            })
            .from(tasks)
            .where(eq(tasks.id, taskId)),
          ([row]) => row
        )

      /** The Tasks filed off a source Task, oldest first. */
      const splitOffsOf = (sourceTaskId: string) =>
        db
          .select({ id: tasks.id })
          .from(tasks)
          .where(and(eq(tasks.workspaceId, workspaceId), sql`${tasks.originJson} ->> 'sourceTaskId' = ${sourceTaskId}`))
          .orderBy(tasks.createdAt)

      const callsOf = (runId: string) =>
        db.select({ step: followUpCalls.stepDigest }).from(followUpCalls).where(eq(followUpCalls.runId, runId))

      const runsOn = (taskId: string) =>
        db
          .select({ id: runs.id, loopId: runs.loopId, parentRunId: runs.parentRunId, trigger: runs.triggerJson })
          .from(runs)
          .where(eq(runs.taskId, taskId))

      const move = (taskId: string, stateName: string) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({
            workspaceId,
            taskId: TaskId.make(taskId),
            stateId: stateNamed(stateName),
            actor: as(ada)
          })
        ).pipe(Effect.orDie)

      const editCriteria = (taskId: string, acceptanceCriteria: readonly string[]) =>
        Effect.gen(function* () {
          const row = yield* taskRow(taskId)

          return yield* (yield* TaskCommands).edit({
            workspaceId,
            taskId: TaskId.make(taskId),
            actor: as(ada),
            acceptanceCriteria,
            expectedRevision: row?.revision ?? 0
          })
        }).pipe(Effect.orDie)

      const setPickup = (stateName: string, agentPickup: boolean) =>
        db
          .update(workflowStates)
          .set({ agentPickup })
          .where(eq(workflowStates.id, stateNamed(stateName)))

      const setDefault = (stateName: string) =>
        db
          .update(taskTeams)
          .set({ defaultStateId: stateNamed(stateName) })
          .where(eq(taskTeams.teamId, team.id))

      const setVisibility = (teamId: string, visibility: 'private' | 'workspace') =>
        db.update(teams).set({ visibility }).where(eq(teams.id, teamId))

      /** Moves the Task into a private Team the Runs' requester is not in. */
      const hide = (taskId: string) =>
        Effect.gen(function* () {
          const teamId = `${workspaceId}-HID`
          const [made] = yield* db.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId))

          if (made === undefined) {
            yield* seedTeam(db, { workspaceId, teamId, key: 'HID' })
            yield* setVisibility(teamId, 'private')
          }

          const [taken] = yield* db
            .update(taskTeams)
            .set({ nextTaskNumber: sql`${taskTeams.nextTaskNumber} + 1` })
            .where(eq(taskTeams.teamId, teamId))
            .returning({ next: taskTeams.nextTaskNumber })

          yield* db
            .update(tasks)
            .set({
              teamId,
              number: (taken?.next ?? 1) - 1,
              stateId: seededStateId(teamId, 'Backlog'),
              stateCategory: 'backlog'
            })
            .where(eq(tasks.id, taskId))
        })

      const start = (taskId: string, overrideBlockers?: boolean) =>
        Effect.flatMap(RunOperations, operations =>
          operations.start({
            workspaceId,
            task: taskId,
            loop: 'build',
            ...(overrideBlockers === undefined ? undefined : { overrideBlockers }),
            actor: { actorType: 'human', actorId: ada },
            requestedByUserId: ada,
            authorize: () => Effect.void
          })
        )

      return {
        workspaceId,
        ada,
        team,
        as,
        stateNamed,
        newTask,
        lease,
        ask,
        approved,
        splitOff,
        taskRow,
        splitOffsOf,
        callsOf,
        runsOn,
        move,
        editCriteria,
        setPickup,
        setDefault,
        setVisibility,
        hide,
        start
      }
    })
  )

const [A, B, C, D, X] = ['It signs in', 'It signs out', 'It remembers the device', 'It shows the page', 'It logs']

contract('splitting a Run’s Task on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect(
    'files each entry of an approved proposal by its own call, in the source Task’s Project, blocked by it',
    () =>
      Effect.gen(function* () {
        const w = yield* workspace('Files')
        const source = yield* run(w.newTask('Sign-in', [A, B, C, D]))

        const mission = yield* run(
          Effect.flatMap(MissionCommands, commands =>
            Effect.flatMap(commands.create({ workspaceId: w.workspaceId, name: 'Sign-in', actor: w.as(w.ada) }), made =>
              commands.addMilestone({
                workspaceId: w.workspaceId,
                projectId: MissionId.make(made.id),
                name: 'First',
                actor: w.as(w.ada)
              })
            )
          ).pipe(Effect.orDie)
        )

        const milestoneId = mission.milestones[0]?.id

        yield* run(
          Effect.flatMap(TaskCommands, commands =>
            commands.plan({
              workspaceId: w.workspaceId,
              taskId: source.id,
              actor: w.as(w.ada),
              projectId: MissionId.make(mission.id),
              ...(milestoneId === undefined ? undefined : { milestoneId })
            })
          ).pipe(Effect.orDie)
        )

        const { lease, runId } = yield* run(
          w.approved(source.id, [entry('Sign out', A, B), entry('Remember the device', C)])
        )

        const first = yield* run(w.splitOff(lease, [` ${B}`, A], 'first'))
        const second = yield* run(w.splitOff(lease, [C], 'second'))

        expect(first).toEqual({
          taskId: expect.any(String),
          taskKey: expect.any(String),
          created: true,
          pickup: true,
          criteria: [A, B],
          dropped: []
        })
        expect(second).toMatchObject({ created: true, criteria: [C], dropped: [] })
        expect(second.taskId).not.toBe(first.taskId)

        const row = yield* run(w.taskRow(first.taskId ?? ''))

        expect(row).toMatchObject({
          teamId: w.team.id,
          title: 'Sign out',
          promise: 'Sign out works.',
          description: 'Moved off the Task.',
          acceptanceCriteria: [A, B],
          projectId: mission.id,
          milestoneId,
          origin: {
            kind: 'follow_up',
            runId,
            sourceTaskId: source.id,
            followUpKind: 'split',
            digest: followUpDigest('split', [B, A].toSorted()),
            split: { criteria: [A, B] }
          }
        })

        const blocks = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({ taskId: taskRelations.taskId, kind: taskRelations.kind })
              .from(taskRelations)
              .where(inArray(taskRelations.relatedTaskId, [first.taskId ?? '', second.taskId ?? '']))
          )
        )

        expect(blocks).toEqual([
          { taskId: source.id, kind: 'blocks' },
          { taskId: source.id, kind: 'blocks' }
        ])

        // A replay of the Run's Step returns what it recorded and files nothing.
        expect(yield* run(w.splitOff(lease, [A, B], 'first'))).toEqual(first)
        expect(yield* run(w.splitOffsOf(source.id))).toHaveLength(2)

        // A person's edit of the split-off Task's criteria leaves its accepted set as it was.
        yield* run(w.editCriteria(first.taskId ?? '', ['Something else']))

        expect((yield* run(w.taskRow(first.taskId ?? '')))?.origin).toMatchObject({ split: { criteria: [A, B] } })
      })
  )

  it.effect('refuses a Run with no Question, a Build it whole, a Split nobody gave, and a Split of another Run', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Unapproved')
      const source = yield* run(w.newTask('Sign-in', [A, B, C]))
      const proposal = [entry('Sign out', A, B)]

      const none = yield* run(w.lease(source.id))
      expect(yield* refusalCode(w.splitOff(none.lease, [A, B]))).toBe('split_not_approved')

      for (const answer of ['whole', 'default', 'auto', 'open', 'cancelled'] as const) {
        const asked = yield* run(w.lease(source.id))
        yield* run(w.ask(asked.runId, source.id, proposal, answer))

        expect(yield* refusalCode(w.splitOff(asked.lease, [A, B]))).toBe('split_not_approved')
        expect(yield* run(w.callsOf(asked.runId))).toEqual([])
      }

      const other = yield* run(w.approved(source.id, proposal))
      const elsewhere = yield* run(w.lease(source.id))

      expect(yield* refusalCode(w.splitOff(elsewhere.lease, [A, B]))).toBe('split_not_approved')
      expect(yield* run(w.splitOffsOf(source.id))).toEqual([])
      expect(other.runId).not.toBe(elsewhere.runId)
    })
  )

  it.effect('takes only the Run’s last split Question', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Last')
      const source = yield* run(w.newTask('Sign-in', [A, B, C, D]))
      const proposal = [entry('Sign out', A, B)]

      const thenWhole = yield* run(w.approved(source.id, proposal))
      yield* run(w.ask(thenWhole.runId, source.id, proposal, 'whole'))
      expect(yield* refusalCode(w.splitOff(thenWhole.lease, [A, B]))).toBe('split_not_approved')

      const thenOpen = yield* run(w.approved(source.id, proposal))
      yield* run(w.ask(thenOpen.runId, source.id, [entry('Other', C)], 'open'))
      expect(yield* refusalCode(w.splitOff(thenOpen.lease, [A, B]))).toBe('split_not_approved')

      expect(yield* run(w.splitOffsOf(source.id))).toEqual([])

      const thenSplit = yield* run(w.lease(source.id))
      yield* run(w.ask(thenSplit.runId, source.id, proposal, 'whole'))
      yield* run(w.ask(thenSplit.runId, source.id, [entry('Remember the device', C)], 'split'))

      expect(yield* refusalCode(w.splitOff(thenSplit.lease, [A, B], 'old'))).toBe('split_not_approved')
      expect(yield* run(w.splitOff(thenSplit.lease, [C], 'new'))).toMatchObject({ created: true, criteria: [C] })
    })
  )

  it.effect('files only exactly an entry’s criteria', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Exact')
      const source = yield* run(w.newTask('Sign-in', [A, B, C, D]))
      const { lease } = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))

      for (const [index, criteria] of [[A, C], [A], [A, B, C]].entries())
        expect(yield* refusalCode(w.splitOff(lease, criteria, `call-${index}`))).toBe('split_not_approved')

      expect(yield* run(w.splitOffsOf(source.id))).toEqual([])
    })
  )

  it.effect('drops the criteria the Task no longer lists, and refuses an entry it lists none of', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Dropped')
      const source = yield* run(w.newTask('Sign-in', [A, B, C, D]))
      const some = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))
      const all = yield* run(w.approved(source.id, [entry('Remember the device', C)]))

      yield* run(w.editCriteria(source.id, [A, D]))

      expect(yield* run(w.splitOff(some.lease, [A, B]))).toMatchObject({ created: true, criteria: [A], dropped: [B] })
      expect(yield* refusalCode(w.splitOff(all.lease, [C]))).toBe('split_criteria_unknown')
      expect(yield* run(w.splitOffsOf(source.id))).toHaveLength(1)
    })
  )

  it.effect('refuses a split that would leave the Task no criterion outside its split-off Tasks', () =>
    Effect.gen(function* () {
      const w = yield* workspace('TakesAll')
      const source = yield* run(w.newTask('Sign-in', [A, B, C]))
      const first = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))
      const rest = yield* run(w.approved(source.id, [entry('Remember the device', C)]))

      yield* run(w.splitOff(first.lease, [A, B]))

      expect(yield* refusalCode(w.splitOff(rest.lease, [C]))).toBe('split_takes_all')
      expect(yield* run(w.splitOffsOf(source.id))).toHaveLength(1)
      expect(yield* run(w.callsOf(rest.runId))).toEqual([])
    })
  )

  it.effect('refuses a Run put on another Task since, and a Task whose Team was made private', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Moved')
      const approvedOn = yield* run(w.newTask('Sign-in', [A, B, C]))
      const twin = yield* run(w.newTask('Sign-in again', [A, B, C]))
      const moved = yield* run(w.approved(approvedOn.id, [entry('Sign out', A, B)]))

      // As alertTask puts the Run on another Task.
      yield* run(
        Effect.flatMap(KitmanDb, db => db.update(runs).set({ taskId: twin.id }).where(eq(runs.id, moved.runId)))
      )

      expect(yield* refusalCode(w.splitOff(moved.lease, [A, B]))).toBe('split_not_approved')

      const hidden = yield* run(w.approved(approvedOn.id, [entry('Sign out', A, B)]))

      yield* run(w.setVisibility(w.team.id, 'private'))

      expect(yield* refusalCode(w.splitOff(hidden.lease, [A, B]))).toBe('split_not_eligible')
      expect(yield* run(w.splitOffsOf(approvedOn.id))).toEqual([])
      expect(yield* run(w.splitOffsOf(twin.id))).toEqual([])
    })
  )

  it.effect('counts a split-off Task moved to a private Team without naming it', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Private')
      const source = yield* run(w.newTask('Sign-in', [A, B, C, D]))
      const first = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))
      const filed = yield* run(w.splitOff(first.lease, [A, B]))

      yield* run(w.hide(filed.taskId ?? ''))

      const again = yield* run(w.approved(source.id, [entry('Sign out', B, A)]))
      const sharing = yield* run(w.approved(source.id, [entry('Sign out and remember', B, C)]))

      expect(yield* run(w.splitOff(again.lease, [B, A]))).toEqual({
        created: false,
        pickup: false,
        criteria: [A, B],
        dropped: []
      })

      const overlap = yield* refusal(w.splitOff(sharing.lease, [B, C]))

      expect(overlap?.code).toBe('split_overlaps')
      expect(overlap?.message).not.toContain(filed.taskKey ?? 'no key')
      expect(overlap?.message).toContain(B)
      expect(yield* run(w.splitOffsOf(source.id))).toHaveLength(1)
    })
  )

  it.effect('names a split by its kept criteria as a set, whatever order and however they would read joined', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Identity')
      const source = yield* run(w.newTask('Sign-in', [A, B, C, `${A}\n${B}`, `${B}\n${C}`, D]))
      const one = yield* run(w.approved(source.id, [entry('Sign out', B, A)]))
      const other = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))

      const filed = yield* run(w.splitOff(one.lease, [B, A]))
      const found = yield* run(w.splitOff(other.lease, [A, B]))

      expect(found).toEqual({ ...filed, created: false })

      const joined = yield* workspace('Joined')
      const lines = yield* run(joined.newTask('Sign-in', [A, B, C, `${A}\n${B}`, `${B}\n${C}`, D]))

      const { lease } = yield* run(
        joined.approved(lines.id, [entry('First', `${A}\n${B}`, C), entry('Second', A, `${B}\n${C}`)])
      )

      const firstEntry = yield* run(joined.splitOff(lease, [`${A}\n${B}`, C], 'first'))
      const secondEntry = yield* run(joined.splitOff(lease, [A, `${B}\n${C}`], 'second'))

      expect([firstEntry.created, secondEntry.created]).toEqual([true, true])
      expect(firstEntry.taskId).not.toBe(secondEntry.taskId)
    })
  )

  it.effect('names a split by the criteria it kept, not those it was given', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Kept')
      const source = yield* run(w.newTask('Sign-in', [A, B, X, D]))
      const wider = yield* run(w.approved(source.id, [entry('Sign out', A, B, X)]))
      const narrower = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))

      yield* run(w.editCriteria(source.id, [A, B, D]))

      const filed = yield* run(w.splitOff(wider.lease, [A, B, X]))

      expect(filed).toMatchObject({ created: true, criteria: [A, B], dropped: [X] })
      expect(yield* run(w.splitOff(narrower.lease, [A, B]))).toEqual({ ...filed, created: false, dropped: [] })
      expect(yield* run(w.splitOffsOf(source.id))).toHaveLength(1)
    })
  )

  it.effect('files one of two overlapping splits called at once, and refuses the other', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Overlap')
      const source = yield* run(w.newTask('Sign-in', [A, B, C, D]))
      const left = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))
      const right = yield* run(w.approved(source.id, [entry('Sign out elsewhere', B, C)]))

      const outcomes = yield* Effect.forEach(
        [
          { lease: left.lease, criteria: [A, B] },
          { lease: right.lease, criteria: [B, C] }
        ],
        call => Effect.promise(() => runtime.runPromiseExit(w.splitOff(call.lease, call.criteria))),
        { concurrency: 'unbounded' }
      )

      const filed = outcomes.filter(Exit.isSuccess)
      const refused = outcomes.flatMap(exit => (Exit.isFailure(exit) ? [exit] : []))

      expect(filed).toHaveLength(1)
      expect(refused).toHaveLength(1)
      expect(refused.map(exit => Cause.squash(exit.cause))).toMatchObject([{ code: 'split_overlaps' }])

      const made = yield* run(w.splitOffsOf(source.id))

      expect(made).toHaveLength(1)

      const holders = yield* Effect.forEach(made, task => run(w.taskRow(task.id)))

      expect(holders.filter(task => task?.acceptanceCriteria.includes(B))).toHaveLength(1)
    })
  )

  it.effect('files anew beside a Task with the split’s source and digest but no split record', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Record')
      const source = yield* run(w.newTask('Sign-in', [A, B, C]))
      const { lease, runId } = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))

      const lookalike = yield* run(
        Effect.flatMap(TaskCommands, commands =>
          commands.create({
            workspaceId: w.workspaceId,
            teamId: w.team.id,
            stateId: w.stateNamed('Backlog'),
            title: 'Look-alike',
            acceptanceCriteria: [A, B],
            origin: {
              kind: 'follow_up',
              runId,
              sourceTaskId: source.id,
              followUpKind: 'split',
              digest: followUpDigest('split', [A, B].toSorted())
            },
            actor: w.as(w.ada)
          })
        ).pipe(Effect.orDie)
      )

      const filed = yield* run(w.splitOff(lease, [A, B]))

      expect(filed.created).toBe(true)
      expect(filed.taskId).not.toBe(lookalike.id)
    })
  )

  it.effect(
    'lets a task.created Loop start on it, holds a plain start, and lets an override and a Child Run through',
    () =>
      Effect.gen(function* () {
        const w = yield* workspace('Starts')
        const source = yield* run(w.newTask('Sign-in', [A, B, C]))
        const { lease } = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))

        const loopSlug = `${id}-created`

        yield* run(
          deployedLoop({
            workspaceId: w.workspaceId,
            digest: digestSha256(`${id}:created`, 'hex'),
            loopSlug,
            manifest: {
              id: loopSlug,
              capabilities: [],
              checkout: 'none',
              input: taskInput,
              when: [{ event: 'task.created', input: { taskId: 'taskId' } }]
            },
            bundle: 'c',
            deployedForUserId: w.ada
          })
        )

        const filed = yield* run(w.splitOff(lease, [A, B]))
        const taskId = filed.taskId ?? ''

        expect((yield* run(w.runsOn(taskId))).map(started => started.loopId)).toEqual([loopSlug])

        const held = yield* workspace('Held')
        const heldSource = yield* run(held.newTask('Sign-in', [A, B, C]))
        const approvedRun = yield* run(held.approved(heldSource.id, [entry('Sign out', A, B)]))
        const heldTask = (yield* run(held.splitOff(approvedRun.lease, [A, B]))).taskId ?? ''

        expect(yield* refusalCode(held.start(heldTask))).toBe('task_blocked')

        const overridden = yield* run(held.start(heldTask, true))

        expect(overridden.run.taskId).toBe(heldTask)

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(tx =>
              admitIn(tx, {
                workspaceId: held.workspaceId,
                loop: 'build',
                input: { taskId: heldTask },
                taskId: heldTask,
                actor: { actorType: 'human', actorId: held.ada },
                requestedByUserId: held.ada,
                parent: { runId: approvedRun.runId, deferredName: 'call/split', granted: [] }
              })
            )
          )
        )

        expect(
          (yield* run(held.runsOn(heldTask))).filter(child => child.parentRunId === approvedRun.runId)
        ).toHaveLength(1)
      })
  )

  it.effect('files it in the pickup state outside Triage, and pickup starts it only once the source completes', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Pickup')
      const source = yield* run(w.newTask('Sign-in', [A, B, C]))
      const { lease } = yield* run(w.approved(source.id, [entry('Sign out', A, B)], true))

      const filed = yield* run(w.splitOff(lease, [A, B]))
      const taskId = filed.taskId ?? ''

      expect(filed.pickup).toBe(true)
      expect(yield* run(w.taskRow(taskId))).toMatchObject({
        stateId: w.stateNamed('Ready for agents'),
        triageReason: null
      })
      expect(yield* run(w.runsOn(taskId))).toEqual([])

      yield* run(w.move(source.id, 'Done'))

      const started = yield* run(w.runsOn(taskId))

      expect(started.map(each => each.loopId)).toEqual(['build'])
      expect(started[0]?.trigger.metadata.requestedByUserId).toBe(w.ada)
    })
  )

  it.effect(
    'waits in the first backlog state not marked for pickup when the Team has no backlog or unstarted pickup state',
    () =>
      Effect.gen(function* () {
        for (const [index, defaultState] of ['Done', 'In Progress'].entries()) {
          const w = yield* workspace(`Parked${index}`)

          const source = yield* run(w.newTask('Sign-in', [A, B, C]))
          const { lease } = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))

          yield* run(w.setPickup('Ready for agents', false))
          yield* run(w.setPickup('In Progress', defaultState === 'In Progress'))
          yield* run(w.setDefault(defaultState))
          const filed = yield* run(w.splitOff(lease, [A, B]))
          const taskId = filed.taskId ?? ''

          expect(filed.pickup).toBe(false)
          expect((yield* run(w.taskRow(taskId)))?.stateId).toBe(w.stateNamed('Backlog'))

          yield* run(w.move(source.id, 'Done'))

          expect(yield* run(w.runsOn(taskId))).toEqual([])
        }

        const bare = yield* workspace('Bare')

        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .update(workflowStates)
              .set({ category: 'started' })
              .where(
                and(eq(workflowStates.teamId, bare.team.id), inArray(workflowStates.category, ['backlog', 'unstarted']))
              )
          )
        )

        const source = yield* run(bare.newTask('Sign-in', [A, B, C]))
        const { lease, runId } = yield* run(bare.approved(source.id, [entry('Sign out', A, B)]))

        expect(yield* refusalCode(bare.splitOff(lease, [A, B]))).toBe('split_no_state')
        expect(yield* run(bare.splitOffsOf(source.id))).toEqual([])
        expect(yield* run(bare.callsOf(runId))).toEqual([])
      })
  )

  it.effect('files off a split approved in the decision schema by its option id, never by its label', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Decision')
      const source = yield* run(w.newTask('Sign-in', [A, B]))
      const held = yield* run(w.lease(source.id))

      yield* run(w.ask(held.runId, source.id, [entry('Sign out', B)], 'decision-label'))
      expect(yield* refusalCode(w.splitOff(held.lease, [B]))).toBe('split_not_approved')

      yield* run(w.ask(held.runId, source.id, [entry('Sign out', B)], 'decision'))
      expect(yield* run(w.splitOff(held.lease, [B]))).toMatchObject({ created: true, criteria: [B] })
    })
  )

  it.live('waits for a move of the source Task, or a visibility change of its Team, and sees it', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Race')

      const racing = [(_taskId: string) => w.setVisibility(w.team.id, 'private'), (taskId: string) => w.hide(taskId)]

      for (const [index, change] of racing.entries()) {
        yield* run(w.setVisibility(w.team.id, 'workspace'))

        const source = yield* run(w.newTask(`Sign-in ${index}`, [A, B, C]))
        const { lease } = yield* run(w.approved(source.id, [entry('Sign out', A, B)]))
        const held = yield* holding(change(source.id))
        const filing = yield* Effect.forkChild(refusalCode(w.splitOff(lease, [A, B])))

        yield* waitingBehind(held.pid, 'for ')
        yield* held.commit

        expect(yield* Fiber.join(filing)).toBe('split_not_eligible')
        expect(yield* run(w.splitOffsOf(source.id))).toEqual([])
      }
    })
  )
})
