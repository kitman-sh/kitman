import { createId, defaultDeployTarget, type DeployTargetRunning, type Event } from '@kitman/core'
import { redactCredentials } from '@kitman/core/redaction'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import {
  changeRequests,
  changeRequestTasks,
  events,
  missionDeliveryGrantActs,
  missionDeliveryGrants,
  missions,
  questions,
  releaseCommits,
  releases,
  repoBindings,
  runIntegrationBranches,
  runs,
  runVerifications,
  stepAttempts,
  tasks,
  teamDeliverySettings,
  visions,
  workspaceReleaseSettings
} from '@kitman/db'
import { and, asc, desc, eq, gte, inArray, isNull, lte, notExists, notInArray, type SQL, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { missionEndedReason } from '@kitman/tasks/domain'
import { landingOf } from './change-request-ready'
import { linked, tasksOf } from './change-request-tasks'
import { runningOn } from './deploy-records'
import { type DeliverySettings, deliverySettingsIn, scopedTaskIdsIn } from './delivery-settings'
import { DeliveryGrantRequired } from './errors'
import { deployTargetRead, isDeployVerification } from './named-deploys'
import { deliveryOwnerOf } from './notifications'
import type { Transaction } from './program-journal'
import { decodeCatchUp } from './program-run/forge-effects'
import { deliveriesOnto, mergeRevisionsOf, releasedRevisionsIn, resolveReleaseTriggerIn } from './release-trigger'
import { runSubjectsIn } from './run-events'
import { teamDelivery } from './team-delivery'

type RunRow = typeof runs.$inferSelect

type QuestionRow = typeof questions.$inferSelect

export type DeliveryGrantRow = typeof missionDeliveryGrants.$inferSelect

type ActRow = typeof missionDeliveryGrantActs.$inferSelect

export type DeliveryAct = ActRow['act']

export type DeliveryActOutcome = ActRow['outcome']

/** What allows a merge, tag or deploy; only one under a `grant` is recorded as an act, to settle once it ends. */
export type DeliveryAuthorization =
  | { readonly kind: 'unscoped' | 'auto' | 'non_default_allowed' | 'human' }
  | { readonly kind: 'grant'; readonly grant: DeliveryGrantRow; readonly actId: string }

export type DeliveryActRequest = {
  readonly run: RunRow
  readonly act: DeliveryAct
  readonly stepKey: string
  readonly repoBindingId?: string | undefined
  readonly target?: string | undefined
  readonly tag?: string | undefined
  readonly changeRequestId?: string | undefined
  /** The ChangeRequest's head to merge. */
  readonly head?: string | undefined
  readonly sourceBranch?: string | undefined
  readonly targetBranch?: string | undefined
  readonly defaultBranch?: string | undefined
  /** The commit to tag. */
  readonly revision?: string | undefined
  /** What the tag would ship; left out, a grant does not cover it, as it could be another Mission's work. */
  readonly ships?: ShippedCommits | undefined
}

/** The commits a tag or deploy ships, and the branches their work was merged into. */
export type ShippedCommits = {
  readonly branches: readonly string[]
  readonly commits: readonly string[]
  /** False when the forge listed only some. */
  readonly complete: boolean
}

const mergeStep = /(^|\/)merge(#\d+)?$/u

const mergeGrantFallbackStep = /(^|\/)merge-grant-fallback(#\d+)?$/u

const releaseApproveStep = /(^|\/)approve(#\d+)?\/ask(:\d+)?$/u

const releaseSetApproveStep = /(^|\/)setApproved(#\d+)?\/ask$/u

const tagGrantFallbackStep = /(?:^|\/)publish(?:#\d+)?\/grant-fallback:(.+)$/u

const deployGrantFallbackStep = /(?:^|\/)run(?:#\d+)?\/grant-fallback:(.+)$/u

const promoteStep = /(?:^|\/)promote:(.+)$/u

export const isMergeQuestion = (stepKey: string) => mergeStep.test(stepKey) || mergeGrantFallbackStep.test(stepKey)

export const isReleaseApproval = (stepKey: string) => releaseApproveStep.test(stepKey)

export const isReleaseSetApproval = (stepKey: string) => releaseSetApproveStep.test(stepKey)

/** The tag a `publish/grant-fallback:<tag>` Question is about. */
export const tagOfGrantFallback = (stepKey: string) => tagGrantFallbackStep.exec(stepKey)?.[1]

/** The Deploy Target a `run/grant-fallback:<target>` Question is about. */
export const targetOfGrantFallback = (stepKey: string) => deployGrantFallbackStep.exec(stepKey)?.[1]

/** The Deploy Target a `promote:<target>` Question is about. */
export const targetOfPromotion = (stepKey: string) => promoteStep.exec(stepKey)?.[1]

const inputOf = (run: Pick<RunRow, 'inputJson'>) => (RuntimeType.isJsonObject(run.inputJson) ? run.inputJson : {})

const sameRevision = (left: string | undefined, right: string | undefined) =>
  left !== undefined && left !== '' && left.toLowerCase() === right?.toLowerCase()

/**
 * Whether a person started the Run themselves. A Run their agent started names them as its starter too, so only
 * `inputGivenBy`, which admission sets for a signed-in person alone, tells the two apart.
 */
export const isHumanStartedRun = (
  run: Pick<RunRow, 'parentRunId' | 'startedByRunId' | 'contextJson' | 'triggerJson'>
) =>
  run.parentRunId === null &&
  run.startedByRunId === null &&
  run.contextJson?.startedBy?.kind === 'person' &&
  RuntimeType.isString(run.triggerJson.metadata?.['inputGivenBy'])

/** Whether a person asked for the top-level Run themselves: started, retried or released it, with any Input. */
export const isPersonStartedRun = (run: Parameters<typeof isHumanStartedRun>[0]) =>
  isHumanStartedRun(run) ||
  (run.parentRunId === null &&
    run.startedByRunId === null &&
    (run.triggerJson.metadata?.['startedByPerson'] === true ||
      run.triggerJson.metadata?.['releaseNowByHuman'] === true))

/**
 * Whether a person started the Release or Release Set themselves, directly or with Release now. An Event starts the
 * latter's Run, so admission marks it `releaseNowByHuman` when a person, and no agent, asked for it.
 */
export const isHumanStartedReleaseRun = (
  run: Pick<RunRow, 'loopId' | 'parentRunId' | 'startedByRunId' | 'contextJson' | 'triggerJson'>
) =>
  (run.loopId === 'release' || run.loopId === 'release-set') &&
  run.parentRunId === null &&
  run.startedByRunId === null &&
  (isHumanStartedRun(run) || run.triggerJson.metadata?.['releaseNowByHuman'] === true)

/**
 * Whether a person started the Release to deploy a tag an earlier one published, directly or with Release now; with
 * `tag`, that one.
 */
export const isHumanStartedContinuesRelease = (
  run: Parameters<typeof isHumanStartedReleaseRun>[0] & Pick<RunRow, 'inputJson'>,
  tag?: string
) => {
  const { continues } = inputOf(run)
  const continuesTag = RuntimeType.isJsonObject(continues) ? continues.tag : undefined

  return (
    run.loopId === 'release' &&
    isHumanStartedReleaseRun(run) &&
    RuntimeType.isString(continuesTag) &&
    continuesTag.length > 0 &&
    (tag === undefined || continuesTag === tag)
  )
}

export const pmReleasePurpose = 'pm:release'

const terminalRunStatuses = ['completed', 'failed', 'canceled', 'expired'] as const

const terminalRunStatusSet: ReadonlySet<string> = new Set(terminalRunStatuses)

/** Narrows when a `completed` Mission's still-unrevoked grant stays valid: only for the completing merge's Release. */
export type CompletedMissionGrantScope =
  | {
      readonly kind: 'release_run'
      readonly run: RunRow
      readonly act?: 'tag' | 'deploy' | 'deploy_plan' | undefined
      readonly repoBindingId?: string | undefined
      readonly revision?: string | undefined
      readonly tag?: string | undefined
    }
  | { readonly kind: 'pm_mission_landed'; readonly run: RunRow }

const completingMergeOfIn = (
  tx: Transaction,
  {
    workspaceId,
    missionId,
    repoBindingId,
    revision
  }: {
    readonly workspaceId: string
    readonly missionId: string
    readonly repoBindingId: string
    readonly revision: string
  }
) =>
  Effect.gen(function* () {
    const [merged] = yield* tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .innerJoin(changeRequestTasks, eq(changeRequestTasks.changeRequestId, changeRequests.id))
      .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
      .innerJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
      .innerJoin(missions, eq(missions.id, tasks.missionId))
      .leftJoin(
        teamDeliverySettings,
        and(
          eq(teamDeliverySettings.workspaceId, missions.workspaceId),
          eq(teamDeliverySettings.teamId, sql`COALESCE(${changeRequests.teamId}, ${tasks.teamId})`)
        )
      )
      .leftJoin(workspaceReleaseSettings, eq(workspaceReleaseSettings.workspaceId, missions.workspaceId))
      .where(
        and(
          linked,
          eq(changeRequests.workspaceId, workspaceId),
          eq(changeRequests.repoBindingId, repoBindingId),
          eq(tasks.missionId, missionId),
          eq(changeRequests.status, 'merged'),
          isNull(changeRequests.revertedAt),
          eq(changeRequests.targetBranch, repoBindings.defaultTargetBranch),
          sql`lower(${changeRequests.mergeRevision}) = ${revision.toLowerCase()}`,
          sql`COALESCE(${missions.releaseTrigger}, ${teamDeliverySettings.releaseTrigger}, ${workspaceReleaseSettings.releaseTrigger}) = 'manual'`
        )
      )
      .limit(1)

    if (merged !== undefined) return true

    const [landed] = yield* tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, workspaceId),
          eq(events.eventType, 'mission.land_merged'),
          eq(events.sourceKind, 'domain'),
          sql`${events.correlationJson}->>'missionId' = ${missionId}`,
          sql`${events.payloadJson}->>'releaseTrigger' = 'manual'`,
          sql`${events.payloadJson}->>'repoBindingId' = ${repoBindingId}`,
          sql`lower(${events.payloadJson}->>'revision') = ${revision.toLowerCase()}`,
          sql`COALESCE(${events.payloadJson}->>'alreadyReleased', 'false') = 'false'`
        )
      )
      .limit(1)

    return landed !== undefined
  })

const hasUnreleasedCompletingMergeIn = (
  tx: Transaction,
  { workspaceId, missionId }: { readonly workspaceId: string; readonly missionId: string }
) =>
  Effect.gen(function* () {
    const [merged] = yield* tx
      .select({ id: changeRequests.id })
      .from(changeRequests)
      .innerJoin(changeRequestTasks, eq(changeRequestTasks.changeRequestId, changeRequests.id))
      .innerJoin(tasks, eq(tasks.id, changeRequestTasks.taskId))
      .innerJoin(repoBindings, eq(repoBindings.id, changeRequests.repoBindingId))
      .innerJoin(missions, eq(missions.id, tasks.missionId))
      .leftJoin(
        teamDeliverySettings,
        and(
          eq(teamDeliverySettings.workspaceId, missions.workspaceId),
          eq(teamDeliverySettings.teamId, sql`COALESCE(${changeRequests.teamId}, ${tasks.teamId})`)
        )
      )
      .leftJoin(workspaceReleaseSettings, eq(workspaceReleaseSettings.workspaceId, missions.workspaceId))
      .where(
        and(
          linked,
          eq(changeRequests.workspaceId, workspaceId),
          eq(tasks.missionId, missionId),
          eq(changeRequests.status, 'merged'),
          isNull(changeRequests.revertedAt),
          sql`${changeRequests.mergeRevision} IS NOT NULL AND ${changeRequests.mergeRevision} <> ''`,
          eq(changeRequests.targetBranch, repoBindings.defaultTargetBranch),
          sql`COALESCE(${missions.releaseTrigger}, ${teamDeliverySettings.releaseTrigger}, ${workspaceReleaseSettings.releaseTrigger}) = 'manual'`,
          notExists(
            tx
              .select({ id: releases.id })
              .from(releases)
              .innerJoin(releaseCommits, eq(releaseCommits.releaseId, releases.id))
              .where(
                and(
                  eq(releases.repoBindingId, changeRequests.repoBindingId),
                  eq(releases.prerelease, false),
                  sql`lower(${releaseCommits.revision}) = lower(${changeRequests.mergeRevision})`
                )
              )
          )
        )
      )
      .limit(1)

    if (merged !== undefined) return true

    const [landed] = yield* tx
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, workspaceId),
          eq(events.eventType, 'mission.land_merged'),
          eq(events.sourceKind, 'domain'),
          sql`${events.correlationJson}->>'missionId' = ${missionId}`,
          sql`${events.payloadJson}->>'releaseTrigger' = 'manual'`,
          sql`COALESCE(${events.payloadJson}->>'alreadyReleased', 'false') = 'false'`,
          sql`COALESCE(${events.payloadJson}->>'repoBindingId', '') <> ''`,
          sql`COALESCE(${events.payloadJson}->>'revision', '') <> ''`,
          sql`NOT EXISTS (
            SELECT 1 FROM ${releases}
            INNER JOIN ${releaseCommits} ON ${releaseCommits.releaseId} = ${releases.id}
            WHERE ${releases.repoBindingId} = ${events.payloadJson}->>'repoBindingId'
              AND ${releases.prerelease} = false
              AND lower(${releaseCommits.revision}) = lower(${events.payloadJson}->>'revision')
          )`
        )
      )
      .limit(1)

    return landed !== undefined
  })

const isCompletingMergeReleaseIn = (
  tx: Transaction,
  {
    workspaceId,
    missionId,
    releaseRun,
    act,
    repoBindingId: requestedRepo,
    revision: requestedRevision,
    tag: requestedTag
  }: {
    readonly workspaceId: string
    readonly missionId: string
    readonly releaseRun: RunRow
    readonly act?: 'tag' | 'deploy' | 'deploy_plan' | undefined
    readonly repoBindingId?: string | undefined
    readonly revision?: string | undefined
    readonly tag?: string | undefined
  }
) =>
  Effect.gen(function* () {
    if (
      releaseRun.workspaceId !== workspaceId ||
      releaseRun.loopId !== 'release' ||
      releaseRun.purpose !== pmReleasePurpose ||
      terminalRunStatusSet.has(releaseRun.status) ||
      releaseRun.startedByRunId === null ||
      releaseRun.startKey === null
    )
      return false

    const input = inputOf(releaseRun)
    const repoBindingId = RuntimeType.isString(input.repoBindingId) ? input.repoBindingId : undefined
    const revision = RuntimeType.isString(input.revision) ? input.revision : undefined

    if (repoBindingId === undefined || repoBindingId === '' || revision === undefined || revision === '') return false

    const [starter] = yield* tx
      .select()
      .from(runs)
      .where(
        and(eq(runs.id, releaseRun.startedByRunId), eq(runs.workspaceId, workspaceId), eq(runs.loopId, 'pm-mission'))
      )
      .limit(1)

    if (starter === undefined) return false

    if ((yield* runSubjectsIn(tx, starter)).missionId !== missionId) return false

    const owner = deliveryOwnerOf(starter)

    if (owner === undefined) return false

    if (releaseRun.startKey !== `owner:${owner}:pm-release:${missionId}:${repoBindingId}:${revision}`) return false

    if (act === 'tag') {
      if (requestedRepo !== repoBindingId || !sameRevision(requestedRevision, revision)) return false
    } else if (act === 'deploy') {
      if (requestedRepo !== repoBindingId || requestedTag === undefined || requestedTag === '') return false

      const [published] = yield* tx
        .select({ runId: releases.runId })
        .from(releases)
        .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.tag, requestedTag)))
        .limit(1)

      if (published?.runId !== releaseRun.id) return false
    } else if (act === 'deploy_plan') {
      if (requestedRepo !== repoBindingId) return false

      if (requestedTag !== undefined && requestedTag !== '') {
        const [published] = yield* tx
          .select({ runId: releases.runId })
          .from(releases)
          .where(and(eq(releases.repoBindingId, repoBindingId), eq(releases.tag, requestedTag)))
          .limit(1)

        if (published?.runId !== releaseRun.id) return false
      }
    } else {
      return false
    }

    return yield* completingMergeOfIn(tx, { workspaceId, missionId, repoBindingId, revision })
  })

