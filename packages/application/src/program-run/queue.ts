import {
  ClassifierNeeds,
  firstHoldToEnd,
  harnessesThatCanRun,
  loginNeeds,
  JudgementNeeds,
  offeredChoice,
  projectNeeds,
  type AgentChoice,
  type BuildPlatform,
  type PolicyLevel,
  type ProjectPlatform,
  type RunSandbox,
  type RunWaiting,
  type StepNeeds
} from '@kitman/core'
import { resourcePool, type ResourceClass } from '@kitman/core/resource-class'
import {
  claimRankOf,
  queuePlaces,
  reasonBesideSlots,
  reasonWithSlotsHeld,
  slotsHeld,
  diskLowWords,
  givenBackWords,
  hostPressureWords,
  keepsBeingGivenBack,
  type HeldUnderPressure,
  updateDrainWords,
  unseenWorkWords,
  type ClaimTurn,
  type FullRunner,
  type HeldSlots,
  type QueuePlace
} from '@kitman/core/run-queue'
import {
  kitVersions,
  members,
  missionMembers,
  missions,
  runnerWorkspaceAttachments,
  runs,
  runVerifications,
  stepAttempts,
  teamMembers,
  teams,
  visionMembers,
  visions,
  workUnits,
  type ProgramStepLaunch,
  type WorkUnitKind
} from '@kitman/db'
import { readableMission, readableRun, readableTeam, readableVision, TeamReader } from '@kitman/db/team-reader'
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  not,
  notExists,
  notInArray,
  or,
  sql,
  type SQL
} from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { KitmanDbValue } from '../db'
import { awaitsDeployApproval } from '../named-deploys'
import { awaitsRefusedPush } from './refused-push'
import { attachedWork, unpausedRun } from '../runner-eligibility'
import {
  ableRunners,
  acceptingReplicasOf,
  admitsClaimFor,
  agentStepCapabilities,
  agentStepEnvironment,
  agentStepNeedColumns,
  agentStepRunSandbox,
  captureNeed,
  claimantsOf,
  drainingForUpdate,
  heldBackByHostPressure,
  pausedForDiskLow,
  poolOf,
  drainWaits,
  onlineRunnersIn,
  openNetwork,
  ranOutAtMib,
  runsHeldBy,
  takesBesideSlots,
  takesNeed,
  unrunnable,
  verificationNeed,
  verificationNeedColumns,
  type HeldRun,
  type OnlineRunner,
  type WorkNeed
} from '../runner-fit'
import { parkedOnQuestion } from './agent-steps'
import { liveHolds, openChoices, passedOver, quotaWait, stepChoices } from './quota-wait'
import {
  claimHoursPerPriorityLevel,
  claimLatestOverdue,
  claimPriority,
  claimQueued,
  claimServed,
  claimShips
} from './shared'

type QueueEntry = Extract<RunWaiting, { kind: 'queue' }>

const launchedChoice = sql`jsonb_build_array(jsonb_strip_nulls(jsonb_build_object(
  'harness', ${stepAttempts.launchJson}->'harness',
  'model', ${stepAttempts.launchJson}->'model'
)))`

/** What an agent Step may launch on, as `offeredAttempt` reads its choices. */
export const launchable = sql<readonly AgentChoice[]>`CASE
  WHEN ${stepAttempts.startedAt} IS NOT NULL AND ${workUnits.leaseId} IS NULL THEN ${launchedChoice}
  ELSE coalesce(${stepAttempts.launchJson}->'choices', ${launchedChoice})
END`

/** The title the Run's Kit version declares for its Loop, else the Loop's id. */
const loopTitle = sql<string>`coalesce(jsonb_path_query_first(${kitVersions.declarationsJson}, '$.loops[*] ? (@.id == $loop)', jsonb_build_object('loop', ${runs.loopId}::text)) ->> 'title', ${runs.loopId})`

