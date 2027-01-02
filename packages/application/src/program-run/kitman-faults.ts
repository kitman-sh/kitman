import { createId, runActorId } from '@kitman/core'
import { bugFailures, BugEvidenceRefused, type BugFailure, BugRunId, KitmanVersion } from '@kitman/core/bug-evidence'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { type AgentBugPayload, FeedbackRefused, foldingFailure } from '@kitman/core/kitman-feedback'
import {
  feedbackBlockers,
  feedbackDrafts,
  kitmanFeedback,
  questions,
  runs,
  taskRelations,
  tasks,
  teams
} from '@kitman/db'
import { readableRun, runReadByEveryReaderOf } from '@kitman/db/team-reader'
import { MissionId, TaskId, TeamId, WorkflowStateId } from '@kitman/tasks/domain'
import { and, asc, eq, exists, inArray, isNotNull, isNull, not, notInArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { ConfirmedFeedbackFilerValue } from '../confirmed-feedback-filer'
import { KitmanDb } from '../db'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { agentMaySendBugIn, feedbackFingerprint } from '../feedback-bugs'
import { openFeedbackConfirmQuestionIn, type PmConfirmAdvice } from '../feedback-confirm-questions'
import { reconcileCommittedFeedback } from '../feedback-fixes'
import { pmQuestionRecipientIn, runHiddenFromIn } from '../pm-questions'
import type { Transaction } from '../program-journal'
import { readRunFailure } from '../run-failure'
import { kitmanFaultKind } from '../split-offs'
import { postRunNoteOnce } from './artifacts'
import type { readerOf } from './missions'
import {
  backlogStateOf,
  closedCategories,
  isClosedTask,
  parkedByPmLabelIn,
  requirePmTask,
  type TaskParked
} from './park-task'
import { followUpDigest } from './plan-tasks'
import { lockMissionEventWaitsIn } from './questions'
import { pickupStatesOf, type ProgramLease, requireGranted, type StoreContext } from './shared'

type RunRow = typeof runs.$inferSelect

type TaskRow = typeof tasks.$inferSelect

type RunReader = Effect.Success<ReturnType<typeof readerOf>>

/** How a filed bug reaches Kitman, as `fileKitmanBug`'s Step says. */
export type KitmanBugSending = 'agent' | 'person' | 'handled' | 'no_evidence' | 'off'

export type KitmanBugFiled = {
  readonly blockerTaskId: string
  readonly blockerTaskKey: string
  readonly errorClass: BugFailure['errorClass']
  readonly created: boolean
  readonly sending: KitmanBugSending
}

export type BlockedOnFeedback = { readonly feedbackId: string; readonly fixed: boolean }

export type TasksUnparked = {
  readonly unparked: readonly TaskParked[]
  readonly withoutPickup: readonly string[]
}

type OfBlocker = { readonly missionId: string; readonly blockerTaskId: string }

/** Each only from the Mission's PM Run or pm-mission Child Run: refused with not_the_pm from any other. */
export interface KitmanFaultsStore {
  /**
   * Files a fault of Kitman itself as a Backlog Task that blocks the Task, or blocks it with the Mission's open blocker
   * of the same fingerprint, noting the evidence and the suspected cause on the blocker, or only that they are withheld
   * where its readers may not see them. It sends nothing. A closed Task is refused with task_closed.
   */
  readonly fileKitmanBug: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly missionId: string
      readonly taskId: string
      readonly runIds: readonly string[]
      readonly suspectedCause: string
    }
  ) => Effect.Effect<KitmanBugFiled, Error>
  /** Files the blocker's bug as this agent's Kitman Feedback and links it, or returns the one linked or sent by this Step. */
  readonly sendKitmanBug: (
    lease: ProgramLease,
    request: OfBlocker & { readonly step: string; readonly runIds: readonly string[] }
  ) => Effect.Effect<BlockedOnFeedback, Error>
  /**
   * Prepares the blocker's bug and asks the PM's recipient to send it; a `Send` links it whether or not the PM still
   * runs. A repeat of the Step returns its Question, settled or not.
   */
  readonly confirmKitmanBug: (
    lease: ProgramLease,
    request: OfBlocker & { readonly step: string; readonly runIds: readonly string[] } & Omit<
        PmConfirmAdvice,
        'missionId'
      >
  ) => Effect.Effect<{ readonly questionId: string; readonly runId: string }, Error>
  readonly blockOnFeedback: (
    lease: ProgramLease,
    request: OfBlocker & { readonly step: string; readonly feedbackId: string }
  ) => Effect.Effect<BlockedOnFeedback, Error>
  /** Moves each Backlog Task the blocker blocks that has the "Parked by PM" Label to its Team's pickup state. */
  readonly unparkTasks: (lease: ProgramLease, request: OfBlocker) => Effect.Effect<TasksUnparked, Error>
}

