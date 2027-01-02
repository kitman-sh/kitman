import { createId, ReadProjectCapability, safeFailureSummary } from '@kitman/core'
import {
  changeRequestObservations,
  changeRequestReviews,
  changeRequests,
  changeRequestTasks,
  proposalRevisions,
  proposals,
  runArtifacts,
  runs,
  stepAttempts,
  taskThreadEntries,
  tasks,
  transcriptEntries
} from '@kitman/db'
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationNotFoundError } from '../errors'
import {
  actsForOf,
  addCitations,
  hiddenProposals,
  readableOf,
  transcriptsForRun,
  proposedAt,
  recordCitations,
  type CitedSubject,
  type Readable,
  type TranscriptCitation
} from '../cited-proposals'
import { missionActivityForRun } from '../mission-activity'
import { postRunNote, transcriptsArtifactKind } from './artifacts'
import { lostEnvironment } from './lost-runners'
import { anyPmRunOfIn } from './missions'
import { requireMissionPm } from './park-task'
import type { Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireGranted, rootRunOf, unsettledStatuses } from './shared'

const requestNetworkHostToolPattern = /(?:^|__|_)request_network_host$/u

const envLostTokenPattern = /(?:^|[^a-z0-9_])environment_lost(?:$|[^a-z0-9_])/iu

const envLostPrefixPattern = /^environment_lost(?:\s|:|$)/iu

export const isRequestNetworkHostToolName = (name: string | null | undefined): boolean =>
  name !== null && name !== undefined && requestNetworkHostToolPattern.test(name)

export const isStructuredEnvironmentLostEvent = (event: {
  readonly kind?: string | null
  readonly type?: string | null
  readonly failureReason?: string | null
  readonly code?: string | null
  readonly reason?: string | null
  readonly text?: string | null
}): boolean => {
  if (event.failureReason?.trim().toLowerCase() === 'environment_lost') return true

  if (event.code?.trim().toLowerCase() === 'environment_lost') return true

  const isErrorEvent = event.kind === 'error' || event.kind === 'harness_error' || event.type === 'error'

  if (!isErrorEvent) return false

  if (event.reason !== null && event.reason !== undefined && envLostPrefixPattern.test(event.reason.trim())) return true

  return event.text !== null && event.text !== undefined && envLostTokenPattern.test(event.text)
}

export const isEnvironmentLostFailureSummary = (summary: string): boolean => {
  const trimmed = summary.trim()

  return trimmed !== '' && (envLostPrefixPattern.test(trimmed) || trimmed.includes(lostEnvironment))
}

export interface RunTelemetryEntry {
  readonly runId: string
  readonly status?: 'completed' | 'failed' | 'canceled' | 'expired'
  readonly failure?: string
  readonly durationMs: number
  readonly tokens: number
  readonly tokensReported: boolean
  readonly networkHostRefused: readonly string[]
  readonly networkHostsRequested: readonly string[]
  readonly environmentsLost: number
}

export interface ComparisonTaskEntry {
  readonly taskId: string
  readonly taskKey?: string
  readonly title: string
  readonly description?: string
  readonly acceptanceCriteria?: readonly string[]
  readonly repoBindingId: string
  readonly baseRevision: string
  readonly mergedChangeRequestId: string
  readonly reviewPassed: boolean
  readonly completedAt?: string
}

