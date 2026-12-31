import { ChoiceRecord, explainChoiceRecord, FactSnapshot, type ChoiceExplainResponse } from '@kitman/core'
import { runs, stepAttempts, tasks } from '@kitman/db'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { KitmanDb } from './db'

const decodeChoiceRecord = Schema.decodeUnknownEffect(ChoiceRecord)

const decodeFactSnapshot = Schema.decodeUnknownEffect(FactSnapshot)

export interface ChoiceExplanationRawRow {
  readonly attemptId: string
  readonly runId: string
  readonly workspaceId: string
  readonly teamId: string | null
  readonly taskTeamId?: string | null
  readonly stepKey: string
  readonly choiceRecordJson: unknown
  readonly factsJson?: unknown
  readonly agentId: string | null
  readonly ranModel: string | null
}

/**
 * Loads the raw StepAttempt fields for a Choice Explanation under ADR-0076 Run visibility
 * without decoding `choice_record_json` or `launch_json.facts`, so callers can authorize
 * `{ workspaceId, teamId }` before validating stored JSON. Returns `undefined` if the
 * attempt does not exist or its Run is unreadable to `reader`.
 */
export const readChoiceExplanationRow = (
  db: KitmanDb['Service'],
  reader: TeamReaderValue | undefined,
  attemptId: string
): Effect.Effect<ChoiceExplanationRawRow | undefined, Error> =>
  db
    .select({
      attemptId: stepAttempts.id,
      runId: stepAttempts.runId,
      workspaceId: stepAttempts.workspaceId,
      teamId: stepAttempts.teamId,
      taskTeamId: tasks.teamId,
      stepKey: stepAttempts.stepKey,
      choiceRecordJson: stepAttempts.choiceRecordJson,
      factsJson: sql<unknown>`${stepAttempts.launchJson}->'facts'`,
      agentId: sql<
        string | null
      >`coalesce(${stepAttempts.launchJson}->>'agentId', ${stepAttempts.executionJson}->'agent'->>'id')`,
      ranModel: sql<string | null>`${stepAttempts.launchJson}->>'ranModel'`
    })
    .from(stepAttempts)
    .innerJoin(runs, eq(runs.id, stepAttempts.runId))
    .leftJoin(
      tasks,
      and(eq(tasks.id, sql`coalesce(${stepAttempts.taskId}, ${runs.taskId})`), eq(tasks.workspaceId, runs.workspaceId))
    )
    .where(and(eq(stepAttempts.id, attemptId), readableRun(reader)))
    .limit(1)
    .pipe(Effect.map(([row]) => row))

export interface BuildChoiceExplanationOptions {
  /** Whether the viewer holds ForgeContentAccess to read repository file paths in path Facts. Fail-closed when omitted. */
  readonly forgeContentReadable?: boolean | undefined
}

/** Decodes a raw row's Choice Record and Facts and projects them into ordered explanation sections. */
export const buildChoiceExplanation = (
  row: ChoiceExplanationRawRow,
  options: BuildChoiceExplanationOptions = {}
): Effect.Effect<ChoiceExplainResponse, Schema.SchemaError> =>
  Effect.gen(function* () {
    const record = row.choiceRecordJson === null ? null : yield* decodeChoiceRecord(row.choiceRecordJson)

    const facts =
      row.factsJson === null || row.factsJson === undefined ? undefined : yield* decodeFactSnapshot(row.factsJson)

    const reportedModel = row.ranModel ?? undefined

    return {
      attemptId: row.attemptId,
      runId: row.runId,
      stepKey: row.stepKey,
      agentId: record?.agent.id ?? row.agentId ?? '',
      record,
      ...(reportedModel === undefined ? undefined : { reportedModel }),
      explanation: explainChoiceRecord({
        record,
        reportedModel,
        facts,
        canReadPaths: options.forgeContentReadable === true
      })
    }
  })