const stepLaunch = (row: {
  readonly choices: readonly AgentChoice[]
  readonly failedToStart: NonNullable<ProgramStepLaunch['failedToStart']> | null
  readonly cannotServe: NonNullable<ProgramStepLaunch['cannotServe']> | null
}) => ({
  choices: row.choices,
  ...(row.failedToStart === null ? undefined : { failedToStart: row.failedToStart }),
  ...(row.cannotServe === null ? undefined : { cannotServe: row.cannotServe })
})

const needsOf = (
  row: Parameters<typeof loginNeeds>[0] & {
    readonly toolless: boolean | null
    readonly isClassifier: boolean | null
    readonly stepPlatform: ProjectPlatform | null
    readonly runSandbox: RunSandbox | null
  }
): StepNeeds => ({
  ...(row.toolless === true ? (row.isClassifier === true ? ClassifierNeeds : JudgementNeeds) : undefined),
  ...projectNeeds(row.stepPlatform),
  ...(row.runSandbox === null || row.finishedWork ? undefined : { sandbox: row.runSandbox }),
  ...loginNeeds(row)
})

const heldUnder = ({
  takesWork,
  hostPressure
}: ReturnType<typeof heldBackByHostPressure>[number]): HeldUnderPressure => {
  if (!takesWork) return 'new work'

  return hostPressure.some(({ code }) => code === 'memory_short') ? 'work that needs an Environment' : 'compute work'
}

const workNeed = (
  row: Parameters<typeof stepLaunch>[0] & {
    readonly kind: Exclude<WorkUnitKind, 'embedding'>
    readonly sandbox: string | null
    readonly toolless: boolean | null
    readonly isClassifier: boolean | null
    readonly appliesChange: boolean
    readonly usesSurfaces: boolean
    readonly finishedWork: boolean
    readonly onSubscription: boolean
    readonly subscriptionsBlockedBy: PolicyLevel | null
    readonly secrets: readonly string[]
    readonly inRepository: boolean
    readonly captures: boolean
    readonly openNetwork: boolean
    readonly deploy: boolean
    readonly deployCommand: boolean
    readonly deployScriptFound: boolean
    readonly measure: boolean
    readonly resolve: boolean
    readonly versions: boolean
    readonly compare: boolean
    readonly surfaces: boolean
    readonly profileChange: boolean
    readonly releaseBuild: boolean
    readonly command: boolean
    readonly profile: boolean
    readonly heldWork: boolean
    readonly profileOnly: boolean
    readonly resourceClass: ResourceClass
    readonly requestedByUserId: string | null
    readonly stepPlatform: ProjectPlatform | null
    readonly verificationPlatform: ProjectPlatform | null
    readonly runSandbox: RunSandbox | null
    readonly buildPlatform: BuildPlatform | null
    readonly emulatesBuild: boolean
    readonly namedDeploy: Parameters<typeof verificationNeed>[0]['namedDeploy']
    readonly outOfMemory: Parameters<typeof verificationNeed>[0]['outOfMemory']
    readonly ranOutAtMib: number | null
  }
): WorkNeed => {
  const ranOut = row.ranOutAtMib === null ? undefined : { ranOutAtMib: row.ranOutAtMib }

  switch (row.kind) {
    case 'orchestration':
      return { kind: 'orchestration', openNetwork: row.openNetwork, environment: 'programs', ...ranOut }
    case 'agent_step': {
      if (row.captures) return captureNeed

      const environment = agentStepEnvironment(row)

      return {
        kind: 'agent_step',
        pool: resourcePool(row.resourceClass),
        choices: openChoices(stepLaunch(row)),
        sandbox: row.sandbox,
        capabilities: agentStepCapabilities(row),
        projectPlatform: row.stepPlatform,
        ...(row.toolless === true ? { toolless: true } : undefined),
        ...(row.isClassifier === true ? { toollessMode: true } : undefined),
        ...(environment.environment === undefined ? undefined : ranOut),
        ...environment,
        ...agentStepRunSandbox(row),
        ...loginNeeds(row)
      }
    }

    case 'verification':
      return verificationNeed(row)
  }
}