export interface TranscriptReadsStore {
  /**
   * Reads real duration, token totals (from `step_attempts`), refused/requested network hosts and lost Environments
   * directly for the named `runIds` and their descendant Runs, with no Workspace-wide 50-Run cap or digest truncation.
   */
  readonly readRunTelemetry: (
    lease: ProgramLease,
    request: { readonly runIds: readonly string[] },
    readableAs: (userId: string, workspaceId: string) => Readable
  ) => Effect.Effect<{ readonly runs: readonly RunTelemetryEntry[] }, Error>
  /**
   * Selects newest finished Tasks with a non-reverted merged ChangeRequest, an approved Review, and a known base
   * revision, readable by the person the Run acts for, spread round-robin across repositories.
   */
  readonly selectComparisonTasks: (
    lease: ProgramLease,
    request: { readonly count: number },
    readableAs: (userId: string, workspaceId: string) => Readable
  ) => Effect.Effect<{ readonly tasks: readonly ComparisonTaskEntry[] }, Error>
  /**
   * Checks the lease and `read_transcripts`, and reads the Workspace's Runs that settled in the last `days`, of
   * `teamId` and of `projectId`'s Tasks when given, as the person the Run acts for may read them: a bounded digest
   * of each, kept as an artifact of the Step, and the open findings of earlier Runs by key, of `teamId` when given.
   */
  readonly readTranscripts: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly days: number
      readonly teamId?: string
      readonly projectId?: string
      readonly fileIntoProjectId?: string
    },
    readableAs: (userId: string, workspaceId: string) => Readable
  ) => Effect.Effect<
    {
      readonly runs: Effect.Success<ReturnType<typeof transcriptsForRun>>
      readonly artifactId: string
      readonly findings: readonly Finding[]
    },
    Error
  >
  /**
   * Checks the lease and `propose`. `make` creates the Memory or Proposal as the person the Run acts for, calling `cite`
   * in the transaction that inserts it. A Step proposes once. A Task proposal with a `key` that an earlier proposal still
   * waiting for a decision has is cited on that proposal instead, and one whose Task is open comments the new Runs on
   * that Task; either is returned `matched`. Only a proposal and Task the person the Run acts for may read match, of
   * `teamId`, else of the Run's Team, when either is given.
   */
  readonly propose: (
    lease: ProgramLease,
    request: {
      readonly step: string
      readonly citations: readonly TranscriptCitation[]
      readonly key?: string
      readonly teamId?: string
    },
    make: (
      run: {
        readonly id: string
        readonly workspaceId: string
        readonly teamId?: string
        readonly actsFor: string
      },
      cite: (tx: Transaction, subject: CitedSubject) => Effect.Effect<void, Error>
    ) => Effect.Effect<CitedSubject, Error>,
    readableAs: (userId: string, workspaceId: string) => Readable
  ) => Effect.Effect<
    CitedSubject & {
      readonly matched?: true
      /** The open Task it matched, and whether a Run is working on it now. */
      readonly task?: { readonly id: string; readonly active: boolean }
    },
    Error
  >
  /** Checks the lease and `read_mission`, and reads the Mission's activity since its latest Update, as the person the Run acts for. */
  readonly readMission: (
    lease: ProgramLease,
    request: { readonly projectId: string },
    readableAs: (userId: string, workspaceId: string) => Readable
  ) => Effect.Effect<Effect.Success<ReturnType<typeof missionActivityForRun>>, Error>
  /**
   * Checks the lease and `draft_update`; `make` drafts the Update, under the key given it, for the person the Run acts for.
   * A `draftKey` keys it across the PM Runs of the Mission, and is refused with not_the_pm from any but the Mission's PM
   * Run or pm-mission Child Run; left out, the Run and the Step key it.
   */
  readonly draftUpdate: <A>(
    lease: ProgramLease,
    request: { readonly missionId: string; readonly step: string; readonly draftKey?: string },
    make: (run: {
      readonly id: string
      readonly workspaceId: string
      readonly loopId: string
      readonly actsFor: string
      readonly draftKey: string
    }) => Effect.Effect<A, Error>
  ) => Effect.Effect<A, Error>
  /** Checks the lease and `record_measure`; `make` records the value for the person the Run acts for. */
  readonly recordMeasure: <A>(
    lease: ProgramLease,
    make: (run: {
      readonly id: string
      readonly workspaceId: string
      readonly actsFor: string
    }) => Effect.Effect<A, Error>
  ) => Effect.Effect<A, Error>
}

/** An open finding of an earlier Run: a waiting proposal or an open Task filed under a key. */
export type Finding = {
  readonly key: string
  readonly title: string
  readonly taskId?: string
  readonly taskKey?: string
}

const findingLimit = 100