const completedScopeAllowedIn = (
  tx: Transaction,
  {
    workspaceId,
    missionId,
    completedScope
  }: {
    readonly workspaceId: string
    readonly missionId: string
    readonly completedScope: CompletedMissionGrantScope
  }
) => {
  if (completedScope.kind === 'pm_mission_landed')
    return completedScope.run.loopId === 'pm-mission'
      ? hasUnreleasedCompletingMergeIn(tx, { workspaceId, missionId })
      : Effect.succeed(false)

  return isCompletingMergeReleaseIn(tx, {
    workspaceId,
    missionId,
    releaseRun: completedScope.run,
    act: completedScope.act,
    repoBindingId: completedScope.repoBindingId,
    revision: completedScope.revision,
    tag: completedScope.tag
  })
}

const repoBindingOfRun = (run: RunRow) => {
  const input = inputOf(run)

  return run.repoBindingId ?? (RuntimeType.isString(input.repoBindingId) ? input.repoBindingId : undefined)
}

const tagOfRun = (run: RunRow) => {
  const { tag } = inputOf(run)

  return RuntimeType.isString(tag) && tag.trim() !== '' ? tag.trim() : undefined
}

/** The `CompletedMissionGrantScope` for a Run reading grant context (e.g. a Release or its child Deploy). */
export const completedScopeForRunIn = (tx: Transaction, run: RunRow) =>
  Effect.gen(function* () {
    if (run.loopId === 'release')
      return {
        kind: 'release_run',
        run,
        act: 'deploy_plan',
        repoBindingId: repoBindingOfRun(run),
        tag: tagOfRun(run)
      } as const

    if (run.loopId !== 'deploy' || run.parentRunId === null) return undefined

    const [parent] = yield* tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, run.parentRunId), eq(runs.workspaceId, run.workspaceId), eq(runs.loopId, 'release')))
      .limit(1)

    return parent === undefined
      ? undefined
      : ({
          kind: 'release_run',
          run: parent,
          act: 'deploy',
          repoBindingId: repoBindingOfRun(run),
          tag: tagOfRun(run)
        } as const)
  })

