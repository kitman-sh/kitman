import { toDate } from '@kitman/core/time'
import type { NotificationPayload } from '@kitman/core'
import { TasksDb } from '@kitman/tasks/infrastructure'
import { eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { id, owner, runId, runnerId, workspaceId } from './qa-fixtures'
import { questionPrompt, questionWait } from './qa-runs'
import { notifications, runners, runs, tasks } from './schema'

/** What Kitman told the owner of the seeded Runs and Runners. The Conductor's failure stays beside its later success. */
export const seedInbox = (now: Date) =>
  Effect.gen(function* () {
    const db = yield* TasksDb
    const ago = (minutes: number) => toDate(now.getTime() - minutes * 60_000)

    const tell = (row: {
      readonly name: string
      readonly kind: 'question_waiting' | 'run_failed' | 'run_finished' | 'runner_problem'
      readonly subject: { readonly kind: 'run' | 'runner'; readonly id: string }
      readonly cause: string
      readonly payload: NotificationPayload
      readonly createdAt: Date
    }) =>
      db.insert(notifications).values({
        id: id('notification/' + row.name),
        workspaceId,
        recipientUserId: owner,
        kind: row.kind,
        subjectKind: row.subject.kind,
        subjectId: row.subject.id,
        cause: row.cause,
        payloadJson: row.payload,
        createdAt: row.createdAt
      })

    for (const [run, loopTitle, kind, cause, shown, minutes] of [
      ['needs-you', 'Build', 'question_waiting', questionWait('needs-you'), questionPrompt, 50],
      ['failed', 'Build', 'run_failed', 'failed:2', 'failed', 400],
      ['partial', 'Build', 'run_finished', 'completed:2', 'completed', 1060],
      ['succeeded', 'Build', 'run_finished', 'completed:2', 'completed', 1460],
      ['conductor', 'Conductor', 'run_failed', 'failed:2', 'failed', 1295],
      ['conductor', 'Conductor', 'run_finished', 'completed:4', 'completed', 1290]
    ] as const) {
      const [task] = yield* db
        .select({ taskKey: tasks.taskKey, taskTitle: tasks.title })
        .from(runs)
        .innerJoin(tasks, eq(tasks.id, runs.taskId))
        .where(eq(runs.id, runId(run)))

      yield* tell({
        name: run + '/' + kind,
        kind,
        subject: { kind: 'run', id: runId(run) },
        cause,
        payload: { loopTitle, ...task, cause: shown },
        createdAt: ago(minutes)
      })
    }

    const [runner] = yield* db
      .select()
      .from(runners)
      .where(eq(runners.id, runnerId('needs-attention')))

    const problem = runner?.problemsJson[0]

    if (problem === undefined) return yield* Effect.die('Missing the Problem of the Runner needs-attention')

    yield* tell({
      name: 'runner/needs-attention',
      kind: 'runner_problem',
      subject: { kind: 'runner', id: runnerId('needs-attention') },
      cause: `${problem.code}:${problem.startedAt}`,
      payload: { runnerName: 'needs-attention', problem: problem.message, fix: problem.fix },
      createdAt: toDate(problem.startedAt)
    })
  })
