import { currentDate } from '@kitman/core/time'
import { questions, runs } from '@kitman/db'
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { runQuestionAskedEvent } from '@kitman/core'
import { visibleEvents } from '../event-visibility'
import { missionOfRun } from '../mission-of-run'
import { deliveryOwnerOf } from '../notifications'
import { isPmRunIn } from '../pm-questions'
import type { Transaction } from '../program-journal'
import { runQuestionAskedIn, runSubjectsIn } from '../run-events'
import { leftWithoutPmWhere } from './pm-turn'

type RunRow = typeof runs.$inferSelect

/** Whether the PM Run's Delivery Owner may read the Question as `nextEvents` reads its `run.question_asked`. */
export const pmReadsQuestionIn = (
  tx: Transaction,
  pm: RunRow,
  asking: RunRow,
  questionId: string,
  subjects: Effect.Success<ReturnType<typeof runSubjectsIn>>
) =>
  Effect.map(
    visibleEvents(
      tx,
      [
        {
          eventType: runQuestionAskedEvent,
          correlation: { ...subjects },
          data: { runId: asking.id, questionId, ...subjects }
        }
      ],
      asking.workspaceId,
      { person: deliveryOwnerOf(pm) }
    ),
    shown => shown.length > 0
  )

/**
 * Gives the Child Run that just took the Mission the turn on each open Question that went to a person while the Mission
 * had no PM, and records its `run.question_asked` again, as the Child Run may have read past the first. A paused PM or
 * Child Run gets none, as neither would read it. The caller holds the Workspace's Event waits lock and the PM Run's.
 */
export const reopenPmTurnsIn = (tx: Transaction, pm: RunRow, missionId: string, childRunId: string) =>
  Effect.gen(function* () {
    const [child] = yield* tx
      .select({ pausedAt: runs.pausedAt })
      .from(runs)
      .where(eq(runs.id, childRunId))
      .limit(1)
      .for('share')

    if (pm.pausedAt !== null || child === undefined || child.pausedAt !== null) return

    const left = yield* tx
      .select({ question: questions, asking: runs })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(
        and(
          eq(questions.workspaceId, pm.workspaceId),
          leftWithoutPmWhere,
          sql`${missionOfRun(questions.runId)} = ${missionId}`
        )
      )
      .orderBy(asc(questions.id))

    const decidable = yield* Effect.filter(left, ({ question, asking }) =>
      Effect.gen(function* () {
        if (yield* isPmRunIn(tx, asking)) return false

        return yield* pmReadsQuestionIn(tx, pm, asking, question.id, yield* runSubjectsIn(tx, asking))
      })
    )

    if (decidable.length === 0) return

    const ids = decidable.map(({ question }) => question.id)
    const now = yield* currentDate

    yield* tx
      .select({ id: questions.id })
      .from(questions)
      .where(inArray(questions.id, ids))
      .orderBy(asc(questions.id))
      .for('update')

    const reopened = yield* tx
      .update(questions)
      .set({
        pmTurn: 'open',
        pmTurnLevel: 'mission',
        pmTurnRunId: childRunId,
        pmTurnReadAt: null,
        pmTurnEndedAt: null,
        pmReason: null,
        updatedAt: now
      })
      .where(and(inArray(questions.id, ids), leftWithoutPmWhere))
      .returning({ id: questions.id })

    const reopenedIds = new Set(reopened.map(({ id }) => id))

    for (const { question, asking } of decidable)
      if (reopenedIds.has(question.id))
        yield* runQuestionAskedIn(tx, asking, {
          id: question.id,
          name: question.stepKey,
          humanOnly: question.humanOnly,
          at: now,
          reopenedFor: childRunId
        })
  })
