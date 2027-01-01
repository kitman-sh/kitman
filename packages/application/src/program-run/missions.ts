import type { ReleaseTrigger } from '@kitman/core/release-trigger'
import {
  changeRequests,
  changeRequestTasks,
  eventSequences,
  members,
  missions,
  pmRuns,
  repoBindings,
  runs,
  tasks,
  teamDeliverySettings,
  teams,
  visions
} from '@kitman/db'
import {
  readableMission,
  readableRun,
  readableRunAs,
  readableTeam,
  readableVision,
  type TeamReaderValue
} from '@kitman/db/team-reader'
import { and, desc, eq, gte, inArray, isNull, ne, notExists, notInArray, or, sql, type SQL } from 'drizzle-orm'
import { currentDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import { linked } from '../change-request-tasks'
import { ApplicationError, ApplicationNotFoundError } from '../errors'
import { lockLeasedEventWaits } from '../event-waits'
import { type DeliveryGrantRow, liveDeliveryGrantIn } from '../mission-delivery-grant'
import { deliveryOwnerOf } from '../notifications'
import { runSubjectsIn } from '../run-events'
import { idleNowIn, recoverIn, runsThatRecoveredIn } from '../run-idle'
import type { Transaction } from '../program-journal'
import { missionBranchTriggerIn, repositoriesMergedIn, resolveReleaseTriggerIn } from '../release-trigger'
import { endPmTurnsHeldByIn, pmReleasedReason } from './pm-turn'
import { reopenPmTurnsIn } from './pm-turn-reopen'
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
  readonly proposalRevision?: number
  readonly planRunId?: string
}

export type PmMissionWithPermissions = PmMission & {
  /** The Mission's own branch its Tasks merge into, when it has one. */
  readonly targetBranch?: string
  /** Its done Tasks over all of them, canceled and duplicate ones left out. */
  readonly progress: { readonly completed: number; readonly total: number }
  readonly releaseTrigger: ReleaseTrigger
  /** Once every Task is done: where its Tasks merged into its branch, and what already delivers the branch there. */
  readonly branchRepositories?: readonly BranchRepository[]
  /** How far its live delivery grant lets its PM deliver; left out when none is live. */
  readonly deliveryGrant?: {
    readonly ceiling: DeliveryGrantRow['ceiling']
    readonly deployTargets: readonly string[]
  }
  /** The Deploy Targets, in order, of each repository of its work that the Delivery Owner may see. */
  readonly repositoryDeployTargets?: readonly RepositoryDeployTargets[]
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

export type RunRecoveryOutcome = 'recovered' | 'not_idle' | 'already_recovered'

/** Refusals of a Run no longer running, paused or closed: nothing left for the PM to recover. */
const notIdleCodes: ReadonlySet<string> = new Set(['run_not_recoverable', 'run_closed'])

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
   * A `childRunId` that is not the calling Run's Child Run is not_found, and a settled one is child_run_settled. Claiming
   * gives `childRunId` the turn on each open Question that went to a person while the Mission had no PM.
   */
  readonly claimMissionPm: (
    lease: ProgramLease,
    claim: { readonly missionId: string; readonly childRunId: string }
  ) => Effect.Effect<MissionPmClaim, Error>
  /**
   * Recovers a Run of the Mission Kitman reported idle, as `runs.recover` does, acting as the calling Run. Only the
   * Mission's driving Child Run may; any other is refused with not_the_pm, and a Run of another Mission is not_found.
   * A Run whose record holds a Run's recovery with this `reason` is left as it is: `already_recovered`. One that is no
   * longer running, is paused or closed, is `not_idle`. A Run its Delivery Owner cannot see is not_found.
   */
  readonly recoverRun: (
    lease: ProgramLease,
    request: { readonly missionId: string; readonly runId: string; readonly reason: string }
  ) => Effect.Effect<{ readonly outcome: RunRecoveryOutcome }, Error>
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
  proposalId: missions.proposalId,
  proposalRevision: missions.proposalRevision,
  targetBranch: missions.targetBranch
}

/** Why a PM starts the Run that plans an accepted Mission. */
export const pmPlanPurpose = 'pm:plan'

/** The Loop a PM plans an accepted Mission with. */
const pmPlanLoop = 'plan'

