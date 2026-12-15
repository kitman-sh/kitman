import * as RuntimeType from '@kitman/core/runtime-type'
import { members, missions, pmRuns, runs, visions } from '@kitman/db'
import { readableMission, readableRun, readableTeam, readableVision } from '@kitman/db/team-reader'
import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

type RunRow = typeof runs.$inferSelect

/** How far up its parents and starters a Run looks for a PM Run. */
const lineageDepth = 32

/** Whether the Run is a PM Run, or a Child Run of one: the PM's own pm or pm-mission Run. */
export const isPmRunIn = (tx: Pick<Transaction, 'select'>, run: Pick<RunRow, 'id' | 'parentRunId'>) =>
  Effect.map(
    tx
      .select({ runId: pmRuns.runId })
      .from(pmRuns)
      .where(inArray(pmRuns.runId, [run.id, ...(run.parentRunId === null ? [] : [run.parentRunId])]))
      .limit(1),
    rows => rows.length > 0
  )

/** Whether the Run is a PM's Run, or one a PM's Run started or that is a Child of such a Run, however deep. */
export const fromPmIn = (tx: Pick<Transaction, 'select'>, run: Pick<RunRow, 'id' | 'parentRunId' | 'startedByRunId'>) =>
  Effect.gen(function* () {
    let current: Pick<RunRow, 'id' | 'parentRunId' | 'startedByRunId'> = run

    for (let depth = 0; depth < lineageDepth; depth++) {
      if (yield* isPmRunIn(tx, current)) return true

      const above = current.parentRunId ?? current.startedByRunId

      if (above === null) return false

      const [next] = yield* tx
        .select({ id: runs.id, parentRunId: runs.parentRunId, startedByRunId: runs.startedByRunId })
        .from(runs)
        .where(eq(runs.id, above))
        .limit(1)

      if (next === undefined) return false
      current = next
    }

    return false
  })

/** Why a person cannot see a Run; undefined when they can. */
export const runHiddenFromIn = (tx: Pick<Transaction, 'select' | 'execute'>, run: RunRow, personId: string) =>
  Effect.gen(function* () {
    const [membership] = yield* tx
      .select({ userId: members.userId })
      .from(members)
      .where(and(eq(members.organizationId, run.workspaceId), eq(members.userId, personId)))
      .limit(1)

    if (membership === undefined) return 'they are not a member of its Workspace'

    const reader = { person: personId }

    const [readable] = yield* tx
      .select({ seen: sql<boolean>`${readableRun(reader)}` })
      .from(runs)
      .where(eq(runs.id, run.id))
      .limit(1)

    if (readable?.seen === true) return undefined

    const checks: [SQL | undefined, string][] = [
      [run.teamId === null ? undefined : readableTeam(sql`${run.teamId}`, reader), 'its Team is private to others']
    ]

    // A Run with no Task works for its Run Context's Mission or Vision, and is as private as that is.
    if (run.taskId === null) {
      const mission = run.contextJson?.mission?.id
      const vision = run.contextJson?.vision?.id

      if (mission !== undefined)
        checks.push([readableMission(sql`${mission}`, reader), 'its Mission is private to others'])

      if (vision !== undefined) checks.push([readableVision(sql`${vision}`, reader), 'its Vision is private to others'])
    }

    for (const [check, why] of checks) {
      if (check === undefined) continue

      const { rows } = yield* tx.execute<{ seen: boolean }>(sql`SELECT ${check} AS seen`)

      if (rows[0]?.seen !== true) return why
    }

    return 'they cannot read it'
  })

/**
 * Who a PM's Question goes to: the first of the Mission's lead, the Vision's owner and the PM Run's Delivery Owner who
 * can see the asking Run. The Mission is `missionId`, else the Run's own; the Vision is the Mission's, else the Run's.
 */
export const pmQuestionRecipientIn = (
  tx: Pick<Transaction, 'select' | 'execute'>,
  run: RunRow,
  about: {
    readonly missionId?: string
    /** Whom else the Question may go to, besides those who can see the asking Run. */
    readonly eligible?: (personId: string) => Effect.Effect<boolean, Error>
  } = {}
) =>
  Effect.gen(function* () {
    const missionId = about.missionId ?? run.contextJson?.mission?.id

    const [mission] =
      missionId === undefined
        ? []
        : yield* tx
            .select({ leadId: missions.leadId, visionId: missions.visionId })
            .from(missions)
            .where(and(eq(missions.id, missionId), eq(missions.workspaceId, run.workspaceId)))
            .limit(1)

    const visionId = mission?.visionId ?? run.contextJson?.vision?.id

    const [vision] =
      visionId == null
        ? []
        : yield* tx
            .select({ ownerId: visions.ownerId })
            .from(visions)
            .where(and(eq(visions.id, visionId), eq(visions.workspaceId, run.workspaceId)))
            .limit(1)

    const requestedBy = run.triggerJson.metadata.requestedByUserId
    const owner = RuntimeType.isString(requestedBy) ? requestedBy : undefined

    for (const candidate of [mission?.leadId, vision?.ownerId]) {
      if (candidate == null) continue

      if ((yield* runHiddenFromIn(tx, run, candidate)) !== undefined) continue

      if (about.eligible === undefined || (yield* about.eligible(candidate))) return candidate
    }

    if (owner === undefined || about.eligible === undefined) return owner

    return (yield* about.eligible(owner)) ? owner : undefined
  })