const completedScopeForRequestIn = (
  tx: Transaction,
  request: Pick<DeliveryActRequest, 'run' | 'act' | 'repoBindingId' | 'revision' | 'tag'>
) =>
  Effect.gen(function* () {
    if (request.act === 'merge') return undefined

    if (request.act === 'tag')
      return request.run.loopId === 'release'
        ? ({
            kind: 'release_run',
            run: request.run,
            act: 'tag',
            repoBindingId: request.repoBindingId,
            revision: request.revision
          } as const)
        : undefined

    const scope = yield* completedScopeForRunIn(tx, request.run)

    return scope?.kind === 'release_run'
      ? { ...scope, act: 'deploy' as const, repoBindingId: request.repoBindingId, tag: request.tag }
      : undefined
  })

/**
 * The Mission's grant that holds at `now`: neither revoked nor expired, of a Mission that has not ended (or, for a
 * `completed` Mission, only when `completedScope` proves the act belongs to the completing merge's Release). A
 * revocation under way is waited for, so none that has committed is missed, unless `lock` is false, for a read that
 * allows nothing.
 */
export const liveDeliveryGrantIn = (
  tx: Transaction,
  {
    workspaceId,
    missionId,
    now,
    lock = true,
    completedScope
  }: {
    readonly workspaceId: string
    readonly missionId: string
    readonly now: Date
    readonly lock?: boolean
    readonly completedScope?: CompletedMissionGrantScope | undefined
  }
) =>
  Effect.gen(function* () {
    const live = tx
      .select({ grant: missionDeliveryGrants, missionStatus: missions.status })
      .from(missionDeliveryGrants)
      .innerJoin(missions, eq(missions.id, missionDeliveryGrants.missionId))
      .where(
        and(
          eq(missionDeliveryGrants.workspaceId, workspaceId),
          eq(missionDeliveryGrants.missionId, missionId),
          sql`${missionDeliveryGrants.revokedAt} IS NULL`,
          sql`(${missionDeliveryGrants.expiresAt} IS NULL OR ${missionDeliveryGrants.expiresAt} > ${now.toISOString()}::timestamptz)`,
          completedScope === undefined
            ? notInArray(missions.status, ['completed', 'canceled'])
            : sql`${missions.status} <> 'canceled'`
        )
      )
      .limit(1)

    const [row] = yield* lock ? live.for('share', { of: missionDeliveryGrants }) : live

    if (row === undefined) return undefined

    if (row.missionStatus !== 'completed') return row.grant

    if (completedScope === undefined || row.grant.ceiling === 'merge') return undefined

    return (yield* completedScopeAllowedIn(tx, { workspaceId, missionId, completedScope })) ? row.grant : undefined
  })

/**
 * Closes a `completed` Mission's still-unrevoked delivery grant when a `pm:release` Run or `pm-mission` Run ends and no
 * other `pm:release` Run for the Mission remains unsettled. Explicit revocations are preserved because only
 * `revokedAt IS NULL` is updated.
 */
export const closeCompletedMissionGrantIfDoneIn = (tx: Transaction, settledRun: RunRow, at: Date) =>
  Effect.gen(function* () {
    const isPmRelease = settledRun.loopId === 'release' && settledRun.purpose === pmReleasePurpose
    const isPmMission = settledRun.loopId === 'pm-mission'

    if (!isPmRelease && !isPmMission) return

    const { missionId } = yield* runSubjectsIn(tx, settledRun)

    if (missionId === undefined) return

    const [mission] = yield* tx
      .select({ status: missions.status })
      .from(missions)
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, settledRun.workspaceId)))
      .limit(1)

    if (mission?.status !== 'completed') return

    const [other] = yield* tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, settledRun.workspaceId),
          eq(runs.loopId, 'release'),
          eq(runs.purpose, pmReleasePurpose),
          notInArray(runs.status, [...terminalRunStatuses]),
          sql`${runs.id} <> ${settledRun.id}`,
          sql`(
            ${runs.contextJson}->'mission'->>'id' = ${missionId}
            OR EXISTS (
              SELECT 1 FROM ${tasks}
              WHERE ${tasks.id} = ${runs.taskId} AND ${tasks.missionId} = ${missionId}
            )
          )`
        )
      )
      .limit(1)

    if (other !== undefined) return

    yield* tx
      .update(missionDeliveryGrants)
      .set({ revokedAt: at, revokedByUserId: null, revokedReason: missionEndedReason })
      .where(
        and(
          eq(missionDeliveryGrants.workspaceId, settledRun.workspaceId),
          eq(missionDeliveryGrants.missionId, missionId),
          isNull(missionDeliveryGrants.revokedAt)
        )
      )
  })

export const grantCovers = (
  grant: Pick<DeliveryGrantRow, 'ceiling' | 'deployTargetsJson'>,
  { act, target }: { readonly act: DeliveryAct; readonly target?: string | undefined }
) => {
  switch (act) {
    case 'merge':
      return true
    case 'tag':
      return grant.ceiling !== 'merge'
    case 'deploy':
      return grant.ceiling === 'deploy' && target !== undefined && grant.deployTargetsJson.includes(target)
  }
}

/** The Runs above `run` in its Workspace, its parent first, at most `maxDepth` of them. */
export const ancestorRunsIn = (tx: Transaction, run: RunRow, maxDepth = 4) =>
  Effect.gen(function* () {
    const ancestors: RunRow[] = []
    let { parentRunId } = run

    while (parentRunId !== null && ancestors.length < maxDepth) {
      const [parent] = yield* tx
        .select()
        .from(runs)
        .where(and(eq(runs.id, parentRunId), eq(runs.workspaceId, run.workspaceId)))
        .limit(1)

      if (parent === undefined) break
      ancestors.push(parent)
      parentRunId = parent.parentRunId
    }

    return ancestors
  })

/** Whether `candidateHead` is the approved head, or one the Run's own base syncs pushed from it. */
export const isHeadOrOwnCatchUpIn = (tx: Transaction, runId: string, approvedHead: string, candidateHead: string) =>
  Effect.gen(function* () {
    const approved = approvedHead.toLowerCase()
    let at = candidateHead.toLowerCase()

    if (at === approved) return true

    const attempts = yield* tx
      .select({ output: stepAttempts.submittedOutputJson })
      .from(stepAttempts)
      .where(
        and(
          eq(stepAttempts.runId, runId),
          eq(stepAttempts.status, 'completed'),
          sql`${stepAttempts.deferredName} like 'sync/%'`
        )
      )

    const startOf = new Map(
      attempts.flatMap(({ output }) =>
        Option.toArray(decodeCatchUp(RuntimeType.isJsonObject(output) ? output.catchUp : undefined)).map(
          ({ head, from }) => [head.toLowerCase(), from.toLowerCase()] as const
        )
      )
    )

    const passed = new Set<string>()

    while (at !== approved) {
      const from = startOf.get(at)

      if (from === undefined || passed.has(at)) return false
      passed.add(at)
      at = from
    }

    return true
  })

const deliversAlone = (settings: readonly DeliverySettings[], act: DeliveryAct) =>
  settings.every(
    ({ delivery, releaseTrigger }) => delivery === 'auto' && (act === 'merge' || releaseTrigger.trigger !== 'manual')
  )

/** A merge into the Mission's own branch or a plan's, or into any but the default branch where releases are not manual. */
const landsBeforeDefaultIn = (
  tx: Transaction,
  { run, repoBindingId, targetBranch, defaultBranch }: DeliveryActRequest,
  missionId: string,
  ancestors: readonly RunRow[],
  settings: readonly DeliverySettings[]
) =>
  Effect.gen(function* () {
    if (targetBranch === undefined || defaultBranch === undefined || targetBranch === defaultBranch) return false

    if (settings.every(({ releaseTrigger }) => releaseTrigger.trigger !== 'manual')) return true

    const [mission] = yield* tx
      .select({ targetBranch: missions.targetBranch })
      .from(missions)
      .where(and(eq(missions.id, missionId), eq(missions.workspaceId, run.workspaceId)))
      .limit(1)

    if (mission?.targetBranch === targetBranch) return true

    if (repoBindingId === undefined) return false

    const [integration] = yield* tx
      .select({ id: runIntegrationBranches.id })
      .from(runIntegrationBranches)
      .where(
        and(
          eq(runIntegrationBranches.workspaceId, run.workspaceId),
          eq(runIntegrationBranches.repoBindingId, repoBindingId),
          eq(runIntegrationBranches.branch, targetBranch),
          inArray(
            runIntegrationBranches.runId,
            [run, ...ancestors].map(({ id }) => id)
          )
        )
      )
      .limit(1)

    return integration !== undefined
  })

const landingLoops = new Set(['backport', 'conductor', 'land', 'land-epic'])

/** Whether a person started the Conductor to merge, itself or through Loops that each passed `merge` on. */
const toldToMerge = (run: RunRow, ancestors: readonly RunRow[]) => {
  const chain = [run, ...ancestors]
  const root = chain.at(-1)

  return (
    run.loopId === 'conductor' &&
    root !== undefined &&
    isHumanStartedRun(root) &&
    chain.every(link => landingLoops.has(link.loopId) && inputOf(link).merge === true)
  )
}

