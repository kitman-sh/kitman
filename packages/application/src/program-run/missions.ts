import { eventSequences, members, missions, runs, visions } from '@kitman/db'
import { readableMission, readableVision } from '@kitman/db/team-reader'
import { and, eq, isNull, notInArray, or, sql, type SQL } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { deliveryOwnerOf } from '../notifications'
import type { Transaction } from '../program-journal'
import { endPmTurnsHeldByIn } from './pm-turn'
import { type ProgramLease, type StoreContext, requireRunLease, unsettledStatuses } from './shared'

/** A Mission as a PM Loop reads it. */
export type PmMission = {
  readonly id: string
  readonly name: string
  readonly status: string
  readonly visionId?: string
  readonly leadId?: string
  readonly targetDate?: string
  readonly gateTaskId?: string
  readonly gateReady: boolean
  readonly pmChildRunId?: string
  readonly proposalId?: string
}

export type PmMissionWithPermissions = PmMission & {
  /** What the calling Run's Delivery Owner may do to the Mission. */
  readonly may: { readonly updateTargetDate: boolean; readonly moveGateToPickup: boolean }
}

export type MissionScope = { readonly visionId: string } | { readonly missionId: string }

export type MissionsSnapshot = {
  readonly missions: readonly PmMission[]
  /** The Workspace's Event sequence at the snapshot: `nextEvents` after it reads every change since. */
  readonly cursor: number
}

export type MissionPmClaim = { readonly _tag: 'Claimed' } | { readonly _tag: 'HeldBy'; readonly runId: string }

export type MissionPmRelease = { readonly released: boolean }

export interface MissionReadsStore {
  /**
   * Checks the lease, and reads the Vision's Missions, or the one Mission, that the Run's Delivery Owner may see, with
   * the Workspace's Event sequence read before them.
   */
  readonly listMissions: (lease: ProgramLease, scope: MissionScope) => Effect.Effect<MissionsSnapshot, Error>
  /** As `listMissions` for one Mission, with what the Delivery Owner may do to it; not_found when it may not see it. */
  readonly getMission: (lease: ProgramLease, missionId: string) => Effect.Effect<PmMissionWithPermissions, Error>
  /**
   * Makes `childRunId` the Mission's driving Child Run when none drives it, or the one that did has settled. Only the
   * Mission's current PM Run may: its Vision's, or its own when standalone; any other is refused with not_the_pm.
   * A `childRunId` that is not the calling Run's Child Run is not_found, and a settled one is child_run_settled.
   */
  readonly claimMissionPm: (
    lease: ProgramLease,
    claim: { readonly missionId: string; readonly childRunId: string }
  ) => Effect.Effect<MissionPmClaim, Error>
  /** Clears the Mission's driving Child Run when it is `childRunId`; the same authority as `claimMissionPm`. */
  readonly releaseMissionPm: (
    lease: ProgramLease,
    claim: { readonly missionId: string; readonly childRunId: string }
  ) => Effect.Effect<MissionPmRelease, Error>
}

const missionColumns = {
  id: missions.id,
  name: missions.name,
  status: missions.status,
  visionId: missions.visionId,
  leadId: missions.leadId,
  targetDate: missions.targetDate,
  gateTaskId: missions.gateTaskId,
  gateReadyTaskId: missions.gateReadyTaskId,
  pmChildRunId: missions.pmChildRunId,
  proposalId: missions.proposalId
}

type MissionRow = {
  readonly id: string
  readonly name: string
  readonly status: string
  readonly visionId: string | null
  readonly leadId: string | null
  readonly targetDate: string | null
  readonly gateTaskId: string | null
  readonly gateReadyTaskId: string | null
  readonly pmChildRunId: string | null
  readonly proposalId: string | null
}

const pmMissionOf = (row: MissionRow): PmMission => ({
  id: row.id,
  name: row.name,
  status: row.status,
  ...(row.visionId === null ? undefined : { visionId: row.visionId }),
  ...(row.leadId === null ? undefined : { leadId: row.leadId }),
  ...(row.targetDate === null ? undefined : { targetDate: row.targetDate }),
  ...(row.gateTaskId === null ? undefined : { gateTaskId: row.gateTaskId }),
  gateReady: row.gateTaskId !== null && row.gateReadyTaskId === row.gateTaskId,
  ...(row.pmChildRunId === null ? undefined : { pmChildRunId: row.pmChildRunId }),
  ...(row.proposalId === null ? undefined : { proposalId: row.proposalId })
})

const notThePm = (missionId: string) =>
  new ApplicationError('not_the_pm', `Only the current PM Run of Mission ${missionId} may change who drives it`)

/** The Run's Delivery Owner, when they are still in its Workspace; a former member reads nothing. */
export const readerOf = (
  tx: Transaction,
  run: { readonly workspaceId: string; readonly triggerJson: typeof runs.$inferSelect.triggerJson }
) =>
  Effect.gen(function* () {
    const person = deliveryOwnerOf(run)

    if (person === undefined) return { person, member: true, admin: false }

    const [membership] = yield* tx
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.organizationId, run.workspaceId), eq(members.userId, person)))
      .limit(1)

    return {
      person,
      member: membership !== undefined,
      admin: membership?.role === 'owner' || membership?.role === 'admin'
    }
  })

