import { runs, runVerifications, stepAttempts } from './schema'
import { readableRunAs, type TeamReaderValue } from './team-reader'
import { inArray, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'

/** Holds for a Run at any depth below these whose every Run from them down to it, itself included, meets `each`. */
export const inRunsBelow = (runIds: readonly string[], each: SQL | undefined) => {
  const onTheWay = each ?? sql`true`

  return sql`${runs.id} in (with recursive below(id) as (select ${runs.id} from ${runs} where ${inArray(runs.parentRunId, [...runIds])} and ${onTheWay} union select ${runs.id} from ${runs} join below on ${runs.parentRunId} = below.id where ${onTheWay}) select id from below)`
}

/** A judge StepAttempt's deferred name; it belongs to no Loop Step, so no journal waits on it. */
export const judgementPrefix = 'judgement/'

/** A Classifier model-stage StepAttempt's deferred name; it belongs to no Loop Step, so no journal waits on it. */
export const classifierStepPrefix = 'classify/'

/** An Experiment side attempt's deferred name; it belongs to no Loop Step, so no journal waits on it. */
export const experimentStepPrefix = 'experiment/'

/** The JSONPath of the string items in a Run output's `unsettled`. */
export const reportsUnsettled = sql.raw(`'strict $.unsettled[*] ? (@.type() == "string")'`)

/** Holds for a Child Run's Team id, and the alias its `runs` row has, when the Child Run counts. */
export type ReadableTeam = (teamId: SQL, run: string) => SQL

const readableBy =
  (reader: TeamReaderValue | undefined): ReadableTeam =>
  (_, run) =>
    readableRunAs(run, reader) ?? sql`true`

const readableAs = (alias: string, readable: ReadableTeam) => readable(sql.raw(`${alias}.team_id`), alias)

/**
 * The Child Run `alias` names is readable, and no later readable Child Run of the same parent and Loop on the same
 * ChangeRequest supersedes it.
 */
const currentChildWhere = (alias: string, reader: ReadableTeam) =>
  sql`${readableAs(alias, reader)} and ${sql.raw(
    `not exists (select 1 from runs as later_runs where later_runs.parent_run_id = ${alias}.parent_run_id and later_runs.loop_id = ${alias}.loop_id and jsonb_typeof(${alias}.input_json->'changeRequestId') = 'string' and ${alias}.input_json->>'changeRequestId' <> '' and jsonb_typeof(later_runs.input_json->'changeRequestId') = 'string' and later_runs.input_json->>'changeRequestId' = ${alias}.input_json->>'changeRequestId' and (later_runs.created_at, later_runs.id) > (${alias}.created_at, ${alias}.id)`
  )} and ${readableAs('later_runs', reader)})`

export const currentChild = (alias: string, reader: TeamReaderValue | undefined) =>
  currentChildWhere(alias, readableBy(reader))

/**
 * `below(id, child, depth, output_json)`: each Run below the parents `parentOf` matches on `child_runs.parent_run_id`,
 * reached through current Child Runs only, with the Child Run of a parent it is under and how deep below that one.
 */
const currentRunsBelowWhere = (parentOf: (column: SQL) => SQL, reader: ReadableTeam) =>
  sql`with recursive below(id, child, depth, output_json) as (select child_runs.id, child_runs.id, 0, child_runs.output_json from ${runs} as child_runs where ${parentOf(sql.raw('child_runs.parent_run_id'))} and ${currentChildWhere('child_runs', reader)} union all select deeper_runs.id, below.child, below.depth + 1, deeper_runs.output_json from ${runs} as deeper_runs join below on deeper_runs.parent_run_id = below.id where ${currentChildWhere('deeper_runs', reader)})`

export const currentRunsBelow = (parentOf: (column: SQL) => SQL, reader: TeamReaderValue | undefined) =>
  currentRunsBelowWhere(parentOf, readableBy(reader))

const laterName = 'later_attempts'

const later = alias(stepAttempts, laterName)

const earlierName = 'earlier_attempts'

const earlier = alias(stepAttempts, earlierName)

// The Step started before its Run settled, as `runDisplay` leaves out the others.
const startedBeforeSettled = sql`(${runs.completedAt} is null or exists (select 1 from ${stepAttempts} as ${sql.identifier(earlierName)} where ${earlier.runId} = ${stepAttempts.runId} and ${earlier.stepKey} = ${stepAttempts.stepKey} and ${earlier.deferredName} is not null and ${earlier.createdAt} < ${runs.completedAt}))`

/**
 * The StepAttempt's Harness ran its agent. Before Kitman recorded `harnessRan`, reported counts or an accepted Output
 * showed it; a base sync the Runner found up to date stores an Output no agent wrote.
 */
export const attemptRanAgent = sql<boolean>`coalesce(${stepAttempts.launchJson} ? 'harnessRan', false) or ${stepAttempts.tokensReported} is true or (${stepAttempts.submittedOutputJson} is not null and not (${stepAttempts.deferredName} like 'sync/%' and ${stepAttempts.submittedOutputJson}->>'status' = 'up_to_date'))`

/** The StepAttempt is a judge whose agent never ran, such as one no Harness could start: it did none of the Run's work. */
export const unstartedJudge = sql<boolean>`(${stepAttempts.deferredName} like ${`${judgementPrefix}%`} and not (${attemptRanAgent}))`

/** The StepAttempt is a background Classifier model-stage Step; its failure resolves to `unknown` rather than leaving the Run partial. */
export const classifierAttempt = sql<boolean>`(${stepAttempts.deferredName} like ${`${classifierStepPrefix}%`})`

/** The StepAttempt is an isolated Experiment side attempt; it never enters the Run's state or display. */
export const experimentSideAttempt = sql<boolean>`(${stepAttempts.deferredName} like ${`${experimentStepPrefix}%`})`

/** The verification only has a Runner read a Repository Profile. */
export const onlyReadsProfile = sql<boolean>`${runVerifications.requestJson}->>'profileOf' IS NOT NULL`

/** The verification failed and left the Run's work short. A Loop goes on without a Repository Profile it could not read. */
export const failedCheck = sql<boolean>`(${runVerifications.status} = 'failed' and not (${onlyReadsProfile}))`

/** As `missingParts`, reading only the Child Runs whose Team `reader` holds for. */
export const missingPartsWhere = (reader: ReadableTeam) => {
  // A Step's latest attempt failed: its attempts ordered as `stepsOf` orders them.
  const stepFailed = sql`exists (select 1 from ${stepAttempts} where ${stepAttempts.runId} = ${runs.id} and ${stepAttempts.deferredName} is not null and not ${unstartedJudge} and not ${classifierAttempt} and not ${experimentSideAttempt} and ${stepAttempts.status} = 'failed' and not exists (select 1 from ${stepAttempts} as ${sql.identifier(laterName)} where ${later.runId} = ${stepAttempts.runId} and ${later.stepKey} = ${stepAttempts.stepKey} and ${later.deferredName} is not null and (${later.createdAt}, ${later.attempt}) > (${stepAttempts.createdAt}, ${stepAttempts.attempt})) and ${startedBeforeSettled})`

  const checkFailed = sql`exists (select 1 from ${runVerifications} where ${runVerifications.runId} = ${runs.id} and ${failedCheck})`

  const childUnfinished = sql`exists (select 1 from ${runs} as child_runs where child_runs.parent_run_id = ${runs.id} and child_runs.status <> 'completed' and ${readableAs('child_runs', reader)})`

  const reported = sql`coalesce(${runs.outputJson} @? ${reportsUnsettled}, false)`

  // As `unsettledBelow` in run-displays.ts reads.
  const reportedBelow = sql`exists (${currentRunsBelowWhere(parent => sql`${parent} = ${runs.id}`, reader)} select 1 from below where below.output_json @? ${reportsUnsettled})`

  return or(reported, reportedBelow, childUnfinished, stepFailed, checkFailed) ?? sql`false`
}

/** A `runs` row has the missing parts that make a completed Run read partial, as `runDisplay` reads them (ADR-0072). */
export const missingParts = (reader: TeamReaderValue | undefined) => missingPartsWhere(readableBy(reader))
