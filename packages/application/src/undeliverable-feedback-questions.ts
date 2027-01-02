import { createId } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import {
  feedbackBlockers,
  feedbackDrafts,
  missions,
  questions,
  runs,
  taskRelations,
  tasks,
  visions,
  workflowStates
} from '@kitman/db'
import { openBlockers } from '@kitman/db/task-blockers'
import { teamReadByEveryReaderOfRun } from '@kitman/db/team-reader'
import { Notifications } from '@kitman/tasks/application'
import { TaskId, WorkflowStateId } from '@kitman/tasks/domain'
import { and, asc, eq, exists, inArray, isNull, ne, notInArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import { ApplicationError } from './errors'
import { lockEventWaits } from './event-waits'
import { notify } from './notifications'
import { pmQuestionRecipientIn } from './pm-questions'
import type { Transaction } from './program-journal'
import { closedCategories, parkedByPmLabelIn } from './program-run/park-task'
import { pickupStatesOf, type StoreContext } from './program-run/shared'
import { runQuestionAskedIn } from './run-events'

type QuestionRow = typeof questions.$inferSelect

export const undeliverableFeedbackKind = 'feedback_undeliverable'

export const buildAgainOption = 'Build again'

export const leaveBlockedOption = 'Leave blocked'

const deferredPrefix = `${undeliverableFeedbackKind}/`

export const undeliverableFeedbackDeferred = (feedbackId: string, blockerTaskId: string) =>
  `${deferredPrefix}${feedbackId}/${blockerTaskId}`

export const isUndeliverableFeedbackDeferred = (deferredName: string) => deferredName.startsWith(deferredPrefix)

/** Parses the Feedback and blocker Task a `feedback_undeliverable` Question names in its deferred name. */
export const parseUndeliverableFeedbackDeferred = (
  deferredName: string
): { readonly feedbackId: string; readonly blockerTaskId: string } | undefined => {
  if (!deferredName.startsWith(deferredPrefix)) return undefined

  const [feedbackId, blockerTaskId, ...rest] = deferredName.slice(deferredPrefix.length).split('/')

  return feedbackId !== undefined &&
    feedbackId.length > 0 &&
    blockerTaskId !== undefined &&
    blockerTaskId.length > 0 &&
    rest.length === 0
    ? { feedbackId, blockerTaskId }
    : undefined
}

const candidateRunIds = (blocker: {
  readonly pmChildRunId: string | null
  readonly visionPmRunId: string | null
  readonly missionPmRunId: string | null
  readonly linkedBy: string
}) => {
  const linkedRunId = blocker.linkedBy.startsWith('run:') ? blocker.linkedBy.slice(4) : undefined

  return [
    ...new Set(
      [blocker.pmChildRunId, blocker.visionPmRunId, blocker.missionPmRunId, linkedRunId].filter(
        (id): id is string => id !== null && id !== undefined && id.length > 0
      )
    )
  ]
}

const askingRunFor = (
  tx: Transaction,
  workspaceId: string,
  ids: readonly string[]
): Effect.Effect<typeof runs.$inferSelect | undefined, Error> =>
  Effect.gen(function* () {
    for (const id of ids) {
      const [run] = yield* tx
        .select()
        .from(runs)
        .where(and(eq(runs.id, id), eq(runs.workspaceId, workspaceId), isNull(runs.latestClosureJson)))
        .for('no key update')
        .limit(1)

      if (run !== undefined) return run
    }

    return undefined
  })

/**
 * Opens one Question per open blocker waiting on `feedbackId` when no intake will accept it, asking a person whether to
 * build the blocked Tasks again or leave them blocked. Never opens a second Question for the same Feedback and blocker.
 */
export const openUndeliverableFeedbackQuestionsIn = (tx: Transaction, feedbackId: string, failureReason: string) =>
  Effect.gen(function* () {
    const rows = yield* tx
      .select({
        workspaceId: feedbackBlockers.workspaceId,
        missionId: feedbackBlockers.missionId,
        blockerTaskId: feedbackBlockers.blockerTaskId,
        blockerTaskKey: tasks.taskKey,
        linkedBy: feedbackBlockers.linkedBy,
        pmChildRunId: missions.pmChildRunId,
        visionPmRunId: visions.pmRunId,
        missionPmRunId: missions.pmRunId
      })
      .from(feedbackBlockers)
      .leftJoin(feedbackDrafts, eq(feedbackDrafts.id, feedbackBlockers.draftId))
      .innerJoin(tasks, eq(tasks.id, feedbackBlockers.blockerTaskId))
      .innerJoin(missions, eq(missions.id, feedbackBlockers.missionId))
      .leftJoin(visions, eq(visions.id, missions.visionId))
      .where(
        and(
          isNull(feedbackBlockers.fixedAt),
          notInArray(tasks.stateCategory, [...closedCategories]),
          sql`coalesce(${feedbackBlockers.feedbackId}, ${feedbackDrafts.sentFeedbackId}) = ${feedbackId}`
        )
      )
      .orderBy(asc(feedbackBlockers.createdAt), asc(feedbackBlockers.id))

    const seen = new Set<string>()
    const blockers = rows.filter(row => (seen.has(row.blockerTaskId) ? false : (seen.add(row.blockerTaskId), true)))

    if (blockers.length === 0) return 0

    // Lock Event waits before any Run, in ascending Workspace order.
    for (const workspaceId of [...new Set(blockers.map(blocker => blocker.workspaceId))].toSorted())
      yield* lockEventWaits(tx, workspaceId)

    const notifications = yield* Effect.serviceOption(Notifications)
    const now = yield* currentDate
    let openedCount = 0

    for (const blocker of blockers) {
      const deferredName = undeliverableFeedbackDeferred(feedbackId, blocker.blockerTaskId)

      const [existing] = yield* tx
        .select({ id: questions.id })
        .from(questions)
        .where(and(eq(questions.workspaceId, blocker.workspaceId), eq(questions.deferredName, deferredName)))
        .limit(1)

      if (existing !== undefined) continue

      const run = yield* askingRunFor(tx, blocker.workspaceId, candidateRunIds(blocker))

      if (run === undefined) continue

      const [blockerVisibility] = yield* tx
        .select({ shared: sql<boolean>`${teamReadByEveryReaderOfRun(tasks.teamId, run.id)}` })
        .from(tasks)
        .where(eq(tasks.id, blocker.blockerTaskId))
        .limit(1)

      const blockerShared = blockerVisibility?.shared === true
      const blockerName = blockerShared ? `blocker ${blocker.blockerTaskKey}` : 'a blocking Task in a private Team'
      const blockerSubject = blockerShared ? blocker.blockerTaskKey : 'that blocking Task'
      const reasonClause = blockerShared ? `: ${failureReason}` : ''
      const recommendationDetail = blockerShared ? ` (${failureReason})` : ''

      const blockedRows = yield* tx
        .select({
          id: tasks.id,
          key: tasks.taskKey,
          shared: sql<boolean>`${teamReadByEveryReaderOfRun(tasks.teamId, run.id)}`
        })
        .from(taskRelations)
        .innerJoin(tasks, eq(tasks.id, taskRelations.relatedTaskId))
        .where(
          and(
            eq(taskRelations.taskId, blocker.blockerTaskId),
            eq(taskRelations.kind, 'blocks'),
            ne(tasks.stateCategory, 'completed')
          )
        )
        .orderBy(asc(tasks.taskKey), asc(tasks.id))

      const blockedNames = blockedRows.map(row => (row.shared ? row.key : 'a Task in a private Team'))
      const blockedList = blockedNames.length === 0 ? 'its blocked Tasks' : blockedNames.join(', ')
      const to = yield* pmQuestionRecipientIn(tx, run, { missionId: blocker.missionId })
      const waitId = `${run.id}:${deferredName}`

      const opened = yield* tx
        .insert(questions)
        .values({
          id: createId(),
          workspaceId: run.workspaceId,
          teamId: run.teamId,
          taskId: blocker.blockerTaskId,
          runId: run.id,
          stepKey: undeliverableFeedbackKind,
          waitId,
          prompt: `Kitman Feedback ${feedbackId} for ${blockerName} could not be delivered${reasonClause}. Because no intake accepted it, ${blockerSubject} will not complete on its own and ${blockedList} remain blocked. What should happen?`,
          deferredName,
          options: [buildAgainOption, leaveBlockedOption],
          optionDescriptionsJson: {
            [buildAgainOption]: 'Completes the blocking Task and moves any parked blocked Task back to pickup',
            [leaveBlockedOption]: 'Keeps the blocking Task open and its blocked Tasks waiting'
          },
          recommended: buildAgainOption,
          recommendationReason: `No intake accepted Feedback ${feedbackId}${recommendationDetail}, so waiting on a fix will leave ${blockedList} blocked.`,
          humanOnly: true,
          settlesAsEvent: true,
          pmMissionId: blocker.missionId,
          responderPolicyJson: {
            eligibleMemberIds: to === undefined ? [] : [to],
            allowWorkspaceAdmins: true
          }
        })
        .onConflictDoNothing()
        .returning({ id: questions.id, stepKey: questions.stepKey })

      const [question] = opened

      if (question === undefined) continue

      openedCount++

      if (Option.isSome(notifications)) {
        yield* runQuestionAskedIn(tx, run, { id: question.id, name: question.stepKey, humanOnly: true, at: now }).pipe(
          Effect.provideService(Notifications, notifications.value)
        )

        yield* notify(tx, {
          run,
          kind: 'question_waiting',
          cause: waitId,
          shown: question.stepKey,
          ...(to === undefined ? undefined : { addressee: to })
        }).pipe(Effect.provideService(Notifications, notifications.value))
      }
    }

    return openedCount
  })

/**
 * Acts on a person's answer to an undeliverable-feedback Question: `Build again` completes the blocking Task and moves
 * any blocked Task still parked in Backlog back to its Team's pickup state when no other blocker holds it.
 */
export const answerUndeliverableFeedbackIn = (
  tx: Transaction,
  question: QuestionRow,
  target: { readonly feedbackId: string; readonly blockerTaskId: string },
  answer: { readonly value: string; readonly answeredByUserId?: string | undefined },
  taskCommands: StoreContext['taskCommands']
) =>
  Effect.gen(function* () {
    const person = answer.answeredByUserId

    if (person === undefined)
      return yield* new ApplicationError(
        'HumanOnly',
        'Only a person may answer what to do with a Task whose Kitman Feedback could not be delivered'
      )

    if (answer.value !== buildAgainOption) return

    if (question.pmMissionId === null || question.taskId !== target.blockerTaskId) return

    const [matching] = yield* tx
      .select({ id: feedbackBlockers.id })
      .from(feedbackBlockers)
      .leftJoin(feedbackDrafts, eq(feedbackDrafts.id, feedbackBlockers.draftId))
      .where(
        and(
          eq(feedbackBlockers.workspaceId, question.workspaceId),
          eq(feedbackBlockers.missionId, question.pmMissionId),
          eq(feedbackBlockers.blockerTaskId, target.blockerTaskId),
          sql`coalesce(${feedbackBlockers.feedbackId}, ${feedbackDrafts.sentFeedbackId}) = ${target.feedbackId}`
        )
      )
      .limit(1)

    if (matching === undefined) return

    const [blocker] = yield* tx
      .select({ id: tasks.id, teamId: tasks.teamId, stateCategory: tasks.stateCategory })
      .from(tasks)
      .where(and(eq(tasks.id, target.blockerTaskId), eq(tasks.workspaceId, question.workspaceId)))
      .for('no key update')
      .limit(1)

    if (blocker === undefined) return

    const by = {
      workspaceId: question.workspaceId,
      actor: { type: 'human', id: person },
      cause: { kind: 'person', userId: person }
    } as const

    if (blocker.stateCategory !== 'completed') {
      const [completed] = yield* tx
        .select({ id: workflowStates.id })
        .from(workflowStates)
        .where(and(eq(workflowStates.teamId, blocker.teamId), eq(workflowStates.category, 'completed')))
        .orderBy(asc(workflowStates.position))
        .limit(1)

      if (completed === undefined)
        return yield* new ApplicationError('no_completed_state', "The blocking Task's Team has no completed state")

      yield* taskCommands.changeState({
        ...by,
        taskId: TaskId.make(blocker.id),
        stateId: WorkflowStateId.make(completed.id)
      })
    }

    const blocked = tx
      .select({ id: taskRelations.relatedTaskId })
      .from(taskRelations)
      .where(and(eq(taskRelations.taskId, blocker.id), eq(taskRelations.kind, 'blocks')))

    const parked = yield* tx
      .select({ id: tasks.id, teamId: tasks.teamId })
      .from(tasks)
      .where(
        and(
          eq(tasks.workspaceId, question.workspaceId),
          eq(tasks.missionId, question.pmMissionId),
          eq(tasks.stateCategory, 'backlog'),
          inArray(tasks.id, blocked),
          exists(parkedByPmLabelIn(tx))
        )
      )
      .orderBy(asc(tasks.sortKey), asc(tasks.id))
      .for('no key update')

    if (parked.length === 0) return

    const stillBlocked = new Set(
      (yield* openBlockers(
        tx,
        parked.map(task => task.id)
      )).map(edge => edge.dependantId)
    )

    const pickupOf = yield* pickupStatesOf(tx, [...new Set(parked.map(task => task.teamId))])

    for (const task of parked) {
      if (stillBlocked.has(task.id)) continue

      const pickup = pickupOf.get(task.teamId)

      if (pickup === undefined) continue

      yield* taskCommands.changeState({
        ...by,
        taskId: TaskId.make(task.id),
        stateId: WorkflowStateId.make(pickup)
      })
    }
  })
