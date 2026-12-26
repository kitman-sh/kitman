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
  repoBindings,
  runnerReplicas,
  runners,
  runJournalActivities,
  runs,
  taskRelations,
  tasks,
  taskTeams,
  taskTypes,
  teamDeliverySettings,
  teamMembers,
  teams,
  users,
  workflowStates
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { seededStateId, seedTeam } from '@kitman/db/test-tasks'
import { TaskCommands, TeamCommands, TriageRules } from '@kitman/tasks/application'
import { followUpStepNameMaxBytes } from '@kitman-sh/sdk/loop/internal'
import { TaskChanged, TaskId, TaskTypeId, UserId, type Actor } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, eq, sql } from 'drizzle-orm'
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
import { followUpStepDigest } from './plan-tasks'
import { ProgramRunStore, ProgramRunStoreLive, type ProgramLease } from '../program-run.store'
import { RunLauncherLive } from '../run-launcher'
import { TaskEventAdmissionLive } from '../task-events'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `follow-up-${process.pid}-${wallClockMillis()}-${createId()}`

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

const noticed = NotificationsPgLive.pipe(Layer.provide(client))

const orchestration = Layer.merge(TaskEventAdmissionLive, RunLauncherLive).pipe(
  Layer.provide(Layer.merge(database, noticed))
)

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    ProgramRunStoreLive,
    Layer.mergeAll(
      database,
      noticed,
      TasksLive.pipe(Layer.provide(orchestration)),
      ProgramEventsLive.pipe(Layer.provide(Layer.merge(database, noticed)))
    )
  ).pipe(Layer.provideMerge(client))
)

const run = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(effect: Effect.Effect<A, E, R>) =>
  Effect.promise(() => runtime.runPromise(effect))

/** The code of a refused effect, without failing the test. */
const refusalCode = <A, E, R extends ManagedRuntime.ManagedRuntime.Services<typeof runtime>>(
  effect: Effect.Effect<A, E, R>
) =>
  Effect.map(
    Effect.promise(() => runtime.runPromiseExit(Effect.flip(effect))),
    exit => (Exit.isSuccess(exit) && Predicate.hasProperty(exit.value, 'code') ? exit.value.code : undefined)
  )

const backendPid = Effect.flatMap(KitmanDb, db =>
  db.execute<{ readonly pid: number }>(sql`select pg_backend_pid() as pid`)
).pipe(Effect.map(result => Number(result.rows[0]?.pid)))

/** Waits until a statement containing `text` is blocked by backend `blocker`, and returns its backend. */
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

      if (rows[0] !== undefined) return Number(rows[0].pid)

      yield* Effect.sleep(20)
    }

    return yield* Effect.die(`nothing running ${text} waited for backend ${blocker}`)
  })

/** Runs `work` in a transaction it holds open until it is committed or rolled back, and gives its backend. */
const holding = <A, E>(work: Effect.Effect<A, E, ManagedRuntime.ManagedRuntime.Services<typeof runtime>>) =>
  Effect.gen(function* () {
    const ran = yield* Deferred.make<number>()
    const release = yield* Deferred.make<boolean>()

    const fiber = yield* Effect.forkChild(
      Effect.promise(() =>
        runtime.runPromiseExit(
          Effect.flatMap(KitmanDb, db =>
            db.transaction(() =>
              Effect.gen(function* () {
                const pid = yield* backendPid
                const result = yield* work
                yield* Deferred.succeed(ran, pid)

                return (yield* Deferred.await(release)) ? result : yield* Effect.fail('rolled back')
              })
            )
          )
        )
      )
    )

    const pid = yield* Deferred.await(ran)
    const end = (commit: boolean) => Effect.andThen(Deferred.succeed(release, commit), Fiber.join(fiber))

    return { pid, commit: end(true), rollBack: end(false) }
  })

