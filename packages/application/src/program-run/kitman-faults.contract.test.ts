import { afterAll, describe, expect, it } from '@effect/vitest'
import { createId, journalFailure } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { toDate, wallClockMillis } from '@kitman/core/time'
import {
  agentHosts,
  agents,
  events,
  feedbackBlockers,
  feedbackDrafts,
  kitmanFeedback,
  labels,
  members,
  missions,
  organizations,
  pmRuns,
  questions,
  runJournalDeferreds,
  runnerReplicas,
  runners,
  runs,
  taskHistory,
  taskLabels,
  taskRelations,
  tasks,
  taskThreadEntries,
  taskTypes,
  teams,
  users,
  visions,
  workflowStates,
  workspaceFeedbackSettings
} from '@kitman/db'
import { kitmanPgClientLayer } from '@kitman/db/pg'
import { testPostgresUrl } from '@kitman/db/test-postgres'
import { TaskCommands, TeamCommands } from '@kitman/tasks/application'
import { type Actor, parkedByPmLabel, TaskId, TaskTypeId, UserId, WorkflowStateId } from '@kitman/tasks/domain'
import { NotificationsPgLive, TasksLive } from '@kitman/tasks/infrastructure'
import { and, asc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Layer from 'effect/Layer'
import * as ManagedRuntime from 'effect/ManagedRuntime'
import * as Predicate from 'effect/Predicate'
import * as Redacted from 'effect/Redacted'
import { ConfirmedFeedbackFiler } from '../confirmed-feedback-filer'
import { KitmanDb, KitmanDbLive } from '../db'
import { deployedLoop } from '../deployed-loop.test-support'
import { reconcileFeedbackFixes } from '../feedback-fixes'
import {
  FeedbackForwarder,
  FeedbackForwarderLive,
  FeedbackIntakeClient,
  httpFeedbackIntakeClient
} from '../feedback-forwarding'
import {
  buildAgainOption,
  leaveBlockedOption,
  undeliverableFeedbackDeferred
} from '../undeliverable-feedback-questions'
import { type ProgramLease, ProgramRunStore, ProgramRunStoreLive } from '../program-run.store'

const contract = testPostgresUrl === undefined ? describe.skip : describe

const id = `kitman-faults-${process.pid}-${wallClockMillis()}-${createId()}`

const runningVersion = '0.10.67'

const client = kitmanPgClientLayer({ url: Redacted.make(testPostgresUrl ?? 'postgres://unused') })

const database = KitmanDbLive.pipe(Layer.provide(client))

/** Files as the control plane does, in the caller's transaction, without the Task it files in Kitman's own Workspace. */
const filer = Layer.effect(
  ConfirmedFeedbackFiler,
  Effect.map(KitmanDb, db =>
    ConfirmedFeedbackFiler.of({
      configured: true,
      hosting: 'cloud',
      kitmanVersion: runningVersion,
      file: feedback =>
        db
          .insert(kitmanFeedback)
          .values({
            id: feedback.id,
            submissionId: feedback.submissionId,
            kind: 'bug',
            payload: feedback.payload,
            senderWorkspaceId: feedback.workspaceId,
            senderType: feedback.sender.type,
            senderId: feedback.sender.id,
            status: 'received'
          })
          .pipe(Effect.orDie, Effect.as({ id: feedback.id }))
    })
  )
).pipe(Layer.provide(database))

const runtime = ManagedRuntime.make(
  Layer.provideMerge(
    ProgramRunStoreLive,
    Layer.mergeAll(
      database,
      filer,
      NotificationsPgLive.pipe(Layer.provide(client)),
      TasksLive.pipe(Layer.provide(client))
    )
  ).pipe(Layer.provideMerge(client))
)

type Services = ManagedRuntime.ManagedRuntime.Services<typeof runtime>

const run = <A, E>(effect: Effect.Effect<A, E, Services>) => Effect.promise(() => runtime.runPromise(effect))

const refusal = <A, E>(effect: Effect.Effect<A, E, Services>) =>
  Effect.map(
    Effect.promise(() => runtime.runPromiseExit(Effect.flip(effect))),
    exit => (Exit.isSuccess(exit) && Predicate.hasProperty(exit.value, 'code') ? exit.value.code : undefined)
  )

/** A Workspace with a Mission led by Ada and the leased Run that is its PM. */
const drivenMission = (name: string) =>
  run(
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const store = yield* ProgramRunStore
      const commands = yield* TaskCommands
      const workspaceId = `${id}-${name}`
      const ada = UserId.make(`${workspaceId}-ada`)
      const actor: Actor = { type: 'human', id: ada }
      const now = toDate(wallClockMillis())

      yield* db.insert(organizations).values({ id: workspaceId, name, slug: workspaceId, createdAt: now })
      yield* db.insert(users).values({ id: ada, name: ada, email: `${ada}@example.com` })
      yield* db
        .insert(members)
        .values({ id: `${ada}-member`, organizationId: workspaceId, userId: ada, createdAt: now })

      const team = yield* (yield* TeamCommands).createFirstTeam({ workspaceId, name, member: ada, actor })

      const stateNamed = (stateName: string) =>
        WorkflowStateId.make(team.states.find(state => state.name === stateName)?.id ?? '')

      const pickup = stateNamed('Todo')

      yield* db.update(workflowStates).set({ agentPickup: true }).where(eq(workflowStates.id, pickup))

      const runnerId = `${workspaceId}-runner`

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
        scopeKind: 'workspace',
        teamAccessMode: 'all',
        name: runnerId,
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
        id: `${runnerId}-replica`,
        workspaceId,
        runnerId,
        name: runnerId,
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
        digest: digestSha256(`${workspaceId}:pm`, 'hex'),
        loopSlug: 'pm',
        manifest: { id: 'pm', capabilities: ['ask'], checkout: 'none' },
        bundle: 'pm'
      })

      const admit = store.admit({
        workspaceId,
        teamId: team.id,
        loop: 'pm',
        input: {},
        actor: { actorType: 'human', actorId: ada },
        requestedByUserId: ada
      })

      const leased = Effect.gen(function* () {
        const admitted = yield* admit

        const claimed = yield* store.claimOrchestration({
          workspaceId,
          teamIds: [team.id],
          runnerId,
          runnerReplicaId: `${runnerId}-replica`,
          capacitySlot: `slot-${createId()}`,
          idempotencyKey: createId()
        })

        if (claimed?.runId !== admitted.id) return yield* Effect.die(`no orchestration for ${admitted.id}`)

        const lease: ProgramLease = {
          workUnitId: claimed.id,
          leaseOwnerId: claimed.lease.leaseOwnerId,
          runnerReplicaId: claimed.lease.runnerReplicaId,
          leaseId: claimed.lease.leaseId,
          attempt: claimed.lease.attempt,
          fencingToken: claimed.lease.fencingToken,
          capacitySlot: claimed.lease.capacitySlot
        }

        return { runId: admitted.id, lease }
      })

      const { runId: pmRunId, lease } = yield* leased
      const visionId = `${workspaceId}-vision`
      const missionId = `${workspaceId}-mission`

      yield* db.insert(visions).values({ id: visionId, workspaceId, name, status: 'active', pmRunId })
      yield* db.insert(missions).values({ id: missionId, workspaceId, name, status: 'active', leadId: ada, visionId })
      yield* db
        .insert(pmRuns)
        .values({ runId: pmRunId, workspaceId, visionId, startedBy: ada, idempotencyKey: createId() })

      const newTask = (title: string) =>
        Effect.gen(function* () {
          const [type] = yield* db
            .select({ id: taskTypes.id })
            .from(taskTypes)
            .where(and(eq(taskTypes.workspaceId, workspaceId), eq(taskTypes.isDefault, true)))

          const made = yield* commands.create({
            workspaceId,
            teamId: team.id,
            title,
            stateId: stateNamed('Backlog'),
            typeId: TaskTypeId.make(type?.id ?? ''),
            origin: { kind: 'manual' },
            actor
          })

          yield* db.update(tasks).set({ missionId }).where(eq(tasks.id, made.id))

          return made.id
        })

      /** A Task of the Mission the PM parked. */
      const parkedTask = (title: string) =>
        Effect.tap(newTask(title), taskId => store.parkTask(lease, { step: `park:${taskId}`, taskId, missionId }))

      /** A Run that failed in its verify Step with an error of class `errorClass`. */
      const failedRun = (errorClass: string) =>
        Effect.gen(function* () {
          const admitted = yield* admit

          yield* db.insert(runJournalDeferreds).values({
            runId: admitted.id,
            name: 'verify/checks',
            exitJson: journalFailure({ _tag: errorClass })
          })
          yield* db
            .update(runs)
            .set({ status: 'failed', completedAt: toDate(wallClockMillis()) })
            .where(eq(runs.id, admitted.id))

          return admitted.id
        })

      const fault = (taskId: string, runIds: readonly string[], step = `file:${taskId}`) =>
        store.fileKitmanBug(lease, { step, missionId, taskId, runIds, suspectedCause: 'The lease sweeper raced it' })

      const taskRow = (taskId: string) =>
        db
          .select()
          .from(tasks)
          .where(eq(tasks.id, taskId))
          .pipe(Effect.flatMap(([row]) => (row === undefined ? Effect.die(`no Task ${taskId}`) : Effect.succeed(row))))

      const labelsOf = (taskId: string) =>
        db
          .select({ name: labels.name })
          .from(taskLabels)
          .innerJoin(labels, eq(labels.id, taskLabels.labelId))
          .where(eq(taskLabels.taskId, taskId))
          .pipe(Effect.map(rows => rows.map(row => row.name)))

      const notesOf = (taskId: string) =>
        db
          .select({ content: taskThreadEntries.content })
          .from(taskThreadEntries)
          .where(eq(taskThreadEntries.taskId, taskId))
          .orderBy(asc(taskThreadEntries.createdAt))
          .pipe(Effect.map(rows => rows.map(row => row.content)))

      const historyOf = (taskId: string) =>
        db
          .select({ event: taskHistory.event, occurredAt: taskHistory.occurredAt })
          .from(taskHistory)
          .where(eq(taskHistory.taskId, taskId))
          .orderBy(asc(taskHistory.sequence))

      const blockedBy = (blockerTaskId: string) =>
        db
          .select({ taskId: taskRelations.relatedTaskId })
          .from(taskRelations)
          .where(and(eq(taskRelations.taskId, blockerTaskId), eq(taskRelations.kind, 'blocks')))
          .pipe(Effect.map(rows => rows.map(row => row.taskId).toSorted()))

      const feedbackSent = db.select().from(kitmanFeedback).where(eq(kitmanFeedback.senderWorkspaceId, workspaceId))

      const agentsMaySend = (agentFeedbackBugs: 'on' | 'off') =>
        db
          .insert(workspaceFeedbackSettings)
          .values({ workspaceId, agentFeedbackBugs })
          .onConflictDoUpdate({ target: workspaceFeedbackSettings.workspaceId, set: { agentFeedbackBugs } })

      const move = (taskId: string, stateName: string) =>
        commands.changeState({ workspaceId, taskId: TaskId.make(taskId), stateId: stateNamed(stateName), actor })

      const publishFix = (feedbackId: string, fixReleaseTag: string) =>
        db.update(kitmanFeedback).set({ resolution: 'Fixed', fixReleaseTag }).where(eq(kitmanFeedback.id, feedbackId))

      return {
        db,
        store,
        workspaceId,
        ada,
        missionId,
        pmRunId,
        lease,
        leased,
        team,
        pickup,
        stateNamed,
        newTask,
        parkedTask,
        failedRun,
        fault,
        taskRow,
        labelsOf,
        notesOf,
        historyOf,
        blockedBy,
        feedbackSent,
        agentsMaySend,
        move,
        publishFix
      }
    })
  )