// Drizzle leaves a one-table select's columns unqualified, which inside this subquery would name plan_run's.
const missionColumn = (column: string) => sql`${missions}.${sql.identifier(column)}`

/**
 * The latest top-level Plan Run any PM Run started for the Mission that `person` may read. Any Loop may start a Run with
 * the PM's purpose, so its starter must be a PM Run, also one of a Vision the Mission has since left.
 */
const planRunIdOf = (person: string | undefined) =>
  sql<
    string | null
  >`(SELECT plan_run.id FROM ${runs} AS plan_run WHERE plan_run.workspace_id = ${missionColumn('workspace_id')} AND plan_run.parent_run_id IS NULL AND plan_run.loop_id = ${pmPlanLoop} AND plan_run.purpose = ${pmPlanPurpose} AND plan_run.context_json -> 'mission' ->> 'id' = ${missionColumn('id')} AND EXISTS (SELECT 1 FROM ${pmRuns} AS pm_run WHERE pm_run.run_id = plan_run.started_by_run_id AND pm_run.workspace_id = plan_run.workspace_id) AND ${readableRunAs('plan_run', { person })} ORDER BY plan_run.created_at DESC, plan_run.id DESC LIMIT 1)`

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
  readonly proposalRevision: number | null
  readonly planRunId: string | null
  readonly targetBranch: string | null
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
  ...(row.proposalId === null ? undefined : { proposalId: row.proposalId }),
  ...(row.proposalRevision === null ? undefined : { proposalRevision: row.proposalRevision }),
  ...(row.planRunId === null ? undefined : { planRunId: row.planRunId })
})

const notThePm = (missionId: string, what: string) =>
  new ApplicationError('not_the_pm', `Only the current PM Run of Mission ${missionId} may ${what}`)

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

/** The Run in the caller's Workspace and a Team its Delivery Owner can see, with that reader; any other is not found. */
export const requireReadableRun = (tx: Transaction, caller: typeof runs.$inferSelect, runId: string) =>
  Effect.gen(function* () {
    const notFound = new ApplicationNotFoundError(`Run ${runId} not found`)

    const [target] = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.workspaceId, caller.workspaceId)))
      .limit(1)

    if (target === undefined) return yield* notFound

    const reader = yield* readerOf(tx, caller)

    if (!reader.member) return yield* notFound

    if (target.teamId === null) return { target, reader }

    const [team] = yield* tx
      .select({ id: teams.id })
      .from(teams)
      .where(and(eq(teams.id, target.teamId), readableTeam(teams.id, { person: reader.person })))
      .limit(1)

    if (team === undefined) return yield* notFound

    return { target, reader }
  })

const visibleTo = (workspaceId: string, person: string | undefined, where: SQL | undefined) =>
  and(
    eq(missions.workspaceId, workspaceId),
    where,
    readableMission(missions.id, { person }),
    or(isNull(missions.visionId), readableVision(missions.visionId, { person }))
  )

export const visibleMissions = (
  tx: Transaction,
  workspaceId: string,
  person: string | undefined,
  where: SQL | undefined
) =>
  tx
    .select(missionColumns)
    .from(missions)
    .where(visibleTo(workspaceId, person, where))
    .orderBy(missions.createdAt, missions.id)

/** `visibleMissions`, each with its Plan Run. */
const visibleMissionsWithPlan = (
  tx: Transaction,
  workspaceId: string,
  person: string | undefined,
  where: SQL | undefined
) =>
  tx
    .select({ ...missionColumns, planRunId: planRunIdOf(person).as('plan_run_id') })
    .from(missions)
    .where(visibleTo(workspaceId, person, where))
    .orderBy(missions.createdAt, missions.id)

const landLoop = 'land'

type BranchRepository = {
  readonly repoBindingId: string
  /** When Release runs for the work there, as the Mission's, its Tasks' Team's or the Workspace's setting says. */
  readonly releaseTrigger: ReleaseTrigger
  readonly openDelivery?: string
  /** The open ChangeRequest that delivers the branch there, which a Land continues in that ChangeRequest's Team. */
  readonly changeRequestId?: string
}

/**
 * The repositories `reader` may see where the Mission's work reached `branch`, directly or through a Milestone's branch,
 * and it is not the default branch; each with the Land Run that will still merge it, if any.
 * A held Land merges nothing, and one that already merged delivers no Task finished since.
 */