type FollowUpCall = Partial<Parameters<ProgramRunStore['Service']['followUp']>[1]>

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

      for (const repo of ['repo-a', 'repo-b', 'repo-c'])
        yield* db.insert(repoBindings).values({
          id: `${workspaceId}-${repo}`,
          workspaceId,
          teamId: team.id,
          provider: 'gitlab',
          host: 'gitlab.com',
          owner: workspaceId,
          name: repo,
          defaultTargetBranch: 'master',
          createdAt: now,
          updatedAt: now
        })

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
        name: 'Follow-up runner',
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

      const stateNamed = (stateName: string) => {
        const found = team.states.find(state => state.name === stateName)

        if (found === undefined) throw new Error(`no ${stateName}`)

        return found.id
      }

      const newTask = (title: string, repo?: string) =>
        Effect.gen(function* () {
          const [type] = yield* db
            .select({ id: taskTypes.id })
            .from(taskTypes)
            .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.isDefault, true)))

          return yield* (yield* TaskCommands).create({
            workspaceId,
            teamId: team.id,
            title,
            typeId: TaskTypeId.make(type?.id ?? ''),
            origin: { kind: 'manual' },
            actor: as(ada),
            ...(repo === undefined ? undefined : { repoBindingId: `${workspaceId}-${repo}` })
          })
        }).pipe(Effect.orDie)

      /** A Run of a Loop that may create Tasks, on `taskId` when given, leased as its program would hold it. */
      const lease = (
        on: {
          readonly taskId?: string
          readonly repo?: string
          readonly parentRunId?: string
          readonly teamId?: string
        } = {}
      ) =>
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

          yield* db
            .update(runs)
            .set({
              taskId: on.taskId ?? null,
              repoBindingId: on.repo === undefined ? null : `${workspaceId}-${on.repo}`,
              ...(on.parentRunId === undefined
                ? undefined
                : { parentRunId: on.parentRunId, parentDeferredName: createId() })
            })
            .where(eq(runs.id, admitted.id))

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

          if (on.teamId !== undefined) yield* db.update(runs).set({ teamId: on.teamId }).where(eq(runs.id, admitted.id))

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

      const followUp = (held: ProgramLease, call: FollowUpCall = {}) =>
        Effect.flatMap(ProgramRunStore, store =>
          store.followUp(held, {
            step: 'follow-up',
            kind: 'show',
            subject: ['It shows the page'],
            title: 'Show: it shows the page',
            body: 'Show it once it is merged.',
            acceptanceCriteria: ['It shows the page'],
            existing: 'keep',
            ...call
          })
        )

      const taskRow = (taskId: string) =>
        Effect.map(
          db
            .select({
              id: tasks.id,
              teamId: tasks.teamId,
              stateId: tasks.stateId,
              stateCategory: tasks.stateCategory,
              projectId: tasks.missionId,
              milestoneId: tasks.milestoneId,
              assigneeId: tasks.assigneeId,
              triageReason: tasks.triageReason,
              repoBindingId: tasks.repoBindingId,
              acceptanceCriteria: tasks.acceptanceCriteriaJson,
              revision: tasks.revision,
              origin: tasks.originJson
            })
            .from(tasks)
            .where(eq(tasks.id, taskId)),
          ([row]) => row
        )

      /** The follow-up Tasks of a source Task, oldest first. */
      const followUpsOf = (sourceTaskId: string) =>
        db
          .select({ id: tasks.id, stateCategory: tasks.stateCategory })
          .from(tasks)
          .where(
            and(
              eq(tasks.workspaceId, workspaceId),
              sql`${tasks.originJson} ->> 'kind' = 'follow_up'`,
              sql`${tasks.originJson} ->> 'sourceTaskId' = ${sourceTaskId}`
            )
          )
          .orderBy(tasks.createdAt)

      const runsOn = (taskId: string) => db.select({ id: runs.id }).from(runs).where(eq(runs.taskId, taskId))

      const move = (taskId: string, stateName: string) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.changeState({
            workspaceId,
            taskId: TaskId.make(taskId),
            stateId: stateNamed(stateName),
            actor: as(ada)
          })
        ).pipe(Effect.orDie)

      const markForPickup = (...stateNames: readonly string[]) =>
        Effect.forEach(stateNames, stateName =>
          db
            .update(workflowStates)
            .set({ agentPickup: true })
            .where(eq(workflowStates.id, stateNamed(stateName)))
        )

      const setTriage = (enabled: boolean) =>
        Effect.flatMap(TeamCommands, commands =>
          commands.setTriageEnabled({ workspaceId, teamId: team.id, enabled, actor: as(ada) })
        ).pipe(Effect.orDie)

      const defaultRepo = (repo: string) =>
        db
          .insert(teamDeliverySettings)
          .values({ teamId: team.id, workspaceId, defaultRepoBindingId: `${workspaceId}-${repo}` })

      const clearRepo = (taskId: string) => db.update(tasks).set({ repoBindingId: null }).where(eq(tasks.id, taskId))

      /** The Team keyed `key`, made the first time: private unless `public`, with the Runs' requester in it when `shared`. */
      const otherTeam = (key: string, kind: 'hidden' | 'shared' | 'public') =>
        Effect.gen(function* () {
          const teamId = `${workspaceId}-${key}`
          const [made] = yield* db.select({ id: teams.id }).from(teams).where(eq(teams.id, teamId))

          if (made !== undefined) return teamId

          yield* seedTeam(db, { workspaceId, teamId, key })

          if (kind !== 'public') yield* setVisibility(teamId, 'private')

          if (kind === 'shared')
            yield* db
              .insert(teamMembers)
              .values({ id: `${teamId}-ada`, teamId, userId: ada, createdAt: toDate(wallClockMillis()) })

          return teamId
        })

      const setVisibility = (teamId: string, visibility: 'private' | 'workspace') =>
        db.update(teams).set({ visibility }).where(eq(teams.id, teamId))

      const moveTo = (taskId: string, teamId: string) =>
        Effect.gen(function* () {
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
              stateId: teamId === team.id ? stateNamed('Backlog') : seededStateId(teamId, 'Backlog'),
              stateCategory: 'backlog'
            })
            .where(eq(tasks.id, taskId))
        })

      /** Moves the Task into a private Team; the Runs' requester is a member of it only when `shared`. */
      const hide = (taskId: string, shared = false) =>
        Effect.flatMap(otherTeam(shared ? 'SHR' : 'HID', shared ? 'shared' : 'hidden'), teamId =>
          moveTo(taskId, teamId)
        )

      return {
        workspaceId,
        ada,
        team,
        as,
        stateNamed,
        newTask,
        lease,
        followUp,
        taskRow,
        followUpsOf,
        runsOn,
        move,
        markForPickup,
        setTriage,
        defaultRepo,
        clearRepo,
        otherTeam,
        setVisibility,
        moveTo,
        hide
      }
    })
  )