const refused = (reason: string) => new ApplicationError('step_refused', reason)

/** Names what a Step of this Run sends or prepares, so its retry finds it. */
const stepEffectId = (runId: string, step: string) => digestSha256(encodeJsonStringSync([runId, step]), 'hex')

const isBugRunId = Schema.is(BugRunId)

const isKitmanVersion = Schema.is(KitmanVersion)

/** What each of the Runs that failed, and that the PM may read, shows of its failure; the earliest first. */
const failuresOf = (tx: Transaction, run: RunRow, reader: RunReader, runIds: readonly string[]) =>
  Effect.gen(function* () {
    const named = runIds.filter(isBugRunId)

    if (named.length === 0) return []

    const failed = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(runs.id, named),
          eq(runs.workspaceId, run.workspaceId),
          inArray(runs.status, ['failed', 'expired']),
          readableRun({ person: reader.person })
        )
      )

    if (failed.length === 0) return []

    const failedIds = new Set(failed.map(({ id }) => id))

    return yield* bugFailures(
      { workspaceId: run.workspaceId, runIds: named.filter(id => failedIds.has(id)) },
      { read: runId => readRunFailure(tx, runId), canSee: () => Effect.succeed(true) }
    )
  })

/** Names a fault within its Mission: by the fingerprint Feedback folds by, else, as Feedback never folds it, by its Run. */
const faultDigest = (failures: readonly BugFailure[], runIds: readonly string[], taskId: string) => {
  const failure = foldingFailure(failures)

  return followUpDigest(
    kitmanFaultKind,
    failure === undefined ? ['unfolded', failures[0]?.runId ?? runIds[0] ?? taskId] : [feedbackFingerprint(failure)]
  )
}

const openBlockerOf = (tx: Transaction, workspaceId: string, missionId: string, digest: string) =>
  tx
    .select()
    .from(tasks)
    .where(
      and(
        eq(tasks.workspaceId, workspaceId),
        eq(tasks.missionId, missionId),
        sql`${tasks.originJson} ->> 'kind' = 'follow_up'`,
        sql`${tasks.originJson} ->> 'followUpKind' = ${kitmanFaultKind}`,
        sql`${tasks.originJson} ->> 'digest' = ${digest}`,
        notInArray(tasks.stateCategory, [...closedCategories])
      )
    )
    .orderBy(asc(tasks.createdAt), asc(tasks.id))
    .for('no key update')
    .limit(1)
    .pipe(Effect.map(([blocker]) => blocker))

/** The Feedback the blocker waits on, sent as such or from a draft, that no running Kitman fixes yet. */
const linkedFeedbackOf = (tx: Transaction, blockerTaskId: string) =>
  tx
    .select({
      linkId: feedbackBlockers.id,
      feedbackId: sql<string>`coalesce(${feedbackBlockers.feedbackId}, ${feedbackDrafts.sentFeedbackId})`
    })
    .from(feedbackBlockers)
    .leftJoin(feedbackDrafts, eq(feedbackDrafts.id, feedbackBlockers.draftId))
    .where(
      and(
        eq(feedbackBlockers.blockerTaskId, blockerTaskId),
        isNull(feedbackBlockers.fixedAt),
        or(isNotNull(feedbackBlockers.feedbackId), isNotNull(feedbackDrafts.sentFeedbackId))
      )
    )
    .orderBy(asc(feedbackBlockers.createdAt), asc(feedbackBlockers.id))
    .limit(1)
    .pipe(Effect.map(([linked]) => linked))

