import { isPmRunIn } from '@kitman/application'
import type { MemoryKind, RunContext } from '@kitman/core'
import type { ContextPackStandingOrders, ContextPackTasteMemories } from '@kitman/context'
import { memories, missions, runs, tasks, visions } from '@kitman/db'
import { missionReadByEveryReaderOfRun, visionReadByEveryReaderOfRun } from '@kitman/db/team-reader'
import { and, desc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { DbValue } from '../infra/db'

type StandingOrdersDb = Pick<DbValue, 'select' | 'execute'>

/** How many Memories a query matches, with those past its limit. */
const matched = sql<number>`count(*) over ()`.mapWith(Number)

type Subject = { readonly scope: 'mission' | 'vision'; readonly id: string }

/** How many accepted Memories of one subject are read; the brief shows the newest that fit its budget. */
const MemoryLimit = 100

const tastesOf = (
  about: string,
  rows: readonly { readonly id: string; readonly content: string; readonly total: number }[]
): ContextPackTasteMemories => ({
  about,
  memories: rows.map(({ id, content }) => ({ id, content })),
  total: rows[0]?.total ?? 0
})

/**
 * The accepted Memory of the Mission and Vision a Run works for, Mission first: its Task's Mission, else the Mission
 * whose pm-mission Child Run it is, else its Run Context's mission, else its Run Context's vision, else its nearest ancestor's Run Context mission and vision. A
 * Mission's Vision is the one it serves now. A private subject counts only when everyone who may read the Run, or a
 * Run its Output rises to, is a member of it, judged in the same statement that reads its Memory.
 */
export function createStandingOrdersModule(db: StandingOrdersDb) {
  const missionVision = (workspaceId: string, missionId: string) =>
    db
      .select({ visionId: missions.visionId })
      .from(missions)
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, workspaceId)))
      .limit(1)
      .pipe(Effect.map(([row]) => row?.visionId ?? undefined))

  const ofMission = (workspaceId: string, missionId: string) =>
    Effect.map(missionVision(workspaceId, missionId), (vision): readonly Subject[] => [
      { scope: 'mission', id: missionId },
      ...(vision === undefined ? [] : [{ scope: 'vision' as const, id: vision }])
    ])

  const ofContext = (workspaceId: string, context: RunContext | null | undefined) =>
    context?.mission !== undefined
      ? ofMission(workspaceId, context.mission.id)
      : Effect.succeed<readonly Subject[]>(
          context?.vision === undefined ? [] : [{ scope: 'vision', id: context.vision.id }]
        )

  /** The Run Context of the nearest Run above `runId` that names a mission or vision. */
  const inheritedContext = (runId: string) =>
    db
      .execute<{ context_json: RunContext }>(
        sql`WITH RECURSIVE lineage(parent_run_id, context_json, depth) AS (SELECT ${runs.parentRunId}, NULL::jsonb, 0 FROM ${runs} WHERE ${runs.id} = ${runId} UNION SELECT parent.parent_run_id, parent.context_json, lineage.depth + 1 FROM ${runs} AS parent JOIN lineage ON parent.id = lineage.parent_run_id) SELECT context_json FROM lineage WHERE context_json -> 'mission' IS NOT NULL OR context_json -> 'vision' IS NOT NULL ORDER BY depth LIMIT 1`
      )
      .pipe(Effect.map(result => result.rows[0]?.context_json))

  const subjectsOf = (run: {
    readonly id: string
    readonly workspaceId: string
    readonly taskId: string | null
    readonly context: RunContext | null
  }) =>
    Effect.gen(function* () {
      if (run.taskId !== null) {
        const [task] = yield* db
          .select({ missionId: tasks.missionId })
          .from(tasks)
          .where(eq(tasks.id, run.taskId))
          .limit(1)

        if (task?.missionId != null) return yield* ofMission(run.workspaceId, task.missionId)
      }

      const [pmOf] = yield* db
        .select({ id: missions.id })
        .from(missions)
        .where(and(eq(missions.pmChildRunId, run.id), eq(missions.workspaceId, run.workspaceId)))
        .limit(1)

      if (pmOf !== undefined) return yield* ofMission(run.workspaceId, pmOf.id)

      const own = yield* ofContext(run.workspaceId, run.context)

      if (own.length > 0) return own

      return yield* ofContext(run.workspaceId, yield* inheritedContext(run.id))
    })

  const acceptedMemory = (runId: string, workspaceId: string, subject: Subject, kind: MemoryKind) => {
    const table = subject.scope === 'mission' ? missions : visions

    const seenByEveryReader =
      subject.scope === 'mission'
        ? missionReadByEveryReaderOfRun(subject.id, runId)
        : visionReadByEveryReaderOfRun(subject.id, runId)

    return db
      .select({
        id: memories.id,
        scopeId: memories.scopeId,
        status: memories.status,
        content: memories.content,
        createdAt: memories.createdAt,
        name: table.name,
        total: matched
      })
      .from(memories)
      .innerJoin(table, and(eq(table.id, memories.scopeId), eq(table.workspaceId, memories.workspaceId)))
      .where(
        and(
          eq(memories.workspaceId, workspaceId),
          eq(memories.status, 'accepted'),
          eq(memories.kind, kind),
          eq(memories.scopeType, subject.scope),
          eq(memories.scopeId, subject.id),
          seenByEveryReader
        )
      )
      .orderBy(desc(memories.createdAt), desc(memories.id))
      .limit(MemoryLimit)
  }

  const runOf = (runId: string) =>
    db
      .select({
        id: runs.id,
        workspaceId: runs.workspaceId,
        taskId: runs.taskId,
        parentRunId: runs.parentRunId,
        context: runs.contextJson
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .limit(1)
      .pipe(Effect.map(([run]) => run))

  const ofRun = (runId: string): Effect.Effect<readonly ContextPackStandingOrders[], Error> =>
    Effect.gen(function* () {
      const run = yield* runOf(runId)

      if (run === undefined) return []

      const subjects = yield* subjectsOf(run)

      const read = yield* Effect.forEach(subjects, subject =>
        Effect.map(acceptedMemory(run.id, run.workspaceId, subject, 'rule'), rows => ({ subject, rows }))
      )

      return read.flatMap(({ subject, rows }) => {
        const [first] = rows

        return first === undefined
          ? []
          : [
              {
                name: first.name,
                memories: rows.map(memory => ({
                  id: memory.id,
                  scopeType: subject.scope,
                  scopeId: memory.scopeId,
                  status: memory.status,
                  content: memory.content,
                  createdAt: memory.createdAt.toISOString()
                }))
              }
            ]
      })
    })

  /**
   * The accepted Taste Memories a PM Run, or its Child Run, answers from: the Workspace's, then its Mission's and its
   * Vision's, each newest first. None for any other Run.
   */
  const tasteOfRun = (runId: string): Effect.Effect<readonly ContextPackTasteMemories[], Error> =>
    Effect.gen(function* () {
      const run = yield* runOf(runId)

      if (run === undefined || !(yield* isPmRunIn(db, run))) return []

      const workspace = yield* db
        .select({ id: memories.id, content: memories.content, total: matched })
        .from(memories)
        .where(
          and(
            eq(memories.workspaceId, run.workspaceId),
            eq(memories.status, 'accepted'),
            eq(memories.kind, 'taste'),
            eq(memories.scopeType, 'workspace'),
            eq(memories.scopeId, run.workspaceId)
          )
        )
        .orderBy(desc(memories.createdAt), desc(memories.id))
        .limit(MemoryLimit)

      const subjects = yield* Effect.forEach(yield* subjectsOf(run), subject =>
        Effect.map(acceptedMemory(run.id, run.workspaceId, subject, 'taste'), rows =>
          rows.length === 0
            ? []
            : [tastesOf(`${subject.scope === 'mission' ? 'Mission' : 'Vision'} ${rows[0]?.name}`, rows)]
        )
      )

      return [tastesOf('Workspace', workspace), ...subjects.flat()]
    })

  return { ofRun, tasteOfRun } as const
}
