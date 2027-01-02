import { buildMyTeams, RunStatuses, type MyTeams, type MyTeamsSnapshot } from '@kitman/core'
import {
  changeRequests,
  changeRequestTasks,
  driftReports,
  proposals,
  questions,
  runs,
  tasks,
  taskTeams,
  teams,
  workflowStates
} from '@kitman/db'
import { readableRun, readableTeam } from '@kitman/db/team-reader'
import { and, eq, gte, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm'
import type { AnyPgColumn } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import { toDate } from '@kitman/core/time'
import * as ChangeRequestTasks from './change-request-tasks'
import type { KitmanDb } from './db'
import { programDigest, type ProgramRunStore } from './program-run.store'
import { runDisplays } from './run-displays'
import { readQuestions } from './held-tasks'
import { questionFromRow, runFromRow } from './run.service'

const week = 7 * 24 * 60 * 60 * 1000

const unfinished = RunStatuses.filter(status => status !== 'completed')

/** The top-level Runs with an escalated Drift Report on themselves or on a Child Run below them. */
const escalatedRootRuns = (db: KitmanDb['Service'], workspaceId: string, inScope: SQL | undefined) =>
  Effect.gen(function* () {
    const columns = { id: runs.id, parentRunId: runs.parentRunId, taskId: runs.taskId }

    let found = yield* db
      .selectDistinct(columns)
      .from(driftReports)
      .innerJoin(runs, eq(runs.id, driftReports.runId))
      .where(and(eq(driftReports.workspaceId, workspaceId), eq(driftReports.status, 'escalated'), inScope))

    const roots = found.filter(run => run.parentRunId === null)

    while (found.some(run => run.parentRunId !== null)) {
      found = yield* db
        .selectDistinct(columns)
        .from(runs)
        .where(inArray(runs.id, [...new Set(found.flatMap(run => run.parentRunId ?? []))]))
      roots.push(...found.filter(run => run.parentRunId === null))
    }

    return roots
  })

/** Reads what the My Teams view is built from for these Teams, and builds it. */
type CardChangeRequest = MyTeamsSnapshot['changeRequests'][number]

export const readMyTeams = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  input: {
    readonly workspaceId: string
    /** Only cards for these Teams' work, and for Runs with no Task. */
    readonly teamIds: readonly string[]
    /** Whether Runs in no Team are in the view too. */
    readonly teamless: boolean
    /** The person reading, who sees a private Team's ChangeRequest only as its member. */
    readonly userId: string
    readonly now: Date
    readonly finishedWithinMillis?: number
  }
): Effect.Effect<MyTeams, Error> =>
  Effect.gen(function* () {
    const teamIds = [...input.teamIds]

    const inScope = (workspaceId: AnyPgColumn, teamId: AnyPgColumn) =>
      or(
        inArray(teamId, teamIds),
        input.teamless ? and(eq(workspaceId, input.workspaceId), isNull(teamId)) : sql`false`
      )

    const readableByReader = readableRun({ person: input.userId })

    const finishedAfter = toDate(input.now.getTime() - (input.finishedWithinMillis ?? week))

    // A program's Questions are stored without their Task; it is the Run's.
    const { open, reviewable, pending, escalated } = yield* Effect.all(
      {
        open: db
          .select({ question: questions, runTaskId: runs.taskId })
          .from(questions)
          .innerJoin(runs, eq(runs.id, questions.runId))
          .where(
            and(
              inScope(questions.workspaceId, questions.teamId),
              readableByReader,
              eq(questions.status, 'open'),
              or(isNotNull(questions.deferredName), isNotNull(questions.stepAttemptId))
            )
          )
          .pipe(
            Effect.map(rows =>
              rows.map(({ question, runTaskId }) => ({ ...question, taskId: question.taskId ?? runTaskId }))
            )
          ),
        reviewable: db
          .select({
            id: changeRequests.id,
            taskId: changeRequestTasks.taskId,
            createdByActorId: changeRequests.createdByActorId,
            title: changeRequests.title,
            url: changeRequests.url,
            status: changeRequests.status,
            updatedAt: changeRequests.updatedAt
          })
          .from(changeRequests)
          .leftJoin(
            changeRequestTasks,
            and(eq(changeRequestTasks.changeRequestId, changeRequests.id), ChangeRequestTasks.linked)
          )
          .leftJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
          .where(
            and(
              // Its Team, or its Task's Team: a teamless Run's ChangeRequest has only the latter.
              or(
                inScope(changeRequests.workspaceId, changeRequests.teamId),
                and(inArray(tasks.teamId, teamIds), readableTeam(changeRequests.teamId, { person: input.userId }))
              ),
              inArray(changeRequests.status, ['draft', 'open'])
            )
          )
          .pipe(
            // One entry per Task it delivers; one with none goes on the card of the Run that opened it.
            Effect.map(rows =>
              rows.flatMap(({ taskId, createdByActorId, updatedAt, ...row }): CardChangeRequest[] => {
                const changeRequest = { ...row, updatedAt: updatedAt.toISOString() }

                if (taskId !== null) return [{ ...changeRequest, taskId }]

                return createdByActorId.startsWith('run:')
                  ? [{ ...changeRequest, runId: createdByActorId.slice('run:'.length) }]
                  : []
              })
            )
          ),
        pending: db
          .select({ id: proposals.id, taskId: proposals.taskId, title: proposals.title })
          .from(proposals)
          .where(
            and(
              inArray(proposals.teamId, teamIds),
              inArray(proposals.status, ['proposed', 'in_review']),
              isNotNull(proposals.taskId)
            )
          ),
        escalated: escalatedRootRuns(
          db,
          input.workspaceId,
          and(inScope(runs.workspaceId, runs.teamId), readableByReader)
        )
      },
      { concurrency: 'unbounded' }
    )

    const flagged = [
      ...open.flatMap(question => (question.taskId === null ? [] : [question.taskId])),
      ...escalated.flatMap(run => (run.taskId === null ? [] : [run.taskId])),
      ...reviewable.flatMap(changeRequest => (changeRequest.taskId === undefined ? [] : [changeRequest.taskId])),
      ...pending.flatMap(proposal => (proposal.taskId === null ? [] : [proposal.taskId]))
    ]

    // Each arm names a status, so the (team_id, status, updated_at) index skips a Team's older finished Runs
    // instead of reading every one; `status <> 'completed'` can't bound a range.
    const inView = (scope: SQL | undefined) =>
      or(
        and(scope, inArray(runs.status, unfinished)),
        and(scope, eq(runs.status, 'completed'), gte(runs.updatedAt, finishedAfter))
      )

    const recent = yield* db
      .select({ id: runs.id, taskId: runs.taskId })
      .from(runs)
      .where(
        and(
          isNull(runs.parentRunId),
          readableByReader,
          or(
            inView(inArray(runs.teamId, teamIds)),
            input.teamless ? inView(and(eq(runs.workspaceId, input.workspaceId), isNull(runs.teamId))) : undefined,
            flagged.length === 0
              ? undefined
              : and(inScope(runs.workspaceId, runs.teamId), inArray(runs.taskId, flagged))
          )
        )
      )

    const taskIds = [...new Set([...flagged, ...recent.flatMap(run => (run.taskId === null ? [] : [run.taskId]))])]

    const runIds = [
      ...recent.map(run => run.id),
      ...escalated.map(run => run.id),
      ...reviewable.flatMap(changeRequest => (changeRequest.runId === undefined ? [] : [changeRequest.runId]))
    ]

    const { boardRuns, taskRows } = yield* Effect.all(
      {
        // A card is placed by its Task's latest Run, so every top-level Run of each Task in the view is read.
        boardRuns:
          runIds.length === 0 && taskIds.length === 0
            ? Effect.succeed([])
            : db
                .select()
                .from(runs)
                .where(
                  and(
                    isNull(runs.parentRunId),
                    readableByReader,
                    or(inArray(runs.id, runIds), ...(taskIds.length === 0 ? [] : [inArray(runs.taskId, taskIds)]))
                  )
                )
                .pipe(
                  Effect.flatMap(runRows => {
                    const waits = (row: (typeof runRows)[number]) =>
                      programDigest(row) !== null && row.status !== 'completed'

                    // What every unfinished Program Run waits on, in one read for them all.
                    return Effect.map(store.waitingOf(runRows.filter(waits).map(row => row.id)), waiting =>
                      runRows.map(row =>
                        waits(row) ? { ...runFromRow(row), waiting: [...(waiting.get(row.id) ?? [])] } : runFromRow(row)
                      )
                    )
                  })
                ),
        taskRows:
          taskIds.length === 0
            ? Effect.succeed([])
            : db
                .select({
                  id: tasks.id,
                  teamId: tasks.teamId,
                  title: tasks.title,
                  key: tasks.taskKey,
                  team: { id: tasks.teamId, key: taskTeams.key, name: teams.name },
                  state: { name: workflowStates.name, category: workflowStates.category }
                })
                .from(tasks)
                .innerJoin(taskTeams, eq(taskTeams.teamId, tasks.teamId))
                .innerJoin(teams, eq(teams.id, tasks.teamId))
                .innerJoin(workflowStates, eq(workflowStates.id, tasks.stateId))
                .where(inArray(tasks.id, taskIds))
      },
      { concurrency: 'unbounded' }
    )

    const shownOf = yield* runDisplays(db, store, boardRuns, input.now)

    const asked = yield* readQuestions(
      db,
      open.map(row => questionFromRow(row, input.userId)),
      { person: input.userId }
    )

    const myTeams = buildMyTeams({
      now: input.now.toISOString(),
      ...(input.finishedWithinMillis === undefined ? undefined : { finishedWithinMillis: input.finishedWithinMillis }),
      tasks: taskRows.map(({ teamId, ...task }) => ({
        ...task,
        ...(teamId === null ? undefined : { teamId })
      })),
      runs: boardRuns.map(run => ({ ...run, ...shownOf(run) })),
      questions: asked,
      changeRequests: reviewable,
      proposals: pending.flatMap(proposal =>
        proposal.taskId === null ? [] : [{ ...proposal, taskId: proposal.taskId }]
      ),
      escalatedRunIds: escalated.map(run => run.id)
    })

    const ofTeams = (cards: MyTeams['needsYou']) =>
      cards.filter(card => card.task === undefined || teamIds.includes(card.task.team.id))

    return {
      needsYou: ofTeams(myTeams.needsYou),
      waitingOnYou: ofTeams(myTeams.waitingOnYou),
      working: ofTeams(myTeams.working),
      finished: ofTeams(myTeams.finished)
    }
  })