const findingKey = sql<string>`${proposalRevisions.payloadJson} -> 'task' ->> 'finding_key'`

/** The Team a waiting Task proposal names for its Task; the proposal row has none. */
const proposedTeamId = sql<string | null>`${proposalRevisions.payloadJson} -> 'task' ->> 'teamId'`

/**
 * The Workspace's Task proposals filed under `key`, or under any key, of `teamId` when given, newest first, that wait
 * for a decision or filed a Task still open, which the person `readable` reads for may see.
 */
const openFindings = (
  db: Transaction,
  input: {
    readonly workspaceId: string
    readonly key?: string
    readonly teamId?: string
    readonly readable: Readable
    readonly limit: number
  }
) =>
  Effect.gen(function* () {
    const candidates = yield* db
      .select({
        id: proposals.id,
        key: findingKey,
        title: proposals.title,
        proposalTeamId: proposals.teamId,
        proposedTeamId,
        taskId: tasks.id,
        taskKey: tasks.taskKey,
        teamId: tasks.teamId
      })
      .from(proposals)
      .innerJoin(proposalRevisions, eq(proposalRevisions.proposalId, proposals.id))
      .leftJoin(
        tasks,
        and(eq(tasks.id, proposals.taskId), notInArray(tasks.stateCategory, ['completed', 'canceled', 'duplicate']))
      )
      .where(
        and(
          eq(proposals.workspaceId, input.workspaceId),
          eq(proposals.targetType, 'task'),
          input.key === undefined ? sql`${findingKey} is not null` : sql`${findingKey} = ${input.key}`,
          input.teamId === undefined
            ? undefined
            : sql`coalesce(${tasks.teamId}, ${proposals.teamId}, ${proposedTeamId}) = ${input.teamId}`,
          sql`(${proposals.status} in ('proposed', 'in_review') or ${tasks.id} is not null)`
        )
      )
      .orderBy(desc(proposals.createdAt))
      .limit(input.limit)

    // A private Team's proposal or Task is not the Run's to cite or note on, whoever's key it has.
    const admitted = yield* readableOf(
      candidates.flatMap(candidate => [candidate.proposalTeamId, candidate.proposedTeamId, candidate.teamId]),
      input.readable
    )

    // Nor is one that cites a Run the person may not read, as every read of cited proposals hides it.
    const hidden = new Set(
      (yield* hiddenProposals(db, { workspaceId: input.workspaceId, readable: input.readable })).flatMap(subject =>
        subject.kind === 'proposal' ? [subject.id] : []
      )
    )

    return candidates.filter(
      candidate =>
        !hidden.has(candidate.id) &&
        admitted.has(candidate.proposalTeamId) &&
        admitted.has(candidate.proposedTeamId) &&
        (candidate.taskId === null || admitted.has(candidate.teamId))
    )
  })

/** Whether a Run that has not settled works on the Task. */
const taskActive = (db: Transaction, taskId: string) =>
  Effect.map(
    db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.taskId, taskId), inArray(runs.status, [...unsettledStatuses])))
      .limit(1),
    found => found.length > 0
  )

/** One line per Run read, for the artifact's text; its data holds the digest. */
const readOverview = (read: Effect.Success<ReturnType<typeof transcriptsForRun>>) =>
  read
    .map(
      run =>
        `- ${run.runId} (${run.loopId}, ${run.status}${run.rootRunId === run.runId ? '' : `, part of ${run.rootRunId}`}): ${run.entries.length} entries${run.omitted === undefined ? '' : ` of ${run.entries.length + run.omitted}`}${run.failure === undefined ? '' : `; ${run.failure}`}`
    )
    .join('\n')

