import { runMiniGraph, runStepStates, type RunDisplayState, type RunList } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { cursorInstantOf } from '@kitman/db/cursor-instant'
import { readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import { kitVersions, teams, questions, runs, runVerifications, stepAttempts, tasks, workUnits } from '@kitman/db'
import {
  and,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  ilike,
  inArray,
  isNotNull,
  isNull,
  not,
  or,
  sql,
  type SQL
} from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import * as Effect from 'effect/Effect'
import type { KitmanDb } from './db'
import { decodeInstantCursor, encodeInstantCursor } from './instant-cursor'
import { runManifests } from './loop-catalog'
import type { ProgramRunStore } from './program-run.store'
import { runRequester } from './program-run/shared'
import { runDisplays } from './run-displays'
import { onlineRunnersOf, type OnlineRunner } from './runner-fit'
import { runGraphsOf } from './run-graph'
import { currentChild, reportsUnsettled } from './runs-below'
import { runFromRow } from './run.service'

export type RunListInput = {
  readonly workspaceId: string
  readonly loop?: string
  readonly states?: readonly RunDisplayState[]
  readonly teamId?: string
  /** The Task's id, already resolved from any key it has had. */
  readonly taskId?: string
  readonly createdAfter?: string
  /** The person the Run acts for. */
  readonly requestedBy?: string
  /** Words each found, ignoring case, in the Run's Task key or title, or its Loop's id or title. */
  readonly search?: string
  readonly limit?: number
  readonly cursor?: string
}

const laterName = 'later_attempts'

const later = alias(stepAttempts, laterName)

const earlierName = 'earlier_attempts'

const earlier = alias(stepAttempts, earlierName)

// The Step started before its Run settled, as `runDisplay` leaves out the others.
const startedBeforeSettled = sql`(${runs.completedAt} is null or exists (select 1 from ${stepAttempts} as ${sql.identifier(earlierName)} where ${earlier.runId} = ${stepAttempts.runId} and ${earlier.stepKey} = ${stepAttempts.stepKey} and ${earlier.deferredName} is not null and ${earlier.createdAt} < ${runs.completedAt}))`

/** A `runs` row the Runner reaches, as `reaches` reads it for a Run's orchestration. */
const servedBy = (runner: OnlineRunner) => {
  const { reach } = runner

  const own =
    runner.personalOwnerUserId === undefined ? sql`false` : sql`${runRequester} = ${runner.personalOwnerUserId}`

  const inTeams =
    reach.teams === 'every'
      ? isNotNull(runs.teamId)
      : reach.teams.size === 0
        ? sql`false`
        : inArray(runs.teamId, [...reach.teams])

  if (reach.ownRunsOnly) return and(own, or(isNull(runs.teamId), inTeams))

  const teamless = { any: isNull(runs.teamId), own: and(isNull(runs.teamId), own), none: sql`false` }

  return or(inTeams, teamless[reach.teamless])
}

/** The facts `runDisplay` reads, as conditions on a `runs` row. */
const displayFacts = (online: readonly OnlineRunner[], reader: TeamReaderValue | undefined) => {
  const unsettled = inArray(runs.status, ['pending', 'running', 'blocked'])

  const asked = sql`exists (select 1 from ${questions} where ${questions.runId} = ${runs.id} and ${questions.status} = 'open')`

  const readableBelow = (child: string) => readableTeam(sql.raw(`${child}.team_id`), reader) ?? sql`true`

  // An unsettled Run below the reader may read, reached through such Runs, has an open Question, as `questionsBelow` reads.
  const askedBelow = sql`exists (with recursive below as (select child_runs.id from ${runs} as child_runs where child_runs.parent_run_id = ${runs.id} and child_runs.status in ('pending', 'running', 'blocked') and ${readableBelow('child_runs')} union all select deeper_runs.id from ${runs} as deeper_runs join below on deeper_runs.parent_run_id = below.id where deeper_runs.status in ('pending', 'running', 'blocked') and ${readableBelow('deeper_runs')}) select 1 from below join ${questions} on ${questions.runId} = below.id where ${questions.status} = 'open')`

  const waitsOnPerson = or(asked, askedBelow)

  const claimed = sql`exists (select 1 from ${workUnits} where ${workUnits.runId} = ${runs.id} and ${workUnits.kind} = 'orchestration' and ${workUnits.leaseAttempt} > 0)`

  const runnerOnline = sql`coalesce(${or(sql`false`, ...online.map(servedBy))}, false)`

  // A Step's latest attempt failed: its attempts ordered as `stepsOf` orders them.
  const stepFailed = sql`exists (select 1 from ${stepAttempts} where ${stepAttempts.runId} = ${runs.id} and ${stepAttempts.deferredName} is not null and ${stepAttempts.status} = 'failed' and not exists (select 1 from ${stepAttempts} as ${sql.identifier(laterName)} where ${later.runId} = ${stepAttempts.runId} and ${later.stepKey} = ${stepAttempts.stepKey} and ${later.deferredName} is not null and (${later.createdAt}, ${later.attempt}) > (${stepAttempts.createdAt}, ${stepAttempts.attempt})) and ${startedBeforeSettled})`

  const checkFailed = sql`exists (select 1 from ${runVerifications} where ${runVerifications.runId} = ${runs.id} and ${runVerifications.status} = 'failed')`

  const childUnfinished = sql`exists (select 1 from ${runs} as child_runs where child_runs.parent_run_id = ${runs.id} and child_runs.status <> 'completed' and ${readableBelow('child_runs')})`

  const reportedUnsettled = sql`coalesce(${runs.outputJson} @? ${reportsUnsettled}, false)`

  // As `unsettledBelow` reads.
  const current = (child: string) => currentChild(child, reader)

  const unsettledBelow = sql`exists (with recursive below as (select child_runs.id, child_runs.output_json from ${runs} as child_runs where child_runs.parent_run_id = ${runs.id} and ${current('child_runs')} union all select deeper_runs.id, deeper_runs.output_json from ${runs} as deeper_runs join below on deeper_runs.parent_run_id = below.id where ${current('deeper_runs')}) select 1 from below where below.output_json @? ${reportsUnsettled})`

  const missing = or(
    reportedUnsettled,
    unsettledBelow,
    childUnfinished,
    stepFailed,
    checkFailed,
    sql`coalesce(${runs.alignmentJson}->>'verdict' = 'not_aligned', false)`
  )

  const paused = and(unsettled, isNotNull(runs.pausedAt))

  const unpaused = and(unsettled, isNull(runs.pausedAt))

  const going = and(unpaused, not(waitsOnPerson ?? sql`false`), runnerOnline)

  return {
    paused,
    needs_you: and(unpaused, waitsOnPerson),
    blocked: and(unpaused, not(waitsOnPerson ?? sql`false`), not(runnerOnline)),
    queued: and(going, or(eq(runs.status, 'pending'), and(eq(runs.status, 'running'), not(claimed)))),
    running: and(going, or(and(eq(runs.status, 'running'), claimed), eq(runs.status, 'blocked'))),
    failed: inArray(runs.status, ['failed', 'expired']),
    stopped: eq(runs.status, 'canceled'),
    succeeded: and(eq(runs.status, 'completed'), not(missing ?? sql`false`)),
    partial: and(eq(runs.status, 'completed'), missing)
  } satisfies Record<RunDisplayState, SQL | undefined>
}

const stateFilter = (db: KitmanDb['Service'], input: RunListInput, now: Date) =>
  Effect.gen(function* () {
    if (input.states === undefined || input.states.length === 0) return undefined

    const workspaceTeams = yield* db
      .select({ id: teams.id })
      .from(teams)
      .where(eq(teams.organizationId, input.workspaceId))

    const online = yield* onlineRunnersOf(db, {
      workspaceId: input.workspaceId,
      teamIds: workspaceTeams.map(team => team.id),
      now
    })

    const facts = displayFacts(online, yield* TeamReader)

    return or(...input.states.map(state => facts[state]))
  })

const containing = (words: string) => `%${words.replace(/[\\%_]/g, character => `\\${character}`)}%`

// The title the Run's Kit version first declares for its Loop, as `runManifests` reads it.
const loopTitleMatches = (pattern: string) =>
  sql`coalesce((select declared_loop.value ->> 'title' from ${kitVersions} cross join lateral jsonb_array_elements(case when jsonb_typeof(${kitVersions.declarationsJson} -> 'loops') = 'array' then ${kitVersions.declarationsJson} -> 'loops' else '[]'::jsonb end) with ordinality as declared_loop(value, position) where ${kitVersions.id} = ${runs.kitVersionId} and declared_loop.value ->> 'id' = ${runs.loopId} order by declared_loop.position limit 1) ilike ${pattern}, false)`

const wordFilter = (db: KitmanDb['Service'], word: string, reader: TeamReaderValue | undefined) => {
  const pattern = containing(word)

  return or(
    ilike(runs.loopId, pattern),
    loopTitleMatches(pattern),
    exists(
      db
        .select({ id: tasks.id })
        .from(tasks)
        .where(
          and(
            eq(tasks.id, runs.taskId),
            readableTeam(tasks.teamId, reader),
            or(ilike(tasks.taskKey, pattern), ilike(tasks.title, pattern))
          )
        )
    )
  )
}

const searchFilter = (db: KitmanDb['Service'], search: string, reader: TeamReaderValue | undefined) => {
  const words = search.split(/\s+/).filter(word => word !== '')

  return words.length === 0 ? undefined : and(...words.map(word => wordFilter(db, word, reader)))
}

/** The Workspace's top-level Runs, newest first, each with its Loop, Task, display state and mini graph (ADR-0072). */
export const listRuns = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  input: RunListInput,
  now: Date
): Effect.Effect<RunList, Error> =>
  Effect.gen(function* () {
    const limit = input.limit ?? 25
    const after = input.cursor === undefined ? undefined : yield* decodeInstantCursor(input.cursor)
    const inState = yield* stateFilter(db, input, now)
    const reader = yield* TeamReader

    const rows = yield* db
      .select({ ...getTableColumns(runs), cursorAt: cursorInstantOf(runs.createdAt) })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, input.workspaceId),
          readableTeam(runs.teamId, reader),
          isNull(runs.parentRunId),
          input.loop === undefined ? undefined : eq(runs.loopId, input.loop),
          input.teamId === undefined ? undefined : eq(runs.teamId, input.teamId),
          input.taskId === undefined ? undefined : eq(runs.taskId, input.taskId),
          input.createdAfter === undefined ? undefined : gt(runs.createdAt, toDate(Date.parse(input.createdAfter))),
          input.requestedBy === undefined
            ? undefined
            : sql`${runs.triggerJson}->'metadata'->>'requestedByUserId' = ${input.requestedBy}`,
          after === undefined
            ? undefined
            : sql`(${runs.createdAt}, ${runs.id}) < (${after.createdAt}::timestamp, ${after.id})`,
          input.search === undefined ? undefined : searchFilter(db, input.search, reader),
          inState
        )
      )
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .limit(limit + 1)

    const page = rows.slice(0, limit).map(({ cursorAt, ...run }) => ({ cursorAt, run }))
    const shown = page.map(({ run }) => run)
    const taskIds = [...new Set(shown.flatMap(run => (run.taskId === null ? [] : [run.taskId])))]

    const { manifestOf, displayOf, graphOf, named } = yield* Effect.all(
      {
        manifestOf: runManifests(db, shown),
        displayOf: runDisplays(db, store, shown.map(runFromRow), now),
        graphOf: runGraphsOf(db, store, shown, now),
        named:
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
                )
      },
      { concurrency: 'unbounded' }
    )

    const taskOf = new Map(named.map(task => [task.id, task]))
    const last = page.at(-1)

    return {
      items: shown.map(row => {
        const run = runFromRow(row)
        const manifest = manifestOf(row)
        const task = row.taskId === null ? undefined : taskOf.get(row.taskId)

        return {
          run,
          loop: {
            id: row.loopId,
            title:
              RuntimeType.isJsonObject(manifest) && RuntimeType.isString(manifest.title) ? manifest.title : row.loopId
          },
          ...(task === undefined ? undefined : { task }),
          display: displayOf(run),
          miniGraph: runMiniGraph(graphOf(row.id)),
          steps: runStepStates(graphOf(row.id))
        }
      }),
      ...(rows.length > limit && last !== undefined
        ? { next: encodeInstantCursor({ cursorAt: last.cursorAt, id: last.run.id }) }
        : undefined)
    }
  })
