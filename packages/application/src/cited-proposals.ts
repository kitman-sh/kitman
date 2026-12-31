import { createId, safeFailureSummary, type AgentEvent } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import { citedProposals, missions, runs, stepAttempts, tasks, transcriptEntries } from '@kitman/db'
import { readableMission } from '@kitman/db/team-reader'
import { and, asc, desc, eq, gte, inArray, ne, notInArray, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb } from './db'
import { ApplicationError, ApplicationNotFoundError } from './errors'
import type { Transaction } from './program-journal'
import { unsettledStatuses } from './program-run/shared'
import { digestLimits, digestRuns } from './transcript-digest'

export type CitedSubject = { readonly kind: 'memory' | 'proposal'; readonly id: string }

export type TranscriptCitation = { readonly runId: string; readonly stepAttemptId: string; readonly sequence: number }

/** Whether the viewer may read what a Run's repositories hold: ForgeContentAccess, asked per Team. */
export type Readable = (scope: { readonly teamId?: string }) => Effect.Effect<boolean, Error>

const scopeOf = (teamId: string | null) => (teamId === null ? {} : { teamId })

/** The Teams (`null` for none) among `teamIds` that `readable` admits, asking once each. */
export const readableOf = (teamIds: readonly (string | null)[], readable: Readable) =>
  Effect.map(
    Effect.filter([...new Set(teamIds)], teamId => readable(scopeOf(teamId))),
    admitted => new Set(admitted)
  )

/** The cited proposals of a Workspace that cite a Run whose repositories `readable` refuses: shown nowhere. */
export const hiddenProposals = (
  db: Transaction,
  input: { readonly workspaceId: string; readonly readable: Readable }
) =>
  Effect.gen(function* () {
    // ponytail: every cited proposal of the Workspace; keep only open ones when this grows past a few thousand.
    const rows = yield* db
      .select({
        kind: citedProposals.subjectKind,
        id: citedProposals.subjectId,
        citations: citedProposals.citationsJson
      })
      .from(citedProposals)
      .where(eq(citedProposals.workspaceId, input.workspaceId))

    const admitted = yield* readableOf(
      rows.flatMap(row => row.citations.map(cited => cited.teamId)),
      input.readable
    )

    return rows
      .filter(row => row.citations.some(cited => !admitted.has(cited.teamId)))
      .map((row): CitedSubject => ({ kind: row.kind, id: row.id }))
  })

/** Which cited proposals a viewer may not see, for every read that lists or counts them. */
export class CitedProposalAccess extends Context.Service<
  CitedProposalAccess,
  {
    readonly hidden: (input: {
      readonly workspaceId: string
      readonly readable: Readable
    }) => Effect.Effect<readonly CitedSubject[], Error>
  }
>()('CitedProposalAccess') {}

export const CitedProposalAccessLive = Layer.effect(
  CitedProposalAccess,
  Effect.gen(function* () {
    const db = yield* KitmanDb

    return CitedProposalAccess.of({ hidden: input => hiddenProposals(db, input) })
  })
)

/** What a Run's Step already proposed, so a retried Step proposes once. */
export const proposedAt = (db: Transaction, input: { readonly runId: string; readonly step: string }) =>
  Effect.map(
    db
      .select({ kind: citedProposals.subjectKind, id: citedProposals.subjectId })
      .from(citedProposals)
      .where(and(eq(citedProposals.sourceRunId, input.runId), eq(citedProposals.step, input.step)))
      .limit(1),
    ([found]): CitedSubject | undefined => found
  )

/** Records the points a proposal cites with each cited Run's Team, in the transaction that makes it. */
export const recordCitations = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly runId: string
    readonly step: string
    readonly subject: CitedSubject
    readonly citations: readonly TranscriptCitation[]
  }
) =>
  Effect.gen(function* () {
    yield* tx.insert(citedProposals).values({
      id: createId(),
      workspaceId: input.workspaceId,
      sourceRunId: input.runId,
      step: input.step,
      subjectKind: input.subject.kind,
      subjectId: input.subject.id,
      citationsJson: yield* withTeams(tx, input),
      createdAt: yield* currentDate
    })
  })

/** Adds the points to what an earlier proposal cites, each once. */
export const addCitations = (
  tx: Transaction,
  input: {
    readonly workspaceId: string
    readonly subject: CitedSubject
    readonly citations: readonly TranscriptCitation[]
  }
) =>
  Effect.gen(function* () {
    const where = and(
      eq(citedProposals.subjectKind, input.subject.kind),
      eq(citedProposals.subjectId, input.subject.id)
    )

    const [row] = yield* tx.select({ citations: citedProposals.citationsJson }).from(citedProposals).where(where)

    if (row === undefined) return
    const point = (cited: TranscriptCitation) => `${cited.runId}/${cited.stepAttemptId}/${cited.sequence}`
    const known = new Set(row.citations.map(point))
    const added = (yield* withTeams(tx, input)).filter(cited => !known.has(point(cited)))

    if (added.length > 0)
      yield* tx
        .update(citedProposals)
        .set({ citationsJson: [...row.citations, ...added] })
        .where(where)
  })