const branchRepositoriesOf = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly missionId: string; readonly branch: string },
  reader: TeamReaderValue
) =>
  Effect.gen(function* () {
    const { workspaceId, missionId, branch } = scope
    const worked = yield* repositoriesMergedIn(tx, workspaceId, missionId)

    if (worked.length === 0) return []

    const candidates = yield* tx
      .select({ repoBindingId: repoBindings.id, defaultBranch: repoBindings.defaultTargetBranch })
      .from(repoBindings)
      .where(
        and(
          eq(repoBindings.workspaceId, workspaceId),
          inArray(repoBindings.id, worked),
          ne(repoBindings.defaultTargetBranch, branch),
          readableTeam(repoBindings.teamId, reader)
        )
      )
      .orderBy(repoBindings.id)

    const merged = (yield* Effect.forEach(candidates, candidate =>
      Effect.map(
        missionBranchTriggerIn(
          tx,
          { workspaceId, projectId: missionId, repoBindingId: candidate.repoBindingId, branch },
          reader
        ),
        resolved => (resolved === undefined ? [] : [{ ...candidate, releaseTrigger: resolved.trigger.trigger }])
      )
    )).flat()

    if (merged.length === 0) return []

    const openLands = yield* tx
      .select({ id: runs.id, repoBindingId: runs.repoBindingId })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, workspaceId),
          eq(runs.loopId, landLoop),
          inArray(
            runs.repoBindingId,
            merged.map(row => row.repoBindingId)
          ),
          inArray(runs.status, [...unsettledStatuses]),
          sql`${runs.inputJson} ->> 'source' = ${branch}`,
          sql`${runs.inputJson} ->> 'hold' is distinct from 'true'`,
          notExists(
            tx
              .select({ id: changeRequests.id })
              .from(changeRequests)
              .where(
                and(
                  eq(changeRequests.workspaceId, workspaceId),
                  readableTeam(changeRequests.teamId, reader),
                  eq(changeRequests.repoBindingId, runs.repoBindingId),
                  eq(changeRequests.sourceBranch, branch),
                  eq(changeRequests.status, 'merged'),
                  gte(changeRequests.mergedAt, runs.createdAt)
                )
              )
          ),
          readableRun(reader)
        )
      )
      .orderBy(runs.id)

    const openDeliveries = yield* tx
      .select({
        id: changeRequests.id,
        repoBindingId: changeRequests.repoBindingId,
        targetBranch: changeRequests.targetBranch
      })
      .from(changeRequests)
      .where(
        and(
          eq(changeRequests.workspaceId, workspaceId),
          inArray(
            changeRequests.repoBindingId,
            merged.map(row => row.repoBindingId)
          ),
          eq(changeRequests.sourceBranch, branch),
          eq(changeRequests.status, 'open'),
          sql`coalesce((${changeRequests.providerMetadataJson} ->> 'forked')::boolean, false) = false`,
          readableTeam(changeRequests.teamId, reader)
        )
      )
      .orderBy(desc(changeRequests.createdAt), desc(changeRequests.id))

    return merged.map(({ repoBindingId, defaultBranch, releaseTrigger }): BranchRepository => {
      const land = openLands.find(run => run.repoBindingId === repoBindingId)

      const delivering = openDeliveries.find(
        change => change.repoBindingId === repoBindingId && change.targetBranch === defaultBranch
      )

      return {
        repoBindingId,
        releaseTrigger,
        ...(land === undefined ? undefined : { openDelivery: `Land Run ${land.id}` }),
        ...(delivering === undefined ? undefined : { changeRequestId: delivering.id })
      }
    })
  })

type RepositoryDeployTargets = { readonly repoBindingId: string; readonly deployTargets: readonly string[] }

/**
 * The Deploy Targets, in order, of each repository `reader` may see that a Task of the Mission, a ChangeRequest of one
 * or of the Mission's own branch, or a Team of its Tasks works in.
 */
