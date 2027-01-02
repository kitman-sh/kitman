import { createId, type LiveEventPayload, LiveEventTypes } from '@kitman/core'
import type { JsonValue } from '@kitman/core/runtime-type'
import {
  liveEventFanoutChannel,
  liveEvents,
  liveEventsCommitLock,
  reviewFindingTexts,
  runArtifacts,
  runFiles,
  runs,
  taskThreadEntries,
  tasks
} from '@kitman/db'
import {
  enqueueEmbeddingSourceIn,
  enqueueEmbeddingSourcesIn,
  extractReviewFindingsFromData,
  isAllowedRunOutputArtifactKind,
  lockTeamsForShareIn,
  REVIEW_FINDING_ARTIFACT_KIND,
  reviewFindingEnqueueInputs,
  RUN_ARTIFACT_PARENT_TYPE,
  RUN_OUTPUT_SOURCE_TYPE
} from '@kitman/db/embeddings'
import { beforeCommit } from '@kitman/db/pg'
import { readableRun, teamReadByEveryReaderOfRun, type TeamReaderValue } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray, ne, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import type { Transaction } from '../program-journal'
import { inRunsBelow } from '../runs-below'
import { type ProgramLease, type StoreContext, requireLease, rootRunOf } from './shared'

/** The kind of artifact a read of Transcripts keeps: other Runs' tool output, which may be of other Teams. */
export const transcriptsArtifactKind = 'transcripts'

export type RunArtifact = {
  readonly id: string
  readonly runId: string
  readonly teamId?: string
  readonly taskId?: string
  readonly step: string
  readonly kind: string
  readonly title: string
  readonly text: string
  readonly data?: JsonValue
  /** The Run Files it shows. */
  readonly fileIds?: readonly string[]
  readonly createdAt: string
}

export interface ArtifactsStore {
  /** Idempotent per Step. */
  readonly storeArtifact: (
    lease: ProgramLease,
    artifact: {
      readonly step: string
      readonly kind: string
      readonly title: string
      readonly text: string
      readonly data?: JsonValue
      /** Run Files of this Run; any other id fails as not found. */
      readonly fileIds?: readonly string[]
    }
  ) => Effect.Effect<{ readonly artifactId: string }, Error>
  /** Adds a thread entry to the Run's Task, once per Step; refuses the Step on a Run without a Task. */
  readonly recordNote: (
    lease: ProgramLease,
    note: {
      readonly step: string
      readonly text: string
      readonly artifactId?: string
      readonly kind?: 'note' | 'blocker'
    }
  ) => Effect.Effect<void, Error>
  /**
   * This Run's lineage's artifacts, oldest first, or those of the Runs in it `reader` may read; never a read of other
   * Runs' Transcripts. A Runner reads, for its agent, those of the Runs everyone reading this Run, or a Run above it, may read.
   */
  readonly lineageArtifacts: (runId: string, reader?: TeamReaderValue) => Effect.Effect<readonly RunArtifact[], Error>
  /** Full-text search over the artifacts of Runs in these Teams, best match first; never a read of other Runs' Transcripts. */
  readonly searchArtifacts: (input: {
    readonly workspaceId: string
    readonly teamIds: readonly string[]
    readonly query: string
    /** Leaves out this Run's lineage, whose artifacts a ContextPack already holds. */
    readonly excludeLineageOf?: string
    readonly limit?: number
  }) => Effect.Effect<readonly RunArtifact[], Error>
  /**
   * The newest artifact of each kind earlier Runs of the Task kept, newest first, leaving out this Run's lineage: a re-run
   * builds on them. Only Runs everyone reading this Run, or a Run above it, may read count.
   */
  readonly taskArtifacts: (input: {
    readonly workspaceId: string
    readonly taskId: string
    readonly excludeLineageOf: string
    readonly limit?: number
  }) => Effect.Effect<readonly RunArtifact[], Error>
}

