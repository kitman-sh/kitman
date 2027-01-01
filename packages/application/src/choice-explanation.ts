import {
  choiceExplanationClassifierKey,
  choiceExplanationRuleKey,
  ChoiceRecord,
  explainChoiceRecord,
  FactSnapshot,
  isWorkPathFact,
  unknownFact,
  type ChoiceExplainResponse,
  type FactPredicate
} from '@kitman/core'
import { agentRuleRevisions, classifierRevisions, runs, stepAttempts, tasks } from '@kitman/db'
import { readableRun, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type { KitmanDb } from './db'

const decodeChoiceRecord = Schema.decodeUnknownEffect(ChoiceRecord)

const decodeChoiceRecordOption = Schema.decodeUnknownOption(ChoiceRecord)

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

export interface ChoiceExplanationMetadata {
  readonly rulePredicates?: Readonly<Record<string, FactPredicate>> | undefined
  readonly classifierNames?: Readonly<Record<string, string>> | undefined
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

/**
 * Loads immutable Agent Rule predicates (for conditional rules) and Classifier names
 * referenced by an authorized Choice Record's revisions. Returns `{}` when the record
 * is absent, malformed (leaving validation to `buildChoiceExplanation`), or references
 * no conditional rules or Classifiers.
 */
export const readChoiceExplanationMetadata = (
  db: KitmanDb['Service'],
  row: Pick<ChoiceExplanationRawRow, 'workspaceId' | 'teamId' | 'choiceRecordJson'>
): Effect.Effect<ChoiceExplanationMetadata, Error> =>
  Effect.gen(function* () {
    const decoded = decodeChoiceRecordOption(row.choiceRecordJson)

    if (Option.isNone(decoded)) return {}

    const record = decoded.value

    const uniqueRulePairs = [
      ...new Map(
        (record.rules ?? [])
          .filter(rule => rule.matched !== undefined)
          .map(rule => [
            choiceExplanationRuleKey(rule.ruleId, rule.revision),
            { ruleId: rule.ruleId, revision: rule.revision }
          ])
      ).values()
    ]

    const uniqueClassifierPairs = [
      ...new Map(
        (record.classifiers ?? []).map(classifier => [
          choiceExplanationClassifierKey(classifier.classifierId, classifier.revision),
          { classifierId: classifier.classifierId, revision: classifier.revision }
        ])
      ).values()
    ]

    const rulePredicates =
      uniqueRulePairs.length === 0
        ? undefined
        : yield* db
            .select({
              ruleId: agentRuleRevisions.ruleId,
              revision: agentRuleRevisions.revision,
              matchJson: agentRuleRevisions.matchJson
            })
            .from(agentRuleRevisions)
            .where(
              and(
                eq(agentRuleRevisions.workspaceId, row.workspaceId),
                row.teamId === null
                  ? isNull(agentRuleRevisions.teamId)
                  : or(isNull(agentRuleRevisions.teamId), eq(agentRuleRevisions.teamId, row.teamId)),
                or(
                  ...uniqueRulePairs.map(pair =>
                    and(eq(agentRuleRevisions.ruleId, pair.ruleId), eq(agentRuleRevisions.revision, pair.revision))
                  )
                )
              )
            )
            .pipe(
              Effect.map(rows => {
                const map: Record<string, FactPredicate> = {}

                for (const entry of rows) {
                  if (entry.matchJson.facts !== undefined)
                    map[choiceExplanationRuleKey(entry.ruleId, entry.revision)] = entry.matchJson.facts
                }

                return Object.keys(map).length === 0 ? undefined : map
              })
            )

    const classifierNames =
      uniqueClassifierPairs.length === 0
        ? undefined
        : yield* db
            .select({
              classifierId: classifierRevisions.classifierId,
              revision: classifierRevisions.revision,
              name: classifierRevisions.name
            })
            .from(classifierRevisions)
            .where(
              and(
                eq(classifierRevisions.workspaceId, row.workspaceId),
                row.teamId === null
                  ? isNull(classifierRevisions.teamId)
                  : or(isNull(classifierRevisions.teamId), eq(classifierRevisions.teamId, row.teamId)),
                or(
                  ...uniqueClassifierPairs.map(pair =>
                    and(
                      eq(classifierRevisions.classifierId, pair.classifierId),
                      eq(classifierRevisions.revision, pair.revision)
                    )
                  )
                )
              )
            )
            .pipe(
              Effect.map(rows => {
                const map: Record<string, string> = {}

                for (const entry of rows) {
                  map[choiceExplanationClassifierKey(entry.classifierId, entry.revision)] = entry.name
                }

                return Object.keys(map).length === 0 ? undefined : map
              })
            )

    return {
      ...(rulePredicates === undefined ? undefined : { rulePredicates }),
      ...(classifierNames === undefined ? undefined : { classifierNames })
    }
  })

export interface BuildChoiceExplanationOptions extends ChoiceExplanationMetadata {
  /** Whether the viewer holds ForgeContentAccess to read repository file paths in path Facts. Fail-closed when omitted. */
  readonly forgeContentReadable?: boolean | undefined
}

const redactRecordFacts = (record: ChoiceRecord): ChoiceRecord => {
  if (record.facts === undefined) return record

  const entries = Object.entries(record.facts)

  if (!entries.some(([name, value]) => isWorkPathFact(name) && value.status === 'known')) return record

  return {
    ...record,
    facts: Object.fromEntries(
      entries.map(([name, value]) => [name, isWorkPathFact(name) && value.status === 'known' ? unknownFact : value])
    )
  }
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
    const canReadPaths = options.forgeContentReadable === true

    return {
      attemptId: row.attemptId,
      runId: row.runId,
      stepKey: row.stepKey,
      agentId: record?.agent.id ?? row.agentId ?? '',
      record: record === null || canReadPaths ? record : redactRecordFacts(record),
      ...(reportedModel === undefined ? undefined : { reportedModel }),
      explanation: explainChoiceRecord({
        record,
        reportedModel,
        facts,
        rulePredicates: options.rulePredicates,
        classifierNames: options.classifierNames,
        canReadPaths
      })
    }
  })