const repositoryDeployTargetsOf = (
  tx: Transaction,
  scope: { readonly workspaceId: string; readonly missionId: string; readonly branch: string | null },
  reader: TeamReaderValue
) => {
  const { workspaceId, missionId, branch } = scope
  const inMission = and(eq(tasks.missionId, missionId), eq(tasks.workspaceId, workspaceId))
  const missionTeams = tx.select({ teamId: tasks.teamId }).from(tasks).where(inMission)

  return tx
    .select({ repoBindingId: repoBindings.id, deployTargets: repoBindings.deployTargetsJson })
    .from(repoBindings)
    .where(
      and(
        eq(repoBindings.workspaceId, workspaceId),
        readableTeam(repoBindings.teamId, reader),
        or(
          inArray(repoBindings.id, tx.select({ id: tasks.repoBindingId }).from(tasks).where(inMission)),
          inArray(repoBindings.teamId, missionTeams),
          inArray(
            repoBindings.id,
            tx
              .select({ id: teamDeliverySettings.defaultRepoBindingId })
              .from(teamDeliverySettings)
              .where(inArray(teamDeliverySettings.teamId, missionTeams))
          ),
          inArray(
            repoBindings.id,
            tx
              .select({ id: changeRequests.repoBindingId })
              .from(changeRequestTasks)
              .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
              .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
              .where(and(linked, inMission))
          ),
          branch === null
            ? undefined
            : inArray(
                repoBindings.id,
                tx
                  .select({ id: changeRequests.repoBindingId })
                  .from(changeRequests)
                  .where(and(eq(changeRequests.workspaceId, workspaceId), eq(changeRequests.sourceBranch, branch)))
              )
        )
      )
    )
    .orderBy(repoBindings.id)
}

/** Locks the Mission and checks `run` is its current PM Run, which alone may do `what`. */
export const lockMissionAsPm = (
  tx: Transaction,
  run: { readonly id: string; readonly workspaceId: string },
  missionId: string,
  what: string
) =>
  Effect.gen(function* () {
    const [mission] = yield* tx
      .select({ pmRunId: missions.pmRunId, visionId: missions.visionId, visionPmRunId: visions.pmRunId })
      .from(missions)
      .leftJoin(visions, eq(visions.id, missions.visionId))
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, run.workspaceId)))
      .for('no key update', { of: missions })
      .limit(1)

    if (mission === undefined) return yield* notThePm(missionId, what)

    const pmRunId = mission.visionId === null ? mission.pmRunId : mission.visionPmRunId

    if (pmRunId !== run.id) return yield* notThePm(missionId, what)
  })

/** Locks the Mission and checks the leased Run is its current PM Run. */
const requirePm = (tx: Transaction, lease: ProgramLease, missionId: string) =>
  Effect.gen(function* () {
    const { run } = yield* requireRunLease(tx, lease)

    yield* lockMissionAsPm(tx, run, missionId, 'change who drives it')

    return run
  })

/**
 * Whether any of `runIds` is a PM Run of the Mission, or of its Vision, any that ever drove it as `pm_runs` holds, or a
 * Child Run of one.
 */
