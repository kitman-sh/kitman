import {
  currentStepTitle,
  releaseLoop,
  releaseSetLoop,
  releaseSucceededStatuses,
  releaseUnreleasedStatuses,
  runMiniGraph,
  runStepStates,
  type GraphlessRunList,
  type RunDisplayState,
  type RunList
} from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate } from '@kitman/core/time'
import { cursorInstantOf } from '@kitman/db/cursor-instant'
import { readableRun, readableRunAs, readableTeam, TeamReader, type TeamReaderValue } from '@kitman/db/team-reader'
import {
  kitVersions,
  teams,
  questions,
  runs,
  tasks,
  workUnits,
  runClaimWaits,
  runConversations,
  runEventWaits,
  runJournalClocks,
  stepAttempts
} from '@kitman/db'
import { alias, type AnyPgColumn } from 'drizzle-orm/pg-core'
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
import * as Effect from 'effect/Effect'
import type { KitmanDb } from './db'
import { decodeInstantCursor, encodeInstantCursor } from './instant-cursor'
import { runManifests } from './loop-catalog'
import type { ProgramRunStore } from './program-run.store'
import { runRequester } from './program-run/shared'
import { programClaimed } from './run-display-record'
import { runDisplays } from './run-displays'
import { onlineRunnersOf, type OnlineRunner } from './runner-fit'
import { runGraphsOf } from './run-graph'
import { missingParts } from './runs-below'
import { runFromRow } from './run.service'
import { unpausedRun } from './runner-eligibility'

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
  /** `false` leaves out each Run's mini graph and Step states, and reads no Run journal for them. */
  readonly graph?: boolean
}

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

/** A Runner holds a live lease on some of the Run's work. */
const leasedNow = (db: KitmanDb['Service'], runId: AnyPgColumn | SQL, now: Date) => {
  const unit = alias(workUnits, 'leased_unit')

  return exists(
    db
      .select({ id: unit.id })
      .from(unit)
      .where(and(eq(unit.runId, runId), eq(unit.status, 'active'), gt(unit.leaseExpiresAt, now)))
  )
}

/** The Run waits on a resource's turn, an event, a clock or a conversation: more than a Runner slot. */
const waitsBeyondSlot = (db: KitmanDb['Service'], runId: AnyPgColumn | SQL) =>
  or(
    exists(
      db
        .select({ runId: runClaimWaits.runId })
        .from(runClaimWaits)
        .where(and(eq(runClaimWaits.runId, runId), isNull(runClaimWaits.settledAt)))
    ),
    exists(
      db
        .select({ runId: runEventWaits.runId })
        .from(runEventWaits)
        .where(and(eq(runEventWaits.runId, runId), isNull(runEventWaits.settledAt)))
    ),
    exists(
      db
        .select({ runId: runJournalClocks.runId })
        .from(runJournalClocks)
        .where(and(eq(runJournalClocks.runId, runId), isNull(runJournalClocks.firedAt)))
    ),
    exists(
      db
        .select({ runId: runConversations.runId })
        .from(runConversations)
        .where(and(eq(runConversations.runId, runId), isNull(runConversations.settledAt)))
    )
  )

/** The Run has work that waits for a Runner slot, as `queuedWork` finds it. */
const queuedNow = (db: KitmanDb['Service'], runId: AnyPgColumn | SQL, now: Date) => {
  const unit = alias(workUnits, 'queued_unit')
  const attempt = alias(stepAttempts, 'queued_attempt')

  return and(
    unpausedRun(runId),
    exists(
      db
        .select({ id: unit.id })
        .from(unit)
        .where(
          and(
            eq(unit.runId, runId),
            eq(unit.status, 'active'),
            or(isNull(unit.leaseExpiresAt), sql`${unit.leaseExpiresAt} <= ${now}`),
            or(
              sql`${unit.kind} <> 'agent_step'`,
              exists(
                db
                  .select({ id: attempt.id })
                  .from(attempt)
                  .where(and(eq(attempt.id, unit.id), eq(attempt.status, 'waiting'), isNotNull(attempt.deferredName)))
              )
            )
          )
        )
    )
  )
}

/** An agent Step of the Run runs. */
const steppingNow = (db: KitmanDb['Service'], runId: AnyPgColumn | SQL) => {
  const attempt = alias(stepAttempts, 'running_attempt')

  return exists(
    db
      .select({ id: attempt.id })
      .from(attempt)
      .where(and(eq(attempt.runId, runId), eq(attempt.status, 'running'), isNotNull(attempt.deferredName)))
  )
}

/**
 * The Run waits on Child Runs, and neither it nor any running Run below it that the reader may read waits for more than
 * a Runner slot, as `slotWaitsOf` in run-displays.ts and `runDisplay` read it.
 */
const waitsOnQueuedChildren = (db: KitmanDb['Service'], reader: TeamReaderValue | undefined, now: Date) => {
  const runningChild = (name: string, parent: SQL) =>
    sql`${sql.raw(name)}.parent_run_id = ${parent} and ${sql.raw(name)}.status = 'running' and ${readableRunAs(name, reader) ?? sql`true`}`

  const hasRunningChild = (parent: SQL) =>
    sql`exists (select 1 from ${runs} as waited_child where ${runningChild('waited_child', parent)})`

  const inTree = sql`slot_tree.id`

  const moves = or(
    leasedNow(db, inTree, now),
    steppingNow(db, inTree),
    waitsBeyondSlot(db, inTree),
    and(not(hasRunningChild(inTree)), not(queuedNow(db, inTree, now) ?? sql`false`))
  )

  return and(
    eq(runs.status, 'running'),
    hasRunningChild(sql`${runs.id}`),
    sql`not exists (with recursive slot_tree(id) as (select ${runs.id} union all select tree_child.id from ${runs} as tree_child join slot_tree on ${runningChild('tree_child', inTree)}) select 1 from slot_tree where ${moves})`
  )
}