/** Each point with its Run's Team; a Run outside the Workspace is refused. */
const withTeams = (
  tx: Transaction,
  input: { readonly workspaceId: string; readonly citations: readonly TranscriptCitation[] }
) =>
  Effect.gen(function* () {
    const cited = yield* tx
      .select({ id: runs.id, teamId: runs.teamId })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, input.workspaceId),
          inArray(
            runs.id,
            input.citations.map(citation => citation.runId)
          )
        )
      )

    const teamOf = new Map(cited.map(run => [run.id, run.teamId]))

    return yield* Effect.forEach(input.citations, citation => {
      const teamId = teamOf.get(citation.runId)

      return teamId === undefined
        ? Effect.fail(new ApplicationNotFoundError(`Run ${citation.runId} is not in this Workspace`))
        : Effect.succeed({ ...citation, teamId })
    })
  })

const runLimit = 50

/** The bytes of digest a read returns: the journal holds 262,144 for the whole result. */
const digestBudget = 160_000

const entryTextLimit = Math.max(digestLimits.toolResult, digestLimits.error, digestLimits.other)

/** An entry's text, whatever its kind, cut in the query so a long tool output is never read whole. */
const entryText = (limit: number) => {
  const event = transcriptEntries.eventJson

  return sql<string>`left(coalesce(${event} ->> 'text', ${event} ->> 'output', case ${event} ->> 'kind'
    when 'tool_call' then concat(${event} ->> 'name', ' ', (${event} -> 'arguments')::text)
    when 'file' then concat(${event} ->> 'change', ' ', ${event} ->> 'path')
    when 'lifecycle' then ${event} ->> 'state'
    when 'secret_refused' then concat(${event} ->> 'host', ': ', ${event} ->> 'reason')
    when 'command_out_of_memory' then concat('ran out of memory: ', ${event} ->> 'command')
    when 'network_host_refused' then concat('refused ', ${event} ->> 'host', ': ', ${event} ->> 'reason')
    when 'no_web_search' then concat('web search blocked at ', ${event} ->> 'level')
    when 'private_hosts_ignored' then concat('private hosts ignored by ', ${event} ->> 'sandbox')
    when 'open_network_ignored' then concat('open network ignored by ', ${event} ->> 'sandbox')
    when 'login_removed' then 'the Runner''s subscription login was removed'
    when 'login_only_providers_ignored' then concat('login-only providers left out for ', ${event} ->> 'harness')
    when 'terminal_opened' then concat('terminal opened (', ${event} ->> 'mode', ')')
    end, ''), ${limit})`
}

const entryError = sql<boolean>`(
  (${transcriptEntries.eventJson} ->> 'kind' = 'tool_result' and ${transcriptEntries.eventJson} ->> 'isError' = 'true')
  or ${transcriptEntries.eventJson} ->> 'kind' in ('secret_refused', 'command_out_of_memory', 'harness_error')
  or (${transcriptEntries.eventJson} ->> 'kind' = 'lifecycle' and ${transcriptEntries.eventJson} ->> 'state' = 'failed')
)`

/**
 * Each Run's top-level Run, walking parents up a generation per query. The walk stops below a Run of `readingLoopId`,
 * so what an earlier reading Run started counts as work of its own.
 */
const rootsOf = (
  db: Transaction,
  input: { readonly workspaceId: string; readonly readingLoopId: string },
  read: readonly { readonly id: string; readonly loopId: string; readonly parentRunId: string | null }[]
) =>
  Effect.gen(function* () {
    const parentOf = new Map(read.map(run => [run.id, run.parentRunId]))
    const reading = new Set<string>()

    const unknownOf = (found: readonly { readonly parentRunId: string | null }[]) => [
      ...new Set(
        found.flatMap(run => (run.parentRunId === null || parentOf.has(run.parentRunId) ? [] : [run.parentRunId]))
      )
    ]

    for (let unknown = unknownOf(read); unknown.length > 0;) {
      const found = yield* db
        .select({ id: runs.id, loopId: runs.loopId, parentRunId: runs.parentRunId })
        .from(runs)
        .where(and(eq(runs.workspaceId, input.workspaceId), inArray(runs.id, unknown)))

      for (const id of unknown) parentOf.set(id, null)

      for (const run of found) {
        const isReading = run.loopId === input.readingLoopId

        parentOf.set(run.id, isReading ? null : run.parentRunId)

        if (isReading) reading.add(run.id)
      }

      unknown = unknownOf(found.filter(run => !reading.has(run.id)))
    }

    const rootOf = (runId: string): string => {
      const parent = parentOf.get(runId)

      return parent === undefined || parent === null || reading.has(parent) ? runId : rootOf(parent)
    }

    return rootOf
  })