export const anyPmRunOfIn = (
  tx: Pick<Transaction, 'select'>,
  workspaceId: string,
  missionId: string,
  runIds: readonly string[]
) =>
  Effect.gen(function* () {
    if (runIds.length === 0) return false

    const [mission] = yield* tx
      .select({ visionId: missions.visionId })
      .from(missions)
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, workspaceId)))
      .limit(1)

    if (mission === undefined) return false

    const named = yield* tx
      .select({ id: runs.id, parentRunId: runs.parentRunId })
      .from(runs)
      .where(and(inArray(runs.id, [...runIds]), eq(runs.workspaceId, workspaceId)))

    const candidates = named.flatMap(run => (run.parentRunId === null ? [run.id] : [run.id, run.parentRunId]))

    if (candidates.length === 0) return false

    const [pm] = yield* tx
      .select({ runId: pmRuns.runId })
      .from(pmRuns)
      .where(
        and(
          inArray(pmRuns.runId, candidates),
          or(
            eq(pmRuns.missionId, missionId),
            mission.visionId === null ? undefined : eq(pmRuns.visionId, mission.visionId)
          )
        )
      )
      .limit(1)

    return pm !== undefined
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

        const rows = yield* visibleMissionsWithPlan(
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
          ? yield* visibleMissionsWithPlan(tx, run.workspaceId, reader.person, eq(missions.id, missionId))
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

        const [progress] = yield* tx
          .select({
            completed: sql<number>`count(*) filter (where ${tasks.stateCategory} = 'completed')::int`,
            total: sql<number>`count(*)::int`
          })
          .from(tasks)
          .where(and(eq(tasks.missionId, missionId), notInArray(tasks.stateCategory, ['canceled', 'duplicate'])))

        const releaseTrigger = yield* resolveReleaseTriggerIn(tx, {
          workspaceId: run.workspaceId,
          projectId: missionId
        })

        const finished = progress !== undefined && progress.total > 0 && progress.completed === progress.total

        const branchRepositories =
          row.targetBranch === null || !finished
            ? undefined
            : yield* branchRepositoriesOf(
                tx,
                { workspaceId: run.workspaceId, missionId, branch: row.targetBranch },
                { person: reader.person }
              )

        const grant = yield* liveDeliveryGrantIn(tx, {
          workspaceId: run.workspaceId,
          missionId,
          now: yield* currentDate,
          lock: false,
          ...(run.loopId === 'pm-mission' ? { completedScope: { kind: 'pm_mission_landed' as const, run } } : undefined)
        })

        const repositoryDeployTargets = yield* repositoryDeployTargetsOf(
          tx,
          { workspaceId: run.workspaceId, missionId, branch: row.targetBranch },
          { person: reader.person }
        )

        return {
          ...mission,
          ...(row.targetBranch === null ? undefined : { targetBranch: row.targetBranch }),
          ...(branchRepositories === undefined ? undefined : { branchRepositories }),
          ...(grant === undefined
            ? undefined
            : { deliveryGrant: { ceiling: grant.ceiling, deployTargets: grant.deployTargetsJson } }),
          repositoryDeployTargets,
          progress: { completed: progress?.completed ?? 0, total: progress?.total ?? 0 },
          releaseTrigger: releaseTrigger.trigger,
          may: { updateTargetDate: leadOrAdmin, moveGateToPickup: mayStartGate && row.gateTaskId !== null }
        }
      })
    ),
  recoverRun: (lease, { missionId, runId, reason }) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const { run: caller } = yield* requireRunLease(tx, lease)

        const [mission] = yield* tx
          .select({ pmChildRunId: missions.pmChildRunId })
          .from(missions)
          .where(and(eq(missions.id, missionId), eq(missions.workspaceId, caller.workspaceId)))
          .limit(1)

        if (mission?.pmChildRunId !== caller.id)
          return yield* new ApplicationError(
            'not_the_pm',
            `Only the Child Run driving Mission ${missionId} may recover its Runs`
          )

        const { target } = yield* requireReadableRun(tx, caller, runId)

        if ((yield* runSubjectsIn(tx, target)).missionId !== missionId)
          return yield* new ApplicationNotFoundError(`Run ${runId} of Mission ${missionId} not found`)

        if (!(yield* idleNowIn(tx, runId))) return { outcome: 'not_idle' as const }

        if (yield* anyPmRunOfIn(tx, caller.workspaceId, missionId, yield* runsThatRecoveredIn(tx, runId, reason)))
          return { outcome: 'already_recovered' as const }

        const recovery = yield* recoverIn(tx, runId, reason, { actorType: 'agent', actorId: `run:${caller.id}` }).pipe(
          Effect.catchIf(
            error => error instanceof ApplicationError && notIdleCodes.has(error.code),
            () => Effect.succeed({ outcome: 'not_idle' as const })
          )
        )

        return { outcome: recovery.outcome }
      })
    ),
  claimMissionPm: (lease, { missionId, childRunId }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          // Before the Run's own lock, in delivery's order: reopening a turn records an Event.
          yield* lockLeasedEventWaits(tx, lease.workUnitId)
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

          if (claimed.length > 0) {
            yield* reopenPmTurnsIn(tx, run, missionId, childRunId)

            return { _tag: 'Claimed' as const }
          }

          const [held] = yield* tx
            .select({ runId: missions.pmChildRunId })
            .from(missions)
            .where(eq(missions.id, missionId))
            .limit(1)

          return { _tag: 'HeldBy' as const, runId: held?.runId ?? '' }
        })
      )
      .pipe(noticed),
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

          if (released.length > 0) yield* endPmTurnsHeldByIn(tx, childRunId, pmReleasedReason)

          return { released: released.length > 0 }
        })
      )
      .pipe(noticed)
})