contract('following up a Run’s Task on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.effect(
    'files it in the first backlog state not marked for pickup, outside Triage and its rules, related to the Run’s Task',
    () =>
      Effect.gen(function* () {
        const w = yield* workspace('Files')

        const elsewhere = yield* run(
          Effect.flatMap(TeamCommands, commands =>
            commands.create({ workspaceId: w.workspaceId, name: 'Elsewhere', creator: w.ada, actor: w.as(w.ada) })
          )
        )

        yield* run(w.setTriage(true))
        yield* run(
          Effect.flatMap(TeamCommands, commands =>
            commands.setTriageResponsibility({
              workspaceId: w.workspaceId,
              teamId: w.team.id,
              memberIds: [w.ada],
              actor: w.as(w.ada)
            })
          )
        )
        // A rule that moves every Task entering Triage to another Team.
        yield* run(
          Effect.flatMap(TriageRules, rules =>
            rules.create({
              workspaceId: w.workspaceId,
              teamId: w.team.id,
              actor: w.as(w.ada),
              rule: {
                name: 'Everything goes elsewhere',
                enabled: true,
                match: 'any',
                conditions: [
                  { field: 'creatorIsMember', negate: false },
                  { field: 'creatorIsMember', negate: true }
                ],
                actions: [{ kind: 'setTeam', teamId: elsewhere.id }]
              }
            })
          )
        )

        const source = yield* run(w.newTask('Ship the page'))
        // Started as pickup starts a Run, so nobody launched it.
        const { lease, runId } = yield* run(w.lease({ taskId: source.id }))
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            Effect.gen(function* () {
              const [admitted] = yield* db.select({ trigger: runs.triggerJson }).from(runs).where(eq(runs.id, runId))

              if (admitted === undefined) return

              const { metadata: _, ...trigger } = admitted.trigger

              yield* db
                .update(runs)
                .set({ triggerJson: { ...trigger, event: 'task.picked_up', metadata: {} } })
                .where(eq(runs.id, runId))
            })
          )
        )

        const filed = yield* run(w.followUp(lease))

        expect(filed).toEqual({ taskId: expect.any(String), taskKey: expect.any(String), created: true, added: 0 })

        const row = yield* run(w.taskRow(filed.taskId))

        expect(row).toMatchObject({
          teamId: w.team.id,
          stateId: w.stateNamed('Backlog'),
          projectId: null,
          milestoneId: null,
          assigneeId: null,
          triageReason: null,
          origin: { kind: 'follow_up', runId, sourceTaskId: source.id, followUpKind: 'show' }
        })
        expect(row?.origin).toMatchObject({ digest: expect.stringMatching(/^[0-9a-f]{64}$/) })

        const related = yield* run(
          Effect.flatMap(KitmanDb, db =>
            db
              .select({
                taskId: taskRelations.taskId,
                relatedTaskId: taskRelations.relatedTaskId,
                kind: taskRelations.kind
              })
              .from(taskRelations)
              .where(eq(taskRelations.relatedTaskId, filed.taskId))
          )
        )

        expect(related).toEqual([{ taskId: source.id, relatedTaskId: filed.taskId, kind: 'related' }])
        expect(yield* run(w.runsOn(filed.taskId))).toEqual([])
      })
  )

  it.effect('waits in the first unstarted state not marked for pickup, and is refused where there is none', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Parked')
      const source = yield* run(w.newTask('Ship the page'))
      const { lease } = yield* run(w.lease({ taskId: source.id }))

      yield* run(w.markForPickup('Backlog'))

      const filed = yield* run(w.followUp(lease))

      expect((yield* run(w.taskRow(filed.taskId)))?.stateId).toBe(w.stateNamed('Todo'))
      expect(yield* run(w.runsOn(filed.taskId))).toEqual([])

      yield* run(w.markForPickup('Todo'))

      for (const triage of [true, false]) {
        yield* run(w.setTriage(triage))

        const again = yield* run(w.lease({ taskId: source.id }))

        expect(yield* refusalCode(w.followUp(again.lease, { subject: [`triage ${triage}`] }))).toBe(
          'follow_up_no_parked_state'
        )
        expect(yield* run(w.followUpsOf(source.id))).toEqual([{ id: filed.taskId, stateCategory: 'unstarted' }])
        expect(
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ id: tasks.id })
                .from(tasks)
                .where(and(eq(tasks.workspaceId, w.workspaceId), eq(tasks.stateCategory, 'triage')))
            )
          )
        ).toEqual([])
        expect(
          yield* run(
            Effect.flatMap(KitmanDb, db =>
              db
                .select({ step: followUpCalls.stepDigest })
                .from(followUpCalls)
                .where(eq(followUpCalls.runId, again.runId))
            )
          )
        ).toEqual([])
      }
    })
  )

  it.effect('refuses the kind split, a kind out of its format, and a Run with no Task above it, filing nothing', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Refused')
      const source = yield* run(w.newTask('Ship the page'))
      const { lease } = yield* run(w.lease({ taskId: source.id }))

      for (const kind of ['split', 'narrowed', 'kitman-fault'])
        expect(yield* refusalCode(w.followUp(lease, { step: `reserved-${kind}`, kind }))).toBe(
          'follow_up_kind_reserved'
        )

      for (const [index, kind] of ['', 'Show', 'a b', 'x'.repeat(41)].entries())
        expect(yield* refusalCode(w.followUp(lease, { step: `invalid-${index}`, kind }))).toBe('follow_up_kind_invalid')

      expect(yield* run(w.followUpsOf(source.id))).toEqual([])

      const parent = yield* run(w.lease())
      const orphan = yield* run(w.lease({ parentRunId: parent.runId }))

      expect(yield* refusalCode(w.followUp(orphan.lease))).toBe('follow_up_needs_task')
      expect(yield* run(w.followUpsOf(source.id))).toEqual([])
    })
  )

  it.effect('a Child Run with no Task follows up the Task of the nearest Run above it', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Child')
      const source = yield* run(w.newTask('Ship the page'))
      const top = yield* run(w.lease({ taskId: source.id }))
      const middle = yield* run(w.lease({ parentRunId: top.runId }))
      const child = yield* run(w.lease({ parentRunId: middle.runId }))

      const filed = yield* run(w.followUp(child.lease))

      expect(yield* run(w.followUpsOf(source.id))).toEqual([{ id: filed.taskId, stateCategory: 'backlog' }])
    })
  )

  it.effect('gives the follow-up the Run’s repository, else its source Task’s, never the Team’s default', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Repository')
      yield* run(w.defaultRepo('repo-a'))

      const source = yield* run(w.newTask('Ship the page', 'repo-b'))
      const bare = yield* run(w.newTask('Ship the other page'))

      yield* run(w.clearRepo(bare.id))

      const onRepo = yield* run(w.lease({ taskId: source.id, repo: 'repo-c' }))
      const without = yield* run(w.lease({ taskId: source.id }))
      const neither = yield* run(w.lease({ taskId: bare.id }))

      const filed = yield* run(w.followUp(onRepo.lease, { subject: ['run'] }))
      const fallback = yield* run(w.followUp(without.lease, { subject: ['task'] }))
      const none = yield* run(w.followUp(neither.lease, { subject: ['none'] }))

      expect((yield* run(w.taskRow(source.id)))?.repoBindingId).toBe(`${w.workspaceId}-repo-b`)
      expect((yield* run(w.taskRow(filed.taskId)))?.repoBindingId).toBe(`${w.workspaceId}-repo-c`)
      expect((yield* run(w.taskRow(fallback.taskId)))?.repoBindingId).toBe(`${w.workspaceId}-repo-b`)
      expect((yield* run(w.taskRow(none.taskId)))?.repoBindingId).toBeNull()
    })
  )

  it.effect('names a follow-up by its whole kind and subject, whatever their length', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Identity')
      const source = yield* run(w.newTask('Ship the page'))
      const long = 'x'.repeat(24_999)
      const subjects = [[`${long}a`], [`${long}b`], ['A', 'B'], ['A\nB']]
      const filed = []

      for (const [index, subject] of subjects.entries()) {
        const { lease } = yield* run(w.lease({ taskId: source.id }))
        filed.push(yield* run(w.followUp(lease, { step: `s${index}`, subject })))
      }

      expect(filed.map(entry => entry.created)).toEqual([true, true, true, true])
      expect(new Set(filed.map(entry => entry.taskId)).size).toBe(4)

      expect((yield* run(w.taskRow(filed[0]?.taskId ?? '')))?.origin).toMatchObject({
        digest: expect.stringMatching(/^[0-9a-f]{64}$/)
      })
    })
  )

  it.effect(
    'finds the open follow-up again, appends only the criteria it lacks, and files anew once it is closed',
    () =>
      Effect.gen(function* () {
        const w = yield* workspace('Again')
        const source = yield* run(w.newTask('Ship the page'))
        const first = yield* run(w.lease({ taskId: source.id }))
        const filed = yield* run(w.followUp(first.lease, { acceptanceCriteria: ['a', 'b'] }))

        const second = yield* run(w.lease({ taskId: source.id }))

        expect(yield* run(w.followUp(second.lease, { step: 'keep', acceptanceCriteria: ['c'] }))).toEqual({
          ...filed,
          created: false
        })
        expect(
          yield* run(
            w.followUp(second.lease, { step: 'add', existing: 'add_criteria', acceptanceCriteria: ['b', 'c', 'd'] })
          )
        ).toEqual({ ...filed, created: false, added: 2 })
        expect((yield* run(w.taskRow(filed.taskId)))?.acceptanceCriteria).toEqual(['a', 'b', 'c', 'd'])

        for (const closed of ['Done', 'Canceled']) {
          const open = (yield* run(w.followUpsOf(source.id))).find(task => task.stateCategory === 'backlog')

          yield* run(w.move(open?.id ?? '', closed))

          const later = yield* run(w.lease({ taskId: source.id }))
          const anew = yield* run(w.followUp(later.lease))

          expect(anew.created).toBe(true)
          expect(anew.taskId).not.toBe(open?.id)
        }
      })
  )

  it.effect('two invocations of one identity at once from two Runs file one Task', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Together')
      const source = yield* run(w.newTask('Ship the page'))
      const left = yield* run(w.lease({ taskId: source.id }))
      const right = yield* run(w.lease({ taskId: source.id }))

      const both = yield* Effect.all([run(w.followUp(left.lease)), run(w.followUp(right.lease))], {
        concurrency: 'unbounded'
      })

      expect(both.map(entry => entry.created).toSorted((left, right) => Number(left) - Number(right))).toEqual([
        false,
        true
      ])
      expect(both[0]?.taskId).toBe(both[1]?.taskId)
      expect(yield* run(w.followUpsOf(source.id))).toHaveLength(1)
    })
  )

  it.live('a person’s edit in flight lands before the appended criterion, and a stale one is refused', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Edits')
      const source = yield* run(w.newTask('Ship the page'))
      const first = yield* run(w.lease({ taskId: source.id }))
      const filed = yield* run(w.followUp(first.lease, { acceptanceCriteria: ['a'] }))
      const taskId = TaskId.make(filed.taskId)

      const personSaves = (acceptanceCriteria: readonly string[], expectedRevision: number) =>
        Effect.flatMap(TaskCommands, commands =>
          commands.edit({
            workspaceId: w.workspaceId,
            taskId,
            actor: w.as(w.ada),
            acceptanceCriteria,
            expectedRevision
          })
        )

      // The person's edit holds the row while the Step starts, and commits while the Step waits for it.
      const read = yield* run(w.taskRow(filed.taskId))
      const person = yield* holding(personSaves(['a', 'p'], read?.revision ?? 0))
      const second = yield* run(w.lease({ taskId: source.id }))

      const step = yield* Effect.forkChild(
        run(w.followUp(second.lease, { step: 'add', existing: 'add_criteria', acceptanceCriteria: ['a', 'b'] }))
      )

      yield* waitingBehind(person.pid, 'for no key update')
      expect(Exit.isSuccess(yield* person.commit)).toBe(true)

      expect(yield* Fiber.join(step)).toEqual({ ...filed, created: false, added: 1 })
      expect((yield* run(w.taskRow(filed.taskId)))?.acceptanceCriteria).toEqual(['a', 'p', 'b'])

      // A row of the Step's own record, held uncommitted, keeps the Step's transaction open after its edit.
      const third = yield* run(w.lease({ taskId: source.id }))
      const before = yield* run(w.taskRow(filed.taskId))

      const record = yield* holding(
        Effect.flatMap(KitmanDb, db =>
          db.insert(followUpCalls).values({
            runId: third.runId,
            stepDigest: followUpStepDigest('stale'),
            taskId: filed.taskId,
            taskKey: filed.taskKey,
            created: false,
            added: 0
          })
        )
      )

      const appending = yield* Effect.forkChild(
        run(w.followUp(third.lease, { step: 'stale', existing: 'add_criteria', acceptanceCriteria: ['c'] }))
      )

      const step3 = yield* waitingBehind(record.pid, 'insert into "follow_up_calls"')

      // The person read the Task before the Step committed, and saves after it.
      const stale = yield* Effect.forkChild(
        Effect.promise(() => runtime.runPromiseExit(personSaves(['a', 'q'], before?.revision ?? 0)))
      )

      yield* waitingBehind(step3, 'update "tasks"')
      yield* record.rollBack

      expect(yield* Fiber.join(appending)).toEqual({ ...filed, created: false, added: 1 })

      const refused = yield* Fiber.join(stale)

      expect(Exit.isFailure(refused) ? Cause.squash(refused.cause) : undefined).toBeInstanceOf(TaskChanged)
      expect((yield* run(w.taskRow(filed.taskId)))?.acceptanceCriteria).toEqual(['a', 'p', 'b', 'c'])
    })
  )

  it.effect(
    'refuses a person’s save over a revision read before the Step appended, keeping the appended criterion',
    () =>
      Effect.gen(function* () {
        const w = yield* workspace('Stale')
        const source = yield* run(w.newTask('Ship the page'))
        const first = yield* run(w.lease({ taskId: source.id }))
        const filed = yield* run(w.followUp(first.lease, { acceptanceCriteria: ['a'] }))
        const read = yield* run(w.taskRow(filed.taskId))

        const second = yield* run(w.lease({ taskId: source.id }))

        expect(
          yield* run(w.followUp(second.lease, { step: 'add', existing: 'add_criteria', acceptanceCriteria: ['b'] }))
        ).toEqual({ ...filed, created: false, added: 1 })

        const refused = yield* Effect.promise(() =>
          runtime.runPromiseExit(
            Effect.flatMap(TaskCommands, commands =>
              commands.edit({
                workspaceId: w.workspaceId,
                taskId: TaskId.make(filed.taskId),
                actor: w.as(w.ada),
                acceptanceCriteria: ['a', 'c'],
                expectedRevision: read?.revision ?? 0
              })
            )
          )
        )

        expect(Exit.isFailure(refused) ? Cause.squash(refused.cause) : undefined).toBeInstanceOf(TaskChanged)
        expect((yield* run(w.taskRow(filed.taskId)))?.acceptanceCriteria).toEqual(['a', 'b'])
      })
  )

  it.effect('neither reads nor changes a source or follow-up Task moved into a private Team the Run may not read', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Private')
      const source = yield* run(w.newTask('Ship the page'))
      const first = yield* run(w.lease({ taskId: source.id }))
      const filed = yield* run(w.followUp(first.lease, { acceptanceCriteria: ['a'] }))

      yield* run(w.hide(filed.taskId))

      const second = yield* run(w.lease({ taskId: source.id }))

      for (const existing of ['keep', 'add_criteria'] as const) {
        const again = yield* run(w.followUp(second.lease, { step: existing, existing, acceptanceCriteria: ['a', 'b'] }))

        expect(again.taskId).not.toBe(filed.taskId)
        expect(again.taskKey).not.toBe(filed.taskKey)
      }

      expect((yield* run(w.taskRow(filed.taskId)))?.acceptanceCriteria).toEqual(['a'])

      yield* run(w.hide(source.id))

      const before = yield* run(w.followUpsOf(source.id))
      const third = yield* run(w.lease({ taskId: source.id }))
      const child = yield* run(w.lease({ parentRunId: third.runId }))

      expect(yield* refusalCode(w.followUp(third.lease, { step: 'hidden', kind: 'minors' }))).toBe('task_not_found')
      expect(yield* refusalCode(w.followUp(child.lease, { step: 'hidden', kind: 'minors' }))).toBe('task_not_found')
      expect(yield* run(w.followUpsOf(source.id))).toEqual(before)
    })
  )

  it.effect(
    'names no Task in a private Team to a Run whose other readers may not read it, its requester a member',
    () =>
      Effect.gen(function* () {
        const w = yield* workspace('Shared')
        const source = yield* run(w.newTask('Ship the page'))
        const first = yield* run(w.lease({ taskId: source.id }))
        const filed = yield* run(w.followUp(first.lease, { acceptanceCriteria: ['a'] }))

        yield* run(w.hide(filed.taskId, true))

        const second = yield* run(w.lease({ taskId: source.id }))

        for (const existing of ['keep', 'add_criteria'] as const) {
          const again = yield* run(
            w.followUp(second.lease, { step: existing, existing, acceptanceCriteria: ['a', 'b'] })
          )

          expect(again.taskId).not.toBe(filed.taskId)
        }

        expect((yield* run(w.taskRow(filed.taskId)))?.acceptanceCriteria).toEqual(['a'])

        yield* run(w.hide(source.id, true))

        const before = yield* run(w.followUpsOf(source.id))
        const third = yield* run(w.lease({ taskId: source.id }))

        expect(yield* refusalCode(w.followUp(third.lease, { step: 'shared', kind: 'minors' }))).toBe('task_not_found')
        expect(yield* run(w.followUpsOf(source.id))).toEqual(before)
      })
  )

  it.live('files anew when a person completes the open follow-up while the Step waits for it', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Completed')
      const source = yield* run(w.newTask('Ship the page'))
      const first = yield* run(w.lease({ taskId: source.id }))
      const filed = yield* run(w.followUp(first.lease))
      const person = yield* holding(w.move(filed.taskId, 'Done'))
      const second = yield* run(w.lease({ taskId: source.id }))
      const step = yield* Effect.forkChild(run(w.followUp(second.lease)))

      yield* waitingBehind(person.pid, 'for no key update')
      yield* person.commit

      const anew = yield* Fiber.join(step)

      expect(anew.created).toBe(true)
      expect(anew.taskId).not.toBe(filed.taskId)
    })
  )

  it.effect('a replay of a Run’s Step returns what it recorded, also after the Task was completed', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Replay')
      const source = yield* run(w.newTask('Ship the page'))
      const first = yield* run(w.lease({ taskId: source.id }))
      const filed = yield* run(w.followUp(first.lease))
      const second = yield* run(w.lease({ taskId: source.id }))

      const appended = yield* run(
        w.followUp(second.lease, { step: 'add', existing: 'add_criteria', acceptanceCriteria: ['more'] })
      )

      const found = yield* run(w.followUp(second.lease, { step: 'keep' }))

      expect(appended).toEqual({ ...filed, created: false, added: 1 })
      expect(found).toEqual({ ...filed, created: false, added: 0 })

      expect(yield* run(w.followUp(first.lease))).toEqual(filed)

      yield* run(w.move(filed.taskId, 'Done'))

      expect(yield* run(w.followUp(first.lease))).toEqual(filed)
      expect(
        yield* run(w.followUp(second.lease, { step: 'add', existing: 'add_criteria', acceptanceCriteria: ['other'] }))
      ).toEqual(appended)
      expect(yield* run(w.followUp(second.lease, { step: 'keep' }))).toEqual(found)
      expect(yield* run(w.followUpsOf(source.id))).toHaveLength(1)
      expect((yield* run(w.taskRow(filed.taskId)))?.acceptanceCriteria).toEqual(['It shows the page', 'more'])

      const anew = yield* run(w.followUp(second.lease, { step: 'another' }))

      expect(anew.created).toBe(true)
      expect(yield* run(w.followUpsOf(source.id))).toHaveLength(2)
    })
  )

  it.effect('a replay keeps its result after the result’s Task is deleted', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Kept')
      const source = yield* run(w.newTask('Ship the page'))
      const { lease } = yield* run(w.lease({ taskId: source.id }))
      const step = 'build/show-0'
      const filed = yield* run(w.followUp(lease, { step }))

      expect(filed.created).toBe(true)

      yield* run(Effect.flatMap(KitmanDb, db => db.delete(tasks).where(eq(tasks.id, filed.taskId))))

      expect(yield* run(w.followUp(lease, { step }))).toEqual(filed)
      expect(yield* run(w.followUpsOf(source.id))).toEqual([])
    })
  )
  it.effect('takes only a Step name the Run’s journal can record, and refuses any other before filing', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Journalable')
      const source = yield* run(w.newTask('Ship the page'))
      const { runId, lease } = yield* run(w.lease({ taskId: source.id }))
      let seed = 7

      // Random CJK characters, three UTF-8 bytes each, which Postgres cannot compress below its index limit.
      const incompressible = (bytes: number) =>
        Array.from({ length: Math.floor(bytes / 3) }, () => {
          seed = (seed * 1103515245 + 12345) % 2 ** 31

          return String.fromCodePoint(0x4e00 + (seed % 20000))
        }).join('') + 'x'.repeat(bytes % 3)

      const longest = incompressible(followUpStepNameMaxBytes)

      const filed = yield* run(w.followUp(lease, { step: longest }))

      expect(filed.created).toBe(true)
      yield* run(
        Effect.flatMap(KitmanDb, db =>
          db.insert(runJournalActivities).values({
            runId,
            name: `create_tasks/${longest}`,
            attempt: 1,
            exitJson: filed
          })
        )
      )

      for (const step of [incompressible(followUpStepNameMaxBytes + 1), 'show\u00000', 'show-\uD800'])
        expect(yield* refusalCode(w.followUp(lease, { step, subject: [step] }))).toBe('follow_up_step_name_invalid')

      expect(yield* run(w.followUpsOf(source.id))).toEqual([{ id: filed.taskId, stateCategory: 'backlog' }])
      expect(
        yield* run(
          Effect.flatMap(KitmanDb, db =>
            db.select({ step: followUpCalls.stepDigest }).from(followUpCalls).where(eq(followUpCalls.runId, runId))
          )
        )
      ).toEqual([{ step: followUpStepDigest(longest) }])
    })
  )

  it('keeps a lone surrogate’s Step name apart from the replacement character’s', () => {
    expect(followUpStepDigest('show-\uD800')).not.toBe(followUpStepDigest('show-\uFFFD'))
  })

  it.effect('names no private Task to a Run above the Run that asks, nor files where a private Run’s Team is not', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Lineage')
      const shared = yield* w.otherTeam('SHR', 'shared')
      const sibling = yield* w.otherTeam('SIB', 'shared')
      const source = yield* run(w.newTask('Ship the page'))

      yield* run(w.moveTo(source.id, shared))

      // A Workspace-visible parent would journal what its private Child Run returns.
      const parent = yield* run(w.lease())
      const child = yield* run(w.lease({ taskId: source.id, parentRunId: parent.runId, teamId: shared }))

      expect(yield* refusalCode(w.followUp(child.lease))).toBe('task_not_found')
      expect(yield* run(w.followUpsOf(source.id))).toEqual([])

      const own = yield* run(w.lease({ taskId: source.id, teamId: shared }))
      const filed = yield* run(w.followUp(own.lease))

      expect((yield* run(w.taskRow(filed.taskId)))?.teamId).toBe(shared)

      // Every member of the sibling Team may read the private Run, but the Run has no authority there.
      yield* run(w.moveTo(source.id, sibling))

      const elsewhere = yield* run(w.lease({ taskId: source.id, teamId: shared }))

      expect(yield* refusalCode(w.followUp(elsewhere.lease, { step: 'sibling', subject: ['sibling'] }))).toBe(
        'task_not_found'
      )

      // A private Run's id and repository stay out of a public Team.
      yield* run(w.moveTo(source.id, w.team.id))

      const published = yield* run(w.lease({ taskId: source.id, teamId: shared, repo: 'repo-a' }))

      expect(yield* refusalCode(w.followUp(published.lease, { step: 'public', subject: ['public'] }))).toBe(
        'task_not_found'
      )
      expect(yield* run(w.followUpsOf(source.id))).toEqual([{ id: filed.taskId, stateCategory: 'backlog' }])
    })
  )

  it.live('refuses a source moved into a private Team while the Step waited for its turn', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Moved')
      const source = yield* run(w.newTask('Ship the page'))
      const { lease } = yield* run(w.lease({ taskId: source.id }))

      const turn = yield* holding(
        Effect.flatMap(KitmanDb, db =>
          db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`follow_up:${source.id}`}, 0))`)
        )
      )

      const step = yield* Effect.forkChild(refusalCode(w.followUp(lease)))

      yield* waitingBehind(turn.pid, 'pg_advisory_xact_lock')
      yield* run(w.hide(source.id))
      yield* turn.commit

      expect(yield* Fiber.join(step)).toBe('task_not_found')
      expect(yield* run(w.followUpsOf(source.id))).toEqual([])
    })
  )

  it.live('passes over an open follow-up whose Team turned private while the Step waited for its row', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Turned')
      const turned = yield* w.otherTeam('TRN', 'public')
      const source = yield* run(w.newTask('Ship the page'))
      const first = yield* run(w.lease({ taskId: source.id }))
      const filed = yield* run(w.followUp(first.lease, { acceptanceCriteria: ['a'] }))

      yield* run(w.moveTo(filed.taskId, turned))

      const person = yield* holding(
        Effect.flatMap(KitmanDb, db =>
          db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, filed.taskId)).for('no key update')
        )
      )

      const second = yield* run(w.lease({ taskId: source.id }))

      const step = yield* Effect.forkChild(
        run(w.followUp(second.lease, { existing: 'add_criteria', acceptanceCriteria: ['a', 'b'] }))
      )

      yield* waitingBehind(person.pid, 'for no key update')
      yield* run(w.setVisibility(turned, 'private'))
      yield* person.commit

      const anew = yield* Fiber.join(step)

      expect(anew).toMatchObject({ created: true, added: 0 })
      expect(anew.taskId).not.toBe(filed.taskId)
      expect((yield* run(w.taskRow(filed.taskId)))?.acceptanceCriteria).toEqual(['a'])
    })
  )

  it.live('picks the parked state after a workflow edit in flight commits', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Workflow')
      const source = yield* run(w.newTask('Ship the page'))

      const workflowEdit = (stateName: string) =>
        holding(
          Effect.flatMap(KitmanDb, db =>
            Effect.andThen(
              db
                .update(taskTeams)
                .set({ revision: sql`${taskTeams.revision} + 1` })
                .where(eq(taskTeams.teamId, w.team.id)),
              w.markForPickup(stateName)
            )
          )
        )

      const backlog = yield* workflowEdit('Backlog')
      const first = yield* run(w.lease({ taskId: source.id }))
      const step = yield* Effect.forkChild(run(w.followUp(first.lease)))

      yield* waitingBehind(backlog.pid, 'for no key update')
      yield* backlog.commit

      const filed = yield* Fiber.join(step)

      expect((yield* run(w.taskRow(filed.taskId)))?.stateId).toBe(w.stateNamed('Todo'))

      const todo = yield* workflowEdit('Todo')
      const second = yield* run(w.lease({ taskId: source.id }))
      const refused = yield* Effect.forkChild(refusalCode(w.followUp(second.lease, { subject: ['another'] })))

      yield* waitingBehind(todo.pid, 'for no key update')
      yield* todo.commit

      expect(yield* Fiber.join(refused)).toBe('follow_up_no_parked_state')
      expect(yield* run(w.followUpsOf(source.id))).toEqual([{ id: filed.taskId, stateCategory: 'unstarted' }])
    })
  )

  it.effect('cuts a long title without splitting a character', () =>
    Effect.gen(function* () {
      const w = yield* workspace('Title')
      const source = yield* run(w.newTask('Ship the page'))
      const { lease } = yield* run(w.lease({ taskId: source.id }))
      const filed = yield* run(w.followUp(lease, { title: `${'a'.repeat(239)}😀 and more` }))

      const [row] = yield* run(
        Effect.flatMap(KitmanDb, db => db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, filed.taskId)))
      )

      expect(row?.title).toBe('a'.repeat(239))
    })
  )
})