const answeredByPerson = ({ answerJson }: QuestionRow, value: string) =>
  answerJson !== null &&
  answerJson.value === value &&
  answerJson.answeredByUserId !== undefined &&
  answerJson.answeredByAgent === undefined &&
  answerJson.byAuto !== true &&
  answerJson.byDefault !== true

/** The Run's Questions answered with `value`, whoever answered. */
const answersIn = (tx: Transaction, run: Pick<RunRow, 'workspaceId'>, runId: string, value: string) =>
  tx
    .select()
    .from(questions)
    .where(
      and(
        eq(questions.runId, runId),
        eq(questions.workspaceId, run.workspaceId),
        eq(questions.status, 'answered'),
        sql`${questions.answerJson}->>'value' = ${value}`
      )
    )

/** The Run's Questions a person, and no agent, default or full auto, answered with `value`. */
const personsAnswersIn = (tx: Transaction, run: Pick<RunRow, 'workspaceId'>, runId: string, value: string) =>
  Effect.map(answersIn(tx, run, runId, value), rows => rows.filter(row => answeredByPerson(row, value)))

/** A person's `Merge` on the Run's own Question, which holds for the head it showed alone. */
const approvedHereIn = (tx: Transaction, { run, changeRequestId, head }: DeliveryActRequest) =>
  Effect.gen(function* () {
    if (changeRequestId === undefined || head === undefined || inputOf(run).changeRequestId !== changeRequestId)
      return false

    return (yield* personsAnswersIn(tx, run, run.id, 'Merge')).some(
      ({ stepKey, evidenceJson }) => isMergeQuestion(stepKey) && sameRevision(evidenceJson?.head, head)
    )
  })

/** A person's `Merge it` on the PM's Question about a stuck landing, which the PM then started this Run to carry out. */
const agreedWithPmIn = (tx: Transaction, { run, changeRequestId, head }: DeliveryActRequest) =>
  Effect.gen(function* () {
    const { merge, head: approvedHead } = inputOf(run)

    if (
      run.startedByRunId === null ||
      changeRequestId === undefined ||
      head === undefined ||
      merge !== true ||
      !RuntimeType.isString(approvedHead) ||
      approvedHead === ''
    )
      return false

    const named = changeRequestId.toLowerCase()
    const merges = `It merges ChangeRequest ${changeRequestId} at ${approvedHead}`.toLowerCase()

    const agreed = (yield* personsAnswersIn(tx, run, run.startedByRunId, 'Merge it')).some(
      ({ prompt, evidenceJson }) => {
        const asked = prompt.toLowerCase()

        return asked.includes(merges) || (sameRevision(evidenceJson?.head, approvedHead) && asked.includes(named))
      }
    )

    return agreed && (yield* isHeadOrOwnCatchUpIn(tx, run.id, approvedHead, head))
  })

const DraftedLanding = Schema.Struct({
  drafted: Schema.Struct({ lands: Schema.Struct({ source: Schema.String, target: Schema.String }) })
})

const decodeDraftedLanding = Schema.decodeUnknownOption(DraftedLanding)

/** The branch a Release lands and where, as it was drafted with or as its Input and base branch say. */
const releaseLanding = (release: RunRow, defaultBranch: string) =>
  Option.match(decodeDraftedLanding(release.inputJson), {
    onNone: () => landingOf({ input: release.inputJson, baseBranch: release.baseBranch }, defaultBranch),
    onSome: ({ drafted }) => drafted.lands
  })

const shipsRepository = (releaseSet: RunRow, repoBindingId: string) => {
  const { repositories } = inputOf(releaseSet)

  return (
    Array.isArray(repositories) &&
    repositories.some(entry => RuntimeType.isJsonObject(entry) && entry.repoBindingId === repoBindingId)
  )
}

/** A person's `Approve` of a Release above the Run that lands this ChangeRequest, or of the Release Set it is part of. */
const releaseApprovedIn = (
  tx: Transaction,
  { run, repoBindingId, sourceBranch, targetBranch, defaultBranch }: DeliveryActRequest,
  ancestors: readonly RunRow[]
) =>
  Effect.gen(function* () {
    if (repoBindingId === undefined || defaultBranch === undefined) return false

    for (const [index, release] of ancestors.entries()) {
      if (release.loopId !== 'release') continue

      const landing = releaseLanding(release, defaultBranch)

      if (
        (release.repoBindingId ?? inputOf(release).repoBindingId) !== repoBindingId ||
        landing === undefined ||
        landing.source !== sourceBranch ||
        landing.target !== targetBranch
      )
        continue

      if ((yield* personsAnswersIn(tx, run, release.id, 'Approve')).some(({ stepKey }) => isReleaseApproval(stepKey)))
        return true

      const releaseSet = ancestors[index + 1]

      if (
        releaseSet?.loopId === 'release-set' &&
        shipsRepository(releaseSet, repoBindingId) &&
        (yield* personsAnswersIn(tx, run, releaseSet.id, 'Approve')).some(({ stepKey }) =>
          isReleaseSetApproval(stepKey)
        )
      )
        return true
    }

    return false
  })

const occurrence = /^#\d+$/u

/** Whether what a Step asked about is exactly `name`, asked once or again. */
const isAbout = (asked: string | undefined, name: string) =>
  asked !== undefined && asked.startsWith(name) && (asked === name || occurrence.test(asked.slice(name.length)))

/** An `Approve` a person gave, or that full auto gave in a Release a person started. */
const approves = (answer: QuestionRow, askedBy: RunRow) =>
  answeredByPerson(answer, 'Approve') || (answer.answerJson?.byAuto === true && isHumanStartedReleaseRun(askedBy))

/** An `Approve` of the Release that publishes the tag, of this tag at this revision, or of the Release Set above it. */
const tagApprovedIn = (tx: Transaction, { run, repoBindingId, tag, revision }: DeliveryActRequest) =>
  Effect.gen(function* () {
    if (tag === undefined) return false

    const approvedHere = (yield* answersIn(tx, run, run.id, 'Approve')).some(
      answer =>
        (isReleaseApproval(answer.stepKey) && approves(answer, run)) ||
        (isAbout(tagOfGrantFallback(answer.stepKey), tag) &&
          answeredByPerson(answer, 'Approve') &&
          sameRevision(answer.evidenceJson?.head, revision))
    )

    if (approvedHere) return true

    const [releaseSet] = yield* ancestorRunsIn(tx, run, 1)

    return (
      releaseSet?.loopId === 'release-set' &&
      repoBindingId !== undefined &&
      shipsRepository(releaseSet, repoBindingId) &&
      (yield* answersIn(tx, run, releaseSet.id, 'Approve')).some(
        answer => isReleaseSetApproval(answer.stepKey) && approves(answer, releaseSet)
      )
    )
  })

/**
 * Whether a person's approval of the Release, or of the Release Set above it, covers its deploy: their `Approve`, full
 * auto's in one they started, or having started it to deploy `tag`.
 */
export const humanCoversReleaseDeployIn = (tx: Transaction, release: RunRow, tag?: string) =>
  Effect.gen(function* () {
    if (release.loopId !== 'release') return false

    if (isHumanStartedContinuesRelease(release, tag)) return true

    if (
      (yield* answersIn(tx, release, release.id, 'Approve')).some(
        answer => isReleaseApproval(answer.stepKey) && approves(answer, release)
      )
    )
      return true

    const [releaseSet] = yield* ancestorRunsIn(tx, release, 1)

    return (
      releaseSet?.loopId === 'release-set' &&
      (yield* answersIn(tx, release, releaseSet.id, 'Approve')).some(
        answer => isReleaseSetApproval(answer.stepKey) && approves(answer, releaseSet)
      )
    )
  })

/**
 * The first Deploy Target the Run deploys to, the only one its Release's approval covers. It stays the same while a
 * promotion goes on to later ones; undefined when every target on the way ran the tag before.
 */
const initialTargetIn = (tx: Transaction, run: RunRow, repoBindingId: string, tag: string) =>
  Effect.gen(function* () {
    const input = inputOf(run)
    const through = RuntimeType.isString(input.target) ? input.target : defaultDeployTarget

    if (input.promote !== true) return through

    const [binding] = yield* tx
      .select({ order: repoBindings.deployTargetsJson })
      .from(repoBindings)
      .where(eq(repoBindings.id, repoBindingId))
      .limit(1)

    const order = binding?.order ?? []
    const path = order.includes(through) ? order.slice(0, order.indexOf(through) + 1) : [through]

    const ran = yield* Effect.forEach(path, target => runningOn(tx, repoBindingId, target))

    const initial = path[ran.findLastIndex(running => running?.tag === tag) + 1]

    const [launched] = yield* tx
      .select({ target: deployTargetRead })
      .from(runVerifications)
      .where(and(eq(runVerifications.runId, run.id), isDeployVerification))
      .orderBy(asc(runVerifications.createdAt), asc(runVerifications.id))
      .limit(1)

    // Once the first target runs the tag, the next would look like the first.
    return launched === undefined || launched.target === initial ? initial : undefined
  })