/** The Workspaces each personal Runner of `online` is attached to. */
const attachmentsOf = (db: KitmanDbValue, online: readonly OnlineRunner[]) =>
  Effect.gen(function* () {
    const personal = [
      ...new Set(online.flatMap(runner => (runner.personalOwnerUserId === undefined ? [] : [runner.id])))
    ]

    const rows =
      personal.length === 0
        ? []
        : yield* db
            .select({
              runnerId: runnerWorkspaceAttachments.runnerId,
              workspaceId: runnerWorkspaceAttachments.workspaceId
            })
            .from(runnerWorkspaceAttachments)
            .where(inArray(runnerWorkspaceAttachments.runnerId, personal))

    const attached = new Map<string, ReadonlySet<string>>()

    for (const row of rows)
      attached.set(row.runnerId, new Set([...(attached.get(row.runnerId) ?? []), row.workspaceId]))

    return attached
  })

/**
 * The Runs' work that waits for a Runner slot, each with its place among the work its Runners claim with it: its
 * Team's, and any other an accepting Runner able to run it would also claim, in its Workspace or another one a personal
 * Runner serves. A dev version's work counts only for its author's own work, as only their personal Runner takes it.
 * Only work the TeamReader may read is counted; where a Runner also claims work they cannot, the reason says so. A
 * place is the order claims follow at `now`, not a promise of which Runner takes it.
 */
