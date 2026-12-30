import { ChoiceRecord, explainChoiceRecord, type ChoiceExplainResponse } from '@kitman/core'
import { runs, stepAttempts } from '@kitman/db'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { KitmanDb } from './db'

const decodeChoiceRecord = Schema.decodeUnknownEffect(ChoiceRecord)

export interface ChoiceExplanationRow {
  readonly workspaceId: string
  readonly teamId: string | null
  readonly response: ChoiceExplainResponse
}

/**
 * Loads a StepAttempt's Choice Record and reported model under ADR-0076 Run visibility
 * and projects them into ordered explanation sections. Returns `undefined` if the
 * attempt does not exist or its Run is unreadable to `reader`.
 */
export const readChoiceExplanation = (
  db: KitmanDb['Service'],
  reader: TeamReaderValue | undefined,
  attemptId: string
): Effect.Effect<ChoiceExplanationRow | undefined, Error> =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({
        attemptId: stepAttempts.id,
        runId: stepAttempts.runId,
        workspaceId: stepAttempts.workspaceId,
        teamId: stepAttempts.teamId,
        stepKey: stepAttempts.stepKey,
        choiceRecordJson: stepAttempts.choiceRecordJson,
        launchAgentId: sql<string | null>`${stepAttempts.launchJson}->>'agentId'`,
        ranModel: sql<string | null>`${stepAttempts.launchJson}->>'ranModel'`
      })
      .from(stepAttempts)
      .innerJoin(runs, eq(runs.id, stepAttempts.runId))
      .where(and(eq(stepAttempts.id, attemptId), readableRun(reader)))
      .limit(1)

    if (row === undefined) return undefined

    const record = row.choiceRecordJson === null ? null : yield* decodeChoiceRecord(row.choiceRecordJson)
    const reportedModel = row.ranModel ?? undefined

    const response: ChoiceExplainResponse = {
      attemptId: row.attemptId,
      runId: row.runId,
      stepKey: row.stepKey,
      agentId: record?.agent.id ?? row.launchAgentId ?? '',
      record,
      ...(reportedModel === undefined ? undefined : { reportedModel }),
      explanation: explainChoiceRecord({ record, reportedModel })
    }

    return {
      workspaceId: row.workspaceId,
      teamId: row.teamId,
      response
    }
  })