/** A person's `Deploy to <target>` in the Run, or their approval of the Release that calls it to deploy there first. */
const deployApprovedIn = (
  tx: Transaction,
  { run, repoBindingId, target, tag }: Pick<DeliveryActRequest, 'run' | 'repoBindingId' | 'target' | 'tag'>
) =>
  Effect.gen(function* () {
    if (target === undefined) return false

    const approvedHere = (yield* personsAnswersIn(tx, run, run.id, `Deploy to ${target}`)).some(
      ({ stepKey }) => isAbout(targetOfPromotion(stepKey), target) || isAbout(targetOfGrantFallback(stepKey), target)
    )

    if (approvedHere) return true

    if (repoBindingId === undefined || tag === undefined) return false

    const [release] = yield* ancestorRunsIn(tx, run, 1)

    return (
      release !== undefined &&
      (yield* humanCoversReleaseDeployIn(tx, release, tag)) &&
      (yield* initialTargetIn(tx, run, repoBindingId, tag)) === target
    )
  })

/**
 * The work of `taskIds` that a grant of the Mission does not reach, counted by the Mission each is in, named unless
 * private. A Task in no Mission is within reach where its Team's own work is delivered by `act` without asking.
 */
const workBeyondIn = (
  tx: Transaction,
  {
    workspaceId,
    missionId,
    act
  }: { readonly workspaceId: string; readonly missionId: string; readonly act: 'merge' | 'tag' },
  taskIds: ReadonlySet<string>
) =>
  Effect.gen(function* () {
    if (taskIds.size === 0) return undefined

    const found = yield* tx
      .select({
        id: tasks.id,
        teamId: tasks.teamId,
        missionId: tasks.missionId,
        mission: missions.name,
        visibility: missions.visibility,
        visionVisibility: visions.visibility
      })
      .from(tasks)
      .leftJoin(missions, eq(missions.id, tasks.missionId))
      .leftJoin(visions, eq(visions.id, missions.visionId))
      .where(and(eq(tasks.workspaceId, workspaceId), inArray(tasks.id, [...taskIds])))

    const missionless = found.filter(task => task.missionId === null)

    const alone = new Set(
      yield* Effect.filter([...new Set(missionless.map(task => task.teamId))], teamId =>
        Effect.gen(function* () {
          const delivery = yield* teamDelivery(tx, { teamId, workspaceId })
          const releaseTrigger = yield* resolveReleaseTriggerIn(tx, { workspaceId, teamId })

          return deliversAlone([{ delivery, releaseTrigger }], act)
        })
      )
    )

    const known = new Set(found.map(task => task.id))

    const placeOf = ({ missionId: within, mission, visibility, visionVisibility }: (typeof found)[number]) => {
      if (within === null) return 'no Mission'

      return mission === null || visibility === 'private' || visionVisibility === 'private'
        ? 'another Mission'
        : `the Mission "${mission}"`
    }

    const beyond = [
      ...found.flatMap(task =>
        task.missionId === missionId || (task.missionId === null && alone.has(task.teamId)) ? [] : [placeOf(task)]
      ),
      ...[...taskIds].flatMap(taskId => (known.has(taskId) ? [] : ['a Mission Kitman cannot tell']))
    ]

    if (beyond.length === 0) return undefined

    const counted = [...new Set(beyond)].map(place => `${beyond.filter(of => of === place).length} in ${place}`)

    return `work outside this Mission (Tasks: ${counted.join(', ')})`
  })

/** The Tasks of every ChangeRequest merged in the repository and not reverted, with where and when it merged. */
const mergedWorkIn = (
  tx: Transaction,
  { workspaceId, repoBindingId }: { readonly workspaceId: string; readonly repoBindingId: string }
) =>
  tx
    .select({
      taskId: changeRequestTasks.taskId,
      changeRequest: {
        targetBranch: changeRequests.targetBranch,
        mergeRevision: changeRequests.mergeRevision,
        mergedAt: changeRequests.mergedAt
      }
    })
    .from(changeRequestTasks)
    .innerJoin(changeRequests, eq(changeRequests.id, changeRequestTasks.changeRequestId))
    .where(
      and(
        linked,
        eq(changeRequests.workspaceId, workspaceId),
        eq(changeRequests.repoBindingId, repoBindingId),
        eq(changeRequests.status, 'merged'),
        isNull(changeRequests.revertedAt)
      )
    )

/**
 * Why one Mission's grant does not cover shipping these commits: Kitman could not read them all, or they, or the Release
 * Scope, bring work of a Task outside the Mission that has not shipped before. Undefined when nothing speaks against it.
 */
export const releaseCarriesOtherMissionsIn = (
  tx: Transaction,
  {
    workspaceId,
    repoBindingId,
    branches,
    missionId,
    commits,
    complete,
    releaseScope,
    skipAlreadyShipped
  }: ShippedCommits & {
    readonly workspaceId: string
    readonly repoBindingId: string
    readonly missionId: string
    /** The Tasks the Release says it ships, by id. */
    readonly releaseScope: readonly string[]
    /** What shipped before: in any full Release, or, for a deploy, in the Releases its target runs alone. */
    readonly skipAlreadyShipped:
      | { readonly kind: 'earlier_full_releases' }
      | { readonly kind: 'release_ids'; readonly releaseIds: readonly string[] }
  }
) =>
  Effect.gen(function* () {
    if (!complete)
      return "Kitman could not read the full range of commits it ships, so it cannot tell that they are this Mission's alone"

    const merged = yield* mergedWorkIn(tx, { workspaceId, repoBindingId })

    const targets = merged.map(({ changeRequest }) => changeRequest.targetBranch)

    const deliveries = yield* Effect.forEach(new Set(branches), branch =>
      deliveriesOnto(tx, { workspaceId, repoBindingId, branch }, targets)
    )

    const inRange = new Set(commits)

    const arriving = merged.flatMap(({ taskId, changeRequest }) => {
      const deliveredBy = deliveries.flatMap(onto =>
        (onto(changeRequest.targetBranch, changeRequest.mergedAt) ?? []).flatMap(
          ({ mergeRevision }) => mergeRevision ?? []
        )
      )

      const revisions = mergeRevisionsOf({ changeRequest, deliveredBy })

      return revisions.some(revision => inRange.has(revision)) ? [{ taskId, revisions }] : []
    })

    const alreadyShipped = yield* releasedRevisionsIn(
      tx,
      repoBindingId,
      arriving.flatMap(({ revisions }) => revisions),
      skipAlreadyShipped.kind === 'release_ids' ? skipAlreadyShipped.releaseIds : undefined
    )

    const shipped = arriving.filter(({ revisions }) => !revisions.some(revision => alreadyShipped.has(revision)))

    const beyond = yield* workBeyondIn(
      tx,
      { workspaceId, missionId, act: 'tag' },
      new Set([...shipped.map(({ taskId }) => taskId), ...releaseScope])
    )

    return beyond === undefined ? undefined : `it also ships ${beyond}`
  })

/** The Tasks whose work merged into `sourceBranch`, or a branch delivered into it, and has not reached `targetBranch`. */
const tasksLandingIn = (
  tx: Transaction,
  repository: { readonly workspaceId: string; readonly repoBindingId: string },
  { sourceBranch, targetBranch }: { readonly sourceBranch: string; readonly targetBranch: string }
) =>
  Effect.gen(function* () {
    const merged = yield* mergedWorkIn(tx, repository)
    const targets = merged.map(({ changeRequest }) => changeRequest.targetBranch)
    const ontoSource = yield* deliveriesOnto(tx, { ...repository, branch: sourceBranch }, targets)
    const ontoTarget = yield* deliveriesOnto(tx, { ...repository, branch: targetBranch }, targets)

    return merged.flatMap(({ taskId, changeRequest: { targetBranch: into, mergedAt } }) =>
      ontoSource(into, mergedAt) !== undefined && ontoTarget(into, mergedAt) === undefined ? [taskId] : []
    )
  })

/** Why a grant does not cover merging the ChangeRequest: it, or the branch it lands, brings work outside the Mission. */
const beyondMergeGrantIn = (
  tx: Transaction,
  { run: { workspaceId }, changeRequestId }: DeliveryActRequest,
  missionId: string
) =>
  Effect.gen(function* () {
    const [changeRequest] =
      changeRequestId === undefined
        ? []
        : yield* tx
            .select({
              repoBindingId: changeRequests.repoBindingId,
              sourceBranch: changeRequests.sourceBranch,
              targetBranch: changeRequests.targetBranch,
              metadata: changeRequests.providerMetadataJson
            })
            .from(changeRequests)
            .where(and(eq(changeRequests.id, changeRequestId), eq(changeRequests.workspaceId, workspaceId)))
            .limit(1)

    if (changeRequestId === undefined || changeRequest === undefined)
      return 'Kitman could not tell which ChangeRequest it merges'

    const { repoBindingId, metadata } = changeRequest

    // A fork's branch only shares its name with one of the repository's.
    const landing =
      metadata.forked === true ? [] : yield* tasksLandingIn(tx, { workspaceId, repoBindingId }, changeRequest)

    const beyond = yield* workBeyondIn(
      tx,
      { workspaceId, missionId, act: 'merge' },
      new Set([...(yield* tasksOf(tx, changeRequestId)), ...landing])
    )

    return beyond === undefined ? undefined : `it also merges ${beyond}`
  })