type Driven = Effect.Success<ReturnType<typeof drivenMission>>

/** A parked Task whose failed Run Kitman is at fault for, filed as the Mission's blocker. */
const filedFault = (m: Driven, errorClass = 'StepFailed') =>
  run(
    Effect.gen(function* () {
      const taskId = yield* m.parkedTask('Save drafts')
      const runId = yield* m.failedRun(errorClass)

      return { taskId, runId, filed: yield* m.fault(taskId, [runId]) }
    })
  )

contract('A Kitman fault as a Mission blocker, on Postgres', () => {
  afterAll(() => runtime.dispose())

  it.live('files one Backlog Bug that blocks the parked Task, its note holding the evidence and suspected cause', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('files')
      const { taskId, runId, filed } = yield* filedFault(m)

      expect(filed).toMatchObject({ errorClass: 'StepFailed', created: true, sending: 'agent' })
      expect(yield* run(m.taskRow(filed.blockerTaskId))).toMatchObject({
        title: 'Kitman bug: StepFailed',
        taskKey: filed.blockerTaskKey,
        stateId: m.stateNamed('Backlog'),
        missionId: m.missionId
      })
      expect(yield* run(m.blockedBy(filed.blockerTaskId))).toEqual([taskId])

      const [note, ...more] = yield* run(m.notesOf(filed.blockerTaskId))

      expect(more).toEqual([])
      expect(note).toContain(`Run ${runId}: StepFailed in a Step of kind verify`)
      expect(note).toContain('Suspected cause: The lease sweeper raced it')
      expect(yield* run(m.notesOf(taskId))).toEqual([])
      expect(yield* run(m.feedbackSent)).toEqual([])
    })
  )

  it.live('blocks a second Task of the same fault with the existing blocker, and files another fault apart', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('folds')
      const first = yield* filedFault(m)
      const second = yield* filedFault(m)
      const other = yield* filedFault(m, 'RunnerRpcError')

      expect(second.filed).toMatchObject({ blockerTaskId: first.filed.blockerTaskId, created: false })
      expect(yield* run(m.blockedBy(first.filed.blockerTaskId))).toEqual([first.taskId, second.taskId].toSorted())
      expect(yield* run(m.notesOf(first.filed.blockerTaskId))).toHaveLength(2)
      expect(other.filed.created).toBe(true)
      expect(other.filed.blockerTaskId).not.toBe(first.filed.blockerTaskId)

      // A replayed Step relates and notes nothing again.
      expect(yield* run(m.fault(second.taskId, [second.runId]))).toMatchObject({
        blockerTaskId: first.filed.blockerTaskId,
        created: false
      })
      expect(yield* run(m.notesOf(first.filed.blockerTaskId))).toHaveLength(2)

      yield* run(m.move(first.filed.blockerTaskId, 'Done'))

      const again = yield* filedFault(m)

      expect(again.filed.created).toBe(true)
    })
  )

  it.live('never folds a fault of unknown class, and files one whose Runs did not fail with no evidence to send', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('unknown')
      const first = yield* filedFault(m, 'NoSuchError')
      const second = yield* filedFault(m, 'NoSuchError')
      const taskId = yield* run(m.parkedTask('Goes idle'))
      const idle = yield* run(m.fault(taskId, [m.pmRunId]))

      expect(first.filed).toMatchObject({ errorClass: 'unknown', created: true, sending: 'agent' })
      expect(second.filed.created).toBe(true)
      expect(idle).toMatchObject({ errorClass: 'unknown', created: true, sending: 'no_evidence' })
      expect((yield* run(m.notesOf(idle.blockerTaskId))).at(-1)).toContain('wait until a person acts')
      expect((yield* run(m.notesOf(first.filed.blockerTaskId))).at(-1)).not.toContain('wait until a person acts')
      expect(
        yield* refusal(
          m.store.sendKitmanBug(m.lease, {
            step: 'send',
            missionId: m.missionId,
            blockerTaskId: idle.blockerTaskId,
            runIds: [m.pmRunId]
          })
        )
      ).toBe('step_refused')
    })
  )

  it.live('is never released to pickup itself, while the Mission still releases its other Backlog', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('kept')
      const { filed } = yield* filedFault(m)
      const free = yield* run(m.newTask('Free'))

      expect(yield* run(m.store.releaseBacklog(m.lease, { missionId: m.missionId }))).toEqual({
        released: [{ taskId: free, fromStateId: m.stateNamed('Backlog'), stateId: m.pickup }]
      })
      expect((yield* run(m.taskRow(filed.blockerTaskId))).stateCategory).toBe('backlog')
    })
  )

  it.live('is sent once by the agent when the Workspace lets it, and linked with a note', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('sends')
      const { taskId, runId, filed } = yield* filedFault(m)

      const send = m.store.sendKitmanBug(m.lease, {
        step: 'send',
        missionId: m.missionId,
        blockerTaskId: filed.blockerTaskId,
        runIds: [runId]
      })

      const sent = yield* run(send)

      expect(yield* run(send)).toEqual(sent)
      expect(sent.fixed).toBe(false)

      const [feedback, ...more] = yield* run(m.feedbackSent)

      expect(more).toEqual([])
      expect(feedback).toMatchObject({
        id: sent.feedbackId,
        senderType: 'agent',
        payload: {
          kind: 'bug',
          evidence: {
            kitmanVersion: runningVersion,
            failures: [{ runId, stepKind: 'verify', errorClass: 'StepFailed' }]
          }
        }
      })
      expect(encodeJsonStringSync(feedback?.payload ?? null)).not.toContain('sweeper')
      expect((yield* run(m.notesOf(filed.blockerTaskId))).at(-1)).toContain(`Kitman Feedback ${sent.feedbackId}`)
      expect(yield* run(m.fault(taskId, [runId], 'again'))).toMatchObject({ sending: 'handled' })

      yield* run(m.agentsMaySend('off'))

      const other = yield* filedFault(m, 'RunnerRpcError')

      expect(other.filed.sending).toBe('person')
      expect(
        yield* refusal(
          m.store.sendKitmanBug(m.lease, {
            step: 'send:2',
            missionId: m.missionId,
            blockerTaskId: other.filed.blockerTaskId,
            runIds: [other.runId]
          })
        )
      ).toBe('step_refused')
      expect(yield* run(m.feedbackSent)).toHaveLength(1)
    })
  )

  /** Asks the lead about a filed fault in a Workspace whose agents may not send. */
  const askedLead = (name: string) =>
    Effect.gen(function* () {
      const m = yield* drivenMission(name)

      yield* run(m.agentsMaySend('off'))

      const fault = yield* filedFault(m)

      const askIn = (step: string) =>
        m.store.confirmKitmanBug(m.lease, {
          step,
          missionId: m.missionId,
          blockerTaskId: fault.filed.blockerTaskId,
          runIds: [fault.runId],
          recommendation: 'Send',
          reason: 'Only a fix unblocks it'
        })

      const ask = askIn('ask')
      const { questionId } = yield* run(ask)

      const answer = (value: string) =>
        m.store.answerQuestion({ questionId, value, answeredByUserId: m.ada, idempotencyKey: createId() })

      const settled = m.db
        .select({ correlation: events.correlationJson, data: events.payloadJson })
        .from(events)
        .where(
          and(eq(events.eventType, 'question.settled'), sql`${events.payloadJson} ->> 'questionId' = ${questionId}`)
        )

      return { ...m, ...fault, ask, askIn, questionId, answer, settled }
    })

  it.live("asks the Mission's lead once, recommending Send, and links the Feedback their Send produces", () =>
    Effect.gen(function* () {
      const m = yield* askedLead('asks')

      expect(m.filed.sending).toBe('person')
      expect(yield* run(m.ask)).toEqual({ questionId: m.questionId, runId: m.pmRunId })
      expect(yield* run(m.askIn('ask again'))).toEqual({ questionId: m.questionId, runId: m.pmRunId })
      expect(yield* run(m.fault(m.taskId, [m.runId], 'again'))).toMatchObject({ sending: 'handled' })

      const [question] = yield* run(m.db.select().from(questions).where(eq(questions.id, m.questionId)))

      expect(question).toMatchObject({
        runId: m.pmRunId,
        humanOnly: true,
        recommended: 'Send',
        recommendationReason: 'Only a fix unblocks it',
        pmKind: 'irreversible',
        pmRecommendation: 'Send',
        pmReason: 'Only a fix unblocks it',
        askedByRunId: m.pmRunId,
        pmMissionId: m.missionId,
        responderPolicyJson: { eligibleMemberIds: [m.ada], allowWorkspaceAdmins: false }
      })
      expect(question?.prompt).not.toContain('sweeper')
      expect(yield* run(m.feedbackSent)).toEqual([])

      yield* run(m.answer('Send'))

      const [feedback] = yield* run(m.feedbackSent)
      const feedbackId = feedback?.id ?? ''

      expect(feedback).toMatchObject({ senderType: 'person', senderId: m.ada })
      expect(yield* run(m.settled)).toMatchObject([
        { correlation: { missionId: m.missionId }, data: { answer: 'Send', feedbackId } }
      ])

      const link = m.store.blockOnFeedback(m.lease, {
        step: 'link',
        missionId: m.missionId,
        blockerTaskId: m.filed.blockerTaskId,
        feedbackId
      })

      expect(yield* run(link)).toEqual({ feedbackId, fixed: false })
      expect(yield* run(link)).toEqual({ feedbackId, fixed: false })
      expect((yield* run(m.notesOf(m.filed.blockerTaskId))).at(-1)).toContain(`Kitman Feedback ${feedbackId}`)
      expect(
        yield* run(
          m.db
            .select({ feedbackId: feedbackBlockers.feedbackId })
            .from(feedbackBlockers)
            .where(
              and(
                eq(feedbackBlockers.blockerTaskId, m.filed.blockerTaskId),
                eq(feedbackBlockers.feedbackId, feedbackId)
              )
            )
        )
      ).toEqual([{ feedbackId }])

      // A retried Step finds the Question it asked, though it is answered.
      expect(yield* run(m.ask)).toEqual({ questionId: m.questionId, runId: m.pmRunId })
      expect(yield* run(m.feedbackSent)).toHaveLength(1)
    })
  )

  it.live("sends nothing on Don't send, and keeps the blocker and its parked Task", () =>
    Effect.gen(function* () {
      const m = yield* askedLead('declines')

      yield* run(m.answer("Don't send"))

      expect(yield* run(m.feedbackSent)).toEqual([])
      expect((yield* run(m.taskRow(m.filed.blockerTaskId))).stateCategory).toBe('backlog')
      expect(yield* run(m.blockedBy(m.filed.blockerTaskId))).toEqual([m.taskId])
      expect((yield* run(m.taskRow(m.taskId))).stateCategory).toBe('backlog')
      expect(yield* run(m.labelsOf(m.taskId))).toEqual([parkedByPmLabel])

      expect(yield* run(m.ask)).toEqual({ questionId: m.questionId, runId: m.pmRunId })

      const second = yield* filedFault(m)

      expect(second.filed).toMatchObject({ blockerTaskId: m.filed.blockerTaskId, created: false, sending: 'handled' })
      expect(yield* run(m.db.select().from(feedbackDrafts).where(eq(feedbackDrafts.runId, m.pmRunId)))).toHaveLength(1)
    })
  )

  it.live('completes the blocker once its fix runs, then unparks to pickup each Task still parked, in one update', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('unparks')
      const first = yield* filedFault(m)
      const second = yield* filedFault(m)
      const moved = yield* filedFault(m)
      const { blockerTaskId } = first.filed

      const { feedbackId } = yield* run(
        m.store.sendKitmanBug(m.lease, {
          step: 'send',
          missionId: m.missionId,
          blockerTaskId,
          runIds: [first.runId]
        })
      )

      yield* run(m.move(moved.taskId, 'In Progress'))
      yield* run(m.publishFix(feedbackId, runningVersion))

      expect(yield* run(reconcileFeedbackFixes(runningVersion, { feedbackIds: [feedbackId] }))).toBe(1)
      expect((yield* run(m.taskRow(blockerTaskId))).stateCategory).toBe('completed')

      const before = (yield* run(m.historyOf(first.taskId))).length
      const untouched = yield* run(m.taskRow(moved.taskId))
      const runsBefore = yield* run(m.db.select({ id: runs.id }).from(runs).where(eq(runs.workspaceId, m.workspaceId)))
      const unpark = m.store.unparkTasks(m.lease, { missionId: m.missionId, blockerTaskId })
      const { unparked, withoutPickup } = yield* run(unpark)

      expect(withoutPickup).toEqual([])
      expect(unparked.map(task => task.taskId).toSorted()).toEqual([first.taskId, second.taskId].toSorted())
      expect(unparked.map(task => task.fromStateId)).toEqual([m.stateNamed('Backlog'), m.stateNamed('Backlog')])

      for (const taskId of [first.taskId, second.taskId]) {
        expect((yield* run(m.taskRow(taskId))).stateId).toBe(m.pickup)
        expect(yield* run(m.labelsOf(taskId))).toEqual([])
      }

      const changes = (yield* run(m.historyOf(first.taskId))).slice(before)

      expect(changes.map(change => change.event).toSorted()).toEqual(['TaskLabelsChanged', 'TaskStateChanged'])
      expect(new Set(changes.map(change => change.occurredAt.getTime())).size).toBe(1)
      expect(yield* run(m.taskRow(moved.taskId))).toEqual(untouched)
      expect(yield* run(m.db.select({ id: runs.id }).from(runs).where(eq(runs.workspaceId, m.workspaceId)))).toEqual(
        runsBefore
      )
      expect(yield* run(unpark)).toEqual({ unparked: [], withoutPickup: [] })
    })
  )

  it.live('asks a person once, with the failure, when no intake takes the Feedback its blocker waits on', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('undeliverable')
      const { runId, filed } = yield* filedFault(m)

      const { feedbackId } = yield* run(
        m.store.sendKitmanBug(m.lease, {
          step: 'send',
          missionId: m.missionId,
          blockerTaskId: filed.blockerTaskId,
          runIds: [runId]
        })
      )

      const [sent] = yield* run(m.feedbackSent)
      const failure = 'Feedback is not configured on this control plane'

      /** Answers as an intake that is off, and the Feedback other tests left pending with a passing 503. */
      const intakeOff = HttpClient.make(request =>
        Effect.sync(() => {
          const ours =
            Predicate.isTagged(request.body, 'Uint8Array') &&
            new TextDecoder().decode(request.body.body).includes(sent?.submissionId ?? feedbackId)

          return HttpClientResponse.fromWeb(
            request,
            Response.json(ours ? { error: { code: 'feedback_not_configured', message: failure } } : {}, { status: 503 })
          )
        })
      )

      const forwarder = FeedbackForwarderLive.pipe(
        Layer.provide(
          Layer.succeed(FeedbackIntakeClient)(httpFeedbackIntakeClient('https://intake.example.test', intakeOff))
        )
      )

      yield* run(m.db.update(kitmanFeedback).set({ forwardState: 'pending' }).where(eq(kitmanFeedback.id, feedbackId)))

      for (let attempt = 0; attempt < 10; attempt++) {
        // Due again, and before any Feedback other tests left pending.
        yield* run(
          m.db
            .update(kitmanFeedback)
            .set({ forwardAfter: null, createdAt: toDate(0) })
            .where(eq(kitmanFeedback.id, feedbackId))
        )
        yield* run(FeedbackForwarder.use(({ forward }) => forward).pipe(Effect.provide(forwarder)))
      }

      const asked = yield* run(
        m.db
          .select({
            prompt: questions.prompt,
            pmReason: questions.pmReason,
            recommendationReason: questions.recommendationReason
          })
          .from(questions)
          .where(and(eq(questions.workspaceId, m.workspaceId), eq(questions.status, 'open')))
      )

      expect(asked, 'open Questions about the undeliverable Feedback').toHaveLength(1)
      expect(encodeJsonStringSync(asked)).toContain(failure)
    })
  )

  it.live(
    'offers Build again to end an undeliverable blocker and unpark its Task, and Leave blocked keeps it parked',
    () =>
      Effect.gen(function* () {
        const m = yield* drivenMission('undeliverable-answer')
        const failure = 'Feedback is not configured on this control plane'

        yield* run(
          m.db
            .update(runs)
            .set({ grantedCapabilities: ['ask', 'read_mission'] })
            .where(eq(runs.id, m.pmRunId))
        )

        const intakeOff = (submissionId: string) =>
          FeedbackForwarderLive.pipe(
            Layer.provide(
              Layer.succeed(FeedbackIntakeClient)(
                httpFeedbackIntakeClient(
                  'https://intake.example.test',
                  HttpClient.make(request =>
                    Effect.sync(() => {
                      const ours =
                        Predicate.isTagged(request.body, 'Uint8Array') &&
                        new TextDecoder().decode(request.body.body).includes(submissionId)

                      return HttpClientResponse.fromWeb(
                        request,
                        Response.json(ours ? { error: { code: 'feedback_not_configured', message: failure } } : {}, {
                          status: 503
                        })
                      )
                    })
                  )
                )
              )
            )
          )

        const failDelivery = (feedbackId: string) =>
          Effect.gen(function* () {
            const [row] = yield* run(
              m.db
                .select({ submissionId: kitmanFeedback.submissionId })
                .from(kitmanFeedback)
                .where(eq(kitmanFeedback.id, feedbackId))
            )

            yield* run(
              m.db
                .update(kitmanFeedback)
                .set({ forwardState: 'pending', forwardAfter: null, createdAt: toDate(0) })
                .where(eq(kitmanFeedback.id, feedbackId))
            )
            yield* run(
              FeedbackForwarder.use(({ forward }) => forward).pipe(Effect.provide(intakeOff(row?.submissionId ?? '')))
            )
            yield* run(
              FeedbackForwarder.use(({ forward }) => forward).pipe(Effect.provide(intakeOff(row?.submissionId ?? '')))
            )

            const [question] = yield* run(
              m.db
                .select()
                .from(questions)
                .where(and(eq(questions.workspaceId, m.workspaceId), eq(questions.status, 'open')))
            )

            return question
          })

        // First fault: answered with "Build again".
        const first = yield* filedFault(m, 'StepFailed')

        const firstSent = yield* run(
          m.store.sendKitmanBug(m.lease, {
            step: 'send-1',
            missionId: m.missionId,
            blockerTaskId: first.filed.blockerTaskId,
            runIds: [first.runId]
          })
        )

        const firstQuestion = yield* failDelivery(firstSent.feedbackId)

        expect(firstQuestion?.options).toEqual([buildAgainOption, leaveBlockedOption])
        expect(firstQuestion?.humanOnly).toBe(true)

        const blockedKey = (yield* run(m.taskRow(first.taskId))).taskKey

        const standingBefore = yield* run(m.store.missionStanding(m.lease, m.missionId))

        expect(standingBefore.needingPerson).toEqual([{ id: first.taskId, key: blockedKey, reason: failure }])

        yield* run(
          m.store.answerQuestion({
            questionId: firstQuestion?.id ?? '',
            value: buildAgainOption,
            answeredByUserId: m.ada,
            idempotencyKey: createId()
          })
        )

        expect((yield* run(m.taskRow(first.filed.blockerTaskId))).stateCategory).toBe('completed')
        expect((yield* run(m.taskRow(first.taskId))).stateId).toBe(m.pickup)
        expect(yield* run(m.labelsOf(first.taskId))).toEqual([])
        expect((yield* run(m.store.missionStanding(m.lease, m.missionId))).needingPerson).toBeUndefined()

        // Second fault: answered with "Leave blocked".
        const second = yield* filedFault(m, 'RunnerRpcError')

        const secondSent = yield* run(
          m.store.sendKitmanBug(m.lease, {
            step: 'send-2',
            missionId: m.missionId,
            blockerTaskId: second.filed.blockerTaskId,
            runIds: [second.runId]
          })
        )

        const secondQuestion = yield* failDelivery(secondSent.feedbackId)

        yield* run(
          m.store.answerQuestion({
            questionId: secondQuestion?.id ?? '',
            value: leaveBlockedOption,
            answeredByUserId: m.ada,
            idempotencyKey: createId()
          })
        )

        expect((yield* run(m.taskRow(second.filed.blockerTaskId))).stateCategory).toBe('backlog')
        expect((yield* run(m.taskRow(second.taskId))).stateCategory).toBe('backlog')
        expect(yield* run(m.labelsOf(second.taskId))).toEqual([parkedByPmLabel])
        expect((yield* run(m.store.missionStanding(m.lease, m.missionId))).needingPerson).toEqual([
          { id: second.taskId, key: (yield* run(m.taskRow(second.taskId))).taskKey, reason: failure }
        ])

        // Forged deferredName via putQuestion is refused.
        const forgedDeferred = undeliverableFeedbackDeferred(secondSent.feedbackId, second.filed.blockerTaskId)

        expect(
          yield* refusal(
            m.store.putQuestion(m.lease, {
              step: 'forged',
              prompt: 'Forged prompt',
              options: [buildAgainOption, leaveBlockedOption],
              deferredName: forgedDeferred
            })
          )
        ).toBe('reserved_deferred_name')

        // Forged row without stepKey === undeliverableFeedbackKind does NOT complete the blocker.
        const forgedId = createId()

        yield* run(
          m.db.insert(questions).values({
            id: forgedId,
            workspaceId: m.workspaceId,
            teamId: m.team.id,
            taskId: second.filed.blockerTaskId,
            runId: m.pmRunId,
            stepKey: 'forged_step',
            waitId: `${m.pmRunId}:forged:${forgedId}`,
            prompt: 'Forged',
            deferredName: `feedback_undeliverable/fake-feedback/${second.filed.blockerTaskId}`,
            options: [buildAgainOption, leaveBlockedOption],
            humanOnly: true,
            settlesAsEvent: true,
            pmMissionId: m.missionId,
            responderPolicyJson: { eligibleMemberIds: [m.ada], allowWorkspaceAdmins: true }
          })
        )
        yield* run(
          m.store.answerQuestion({
            questionId: forgedId,
            value: buildAgainOption,
            answeredByUserId: m.ada,
            idempotencyKey: createId()
          })
        )
        expect((yield* run(m.taskRow(second.filed.blockerTaskId))).stateCategory).toBe('backlog')
        expect((yield* run(m.taskRow(second.taskId))).stateCategory).toBe('backlog')

        // Private Team blocker key and failure reason are withheld from the Question prompt and recommendationReason.
        const hidden = yield* hiddenTeam(m)
        const third = yield* filedFault(m, 'StepFailed')

        yield* run(
          m.db
            .update(tasks)
            .set({ teamId: hidden.id, stateId: hidden.backlog })
            .where(eq(tasks.id, third.filed.blockerTaskId))
        )

        const thirdSent = yield* run(
          m.store.sendKitmanBug(m.lease, {
            step: 'send-3',
            missionId: m.missionId,
            blockerTaskId: third.filed.blockerTaskId,
            runIds: [third.runId]
          })
        )

        const thirdKey = (yield* run(m.taskRow(third.filed.blockerTaskId))).taskKey

        const [privateQuestion] = yield* run(
          Effect.gen(function* () {
            yield* failDelivery(thirdSent.feedbackId)

            return yield* m.db
              .select()
              .from(questions)
              .where(and(eq(questions.workspaceId, m.workspaceId), eq(questions.taskId, third.filed.blockerTaskId)))
          })
        )

        expect(privateQuestion?.prompt).toContain('private Team')
        expect(privateQuestion?.prompt).not.toContain(thirdKey)
        expect(privateQuestion?.prompt).not.toContain(failure)
        expect(privateQuestion?.recommendationReason).not.toContain(thirdKey)
        expect(privateQuestion?.recommendationReason).not.toContain(failure)
      })
  )

  it.live('stays parked, and says so, while its Team has no pickup state', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('nowhere')
      const { taskId, filed } = yield* filedFault(m)

      yield* run(m.db.update(workflowStates).set({ agentPickup: false }).where(eq(workflowStates.teamId, m.team.id)))

      expect(
        yield* run(m.store.unparkTasks(m.lease, { missionId: m.missionId, blockerTaskId: filed.blockerTaskId }))
      ).toEqual({ unparked: [], withoutPickup: [taskId] })
      expect(yield* run(m.labelsOf(taskId))).toEqual([parkedByPmLabel])
    })
  )

  it.live('is sent once though its fix already ran when the send is retried, and anew by a later Step', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('resends')
      const { runId, filed } = yield* filedFault(m)

      const send = (step: string) =>
        m.store.sendKitmanBug(m.lease, {
          step,
          missionId: m.missionId,
          blockerTaskId: filed.blockerTaskId,
          runIds: [runId]
        })

      const { feedbackId } = yield* run(send('send'))

      yield* run(m.publishFix(feedbackId, runningVersion))

      expect(yield* run(reconcileFeedbackFixes(runningVersion, { feedbackIds: [feedbackId] }))).toBe(1)
      expect(yield* run(send('send'))).toEqual({ feedbackId, fixed: true })
      expect(yield* run(m.feedbackSent)).toHaveLength(1)

      yield* run(m.move(filed.blockerTaskId, 'Backlog'))

      expect((yield* run(send('later'))).feedbackId).not.toBe(feedbackId)
    })
  )

  it.live('files no blocker of a closed Task', () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('closed')
      const taskId = yield* run(m.newTask('Already done'))
      const runId = yield* run(m.failedRun('StepFailed'))

      yield* run(m.move(taskId, 'Done'))

      expect(yield* refusal(m.fault(taskId, [runId]))).toBe('task_closed')
    })
  )

  const hiddenTeam = (m: Driven) =>
    run(
      Effect.gen(function* () {
        const team = yield* (yield* TeamCommands).create({
          workspaceId: m.workspaceId,
          name: 'Hidden',
          creator: m.ada,
          actor: { type: 'human', id: m.ada }
        })

        yield* m.db.update(teams).set({ visibility: 'private' }).where(eq(teams.id, team.id))

        return { id: team.id, backlog: team.states.find(state => state.name === 'Backlog')?.id ?? '' }
      })
    )

  it.live("names nothing of a private Team's Task, Runs or failure on a blocker another Team reads", () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('private')
      const { filed } = yield* filedFault(m)
      const hidden = yield* hiddenTeam(m)
      const taskId = yield* run(m.newTask('Hidden work'))

      yield* run(m.db.update(tasks).set({ teamId: hidden.id, stateId: hidden.backlog }).where(eq(tasks.id, taskId)))

      const runId = yield* run(m.failedRun('StepFailed'))

      yield* run(m.db.update(runs).set({ teamId: hidden.id }).where(eq(runs.id, runId)))

      expect(yield* run(m.fault(taskId, [runId]))).toMatchObject({ blockerTaskId: filed.blockerTaskId, created: false })
      expect(yield* run(m.blockedBy(filed.blockerTaskId))).toContain(taskId)

      const { taskKey } = yield* run(m.taskRow(taskId))
      const [, note] = yield* run(m.notesOf(filed.blockerTaskId))

      expect(note).toContain('withheld')

      for (const secret of [taskKey, taskId, 'Hidden', runId, 'StepFailed', 'verify', 'Harness', 'sweeper'])
        expect(note).not.toContain(secret)
    })
  )

  it.live("withholds a private Team's Run of a Task whose own Team everyone reads", () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('private-run')
      const hidden = yield* hiddenTeam(m)
      const taskId = yield* run(m.parkedTask('Moved here'))
      const runId = yield* run(m.failedRun('StepFailed'))

      yield* run(m.db.update(runs).set({ teamId: hidden.id }).where(eq(runs.id, runId)))

      const { blockerTaskId } = yield* run(m.fault(taskId, [runId]))
      const [note] = yield* run(m.notesOf(blockerTaskId))

      expect(note).toContain('withheld')
      expect(note).not.toContain(runId)
      expect(note).not.toContain('sweeper')
    })
  )

  it.live("refuses each from a Run that is not the Mission's PM", () =>
    Effect.gen(function* () {
      const m = yield* drivenMission('stranger')
      const { taskId, runId, filed } = yield* filedFault(m)
      const { lease } = yield* run(m.leased)
      const of = { missionId: m.missionId, blockerTaskId: filed.blockerTaskId }

      const calls: readonly Effect.Effect<unknown, Error>[] = [
        m.store.fileKitmanBug(lease, {
          step: 'f',
          missionId: m.missionId,
          taskId,
          runIds: [runId],
          suspectedCause: 'None'
        }),
        m.store.sendKitmanBug(lease, { ...of, step: 's', runIds: [runId] }),
        m.store.confirmKitmanBug(lease, {
          ...of,
          step: 'c',
          runIds: [runId],
          recommendation: 'Send',
          reason: 'A fix'
        }),
        m.store.blockOnFeedback(lease, { ...of, step: 'b', feedbackId: 'feedback' }),
        m.store.unparkTasks(lease, of)
      ]

      for (const call of calls) expect(yield* refusal(call)).toBe('not_the_pm')
    })
  )
})