export const visibleMissions = (
  tx: Transaction,
  workspaceId: string,
  person: string | undefined,
  where: SQL | undefined
) =>
  tx
    .select(missionColumns)
    .from(missions)
    .where(
      and(
        eq(missions.workspaceId, workspaceId),
        where,
        readableMission(missions.id, { person }),
        or(isNull(missions.visionId), readableVision(missions.visionId, { person }))
      )
    )
    .orderBy(missions.createdAt, missions.id)

/** Locks the Mission and checks the leased Run is its current PM Run. */
const requirePm = (tx: Transaction, lease: ProgramLease, missionId: string) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)

    const [mission] = yield* tx
      .select({ pmRunId: missions.pmRunId, visionId: missions.visionId, visionPmRunId: visions.pmRunId })
      .from(missions)
      .leftJoin(visions, eq(visions.id, missions.visionId))
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, run.workspaceId)))
      .for('no key update', { of: missions })
      .limit(1)

    if (mission === undefined) return yield* notThePm(missionId)

    const pmRunId = mission.visionId === null ? mission.pmRunId : mission.visionPmRunId

    if (pmRunId !== run.id) return yield* notThePm(missionId)

    return run
  })

export const missionReadsStore = ({ db, noticed }: StoreContext): MissionReadsStore => ({
  listMissions: (lease, scope) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)

        // Read before the Missions, so a change recorded between the two reads is after the cursor, never lost.
        const [sequence] = yield* tx
          .select({ last: eventSequences.last })
          .from(eventSequences)
          .where(eq(eventSequences.workspaceId, run.workspaceId))
          .limit(1)

        const cursor = sequence?.last ?? 0
        const reader = yield* readerOf(tx, run)

        if (!reader.member) return { missions: [], cursor }

        const rows = yield* visibleMissions(
          tx,
          run.workspaceId,
          reader.person,
          'visionId' in scope ? eq(missions.visionId, scope.visionId) : eq(missions.id, scope.missionId)
        )

        return { missions: rows.map(pmMissionOf), cursor }
      })
    ),
  getMission: (lease, missionId) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run } = yield* requireRunLease(tx, lease)
        const reader = yield* readerOf(tx, run)

        const [row] = reader.member
          ? yield* visibleMissions(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
          : []

        if (row === undefined) return yield* new ApplicationNotFoundError(`Mission ${missionId} not found`)

        const mission = pmMissionOf(row)

        const [vision] =
          row.visionId === null
            ? []
            : yield* tx.select({ ownerId: visions.ownerId }).from(visions).where(eq(visions.id, row.visionId)).limit(1)

        // The PM's own policy: only the lead or an admin moves a target date, though the Mission commands let any member.
        const leadOrAdmin = reader.person !== undefined && (reader.person === row.leadId || reader.admin)
        // As the gate Task's commands allow: its Mission's lead, its Vision's owner or an admin.
        const mayStartGate = leadOrAdmin || (reader.person !== undefined && reader.person === vision?.ownerId)

        return {
          ...mission,
          may: { updateTargetDate: leadOrAdmin, moveGateToPickup: mayStartGate && row.gateTaskId !== null }
        }
      })
    ),
  claimMissionPm: (lease, { missionId, childRunId }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const run = yield* requirePm(tx, lease, missionId)

        const [child] = yield* tx
          .select({ status: runs.status })
          .from(runs)
          .where(and(eq(runs.id, childRunId), eq(runs.parentRunId, run.id)))
          .limit(1)

        if (child === undefined) return yield* new ApplicationNotFoundError(`Child Run ${childRunId} not found`)

        if (!unsettledStatuses.includes(child.status))
          return yield* new ApplicationError(
            'child_run_settled',
            `Child Run ${childRunId} has settled, so it cannot drive a Mission`
          )

        const claimed = yield* tx
          .update(missions)
          .set({ pmChildRunId: childRunId })
          .where(
            and(
              eq(missions.id, missionId),
              or(
                isNull(missions.pmChildRunId),
                eq(missions.pmChildRunId, childRunId),
                sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.id} = ${missions.pmChildRunId} AND ${notInArray(runs.status, [...unsettledStatuses])})`
              )
            )
          )
          .returning({ id: missions.id })

        if (claimed.length > 0) return { _tag: 'Claimed' as const }

        const [held] = yield* tx
          .select({ runId: missions.pmChildRunId })
          .from(missions)
          .where(eq(missions.id, missionId))
          .limit(1)

        return { _tag: 'HeldBy' as const, runId: held?.runId ?? '' }
      })
    ),
  releaseMissionPm: (lease, { missionId, childRunId }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* requirePm(tx, lease, missionId)

          const released = yield* tx
            .update(missions)
            .set({ pmChildRunId: null })
            .where(and(eq(missions.id, missionId), eq(missions.pmChildRunId, childRunId)))
            .returning({ id: missions.id })

          if (released.length > 0) yield* endPmTurnsHeldByIn(tx, childRunId, 'The PM released the Mission')

          return { released: released.length > 0 }
        })
      )
      .pipe(noticed)
})