/** Whether a person declined the blocker's prepared bug, or is being asked about it. */
const askedAboutBlocker = (tx: Transaction, blockerTaskId: string) =>
  tx
    .select({ id: feedbackDrafts.id })
    .from(feedbackBlockers)
    .innerJoin(feedbackDrafts, eq(feedbackDrafts.id, feedbackBlockers.draftId))
    .where(
      and(
        eq(feedbackBlockers.blockerTaskId, blockerTaskId),
        or(
          isNotNull(feedbackDrafts.declinedAt),
          exists(
            tx
              .select({ id: questions.id })
              .from(questions)
              .where(and(eq(questions.confirmsFeedbackDraftId, feedbackDrafts.id), eq(questions.status, 'open')))
          )
        )
      )
    )
    .limit(1)
    .pipe(Effect.map(rows => rows.length > 0))

const sendingOf = (
  tx: Transaction,
  blocker: Pick<TaskRow, 'id' | 'workspaceId'>,
  failures: readonly BugFailure[],
  filer: ConfirmedFeedbackFilerValue | undefined
) =>
  Effect.gen(function* () {
    if ((yield* linkedFeedbackOf(tx, blocker.id)) !== undefined || (yield* askedAboutBlocker(tx, blocker.id)))
      return 'handled'

    if (failures.length === 0) return 'no_evidence'

    if (filer?.configured !== true || !isKitmanVersion(filer.kitmanVersion)) return 'off'

    return (yield* agentMaySendBugIn(tx, blocker.workspaceId, filer.hosting)) ? 'agent' : 'person'
  })

/** Whether someone who may read the blocker may not read the Task it blocks or one of the Runs that show the fault. */
const hiddenFromBlockerReaders = (tx: Transaction, blocker: TaskRow, task: TaskRow, runIds: readonly string[]) =>
  Effect.gen(function* () {
    if (blocker.teamId !== task.teamId) {
      const [team] = yield* tx
        .select({ visibility: teams.visibility })
        .from(teams)
        .where(eq(teams.id, task.teamId))
        .limit(1)

      if (team?.visibility !== 'workspace') return true
    }

    const [hiddenRun] = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          inArray(runs.id, [...runIds]),
          not(runReadByEveryReaderOf('runs', { runId: sql`''`, teamId: sql`${blocker.teamId}` }))
        )
      )
      .limit(1)

    return hiddenRun !== undefined
  })

const waitsForPerson = 'so this Task and those it blocks wait until a person acts.'

/** Why nobody sends the bug, for a blocker no fix will complete. */
const unsentNotes: Partial<Record<KitmanBugSending, string>> = {
  no_evidence: `Nothing is sent to Kitman, ${waitsForPerson}`,
  off: `This control plane sends no Kitman Feedback, ${waitsForPerson}`
}

const withheldNote =
  'Kitman failed a Task this one blocks. Not everyone who reads this one may see that Task and its Runs, so they and the suspected cause are withheld.'

const evidenceNote = (failures: readonly BugFailure[], runIds: readonly string[], task: TaskRow, cause: string) =>
  [
    `Kitman failed ${task.taskKey}, which this Task blocks until the fix runs.`,
    failures.length === 0
      ? `None of its Runs ended failed, so there is no evidence to send: ${runIds.join(', ')}`
      : `Evidence:\n${failures
          .map(
            ({ runId, stepKind, harnessKind, errorClass }) =>
              `- Run ${runId}: ${errorClass} in a Step of kind ${stepKind}, Harness ${harnessKind}`
          )
          .join('\n')}`,
    `Suspected cause: ${cause}`
  ].join('\n\n')

