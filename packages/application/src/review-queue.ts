import {
  buildReviewQueue,
  forgeReviewActionKinds,
  runActorId,
  type Memory,
  type ReviewQueue,
  type ReviewQueueSnapshot,
  type RunProjectedStatus,
  type TaskProjectedStatus
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate } from '@kitman/core/time'
import {
  agents,
  changeRequestReviews,
  changeRequests,
  questions,
  runArtifacts,
  runEventWaits,
  runs,
  stepAttempts,
  tasks
} from '@kitman/db'
import { readableRun, readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, asc, eq, exists, inArray, isNotNull, isNull, not, or, sql } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import * as ChangeRequestTasks from './change-request-tasks'
import type { KitmanDb } from './db'
import { awaitsPersonApproval, waitedChangeRequest } from './event-waits'
import { runManifests } from './loop-catalog'
import { deliveryOwnerOf } from './notifications'
import { readQuestions } from './held-tasks'
import { runDisplays, type RunWaits } from './run-displays'
import { questionFromRow, runFromRow } from './run.service'

/** A Run that still waits: a settled one's open waits ask no one. */
const unsettled = ['pending', 'running', 'blocked'] as const

/** A review a person made on the forge, which a webhook recorded; it names no Kitman actor. */
const forgePersonReview = and(
  isNull(changeRequestReviews.reviewerActorType),
  or(
    ...Object.values(forgeReviewActionKinds).map(
      kind => sql`${changeRequestReviews.providerActionRefsJson} @> ${JSON.stringify([{ kind }])}::jsonb`
    )
  )
)