export const transcriptReadsStore = ({ db, redactorFor }: StoreContext): TranscriptReadsStore => ({
  readTranscripts: (lease, request, readableAs) =>
    Effect.gen(function* () {
      const run = yield* db.transaction(tx => requireGranted(tx, lease, 'read_transcripts'))

      const read = yield* transcriptsForRun(db, {
        run,
        days: request.days,
        ...(request.teamId === undefined ? undefined : { teamId: request.teamId }),
        ...(request.projectId === undefined ? undefined : { projectId: request.projectId }),
        ...(request.fileIntoProjectId === undefined ? undefined : { fileIntoProjectId: request.fileIntoProjectId }),
        readableAs
      })

      const redact = yield* redactorFor(run.id)

      const artifactId = yield* db.transaction(tx =>
        Effect.gen(function* () {
          yield* tx
            .insert(runArtifacts)
            .values({
              id: createId(),
              workspaceId: run.workspaceId,
              teamId: run.teamId,
              taskId: run.taskId,
              runId: run.id,
              rootRunId: yield* rootRunOf(tx, run),
              step: request.step,
              kind: transcriptsArtifactKind,
              title: `Transcripts of ${read.length} ${read.length === 1 ? 'Run' : 'Runs'} from the last ${request.days} days`,
              text: redact(readOverview(read)),
              dataJson: redact({ runs: read }),
              fileIds: []
            })
            .onConflictDoNothing()

          const [stored] = yield* tx
            .select({ id: runArtifacts.id })
            .from(runArtifacts)
            .where(and(eq(runArtifacts.runId, run.id), eq(runArtifacts.step, request.step)))
            .limit(1)

          if (stored === undefined) return yield* new ApplicationNotFoundError('Artifact not found')

          return stored.id
        })
      )

      const open = yield* openFindings(db, {
        workspaceId: run.workspaceId,
        ...(request.teamId === undefined ? undefined : { teamId: request.teamId }),
        readable: readableAs(yield* actsForOf(run), run.workspaceId),
        limit: findingLimit
      })

      const findings = open
        .filter((found, index) => open.findIndex(other => other.key === found.key) === index)
        .map((found): Finding => ({
          key: found.key,
          title: found.title.slice(0, 200),
          ...(found.taskId === null ? undefined : { taskId: found.taskId }),
          ...(found.taskKey === null ? undefined : { taskKey: found.taskKey })
        }))

      return { runs: read, artifactId, findings }
    }),
  propose: (lease, request, make, readableAs) =>
    Effect.gen(function* () {
      const run = yield* db.transaction(tx => requireGranted(tx, lease, 'propose'))
      const earlier = yield* proposedAt(db, { runId: run.id, step: request.step })

      if (earlier !== undefined) return earlier

      const cite = (tx: Transaction, subject: CitedSubject) =>
        recordCitations(tx, {
          workspaceId: run.workspaceId,
          runId: run.id,
          step: request.step,
          subject,
          citations: request.citations
        })

      if (request.key !== undefined) {
        const key = request.key
        const readable = readableAs(yield* actsForOf(run), run.workspaceId)

        const teamId = request.teamId ?? run.teamId ?? undefined

        const [found] = yield* openFindings(db, {
          workspaceId: run.workspaceId,
          key,
          ...(teamId === undefined ? undefined : { teamId }),
          readable,
          limit: 20
        })

        const matched =
          found === undefined
            ? undefined
            : yield* db.transaction(tx =>
                Effect.gen(function* () {
                  const subject = { kind: 'proposal', id: found.id } as const

                  yield* addCitations(tx, { workspaceId: run.workspaceId, subject, citations: request.citations })

                  const [noted] =
                    found.taskId === null
                      ? []
                      : yield* tx
                          .select({ id: taskThreadEntries.id })
                          .from(taskThreadEntries)
                          .where(
                            and(
                              eq(taskThreadEntries.taskId, found.taskId),
                              sql`${taskThreadEntries.metadataJson} ->> 'runId' = ${run.id}`,
                              sql`${taskThreadEntries.metadataJson} ->> 'step' = ${request.step}`
                            )
                          )
                          .limit(1)

                  if (found.taskId !== null && found.teamId !== null && noted === undefined) {
                    const runIds = [...new Set(request.citations.map(cited => cited.runId))]

                    yield* postRunNote(tx, {
                      run,
                      task: { id: found.taskId, teamId: found.teamId },
                      content: `Seen again (${key}) in ${runIds.length === 1 ? 'Run' : 'Runs'} ${runIds.join(', ')}.`,
                      metadata: { runId: run.id, step: request.step }
                    })
                  }

                  return subject
                })
              )

        if (matched !== undefined)
          return {
            ...matched,
            matched: true as const,
            ...(found === undefined || found.taskId === null
              ? undefined
              : { task: { id: found.taskId, active: yield* taskActive(db, found.taskId) } })
          }
      }

      return yield* make(
        {
          id: run.id,
          workspaceId: run.workspaceId,
          ...(run.teamId === null ? undefined : { teamId: run.teamId }),
          actsFor: yield* actsForOf(run)
        },
        cite
      )
    }),
  readMission: (lease, request, readableAs) =>
    Effect.gen(function* () {
      const { run, pm } = yield* db.transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(tx, lease, ReadProjectCapability.literal)

          return { run, pm: yield* anyPmRunOfIn(tx, run.workspaceId, request.projectId, [run.id]) }
        })
      )

      return yield* missionActivityForRun(db, { run, projectId: request.projectId, readableAs, sharedOnly: pm })
    }),
  draftUpdate: (lease, { missionId, step, draftKey }, make) =>
    Effect.gen(function* () {
      const run = yield* db.transaction(tx =>
        Effect.tap(requireGranted(tx, lease, 'draft_update'), ({ id }) =>
          draftKey === undefined ? Effect.void : requireMissionPm(tx, id, missionId, 'keys its Updates by an Event')
        )
      )

      return yield* make({
        id: run.id,
        workspaceId: run.workspaceId,
        loopId: run.loopId,
        actsFor: yield* actsForOf(run),
        draftKey: draftKey === undefined ? `run:${run.id}:${step}` : `pm:${draftKey}`
      })
    }),
  recordMeasure: (lease, make) =>
    Effect.gen(function* () {
      const run = yield* db.transaction(tx => requireGranted(tx, lease, 'record_measure'))

      return yield* make({ id: run.id, workspaceId: run.workspaceId, actsFor: yield* actsForOf(run) })
    }),
  readRunTelemetry: (lease, request, readableAs) =>
    Effect.gen(function* () {
      const caller = yield* db.transaction(tx => requireGranted(tx, lease, 'read_transcripts'))
      const requestedIds = [...new Set(request.runIds.filter(id => id.trim() !== ''))]

      if (requestedIds.length === 0) return { runs: [] }

      const rootRows = yield* db
        .select({
          id: runs.id,
          teamId: runs.teamId,
          status: runs.status,
          failure: runs.failureSummary,
          startedAt: runs.startedAt,
          completedAt: runs.completedAt,
          updatedAt: runs.updatedAt
        })
        .from(runs)
        .where(and(eq(runs.workspaceId, caller.workspaceId), inArray(runs.id, requestedIds)))

      const readable = readableAs(yield* actsForOf(caller), caller.workspaceId)

      const admittedTeams = yield* readableOf(
        rootRows.map(row => row.teamId),
        readable
      )

      const allowedRoots = rootRows.filter(row => admittedTeams.has(row.teamId))

      if (allowedRoots.length === 0) return { runs: [] }

      // Walk descendant Runs per requested root so Build + Review/Fix/Land telemetry rolls up cleanly.
      const teamAllowed = new Map<string | null, boolean>()

      for (const row of rootRows) teamAllowed.set(row.teamId, admittedTeams.has(row.teamId))

      const rootOf = new Map<string, string>()
      let frontier = allowedRoots.map(row => row.id)

      for (const rootId of frontier) rootOf.set(rootId, rootId)

      while (frontier.length > 0) {
        const children = yield* db
          .select({ id: runs.id, parentRunId: runs.parentRunId, teamId: runs.teamId })
          .from(runs)
          .where(and(eq(runs.workspaceId, caller.workspaceId), inArray(runs.parentRunId, frontier)))

        const uncheckedTeams = children.map(child => child.teamId).filter(teamId => !teamAllowed.has(teamId))

        if (uncheckedTeams.length > 0) {
          const admittedChildren = yield* readableOf(uncheckedTeams, readable)

          for (const teamId of uncheckedTeams) teamAllowed.set(teamId, admittedChildren.has(teamId))
        }

        const next: string[] = []

        for (const child of children) {
          if (child.parentRunId === null || rootOf.has(child.id) || teamAllowed.get(child.teamId) !== true) continue
          const rootId = rootOf.get(child.parentRunId)

          if (rootId === undefined) continue
          rootOf.set(child.id, rootId)
          next.push(child.id)
        }

        frontier = next
      }

      const allRunIds = [...rootOf.keys()]

      const allRunRows = yield* db
        .select({ id: runs.id, failure: runs.failureSummary })
        .from(runs)
        .where(and(eq(runs.workspaceId, caller.workspaceId), inArray(runs.id, allRunIds)))

      const tokenRows = yield* db
        .select({
          runId: stepAttempts.runId,
          tokensReported: sql<boolean>`coalesce(bool_or(${stepAttempts.tokensReported} IS TRUE), false)`,
          tokens: sql<string>`coalesce(sum(coalesce(${stepAttempts.inputTokens}, 0) + coalesce(${stepAttempts.outputTokens}, 0)) FILTER (WHERE ${stepAttempts.tokensReported} IS TRUE), 0)::text`,
          attemptDurationMs: sql<string>`coalesce(sum(greatest(0, extract(epoch from (coalesce(${stepAttempts.completedAt}, ${stepAttempts.updatedAt}) - ${stepAttempts.startedAt})) * 1000)) FILTER (WHERE ${stepAttempts.startedAt} IS NOT NULL), 0)::bigint::text`
        })
        .from(stepAttempts)
        .where(and(eq(stepAttempts.workspaceId, caller.workspaceId), inArray(stepAttempts.runId, allRunIds)))
        .groupBy(stepAttempts.runId)

      const structuredEnvLostSql = sql<boolean>`(
        lower(coalesce(${transcriptEntries.eventJson} ->> 'failureReason', '')) = 'environment_lost'
        or lower(coalesce(${transcriptEntries.eventJson} ->> 'code', '')) = 'environment_lost'
        or (
          (
            ${transcriptEntries.eventJson} ->> 'kind' in ('error', 'harness_error')
            or ${transcriptEntries.eventJson} ->> 'type' = 'error'
          )
          and (
            coalesce(${transcriptEntries.eventJson} ->> 'reason', '') ~* '^environment_lost([[:space:]]|:|$)'
            or coalesce(${transcriptEntries.eventJson} ->> 'text', '') ~* '(^|[^a-z0-9_])environment_lost($|[^a-z0-9_])'
          )
        )
      )`

      const entryRows = yield* db
        .select({
          runId: transcriptEntries.runId,
          stepAttemptId: transcriptEntries.stepAttemptId,
          kind: sql<string>`coalesce(${transcriptEntries.eventJson} ->> 'kind', '')`,
          eventType: sql<string>`coalesce(${transcriptEntries.eventJson} ->> 'type', '')`,
          toolName: sql<string | null>`${transcriptEntries.eventJson} ->> 'name'`,
          host: sql<string | null>`${transcriptEntries.eventJson} ->> 'host'`,
          requestedHost: sql<string | null>`${transcriptEntries.eventJson} -> 'arguments' ->> 'host'`,
          failureReason: sql<string | null>`${transcriptEntries.eventJson} ->> 'failureReason'`,
          code: sql<string | null>`${transcriptEntries.eventJson} ->> 'code'`,
          errorReason: sql<string | null>`${transcriptEntries.eventJson} ->> 'reason'`,
          errorText: sql<string | null>`${transcriptEntries.eventJson} ->> 'text'`
        })
        .from(transcriptEntries)
        .where(
          and(
            eq(transcriptEntries.workspaceId, caller.workspaceId),
            inArray(transcriptEntries.runId, allRunIds),
            sql`(
              ${transcriptEntries.eventJson} ->> 'kind' = 'network_host_refused'
              or (
                ${transcriptEntries.eventJson} ->> 'kind' = 'tool_call'
                and coalesce(${transcriptEntries.eventJson} ->> 'name', '') ~ '(^|__|_)request_network_host$'
              )
              or ${structuredEnvLostSql}
            )`
          )
        )

      const buckets = new Map<
        string,
        {
          tokens: number
          tokensReported: boolean
          attemptDurationMs: number
          refused: Set<string>
          requested: Set<string>
          lostKeys: Set<string>
          lostRunIds: Set<string>
        }
      >()

      const bucketOf = (rootId: string) => {
        const existing = buckets.get(rootId)

        if (existing !== undefined) return existing

        const created = {
          tokens: 0,
          tokensReported: false,
          attemptDurationMs: 0,
          refused: new Set<string>(),
          requested: new Set<string>(),
          lostKeys: new Set<string>(),
          lostRunIds: new Set<string>()
        }

        buckets.set(rootId, created)

        return created
      }

      for (const row of tokenRows) {
        const rootId = rootOf.get(row.runId)

        if (rootId === undefined) continue
        const bucket = bucketOf(rootId)

        if (row.tokensReported) bucket.tokensReported = true
        bucket.tokens += Number.parseInt(row.tokens, 10) || 0
        bucket.attemptDurationMs += Number.parseInt(row.attemptDurationMs, 10) || 0
      }

      for (const row of entryRows) {
        const rootId = rootOf.get(row.runId)

        if (rootId === undefined) continue
        const bucket = bucketOf(rootId)

        if (row.kind === 'network_host_refused' && row.host !== null && row.host.trim() !== '')
          bucket.refused.add(row.host.trim())

        if (
          row.kind === 'tool_call' &&
          isRequestNetworkHostToolName(row.toolName) &&
          row.requestedHost !== null &&
          row.requestedHost.trim() !== ''
        )
          bucket.requested.add(row.requestedHost.trim())

        if (
          isStructuredEnvironmentLostEvent({
            kind: row.kind,
            type: row.eventType,
            failureReason: row.failureReason,
            code: row.code,
            reason: row.errorReason,
            text: row.errorText
          })
        ) {
          bucket.lostRunIds.add(row.runId)
          bucket.lostKeys.add(row.stepAttemptId ? `attempt:${row.stepAttemptId}` : `run:${row.runId}`)
        }
      }

      for (const row of allRunRows) {
        const rootId = rootOf.get(row.id)

        if (rootId === undefined || row.failure === null) continue
        const bucket = bucketOf(rootId)

        if (!bucket.lostRunIds.has(row.id) && isEnvironmentLostFailureSummary(row.failure)) {
          bucket.lostRunIds.add(row.id)
          bucket.lostKeys.add(`run:${row.id}`)
        }
      }

      const terminalStatus = (status: string) => {
        switch (status) {
          case 'completed':
          case 'failed':
          case 'canceled':
          case 'expired':
            return status
          default:
            return undefined
        }
      }

      return {
        runs: allowedRoots.map(root => {
          const bucket = bucketOf(root.id)

          const wallDurationMs =
            root.startedAt !== null
              ? Math.max(0, (root.completedAt ?? root.updatedAt).getTime() - root.startedAt.getTime())
              : bucket.attemptDurationMs

          const status = terminalStatus(root.status)

          return {
            runId: root.id,
            ...(status === undefined ? undefined : { status }),
            ...(status === 'failed' && root.failure !== null
              ? { failure: safeFailureSummary(root.failure).slice(0, 500) }
              : undefined),
            durationMs: Math.round(wallDurationMs),
            tokens: bucket.tokens,
            tokensReported: bucket.tokensReported,
            networkHostRefused: [...bucket.refused],
            networkHostsRequested: [...bucket.requested],
            environmentsLost: bucket.lostKeys.size
          }
        })
      }
    }),
  selectComparisonTasks: (lease, request, readableAs) =>
    Effect.gen(function* () {
      const caller = yield* db.transaction(tx => requireGranted(tx, lease, 'read_transcripts'))
      const count = Math.max(1, Math.min(100, Math.floor(request.count)))
      const candidateLimit = Math.max(count * 8, 50)

      const latestBaseObs = db
        .select({ baseSha: changeRequestObservations.baseSha })
        .from(changeRequestObservations)
        .where(
          and(
            isNull(changeRequests.mergedOnto),
            eq(changeRequestObservations.changeRequestId, changeRequests.id),
            isNotNull(changeRequestObservations.baseSha)
          )
        )
        .orderBy(desc(changeRequestObservations.observedAt))
        .limit(1)
        .as('latest_base_obs')

      const completedAtExpr =
        sql<Date>`coalesce(${changeRequests.mergedAt}, ${tasks.completedAt}, ${tasks.updatedAt})`.mapWith(
          tasks.updatedAt
        )

      const rows = yield* db
        .select({
          taskId: tasks.id,
          taskKey: tasks.taskKey,
          teamId: tasks.teamId,
          title: tasks.title,
          description: tasks.description,
          acceptanceCriteria: tasks.acceptanceCriteriaJson,
          repoBindingId: changeRequests.repoBindingId,
          baseRevision: sql<string | null>`coalesce(${changeRequests.mergedOnto}, ${latestBaseObs.baseSha})`,
          mergedChangeRequestId: changeRequests.id,
          completedAt: completedAtExpr
        })
        .from(tasks)
        .innerJoin(
          changeRequestTasks,
          and(eq(changeRequestTasks.taskId, tasks.id), isNull(changeRequestTasks.unlinkedAt))
        )
        .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
        .leftJoinLateral(latestBaseObs, isNull(changeRequests.mergedOnto))
        .where(
          and(
            eq(tasks.workspaceId, caller.workspaceId),
            eq(tasks.stateCategory, 'completed'),
            eq(changeRequests.status, 'merged'),
            isNull(changeRequests.revertedAt),
            sql`exists (
              select 1 from ${changeRequestReviews}
              where ${changeRequestReviews.changeRequestId} = ${changeRequests.id}
                and ${changeRequestReviews.outcome} = 'approved'
            )`,
            or(isNotNull(changeRequests.mergedOnto), isNotNull(latestBaseObs.baseSha))
          )
        )
        .orderBy(desc(sql`coalesce(${changeRequests.mergedAt}, ${tasks.completedAt}, ${tasks.updatedAt})`))
        .limit(candidateLimit)

      const readable = readableAs(yield* actsForOf(caller), caller.workspaceId)

      const admittedTeams = yield* readableOf(
        rows.map(row => row.teamId),
        readable
      )

      const seenTasks = new Set<string>()
      const byRepo = new Map<string, ComparisonTaskEntry[]>()

      for (const row of rows) {
        if (!admittedTeams.has(row.teamId) || seenTasks.has(row.taskId)) continue

        if (row.baseRevision === null || row.baseRevision.trim() === '') continue
        seenTasks.add(row.taskId)

        const entry: ComparisonTaskEntry = {
          taskId: row.taskId,
          ...(row.taskKey === null ? undefined : { taskKey: row.taskKey }),
          title: row.title,
          ...(row.description === null ? undefined : { description: row.description }),
          ...(row.acceptanceCriteria.length === 0 ? undefined : { acceptanceCriteria: row.acceptanceCriteria }),
          repoBindingId: row.repoBindingId,
          baseRevision: row.baseRevision,
          mergedChangeRequestId: row.mergedChangeRequestId,
          reviewPassed: true,
          completedAt: row.completedAt.toISOString()
        }

        const bucket = byRepo.get(row.repoBindingId)

        if (bucket === undefined) byRepo.set(row.repoBindingId, [entry])
        else bucket.push(entry)
      }

      const buckets = [...byRepo.values()]
      const selected: ComparisonTaskEntry[] = []

      for (let round = 0; selected.length < count; round++) {
        let added = false

        for (const bucket of buckets) {
          const item = bucket[round]

          if (item !== undefined && selected.length < count) {
            selected.push(item)
            added = true
          }
        }

        if (!added) break
      }

      return { tasks: selected }
    })
})