/** The facts `runDisplay` reads, as conditions on a `runs` row. */
const displayFacts = (
  db: KitmanDb['Service'],
  online: readonly OnlineRunner[],
  reader: TeamReaderValue | undefined,
  now: Date
) => {
  const unsettled = inArray(runs.status, ['pending', 'running', 'blocked'])

  const asked = sql`exists (select 1 from ${questions} where ${questions.runId} = ${runs.id} and ${questions.status} = 'open' and ${questions.networkHost} is null)`

  const readableBelow = (child: string) => readableRunAs(child, reader) ?? sql`true`

  // An unsettled Run below the reader may read, reached through such Runs, has an open Question that holds it, as `questionsBelow` reads and `holdsRun` tells.
  const askedBelow = sql`exists (with recursive below as (select child_runs.id from ${runs} as child_runs where child_runs.parent_run_id = ${runs.id} and child_runs.status in ('pending', 'running', 'blocked') and ${readableBelow('child_runs')} union all select deeper_runs.id from ${runs} as deeper_runs join below on deeper_runs.parent_run_id = below.id where deeper_runs.status in ('pending', 'running', 'blocked') and ${readableBelow('deeper_runs')}) select 1 from below join ${questions} on ${questions.runId} = below.id where ${questions.status} = 'open' and ${questions.networkHost} is null)`

  const waitsOnPerson = or(asked, askedBelow)

  const runnerOnline = sql`coalesce(${or(sql`false`, ...online.map(servedBy))}, false)`

  const missing = missingParts(reader)

  // `releaseShortfall` in release-outcome.ts reads the same.
  const releaseStatus = sql`case when jsonb_typeof(${runs.outputJson} -> 'status') = 'string' then ${runs.outputJson} ->> 'status' end`

  const tagged = sql`(coalesce(jsonb_typeof(${runs.outputJson} -> 'tag') = 'string', false) or exists (select 1 from jsonb_array_elements(case when jsonb_typeof(${runs.outputJson} -> 'repositories') = 'array' then ${runs.outputJson} -> 'repositories' else '[]'::jsonb end) as repository where jsonb_typeof(repository -> 'tag') = 'string'))`

  const releaseRun = and(
    eq(runs.status, 'completed'),
    or(sql`coalesce(${eq(runs.role, 'release')}, false)`, inArray(runs.loopId, [releaseLoop, releaseSetLoop]))
  )

  const unreleased = sql`coalesce(${inArray(releaseStatus, [...releaseUnreleasedStatuses])}, false)`

  const published = sql`(coalesce(${inArray(releaseStatus, [...releaseSucceededStatuses])}, false) and ${tagged})`

  const releaseFailed = and(releaseRun, not(unreleased), not(published))

  const releaseUnreleased = and(releaseRun, unreleased)

  const paused = and(unsettled, isNotNull(runs.pausedAt))

  const unpaused = and(unsettled, isNull(runs.pausedAt))

  const going = and(unpaused, not(waitsOnPerson ?? sql`false`), runnerOnline)

  const inQueueBelow = waitsOnQueuedChildren(db, reader, now) ?? sql`false`

  return {
    paused,
    needs_you: and(unpaused, waitsOnPerson),
    blocked: and(unpaused, not(waitsOnPerson ?? sql`false`), not(runnerOnline)),
    queued: and(
      going,
      or(eq(runs.status, 'pending'), and(eq(runs.status, 'running'), or(not(programClaimed), inQueueBelow)))
    ),
    running: and(
      going,
      or(and(eq(runs.status, 'running'), programClaimed, not(inQueueBelow)), eq(runs.status, 'blocked'))
    ),
    failed: or(inArray(runs.status, ['failed', 'expired']), releaseFailed),
    stopped: eq(runs.status, 'canceled'),
    succeeded: and(
      eq(runs.status, 'completed'),
      not(releaseFailed ?? sql`false`),
      not(releaseUnreleased ?? sql`false`),
      not(missing)
    ),
    partial: and(eq(runs.status, 'completed'), not(releaseFailed ?? sql`false`), or(releaseUnreleased, missing))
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

    const facts = displayFacts(db, online, yield* TeamReader, now)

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

/**
 * The Workspace's top-level Runs, newest first, each with its Loop, Task, display state and, unless `graph` is false,
 * mini graph, Step states and the title of the Step it is in (ADR-0072, ADR-0118).
 */
export const listRuns = (
  db: KitmanDb['Service'],
  store: ProgramRunStore['Service'],
  input: RunListInput,
  now: Date
): Effect.Effect<RunList | GraphlessRunList, Error> =>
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
          readableRun(reader),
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

    const { manifestOf, shownOf, graphOf, named } = yield* Effect.all(
      {
        manifestOf: runManifests(db, shown),
        shownOf: runDisplays(db, store, shown.map(runFromRow), now),
        graphOf: input.graph === false ? Effect.undefined : runGraphsOf(db, store, shown, now),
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

    const items = shown.map(row => {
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
        ...shownOf(run)
      }
    })

    const next =
      rows.length > limit && last !== undefined
        ? { next: encodeInstantCursor({ cursorAt: last.cursorAt, id: last.run.id }) }
        : undefined

    if (graphOf === undefined) return { items, ...next }

    return {
      items: items.map(item => {
        const graph = graphOf(item.run.id)
        const stepTitle = currentStepTitle(item.run.status, graph.steps ?? [])

        return {
          ...item,
          miniGraph: runMiniGraph(graph),
          steps: runStepStates(graph),
          ...(stepTitle === undefined ? undefined : { stepTitle })
        }
      }),
      ...next
    }
  })