/** Reads what waits on a person across these Teams, with the proposed Memory they may review, and builds the queue. */
export const readReviewQueue = (
  db: KitmanDb['Service'],
  store: RunWaits,
  input: {
    readonly workspaceId: string
    readonly userId: string
    readonly teamIds: readonly string[]
    /** Whether Runs in no Team are in the queue too. */
    readonly teamless: boolean
    /** Whether the person owns or administers the Workspace, and so may answer a Question that allows admins. */
    readonly workspaceAdmin: boolean
    readonly memories: readonly Memory[]
    readonly peopleAmong: (userIds: readonly string[]) => Effect.Effect<readonly { id: string; name: string }[]>
    readonly taskStatuses: (taskIds: readonly string[]) => Effect.Effect<ReadonlyMap<string, TaskProjectedStatus>>
  }
): Effect.Effect<ReviewQueue, Error> =>
  Effect.gen(function* () {
    const teamIds = [...input.teamIds]
    const reader = { person: input.userId }

    const inTeams = (teamId: AnyPgColumn) => or(inArray(teamId, teamIds), input.teamless ? isNull(teamId) : sql`false`)

    const { open, opened } = yield* Effect.all(
      {
        // Whom the answer routes take an answer from, among the Questions of Runs the person may read.
        open: db
          .select({ question: questions, runTaskId: runs.taskId })
          .from(questions)
          .innerJoin(runs, eq(runs.id, questions.runId))
          .where(
            and(
              eq(questions.workspaceId, input.workspaceId),
              eq(runs.workspaceId, input.workspaceId),
              eq(questions.status, 'open'),
              or(isNotNull(questions.deferredName), isNotNull(questions.stepAttemptId)),
              readableRun(reader),
              or(
                sql`${questions.responderPolicyJson}->'eligibleMemberIds' @> jsonb_build_array(${input.userId}::text)`,
                input.workspaceAdmin
                  ? sql`(${questions.responderPolicyJson}->>'allowWorkspaceAdmins')::boolean`
                  : sql`false`
              )
            )
          ),
        opened: db
          .select({
            id: changeRequests.id,
            title: changeRequests.title,
            url: changeRequests.url,
            status: changeRequests.status,
            currentHead: sql<string | null>`${changeRequests.providerMetadataJson}->>'headCommitSha'`,
            stepAttemptRunId: stepAttempts.runId,
            createdByActorType: changeRequests.createdByActorType,
            createdByActorId: changeRequests.createdByActorId,
            createdAt: changeRequests.createdAt
          })
          .from(changeRequests)
          .leftJoin(stepAttempts, eq(stepAttempts.id, changeRequests.stepAttemptId))
          .where(
            and(
              eq(changeRequests.workspaceId, input.workspaceId),
              inTeams(changeRequests.teamId),
              readableTeam(changeRequests.teamId, reader),
              inArray(changeRequests.status, ['draft', 'open']),
              // A person's own ChangeRequest, or their tool's, waits on someone else.
              not(
                or(
                  eq(changeRequests.createdByActorId, input.userId),
                  and(
                    eq(changeRequests.createdByActorType, 'delegated_agent'),
                    exists(
                      db
                        .select({ id: agents.id })
                        .from(agents)
                        .where(and(eq(agents.id, changeRequests.createdByActorId), eq(agents.userId, input.userId)))
                    )
                  )
                )
              )
            )
          )
      },
      { concurrency: 'unbounded' }
    )

    const changeRequestIds = opened.map(changeRequest => changeRequest.id)

    const { waits, reviews, tasksOf } = yield* Effect.all(
      {
        waits:
          changeRequestIds.length === 0
            ? Effect.succeed([])
            : db
                .select({
                  runId: runEventWaits.runId,
                  eventType: runEventWaits.eventType,
                  filterJson: runEventWaits.filterJson,
                  startedAt: runEventWaits.startedAt
                })
                .from(runEventWaits)
                .innerJoin(runs, eq(runs.id, runEventWaits.runId))
                .where(
                  and(
                    eq(runEventWaits.eventType, 'change_request.approval'),
                    isNull(runEventWaits.settledAt),
                    eq(runs.workspaceId, input.workspaceId),
                    readableRun(reader),
                    inArray(runs.status, [...unsettled]),
                    inArray(sql`${runEventWaits.filterJson}->>'changeRequestId'`, changeRequestIds)
                  )
                )
                .orderBy(asc(runEventWaits.startedAt)),
        reviews:
          changeRequestIds.length === 0
            ? Effect.succeed([])
            : db
                .select({
                  changeRequestId: changeRequestReviews.changeRequestId,
                  outcome: changeRequestReviews.outcome,
                  headCommitSha: changeRequestReviews.headCommitSha,
                  createdAt: changeRequestReviews.createdAt
                })
                .from(changeRequestReviews)
                .where(
                  and(
                    inArray(changeRequestReviews.changeRequestId, changeRequestIds),
                    inArray(changeRequestReviews.outcome, ['approved', 'changes_requested']),
                    or(eq(changeRequestReviews.reviewerActorType, 'human'), forgePersonReview)
                  )
                ),
        tasksOf: ChangeRequestTasks.linkedTaskIds(db, changeRequestIds)
      },
      { concurrency: 'unbounded' }
    )

    const firstWait = new Map<string, (typeof waits)[number]>()

    for (const wait of waits.filter(awaitsPersonApproval)) {
      const { changeRequestId } = waitedChangeRequest(wait.filterJson)

      if (changeRequestId !== undefined && !firstWait.has(changeRequestId)) firstWait.set(changeRequestId, wait)
    }

    const awaiting: ReviewQueueSnapshot['changeRequests'] = opened.flatMap(changeRequest => {
      const { status } = changeRequest

      if (status !== 'draft' && status !== 'open') return []

      const wait = firstWait.get(changeRequest.id)
      const head = wait === undefined ? undefined : waitedChangeRequest(wait.filterJson).head
      const openedByRun = changeRequest.createdByActorId.startsWith(runActorId(''))

      const runId =
        wait?.runId ??
        (openedByRun ? changeRequest.createdByActorId.slice(runActorId('').length) : undefined) ??
        changeRequest.stepAttemptRunId ??
        undefined

      const taskId = tasksOf(changeRequest.id)[0]

      return [
        {
          ...(runId === undefined ? undefined : { runId }),
          ...(taskId === undefined ? undefined : { taskId }),
          ...(changeRequest.createdByActorType === 'human'
            ? { openedByUserId: changeRequest.createdByActorId }
            : undefined),
          askedAt: (wait?.startedAt ?? changeRequest.createdAt).toISOString(),
          ...(head === undefined ? undefined : { head }),
          ...(changeRequest.currentHead === null ? undefined : { currentHead: changeRequest.currentHead }),
          changeRequest: { id: changeRequest.id, title: changeRequest.title, url: changeRequest.url, status },
          reviews: reviews.flatMap(review =>
            review.changeRequestId === changeRequest.id
              ? [
                  {
                    outcome: review.outcome,
                    ...(review.headCommitSha === null ? undefined : { headCommitSha: review.headCommitSha }),
                    createdAt: review.createdAt.toISOString()
                  }
                ]
              : []
          )
        }
      ]
    })

    const askingRunIds = [...new Set(open.map(row => row.question.runId))]

    const runIds = [
      ...new Set([
        ...askingRunIds,
        ...awaiting.flatMap(changeRequest => changeRequest.runId ?? []),
        ...input.memories.flatMap(memory =>
          memory.sourceType === 'run' && memory.sourceId !== undefined ? [memory.sourceId] : []
        )
      ])
    ]

    const { runRows, planned } = yield* Effect.all(
      {
        runRows:
          runIds.length === 0
            ? Effect.succeed([])
            : db
                .select()
                .from(runs)
                .where(and(inArray(runs.id, runIds), eq(runs.workspaceId, input.workspaceId), readableRun(reader))),
        planned:
          askingRunIds.length === 0
            ? Effect.succeed([])
            : db
                .selectDistinct({ runId: runArtifacts.runId })
                .from(runArtifacts)
                .where(and(inArray(runArtifacts.runId, askingRunIds), eq(runArtifacts.kind, 'plan_spec')))
      },
      { concurrency: 'unbounded' }
    )

    const manifestOf = yield* runManifests(db, runRows)

    const queueRuns: ReviewQueueSnapshot['runs'] = runRows.map(row => {
      const manifest = manifestOf(row)
      const requestedByUserId = deliveryOwnerOf(row)

      return {
        id: row.id,
        loopId: row.loopId,
        loopTitle:
          RuntimeType.isJsonObject(manifest) && RuntimeType.isString(manifest.title) ? manifest.title : row.loopId,
        ...(row.taskId === null ? undefined : { taskId: row.taskId }),
        ...(requestedByUserId === undefined ? undefined : { requestedByUserId })
      }
    })

    const waitingTaskIds = [
      ...new Set([
        ...open.flatMap(row => row.question.taskId ?? row.runTaskId ?? []),
        ...queueRuns.flatMap(run => run.taskId ?? []),
        ...awaiting.flatMap(changeRequest => changeRequest.taskId ?? [])
      ])
    ]

    const taskIds = [
      ...new Set([
        ...waitingTaskIds,
        ...input.memories.flatMap(memory => (memory.scopeType === 'task' ? [memory.scopeId] : []))
      ])
    ]

    const personIds = [
      ...new Set([
        ...queueRuns.flatMap(run => run.requestedByUserId ?? []),
        ...awaiting.flatMap(changeRequest => changeRequest.openedByUserId ?? []),
        ...input.memories.flatMap(memory => (memory.createdByActorType === 'agent' ? [] : [memory.createdByActorId]))
      ])
    ]

    // A Memory's own Run gives it no status.
    const waitingRunIds = new Set([...askingRunIds, ...awaiting.flatMap(changeRequest => changeRequest.runId ?? [])])
    const waitingRuns = runRows.flatMap(row => (waitingRunIds.has(row.id) ? [runFromRow(row)] : []))

    const { taskRows, people, runStatuses, taskStatuses } = yield* Effect.all(
      {
        taskRows:
          taskIds.length === 0
            ? Effect.succeed([])
            : db
                .select({ id: tasks.id, key: tasks.taskKey, title: tasks.title })
                .from(tasks)
                .where(
                  and(
                    inArray(tasks.id, taskIds),
                    eq(tasks.workspaceId, input.workspaceId),
                    readableTeam(tasks.teamId, reader)
                  )
                ),
        people: personIds.length === 0 ? Effect.succeed([]) : input.peopleAmong(personIds),
        runStatuses:
          waitingRuns.length === 0
            ? Effect.succeed(new Map<string, RunProjectedStatus>())
            : Effect.map(
                runDisplays(db, store, waitingRuns, yield* currentDate),
                shownOf => new Map(waitingRuns.map(run => [run.id, shownOf(run).projectedStatus]))
              ),
        taskStatuses: input.taskStatuses(waitingTaskIds)
      },
      { concurrency: 'unbounded' }
    ).pipe(Effect.provideService(TeamReader, reader))

    const asked = yield* readQuestions(
      db,
      open.map(({ question, runTaskId }) =>
        questionFromRow({ ...question, taskId: question.taskId ?? runTaskId }, input.userId)
      ),
      reader
    )

    return buildReviewQueue({
      tasks: taskRows,
      runs: queueRuns,
      statuses: { tasks: taskStatuses, runs: runStatuses },
      people,
      questions: asked,
      planRunIds: planned.map(row => row.runId),
      changeRequests: awaiting,
      memories: input.memories
    })
  })