/** How many entries of a step attempt the read takes from its start, its end, its errors and spread across it. */
const attemptSample = { ends: 10, errors: 20, spread: 40 } as const

/**
 * A sample of a Run's Transcript entries per step attempt, from start to end, each text cut to `limit`: the first and
 * last entries, the first errors and entries spread evenly between, each with how many entries its attempt has.
 */
const entriesOf = (db: Transaction, runId: string, limit: number) => {
  const ranked = db
    .select({
      stepAttemptId: transcriptEntries.stepAttemptId,
      sequence: transcriptEntries.sequence,
      kind: sql<string>`${transcriptEntries.eventJson} ->> 'kind'`.as('kind'),
      text: entryText(limit).as('text'),
      error: entryError.as('error'),
      attemptCreatedAt: sql<Date>`${stepAttempts.createdAt}`.as('attempt_created_at'),
      position:
        sql<number>`row_number() over (partition by ${transcriptEntries.stepAttemptId} order by ${transcriptEntries.sequence})`.as(
          'position'
        ),
      positionOfKind:
        sql<number>`row_number() over (partition by ${transcriptEntries.stepAttemptId}, ${entryError} order by ${transcriptEntries.sequence})`.as(
          'position_of_kind'
        ),
      attemptEntries: sql<number>`count(*) over (partition by ${transcriptEntries.stepAttemptId})`
        .mapWith(Number)
        .as('attempt_entries')
    })
    .from(transcriptEntries)
    .innerJoin(stepAttempts, eq(stepAttempts.id, transcriptEntries.stepAttemptId))
    .where(eq(transcriptEntries.runId, runId))
    .as('ranked')

  return db
    .select({
      stepAttemptId: ranked.stepAttemptId,
      sequence: ranked.sequence,
      kind: ranked.kind,
      text: ranked.text,
      error: ranked.error,
      attemptEntries: ranked.attemptEntries
    })
    .from(ranked)
    .where(
      sql`${ranked.position} <= ${attemptSample.ends}
        or ${ranked.position} > ${ranked.attemptEntries} - ${attemptSample.ends}
        or (${ranked.error} and ${ranked.positionOfKind} <= ${attemptSample.errors})
        or ${ranked.position} % ceil(${ranked.attemptEntries}::numeric / ${attemptSample.spread})::int = 0`
    )
    .orderBy(asc(ranked.attemptCreatedAt), asc(ranked.stepAttemptId), asc(ranked.sequence))
}

/**
 * The Workspace's Runs that settled since `since`, other than Runs of the reading Loop, of `teamId` and of
 * `projectId`'s Tasks when given, whose repositories `readable` admits: each with its status and its top-level Run,
 * a failed one with its `failure`, one with a retried Step marked `retried`, and a digest of each step attempt from
 * start to end within a budget the journal fits, its tool output cut hard.
 */
export const settledRunTranscripts = (
  db: Transaction,
  input: {
    readonly workspaceId: string
    readonly runId: string
    readonly loopId: string
    readonly teamId?: string
    readonly projectId?: string
    readonly since: Date
    readonly readable: Readable
  }
) =>
  Effect.gen(function* () {
    // ponytail: the newest 50 settled Runs; page through them if a week holds more.
    const retried = sql<boolean>`exists (select 1 from ${stepAttempts} where ${stepAttempts.runId} = ${runs.id} and ${stepAttempts.attempt} > 1)`

    const settled = yield* db
      .select({
        id: runs.id,
        loopId: runs.loopId,
        teamId: runs.teamId,
        parentRunId: runs.parentRunId,
        status: sql<'completed' | 'failed' | 'canceled' | 'expired'>`${runs.status}`,
        failure: runs.failureSummary,
        retried
      })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, input.workspaceId),
          input.teamId === undefined ? undefined : eq(runs.teamId, input.teamId),
          input.projectId === undefined
            ? undefined
            : inArray(runs.taskId, db.select({ id: tasks.id }).from(tasks).where(eq(tasks.missionId, input.projectId))),
          notInArray(runs.status, [...unsettledStatuses]),
          ne(runs.id, input.runId),
          ne(runs.loopId, input.loopId),
          gte(runs.updatedAt, input.since)
        )
      )
      .orderBy(desc(runs.updatedAt))
      .limit(runLimit)

    const admitted = yield* readableOf(
      settled.map(run => run.teamId),
      input.readable
    )

    const readable = settled.filter(run => admitted.has(run.teamId))
    const rootOf = yield* rootsOf(db, { workspaceId: input.workspaceId, readingLoopId: input.loopId }, readable)

    const read = yield* Effect.forEach(readable, run =>
      Effect.map(entriesOf(db, run.id, entryTextLimit), entries => ({
        runId: run.id,
        loopId: run.loopId,
        rootRunId: rootOf(run.id),
        status: run.status,
        ...(run.teamId === null ? undefined : { teamId: run.teamId }),
        ...(run.status !== 'failed' || run.failure === null
          ? undefined
          : { failure: safeFailureSummary(run.failure).slice(0, 500) }),
        ...(run.retried ? { retried: true } : undefined),
        entries
      }))
    )

    return digestRuns(read, digestBudget, digestLimits)
  })