const releaseHistoryIn = (tx: Transaction, repoBindingId: string) =>
  Effect.map(
    tx
      .select({
        id: releases.id,
        tag: releases.tag,
        revision: releases.revision,
        branch: releases.branch,
        previousTag: releases.previousTag,
        previousKnown: releases.previousKnown,
        runId: releases.runId,
        source: releases.source,
        adopted: releases.adopted,
        state: releases.state
      })
      .from(releases)
      .where(eq(releases.repoBindingId, repoBindingId)),
    rows => new Map(rows.map(release => [release.tag, release]))
  )

type ReleaseHistory = Effect.Success<ReturnType<typeof releaseHistoryIn>>

type RecordedRelease = NonNullable<ReturnType<ReleaseHistory['get']>>

/** Whether `running` may be the Release's tag: false once the tag is known to have moved between the two. */
const atRelease = (release: RecordedRelease, running: DeployTargetRunning) =>
  running.revision === undefined || release.revision === null || sameRevision(running.revision, release.revision)

/** The Releases a deploy of `release` adds to what `running` holds; undefined when Kitman cannot tell them all. */
const undeployedReleases = (history: ReleaseHistory, release: RecordedRelease, running: DeployTargetRunning) => {
  const deployed = history.get(running.tag)

  if (deployed !== undefined && !atRelease(deployed, running)) return undefined

  const undeployed = new Set<RecordedRelease>()
  let at: RecordedRelease | undefined = release

  while (at?.tag !== running.tag) {
    if (at === undefined || undeployed.has(at) || at.state !== 'read' || !at.previousKnown || at.previousTag === null)
      return undefined

    undeployed.add(at)

    if (at.previousTag === running.tag) break
    at = history.get(at.previousTag)
  }

  return [...undeployed]
}

/** The Releases read whole that a target running `tag` holds: its own, and those before it back to one not read. */
const releasesThrough = (history: ReleaseHistory, tag: string) => {
  const held = new Set<RecordedRelease>()
  let at = history.get(tag)

  while (at !== undefined && at.state === 'read' && !held.has(at)) {
    held.add(at)
    at = at.previousTag === null ? undefined : history.get(at.previousTag)
  }

  return [...held]
}

const scopedToReleasesIn = (tx: Transaction, repoBindingId: string, shipped: readonly RecordedRelease[]) =>
  Effect.gen(function* () {
    const publishedBy = shipped.flatMap(({ runId }) => runId ?? [])

    if (publishedBy.length === 0) return []

    const publishers = yield* tx.select().from(runs).where(inArray(runs.id, publishedBy))

    return (yield* Effect.forEach(publishers, publisher => scopedTaskIdsIn(tx, publisher, repoBindingId))).flat()
  })

/** Why a grant that covers the Deploy Target does not cover this deploy to it. */
const beyondDeployGrantIn = (
  tx: Transaction,
  { run, repoBindingId, target, tag }: DeliveryActRequest,
  missionId: string
) =>
  Effect.gen(function* () {
    if (inputOf(run).rollback === true) return 'a grant does not cover a rollback'

    if (repoBindingId === undefined || target === undefined || tag === undefined || tag === '')
      return 'Kitman could not tell which tag it deploys'

    const history = yield* releaseHistoryIn(tx, repoBindingId)
    const release = history.get(tag)

    if (release === undefined || release.source !== 'run' || release.runId === null || release.adopted)
      return `Kitman has no record of publishing ${tag} itself`

    const running = yield* runningOn(tx, repoBindingId, target)

    if (running === undefined)
      return `Kitman does not know which tag ${target} runs, so it cannot tell what the deploy would ship`

    if (release.state !== 'read') return `Kitman has not read which commits ${tag} holds`

    const undeployed = undeployedReleases(history, release, running)

    if (undeployed === undefined)
      return `Kitman cannot verify the full range of commits between ${running.tag}, which ${target} runs, and ${tag}`

    if (undeployed.length === 0) return undefined

    const [binding] = yield* tx
      .select({ defaultBranch: repoBindings.defaultTargetBranch })
      .from(repoBindings)
      .where(eq(repoBindings.id, repoBindingId))
      .limit(1)

    if (binding === undefined) return 'Kitman no longer has its repository'

    const shipped = yield* tx
      .selectDistinct({ revision: releaseCommits.revision })
      .from(releaseCommits)
      .where(
        inArray(
          releaseCommits.releaseId,
          undeployed.map(({ id }) => id)
        )
      )

    return yield* releaseCarriesOtherMissionsIn(tx, {
      workspaceId: run.workspaceId,
      repoBindingId,
      missionId,
      branches: [...new Set(undeployed.map(({ branch }) => branch ?? binding.defaultBranch))],
      commits: shipped.map(({ revision }) => revision),
      complete: true,
      releaseScope: yield* scopedToReleasesIn(tx, repoBindingId, undeployed),
      skipAlreadyShipped: {
        kind: 'release_ids',
        releaseIds: releasesThrough(history, running.tag).map(({ id }) => id)
      }
    })
  })

/** Why a grant that goes far enough still does not cover the act. */
const beyondGrantIn = (tx: Transaction, request: DeliveryActRequest, missionId: string) =>
  Effect.gen(function* () {
    const { run, act, repoBindingId, ships } = request

    if (act === 'deploy') return yield* beyondDeployGrantIn(tx, request, missionId)

    if (act === 'merge') return yield* beyondMergeGrantIn(tx, request, missionId)

    if (repoBindingId === undefined || ships === undefined) return 'Kitman could not tell which commits it ships'

    return yield* releaseCarriesOtherMissionsIn(tx, {
      workspaceId: run.workspaceId,
      repoBindingId,
      missionId,
      ...ships,
      releaseScope: yield* scopedTaskIdsIn(tx, run, repoBindingId),
      skipAlreadyShipped: { kind: 'earlier_full_releases' }
    })
  })

/** Why no grant covers the act, for its refusal. */
const shortfallIn = (
  tx: Transaction,
  missionId: string,
  live: DeliveryGrantRow | undefined,
  request: DeliveryActRequest,
  completedScope: CompletedMissionGrantScope | undefined
) =>
  Effect.gen(function* () {
    const { act, target } = request

    if (live !== undefined)
      return act === 'deploy' && live.ceiling === 'deploy'
        ? `the Mission's delivery grant does not cover the Deploy Target ${target ?? 'it deploys to'}`
        : `the Mission's delivery grant goes up to ${live.ceiling}, not ${act}`

    const [mission] = yield* tx
      .select({ status: missions.status })
      .from(missions)
      .where(eq(missions.id, missionId))
      .limit(1)

    if (mission?.status === 'canceled') return 'the Mission is canceled'

    const [latest] = yield* tx
      .select({ revokedAt: missionDeliveryGrants.revokedAt, expiresAt: missionDeliveryGrants.expiresAt })
      .from(missionDeliveryGrants)
      .where(eq(missionDeliveryGrants.missionId, missionId))
      .orderBy(desc(missionDeliveryGrants.grantedAt), desc(missionDeliveryGrants.id))
      .limit(1)

    if (mission?.status === 'completed') {
      if (
        completedScope !== undefined &&
        latest !== undefined &&
        (yield* completedScopeAllowedIn(tx, { workspaceId: request.run.workspaceId, missionId, completedScope }))
      ) {
        const now = yield* currentDate

        if (latest.revokedAt !== null) return "the Mission's delivery grant was revoked"

        if (latest.expiresAt !== null && latest.expiresAt <= now) return "the Mission's delivery grant has expired"
      }

      return 'the Mission is completed'
    }

    if (latest === undefined) return 'the Mission has no delivery grant'

    return latest.revokedAt === null
      ? "the Mission's delivery grant has expired"
      : "the Mission's delivery grant was revoked"
  })

const detailLimit = 1_000

const storedDetail = (detail: string | undefined) =>
  detail === undefined ? null : redactCredentials(detail).slice(0, detailLimit)

/** Outcomes of an earlier attempt that acted, or may have: a new one never writes over them. */
const actedOutcomes: ReadonlySet<DeliveryActOutcome> = new Set(['started', 'enqueued', 'merged', 'tagged'])

const recordedActIn = (tx: Transaction, { run, stepKey, act }: DeliveryActRequest) =>
  Effect.map(
    tx
      .select()
      .from(missionDeliveryGrantActs)
      .where(
        and(
          eq(missionDeliveryGrantActs.runId, run.id),
          eq(missionDeliveryGrantActs.stepKey, stepKey),
          eq(missionDeliveryGrantActs.act, act)
        )
      )
      .for('update')
      .limit(1),
    ([row]) => row
  )

/** Records the act once per Run, Step and kind; a later attempt takes the place of one that ended without acting. */
const recordActIn = (
  tx: Transaction,
  request: DeliveryActRequest,
  missionId: string,
  recorded: Pick<ActRow, 'grantId' | 'outcome' | 'detail'>,
  now: Date
) =>
  Effect.gen(function* () {
    const attempt = {
      ...recorded,
      repoBindingId: request.repoBindingId ?? null,
      changeRequestId: request.changeRequestId ?? null,
      tag: request.tag ?? null,
      deployTarget: request.target ?? null,
      revision: null,
      actedAt: now,
      updatedAt: now
    }

    const [row] = yield* tx
      .insert(missionDeliveryGrantActs)
      .values({
        id: createId(),
        workspaceId: request.run.workspaceId,
        missionId,
        runId: request.run.id,
        stepKey: request.stepKey,
        act: request.act,
        ...attempt
      })
      .onConflictDoUpdate({
        target: [missionDeliveryGrantActs.runId, missionDeliveryGrantActs.stepKey, missionDeliveryGrantActs.act],
        targetWhere: sql`${missionDeliveryGrantActs.runId} IS NOT NULL`,
        set: attempt
      })
      .returning({ id: missionDeliveryGrantActs.id })

    if (row === undefined) return yield* Effect.die(new Error('The delivery grant act was not recorded'))

    return row.id
  })

