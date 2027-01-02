import type { TaskEvidence, TaskEvidenceFile } from '@kitman/core'
import { runFiles, runs, taskEvidence } from '@kitman/db'
import { and, asc, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from './db'

/** A Task's evidence file with the Team of the Run that made it, whose Transcript rule decides who reads it. */
export type TaskEvidenceEntry = TaskEvidenceFile & { readonly runTeamId: string | null }

/** The Run Files a Task keeps as evidence, in the order its ticket listed them. */
export const taskEvidenceOf = (
  db: KitmanDbValue,
  task: { readonly workspaceId: string; readonly taskId: string }
): Effect.Effect<readonly TaskEvidenceEntry[], Error> =>
  Effect.map(
    db
      .select({
        id: runFiles.id,
        runId: runFiles.runId,
        runTeamId: runs.teamId,
        name: runFiles.name,
        caption: runFiles.caption,
        contentType: runFiles.contentType,
        kind: runFiles.kind,
        status: runFiles.status
      })
      .from(taskEvidence)
      .innerJoin(runFiles, eq(runFiles.id, taskEvidence.runFileId))
      .innerJoin(runs, eq(runs.id, runFiles.runId))
      .where(and(eq(taskEvidence.workspaceId, task.workspaceId), eq(taskEvidence.taskId, task.taskId)))
      .orderBy(asc(taskEvidence.position), asc(taskEvidence.runFileId)),
    rows => rows.map(({ caption, ...row }) => ({ ...row, ...(caption === null ? undefined : { caption }) }))
  )

/**
 * The evidence as a reader sees it: every file, when they may see the Transcript of each Run that made one (ADR-0073),
 * else only how many there are.
 */
export const evidenceFor = <E, R>(
  entries: readonly TaskEvidenceEntry[],
  readable: (run: { readonly runId: string; readonly teamId: string | null }) => Effect.Effect<boolean, E, R>
): Effect.Effect<TaskEvidence, E, R> =>
  Effect.gen(function* () {
    const sources = [...new Map(entries.map(entry => [entry.runId, entry.runTeamId])).entries()]

    for (const [runId, teamId] of sources) if (!(yield* readable({ runId, teamId }))) return { count: entries.length }

    return { files: entries.map(({ runTeamId: _team, ...file }) => file) }
  })
