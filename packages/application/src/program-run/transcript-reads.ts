import { createId, ReadProjectCapability } from '@kitman/core'
import { proposalRevisions, proposals, runArtifacts, runs, taskThreadEntries, tasks } from '@kitman/db'
import { and, desc, eq, inArray, notInArray, sql } from 'drizzle-orm'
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
import { anyPmRunOfIn } from './missions'
import { requireMissionPm } from './park-task'
import type { Transaction } from '../program-journal'
import { type ProgramLease, type StoreContext, requireGranted, rootRunOf, unsettledStatuses } from './shared'

export interface TranscriptReadsStore {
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
    })
})