/** Posts a note, or a blocker, by the Run on a Task’s thread and announces it, under the commit lock every live append waits on. */
export const postRunNote = (
  tx: Transaction,
  input: {
    readonly run: { readonly id: string; readonly workspaceId: string }
    readonly task: { readonly id: string; readonly teamId: string }
    readonly content: string
    readonly kind?: 'note' | 'blocker'
    readonly metadata: {
      readonly runId: string
      readonly step: string
      readonly artifactId?: string
      readonly resolved?: true
      /** It says why the PM parked the Task. */
      readonly parked?: true
    }
  }
) =>
  Effect.gen(function* () {
    const { run, task } = input
    const actor = { actorType: 'agent', actorId: `run:${run.id}` } as const

    const [entry] = yield* tx
      .insert(taskThreadEntries)
      .values({
        id: createId(),
        workspaceId: run.workspaceId,
        taskId: task.id,
        kind: input.kind ?? 'note',
        content: input.content,
        metadataJson: input.metadata,
        ...actor
      })
      .returning()

    if (entry === undefined) return yield* new ApplicationNotFoundError('Thread entry not stored')

    yield* beforeCommit(
      Effect.gen(function* () {
        yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`)

        const announced = tx
          .insert(liveEvents)
          .values({
            id: createId(),
            workspaceId: run.workspaceId,
            teamId: task.teamId,
            taskId: task.id,
            type: LiveEventTypes.TaskThreadEntryCreated,
            source: `/workspaces/${run.workspaceId}/tasks/${task.id}/thread-entries/${entry.id}`,
            subject: entry.id,
            dataJson: {
              kind: 'task_detail',
              operation: 'created',
              workspaceId: run.workspaceId,
              teamId: task.teamId,
              taskId: task.id,
              detailKind: 'thread_entry',
              detailId: entry.id,
              detailOperation: 'created'
            } satisfies LiveEventPayload,
            invalidationKeys: [`task:${task.id}`, `task:${task.id}:timeline`],
            ...actor,
            createdAt: entry.createdAt
          })
          .returning({ id: liveEvents.id })

        yield* tx.execute(
          sql`with announced as ${announced}
              select pg_notify(${liveEventFanoutChannel}, json_build_object('eventId', announced.id, 'workspaceId', ${run.workspaceId}::text)::text)
              from announced`
        )
      }).pipe(Effect.orDie)
    )
  })

/** As `postRunNote`, but nothing when this Run's Step noted the Task before. */
export const postRunNoteOnce = (tx: Transaction, input: Parameters<typeof postRunNote>[1]) =>
  Effect.gen(function* () {
    const [earlier] = yield* tx
      .select({ id: taskThreadEntries.id })
      .from(taskThreadEntries)
      .where(
        and(
          eq(taskThreadEntries.taskId, input.task.id),
          sql`${taskThreadEntries.metadataJson} ->> 'runId' = ${input.metadata.runId}`,
          sql`${taskThreadEntries.metadataJson} ->> 'step' = ${input.metadata.step}`
        )
      )
      .limit(1)

    if (earlier === undefined) yield* postRunNote(tx, input)
  })

export const artifactsStore = ({ db, redactorFor }: StoreContext): ArtifactsStore => ({
  storeArtifact: (lease, artifact) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const unit = yield* requireLease(tx, lease)
        const [run] = yield* tx.select().from(runs).where(eq(runs.id, unit.runId)).limit(1)

        if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')
        const redact = yield* redactorFor(run.id)
        const fileIds = [...new Set(artifact.fileIds ?? [])]

        const shown =
          fileIds.length === 0
            ? []
            : yield* tx
                .select({ id: runFiles.id })
                .from(runFiles)
                .where(
                  and(
                    eq(runFiles.workspaceId, run.workspaceId),
                    eq(runFiles.runId, run.id),
                    inArray(runFiles.id, fileIds)
                  )
                )

        if (shown.length !== fileIds.length) return yield* new ApplicationNotFoundError('Run File not found')

        const shouldCheckEmbedding =
          isAllowedRunOutputArtifactKind(artifact.kind) || artifact.kind === REVIEW_FINDING_ARTIFACT_KIND

        // Acquire teams FOR SHARE before inserting run_artifacts (which takes FOR KEY SHARE on teams.id)
        // to avoid lock-upgrade deadlocks against optOutTeamEmbeddingIn (teams FOR UPDATE).
        const teamOptedOut =
          shouldCheckEmbedding && run.teamId !== null
            ? (yield* lockTeamsForShareIn(tx, run.workspaceId, [run.teamId])).has(run.teamId)
            : false

        const [created] = yield* tx
          .insert(runArtifacts)
          .values({
            id: createId(),
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            taskId: run.taskId,
            runId: run.id,
            rootRunId: yield* rootRunOf(tx, run),
            step: artifact.step,
            kind: artifact.kind,
            title: redact(artifact.title),
            text: redact(artifact.text),
            ...(artifact.data === undefined ? undefined : { dataJson: redact(artifact.data) }),
            fileIds
          })
          .onConflictDoNothing()
          .returning({
            id: runArtifacts.id,
            kind: runArtifacts.kind,
            dataJson: runArtifacts.dataJson
          })

        if (created !== undefined) {
          if (created.kind === REVIEW_FINDING_ARTIFACT_KIND) {
            const findings = extractReviewFindingsFromData(created.dataJson)

            if (findings.length > 0) {
              // Always maintain review_finding_texts (even when the Team opts out of embeddings) for lexical similar().
              yield* tx
                .insert(reviewFindingTexts)
                .values(
                  findings.map((finding, ordinal) => ({
                    artifactId: created.id,
                    findingId: finding.id,
                    ordinal,
                    detail: finding.detail
                  }))
                )
                .onConflictDoNothing()
            }
          }

          if (!teamOptedOut) {
            if (isAllowedRunOutputArtifactKind(created.kind)) {
              yield* enqueueEmbeddingSourceIn(tx, {
                workspaceId: run.workspaceId,
                sourceType: RUN_OUTPUT_SOURCE_TYPE,
                sourceId: created.id,
                parentType: RUN_ARTIFACT_PARENT_TYPE,
                parentId: created.id,
                ownerTeamId: run.teamId
              })
            } else if (created.kind === REVIEW_FINDING_ARTIFACT_KIND) {
              const entries = reviewFindingEnqueueInputs({
                workspaceId: run.workspaceId,
                artifactId: created.id,
                ownerTeamId: run.teamId,
                data: created.dataJson
              })

              if (entries.length > 0) yield* enqueueEmbeddingSourcesIn(tx, entries)
            }
          }

          return { artifactId: created.id }
        }

        const [stored] = yield* tx
          .select({ id: runArtifacts.id })
          .from(runArtifacts)
          .where(and(eq(runArtifacts.runId, run.id), eq(runArtifacts.step, artifact.step)))
          .limit(1)

        if (stored === undefined) return yield* new ApplicationNotFoundError('Artifact not found')

        return { artifactId: stored.id }
      })
    ),
  recordNote: (lease, note) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const unit = yield* requireLease(tx, lease)
        const [run] = yield* tx.select().from(runs).where(eq(runs.id, unit.runId)).limit(1)

        if (run === undefined) return yield* new ApplicationNotFoundError('Run not found')

        if (run.taskId === null)
          return yield* new ApplicationError('step_refused', 'A note goes on the Run’s Task, and this Run has none')

        const [task] = yield* tx
          .select({ id: tasks.id, teamId: tasks.teamId })
          .from(tasks)
          .where(eq(tasks.id, run.taskId))
          .limit(1)

        if (task === undefined) return yield* new ApplicationNotFoundError('Task not found')

        const redact = yield* redactorFor(run.id)

        yield* postRunNoteOnce(tx, {
          run,
          task,
          content: redact(note.text),
          ...(note.kind === undefined ? undefined : { kind: note.kind }),
          metadata: {
            runId: run.id,
            step: note.step,
            ...(note.artifactId === undefined ? undefined : { artifactId: note.artifactId })
          }
        })
      })
    ),
  lineageArtifacts: (runId, reader) =>
    Effect.gen(function* () {
      const [run] = yield* db.select().from(runs).where(eq(runs.id, runId)).limit(1)

      if (run === undefined) return []
      const root = yield* rootRunOf(db, run)

      // A reader reaches artifacts only through Runs they may read: from the root, and from this Run.
      const [readableRoot] =
        reader === undefined
          ? [{ id: root }]
          : yield* db
              .select({ id: runs.id })
              .from(runs)
              .where(and(eq(runs.id, root), readableRun(reader)))
              .limit(1)

      const top = readableRoot?.id ?? runId

      const rows = yield* db
        .select(artifactColumns)
        .from(runArtifacts)
        .innerJoin(runs, eq(runs.id, runArtifacts.runId))
        .where(
          and(
            eq(runArtifacts.rootRunId, root),
            ne(runArtifacts.kind, transcriptsArtifactKind),
            readableRun(reader),
            ...(reader === undefined
              ? [or(eq(runs.id, runId), teamReadByEveryReaderOfRun(runs.teamId, runId))]
              : [or(inArray(runs.id, [top, runId]), inRunsBelow([top, runId], readableRun(reader)))])
          )
        )
        .orderBy(asc(runArtifacts.createdAt), asc(runArtifacts.id))

      return rows.map(artifactFromRow)
    }),
  taskArtifacts: input =>
    db
      .selectDistinctOn([runArtifacts.kind], artifactColumns)
      .from(runArtifacts)
      .where(
        and(
          eq(runArtifacts.workspaceId, input.workspaceId),
          eq(runArtifacts.taskId, input.taskId),
          teamReadByEveryReaderOfRun(runArtifacts.teamId, input.excludeLineageOf),
          ne(
            runArtifacts.rootRunId,
            sql`coalesce((select ${runArtifacts.rootRunId} from ${runArtifacts} where ${runArtifacts.runId} = ${input.excludeLineageOf} limit 1), ${input.excludeLineageOf})`
          )
        )
      )
      .orderBy(asc(runArtifacts.kind), desc(runArtifacts.createdAt), desc(runArtifacts.id))
      .pipe(
        Effect.map(rows =>
          rows
            .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || b.id.localeCompare(a.id))
            .slice(0, Math.min(input.limit ?? 3, 50))
            .map(artifactFromRow)
        )
      ),
  searchArtifacts: input => {
    const query = anyWordQuery(input.query)

    if (query === '' || input.teamIds.length === 0) return Effect.succeed([])
    const tsQuery = sql`to_tsquery('english', ${query})`
    const rank = sql<number>`ts_rank(${runArtifacts.search}, ${tsQuery})`
    const limit = Math.min(input.limit ?? 5, 50)

    const matching = and(
      eq(runArtifacts.workspaceId, input.workspaceId),
      inArray(runArtifacts.teamId, [...input.teamIds]),
      ne(runArtifacts.kind, transcriptsArtifactKind),
      sql`${runArtifacts.search} @@ ${tsQuery}`,
      input.excludeLineageOf === undefined
        ? undefined
        : ne(
            runArtifacts.rootRunId,
            sql`coalesce((select ${runArtifacts.rootRunId} from ${runArtifacts} where ${runArtifacts.runId} = ${input.excludeLineageOf} limit 1), ${input.excludeLineageOf})`
          )
    )

    return db
      .select(artifactColumns)
      .from(runArtifacts)
      .where(matching)
      .orderBy(desc(rank), desc(runArtifacts.createdAt))
      .limit(limit)
      .pipe(Effect.map(rows => rows.map(artifactFromRow)))
  }
})

/** Words of `text` as an OR query, so a prompt matches artifacts that share any of its terms. */
const anyWordQuery = (text: string) =>
  [
    ...new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(word => word.length > 2)
    )
  ]
    .slice(0, 64)
    .join(' | ')

/** Every column but the search vector, which the driver cannot decode. */
const artifactColumns = {
  id: runArtifacts.id,
  runId: runArtifacts.runId,
  teamId: runArtifacts.teamId,
  taskId: runArtifacts.taskId,
  step: runArtifacts.step,
  kind: runArtifacts.kind,
  title: runArtifacts.title,
  text: runArtifacts.text,
  dataJson: runArtifacts.dataJson,
  fileIds: runArtifacts.fileIds,
  createdAt: runArtifacts.createdAt
}

const artifactFromRow = (
  row: Omit<typeof runArtifacts.$inferSelect, 'search' | 'workspaceId' | 'rootRunId'>
): RunArtifact => ({
  id: row.id,
  runId: row.runId,
  ...(row.teamId === null ? undefined : { teamId: row.teamId }),
  ...(row.taskId === null ? undefined : { taskId: row.taskId }),
  step: row.step,
  kind: row.kind,
  title: row.title,
  text: row.text,
  ...(row.dataJson === null ? undefined : { data: row.dataJson }),
  ...(row.fileIds.length === 0 ? undefined : { fileIds: row.fileIds }),
  createdAt: row.createdAt.toISOString()
})