const underGrantIn = (tx: Transaction, request: DeliveryActRequest, missionId: string) =>
  Effect.gen(function* () {
    const now = yield* currentDate
    const completedScope = yield* completedScopeForRequestIn(tx, request)

    const grant = yield* liveDeliveryGrantIn(tx, {
      workspaceId: request.run.workspaceId,
      missionId,
      now,
      completedScope
    })

    const earlier = yield* recordedActIn(tx, request)
    const acted = earlier !== undefined && actedOutcomes.has(earlier.outcome)

    const covering = grant !== undefined && grantCovers(grant, request) ? grant : undefined

    const why =
      covering === undefined
        ? yield* shortfallIn(tx, missionId, grant, request, completedScope)
        : yield* beyondGrantIn(tx, request, missionId)

    if (covering !== undefined && why === undefined) {
      const actId =
        acted && earlier.outcome !== 'started'
          ? earlier.id
          : yield* recordActIn(tx, request, missionId, { grantId: covering.id, outcome: 'started', detail: null }, now)

      return { kind: 'grant', grant: covering, actId } as const
    }

    const message = `This ${request.act} needs a person's approval or a live delivery grant: ${why}`

    if (!acted)
      yield* recordActIn(
        tx,
        request,
        missionId,
        { grantId: grant?.id ?? null, outcome: 'refused', detail: storedDetail(message) },
        now
      )

    return yield* new DeliveryGrantRequired({ message, acted })
  })

/** What allows the act with no grant, else the Mission whose grant it needs. */
const allowedWithoutGrantIn = (tx: Transaction, request: DeliveryActRequest) =>
  Effect.gen(function* () {
    const { run, act } = request
    const { missionId } = yield* runSubjectsIn(tx, run)

    if (missionId === undefined) return { kind: 'unscoped' } as const

    const settings = yield* deliverySettingsIn(tx, run, missionId)

    if (deliversAlone(settings, act)) return { kind: 'auto' } as const

    if (act === 'merge') {
      const ancestors = yield* ancestorRunsIn(tx, run)

      if (yield* landsBeforeDefaultIn(tx, request, missionId, ancestors, settings))
        return { kind: 'non_default_allowed' } as const

      if (
        toldToMerge(run, ancestors) ||
        (yield* approvedHereIn(tx, request)) ||
        (yield* agreedWithPmIn(tx, request)) ||
        (yield* releaseApprovedIn(tx, request, ancestors))
      )
        return { kind: 'human' } as const
    }

    if (act === 'tag' && (yield* tagApprovedIn(tx, request))) return { kind: 'human' } as const

    if (act === 'deploy' && (yield* deployApprovedIn(tx, request))) return { kind: 'human' } as const

    return { kind: 'needs_grant', missionId } as const
  })

/** Whether what the act ships decides it: nothing else allows it, and the Mission's live grant goes far enough. */
export const needsShippedCommitsIn = (tx: Transaction, request: DeliveryActRequest) =>
  Effect.gen(function* () {
    const allowed = yield* allowedWithoutGrantIn(tx, request)

    if (allowed.kind !== 'needs_grant') return false

    const completedScope = yield* completedScopeForRequestIn(tx, request)

    const grant = yield* liveDeliveryGrantIn(tx, {
      workspaceId: request.run.workspaceId,
      missionId: allowed.missionId,
      now: yield* currentDate,
      completedScope
    })

    return grant !== undefined && grantCovers(grant, request)
  })

/**
 * The Mission's live delivery grant, for a Run whose deploy to `target` needs one: neither full auto nor a person's
 * approval allows it already.
 */
export const deployGrantNeededIn = (
  tx: Transaction,
  { run, repoBindingId, target }: { readonly run: RunRow; readonly repoBindingId: string; readonly target: string }
) =>
  Effect.gen(function* () {
    if (yield* humanCoversReleaseDeployIn(tx, run)) return undefined

    const { tag } = inputOf(run)

    const request = {
      run,
      act: 'deploy' as const,
      stepKey: 'deployTarget',
      repoBindingId,
      target,
      ...(RuntimeType.isString(tag) ? { tag: tag.trim() } : undefined)
    }

    const allowed = yield* allowedWithoutGrantIn(tx, request)

    if (allowed.kind !== 'needs_grant') return undefined

    const completedScope =
      run.loopId === 'release'
        ? ({
            kind: 'release_run',
            run,
            act: 'deploy_plan',
            repoBindingId,
            tag: tagOfRun(run)
          } as const)
        : yield* completedScopeForRequestIn(tx, request)

    return yield* liveDeliveryGrantIn(tx, {
      workspaceId: run.workspaceId,
      missionId: allowed.missionId,
      now: yield* currentDate,
      lock: false,
      completedScope
    })
  })

/**
 * Allows a merge, tag or deploy in a Mission: one that needs no grant, one a person approved, or one the Mission's live
 * delivery grant covers, whose `started` act this records. Otherwise it records the refusal and fails with
 * `DeliveryGrantRequired`, which the caller must catch within the transaction to keep that record.
 */
export const authorizeDeliveryActIn = (
  tx: Transaction,
  request: DeliveryActRequest
): Effect.Effect<DeliveryAuthorization, Error> =>
  Effect.gen(function* () {
    const allowed = yield* allowedWithoutGrantIn(tx, request)

    return allowed.kind === 'needs_grant' ? yield* underGrantIn(tx, request, allowed.missionId) : allowed
  })

type Settled = {
  readonly outcome: DeliveryActOutcome
  readonly revision?: string | undefined
  readonly detail?: string | undefined
}

const settleWhere = (tx: Transaction, where: SQL | undefined, { outcome, revision, detail }: Settled) =>
  Effect.gen(function* () {
    return yield* tx
      .update(missionDeliveryGrantActs)
      .set({
        outcome,
        ...(revision === undefined ? undefined : { revision }),
        detail: storedDetail(detail),
        updatedAt: yield* currentDate
      })
      .where(where)
      .returning()
  })

const unsettled = inArray(missionDeliveryGrantActs.outcome, ['started', 'enqueued'])

const mergeOf = (changeRequestId: string) =>
  and(eq(missionDeliveryGrantActs.changeRequestId, changeRequestId), eq(missionDeliveryGrantActs.act, 'merge'))

const enqueuedMerge = (changeRequestId: string) =>
  and(mergeOf(changeRequestId), eq(missionDeliveryGrantActs.outcome, 'enqueued'))

/** Settles the merge the Run put in the forge's merge queue, once it records the ChangeRequest as merged. */
export const settleEnqueuedMergeIn = (
  tx: Transaction,
  { runId, changeRequestId, revision }: Record<'runId' | 'changeRequestId' | 'revision', string>
) =>
  settleWhere(tx, and(eq(missionDeliveryGrantActs.runId, runId), enqueuedMerge(changeRequestId)), {
    outcome: 'merged',
    revision
  })

/** GitHub's reasons for an entry that left its merge queue because it merged, which its closing settles. */
const mergedReasons = new Set<JsonValue | undefined>(['MERGE', 'ALREADY_MERGED'])

const queueEvents = ['change_request.dequeued', 'change_request.closed']

type QueueEvent = {
  readonly workspaceId: string
  readonly eventType: string
  readonly receivedAt: Date
  readonly data: JsonValue
}

const queueOutcomeOf = ({ eventType, data }: QueueEvent): Settled | undefined => {
  if (!RuntimeType.isJsonObject(data)) return undefined

  if (eventType === 'change_request.dequeued')
    return mergedReasons.has(data.reason)
      ? undefined
      : {
          outcome: 'evicted',
          detail: RuntimeType.isString(data.reason) ? data.reason : 'Removed from the merge queue'
        }

  if (eventType !== 'change_request.closed') return undefined

  return data.merged === true
    ? { outcome: 'merged', revision: RuntimeType.isString(data.revision) ? data.revision : undefined }
    : { outcome: 'failed', detail: 'The ChangeRequest was closed' }
}

const settleQueueEntryIn = (tx: Transaction, event: QueueEvent) =>
  Effect.gen(function* () {
    const settled = queueOutcomeOf(event)
    const { data } = event

    if (settled === undefined || !RuntimeType.isJsonObject(data) || !RuntimeType.isString(data.changeRequestId)) return

    const ofEvent = and(
      eq(missionDeliveryGrantActs.workspaceId, event.workspaceId),
      lte(missionDeliveryGrantActs.actedAt, event.receivedAt)
    )

    // Locked while still `started` too, so the enqueue settling it finds this Event or is waited for.
    yield* tx
      .select({ id: missionDeliveryGrantActs.id })
      .from(missionDeliveryGrantActs)
      .where(and(ofEvent, mergeOf(data.changeRequestId), unsettled))
      .orderBy(missionDeliveryGrantActs.id)
      .for('update')

    yield* settleWhere(tx, and(ofEvent, enqueuedMerge(data.changeRequestId)), settled)
  })

