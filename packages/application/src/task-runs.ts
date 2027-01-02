import { TaskRuns, type TaskRunFacts } from '@kitman/tasks/infrastructure'
import { currentDate } from '@kitman/core/time'
import { questions, runs } from '@kitman/db'
import { readableRun, readableRunAs, TeamReader } from '@kitman/db/team-reader'
import { and, desc, inArray, isNull, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { runDisplaysWithSlots } from './run-displays'
import { runFromRow } from './run.service'
import { waitingOf } from './program-run/waiting'

/** Each Task's latest Run the reader may read, as `latestForTasks` picks it. */
const latestRuns = (db: KitmanDb['Service'], taskIds: readonly string[]) =>
  Effect.flatMap(TeamReader, reader =>
    db
      .selectDistinctOn([runs.taskId])
      .from(runs)
      .where(and(inArray(runs.taskId, [...taskIds]), isNull(runs.parentRunId), readableRun(reader)))
      .orderBy(runs.taskId, desc(runs.createdAt), desc(runs.id))
  )

/**
 * When a Run of each Task last stopped needing a person, over all its Runs the reader may read. A Run needs one while a
 * Question of it or of a Run below it is open, until it settles or is paused, a Run on the way down to the Question
 * settles, or the Task's next Run takes its place. Full auto answers a Question as it opens, so nobody saw it open.
 */
const leftNeedsYouAt = (db: KitmanDb['Service'], taskIds: readonly string[]) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader
    const readable = (alias: string) => readableRunAs(alias, reader) ?? sql`true`
    const opened = sql`coalesce(${questions.reopenedAt}, ${questions.createdAt})`

    const left = yield* db.execute<{ readonly taskId: string; readonly at: string }>(sql`
      with recursive top_runs as (
        select top.id, top.task_id, least(top.completed_at, top.paused_at, lead(top.created_at) over (partition by top.task_id order by top.created_at, top.id)) as until
        from ${runs} as top
        where ${inArray(sql`top.task_id`, [...taskIds])} and top.parent_run_id is null and ${readable('top')}
      ), reached as (
        select id, task_id, until from top_runs
        union all
        select child.id, reached.task_id, least(reached.until, child.completed_at)
        from ${runs} as child join reached on child.parent_run_id = reached.id
        where ${readable('child')}
      )
      select reached.task_id as "taskId", to_char(max(least(${questions.resolvedAt}, reached.until)), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as "at"
      from reached join ${questions} on ${questions.runId} = reached.id
      where ${questions.answerJson} ->> 'byAuto' is null
        and (reached.until is null or ${opened} < reached.until)
        and (${questions.resolvedAt} is not null or reached.until is not null)
      group by reached.task_id`)

    return new Map(left.rows.map(row => [row.taskId, row.at]))
  })

/** Tells Task reads of Runs, as the Runs' own reads show them. */
export const TaskRunsLive = Layer.effect(
  TaskRuns,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    return {
      of: Effect.fn('TaskRuns.of')(function* (taskIds) {
        if (taskIds.length === 0) return new Map()

        const latest = (yield* latestRuns(db, taskIds)).map(runFromRow)

        if (latest.length === 0) return new Map()

        const shownOf = yield* runDisplaysWithSlots(
          db,
          { waitingOf: runIds => waitingOf(db, runIds) },
          latest,
          yield* currentDate
        )

        // Read after the Runs, so a Question answered in between is not missed by both.
        const left = yield* leftNeedsYouAt(db, taskIds)

        return new Map(
          latest.flatMap((run): (readonly [string, TaskRunFacts])[] => {
            if (run.taskId === undefined) return []

            const { projectedStatus, openQuestions } = shownOf(run)
            const leftAt = left.get(run.taskId)

            return [
              [
                run.taskId,
                {
                  run: { status: projectedStatus, openQuestions },
                  ...(leftAt === undefined ? undefined : { leftNeedsYouAt: leftAt })
                }
              ]
            ]
          })
        )
      }, Effect.orDie)
    }
  })
)