export const kitmanFaultsStore = ({
  db,
  taskCommands,
  noticed,
  redactorFor,
  feedbackFiler
}: StoreContext): KitmanFaultsStore => {
  /** The filer, and the exact bug it would send for these Runs; refused when this control plane sends none. */
  const sendable = (tx: Transaction, run: RunRow, reader: RunReader, runIds: readonly string[]) =>
    Effect.gen(function* () {
      if (feedbackFiler?.configured !== true)
        return yield* refused('This control plane neither files nor forwards Kitman Feedback')

      const { kitmanVersion, hosting } = feedbackFiler

      if (!isKitmanVersion(kitmanVersion)) return yield* refused('This deployment names no released Kitman version')

      const failures = yield* failuresOf(tx, run, reader, runIds)

      if (failures.length === 0) return yield* refused('None of these Runs ended failed, so the bug has no evidence')

      const payload: AgentBugPayload = { kind: 'bug', evidence: { kitmanVersion, failures }, kitmanVersion, hosting }

      return { filer: feedbackFiler, payload }
    })

  const link = (
    tx: Transaction,
    run: RunRow,
    blocker: TaskRow,
    { missionId, ...target }: { readonly missionId: string; readonly feedbackId?: string; readonly draftId?: string }
  ) =>
    tx
      .insert(feedbackBlockers)
      .values({
        id: createId(),
        workspaceId: run.workspaceId,
        missionId,
        blockerTaskId: blocker.id,
        linkedBy: runActorId(run.id),
        ...target
      })
      .onConflictDoNothing()

  const noteSent = (tx: Transaction, run: RunRow, blocker: TaskRow, step: string, feedbackId: string) =>
    postRunNoteOnce(tx, {
      run,
      task: blocker,
      content: `Sent as Kitman Feedback ${feedbackId}. This Task completes once the running Kitman contains its fix.`,
      metadata: { runId: run.id, step }
    })

  /** Whether the fix already runs here, which completes the blocker at once. */
  const fixedAlready = (blockerTaskId: string, feedbackId: string) =>
    Effect.gen(function* () {
      const links = yield* db
        .select({ id: feedbackBlockers.id })
        .from(feedbackBlockers)
        .where(eq(feedbackBlockers.blockerTaskId, blockerTaskId))

      yield* reconcileCommittedFeedback(feedbackFiler?.kitmanVersion, { blockerIds: links.map(({ id }) => id) }).pipe(
        Effect.provideService(KitmanDb, db),
        noticed
      )

      const [fixed] = yield* db
        .select({ id: feedbackBlockers.id })
        .from(feedbackBlockers)
        .leftJoin(feedbackDrafts, eq(feedbackDrafts.id, feedbackBlockers.draftId))
        .where(
          and(
            eq(feedbackBlockers.blockerTaskId, blockerTaskId),
            sql`coalesce(${feedbackBlockers.feedbackId}, ${feedbackDrafts.sentFeedbackId}) = ${feedbackId}`,
            isNotNull(feedbackBlockers.fixedAt)
          )
        )
        .limit(1)

      return { feedbackId, fixed: fixed !== undefined }
    })

  return {
    fileKitmanBug: (lease, { step, missionId, taskId, runIds, suspectedCause }) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const { run, reader, task } = yield* requirePmTask(
            tx,
            lease,
            { taskId, missionId },
            'files a Kitman bug as a blocker of one of its Tasks'
          )

          if (isClosedTask(task))
            return yield* new ApplicationError(
              'task_closed',
              `Task ${taskId} is ${task.stateCategory}, so nothing blocks it`
            )

          const failures = yield* failuresOf(tx, run, reader, runIds).pipe(
            Effect.catchIf(Schema.is(BugEvidenceRefused), ({ message }) => refused(message))
          )

          const digest = faultDigest(failures, runIds, task.id)
          const errorClass = failures[0]?.errorClass ?? 'unknown'

          const by = {
            workspaceId: run.workspaceId,
            actor: { type: 'agent', id: runActorId(run.id) },
            cause: { kind: 'run', runId: run.id }
          } as const

          // One filing at a time per fault, so two never file two blockers.
          yield* tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${`kitman_fault:${missionId}:${digest}`}, 0))`
          )

          const existing = yield* openBlockerOf(tx, run.workspaceId, missionId, digest)

          const make = Effect.gen(function* () {
            const backlog = yield* backlogStateOf(tx, task.teamId)

            const made = yield* taskCommands.create({
              ...by,
              teamId: TeamId.make(task.teamId),
              stateId: WorkflowStateId.make(backlog.id),
              title: `Kitman bug: ${errorClass}`,
              description:
                'Kitman itself failed the Tasks this one blocks. It waits for a fix in Kitman, and no Run builds it: Kitman completes it once the running version contains the fix of the Kitman Feedback sent for it. Until one is sent, it waits for a person.',
              outcome: 'bug',
              projectId: MissionId.make(missionId),
              origin: {
                kind: 'follow_up',
                runId: run.id,
                sourceTaskId: task.id,
                followUpKind: kitmanFaultKind,
                digest
              },
              launching: true
            })

            const [stored] = yield* tx.select().from(tasks).where(eq(tasks.id, made.id)).limit(1)

            return stored ?? (yield* new ApplicationNotFoundError(`Task ${made.id} not found`))
          })

          const blocker = existing ?? (yield* make)

          yield* taskCommands
            .addRelation({
              ...by,
              taskId: TaskId.make(blocker.id),
              relatedTaskId: TaskId.make(task.id),
              kind: 'blocks'
            })
            .pipe(
              Effect.asVoid,
              Effect.catchTags({
                RelationExists: () => Effect.void,
                RelationToSelf: ({ message }) => refused(message),
                BlockingCycle: ({ message }) => refused(message)
              })
            )

          const sending = yield* sendingOf(tx, blocker, failures, feedbackFiler)
          const withheld = yield* hiddenFromBlockerReaders(tx, blocker, task, runIds)
          const note = withheld ? withheldNote : evidenceNote(failures, runIds, task, suspectedCause)
          const unsent = unsentNotes[sending]
          const redact = yield* redactorFor(run.id)

          yield* postRunNoteOnce(tx, {
            run,
            task: blocker,
            content: redact(unsent === undefined ? note : `${note}\n\n${unsent}`),
            metadata: { runId: run.id, step }
          })

          return {
            blockerTaskId: blocker.id,
            blockerTaskKey: blocker.taskKey,
            errorClass,
            created: existing === undefined,
            sending
          }
        })
      ),
    sendKitmanBug: (lease, { step, missionId, blockerTaskId, runIds }) =>
      Effect.gen(function* () {
        const feedbackId = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const {
              run,
              reader,
              task: blocker
            } = yield* requirePmTask(
              tx,
              lease,
              { taskId: blockerTaskId, missionId },
              'sends the Kitman bug one of its Tasks waits on'
            )

            const submissionId = stepEffectId(run.id, step)

            const [sentByStep] = yield* tx
              .select({ feedbackId: kitmanFeedback.id })
              .from(kitmanFeedback)
              .where(
                and(
                  eq(kitmanFeedback.submissionId, submissionId),
                  eq(kitmanFeedback.senderWorkspaceId, run.workspaceId)
                )
              )
              .limit(1)

            const earlier = sentByStep ?? (yield* linkedFeedbackOf(tx, blocker.id))

            if (earlier !== undefined) return earlier.feedbackId

            const { filer, payload } = yield* sendable(tx, run, reader, runIds)

            if (!(yield* agentMaySendBugIn(tx, run.workspaceId, filer.hosting)))
              return yield* refused('This Workspace does not let its agents send Kitman Feedback bugs')

            const filed = yield* filer
              .file({
                id: createId(),
                submissionId,
                workspaceId: run.workspaceId,
                sender: { type: 'agent', id: runActorId(run.id), runId: payload.evidence.failures[0]?.runId },
                payload
              })
              .pipe(Effect.catchIf(Schema.is(FeedbackRefused), ({ message }) => refused(message)))

            yield* link(tx, run, blocker, { missionId, feedbackId: filed.id })
            yield* noteSent(tx, run, blocker, step, filed.id)

            return filed.id
          })
        )

        return yield* fixedAlready(blockerTaskId, feedbackId)
      }).pipe(noticed),
    confirmKitmanBug: (lease, { step, missionId, blockerTaskId, runIds, recommendation, reason }) =>
      db
        .transaction(tx =>
          Effect.gen(function* () {
            yield* lockMissionEventWaitsIn(tx, lease, true)
            yield* requireGranted(tx, lease, 'ask')

            const {
              run,
              reader,
              task: blocker
            } = yield* requirePmTask(
              tx,
              lease,
              { taskId: blockerTaskId, missionId },
              'asks about the Kitman bug one of its Tasks waits on'
            )

            const draftId = stepEffectId(run.id, step)

            const [asked] = yield* tx
              .select({ questionId: questions.id })
              .from(feedbackBlockers)
              .innerJoin(questions, eq(questions.confirmsFeedbackDraftId, feedbackBlockers.draftId))
              .where(
                and(
                  eq(feedbackBlockers.blockerTaskId, blocker.id),
                  eq(questions.runId, run.id),
                  or(eq(questions.confirmsFeedbackDraftId, draftId), eq(questions.status, 'open'))
                )
              )
              .orderBy(sql`${questions.confirmsFeedbackDraftId} = ${draftId} desc`)
              .limit(1)

            if (asked !== undefined) return { questionId: asked.questionId, runId: run.id }

            const { payload } = yield* sendable(tx, run, reader, runIds)
            const evidenceIds = payload.evidence.failures.map(failure => failure.runId)
            const evidenceRuns = yield* tx.select().from(runs).where(inArray(runs.id, evidenceIds))

            const to = yield* pmQuestionRecipientIn(tx, run, {
              missionId,
              eligible: person =>
                Effect.gen(function* () {
                  for (const evidenceRun of evidenceRuns)
                    if ((yield* runHiddenFromIn(tx, evidenceRun, person)) !== undefined) return false

                  return true
                })
            })

            if (to === undefined)
              return yield* new ApplicationError(
                'question_addressee_refused',
                "None of the Mission's lead, the Vision's owner and the Delivery Owner may read every Run the bug reports"
              )

            yield* tx
              .insert(feedbackDrafts)
              .values({ id: draftId, workspaceId: run.workspaceId, kind: 'bug', text: '', payload, runId: run.id })

            yield* link(tx, run, blocker, { missionId, draftId })

            const question = yield* openFeedbackConfirmQuestionIn(tx, run.id, { id: draftId, payload }, to, {
              missionId,
              recommendation,
              reason
            }).pipe(
              // Its own 409 would replay the Step for good.
              Effect.catchIf(
                error => error instanceof ApplicationError && error.code === 'feedback_evidence_private',
                ({ message }) => refused(message)
              )
            )

            return { questionId: question.id, runId: run.id }
          })
        )
        .pipe(noticed),
    blockOnFeedback: (lease, { step, missionId, blockerTaskId, feedbackId }) =>
      Effect.gen(function* () {
        yield* db.transaction(tx =>
          Effect.gen(function* () {
            const { run, task: blocker } = yield* requirePmTask(
              tx,
              lease,
              { taskId: blockerTaskId, missionId },
              'links a Kitman bug to one of its Tasks'
            )

            const [feedback] = yield* tx
              .select({ id: kitmanFeedback.id })
              .from(kitmanFeedback)
              .where(and(eq(kitmanFeedback.id, feedbackId), eq(kitmanFeedback.senderWorkspaceId, run.workspaceId)))
              .limit(1)

            if (feedback === undefined) return yield* new ApplicationNotFoundError(`Feedback ${feedbackId} not found`)

            yield* link(tx, run, blocker, { missionId, feedbackId })
            yield* noteSent(tx, run, blocker, step, feedbackId)
          })
        )

        return yield* fixedAlready(blockerTaskId, feedbackId)
      }).pipe(noticed),
    unparkTasks: (lease, { missionId, blockerTaskId }) =>
      db.transaction(tx =>
        Effect.gen(function* () {
          const { run } = yield* requirePmTask(
            tx,
            lease,
            { taskId: blockerTaskId, missionId },
            'unparks the Tasks one of its Tasks blocks'
          )

          const blocked = tx
            .select({ id: taskRelations.relatedTaskId })
            .from(taskRelations)
            .where(and(eq(taskRelations.taskId, blockerTaskId), eq(taskRelations.kind, 'blocks')))

          // Held until the moves commit, so a repeat reads them moved.
          const parked = yield* tx
            .select({ id: tasks.id, teamId: tasks.teamId, stateId: tasks.stateId })
            .from(tasks)
            .where(
              and(
                eq(tasks.workspaceId, run.workspaceId),
                eq(tasks.missionId, missionId),
                eq(tasks.stateCategory, 'backlog'),
                inArray(tasks.id, blocked),
                exists(parkedByPmLabelIn(tx))
              )
            )
            .orderBy(asc(tasks.sortKey), asc(tasks.id))
            .for('no key update')

          const pickupOf = yield* pickupStatesOf(tx, [...new Set(parked.map(task => task.teamId))])
          const unparked: TaskParked[] = []
          const withoutPickup: string[] = []

          for (const { id, teamId, stateId } of parked) {
            const pickup = pickupOf.get(teamId)

            if (pickup === undefined) {
              withoutPickup.push(id)

              continue
            }

            yield* taskCommands.changeState({
              workspaceId: run.workspaceId,
              taskId: TaskId.make(id),
              stateId: WorkflowStateId.make(pickup),
              actor: { type: 'agent', id: runActorId(run.id) },
              cause: { kind: 'run', runId: run.id }
            })

            unparked.push({ taskId: id, fromStateId: stateId, stateId: pickup })
          }

          return { unparked, withoutPickup }
        })
      )
  }
}