/**
 * Settles the merges the forge's merge queue holds for a ChangeRequest as the forge's own Event says it left the queue
 * or closed; anyone in the Workspace may post the others. One enqueued after Kitman received the Event is left alone, as
 * a queued Event may be dispatched much later.
 */
export const settleEnqueuedGrantActOfEventIn = (tx: Transaction, event: Event) =>
  event.source.kind === 'webhook'
    ? settleQueueEntryIn(tx, {
        workspaceId: event.workspaceId,
        eventType: event.eventType,
        receivedAt: toDate(event.receivedAt),
        data: event.payload.data
      })
    : Effect.void

/** Settles an act just recorded as enqueued by the forge's Events that arrived before it was. */
const settleByEarlierEventsIn = (tx: Transaction, { workspaceId, changeRequestId, actedAt }: ActRow) =>
  Effect.gen(function* () {
    const received = yield* tx
      .select({
        workspaceId: events.workspaceId,
        eventType: events.eventType,
        receivedAt: events.receivedAt,
        data: events.payloadJson
      })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, workspaceId),
          eq(events.sourceKind, 'webhook'),
          inArray(events.eventType, queueEvents),
          gte(events.receivedAt, actedAt),
          sql`${events.payloadJson}->>'changeRequestId' = ${changeRequestId}`
        )
      )
      .orderBy(asc(events.sequence))

    yield* Effect.forEach(received, event => settleQueueEntryIn(tx, event), { discard: true })
  })

/** Settles the act a grant allowed; one that already ended stays as it is. */
export const settleGrantActIn = (
  tx: Transaction,
  {
    runId,
    stepKey,
    act,
    ...settled
  }: Settled & { readonly runId: string; readonly stepKey: string; readonly act: DeliveryAct }
) =>
  Effect.gen(function* () {
    const acts = yield* settleWhere(
      tx,
      and(
        eq(missionDeliveryGrantActs.runId, runId),
        eq(missionDeliveryGrantActs.stepKey, stepKey),
        eq(missionDeliveryGrantActs.act, act),
        unsettled
      ),
      settled
    )

    if (settled.outcome === 'enqueued')
      yield* Effect.forEach(acts, recorded => settleByEarlierEventsIn(tx, recorded), { discard: true })
  })

const startedDeploy = and(eq(missionDeliveryGrantActs.act, 'deploy'), eq(missionDeliveryGrantActs.outcome, 'started'))

/** Settles the newest deploy still under way of those `where` names; its Run is locked first, as "Row lock order" says. */
const settleLatestDeployIn = (tx: Transaction, where: SQL | undefined, settled: Settled) =>
  Effect.gen(function* () {
    const [latest] = yield* tx
      .select({ id: missionDeliveryGrantActs.id })
      .from(missionDeliveryGrantActs)
      .innerJoin(runs, eq(runs.id, missionDeliveryGrantActs.runId))
      .where(and(startedDeploy, eq(runs.status, 'running'), where))
      .orderBy(desc(missionDeliveryGrantActs.actedAt), desc(missionDeliveryGrantActs.id))
      .for('no key update', { of: runs })
      .limit(1)

    if (latest === undefined) return

    yield* settleWhere(tx, and(eq(missionDeliveryGrantActs.id, latest.id), startedDeploy), settled)
  })

/** Settles the Run's deploy to `target` as it recorded it; the act keeps the tag deployed when it was rolled back. */
export const settleRecordedDeployIn = (
  tx: Transaction,
  { runId, repoBindingId, target, ...settled }: Settled & Record<'runId' | 'repoBindingId' | 'target', string>
) =>
  settleLatestDeployIn(
    tx,
    and(
      eq(missionDeliveryGrantActs.runId, runId),
      eq(missionDeliveryGrantActs.repoBindingId, repoBindingId),
      eq(missionDeliveryGrantActs.deployTarget, target)
    ),
    settled
  )

/** Settles the deploy of `tag` to `target` that a Run waits for, as a `deploy` Event reports it. */
export const settleReportedDeployIn = (
  tx: Transaction,
  {
    workspaceId,
    repoBindingId,
    target,
    tag,
    ...settled
  }: Settled & Record<'workspaceId' | 'repoBindingId' | 'target' | 'tag', string>
) =>
  settleLatestDeployIn(
    tx,
    and(
      eq(missionDeliveryGrantActs.workspaceId, workspaceId),
      eq(missionDeliveryGrantActs.repoBindingId, repoBindingId),
      eq(missionDeliveryGrantActs.deployTarget, target),
      eq(missionDeliveryGrantActs.tag, tag)
    ),
    settled
  )

const outcomeOfDeployStatus = new Map<JsonValue | undefined, DeliveryActOutcome>([
  ['deployed', 'deployed'],
  ['published', 'published'],
  ['rolled_back', 'rolled_back'],
  ['rollback_failed', 'rollback_failed'],
  ['export_failed', 'export_failed'],
  ['timed_out', 'timed_out'],
  ['deploy_failed', 'failed']
])

/** Settles the deploys nothing settled before their Run ended, as its Output says they ended. */
export const settleDeploysOfEndedRunIn = (
  tx: Transaction,
  { id, outputJson, failureSummary }: Pick<RunRow, 'id' | 'outputJson' | 'failureSummary'>
) => {
  const { status, reason } = RuntimeType.isJsonObject(outputJson) ? outputJson : {}

  return settleWhere(tx, and(eq(missionDeliveryGrantActs.runId, id), startedDeploy), {
    outcome: outcomeOfDeployStatus.get(status) ?? 'failed',
    detail: RuntimeType.isString(reason) ? reason : (failureSummary ?? undefined)
  })
}

/** Structural subset of `VerifyCommandReleaseResult` so post-run settling stays decoupled from `forge-effects.ts`. */
export type CommandReleaseOutcome =
  | { readonly status: 'published'; readonly tag: string; readonly revision: string }
  | {
      readonly status: 'command-failed-after-push'
      readonly tag: string
      readonly revision: string
      readonly reason: string
    }
  | { readonly status: 'tag-missing'; readonly tag: string; readonly reason: string }
  | {
      readonly status: 'violation'
      readonly tag: string
      readonly violations: readonly { readonly kind: 'wrong-revision' | 'branch-moved' | 'extra-tag' }[]
      readonly reason: string
    }
  | { readonly status: 'unverifiable'; readonly tag: string; readonly reason: string; readonly detail: string }

const violationKinds: ReadonlySet<string> = new Set(['wrong-revision', 'branch-moved', 'extra-tag'])

/**
 * Settles the `act: 'tag'` row of a `commands.release` run after post-run forge verification:
 * - `published` / `command-failed-after-push`: settles as `tagged` with `revision` (does not revoke).
 * - `tag-missing`: settles as `failed` with detail (does not revoke — non-violation failure).
 * - `violation`: revokes the Mission's live delivery grant (`revokedByUserId: null` + reason) if the act was
 *   authorized under a grant and carries a `wrong-revision`, `branch-moved`, or `extra-tag` violation, then settles
 *   the act as `failed` with detail.
 * - `unverifiable`: leaves the `started` row unsettled and does not revoke.
 *
 * Acquires the write lock on `mission_delivery_grants` before `mission_delivery_grant_acts` to match the lock order
 * of `liveDeliveryGrantIn` / `underGrantIn`.
 */
export const settleCommandReleaseTagActIn = (
  tx: Transaction,
  {
    runId,
    stepKey,
    outcome
  }: { readonly runId: string; readonly stepKey: string; readonly outcome: CommandReleaseOutcome }
) =>
  Effect.gen(function* () {
    if (outcome.status === 'unverifiable') return { settled: false, revoked: false }

    const actWhere = and(
      eq(missionDeliveryGrantActs.runId, runId),
      eq(missionDeliveryGrantActs.stepKey, stepKey),
      eq(missionDeliveryGrantActs.act, 'tag'),
      unsettled
    )

    let revoked = false

    if (outcome.status === 'violation') {
      const [pending] = yield* tx
        .select({
          missionId: missionDeliveryGrantActs.missionId,
          grantId: missionDeliveryGrantActs.grantId
        })
        .from(missionDeliveryGrantActs)
        .where(actWhere)
        .limit(1)

      if (
        pending !== undefined &&
        pending.grantId !== null &&
        outcome.violations.some(violation => violationKinds.has(violation.kind))
      ) {
        const revokedRows = yield* tx
          .update(missionDeliveryGrants)
          .set({
            revokedAt: yield* currentDate,
            revokedByUserId: null,
            revokedReason: storedDetail(outcome.reason)
          })
          .where(and(eq(missionDeliveryGrants.id, pending.grantId), isNull(missionDeliveryGrants.revokedAt)))
          .returning({ id: missionDeliveryGrants.id })

        revoked = revokedRows.length > 0
      }
    }

    const settled: Settled = (() => {
      switch (outcome.status) {
        case 'published':
          return { outcome: 'tagged', revision: outcome.revision }
        case 'command-failed-after-push':
          return { outcome: 'tagged', revision: outcome.revision, detail: outcome.reason }
        case 'tag-missing':
        case 'violation':
          return { outcome: 'failed', detail: outcome.reason }
      }
    })()

    const rows = yield* settleWhere(tx, actWhere, settled)

    return { settled: rows.length > 0, revoked }
  })