export const queuedWork = (db: KitmanDbValue, runIds: readonly string[], now: Date) =>
  Effect.gen(function* () {
    const reader = yield* TeamReader

    // Only a running Run's work queues, and planning the read of the queue is costly.
    const workspaces = yield* db
      .selectDistinct({ id: runs.workspaceId })
      .from(runs)
      .where(and(inArray(runs.id, [...runIds]), eq(runs.status, 'running')))

    if (workspaces.length === 0) return new Map<string, QueueEntry[]>()

    const readerIsMember =
      reader === undefined
        ? sql<boolean>`true`
        : reader.person === undefined
          ? sql<boolean>`false`
          : sql<boolean>`EXISTS (SELECT 1 FROM ${members} WHERE ${members.organizationId} = ${workUnits.workspaceId} AND ${members.userId} = ${reader.person})`

    const queuedIn = (inWorkspaces: SQL | undefined) =>
      db
        .select({
          id: workUnits.id,
          runId: runs.id,
          workspaceId: workUnits.workspaceId,
          teamId: workUnits.teamId,
          devFor: kitVersions.deployedForUserId,
          devIn: kitVersions.workspaceId,
          devStatus: kitVersions.status,
          kind: sql<Exclude<WorkUnitKind, 'embedding'>>`${workUnits.kind}`.as('kind'),
          claims: workUnits.leaseAttempt,
          claimRank: workUnits.claimRank,
          ships: claimShips,
          priority: claimPriority,
          hoursPerPriorityLevel: claimHoursPerPriorityLevel,
          queuedInWorkspace: claimQueued(now),
          servedInWorkspace: claimServed(now),
          latestOverdue: claimLatestOverdue(now),
          overdueSince: workUnits.overdueSince,
          rootRunCreatedAt: workUnits.rootRunCreatedAt,
          createdAt: workUnits.createdAt,
          loopId: runs.loopId,
          loopTitle,
          step: stepAttempts.stepKey,
          check: runVerifications.step,
          choices: launchable,
          failedToStart: sql<NonNullable<
            ProgramStepLaunch['failedToStart']
          > | null>`${stepAttempts.launchJson}->'failedToStart'`,
          cannotServe: sql<NonNullable<
            ProgramStepLaunch['cannotServe']
          > | null>`${stepAttempts.launchJson}->'cannotServe'`,
          sandbox: sql<string | null>`${stepAttempts.launchJson}->>'sandbox'`,
          ...agentStepNeedColumns,
          captures: sql<boolean>`${stepAttempts.captureJson} IS NOT NULL`,
          toolless: sql<
            boolean | null
          >`(${stepAttempts.launchJson}->'untrustedEvidence' IS NOT NULL OR (${stepAttempts.launchJson}->>'toolless')::boolean IS TRUE)`,
          isClassifier: sql<boolean | null>`((${stepAttempts.launchJson}->>'toolless')::boolean IS TRUE)`,
          openNetwork,
          ranOutAtMib,
          readable: sql<boolean>`${readableRun(reader) ?? sql`true`}`,
          readerIsMember,
          ...verificationNeedColumns
        })
        .from(workUnits)
        .innerJoin(runs, eq(runs.id, workUnits.runId))
        .leftJoin(kitVersions, eq(kitVersions.id, runs.kitVersionId))
        .leftJoin(stepAttempts, eq(stepAttempts.id, workUnits.id))
        .leftJoin(runVerifications, eq(runVerifications.id, workUnits.id))
        .where(
          and(
            inWorkspaces,
            sql`${workUnits.status} = 'active'`,
            eq(runs.status, 'running'),
            unpausedRun(workUnits.runId),
            or(isNull(workUnits.leaseExpiresAt), lte(workUnits.leaseExpiresAt, now)),
            or(
              ne(workUnits.kind, 'agent_step'),
              and(
                eq(stepAttempts.status, 'waiting'),
                isNotNull(stepAttempts.deferredName),
                isNull(stepAttempts.waitingFor),
                notExists(parkedOnQuestion(db))
              )
            ),
            not(awaitsDeployApproval(workUnits.id)),
            not(awaitsRefusedPush(workUnits.id))
          )
        )

    const toQueued = (found: Effect.Success<ReturnType<typeof queuedIn>>) =>
      found.map(({ queuedInWorkspace, servedInWorkspace, latestOverdue, loopId, loopTitle: title, ...row }) => ({
        ...row,
        loop: { id: loopId, title },
        throughput: { queued: queuedInWorkspace, served: servedInWorkspace, latestOverdue },
        rank: claimRankOf(row.claimRank, row.ships),
        heldFor: row.devStatus === 'dev' ? row.devFor : null,
        heldIn: row.devStatus === 'dev' ? row.devIn : null
      }))

    const wanted = new Set(runIds)
    const workspaceIds = workspaces.map(workspace => workspace.id)
    const own = toQueued(yield* queuedIn(inArray(workUnits.workspaceId, workspaceIds)))
    const ownOnline = yield* onlineRunnersIn(db, own, now)
    const ownWorkspaces = [...ownOnline.keys()]

    // A personal Runner claims, in one order, what it reaches at home and its owner's work where it is attached.
    const personal = [...ownOnline.values()].flat().filter(runner => runner.personalOwnerUserId !== undefined)
    const ownAttachments = yield* attachmentsOf(db, personal)

    const homesElsewhere = [...new Set(personal.map(runner => runner.workspaceId))].filter(
      id => !ownWorkspaces.includes(id)
    )

    const attachedElsewhere = [...new Map(personal.map(runner => [runner.id, runner])).values()].flatMap(runner =>
      runner.personalOwnerUserId === undefined ||
      [...(ownAttachments.get(runner.id) ?? [])].every(id => ownWorkspaces.includes(id))
        ? []
        : [attachedWork(runner.id, runner.personalOwnerUserId, workUnits)]
    )

    const elsewhere =
      homesElsewhere.length === 0 && attachedElsewhere.length === 0
        ? []
        : toQueued(
            yield* queuedIn(
              and(
                notInArray(workUnits.workspaceId, ownWorkspaces),
                or(
                  ...(homesElsewhere.length === 0 ? [] : [inArray(workUnits.workspaceId, homesElsewhere)]),
                  ...attachedElsewhere
                )
              )
            )
          )

    const queued = [...own, ...elsewhere]

    type Queued = (typeof queued)[number]

    const onlineIn: ReadonlyMap<string, readonly OnlineRunner[]> =
      elsewhere.length === 0 ? ownOnline : new Map([...ownOnline, ...(yield* onlineRunnersIn(db, elsewhere, now))])

    const allOnline = [...onlineIn.values()].flat()
    const onlineIds = [...new Set(allOnline.map(runner => runner.id))]

    const holds =
      onlineIds.length > 0 && queued.some(row => row.kind === 'agent_step') ? yield* liveHolds(db, onlineIds, now) : []

    const readQuotaUntil = (row: Queued) => {
      const need = workNeed(row)

      if (need.kind !== 'agent_step') return undefined
      const launch = stepLaunch(row)
      const choices = stepChoices(launch)
      const claimants = claimantsOf(onlineIn.get(row.workspaceId) ?? [], row, need)

      const holdsOn = (runner: (typeof claimants)[number]) => [
        ...holds.filter(hold => hold.runnerId === runner.id),
        ...passedOver(launch, now)
      ]

      const runnableOn = (runner: (typeof claimants)[number]) => harnessesThatCanRun(runner.capabilities, needsOf(row))

      if (claimants.some(runner => offeredChoice(runnableOn(runner), choices, holdsOn(runner)) !== undefined))
        return undefined

      const first = claimants
        .flatMap(runner => firstHoldToEnd(runnableOn(runner), choices, holdsOn(runner)) ?? [])
        .toSorted((a, b) => a.until.localeCompare(b.until))[0]

      return first?.reason === 'out_of_quota' ? first.until : quotaWait(launch, now)?.toISOString()
    }

    const quotaUntilById = new Map<string, string | undefined>()

    const quotaUntilOf = (row: Queued) => {
      if (!quotaUntilById.has(row.id)) quotaUntilById.set(row.id, readQuotaUntil(row))

      return quotaUntilById.get(row.id)
    }

    const ableById = new Map<string, readonly OnlineRunner[]>()

    const ableOf = (row: Queued) => {
      const known = ableById.get(row.id)

      if (known !== undefined) return known
      const able = ableRunners(onlineIn.get(row.workspaceId) ?? [], row, workNeed(row))

      ableById.set(row.id, able)

      return able
    }

    /** Whether `runner`, which reaches the work, would claim it now: it takes work, and a Harness Hold leaves a choice open. */
    const claimsOn = (row: Queued, runner: OnlineRunner) => {
      const need = workNeed(row)

      if (!admitsClaimFor(runner, need)) return false

      if (need.kind !== 'agent_step') return true
      const launch = stepLaunch(row)

      return (
        offeredChoice(harnessesThatCanRun(runner.capabilities, needsOf(row)), stepChoices(launch), [
          ...holds.filter(hold => hold.runnerId === runner.id),
          ...passedOver(launch, now)
        ]) !== undefined
      )
    }

    /** Whether a Runner that takes work would claim `row` beside its slots, so it waits for none and holds none back. */
    const needsNoSlot = (row: Queued) => {
      const need = workNeed(row)

      return ableOf(row).some(runner => admitsClaimFor(runner, need) && takesBesideSlots(runner, need))
    }

    const sameLane = (row: Queued, other: Queued) =>
      row.workspaceId === other.workspaceId &&
      row.teamId === other.teamId &&
      (other.heldFor === null || other.heldFor === row.heldFor)

    /** Whether a Runner that would claim `row` would also claim `other` now. */
    const sharesClaimingRunner = (row: Queued, other: Queued) => {
      const need = workNeed(row)
      const others = ableOf(other)

      return ableOf(row).some(runner => {
        const same = others.find(each => each.id === runner.id)

        return admitsClaimFor(runner, need) && same !== undefined && claimsOn(other, same)
      })
    }

    /** Which of a Runner's claims takes `row`: one for a slot of its pool, or one of those beside the slots, whatever its pool. */
    const claimTaking = (row: Queued) => {
      const beside = needsNoSlot(row)

      if (row.namedDeploy !== null) return beside ? 'deploy' : 'held-deploy'

      if (!beside) return resourcePool(row.resourceClass)
      const need = workNeed(row)

      return need.kind === 'verification' && need.unnamedDeploy === true ? 'unnamed-deploy' : 'resolve'
    }

    const competes = (row: Queued, other: Queued) =>
      other.id === row.id ||
      (claimTaking(row) === claimTaking(other) &&
        ((sameLane(row, other) && quotaUntilOf(other) === undefined) || sharesClaimingRunner(row, other)))

    // As a claim names its holder: in another Workspace only to its members, and in a private Team only to its own.
    const seenBy = (row: Queued, other: Queued) =>
      other.id === row.id || (other.readable && (other.workspaceId === row.workspaceId || other.readerIsMember))

    const competitorsOf = (row: Queued) => queued.filter(other => seenBy(row, other) && competes(row, other))

    const servedWorkspaces = elsewhere.length === 0 ? ownAttachments : yield* attachmentsOf(db, allOnline)

    const workspacesOf = (runner: OnlineRunner) => [runner.workspaceId, ...(servedWorkspaces.get(runner.id) ?? [])]

    const everyServed = [...new Set(allOnline.flatMap(workspacesOf))]

    const memberOf =
      reader === undefined
        ? undefined
        : new Set(
            reader.person === undefined || everyServed.length === 0
              ? []
              : (yield* db
                  .select({ workspaceId: members.organizationId })
                  .from(members)
                  .where(and(eq(members.userId, reader.person), inArray(members.organizationId, everyServed)))).map(
                  row => row.workspaceId
                )
          )

    const unreadable =
      reader === undefined || everyServed.length === 0
        ? { teams: [], contexts: [] }
        : {
            teams: yield* db
              .select({ id: teams.id, workspaceId: teams.organizationId })
              .from(teams)
              .where(
                and(
                  inArray(teams.organizationId, everyServed),
                  eq(teams.visibility, 'private'),
                  not(readableTeam(teams.id, reader) ?? sql`true`)
                )
              ),
            // A Run with no Task is read only with its Run Context's Mission and Vision.
            contexts: [
              ...(yield* db
                .select({ id: missions.id, workspaceId: missions.workspaceId })
                .from(missions)
                .where(
                  and(
                    inArray(missions.workspaceId, everyServed),
                    eq(missions.visibility, 'private'),
                    not(readableMission(missions.id, reader) ?? sql`true`)
                  )
                )),
              ...(yield* db
                .select({ id: visions.id, workspaceId: visions.workspaceId })
                .from(visions)
                .where(
                  and(
                    inArray(visions.workspaceId, everyServed),
                    eq(visions.visibility, 'private'),
                    not(readableVision(visions.id, reader) ?? sql`true`)
                  )
                ))
            ]
          }

    const owners = [...new Set(allOnline.flatMap(runner => runner.personalOwnerUserId ?? []))]
    const unreadableIds = [...unreadable.teams, ...unreadable.contexts].map(scope => scope.id)

    const ownerMemberships =
      owners.length === 0 || unreadableIds.length === 0
        ? []
        : [
            ...(yield* db
              .select({ scopeId: teamMembers.teamId, userId: teamMembers.userId })
              .from(teamMembers)
              .where(and(inArray(teamMembers.userId, owners), inArray(teamMembers.teamId, unreadableIds)))),
            ...(yield* db
              .select({ scopeId: missionMembers.missionId, userId: missionMembers.userId })
              .from(missionMembers)
              .where(and(inArray(missionMembers.userId, owners), inArray(missionMembers.missionId, unreadableIds)))),
            ...(yield* db
              .select({ scopeId: visionMembers.visionId, userId: visionMembers.userId })
              .from(visionMembers)
              .where(and(inArray(visionMembers.userId, owners), inArray(visionMembers.visionId, unreadableIds))))
          ]

    const ownerReads = (runner: OnlineRunner, scopeId: string) =>
      ownerMemberships.some(each => each.scopeId === scopeId && each.userId === runner.personalOwnerUserId)

    /**
     * Whether `runner` serves work the reader of `row` cannot see. Read from what it serves and whom its owner may read,
     * never from what waits there, so the caveat does not tell whether a private Team, Mission or Vision has work queued.
     */
    const servesUnseen = (row: Queued, runner: OnlineRunner) => {
      if (memberOf === undefined) return false
      const ownersOnly = runner.reach.ownRunsOnly

      return workspacesOf(runner).some(workspaceId => {
        if (workspaceId !== row.workspaceId)
          return (
            !memberOf.has(workspaceId) ||
            [...unreadable.teams, ...unreadable.contexts].some(scope => scope.workspaceId === workspaceId)
          )

        const servesTeam = (teamId: string) =>
          ownersOnly ? ownerReads(runner, teamId) : runner.reach.teams === 'every' || runner.reach.teams.has(teamId)

        return (
          unreadable.teams.some(
            team => team.workspaceId === workspaceId && team.id !== row.teamId && servesTeam(team.id)
          ) ||
          unreadable.contexts.some(
            context => context.workspaceId === workspaceId && (!ownersOnly || ownerReads(runner, context.id))
          )
        )
      })
    }

    const unseenBy = (row: Queued) => [
      ...new Set(
        ableOf(row)
          .filter(runner => admitsClaimFor(runner, workNeed(row)) && servesUnseen(row, runner))
          .map(runner => runner.name)
      )
    ]

    const withUnseenWork = (reason: string, runners: readonly string[]) =>
      runners.length === 0 ? reason : `${reason}; ${unseenWorkWords(runners)}`

    const placesByLane = new Map<string, ReturnType<typeof queuePlaces>>()
    const byRun = new Map<string, QueueEntry[]>()

    const unrunnableOf = (row: Queued) => {
      const why = unrunnable(onlineIn.get(row.workspaceId) ?? [], row, workNeed(row))?.why

      return why === undefined ? undefined : { unrunnable: why }
    }

    const drainingFor = new Map<
      QueueEntry,
      { readonly runners: ReturnType<typeof drainingForUpdate>; readonly work: Queued }
    >()

    const acceptingReplicas = yield* acceptingReplicasOf(db, onlineIds, now)

    /** What the next claim of the Runners that would claim `row` takes first: overdue work, while any of them would. */
    const turnFor = (row: Queued): ClaimTurn => {
      const turns = ableOf(row).flatMap(runner =>
        (acceptingReplicas.get(runner.id) ?? []).map(replica => replica.pools[resourcePool(row.resourceClass)].turn)
      )

      return turns.length > 0 && turns.every(turn => turn === 'in_progress') ? 'in_progress' : 'overdue'
    }

    const fullRunnersOf = (
      row: Queued
    ): readonly { readonly id: string; readonly name: string; readonly held: HeldSlots }[] => {
      if (needsNoSlot(row)) return []
      const need = workNeed(row)

      const taking = ableRunners(onlineIn.get(row.workspaceId) ?? [], row, need).filter(runner =>
        takesNeed(runner, need)
      )

      const full = taking.flatMap(runner => {
        const held = slotsHeld(acceptingReplicas.get(runner.id) ?? [], poolOf(need))

        return held === undefined ? [] : [{ id: runner.id, name: runner.name, held }]
      })

      return full.length > 0 && full.length === taking.length ? full : []
    }

    // As a claim names its holder: only in the waiting Run's Workspace, and in a private Team only its own.
    const seenFrom = (work: Queued) => (run: HeldRun) =>
      run.workspaceId === work.workspaceId && (run.teamId === null || run.teamId === work.teamId || !run.privateTeam)

    const fullOfRow = new Map(
      queued.flatMap(row => (wanted.has(row.runId) ? [[row.id, fullRunnersOf(row)] as const] : []))
    )

    const slotHolders = yield* runsHeldBy(
      db,
      [...new Set([...fullOfRow.values()].flat().map(runner => runner.id))],
      now
    )

    const namedFullRunnersOf = (row: Queued): readonly FullRunner[] =>
      (fullOfRow.get(row.id) ?? []).map(({ id, name, held: { pool, runIds, slots, runs } }) => ({
        name,
        pool,
        slots,
        runs,
        heldBy: drainWaits(
          (slotHolders.get(id) ?? []).filter(run => runIds.includes(run.runId)),
          seenFrom(row)
        ).waitingFor
      }))

    for (const row of queued) {
      if (!wanted.has(row.runId)) continue

      const quotaUntil = quotaUntilOf(row)
      const competitors = competitorsOf(row)

      const turn = turnFor(row)

      const lane = [turn, ...competitors.map(other => other.id).toSorted()].join(' ')

      const places = placesByLane.get(lane) ?? queuePlaces(now, competitors, turn)

      placesByLane.set(lane, places)

      const place = places.get(row.id)

      if (place === undefined) continue

      const { movesUpAt, slotByAgingAt, ...placed }: QueuePlace = needsNoSlot(row)
        ? {
            position: place.position,
            reason: reasonBesideSlots(place.position),
            ...(place.ahead === undefined ? undefined : { ahead: place.ahead })
          }
        : place

      const unseenRunners = unseenBy(row)

      const entry: QueueEntry = {
        kind: 'queue',
        name: row.step ?? row.check ?? 'program',
        workUnitId: row.id,
        rank: row.rank,
        ...placed,
        reason: withUnseenWork(reasonWithSlotsHeld(placed.reason, namedFullRunnersOf(row)), unseenRunners),
        ...(unseenRunners.length === 0 ? undefined : { unseenWork: true }),
        ...(movesUpAt === undefined ? undefined : { movesUpAt: movesUpAt.toISOString() }),
        ...(slotByAgingAt === undefined ? undefined : { slotByAgingAt: slotByAgingAt.toISOString() }),
        ...unrunnableOf(row),
        ...(quotaUntil === undefined ? undefined : { quotaUntil }),
        // Only a check: other work gives its slot back as it waits, such as on a Question.
        ...(row.kind === 'verification' && keepsBeingGivenBack(row.claims)
          ? { givenBack: givenBackWords(row.claims) }
          : undefined)
      }

      const need = workNeed(row)
      const online = onlineIn.get(row.workspaceId) ?? []
      const diskLowRunners = entry.unrunnable === undefined ? pausedForDiskLow(online, row, need) : []

      const cpuThrottled = new Set(
        (fullOfRow.get(row.id) ?? []).flatMap(runner => (runner.held.cpuThrottled === true ? [runner.id] : []))
      )

      const pressuredRunners =
        entry.unrunnable === undefined ? heldBackByHostPressure(online, row, need, cpuThrottled) : []

      const withDiskLow: QueueEntry = {
        ...entry,
        ...(diskLowRunners.length > 0 ? { diskLow: diskLowWords(diskLowRunners) } : undefined),
        ...(pressuredRunners.length > 0
          ? {
              hostPressure: hostPressureWords(
                pressuredRunners.map(runner => ({
                  name: runner.name,
                  holds: heldUnder(runner),
                  pressure: runner.hostPressure
                }))
              )
            }
          : undefined)
      }

      const draining = entry.unrunnable === undefined ? drainingForUpdate(online, row, need) : []

      if (draining.length > 0) drainingFor.set(withDiskLow, { runners: draining, work: row })

      byRun.set(row.runId, [...(byRun.get(row.runId) ?? []), withDiskLow])
    }

    if (drainingFor.size === 0) return byRun

    const held = yield* runsHeldBy(
      db,
      [...new Set([...drainingFor.values()].flatMap(({ runners }) => runners.map(runner => runner.id)))],
      now
    )

    const withDrains = (entry: QueueEntry): QueueEntry => {
      const draining = drainingFor.get(entry)

      if (draining === undefined) return entry

      const { work } = draining

      const seen = seenFrom(work)

      return {
        ...entry,
        updating: updateDrainWords(
          draining.runners.flatMap(runner =>
            runner.updateDrain === undefined
              ? []
              : [{ name: runner.name, ...runner.updateDrain, ...drainWaits(held.get(runner.id) ?? [], seen) }]
          )
        )
      }
    }

    return new Map([...byRun].map(([runId, entries]) => [runId, entries.map(withDrains)] as const))
  })