const entryLimit = 200

/** How many rows a query finds before its limit, on each row it returns. */
export const countBeforeLimit = sql<number>`count(*) over ()`.mapWith(Number)

const textLimit = 2_000

const newestEntryText = (event: AgentEvent) =>
  ('text' in event ? event.text : event.kind === 'tool_result' ? event.output : '').slice(0, textLimit)

/** A Run's newest Transcript entries, newest first, and how many it has; only for a reader its repositories admit. */
export const transcriptOf = (db: Transaction, runId: string) =>
  Effect.map(
    db
      .select({
        stepAttemptId: transcriptEntries.stepAttemptId,
        sequence: transcriptEntries.sequence,
        event: transcriptEntries.eventJson,
        total: countBeforeLimit
      })
      .from(transcriptEntries)
      .where(eq(transcriptEntries.runId, runId))
      .orderBy(desc(transcriptEntries.createdAt), desc(transcriptEntries.sequence))
      .limit(entryLimit),
    entries => ({
      total: entries[0]?.total ?? 0,
      entries: entries.map(entry => ({
        stepAttemptId: entry.stepAttemptId,
        sequence: entry.sequence,
        kind: entry.event.kind,
        text: newestEntryText(entry.event)
      }))
    })
  )

/** The person a Run acts for: who started it, or for a scheduled Run the creator of the Schedule version that fired. */
export const actsForOf = (run: { readonly triggerJson: (typeof runs.$inferSelect)['triggerJson'] }) => {
  const userId = run.triggerJson.metadata?.requestedByUserId

  return RuntimeType.isString(userId)
    ? Effect.succeed(userId)
    : Effect.fail(new ApplicationError('no_person', 'This Run acts for no person, so it reads and proposes nothing'))
}

/** The Workspace's Project `projectId`, refused as not found when it is private to people `person` is not among. */
export const readableMissionFor = (db: Transaction, workspaceId: string, projectId: string, person: string) =>
  Effect.gen(function* () {
    const [project] = yield* db
      .select({ id: missions.id, name: missions.name })
      .from(missions)
      .where(
        and(eq(missions.id, projectId), eq(missions.workspaceId, workspaceId), readableMission(missions.id, { person }))
      )
      .limit(1)

    return project ?? (yield* new ApplicationNotFoundError('Project not found'))
  })

/**
 * The settled Runs of the `days` before now, of `teamId` and of `projectId`'s Tasks when given, that `run` may
 * read, as the person it acts for; `projectId` or `fileIntoProjectId` that person cannot read is refused before any
 * Run is read.
 */
export const transcriptsForRun = (
  db: Transaction,
  input: {
    readonly run: Pick<typeof runs.$inferSelect, 'id' | 'workspaceId' | 'loopId' | 'triggerJson'>
    readonly days: number
    readonly teamId?: string
    readonly projectId?: string
    readonly fileIntoProjectId?: string
    readonly readableAs: (userId: string, workspaceId: string) => Readable
  }
) =>
  Effect.gen(function* () {
    const actsFor = yield* actsForOf(input.run)
    const now = yield* currentDate

    if (input.projectId !== undefined) yield* readableMissionFor(db, input.run.workspaceId, input.projectId, actsFor)

    if (input.fileIntoProjectId !== undefined)
      yield* readableMissionFor(db, input.run.workspaceId, input.fileIntoProjectId, actsFor)

    return yield* settledRunTranscripts(db, {
      workspaceId: input.run.workspaceId,
      runId: input.run.id,
      loopId: input.run.loopId,
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
      ...(input.projectId === undefined ? undefined : { projectId: input.projectId }),
      since: toDate(now.getTime() - input.days * 24 * 60 * 60_000),
      readable: input.readableAs(actsFor, input.run.workspaceId)
    })
  })
