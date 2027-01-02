import {
  createId,
  JournalStepFailed,
  journalFailure,
  type ApprovedCheck,
  type CheckEvidence,
  type CheckStall,
  type RepositoryCheck,
  type SelectedCheck,
  type VerifyTier,
  type BuildArchitecture,
  platformRefusal,
  platformsBuiltOn,
  type ProjectPlatform,
  projectPlatformsOf,
  type RunnerExecutionBackend,
  type RunSandbox,
  windowsRunRefusal,
  isCommandTimedOut,
  isTestFilesCommand,
  tierOf,
  wholeCheck,
  type ProfileChecks,
  type VerifyRequest,
  type GateProof,
  gateProofHours,
  type MeasureSpec,
  type ProfileRead,
  type ProfileSpec,
  type ResolveSpec,
  type DeployOutcome,
  type DeploySpec,
  type HeldVerification,
  type RefusedPush,
  type FailuresSince,
  type VersionsSpec,
  type CompareSpec,
  type ProfileChangeSpec,
  type ReleaseBuildSpec,
  type TrainSpec,
  type CommandSpec,
  type CommandResult,
  commandTextLimit,
  checkOutputTailLimit,
  deployCommandName,
  releaseCommandName,
  releaseCommandRefusal,
  type ReleaseShippedCommits,
  type Redact,
  type VerificationEvidence,
  type VerificationEnvironment,
  journalSuccess,
  lackedProgram,
  ranNoTests,
  storableTests,
  testsNotRun,
  testsNotRunSince,
  type TestsNotRun,
  type TreeEvidence,
  type ProgramCrash,
  type RanOutOfMemory,
  type SkippedCheck,
  type StalledCheck,
  type SurfacesSpec,
  type WorkSize,
  type WorkUnitFailureClass
} from '@kitman/core'
import type { ResourceClass, ResourcePool } from '@kitman/core/resource-class'
import { namedRunnersOfflineWords, type ClaimTurn } from '@kitman/core/run-queue'
import { currentDate, toDate } from '@kitman/core/time'
import { emitVerificationSignalIn } from '../signal-producers'
import { encodeUnknownJsonStringSync, storable, storableText } from '@kitman/core/json'
import {
  changeRequests,
  events,
  questions,
  repoBindings,
  runFiles,
  runs,
  runVerifications,
  verificationEvidence,
  workUnits
} from '@kitman/db'
import { onlyReadsProfile } from '@kitman/db/runs-below'
import {
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  ne,
  not,
  notInArray,
  or,
  sql,
  type SQL,
  type SQLWrapper
} from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import type { KitmanDbValue } from '../db'
import { ApplicationError, ApplicationNotFoundError, DeliveryGrantRequired } from '../errors'
import { heldLeaseWhere } from '../lease'
import { authorizeDeliveryActIn, settleGrantActIn } from '../mission-delivery-grant'
import { rootRunCreatedAt, settleDeferred, settleWorkUnit, type Transaction } from '../program-journal'
import { boundaryReachedIn } from '../oversight'
import { enqueueRunDiffStatIn } from '../run-diff-stat-records'
import { triggerRunClassificationsIn } from '../run-classifications'
import { taskSimilarIn } from '../similar-task'
import { deliveryOwnerOf, deployWaitCause, notify, resolveDeployWait } from '../notifications'
import { platformAmong, verificationPlatform } from '../project-platform'
import { claimableRun, existsPerRow, resolvesRevisions, takenBesideSlots, unpausedRun } from '../runner-eligibility'
import { commandedDeployEnd, type DeployActEnd, scriptedDeployEnd } from '../deploy-act-outcomes'
import { deployTargetOf, judgeDeployFilesIn, readDeployFilesAt } from '../deploy-approvals'
import {
  approvedDeploy,
  awaitsDeployApproval,
  deployHeldUp,
  deployLostBefore,
  isDeploy,
  isNamedDeploy,
  namedDeploy,
  namedDeployClaimLock,
  servesDeployRepository
} from '../named-deploys'
import {
  keepBuildDigests,
  releaseBuildOf,
  releaseBuildRefusal,
  releaseDigestsRefusal,
  taggedBuildOf
} from '../release-builds'
import { deployedTag, releasedDeployOf } from '../released-deploys'
import { workspaceAdminsOf } from '../runner-people'
import { recordRunDisplays } from '../run-display-record'
import { anyRunnerOnline, personalDeployRunnerOnline } from '../run-displays'
import {
  recordHostCauseIn,
  type ProgramLease,
  type StoreContext,
  claimOf,
  heartbeatLease,
  leaseWorkUnit,
  heldOrOffered,
  noLease,
  maxProgramCrashes,
  requireLease,
  requireGranted,
  anyRow,
  claimOrderBy,
  claimOverdueSince,
  reachesEveryTeam,
  reachedWorkUnit,
  requestedBy,
  requesterOf,
  heldByClaim,
  isAttached,
  inPool,
  lapsedLease,
  type TeamReach
} from './shared'
import {
  baselineBranchIn,
  forgeRestartWait,
  maxForgeRestarts,
  runBaseRevisionIn,
  runSandboxOf,
  unfetchedAgain
} from './agent-steps'
import { surfacesResult } from './surfaces'
import { recordLoss } from './lost-runners'
import { outOfMemoryFailure } from './out-of-memory'
import { lockMissionEventWaitsIn } from './questions'
import { askAboutHeldVerificationIn, awaitsRefusedPush } from './refused-push'
import { comparisonOf, mergedAsIn } from './comparison'
import { manifestOf } from './admission'
import {
  type EnvironmentClaim,
  holdUnlessItFits,
  mostMemoryOf,
  offeredOutsideEnvironments,
  sizeInEnvironment,
  verificationSized
} from './environment-room'
import type { RunnerHostCause } from '@kitman/core/runner-host-cause'
import { declaredSecrets, runManifest } from '../loop-catalog'
import { checksForChange } from '@kitman/core/check-paths'

type Verification = typeof runVerifications.$inferSelect

type LeasedVerification = { readonly verification: Verification; readonly unit: typeof workUnits.$inferSelect }

export type VerificationClaim = LeasedVerification & {
  readonly repoBinding: typeof repoBindings.$inferSelect
  /** The branch the Run's checks are compared with; the default branch when null. */
  readonly baselineBranch: string | null
  /**
   * The claimant is the Run owner's personal Runner, or one the Deploy Target names, so it runs a deploy's script, or the
   * `deploy` command, rather than hand it back.
   */
  readonly runsDeployScript: boolean
  /** The platform its repository's project needs, once known. */
  readonly projectPlatform?: ProjectPlatform
  /** Its Run, but for one that only reads the default branch's Profile. */
  readonly run?: Pick<typeof runs.$inferSelect, 'repoBindingId' | 'subscriptionsBlocked'>
  /** The sandbox its Run was started in, over what the Runner's settings say; left out for work that does not cover. */
  readonly runSandbox?: RunSandbox
  /** What it is expected to need, when it runs in an Environment. */
  readonly expected?: WorkSize
}

export interface VerificationsStore {
  /**
   * Tells the Workspace's owners and admins of each deploy that waits while none of the Runners its target names is
   * online, once each: also one whose Runners went offline, or that its target named, since it was launched.
   */
  readonly noticeWaitingDeploys: (now?: Date) => Effect.Effect<void, Error>
  /**
   * Launches a program's `verify` Step as a verification Work Unit, whose Runner selects the checks it names from the
   * base branch's Repository Profile; a replay gets back the one it launched.
   */
  readonly startVerification: (
    lease: ProgramLease,
    launch: {
      readonly step: string
      readonly deferredName: string
      /** The Run's head when left out. */
      readonly revision?: string
      /** Another repository of the Workspace to check `revision` in; the Run's when left out. */
      readonly repoBindingId?: string
      readonly checks?: readonly string[]
      /** The tier to run when no checks are named; every check when left out. */
      readonly tier?: VerifyTier
      /** Run, labelled as suggested, in place of the repository's checks when it declares none. */
      readonly suggested?: readonly ApprovedCheck[]
      /**
       * Run besides the named checks, labelled as suggested; one that matches a runnable check's name and command runs
       * as that check, and one that matches only its name is refused.
       */
      readonly extra?: readonly ApprovedCheck[]
      /** Runs a check again whose evidence at the tree failed, and records its new evidence over the failure. */
      readonly rerunFailed?: boolean
      /** Runs only the checks whose `paths` match a file changed since this commit, those with none and those it names. */
      readonly changedSince?: string
      /** Takes a pipeline that passed on the tree lately as proof of its checks, save those that read the target. */
      readonly reuseProof?: boolean
      /**
       * `compute` when left out. A profile read, resolve, versions, compare, profile change, release build read or train
       * only does git work, so it is `io` whatever this says, and never waits behind checks.
       */
      readonly resourceClass?: ResourceClass
      /** Benchmarks the revision against `base`, the Run's base branch head when left out, in place of checks. */
      readonly measure?: Omit<MeasureSpec, 'base'> & { readonly base?: string }
      /** Only has a Runner read the Repository Profile at this branch's head, for Kitman to record, in place of checks. */
      readonly profile?: ProfileSpec
      /** Resolves these revisions to the commits they name now, in place of checks. */
      readonly resolve?: ResolveSpec
      /** Deploys this tag with the repository's `deploy` command from its base branch head, in place of checks. */
      readonly deploy?: DeploySpec
      /** Reads the repository's tags for the next version, in place of checks. */
      readonly versions?: VersionsSpec
      /** Compares two revisions' histories, in place of checks. */
      readonly compare?: CompareSpec
      /** Reads how the Repository Profile differs between two revisions, in place of checks. */
      readonly profileChange?: ProfileChangeSpec
      /** Reads what this release tag builds, for Kitman to add its Release and the digests kept there, in place of checks. */
      readonly releaseBuild?: ReleaseBuildSpec
      /** Merges these heads onto their target and pushes them as one train branch, in place of checks. */
      readonly train?: TrainSpec
      /** Reads the repository's Surfaces at its base branch head, or which of them a change touches, in place of checks. */
      readonly surfaces?: SurfacesSpec
      /**
       * Runs the repository's command of this name at the revision, in place of checks; settles at once as missing
       * when its Repository Profile gives none.
       */
      readonly command?: CommandSpec
      /** Precomputed shipped commits for authorizing a `release` command's `act: 'tag'` lease check without forge HTTP calls in Postgres. */
      readonly releaseShips?: ReleaseShippedCommits
    }
  ) => Effect.Effect<{ readonly verificationId: string }, Error>
  /**
   * Reads, from the forge, the deploy files of each waiting deploy to a target that names Runners, or of deploy
   * `verificationId`, or those runner `runnerId` could take. One that does not match what a person last approved for its
   * target asks them, and is offered to no Runner until they approve it.
   */
  readonly readDeployFiles: (input: {
    readonly workspaceId?: string
    readonly verificationId?: string
    readonly runnerId?: string
  }) => Effect.Effect<void, Error>
  /**
   * Claims the oldest verification; one whose Runner stopped renewing its lease is claimed again under a new lease.
   * Fails with `WorkHeldBack` when that one needs an Environment larger than `freeMemoryMib`.
   */
  readonly claimVerification: (
    input: EnvironmentClaim & {
      readonly workspaceId: string
      readonly teamIds: readonly string[]
      /** The Runner reaches every Team of the Workspace, so `teamIds` need not list them. */
      readonly everyTeam?: boolean
      /** The Workspaces its owner attached the personal Runner to, where it also serves their work. */
      readonly attachedWorkspaceIds?: readonly string[]
      readonly wholeWorkspace?: boolean
      readonly runnerId: string
      readonly runnerReplicaId: string
      /** The pool of the slot that claims. */
      readonly pool: ResourcePool
      readonly capacitySlot: string
      readonly idempotencyKey: string
      readonly personalOwnerUserId?: string
      readonly leaseDurationSeconds?: number
      readonly now?: Date
      /** The Runner reports it benchmarks a measure; otherwise it is offered only verifications with checks. */
      readonly measures?: boolean
      /** The Runner reports it resolves revisions; otherwise it is offered no resolve. */
      readonly resolves?: boolean
      /** The Runner reports it runs a repository's deploy script; otherwise it is offered no deploy. */
      readonly deploys?: boolean
      /** The Runner reports it reads tags for versions; otherwise it is offered no versions. */
      readonly readsVersions?: boolean
      /** The Runner reports it compares revisions' histories; otherwise it is offered no compare. */
      readonly compares?: boolean
      /** The Runner reports it reads a repository's Surfaces; otherwise it is offered no such read. */
      readonly bringsUpSurfaces?: boolean
      /** The Runner reports it reads a profile change, and this claim may take one; otherwise it is offered none. */
      readonly readsProfileChanges?: boolean
      /** The Runner reports it reads what a release tag builds, and this claim may take one; otherwise it is offered none. */
      readonly readsReleaseBuilds?: boolean
      /** The Runner reports it runs Repository Commands; otherwise it is offered no command. */
      readonly runsCommands?: boolean
      /** The Runner reports it reads the Repository Profile; otherwise it is offered no command or Profile-selected verify. */
      readonly readsProfiles?: boolean
      /** The Runner reports it runs `exclusive` work alone; otherwise it is offered none. */
      readonly isolates?: boolean
      /** The Runner reports it pushes finished work held for a person; otherwise it is offered none. */
      readonly pushesFinishedWork?: boolean
      /** The platforms whose projects the Runner runs; Linux alone when it reports none. */
      readonly projectPlatforms?: readonly ProjectPlatform[]
      /** The architecture the Runner reports Docker builds on; it is offered no `build` for a platform when left out. */
      readonly buildArchitecture?: BuildArchitecture
      /** Offered only a `resolveRevisions`, `profileChange` or `releaseBuild` Step, however many leases its replica holds. */
      readonly resolveOnly?: boolean
      /** Offered only a deploy to a target that names the Runner, however many leases its replica holds. */
      readonly deployOnly?: boolean
      /** Offered only a deploy to a target that names no Runner, however many leases its replica holds. */
      readonly unnamedDeployOnly?: boolean
      /** The Runner claims every deploy beside its slots; a claim for one of them is offered none. */
      readonly deploysBesideSlots?: boolean
      /** Offered no verify Step, measure or command but `deploy`. */
      readonly withoutChecks?: boolean
      /** The verify Steps a claim `withoutChecks` is offered all the same: they go on in an Environment they have. */
      readonly carriesOn?: readonly string[]
      /** Takes back only a lease this claim already holds, never offered work. */
      readonly heldOnly?: boolean
      /** The turn the claim's order was read on: it fails with `ClaimTurnPassed` once the replica is on another. */
      readonly turn?: ClaimTurn | undefined
    }
  ) => Effect.Effect<VerificationClaim | undefined, Error>
  readonly heartbeatVerification: (
    lease: ProgramLease,
    leaseDurationSeconds?: number,
    /** What its checks run in, once its Runner started them. */
    ranIn?: RunnerExecutionBackend
  ) => Effect.Effect<{ readonly settled: boolean }, Error>
  /**
   * Gives the verification back to be offered again; a command, which may have changed something, ends interrupted, save
   * one whose finished work is held. One
   * its Runner could not run, such as a check that stalled, comes back `crashed`: a lost Runner, and the
   * `maxProgramCrashes`th in a row, one whose check stalled on as many tries, or one lost on too many Runners, fails
   * saying why. The checks that finished before one stalled keep their results for the next try.
   */
  readonly releaseVerification: (lease: ProgramLease, crashed?: ProgramCrash) => Effect.Effect<void, Error>
  /**
   * Keeps the commit of a finished command or train the forge refused, with what it reports once pushed, and asks a
   * person about it. Once released it is offered again when the Question closes, to be pushed rather than run.
   */
  readonly holdRefusedPush: (
    lease: ProgramLease,
    held: HeldVerification & RefusedPush & { readonly commit: string }
  ) => Effect.Effect<void, Error>
  /**
   * Checks Kitman already holds evidence for at these trees of the verification's repository, the head's first. A pass
   * at the head older than `gateProofHours` is left out, save in an `inner` verify or for a `landing`'s affected run. One
   * that read the target counts only where that was `targetHead`. With `reuseProof` the checks a pipeline proved at the
   * head are known too, and are in the result's `proof` in place of its checks; `green` is a commit of the head's tree the
   * forge's pipeline passed at.
   */
  readonly knownEvidence: (
    lease: ProgramLease,
    trees: readonly string[],
    at?: { readonly targetHead?: string | undefined; readonly green?: string | undefined }
  ) => Effect.Effect<
    readonly {
      readonly tree: string
      readonly name: string
      readonly command: string
      readonly setup?: string
      readonly unjudgedFailure?: boolean
      readonly passed?: boolean
      readonly skippedTests?: readonly string[]
      readonly ranDigests?: readonly string[]
      readonly evidence?: CheckEvidence
    }[],
    Error
  >
  /** For a verify with `reuseProof`, the commits its repository's pipeline passed at on the forge lately, newest first. */
  readonly greenCommits: (lease: ProgramLease) => Effect.Effect<readonly string[], Error>
  /**
   * The checks a verification runs, selected from the base branch's Repository Profile its Runner read, none without
   * one; refused, with why, when the `verify` names one the repository does not have. A change-scoped `verify` given the
   * files its change touched skips each check whose `paths` match none of them.
   */
  readonly resolveChecks: (
    lease: ProgramLease,
    profile: ProfileChecks | undefined,
    changedFiles?: readonly string[]
  ) => Effect.Effect<CheckSelection & { readonly skipped?: readonly SkippedCheck[] }, Error>
  /** Records the evidence and resolves the Step with it, or fails the Step. */
  readonly completeVerification: (
    lease: ProgramLease,
    outcome:
      | { readonly status: 'completed'; readonly evidence: VerificationEvidence }
      | {
          readonly status: 'failed' | 'canceled'
          readonly failureSummary: string
          /** The cause on its own host the Runner found it failed for. */
          readonly hostCause?: RunnerHostCause
          /** The error class the Runner failed the Step with, which the Step's failure carries as its code. */
          readonly failureClass?: WorkUnitFailureClass
          /** What ran out of the memory of its Environment, which is no failure of it. */
          readonly outOfMemory?: RanOutOfMemory
        }
  ) => Effect.Effect<void, Error>
}

/** The checks a `verify` runs, or why it is refused; `NoChecks` when the base branch declares none and it was given none. */
type CheckSelection =
  | { readonly checks: readonly SelectedCheck[] }
  | { readonly refused: string; readonly failureClass?: 'NoChecks' }

/** Every Runner stops at a refusal, so one that only reads the Profile checks nothing out once Kitman recorded it. */
const profileReadOnly = 'Kitman asked only for the Repository Profile, and has recorded it'

const noChecks = 'The repository has no kitman.config.ts and no conventional checks'

const shownCheck = (check: ApprovedCheck) =>
  `${check.name}: \`${check.command}\`${check.workingDirectory === undefined ? '' : ` in ${check.workingDirectory}`}`

/** Where a verification's checks come from: the base branch's `kitman.config.ts` or task runner files, or none. */
type CheckSource = string | undefined

const sameCommand = (one: ApprovedCheck, other: ApprovedCheck) =>
  one.command === other.command && one.workingDirectory === other.workingDirectory

const distinct = (checks: readonly ApprovedCheck[]) =>
  checks.filter(
    (check, index) => checks.findIndex(other => other.name === check.name && sameCommand(other, check)) === index
  )

/** The names an agent gave two of its suggested and extra checks, which share one name space, with different commands. */
const namedTwice = (request: VerifyRequest) => {
  const agentChecks = distinct([...(request.suggested ?? []), ...(request.extra ?? [])])

  return [
    ...new Set(
      agentChecks.flatMap((check, index) =>
        agentChecks.findIndex(other => other.name === check.name) === index ? [] : [check.name]
      )
    )
  ]
}

/** As many checks as a verification's Work Unit carries. */
const mostChecksPerVerify = 50

/** Whether a verify of `tier` leaves the whole suite and the pipeline to a later one, or to the forge. */
const leavesWhole = (tier: VerifyTier) => tier === 'inner' || tier === 'landing'

/** The check as it runs in a verify of `tier`: whole, or only what the change affects. */
const selectedIn = (tier: VerifyTier, check: RepositoryCheck): SelectedCheck => {
  const { affected } = check
  const whole = Struct.omit(check, ['tier', 'affected'])

  return leavesWhole(tier) && affected !== undefined
    ? { ...whole, command: affected, fullCommand: check.command }
    : whole
}

/**
 * The checks a `verify` runs of the repository's `checks`: those it names, those of its tier, or every one, its
 * pipeline checks included, so what a verify of every tier passes covers what a ChangeRequest's pipeline and its target
 * run. Then its extra checks, each an available check of its name or labelled as suggested. Its suggested checks run in
 * place of them when the repository has none to run. An `inner` or `landing` verify never runs a pipeline check an
 * agent gave it. It may have nothing to run, when every check is the other tier's. Refused, with why, when it names one
 * the repository does not have.
 */
export const selectChecks = (
  checks: readonly RepositoryCheck[],
  request: VerifyRequest,
  source: CheckSource
): CheckSelection => {
  const tier = request.tier ?? 'all'

  const ofTier = checks.filter(check =>
    tier === 'landing' ? check.pipeline !== true : tier === 'all' || tierOf(check) === tier
  )

  const isPipeline = (given: ApprovedCheck) =>
    checks.some(check => check.pipeline === true && (check.name === given.name || sameCommand(check, given)))

  const suggested =
    ofTier.length === 0 && request.checks === undefined && tier !== 'gate'
      ? distinct(request.suggested ?? [])
          .filter(check => tier === 'all' || !isPipeline(check))
          .map(check => ({ ...check, suggested: true }))
      : []

  const runnable: readonly RepositoryCheck[] =
    suggested.length > 0 ? suggested : request.checks === undefined ? ofTier : checks

  const extraChecks = distinct(request.extra ?? [])
  const twice = namedTwice(request)

  // An extra check is the repository's check of its name, so it keeps that check's settings.
  const checkAs = (extra: ApprovedCheck) => checks.find(check => check.name === extra.name)

  const clashing = extraChecks.filter(extra => {
    const found = checkAs(extra)

    return found !== undefined && !sameCommand(found, extra)
  })

  if (twice.length > 0 || clashing.length > 0)
    return {
      refused: [
        ...(clashing.length === 0
          ? []
          : [
              `Already a check of this repository with another command: ${clashing.map(check => check.name).join(', ')}`
            ]),
        ...(twice.length === 0
          ? []
          : [`Two checks named with different commands: ${twice.join(', ')}; give each check its own name`]),
        checks.length === 0
          ? source === undefined
            ? noChecks
            : `${source} declares no checks`
          : `Its checks are ${checks.map(shownCheck).join('; ')}`
      ].join('. ')
    }

  const named = [...new Set(request.checks ?? runnable.map(check => check.name))]

  const runsAnyway = (name: string) => named.includes(name) && runnable.some(check => check.name === name)

  const asChecked = extraChecks.flatMap(extra => {
    const found = checkAs(extra)

    return found === undefined || runsAnyway(found.name) || (leavesWhole(tier) && found.pipeline === true)
      ? []
      : [found]
  })

  const extras = extraChecks.filter(
    extra => checkAs(extra) === undefined && !runsAnyway(extra.name) && !(leavesWhole(tier) && isPipeline(extra))
  )

  const missing = named.filter(name => !runnable.some(check => check.name === name))

  const nothingToRun = named.length === 0 && asChecked.length === 0 && extras.length === 0

  if (missing.length > 0 || (nothingToRun && (tier === 'all' || checks.length === 0)))
    return {
      refused:
        named.length > 0
          ? source === undefined
            ? `Not a check of this repository: ${missing.join(', ')}`
            : `Not a check of ${source}: ${missing.join(', ')}`
          : source === undefined
            ? `${noChecks}; add them to its kitman.config.ts or as conventional tasks`
            : `${source} declares no checks; add some to its checks`,
      ...(nothingToRun && checks.length === 0 ? { failureClass: 'NoChecks' as const } : undefined)
    }

  const selected = [
    ...runnable.filter(check => named.includes(check.name)),
    ...asChecked,
    ...extras.map(check => ({ ...check, suggested: true }))
  ]

  return selected.length > mostChecksPerVerify
    ? {
        refused: `A verify runs at most ${mostChecksPerVerify} checks, and this one would run ${selected.length}; name the ones to run`
      }
    : { checks: selected.map(check => selectedIn(tier, check)) }
}

/** The verifications a Runner takes from the Repository Profile at the Run's base branch head. */
export const readsBaseProfile = or(
  isNotNull(runVerifications.requestJson),
  isNotNull(runVerifications.commandJson),
  isNotNull(runVerifications.deployJson),
  isNotNull(runVerifications.measureJson)
)

const isDeployCommand = sql`${runVerifications.commandJson}->>'run' = ${deployCommandName}`

/** The verifications that never run in an Environment. */
const needsNoEnvironment = or(
  isNotNull(runVerifications.heldWorkJson),
  onlyReadsProfile,
  isDeployCommand,
  isNotNull(runVerifications.deployJson),
  isNotNull(runVerifications.resolveJson),
  isNotNull(runVerifications.versionsJson),
  isNotNull(runVerifications.compareJson),
  isNotNull(runVerifications.profileChangeJson),
  isNotNull(runVerifications.releaseBuildJson),
  isNotNull(runVerifications.trainJson)
)

/** Not `needsNoEnvironment`, of a verification that was read. */
const runsInEnvironment = (verification: Verification) =>
  verification.heldWorkJson === null &&
  !isDeployCommandJson(verification) &&
  verification.requestJson?.profileOf === undefined &&
  verification.deployJson === null &&
  verification.resolveJson === null &&
  verification.versionsJson === null &&
  verification.compareJson === null &&
  verification.profileChangeJson === null &&
  verification.releaseBuildJson === null &&
  verification.trainJson === null

/** The sandbox a Run was started in, for a verification it covers: a Docker build runs where its Runner builds images. */
const coveringRunSandbox = (tx: Transaction, verification: Verification) =>
  runsInEnvironment(verification) && verification.commandJson?.platform === undefined
    ? runSandboxOf(tx, verification.runId)
    : Effect.succeed(null)

/** The Work Unit's verification is one `where` holds for. */
const isVerification = (where: SQL | undefined) =>
  existsPerRow(sql`SELECT 1 FROM ${runVerifications} WHERE ${and(eq(runVerifications.id, workUnits.id), where)}`)

/** A command that may have changed something when its Runner stops, so it ends then: one that finished is only pushed. */
const endsWithItsRunner = (verification: Pick<Verification, 'commandJson' | 'heldWorkJson'>) =>
  verification.commandJson !== null && verification.heldWorkJson === null

/** A command whose Runner was lost: a claim of it only ends it. */
const lostCommand = and(
  isNotNull(workUnits.leaseId),
  isVerification(and(isNotNull(runVerifications.commandJson), isNull(runVerifications.heldWorkJson)))
)

const platformBuilt = sql`${runVerifications.commandJson}->>'platform'`

/** A `build` for a platform that a Runner of `architecture` may not build, or one that reports no Docker builds. */
const buildsElsewhere = (architecture: BuildArchitecture | undefined) =>
  and(
    isNotNull(platformBuilt),
    ...(architecture === undefined
      ? []
      : [
          notInArray(platformBuilt, [...platformsBuiltOn(architecture, false)]),
          or(
            sql`${runVerifications.commandJson}->>'emulate' IS DISTINCT FROM 'true'`,
            notInArray(platformBuilt, [...platformsBuiltOn(architecture, true)])
          )
        ])
  )

const deployLost = (now: Date) => lte(workUnits.leaseExpiresAt, deployLostBefore(now))

const isDeployCommandJson = (verification: Pick<Verification, 'commandJson'>) =>
  verification.commandJson?.run === deployCommandName

const isReleaseCommandJson = (verification: Pick<Verification, 'commandJson'>) =>
  verification.commandJson?.run === releaseCommandName

/**
 * The work that never ran out of memory, or did with less than the Runner gives an Environment for it: one for the
 * checks its settings run there, and for those `inVmRun` holds for.
 */
const fitsAfterOutOfMemory = (claim: EnvironmentClaim, inVmRun: SQL) => {
  const ranOutWith = (mostMib: number) =>
    isVerification(sql`(${runVerifications.outOfMemoryJson}->>'memoryMib')::double precision >= ${mostMib}`)

  return or(
    not(ranOutWith(mostMemoryOf(claim, 'checks'))),
    and(inVmRun, not(ranOutWith(claim.environmentMemoryMib ?? 0)))
  )
}

const deploysTag = (verification: Pick<Verification, 'commandJson' | 'deployJson'>) =>
  verification.deployJson !== null || isDeployCommandJson(verification)

export const offeredVerification = (
  q: Pick<Transaction, 'select'>,
  input: TeamReach &
    EnvironmentClaim & {
      readonly runnerId: string
      readonly runnerReplicaId?: string | undefined
      readonly capacitySlot?: string | undefined
      readonly personalOwnerUserId?: string | undefined
      readonly pool?: ResourcePool | undefined
      readonly measures?: boolean | undefined
      readonly resolves?: boolean | undefined
      readonly resolveOnly?: boolean | undefined
      readonly deployOnly?: boolean | undefined
      readonly unnamedDeployOnly?: boolean | undefined
      readonly deploysBesideSlots?: boolean | undefined
      readonly withoutChecks?: boolean | undefined
      readonly carriesOn?: readonly string[] | undefined
      readonly deploys?: boolean | undefined
      readonly readsVersions?: boolean | undefined
      readonly compares?: boolean | undefined
      readonly bringsUpSurfaces?: boolean | undefined
      readonly readsProfileChanges?: boolean | undefined
      readonly readsReleaseBuilds?: boolean | undefined
      readonly runsCommands?: boolean | undefined
      readonly readsProfiles?: boolean | undefined
      readonly isolates?: boolean | undefined
      readonly pushesFinishedWork?: boolean | undefined
      readonly projectPlatforms?: readonly ProjectPlatform[] | undefined
      readonly buildArchitecture?: BuildArchitecture | undefined
    },
  now: Date
) => {
  const scriptFound = isNotNull(runVerifications.deployScriptFoundAt)
  const foundDeploy = isVerification(and(isNotNull(runVerifications.deployJson), scriptFound))
  const foundDeployCommand = isVerification(and(isDeployCommand, scriptFound))

  const claimable = and(
    sql`${workUnits.kind} = 'verification'`,
    sql`${workUnits.status} = 'active'`,
    or(isNull(workUnits.wakeAt), lte(workUnits.wakeAt, now)),
    claimableRun(q, workUnits.runId, input),
    unpausedRun(workUnits.runId),
    not(awaitsRefusedPush(workUnits.id))
  )

  /** The checks and commands of a Run started in `sandbox`; a Docker build runs where its Runner builds images. */
  const startedIn = (sandbox: RunSandbox, where?: SQL) =>
    existsPerRow(
      q
        .select({ id: runVerifications.id })
        .from(runVerifications)
        .innerJoin(runs, eq(runs.id, runVerifications.runId))
        .where(
          and(
            eq(runVerifications.id, workUnits.id),
            eq(runs.sandbox, sandbox),
            sql`(${needsNoEnvironment}) IS NOT TRUE`,
            isNull(platformBuilt),
            where
          )
        )
    )

  const chosenChecks = input.runSandboxes?.checks ?? []

  // A macOS project's checks run outside `vm` on every Runner.
  const startedElsewhere =
    or(
      startedIn('vm', chosenChecks.includes('vm') ? sql`${verificationPlatform} = 'macos'` : undefined),
      chosenChecks.includes('current')
        ? undefined
        : startedIn('current', sql`${verificationPlatform} IS DISTINCT FROM 'macos'`)
    ) ?? sql`false`

  const supported = and(
    // Any Runner's claim ends a lost command.
    or(lostCommand, not(startedElsewhere)),
    // An older Runner would run the finished command, or build the finished train, again.
    input.pushesFinishedWork === true ? undefined : not(isVerification(isNotNull(runVerifications.heldWorkJson))),
    // A Runner from before measures would decode the Work Unit as one with no checks, and fail it.
    input.measures === true ? undefined : not(isVerification(isNotNull(runVerifications.measureJson))),
    // A Runner from before resolves would run it as a verification with no checks, and report no commits.
    input.resolves === true ? undefined : not(resolvesRevisions(workUnits.id)),
    // A Runner from before versions would run it as a verification with no checks, and report no tags.
    input.readsVersions === true ? undefined : not(isVerification(isNotNull(runVerifications.versionsJson))),
    // A Runner from before compare would run it as a verification with no checks, and report no history.
    input.compares === true ? undefined : not(isVerification(isNotNull(runVerifications.compareJson))),
    // A Runner from before Surfaces would run it as a verification with no checks, and report no Surface.
    input.bringsUpSurfaces === true ? undefined : not(isVerification(isNotNull(runVerifications.surfacesJson))),
    // A Runner from before profile changes would run it as a verification with no checks, and report no change.
    input.readsProfileChanges === true ? undefined : not(isVerification(isNotNull(runVerifications.profileChangeJson))),
    // A Runner from before release builds would run it as a verification with no checks, and report nothing of its tag.
    input.readsReleaseBuilds === true ? undefined : not(isVerification(isNotNull(runVerifications.releaseBuildJson))),
    // A Runner from before commands would run it as a verification with no checks, and report no command.
    input.runsCommands === true ? undefined : not(isVerification(isNotNull(runVerifications.commandJson))),
    // Any Runner's claim ends a lost one, which would otherwise wait for another Runner of its architecture.
    or(lostCommand, not(isVerification(buildsElsewhere(input.buildArchitecture)))),
    // A Runner from before Repository Profiles would run these without the base's Profile: it would pass a verify that
    // Kitman has yet to select checks for, and deploy with an undeclared `.kitman/deploy`.
    input.readsProfiles === true ? undefined : not(isVerification(readsBaseProfile)),
    existsPerRow(
      q
        .select({ id: runVerifications.id })
        .from(runVerifications)
        .innerJoin(runs, eq(runs.id, runVerifications.runId))
        .where(
          and(eq(runVerifications.id, workUnits.id), platformAmong(verificationPlatform, projectPlatformsOf(input)))
        )
    ),
    input.deploys === true ? undefined : not(isVerification(isNotNull(runVerifications.deployJson)))
  )

  // Its target's naming the Runner stands in for who started the Run, and lasts while the Runner serves the repository.
  if (input.deployOnly === true)
    return and(
      claimable,
      eq(workUnits.workspaceId, input.workspaceId),
      isNamedDeploy(workUnits.id, input.runnerId),
      servesDeployRepository(workUnits.id, input.runnerId),
      or(isNull(workUnits.leaseExpiresAt), deployLost(now)),
      not(deployHeldUp(workUnits.id, input, now)),
      approvedDeploy(workUnits.id),
      supported
    )

  return and(
    claimable,
    input.unnamedDeployOnly === true
      ? isDeploy(workUnits.id)
      : and(inPool(input.pool), input.deploysBesideSlots === true ? not(isDeploy(workUnits.id)) : undefined),
    reachedWorkUnit(q, input, false),
    not(isNamedDeploy(workUnits.id)),
    or(isNull(workUnits.leaseExpiresAt), lte(workUnits.leaseExpiresAt, now)),
    or(isNull(workUnits.leaseExpiresAt), deployLost(now), not(isVerification(isDeployCommand))),
    input.resolveOnly === true ? takenBesideSlots(workUnits.id) : undefined,
    fitsAfterOutOfMemory(input, startedIn('vm')),
    offeredOutsideEnvironments(input, 'checks', {
      without: input.withoutChecks,
      needsNone: isVerification(needsNoEnvironment),
      goesOn: or(
        inArray(workUnits.id, [...(input.carriesOn ?? [])]),
        input.withoutChecks === true ? undefined : lostCommand
      ),
      startedIn
    }),
    supported,
    // A Runner from before isolation would run it beside other work, and its failure would be charged to the code.
    input.isolates === true ? undefined : ne(workUnits.resourceClass, 'exclusive'),
    // Any deploying Runner can find there is no script; one found runs with its Runner's own credentials, so only the
    // Run owner's personal Runner is offered it then.
    input.personalOwnerUserId === undefined
      ? not(foundDeploy)
      : or(not(foundDeploy), requestedBy(q, workUnits.runId, input.personalOwnerUserId)),
    // Likewise for the `deploy` command: any Runner may find it missing, and only the owner's runs one found.
    input.personalOwnerUserId === undefined
      ? not(foundDeployCommand)
      : or(not(foundDeployCommand), requestedBy(q, workUnits.runId, input.personalOwnerUserId))
  )
}

type VerificationLaunch = Parameters<VerificationsStore['startVerification']>[1]

/** What a verification can do besides reading the Repository Profile, each under a capability of its own. */
const workBesideProfile = [
  'checks',
  'tier',
  'suggested',
  'extra',
  'measure',
  'resolve',
  'deploy',
  'versions',
  'compare',
  'profileChange',
  'releaseBuild',
  'train',
  'command'
] as const satisfies readonly (keyof VerificationLaunch)[]

export const verificationsStore = ({
  db,
  noticed,
  storedFailureSummary,
  redactorFor,
  redactorForIn,
  deployFiles,
  similarService
}: StoreContext): VerificationsStore => ({
  readDeployFiles: input => readWaitingDeployFiles({ db, noticed, deployFiles }, input),
  noticeWaitingDeploys: candidateNow =>
    Effect.gen(function* () {
      const now = candidateNow ?? (yield* currentDate)

      const waiting = yield* db
        .select({ id: workUnits.id })
        .from(workUnits)
        .innerJoin(runs, eq(runs.id, workUnits.runId))
        .where(
          and(
            sql`${workUnits.kind} = 'verification' AND ${workUnits.status} = 'active'`,
            isNull(workUnits.leaseId),
            eq(runs.status, 'running'),
            unpausedRun(workUnits.runId),
            isNamedDeploy(workUnits.id)
          )
        )

      yield* Effect.forEach(waiting, ({ id }) => db.transaction(tx => noticeIfNamedRunnersOffline(tx, id, now)), {
        discard: true
      })
    }).pipe(noticed),
  startVerification: (lease, launch) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          const run = yield* requireGranted(
            tx,
            lease,
            launch.command !== undefined
              ? 'run_command'
              : launch.deploy !== undefined
                ? 'publish_release'
                : launch.train !== undefined
                  ? 'merge_change_request'
                  : launch.profile !== undefined
                    ? 'read_change_request'
                    : launch.measure === undefined
                      ? 'verify'
                      : 'measure'
          )

          const beside =
            launch.profile === undefined ? [] : workBesideProfile.filter(work => launch[work] !== undefined)

          if (beside.length > 0)
            return yield* new ApplicationError(
              'step_refused',
              `Step "${launch.step}" reads a Repository Profile, so it cannot also ask for ${beside.join(', ')}`
            )

          const [launched] = yield* tx
            .select({ id: runVerifications.id })
            .from(runVerifications)
            .where(and(eq(runVerifications.runId, run.id), eq(runVerifications.deferredName, launch.deferredName)))
            .limit(1)

          if (launched !== undefined) return { verificationId: launched.id }

          const repoBindingId = launch.repoBindingId ?? run.repoBindingId

          if (repoBindingId === null)
            return yield* new ApplicationError(
              'step_refused',
              launch.surfaces === undefined
                ? 'The Run has no repository to verify'
                : 'The Run has no repository to read Surfaces of'
            )

          const elsewhere = repoBindingId !== run.repoBindingId

          if (elsewhere && launch.revision === undefined && launch.profile === undefined)
            return yield* new ApplicationError(
              'step_refused',
              `Step "${launch.step}" names another repository, where the Run has no head; name the revision to verify`
            )

          const [repository] = yield* tx
            .select({
              defaultTargetBranch: repoBindings.defaultTargetBranch,
              projectPlatform: repoBindings.projectPlatform
            })
            .from(repoBindings)
            .where(and(eq(repoBindings.id, repoBindingId), eq(repoBindings.workspaceId, run.workspaceId)))
            .limit(1)

          if (repository === undefined)
            return yield* new ApplicationError('step_refused', `RepoBinding "${repoBindingId}" is not in the Workspace`)

          const projectPlatform = (elsewhere ? null : run.projectPlatform) ?? repository.projectPlatform

          if (projectPlatform === 'windows') return yield* new ApplicationError('step_refused', windowsRunRefusal)

          // A Run that checks nothing out took no platform at its start.
          if (!elsewhere && run.projectPlatform === null && projectPlatform !== null)
            yield* tx.update(runs).set({ projectPlatform }).where(eq(runs.id, run.id))

          const baseHead = `origin/${(elsewhere ? null : run.baseBranch) ?? repository.defaultTargetBranch ?? 'HEAD'}`
          const revision = launch.revision ?? run.headRevision ?? baseHead

          if (launch.command !== undefined) {
            const verificationId = createId()
            const { command } = launch
            const misplaced = platformRefusal(command)

            if (misplaced !== undefined) return yield* new ApplicationError('step_refused', misplaced)

            const releaseRefusal = releaseCommandRefusal(command)

            if (releaseRefusal !== undefined) return yield* new ApplicationError('step_refused', releaseRefusal)

            if (command.release !== undefined && revision.toLowerCase() !== command.release.revision.toLowerCase())
              return yield* new ApplicationError(
                'step_refused',
                `\`release\` metadata revision ${command.release.revision} does not match requested revision ${revision}`
              )

            const build = taggedBuildOf(command)

            const unreleased =
              build === undefined
                ? undefined
                : yield* releaseBuildRefusal(tx, { repoBindingId, tag: build.tag, revision })

            if (unreleased !== undefined) return yield* new ApplicationError('step_refused', unreleased)

            const wrongDigests =
              command.digests === undefined
                ? undefined
                : yield* releaseDigestsRefusal(tx, { repoBindingId, tag: command.args?.[0], digests: command.digests })

            if (wrongDigests !== undefined) return yield* new ApplicationError('step_refused', wrongDigests)

            const manifest = yield* runManifest(tx, run)
            const declared = declaredSecrets(manifest)
            const undeclared = (command.secrets ?? []).filter(name => !declared.includes(name))

            if (undeclared.length > 0)
              return yield* new ApplicationError(
                'capability_denied',
                `Step "${launch.step}" names Secrets its Loop does not declare: ${undeclared.join(', ')}`
              )

            const redact = yield* redactorFor(run.id)

            if (encodeUnknownJsonStringSync(redact(command)) !== encodeUnknownJsonStringSync(command))
              return yield* new ApplicationError(
                'capability_denied',
                `Step "${launch.step}" passes a Secret's value in its env or args; name the Secret in its secrets instead`
              )

            // Only a command at the Run's head in a Loop that writes its checkout changes the Run's branch, and no build
            // for one platform does.
            const branch =
              launch.revision === undefined &&
              command.platform === undefined &&
              command.release === undefined &&
              run.branch !== null &&
              manifestOf(manifest ?? {}).checkout === 'write'
                ? run.branch
                : undefined

            const runBase =
              branch === undefined ? undefined : yield* runBaseRevisionIn(tx, run, repository.defaultTargetBranch)

            yield* tx.insert(workUnits).values({
              id: verificationId,
              workspaceId: run.workspaceId,
              teamId: run.teamId,
              runId: run.id,
              kind: 'verification',
              resourceClass: launch.resourceClass ?? 'compute',
              rootRunCreatedAt: rootRunCreatedAt(run.id)
            })
            yield* tx.insert(runVerifications).values({
              id: verificationId,
              workspaceId: run.workspaceId,
              teamId: run.teamId,
              runId: run.id,
              repoBindingId,
              step: launch.step,
              deferredName: launch.deferredName,
              revision,
              // Its Runner reads the command from the Repository Profile, a build for one platform at `revision`.
              checksJson: [],
              commandJson: {
                ...command,
                ...(branch === undefined
                  ? undefined
                  : { branch, ...(runBase === undefined ? undefined : { runBase }) }),
                ...(launch.releaseShips === undefined ? undefined : { releaseShips: launch.releaseShips })
              }
            })
            yield* launchedDeploy(tx, verificationId, noticed)

            return { verificationId }
          }

          if (
            launch.profile !== undefined ||
            launch.resolve !== undefined ||
            launch.deploy !== undefined ||
            launch.versions !== undefined ||
            launch.compare !== undefined ||
            launch.surfaces !== undefined ||
            launch.profileChange !== undefined ||
            launch.releaseBuild !== undefined ||
            launch.train !== undefined
          ) {
            const verificationId = createId()

            yield* tx.insert(workUnits).values({
              id: verificationId,
              workspaceId: run.workspaceId,
              teamId: run.teamId,
              runId: run.id,
              kind: 'verification',
              resourceClass: launch.deploy === undefined ? 'io' : (launch.resourceClass ?? 'compute'),
              rootRunCreatedAt: rootRunCreatedAt(run.id)
            })
            yield* tx.insert(runVerifications).values({
              id: verificationId,
              workspaceId: run.workspaceId,
              teamId: run.teamId,
              runId: run.id,
              repoBindingId,
              step: launch.step,
              deferredName: launch.deferredName,
              revision: launch.profile === undefined ? baseHead : `origin/${launch.profile.branch}`,
              checksJson: [],
              ...(launch.profile === undefined ? undefined : { requestJson: { profileOf: launch.profile.branch } }),
              ...(launch.resolve === undefined ? undefined : { resolveJson: launch.resolve }),
              ...(launch.deploy === undefined ? undefined : { deployJson: launch.deploy }),
              ...(launch.versions === undefined ? undefined : { versionsJson: launch.versions }),
              ...(launch.compare === undefined ? undefined : { compareJson: launch.compare }),
              ...(launch.surfaces === undefined ? undefined : { surfacesJson: launch.surfaces }),
              ...(launch.profileChange === undefined ? undefined : { profileChangeJson: launch.profileChange }),
              ...(launch.releaseBuild === undefined ? undefined : { releaseBuildJson: launch.releaseBuild }),
              ...(launch.train === undefined ? undefined : { trainJson: launch.train })
            })
            yield* launchedDeploy(tx, verificationId, noticed)

            return { verificationId }
          }

          if (launch.measure !== undefined) {
            const verificationId = createId()

            yield* tx.insert(workUnits).values({
              id: verificationId,
              workspaceId: run.workspaceId,
              teamId: run.teamId,
              runId: run.id,
              kind: 'verification',
              resourceClass: launch.resourceClass ?? 'compute',
              rootRunCreatedAt: rootRunCreatedAt(run.id)
            })
            yield* tx.insert(runVerifications).values({
              id: verificationId,
              workspaceId: run.workspaceId,
              teamId: run.teamId,
              runId: run.id,
              repoBindingId,
              step: launch.step,
              deferredName: launch.deferredName,
              revision,
              checksJson: [],
              measureJson: { ...launch.measure, base: launch.measure.base ?? baseHead }
            })

            return { verificationId }
          }

          const request: VerifyRequest = {
            ...(launch.changedSince === undefined ? undefined : { changedSince: launch.changedSince }),
            ...(launch.checks === undefined ? undefined : { checks: launch.checks }),
            ...(launch.tier === undefined ? undefined : { tier: launch.tier }),
            ...(launch.suggested === undefined || launch.suggested.length === 0
              ? undefined
              : { suggested: launch.suggested }),
            ...(launch.extra === undefined || launch.extra.length === 0 ? undefined : { extra: launch.extra }),
            ...(launch.reuseProof === true ? { reuseProof: true } : undefined)
          }

          // Two of the agent's checks under one name are refused whatever the Profile holds; its Runner selects the rest
          // once it has read the base branch's Repository Profile.
          const twice = namedTwice(request)

          if (twice.length > 0)
            return yield* new ApplicationError(
              'step_refused',
              `Two checks named with different commands: ${twice.join(', ')}; give each check its own name`
            )

          const verificationId = createId()

          yield* tx.insert(workUnits).values({
            id: verificationId,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            kind: 'verification',
            resourceClass: launch.resourceClass ?? 'compute',
            rootRunCreatedAt: rootRunCreatedAt(run.id)
          })
          yield* tx.insert(runVerifications).values({
            id: verificationId,
            workspaceId: run.workspaceId,
            teamId: run.teamId,
            runId: run.id,
            repoBindingId,
            step: launch.step,
            deferredName: launch.deferredName,
            revision,
            checksJson: [],
            requestJson: request,
            rerunFailed: launch.rerunFailed === true
          })

          return { verificationId }
        })
      )
      .pipe(
        Effect.tap(({ verificationId }) =>
          launch.deploy === undefined && launch.command?.run !== deployCommandName
            ? Effect.void
            : // A Runner that asks for the deploy reads them again.
              readWaitingDeployFiles({ db, noticed, deployFiles }, { verificationId }).pipe(
                Effect.catch(error => Effect.logWarning('deploy_files_unread', verificationId, error.message))
              )
        )
      ),
  claimVerification: input =>
    input.teamIds.length === 0 && !reachesEveryTeam(input) && !isAttached(input) && input.deployOnly !== true
      ? Effect.undefined
      : Effect.gen(function* () {
          const now = input.now ?? (yield* currentDate)

          const heldWhere = and(eq(workUnits.kind, 'verification'), heldByClaim(input, now))

          const offeredWhere = (q: Pick<Transaction, 'select'>) => offeredVerification(q, input, now)

          if (
            !(yield* anyRow(
              db
                .select({ id: workUnits.id })
                .from(workUnits)
                .where(heldWhere)
                .unionAll(db.select({ id: workUnits.id }).from(workUnits).where(offeredWhere(db)))
                .limit(1)
            ))
          )
            return undefined

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const leased = () =>
                tx
                  .select({ verification: runVerifications, unit: workUnits })
                  .from(runVerifications)
                  .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))

              const { held, offered } = yield* heldOrOffered(tx, input, now, {
                held: Effect.suspend(() => Effect.map(leased().where(heldWhere).limit(1), ([unit]) => unit)),
                offered: turn =>
                  Effect.gen(function* () {
                    if (input.deployOnly === true) yield* tx.execute(namedDeployClaimLock(input.workspaceId))

                    const [unit] = yield* leased()
                      .where(offeredWhere(tx))
                      .orderBy(...claimOrderBy(now, turn, claimOverdueSince(now, input)))
                      .for('update', { skipLocked: true })
                      .limit(1)

                    return unit
                  })
              })

              const candidate = held ?? offered

              if (candidate === undefined) return undefined

              const { unit } = candidate
              const lost = held === undefined && unit.leaseId !== null
              const stopsItsRunners = lost ? yield* recordLostRunner(tx, candidate, now) : undefined

              // A command may have changed something before its Runner stopped, so it is never run again by itself.
              if (lost && endsWithItsRunner(candidate.verification)) {
                yield* settleCommand(tx, candidate.verification, interrupted, now)

                return undefined
              }

              if (stopsItsRunners !== undefined) {
                yield* failUnrun(tx, candidate.verification, stopsItsRunners, now)

                return undefined
              }

              const runSandbox = yield* coveringRunSandbox(tx, candidate.verification)

              const expected = runsInEnvironment(candidate.verification)
                ? yield* sizeInEnvironment(tx, input, 'checks', {
                    work: verificationSized(candidate.verification),
                    repoBindingId: candidate.verification.repoBindingId,
                    runSandbox,
                    ranOutAtMib: candidate.verification.outOfMemoryJson?.memoryMib
                  })
                : undefined

              if (held === undefined && input.carriesOn?.includes(unit.id) !== true)
                yield* holdUnlessItFits(
                  input,
                  { workUnitId: unit.id, runId: candidate.verification.runId, step: candidate.verification.step },
                  expected
                )

              const verification =
                held === undefined ? yield* pinReleased(tx, candidate.verification, now) : candidate.verification

              // Its target stopped naming the Runner a moment ago, so it is another Runner's to run.
              if (verification === undefined || (input.deployOnly === true && verification.releasedJson === null))
                return undefined

              // Its Release was recorded at another commit since a person approved its deploy files.
              if (
                held === undefined &&
                input.deployOnly === true &&
                verification.releasedJson?.script.revision !== verification.deployFilesJson?.revision
              )
                return undefined

              if (held === undefined && !(yield* deployAllowed(tx, verification, now))) return undefined

              if (held === undefined && !(yield* releaseAllowed(tx, verification, now))) return undefined

              const claimed =
                held ??
                (yield* Effect.gen(function* () {
                  const leasedUnit = yield* leaseWorkUnit(tx, unit, input, now)

                  const [counted] = lost ? yield* countAttempt(tx, verification, now) : [verification]

                  return leasedUnit === undefined || counted === undefined
                    ? undefined
                    : { verification: counted, unit: leasedUnit }
                }))

              if (claimed === undefined) return undefined

              const [repoBinding] = yield* tx
                .select()
                .from(repoBindings)
                .where(eq(repoBindings.id, claimed.verification.repoBindingId))
                .limit(1)

              const [project] = yield* tx
                .select({
                  platform: verificationPlatform,
                  repoBindingId: runs.repoBindingId,
                  subscriptionsBlocked: runs.subscriptionsBlocked
                })
                .from(runVerifications)
                .innerJoin(runs, eq(runs.id, runVerifications.runId))
                .where(eq(runVerifications.id, claimed.verification.id))
                .limit(1)

              if (repoBinding === undefined) return yield* new ApplicationNotFoundError('RepoBinding not found')

              const deploys =
                (claimed.verification.deployJson !== null && input.deploys === true) ||
                isDeployCommandJson(claimed.verification)

              const runsDeployScript =
                deploys &&
                (input.deployOnly === true ||
                  (input.personalOwnerUserId !== undefined &&
                    (yield* requesterOf(tx, claimed.verification.runId)) === input.personalOwnerUserId))

              if (runsDeployScript)
                yield* noticed(resolveDeployWait(claimed.verification.runId, claimed.verification.id))

              return {
                ...claimed,
                repoBinding,
                baselineBranch:
                  claimed.verification.requestJson?.profileOf ?? (yield* baselineBranchIn(tx, claimed.verification)),
                runsDeployScript,
                ...(runSandbox === null ? undefined : { runSandbox }),
                ...(project === undefined || project.platform === null
                  ? undefined
                  : { projectPlatform: project.platform }),
                ...(project === undefined || claimed.verification.requestJson?.profileOf !== undefined
                  ? undefined
                  : { run: project }),
                ...(expected === undefined ? undefined : { expected })
              }
            })
          )
        }).pipe(noticed),
  heartbeatVerification: (lease, leaseDurationSeconds, ranIn) =>
    Effect.gen(function* () {
      const state = yield* heartbeatLease(db, lease, 'verification', leaseDurationSeconds)

      if (!state.settled && ranIn !== undefined)
        yield* db
          .update(runVerifications)
          .set({ ranIn })
          .where(
            and(
              eq(runVerifications.id, lease.workUnitId),
              sql`${runVerifications.ranIn} IS DISTINCT FROM ${ranIn}`,
              exists(
                db
                  .select({ id: workUnits.id })
                  .from(workUnits)
                  .where(
                    and(
                      eq(workUnits.id, lease.workUnitId),
                      sql`${workUnits.status} = 'active'`,
                      heldLeaseWhere(workUnits, claimOf(lease), yield* currentDate)
                    )
                  )
              )
            )
          )

      return state
    }),
  releaseVerification: (lease, crashed) =>
    Effect.gen(function* () {
      const [released] = yield* db
        .select({ commandJson: runVerifications.commandJson, heldWorkJson: runVerifications.heldWorkJson })
        .from(runVerifications)
        .where(eq(runVerifications.id, lease.workUnitId))
        .limit(1)

      if (released === undefined || !endsWithItsRunner(released))
        return yield* crashed === undefined
          ? db.transaction(tx => giveBackStopped(tx, lease))
          : db
              .transaction(tx =>
                Effect.flatMap(currentDate, now =>
                  giveBackUnrun(tx, lease, crashed, now, { storedFailureSummary, redactorFor })
                )
              )
              .pipe(noticed)

      yield* db.transaction(tx =>
        Effect.gen(function* () {
          const verification = yield* requireVerificationLease(tx, lease)

          if (verification.status !== 'waiting') return

          yield* settleCommand(tx, verification, interrupted, yield* currentDate)
        })
      )
    }),
  holdRefusedPush: (lease, { file, missing, commit, ...reported }) =>
    db
      .transaction(tx =>
        Effect.gen(function* () {
          yield* lockMissionEventWaitsIn(tx, lease)
          const verification = yield* requireVerificationLease(tx, lease)
          const branch = verification.trainJson?.branch ?? verification.commandJson?.branch

          if (branch === undefined)
            return yield* new ApplicationError('capability_denied', 'This Step pushes to no branch')
          const { commanded, train } = reported.evidence

          if ((verification.trainJson === null ? commanded : train) === undefined)
            return yield* new ApplicationError('evidence_missing', 'Finished work came to be held without what it did')
          const redact = yield* redactorFor(verification.runId)
          const now = yield* currentDate

          const held: HeldVerification = {
            ...reported,
            evidence: {
              ...reported.evidence,
              ...(commanded === undefined ? undefined : { commanded: redactedCommandResult(redact, commanded) })
            }
          }

          // SAFETY: storable keeps every key, array and non-string value, and only drops characters from strings.
          const heldWorkJson = storable(held) as typeof held

          yield* tx
            .update(runVerifications)
            .set({ heldWorkJson, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))
          yield* askAboutHeldVerificationIn(tx, verification, { file, missing, commit, branch, ref: reported.ref }, now)
        })
      )
      .pipe(noticed),
  resolveChecks: (lease, profile, changedFiles) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const verification = yield* requireVerificationLease(tx, lease)

        // Launched before Repository Profiles, it keeps the checks it launched with.
        const request = verification.requestJson

        if (request === null) return { checks: verification.checksJson }

        const available = profile?.checks ?? []

        const selected: CheckSelection =
          request.profileOf === undefined
            ? selectChecks(available, request, profile?.file)
            : { refused: profileReadOnly }

        yield* tx
          .update(runVerifications)
          .set({
            profileChecksJson: available,
            profileBranch: profile?.branch ?? null,
            profileRevision: profile?.revision ?? null,
            updatedAt: yield* currentDate
          })
          .where(eq(runVerifications.id, verification.id))

        if ('refused' in selected) return selected

        // A check the verify named runs whatever its change touched.
        const { run, skipped } =
          request.changedSince === undefined || changedFiles === undefined
            ? { run: selected.checks, skipped: [] }
            : checksForChange(selected.checks, changedFiles, [
                ...(request.checks ?? []),
                ...(request.extra ?? []).map(check => check.name)
              ])

        yield* tx
          .update(runVerifications)
          .set({ checksJson: run, skippedJson: skipped, updatedAt: yield* currentDate })
          .where(eq(runVerifications.id, verification.id))

        return { checks: run, ...(skipped.length === 0 ? undefined : { skipped }) }
      })
    ),
  greenCommits: lease =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const verification = yield* requireVerificationLease(tx, lease)

        if (verification.requestJson?.reuseProof !== true || verification.requestJson.checks !== undefined) return []

        const head = sql<string>`lower(${events.payloadJson}->>'head')`

        const passed = yield* tx
          .select({ head })
          .from(events)
          .where(
            and(
              eq(events.workspaceId, verification.workspaceId),
              gt(events.receivedAt, provesSince(yield* currentDate)),
              sql`${events.payloadJson}->>'passed' = 'true'`,
              or(
                and(
                  sql`${events.eventType} = 'branch.pipeline'`,
                  sql`${events.payloadJson}->>'repository' = ${verification.repoBindingId}`
                ),
                and(
                  sql`${events.eventType} = 'change_request.pipeline'`,
                  // One a Loop reported is a Runner's, whose evidence Kitman holds.
                  sql`${events.payloadJson}->>'source' = 'forge'`,
                  exists(
                    tx
                      .select({ id: changeRequests.id })
                      .from(changeRequests)
                      .where(
                        and(
                          sql`${changeRequests.id} = ${events.payloadJson}->>'changeRequestId'`,
                          eq(changeRequests.repoBindingId, verification.repoBindingId)
                        )
                      )
                  )
                )
              )
            )
          )
          .groupBy(head)
          .orderBy(desc(max(events.receivedAt)))
          .limit(mostGreenCommits)

        return passed.map(row => row.head).filter(commit => /^[0-9a-f]{40,64}$/u.test(commit))
      })
    ),
  knownEvidence: (lease, trees, { targetHead, green } = {}) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        const verification = yield* requireVerificationLease(tx, lease)
        const [headTree] = trees

        if (headTree === undefined) return []

        const known = yield* tx
          .select({
            tree: verificationEvidence.treeFingerprint,
            revision: verificationEvidence.revision,
            readsTarget: verificationEvidence.readsTarget,
            createdAt: verificationEvidence.createdAt,
            verificationId: verificationEvidence.verificationId,
            durationMs: verificationEvidence.durationMs,
            name: verificationEvidence.name,
            command: verificationEvidence.command,
            workingDirectory: verificationEvidence.workingDirectory,
            status: verificationEvidence.status,
            exitCode: verificationEvidence.exitCode,
            outputTail: verificationEvidence.outputTail,
            testsJson: verificationEvidence.testsJson,
            setupDigest: verificationEvidence.setupDigest,
            environmentJudged: sql<boolean>`coalesce((${verificationEvidence.testsJson}->>'environmentJudged')::boolean, false)`
          })
          .from(verificationEvidence)
          .where(
            and(
              eq(verificationEvidence.repoBindingId, verification.repoBindingId),
              inArray(verificationEvidence.treeFingerprint, [...trees]),
              or(
                sql`${verificationEvidence.readsTarget} = false`,
                targetHead === undefined
                  ? undefined
                  : and(
                      eq(verificationEvidence.targetHead, targetHead),
                      or(
                        eq(verificationEvidence.status, 'passed'),
                        eq(verificationEvidence.verificationId, verification.id)
                      )
                    )
              )
            )
          )

        const since = provesSince(yield* currentDate)

        const tier = verification.requestJson?.tier

        // An inner verify, or the affected run of a landing, only has to find what a change broke; a gate's pass has to
        // hold now.
        const findsBreaks = (name: string) =>
          tier === 'inner' ||
          (tier === 'landing' &&
            verification.checksJson.some(check => check.name === name && check.fullCommand !== undefined))

        const proves = (stored: (typeof known)[number]) =>
          stored.tree !== headTree || stored.status === 'failed' || findsBreaks(stored.name) || stored.createdAt > since

        const finishedEarlier = (stored: Pick<(typeof known)[number], 'verificationId' | 'createdAt'>) =>
          stored.verificationId === verification.id &&
          (verification.resumedAt === null || stored.createdAt > verification.resumedAt)

        // A pipeline can fail on its network or services, so its failure is run again rather than reused.
        // Evidence of a check of this name and command from another directory is not this check's.
        // A check that could not start may start once the checkout is set up, so it runs again, as one an agent named
        // does at the head when it ran no test: its `partOf` may give it the service that test skipped for. A
        // result this verification already got since it last resumed is not run again.
        const held = known.flatMap(({ environmentJudged, ...stored }) => {
          const entry = { tree: stored.tree, name: stored.name, command: stored.command }

          return readsTarget(verification, entry) !== stored.readsTarget ||
            !proves({ ...stored, environmentJudged }) ||
            stored.workingDirectory !== directoryOf(verification, entry) ||
            (!finishedEarlier(stored) &&
              ((stored.status === 'failed' && reruns(verification, entry)) ||
                couldNotStart(stored) ||
                (stored.tree === headTree && suggestedRanNone(verification, stored))))
            ? []
            : [
                {
                  ...entry,
                  ...(stored.setupDigest === null ? undefined : { setup: stored.setupDigest }),
                  ...(stored.status === 'failed' && !environmentJudged ? { unjudgedFailure: true } : undefined),
                  ...(stored.tree === headTree ? undefined : ranTests(stored.testsJson)),
                  ...(stored.tree === headTree && trees.length > 1
                    ? { ...(stored.status === 'passed' ? { passed: true } : undefined), ...heldEvidence(stored) }
                    : undefined)
                }
              ]
        })

        const atHead = (status: 'passed' | 'failed') => (check: SelectedCheck) =>
          known.find(
            stored =>
              stored.tree === headTree &&
              stored.status === status &&
              !stored.readsTarget &&
              proves(stored) &&
              isOfCheck(stored)(wholeCheck(check)) &&
              stored.workingDirectory === (check.workingDirectory ?? '')
          )

        const proof = provedBy(verification, { green, passed: atHead('passed'), failed: atHead('failed') })
        const covered = proof?.checks ?? []

        yield* tx
          .update(runVerifications)
          .set({
            targetHead: targetHead ?? null,
            proofJson: proof ?? null,
            updatedAt: yield* currentDate
          })
          .where(eq(runVerifications.id, verification.id))

        // Known at the baseline too, which has nothing to say of a check that did not run at the head.
        return [
          ...held,
          ...verification.checksJson
            .filter(check => covered.includes(check.name))
            .map(wholeCheck)
            .flatMap(({ name, command }) => trees.map(tree => ({ tree, name, command })))
        ]
      })
    ),
  completeVerification: (lease, reported) =>
    db.transaction(tx =>
      Effect.gen(function* () {
        // A check's output can hold raw bytes, such as a failing assertion printing a gzip body, which Postgres refuses.
        // SAFETY: storable keeps every key, array and non-string value, and only drops characters from strings.
        const outcome = storable(withStorableTestIds(reported)) as typeof reported

        const [current] = yield* tx
          .select({ status: runVerifications.status })
          .from(runVerifications)
          .where(eq(runVerifications.id, lease.workUnitId))
          .limit(1)

        // Whichever settles first wins; a later report for a settled verification is a no-op.
        if (current !== undefined && current.status !== 'waiting') return
        const verification = yield* requireVerificationLease(tx, lease)
        const now = yield* currentDate

        if (outcome.status !== 'completed' && outcome.outOfMemory !== undefined)
          return yield* endOutOfMemory(tx, verification, outcome.outOfMemory, now)

        if (
          outcome.status === 'completed' &&
          deploysTag(verification) &&
          outcome.evidence.deployed === undefined &&
          outcome.evidence.commanded === undefined &&
          outcome.evidence.deployScriptFound === true
        ) {
          if (verification.deployScriptFoundAt !== null)
            return yield* new ApplicationError('evidence_missing', 'The deploy script was already found; run it')

          yield* tx
            .update(runVerifications)
            .set({ deployScriptFoundAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          yield* tx
            .update(workUnits)
            .set({ ...noLease, leaseAttempt: 0, updatedAt: now })
            .where(eq(workUnits.id, verification.id))

          return yield* noticed(noticeIfNoDeployRunner(tx, verification, now))
        }

        // Its Runner reports the refusal it stopped at as a failure, but what it read before is the result.
        if (verification.requestJson?.profileOf !== undefined && verification.profileChecksJson !== null) {
          const read: ProfileRead = {
            branch: verification.profileBranch ?? verification.requestJson.profileOf,
            ...(verification.profileRevision === null ? undefined : { revision: verification.profileRevision })
          }

          yield* settleWorkUnit(tx, verification.id, 'completed', now)
          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: read, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(read), now)
        }

        yield* settleWorkUnit(tx, verification.id, outcome.status, now)
        yield* cancelHeldQuestion(tx, verification.id, now)

        if (outcome.status === 'failed' && outcome.hostCause !== undefined)
          yield* recordHostCauseIn(tx, {
            workUnitId: verification.id,
            runnerId: lease.leaseOwnerId,
            hostCause: outcome.hostCause
          })

        if (outcome.status !== 'completed') {
          const failureSummary = yield* storedFailureSummary(verification.runId, outcome.failureSummary)

          yield* tx
            .update(runVerifications)
            .set({
              status: outcome.status,
              failureSummary,
              completedAt: now,
              updatedAt: now
            })
            .where(eq(runVerifications.id, verification.id))

          yield* emitVerificationSignalIn(tx, { ...verification, status: outcome.status, resultJson: null }, now)

          yield* settleDeferred(
            tx,
            verification.runId,
            verification.deferredName,
            journalFailure(
              JournalStepFailed.make({
                step: verification.step,
                reason: failureSummary,
                ...(outcome.failureClass === undefined ? undefined : { code: outcome.failureClass })
              })
            ),
            now
          )

          return yield* settleDeployAct(tx, verification, {
            outcome: isCommandTimedOut(deployCommandName, outcome.failureSummary)
              ? 'timed_out'
              : failedOutcome(outcome.failureClass),
            detail: failureSummary
          })
        }

        if (verification.deployJson !== null) {
          const { deployed } = outcome.evidence

          if (deployed === undefined)
            return yield* new ApplicationError('evidence_missing', 'A deploy came back without what the script did')

          const redact = yield* redactorFor(verification.runId)
          const redacted = redactedDeployOutcome(redact, deployed)

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: redacted, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))
          yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(redacted), now)

          return yield* settleDeployAct(tx, verification, scriptedDeployEnd(verification, redacted))
        }

        if (verification.commandJson !== null) {
          const { commanded } = outcome.evidence

          if (commanded === undefined)
            return yield* new ApplicationError('evidence_missing', 'A command came back without what it did')

          const redact = yield* redactorForIn(tx, verification.runId)
          const { pushed, boundary } = outcome.evidence

          const result = redactedCommandResult(redact, commanded)

          if (pushed !== undefined && verification.commandJson.branch !== undefined) {
            yield* tx.update(runs).set({ headRevision: pushed, updatedAt: now }).where(eq(runs.id, verification.runId))
            yield* enqueueRunDiffStatIn(tx, { runId: verification.runId, headSha: pushed })
            const [updatedRun] = yield* tx.select().from(runs).where(eq(runs.id, verification.runId)).limit(1)

            if (updatedRun !== undefined)
              yield* triggerRunClassificationsIn(tx, updatedRun, {
                now,
                redact,
                skipDiffInputs: true,
                similar: similarService ?? taskSimilarIn(tx)
              })
            // Its change reaches Oversight's rules as an agent Step's does.
            yield* noticed(
              boundaryReachedIn(
                tx,
                { id: verification.id, runId: verification.runId, stepKey: verification.step, checkout: 'write' },
                { output: result, ...(boundary === undefined ? undefined : { boundary }) }
              )
            )
          }

          const build = taggedBuildOf(verification.commandJson)

          if (build !== undefined && result.status === 'exited' && result.exitCode === 0) {
            const { buildDigests } = outcome.evidence

            if (buildDigests === undefined)
              return yield* new ApplicationError('evidence_missing', 'A build came back without the digests it pushed')

            yield* keepBuildDigests(tx, verification, { ...build, digests: buildDigests }, now)
          }

          return yield* settleCommand(tx, verification, result, now, true)
        }

        if (verification.versionsJson !== null) {
          const read = outcome.evidence.versions

          if (read === undefined)
            return yield* new ApplicationError(
              'evidence_missing',
              'A versions read came back without what the tags say'
            )

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: read, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(read), now)
        }

        if (verification.compareJson !== null) {
          const { history } = outcome.evidence

          if (history === undefined)
            return yield* new ApplicationError('evidence_missing', 'A compare came back without the histories it read')

          const mergedAs = yield* mergedAsIn(tx, verification, [...history.ahead.commits, ...history.behind.commits])

          const comparison = comparisonOf(history, mergedAs)

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: comparison, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(
            tx,
            verification.runId,
            verification.deferredName,
            journalSuccess(comparison),
            now
          )
        }

        if (verification.profileChangeJson !== null) {
          const { profileChange } = outcome.evidence

          if (profileChange === undefined)
            return yield* new ApplicationError('evidence_missing', 'A profile change came back without what differs')

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: profileChange, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(
            tx,
            verification.runId,
            verification.deferredName,
            journalSuccess(profileChange),
            now
          )
        }

        if (verification.releaseBuildJson !== null) {
          const { tagBuild } = outcome.evidence

          if (tagBuild === undefined)
            return yield* new ApplicationError(
              'evidence_missing',
              'A release build read came back without what the tag builds'
            )

          const read = yield* releaseBuildOf(
            tx,
            verification.repoBindingId,
            verification.releaseBuildJson.tag,
            tagBuild
          )

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: read, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(read), now)
        }

        if (verification.trainJson !== null) {
          const { train } = outcome.evidence

          if (train === undefined)
            return yield* new ApplicationError('evidence_missing', 'A train came back without what was built')

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: train, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(train), now)
        }

        if (verification.surfacesJson !== null) {
          const read = outcome.evidence.surfaces

          const result = surfacesResult(verification.surfacesJson, verification.repoBindingId, read)

          if (result === undefined)
            return yield* new ApplicationError('evidence_missing', 'A read of Surfaces came back without them')

          yield* tx
            .update(runVerifications)
            .set({
              status: 'completed',
              resultJson: result,
              ...(read?.kind === 'described' ? { surfacesReadJson: read } : undefined),
              completedAt: now,
              updatedAt: now
            })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(result), now)
        }

        if (verification.resolveJson !== null) {
          const { resolved } = outcome.evidence

          if (resolved === undefined || resolved.commits.length !== verification.resolveJson.revisions.length)
            return yield* new ApplicationError(
              'evidence_missing',
              'A resolve came back without a commit for each revision'
            )

          yield* tx
            .update(runVerifications)
            .set({ status: 'completed', resultJson: resolved, completedAt: now, updatedAt: now })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(resolved), now)
        }

        if (verification.measureJson !== null) {
          const { measurement } = outcome.evidence

          if (measurement === undefined)
            return yield* new ApplicationError('evidence_missing', 'A measurement came back without its samples')

          yield* tx
            .update(runVerifications)
            .set({
              status: 'completed',
              treeFingerprint: outcome.evidence.head.tree,
              resultJson: measurement,
              completedAt: now,
              updatedAt: now
            })
            .where(eq(runVerifications.id, verification.id))

          return yield* settleDeferred(
            tx,
            verification.runId,
            verification.deferredName,
            journalSuccess(measurement),
            now
          )
        }

        const redact = yield* redactorFor(verification.runId)
        const head = redactedTreeEvidence(redact, outcome.evidence.head)

        const baseline =
          outcome.evidence.baseline === undefined ? undefined : redactedTreeEvidence(redact, outcome.evidence.baseline)

        yield* requireCheckFiles(tx, verification, [
          outcome.evidence.head,
          ...(outcome.evidence.baseline === undefined ? [] : [outcome.evidence.baseline])
        ])
        yield* recordEvidence(tx, verification, head)

        if (baseline !== undefined) yield* recordEvidence(tx, verification, baseline)

        const proved = withoutProved(verification, head)
        const result = yield* verifyResult(tx, proved, head, baseline, outcome.evidence.environment)

        yield* tx
          .update(runVerifications)
          .set({
            status: 'completed',
            treeFingerprint: head.tree,
            baselineTreeFingerprint: baseline?.tree ?? null,
            checksJson: proved.checksJson,
            proofJson: proved.proofJson,
            resultJson: result,
            completedAt: now,
            updatedAt: now
          })
          .where(eq(runVerifications.id, verification.id))

        yield* emitVerificationSignalIn(tx, { ...verification, status: 'completed', resultJson: result }, now)

        yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(result), now)
      })
    )
})

/** Locks the verification and then its Work Unit, failing unless `lease` still holds it. */
export const requireVerificationLease = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const [verification] = yield* tx
      .select()
      .from(runVerifications)
      .where(eq(runVerifications.id, lease.workUnitId))
      .for('update')
      .limit(1)

    if (verification === undefined) return yield* new ApplicationNotFoundError('Verification not found')
    yield* requireLease(tx, lease, 'verification')

    return verification
  })

const namedDeployOf = (tx: Transaction, verificationId: string) =>
  Effect.map(
    tx.select({ named: namedDeploy }).from(runVerifications).where(eq(runVerifications.id, verificationId)).limit(1),
    ([row]) => row?.named ?? undefined
  )

/**
 * Tells the Workspace's owners and admins, who name a target's Runners, when a deploy waits and none of them that still
 * serves the repository is online.
 */
const noticeIfNamedRunnersOffline = (tx: Transaction, verificationId: string, now: Date) =>
  Effect.gen(function* () {
    const named = yield* namedDeployOf(tx, verificationId)

    const waitsFor = named?.runners[0]

    if (named === undefined || waitsFor === undefined) return

    const runnerIds = named.runners.flatMap(runner => (runner.serves ? [runner.id] : []))

    if (yield* anyRunnerOnline(tx, runnerIds, now)) return

    const [run] = yield* tx
      .select(getTableColumns(runs))
      .from(runs)
      .innerJoin(runVerifications, eq(runVerifications.runId, runs.id))
      .where(eq(runVerifications.id, verificationId))
      .limit(1)

    if (run === undefined) return

    yield* notify(tx, {
      run,
      kind: 'no_runner',
      cause: deployWaitCause(verificationId),
      shown: `no Runner that deploys to ${named.target}`,
      reason: `It waits to deploy: ${namedRunnersOfflineWords(named.target, named.runners)}.`,
      waitsFor: { runnerId: waitsFor.id, recipients: yield* workspaceAdminsOf(tx, run.workspaceId) }
    })
  })

/**
 * Tells the Run's owner when a found deploy script or `deploy` command waits for their personal Runner, and none online
 * can run it.
 */
const noticeIfNoDeployRunner = (tx: Transaction, verification: Verification, now: Date) =>
  Effect.gen(function* () {
    if ((yield* namedDeployOf(tx, verification.id)) !== undefined)
      return yield* noticeIfNamedRunnersOffline(tx, verification.id, now)

    const [run] = yield* tx.select().from(runs).where(eq(runs.id, verification.runId)).limit(1)
    const owner = run === undefined ? undefined : deliveryOwnerOf(run)

    if (run === undefined || owner === undefined) return

    const command = verification.commandJson !== null

    if (
      yield* personalDeployRunnerOnline(tx, {
        workspaceId: run.workspaceId,
        ownerUserId: owner,
        capability: command ? 'command' : 'deploy',
        now
      })
    )
      return

    yield* notify(tx, {
      run,
      kind: 'no_runner',
      cause: deployWaitCause(verification.id),
      shown: command
        ? 'no personal Runner online to run the deploy command'
        : "no personal Runner online to run the repository's deploy command"
    })
  })

const countAttempt = (tx: Transaction, verification: Verification, now: Date) =>
  tx
    .update(runVerifications)
    .set({
      attempt: verification.attempt + 1,
      repositoriesJson: null,
      // Finished work is only pushed again, so what it ran in stands.
      ...(verification.heldWorkJson === null ? { ranIn: null } : undefined),
      updatedAt: now
    })
    .where(eq(runVerifications.id, verification.id))
    .returning()

/** Locks the verifications whose leases lapsed, each followed by its Work Unit. */
export const lockExpiredVerifications = (tx: Transaction, now: Date, workspaceIds?: readonly string[]) =>
  workspaceIds !== undefined && workspaceIds.length === 0
    ? Effect.succeed([])
    : tx
        .select({ verification: runVerifications, unit: workUnits })
        .from(runVerifications)
        .innerJoin(workUnits, eq(workUnits.id, runVerifications.id))
        .where(
          and(
            sql`${workUnits.kind} = 'verification' AND ${workUnits.status} = 'active'`,
            lapsedLease(now),
            // `lapsedLease` also counts a lease that has not ended, when its Runner no longer serves it.
            or(and(sql`(${isDeployCommand}) IS NOT TRUE`, not(isNamedDeploy(workUnits.id))), deployLost(now)),
            workspaceIds === undefined ? undefined : inArray(workUnits.workspaceId, [...workspaceIds])
          )
        )
        .orderBy(asc(runVerifications.id))
        .for('update', { skipLocked: true })
        .limit(100)

const deployDetailLimit = 1200

/** A deploy's outcome redacted of the Run's Secrets, cut again to its limits: a marker can be longer than a value. */
export const redactedDeployOutcome = (redact: Redact, outcome: DeployOutcome): DeployOutcome => {
  // SAFETY: redacting replaces only Secret values inside strings, so the outcome keeps its shape.
  const redacted = redact(outcome) as DeployOutcome

  return {
    ...redacted,
    detail: storableText(redacted.detail.slice(-deployDetailLimit)),
    ...(redacted.outputTail === undefined
      ? undefined
      : { outputTail: storableText(redacted.outputTail.slice(-commandTextLimit)) })
  }
}

/** A command's result redacted of the Run's Secrets, cut again to its limits: a marker can be longer than a value. */
const redactedCommandResult = (redact: Redact, result: CommandResult): CommandResult => {
  if (result.status !== 'exited') return result

  // SAFETY: redacting replaces only Secret values inside strings, so the result keeps its shape.
  const redacted = redact(result) as typeof result

  return {
    ...redacted,
    lastLine: redacted.lastLine.slice(-commandTextLimit),
    outputTail: redacted.outputTail.slice(-commandTextLimit)
  }
}

/** A tree's evidence redacted of the Run's Secrets, which a check on a Runner without a sandbox holds as values. */
const redactedTreeEvidence = (redact: Redact, evidence: TreeEvidence): TreeEvidence => {
  // SAFETY: redacting replaces only Secret values inside strings, so the evidence keeps its shape.
  const redacted = redact(evidence) as TreeEvidence

  return {
    ...redacted,
    checks: redacted.checks.map(check => ({ ...check, outputTail: check.outputTail.slice(-checkOutputTailLimit) }))
  }
}

const interrupted: CommandResult = { status: 'interrupted' }

const settleDeployAct = (
  tx: Transaction,
  verification: Pick<Verification, 'runId' | 'step' | 'commandJson' | 'deployJson'>,
  end: DeployActEnd | undefined
) =>
  end !== undefined && deploysTag(verification)
    ? settleGrantActIn(tx, { runId: verification.runId, stepKey: verification.step, act: 'deploy', ...end })
    : Effect.void

/** The codes of a deploy or release command that ended before anything ran. */
const refusedBeforeRunning = new Set<string | undefined>([
  'DeployRefused',
  'DeployNotApproved',
  'ReleaseCommandRefused',
  'DeliveryGrantRequired'
] satisfies WorkUnitFailureClass[])

const failedOutcome = (code: string | undefined) => (refusedBeforeRunning.has(code) ? 'refused' : 'failed')

/** Settles a `command` Step with what it came to; its Work Unit is done already when `settled` says so. */
const settleCommand = (
  tx: Transaction,
  verification: Pick<Verification, 'id' | 'runId' | 'step' | 'deferredName' | 'commandJson' | 'deployJson'>,
  result: CommandResult,
  now: Date,
  settled = false
) =>
  Effect.gen(function* () {
    if (!settled) yield* settleWorkUnit(tx, verification.id, 'completed', now)

    yield* tx
      .update(runVerifications)
      .set({ status: 'completed', resultJson: result, completedAt: now, updatedAt: now })
      .where(eq(runVerifications.id, verification.id))

    yield* settleDeferred(tx, verification.runId, verification.deferredName, journalSuccess(result), now)

    yield* settleDeployAct(tx, verification, commandedDeployEnd(verification, result))
  })

/**
 * Offers an expired verification again as its next attempt: a lost Runner never uses up its attempts, but one that keeps
 * losing its Runners fails. An expired command ends interrupted instead, unless it finished and is only to be pushed.
 */
export const expireVerificationLease = (tx: Transaction, leased: LeasedVerification, now: Date) =>
  Effect.gen(function* () {
    const { verification } = leased
    const stopsItsRunners = yield* recordLostRunner(tx, leased, now)

    if (endsWithItsRunner(verification)) return yield* settleCommand(tx, verification, interrupted, now)

    if (stopsItsRunners !== undefined) return yield* failUnrun(tx, verification, stopsItsRunners, now)

    yield* tx
      .update(workUnits)
      .set({ ...noLease, updatedAt: now })
      .where(eq(workUnits.id, verification.id))
    yield* countAttempt(tx, verification, now)
  })

/**
 * Offers a verification that ran out of memory again, as its next attempt, while a Runner has more for it. A command that
 * did ends interrupted instead, but when it was its setup, before the command began.
 */
const endOutOfMemory = (tx: Transaction, verification: Verification, ran: RanOutOfMemory, now: Date) =>
  Effect.gen(function* () {
    if (verification.commandJson !== null && ran.work.kind !== 'setup')
      return yield* settleCommand(
        tx,
        verification,
        {
          status: 'interrupted',
          reason: 'out_of_memory',
          ...(ran.images === undefined ? undefined : { images: ran.images })
        },
        now
      )

    const outOfMemoryJson = { ...ran, times: (verification.outOfMemoryJson?.times ?? 0) + 1 }

    yield* tx.update(runVerifications).set({ outOfMemoryJson }).where(eq(runVerifications.id, verification.id))
    const failure = yield* outOfMemoryFailure(tx, verification.id, outOfMemoryJson, now)

    if (failure !== undefined) return yield* failUnrun(tx, verification, failure, now, 'out_of_memory')

    yield* tx
      .update(workUnits)
      .set({ ...noLease, updatedAt: now })
      .where(eq(workUnits.id, verification.id))
    yield* countAttempt(tx, verification, now)
  })

/** A verification whose Runner stopped, offered again. Its checks start over, so those are a try of their own. */
const giveBackStopped = (tx: Transaction, lease: ProgramLease) =>
  Effect.gen(function* () {
    const verification = yield* requireVerificationLease(tx, lease)
    const now = yield* currentDate

    yield* tx
      .update(workUnits)
      .set({ ...noLease, consecutiveCrashes: 0, updatedAt: now })
      .where(eq(workUnits.id, verification.id))

    if (verification.requestJson !== null) yield* countAttempt(tx, verification, now)
  })

/** Records the results of the checks that finished before `stalled`, and that it stalled; why to end, once it did too often. */
const recordStall = (
  tx: Transaction,
  verification: Verification,
  { check, silentMs, finished }: StalledCheck,
  now: Date,
  redactorFor: StoreContext['redactorFor']
) =>
  Effect.gen(function* () {
    const redact = yield* redactorFor(verification.runId)
    yield* requireCheckFiles(tx, verification, finished)

    // SAFETY: storable keeps every key, array and non-string value, and only drops characters from strings.
    for (const tree of storable(finished.map(treeWithStorableTestIds)) as readonly TreeEvidence[])
      yield* recordEvidence(tx, verification, redactedTreeEvidence(redact, tree))

    const stalls: readonly CheckStall[] = [
      ...verification.stallsJson,
      { check, silentMs, attempt: verification.attempt, stalledAt: now.toISOString() }
    ]

    yield* tx.update(runVerifications).set({ stallsJson: stalls }).where(eq(runVerifications.id, verification.id))

    const { resumedAt } = verification

    const tries = stalls.filter(
      stall => stall.check === check && (resumedAt === null || Date.parse(stall.stalledAt) > resumedAt.getTime())
    ).length

    return tries < maxProgramCrashes ? undefined : `The check "${check}" stalled on ${tries} tries, as many as it gets`
  })

/** A verification its Runner could not run, offered again as a lost Runner's, unless it keeps coming back unrun. */
const giveBackUnrun = (
  tx: Transaction,
  lease: ProgramLease,
  crashed: ProgramCrash,
  now: Date,
  { storedFailureSummary, redactorFor }: Pick<StoreContext, 'storedFailureSummary' | 'redactorFor'>
) =>
  Effect.gen(function* () {
    const verification = yield* requireVerificationLease(tx, lease)
    const unit = yield* requireLease(tx, lease, 'verification')
    const consecutiveCrashes = unit.consecutiveCrashes + 1

    const keepsStalling =
      crashed.stalled === undefined
        ? undefined
        : yield* recordStall(tx, verification, crashed.stalled, now, redactorFor)

    const stopsItsRunners = yield* recordLostRunner(tx, { verification, unit }, now, unrunLead)

    const failure =
      keepsStalling ??
      stopsItsRunners ??
      (consecutiveCrashes >= maxProgramCrashes ? `${unrunLead} ${consecutiveCrashes} times in a row` : undefined)

    if (failure !== undefined) {
      const reason = yield* storedFailureSummary(verification.runId, `${failure}. The last time: ${crashed.reason}`)

      if (crashed.hostCause !== undefined)
        yield* recordHostCauseIn(tx, {
          workUnitId: verification.id,
          runnerId: lease.leaseOwnerId,
          hostCause: crashed.hostCause
        })

      return yield* failUnrun(tx, verification, reason, now, crashed.failureClass)
    }

    yield* tx
      .update(workUnits)
      .set({ ...noLease, consecutiveCrashes, updatedAt: now })
      .where(eq(workUnits.id, verification.id))
    yield* countAttempt(tx, verification, now)
  })

/**
 * A verification whose Runner could not fetch its repository, so nothing of it ran: offered again after a wait, a
 * command too, and failed once its fresh starts are spent. The Runner is not lost, so none is recorded.
 */
export const giveBackUnfetched = (
  tx: Transaction,
  lease: ProgramLease,
  unfetched: ProgramCrash,
  now: Date,
  storedFailureSummary: StoreContext['storedFailureSummary']
) =>
  Effect.gen(function* () {
    const verification = yield* requireVerificationLease(tx, lease)
    const { consecutiveCrashes: restarts } = yield* requireLease(tx, lease, 'verification')

    if (restarts >= maxForgeRestarts) {
      const reason = yield* storedFailureSummary(verification.runId, `${unfetchedAgain(restarts)}${unfetched.reason}`)

      return yield* failUnrun(tx, verification, reason, now, 'ForgeUnreachable')
    }

    yield* tx
      .update(workUnits)
      .set({
        ...noLease,
        consecutiveCrashes: restarts + 1,
        wakeAt: toDate(now.getTime() + forgeRestartWait(restarts)),
        updatedAt: now
      })
      .where(eq(workUnits.id, verification.id))
    yield* countAttempt(tx, verification, now)
  })

/**
 * Records what a deploy runs from, read again at each offer as its target may name Runners since. One that may not run
 * fails, and is undefined.
 */
const pinReleased = (tx: Transaction, verification: Verification, now: Date) =>
  !deploysTag(verification)
    ? Effect.succeed(verification)
    : Effect.gen(function* () {
        const released = (yield* releasedDeployOf(tx, verification)) ?? null

        const [pinned] = yield* tx
          .update(runVerifications)
          .set({ releasedJson: released, updatedAt: now })
          .where(eq(runVerifications.id, verification.id))
          .returning()

        return pinned
      }).pipe(
        Effect.catchTag('ReleasedDeployRefused', refusal =>
          Effect.as(failUnrun(tx, verification, refusal.message, now, 'DeployRefused'), undefined)
        )
      )

/**
 * Whether the deploy may be offered to a Runner: any verification but a deploy may. In a Mission a deploy needs full
 * auto, a person's approval or a live delivery grant, whose act this records; without one it fails unrun.
 */
const deployAllowed = (tx: Transaction, verification: Verification, now: Date) =>
  deploysTag(verification)
    ? Effect.gen(function* () {
        const [run] = yield* tx.select().from(runs).where(eq(runs.id, verification.runId)).limit(1)

        if (run === undefined) return false

        yield* authorizeDeliveryActIn(tx, {
          run,
          act: 'deploy',
          stepKey: verification.step,
          repoBindingId: verification.repoBindingId,
          target: deployTargetOf(verification),
          tag: deployedTag(verification)
        })

        return true
      }).pipe(
        Effect.catchIf(
          error => error instanceof DeliveryGrantRequired,
          refusal => Effect.as(failUnrun(tx, verification, refusal.message, now, 'DeliveryGrantRequired'), false)
        )
      )
    : Effect.succeed(true)

/**
 * Whether a `release` command may be offered to a Runner: any verification but a `release` command may. In a Mission it
 * needs full auto, a person's approval or a live delivery grant covering `act: 'tag'` and its precomputed `ships`,
 * whose `started` act this records under the same `share` lock revocation takes. Without one it fails unrun.
 * Never performs forge HTTP calls inside the Postgres transaction.
 */
const releaseAllowed = (tx: Transaction, verification: Verification, now: Date) =>
  isReleaseCommandJson(verification)
    ? Effect.gen(function* () {
        const [run] = yield* tx.select().from(runs).where(eq(runs.id, verification.runId)).limit(1)

        if (run === undefined) return false

        const release = verification.commandJson?.release

        if (release === undefined)
          return yield* Effect.as(
            failUnrun(
              tx,
              verification,
              `\`${releaseCommandName}\` requires release metadata with \`tag\` and \`revision\``,
              now,
              'ReleaseCommandRefused'
            ),
            false
          )

        yield* authorizeDeliveryActIn(tx, {
          run,
          act: 'tag',
          stepKey: verification.step,
          repoBindingId: verification.repoBindingId,
          tag: release.tag,
          revision: release.revision,
          ...(verification.commandJson?.releaseShips === undefined
            ? undefined
            : { ships: verification.commandJson.releaseShips })
        })

        return true
      }).pipe(
        Effect.catchIf(
          error => error instanceof DeliveryGrantRequired,
          refusal => Effect.as(failUnrun(tx, verification, refusal.message, now, 'DeliveryGrantRequired'), false)
        )
      )
    : Effect.succeed(true)

type DeployFilesContext = Pick<StoreContext, 'db' | 'noticed' | 'deployFiles'>

/** How many deploys' files one claim reads from the forge at once. */
const deployFileReads = 8

const readWaitingDeployFiles = (
  context: DeployFilesContext,
  input: Parameters<VerificationsStore['readDeployFiles']>[0]
) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const unapproved = yield* context.db
      .select({ id: workUnits.id })
      .from(workUnits)
      .innerJoin(runs, eq(runs.id, workUnits.runId))
      .where(
        and(
          sql`${workUnits.kind} = 'verification' AND ${workUnits.status} = 'active'`,
          input.workspaceId === undefined ? undefined : eq(workUnits.workspaceId, input.workspaceId),
          input.verificationId === undefined ? undefined : eq(workUnits.id, input.verificationId),
          isNamedDeploy(workUnits.id, input.runnerId),
          or(isNull(workUnits.leaseExpiresAt), deployLost(now)),
          eq(runs.status, 'running'),
          unpausedRun(workUnits.runId),
          not(approvedDeploy(workUnits.id)),
          not(awaitsDeployApproval(workUnits.id))
        )
      )
      .orderBy(asc(workUnits.id))

    yield* Effect.forEach(
      unapproved,
      ({ id }) =>
        readDeployFilesOf(context, id, now).pipe(
          Effect.catch(error => Effect.logWarning('deploy_files_unread', id, error.message))
        ),
      { concurrency: deployFileReads, discard: true }
    )
  })

/** Reads one deploy's files outside any transaction, as the forge may be slow, and then judges them. */
const readDeployFilesOf = ({ db, noticed, deployFiles }: DeployFilesContext, verificationId: string, now: Date) =>
  Effect.gen(function* () {
    const deploy = yield* db.transaction(tx =>
      Effect.gen(function* () {
        const [verification] = yield* tx
          .select()
          .from(runVerifications)
          .where(eq(runVerifications.id, verificationId))
          .for('update')
          .limit(1)

        if (verification?.status !== 'waiting') return undefined
        const pinned = yield* pinReleased(tx, verification, now)
        const script = pinned?.releasedJson?.script

        if (pinned === undefined || script === undefined) return undefined

        const [binding] = yield* tx
          .select()
          .from(repoBindings)
          .where(eq(repoBindings.id, pinned.repoBindingId))
          .limit(1)

        return binding === undefined ? undefined : { script, binding }
      })
    )

    if (deploy === undefined) return
    const files = yield* readDeployFilesAt(deployFiles, deploy.binding, deploy.script)

    yield* noticed(db.transaction(tx => judgeDeployFilesIn(tx, verificationId, files)))
  })

/** A deploy just launched: refused at once when it may not run, else its target's admins are told when no Runner is there. */
const launchedDeploy = (tx: Transaction, verificationId: string, noticed: StoreContext['noticed']) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const [verification] = yield* tx
      .select()
      .from(runVerifications)
      .where(eq(runVerifications.id, verificationId))
      .limit(1)

    if (verification === undefined || (yield* pinReleased(tx, verification, now)) === undefined) return

    yield* noticed(noticeIfNamedRunnersOffline(tx, verificationId, now))
  })

const unrunLead = 'Its Runner gave the verification back unrun'

const recordLostRunner = (tx: Transaction, { verification, unit }: LeasedVerification, now: Date, lead?: string) =>
  unit.leaseOwnerId === null
    ? Effect.undefined
    : recordLoss(
        tx,
        {
          runnerId: unit.leaseOwnerId,
          workspaceId: unit.workspaceId,
          runId: verification.runId,
          deferredName: verification.deferredName,
          workUnitId: verification.id
        },
        now,
        lead
      )

/** Withdraws the Question about a settled verification's work, which nothing pushes any more. */
const cancelHeldQuestion = (tx: Transaction, verificationId: string, now: Date) =>
  Effect.gen(function* () {
    const canceled = yield* tx
      .update(questions)
      .set({
        status: 'no_longer_needed',
        closedBecause: 'run_ended',
        pendingAnswerJson: null,
        pendingAnswerSettlesAt: null,
        resolvedAt: now,
        updatedAt: now
      })
      .where(and(eq(questions.heldVerificationId, verificationId), eq(questions.status, 'open')))
      .returning({ runId: questions.runId })

    yield* recordRunDisplays(tx, [...new Set(canceled.map(({ runId }) => runId))], now)
  })

/** Fails a verification no Runner holds, such as one whose Runners kept stopping, so it stops taking them down. */
const failUnrun = (
  tx: Transaction,
  verification: Verification,
  reason: string,
  now: Date,
  code?: WorkUnitFailureClass | 'ForgeUnreachable'
) =>
  Effect.gen(function* () {
    yield* tx
      .update(runVerifications)
      .set({ status: 'failed', failureSummary: reason, completedAt: now, updatedAt: now })
      .where(eq(runVerifications.id, verification.id))
    yield* emitVerificationSignalIn(tx, { ...verification, status: 'failed', resultJson: null }, now)
    yield* cancelHeldQuestion(tx, verification.id, now)
    yield* settleWorkUnit(tx, verification.id, 'failed', now)
    yield* settleDeferred(
      tx,
      verification.runId,
      verification.deferredName,
      journalFailure(
        JournalStepFailed.make({
          step: verification.step,
          reason,
          ...(code === undefined ? undefined : { code })
        })
      ),
      now
    )
    yield* settleDeployAct(tx, verification, { outcome: failedOutcome(code), detail: reason })
  })

/** Locks the verification and then its Work Unit. */
export const lockVerification = (tx: Transaction, verificationId: string) =>
  Effect.gen(function* () {
    yield* tx
      .select({ id: runVerifications.id })
      .from(runVerifications)
      .where(eq(runVerifications.id, verificationId))
      .for('update')

    yield* tx.select({ id: workUnits.id }).from(workUnits).where(eq(workUnits.id, verificationId)).for('update')
  })

/** Ends a deploy whose deploy files a person refused, unless a Runner may still be running it. */
export const refuseWaitingDeploy = (
  tx: Transaction,
  { verification, refused }: { readonly verification: Verification; readonly refused: string },
  now: Date
) =>
  Effect.gen(function* () {
    const [unit] = yield* tx
      .select({ status: workUnits.status, leaseExpiresAt: workUnits.leaseExpiresAt })
      .from(workUnits)
      .where(eq(workUnits.id, verification.id))
      .limit(1)

    if (verification.status !== 'waiting' || unit?.status !== 'active') return
    const { leaseExpiresAt } = unit

    if (leaseExpiresAt !== null && leaseExpiresAt > deployLostBefore(now)) return

    const mayHaveStarted = leaseExpiresAt !== null || verification.attempt > 1
    const reason = `${refused}, so ${mayHaveStarted ? 'it was not started again' : 'nothing ran'}`

    yield* resolveDeployWait(verification.runId, verification.id)
    yield* failUnrun(tx, verification, reason, now, 'DeployNotApproved')
  })

/** Fails unless every file the evidence lists was kept by this verification. */
const requireCheckFiles = (tx: Transaction, verification: Verification, trees: readonly TreeEvidence[]) =>
  Effect.gen(function* () {
    const fileIds = [...new Set(trees.flatMap(tree => tree.checks).flatMap(check => check.fileIds ?? []))]

    if (fileIds.length === 0) return

    const kept = yield* tx
      .select({ id: runFiles.id })
      .from(runFiles)
      .where(
        and(
          eq(runFiles.workspaceId, verification.workspaceId),
          eq(runFiles.runId, verification.runId),
          eq(runFiles.verificationId, verification.id),
          inArray(runFiles.id, fileIds)
        )
      )

    if (kept.length !== fileIds.length) return yield* new ApplicationNotFoundError('Run File not found')
  })

/** Whether the evidence is of this check, run whole, for what the change affects, or on the files of some tests. */
const isOfCheck = (evidence: { readonly name: string; readonly command: string }) => (check: SelectedCheck) =>
  check.name === evidence.name &&
  (check.command === evidence.command ||
    check.fullCommand === evidence.command ||
    isTestFilesCommand(check, evidence.command))

const isPipelineCheck = (
  verification: Pick<Verification, 'checksJson'>,
  evidence: { readonly name: string; readonly command: string }
) => verification.checksJson.filter(isOfCheck(evidence)).some(check => check.pipeline === true)

/** Where the verification ran the check of this name and command, as its evidence records it: empty at the root. */
const directoryOf = (
  verification: Pick<Verification, 'checksJson'>,
  evidence: { readonly name: string; readonly command: string }
) => verification.checksJson.find(isOfCheck(evidence))?.workingDirectory ?? ''

/** Whether the evidence is of a check an agent named that ran no test, which it may once given what it needs. */
const suggestedRanNone = (
  verification: Pick<Verification, 'checksJson'>,
  evidence: RanCheck & { readonly name: string; readonly command: string }
) =>
  notStarted(evidence) && verification.checksJson.some(check => check.suggested === true && isOfCheck(evidence)(check))

/** Whether this check reads the target branch, so its evidence belongs to the verification that ran it. */
const readsTarget = (
  verification: Pick<Verification, 'checksJson'>,
  evidence: { readonly name: string; readonly command: string }
) => verification.checksJson.filter(isOfCheck(evidence)).some(check => check.readsTarget === true)

/** The most commits a Runner is asked to compare with the tree it verifies. */
const mostGreenCommits = 20

const provesSince = (now: Date) => toDate(now.getTime() - gateProofHours * 60 * 60 * 1000)

/**
 * The pipeline that proves a verify's checks at its head: the forge's at `green`, else the repository's pipeline checks
 * once a Runner passed them all. It covers no check that reads the target, none an agent named, and none whose own
 * failure at the tree still stands. A check with a pass of its own is known by that instead.
 */
const provedBy = (
  verification: Pick<Verification, 'checksJson' | 'requestJson'>,
  head: {
    readonly green: string | undefined
    readonly passed: (check: SelectedCheck) => { readonly revision: string } | undefined
    readonly failed: (check: SelectedCheck) => { readonly revision: string } | undefined
  }
): GateProof | undefined => {
  if (verification.requestJson?.reuseProof !== true || verification.requestJson.checks !== undefined) return undefined

  const pipeline = verification.checksJson.filter(check => check.pipeline === true).map(head.passed)
  const [ran] = pipeline

  const by =
    head.green !== undefined
      ? ({ source: 'forge', revision: head.green } as const)
      : ran !== undefined && pipeline.every(passed => passed !== undefined)
        ? ({ source: 'runner', revision: ran.revision } as const)
        : undefined

  const checks = verification.checksJson.filter(
    check =>
      check.readsTarget !== true &&
      check.suggested !== true &&
      head.passed(check) === undefined &&
      head.failed(check) === undefined
  )

  return by === undefined || checks.length === 0 ? undefined : { ...by, checks: checks.map(check => check.name) }
}

/** The verification without the checks its proof covers, save any its Runner ran all the same. */
const withoutProved = (verification: Verification, head: TreeEvidence): Verification => {
  const { proofJson: proof } = verification

  if (proof === null) return verification
  const checks = proof.checks.filter(name => !head.checks.some(ran => ran.name === name))

  return {
    ...verification,
    checksJson: verification.checksJson.filter(check => !checks.includes(check.name)),
    proofJson: checks.length === 0 ? null : { ...proof, checks }
  }
}

/** Whether a failure of this check at a tree is run again, and its new evidence recorded over the failure. */
const reruns = (
  verification: Pick<Verification, 'checksJson' | 'rerunFailed'>,
  evidence: { readonly name: string; readonly command: string }
) => verification.rerunFailed || isPipelineCheck(verification, evidence)

const treeWithStorableTestIds = (tree: TreeEvidence): TreeEvidence => ({
  ...tree,
  checks: tree.checks.map(({ tests, ...check }) =>
    tests === undefined ? check : { ...check, tests: storableTests(tests) }
  )
})

/** `reported` with its skipped tests' ids escaped, so storing it keeps them distinct and matching their digests. */
const withStorableTestIds = (reported: Parameters<VerificationsStore['completeVerification']>[1]): typeof reported =>
  reported.status !== 'completed'
    ? reported
    : {
        ...reported,
        evidence: {
          ...reported.evidence,
          head: treeWithStorableTestIds(reported.evidence.head),
          ...(reported.evidence.baseline === undefined
            ? undefined
            : { baseline: treeWithStorableTestIds(reported.evidence.baseline) })
        }
      }

const checkKey = (check: { readonly name: string; readonly command: string }) => `${check.name}\0${check.command}`

/**
 * One EvidenceRef per check at a tree; evidence a tree already has is kept, save a failure run again, a pass too old
 * to prove the tree, or one whose skipped tests ran again, which keeps its age. A check that reads the target gets a row
 * of its own per verification.
 */
// ponytail: two verifications of one new tree may both run its checks; the first recorded wins. Lock per tree if that costs.
const recordEvidence = (tx: Transaction, verification: Verification, evidence: TreeEvidence) =>
  Effect.gen(function* () {
    const now = yield* currentDate

    const rechecked = new Set(evidence.checks.filter(check => check.rechecked === true).map(checkKey))

    const rows = evidence.checks.map(check => ({
      id: createId(),
      workspaceId: verification.workspaceId,
      teamId: verification.teamId,
      repoBindingId: verification.repoBindingId,
      treeFingerprint: evidence.tree,
      revision: evidence.revision,
      name: check.name,
      command: check.command,
      workingDirectory: directoryOf(verification, check),
      status: check.status,
      ...(check.exitCode === undefined ? undefined : { exitCode: check.exitCode }),
      durationMs: check.durationMs,
      outputTail: check.outputTail,
      verificationId: verification.id,
      fileIds: [...(check.fileIds ?? [])],
      ...(check.tests === undefined ? undefined : { testsJson: check.tests }),
      ...(evidence.setup === undefined ? undefined : { setupDigest: evidence.setup }),
      createdAt: now
    }))

    if (rows.length === 0) return

    const stored = yield* tx
      .select({
        id: verificationEvidence.id,
        name: verificationEvidence.name,
        command: verificationEvidence.command,
        status: verificationEvidence.status,
        exitCode: verificationEvidence.exitCode,
        outputTail: verificationEvidence.outputTail,
        testsJson: verificationEvidence.testsJson,
        setupDigest: verificationEvidence.setupDigest,
        createdAt: verificationEvidence.createdAt
      })
      .from(verificationEvidence)
      .where(
        and(
          eq(verificationEvidence.repoBindingId, verification.repoBindingId),
          eq(verificationEvidence.treeFingerprint, evidence.tree),
          inArray(
            verificationEvidence.name,
            rows.map(row => row.name)
          ),
          sql`${verificationEvidence.readsTarget} = false`
        )
      )

    const since = provesSince(now)

    // A check that could not start, ran in a checkout set up another way, or passed too long ago for the gate that ran
    // it again, shows nothing that still holds of the tree.
    const outdated = inArray(
      verificationEvidence.id,
      stored
        .filter(
          row =>
            couldNotStart(row) ||
            suggestedRanNone(verification, row) ||
            (row.status === 'passed' && row.createdAt <= since) ||
            (row.setupDigest !== null && evidence.setup !== undefined && row.setupDigest !== evidence.setup)
        )
        .map(row => row.id)
    )

    const ofTarget = rows
      .filter(row => readsTarget(verification, row))
      .map(row => ({ ...row, readsTarget: true, targetHead: verification.targetHead }))

    // A check runs over its stored failure only when that is to be rerun or no fresh service judged it.
    const replaces = (row: (typeof rows)[number]) =>
      reruns(verification, row) ||
      row.status === 'passed' ||
      row.testsJson?.environmentJudged === true ||
      row.testsJson?.failuresSince !== undefined

    const ofTree = rows.filter(row => !readsTarget(verification, row))
    const reheld = ofTree.filter(row => rechecked.has(checkKey(row)))
    const rerun = ofTree.filter(row => !rechecked.has(checkKey(row)) && replaces(row))
    const others = ofTree.filter(row => !rechecked.has(checkKey(row)) && !replaces(row))

    const recordOver = (
      recorded: typeof rows,
      storedWhere: SQL | undefined,
      kept?: { readonly createdAt: SQL; readonly verificationId: SQL; readonly fileIds: SQL }
    ) =>
      tx
        .insert(verificationEvidence)
        .values(recorded)
        .onConflictDoUpdate({
          target: [
            verificationEvidence.repoBindingId,
            verificationEvidence.treeFingerprint,
            verificationEvidence.name,
            verificationEvidence.command,
            verificationEvidence.workingDirectory
          ],
          targetWhere: sql`${verificationEvidence.readsTarget} = false`,
          set: {
            revision: sql`excluded.revision`,
            status: sql`excluded.status`,
            exitCode: sql`excluded.exit_code`,
            durationMs: sql`excluded.duration_ms`,
            outputTail: sql`excluded.output_tail`,
            verificationId: sql`excluded.verification_id`,
            fileIds: sql`excluded.file_ids`,
            testsJson: sql`excluded.tests_json`,
            setupDigest: sql`excluded.setup_digest`,
            createdAt: sql`excluded.created_at`,
            ...kept
          },
          ...(storedWhere === undefined ? undefined : { setWhere: storedWhere })
        })

    if (others.length > 0) yield* recordOver(others, outdated)

    // One compared again without a run has no files of its own, so it keeps its first run's, which that run's id finds.
    const unlessRan = (stored: SQLWrapper, recorded: SQL) =>
      sql`CASE WHEN cardinality(excluded.file_ids) = 0 THEN ${stored} ELSE ${recorded} END`

    if (reheld.length > 0)
      yield* recordOver(reheld, undefined, {
        createdAt: sql`${verificationEvidence.createdAt}`,
        verificationId: unlessRan(verificationEvidence.verificationId, sql`excluded.verification_id`),
        fileIds: unlessRan(verificationEvidence.fileIds, sql`excluded.file_ids`)
      })

    if (rerun.length > 0) yield* recordOver(rerun, sql`(${eq(verificationEvidence.status, 'failed')} OR ${outdated})`)

    if (ofTarget.length > 0) {
      // An earlier try's, of a target that has moved since.
      yield* tx.delete(verificationEvidence).where(
        and(
          eq(verificationEvidence.verificationId, verification.id),
          eq(verificationEvidence.treeFingerprint, evidence.tree),
          sql`${verificationEvidence.readsTarget} = true`,
          inArray(
            verificationEvidence.name,
            ofTarget.map(row => row.name)
          )
        )
      )
      yield* tx.insert(verificationEvidence).values(ofTarget)
    }
  })

type RanCheck = Pick<typeof verificationEvidence.$inferSelect, 'status' | 'exitCode' | 'outputTail' | 'testsJson'>

/** The check failed before its program ran, for want of the program: the checkout is not set up for it. */
const lacksProgram = (evidence: RanCheck) =>
  evidence.status === 'failed' &&
  lackedProgram({ exitCode: evidence.exitCode, outputTail: evidence.outputTail, tests: evidence.testsJson })

// The Runner records a directory the checkout lacks as a shell's exit for a missing command.
const exitedUnstarted = (evidence: Pick<RanCheck, 'exitCode'>) => evidence.exitCode === 126 || evidence.exitCode === 127

const couldNotStart = (evidence: RanCheck) => exitedUnstarted(evidence) || lacksProgram(evidence)

// A check an agent named ran no test when it could not start, or its runner ran none, whether or not it exited 0.
const notStarted = (evidence: RanCheck) =>
  couldNotStart(evidence) || ranNoTests({ outputTail: evidence.outputTail, tests: evidence.testsJson })

export type VerificationChecksOptions = {
  /** Include the TOAST `output_tail` column; false avoids detoasting when only metadata/status is needed. */
  readonly includeOutputTail?: boolean
  /** Control how much of the TOAST `tests_json` column to read (`'full'` by default). */
  readonly includeTests?: 'full' | 'failedOnly' | 'none'
}

type CheckedVerification = Pick<
  typeof runVerifications.$inferSelect,
  'id' | 'repoBindingId' | 'checksJson' | 'targetHead' | 'resultJson'
>

const SettledChecks = Schema.Struct({
  checks: Schema.Array(
    Schema.Struct({
      evidenceId: Schema.String,
      status: Schema.Literals(['passed', 'failed']),
      preExisting: Schema.Boolean,
      baseline: Schema.optionalKey(Schema.Literals(['passed', 'failed']))
    })
  )
})

const decodeSettledChecks = Schema.decodeUnknownOption(SettledChecks)

/** What a settled verification found of each check's failure, which a later one of its head tree does not change. */
const settledFailures = ({ resultJson }: CheckedVerification) =>
  new Map(
    Option.match(decodeSettledChecks(resultJson), { onNone: () => [], onSome: result => result.checks })
      .filter(check => check.status === 'failed')
      .map(check => [check.evidenceId, check] as const)
  )

type VerificationCheckBatchEntry = CheckedVerification & {
  readonly headTree: string
  readonly baselineTree: string | undefined
}

const testsJsonSelection = (includeTests: NonNullable<VerificationChecksOptions['includeTests']>) => {
  switch (includeTests) {
    case 'full':
      return verificationEvidence.testsJson
    case 'failedOnly':
      return sql<
        (typeof verificationEvidence.$inferSelect)['testsJson']
      >`CASE WHEN ${verificationEvidence.status} = 'failed' AND ${verificationEvidence.testsJson} IS NOT NULL THEN jsonb_strip_nulls(jsonb_build_object('failedTests', ${verificationEvidence.testsJson}->'failedTests', 'environmentFailure', ${verificationEvidence.testsJson}->'environmentFailure', 'failuresSince', ${verificationEvidence.testsJson}->'failuresSince')) ELSE NULL END`
    case 'none':
      return sql<(typeof verificationEvidence.$inferSelect)['testsJson']>`NULL`
  }
}

const verificationEvidenceSelection = (options?: VerificationChecksOptions) => {
  const includeOutputTail = options?.includeOutputTail ?? true
  const includeTests = options?.includeTests ?? 'full'

  return {
    id: verificationEvidence.id,
    workspaceId: verificationEvidence.workspaceId,
    teamId: verificationEvidence.teamId,
    repoBindingId: verificationEvidence.repoBindingId,
    treeFingerprint: verificationEvidence.treeFingerprint,
    revision: verificationEvidence.revision,
    name: verificationEvidence.name,
    command: verificationEvidence.command,
    workingDirectory: verificationEvidence.workingDirectory,
    status: verificationEvidence.status,
    exitCode: verificationEvidence.exitCode,
    durationMs: verificationEvidence.durationMs,
    outputTail: includeOutputTail ? verificationEvidence.outputTail : sql<string>`''`,
    verificationId: verificationEvidence.verificationId,
    fileIds: verificationEvidence.fileIds,
    testsJson: testsJsonSelection(includeTests),
    setupDigest: verificationEvidence.setupDigest,
    readsTarget: verificationEvidence.readsTarget,
    targetHead: verificationEvidence.targetHead,
    createdAt: verificationEvidence.createdAt
  }
}

type EvidenceRow = typeof verificationEvidence.$inferSelect

/** How a check that failed at the head came out at the baseline, as far as evidence there shows. */
const failureAtBaseline = (compared: FailuresSince | undefined, whole: EvidenceRow | undefined) => {
  const ofWhole =
    whole === undefined
      ? undefined
      : { baseline: whole.status, preExisting: whole.status === 'failed' && !exitedUnstarted(whole) }

  // What the Runner found of the failed tests themselves says more than whether the whole check failed there.
  switch (compared?.atBaseline) {
    case undefined:
      return ofWhole
    case 'failed':
      return { baseline: 'failed' as const, preExisting: true }
    case 'passed':
      return { baseline: 'passed' as const, preExisting: false }
    case 'notAllRan':
      return ofWhole?.baseline === 'passed' ? ofWhole : undefined
    case 'someFailed':
      return undefined
  }
}

const matchVerificationChecks = (
  verification: CheckedVerification,
  headTree: string,
  baselineTree: string | undefined,
  rowsByTree: ReadonlyMap<string, readonly (typeof verificationEvidence.$inferSelect)[]>,
  multiRepo: boolean
) => {
  const at = (tree: string, check: SelectedCheck) => {
    const ofCheck = (rowsByTree.get(multiRepo ? `${verification.repoBindingId}\u0000${tree}` : tree) ?? []).filter(
      row =>
        row.name === check.name &&
        row.command === check.command &&
        row.workingDirectory === (check.workingDirectory ?? '') &&
        row.readsTarget === readsTarget(verification, check)
    )

    if (!readsTarget(verification, check)) return ofCheck[0]

    // A check that reads the target shows what this verification found, or the pass on the same target it reused.
    return (
      ofCheck.find(row => row.verificationId === verification.id) ??
      ofCheck.find(
        row => row.status === 'passed' && verification.targetHead !== null && row.targetHead === verification.targetHead
      )
    )
  }

  // What the whole check showed of a tree covers what the change affects there.
  const heads = verification.checksJson.map(check => at(headTree, check) ?? at(headTree, wholeCheck(check)))
  const settled = settledFailures(verification)
  // A test one check skipped ran at the head when another check ran it.
  const ranAtHead = new Set(heads.flatMap(head => head?.testsJson?.ranDigests ?? []))

  return verification.checksJson.map((check, index) => {
    const head = heads[index]
    const baseline = baselineTree === undefined ? undefined : at(baselineTree, wholeCheck(check))
    const compared = head?.testsJson?.failuresSince

    const found =
      head?.status === 'failed'
        ? (settled.get(head.id) ??
          failureAtBaseline(compared?.baselineTree === baselineTree ? compared : undefined, baseline))
        : baseline === undefined
          ? undefined
          : { baseline: baseline.status, preExisting: false }

    return {
      check,
      head,
      preExisting: found?.preExisting === true,
      ...(found?.baseline === undefined ? undefined : { baseline: found.baseline }),
      notRun:
        testsNotRun(head?.testsJson ?? undefined, baseline?.testsJson ?? undefined, ranAtHead) ??
        (baselineTree === undefined
          ? undefined
          : testsNotRunSince(head?.testsJson ?? undefined, baselineTree, ranAtHead))
    }
  })
}

/**
 * Batched version of `verificationChecks`: loads evidence for many verifications in a single `IN (...)` query and
 * optionally skips the large TOAST columns (`output_tail`, `tests_json`).
 */
export const verificationChecksBatch = (
  db: KitmanDbValue | Transaction,
  verifications: readonly VerificationCheckBatchEntry[],
  options?: VerificationChecksOptions
) =>
  Effect.gen(function* () {
    const results = new Map<string, ReturnType<typeof matchVerificationChecks>>()

    if (verifications.length === 0) return results

    const repoBindingIds = [...new Set(verifications.map(entry => entry.repoBindingId))]
    const multiRepo = repoBindingIds.length > 1

    const trees = [
      ...new Set(
        verifications.flatMap(entry =>
          entry.baselineTree === undefined ? [entry.headTree] : [entry.headTree, entry.baselineTree]
        )
      )
    ]

    const [onlyRepoBindingId] = repoBindingIds

    const rows = yield* db
      .select(verificationEvidenceSelection(options))
      .from(verificationEvidence)
      .where(
        and(
          !multiRepo && onlyRepoBindingId !== undefined
            ? eq(verificationEvidence.repoBindingId, onlyRepoBindingId)
            : inArray(verificationEvidence.repoBindingId, repoBindingIds),
          inArray(verificationEvidence.treeFingerprint, trees)
        )
      )

    const rowsByTree = new Map<string, (typeof verificationEvidence.$inferSelect)[]>()

    for (const row of rows) {
      const key = multiRepo ? `${row.repoBindingId}\u0000${row.treeFingerprint}` : row.treeFingerprint
      const bucket = rowsByTree.get(key)

      if (bucket === undefined) rowsByTree.set(key, [row])
      else bucket.push(row)
    }

    for (const entry of verifications)
      results.set(entry.id, matchVerificationChecks(entry, entry.headTree, entry.baselineTree, rowsByTree, multiRepo))

    return results
  })

/**
 * Each check's evidence at the head tree; a failure the baseline tree shares, where it started, is pre-existing,
 * and `notRun` names the tests the head skipped that the baseline ran or did not have.
 */
export const verificationChecks = (
  db: KitmanDbValue | Transaction,
  verification: CheckedVerification,
  headTree: string,
  baselineTree: string | undefined,
  options?: VerificationChecksOptions
) =>
  Effect.map(
    verificationChecksBatch(db, [{ ...verification, headTree, baselineTree }], options),
    results => results.get(verification.id) ?? []
  )

/** The `verify` Step's result, as the program receives it. */
const verifyResult = (
  tx: Transaction,
  verification: Verification,
  checked: { readonly revision: string; readonly tree: string },
  baseline: { readonly revision: string; readonly tree: string } | undefined,
  environment: VerificationEnvironment | undefined
) =>
  Effect.gen(function* () {
    const headTree = checked.tree
    const skipped = verification.skippedJson ?? []
    const checks = yield* verificationChecks(tx, verification, headTree, baseline?.tree)
    const missing = checks.filter(entry => entry.head === undefined).map(entry => entry.check.name)

    if (missing.length > 0)
      return yield* new ApplicationError(
        'evidence_missing',
        `No evidence at tree ${headTree} for: ${missing.join(', ')}`
      )

    // A baseline behind the target can fail such a check for what it lacks of the target, as the head does.
    const excusable = (check: SelectedCheck) =>
      check.readsTarget !== true || verification.targetHead === null || baseline?.revision === verification.targetHead

    const recorded = checks.flatMap(({ check, head, preExisting, baseline: atBaseline, notRun }) =>
      head === undefined
        ? []
        : [
            {
              name: head.name,
              command: head.command,
              status: head.status,
              preExisting: preExisting && excusable(check),
              ...(atBaseline === undefined ? undefined : { baseline: atBaseline }),
              durationMs: head.durationMs,
              evidenceId: head.id,
              ...(head.status === 'failed'
                ? {
                    outputTail: head.outputTail,
                    ...failedTestsField(head),
                    ...(head.testsJson?.timedOut === true ? { timedOut: true } : undefined)
                  }
                : environmentFailureField(head)),
              ...(check.suggested === true ? { suggested: true } : undefined),
              ...(check.suggested === true && notStarted(head)
                ? { notStarted: true, outputTail: head.outputTail }
                : undefined),
              ...(check.suggested === true && lacksProgram(head) ? { couldNotStart: true } : undefined),
              ...notRunFields(notRun),
              ...skippedRerunField(head, notRun)
            }
          ]
    )

    const runnable = recorded.some(check => check.notStarted === true)
      ? (verification.profileChecksJson ?? []).map(check => ({
          name: check.name,
          command: check.command,
          ...(check.workingDirectory === undefined ? undefined : { workingDirectory: check.workingDirectory })
        }))
      : undefined

    return {
      // The commit the Runner checked: a branch asked for may have moved on since.
      revision: checked.revision,
      tree: headTree,
      passed: recorded.every(check => check.status === 'passed' || check.preExisting),
      ...(baseline === undefined ? { unchanged: true } : undefined),
      checks: recorded,
      ...(verification.proofJson === null ? undefined : { proof: verification.proofJson }),
      ...(environment === undefined ? undefined : { environment }),
      ...(skipped.length === 0 ? undefined : { skipped }),
      ...(runnable === undefined ? undefined : { runnable })
    }
  })

export const failedTestsField = (evidence: Pick<typeof verificationEvidence.$inferSelect, 'testsJson'>) => ({
  ...(evidence.testsJson?.failedTests === undefined ? undefined : { failedTests: evidence.testsJson.failedTests }),
  ...environmentFailureField(evidence)
})

const environmentFailureField = (evidence: Pick<typeof verificationEvidence.$inferSelect, 'testsJson'>) =>
  evidence.testsJson?.environmentFailure === undefined
    ? undefined
    : { environmentFailure: evidence.testsJson.environmentFailure }

/** The tests verify never ran, as evidence lists them; left out when there are none. */
export const notRunFields = (notRun: TestsNotRun | undefined) => ({
  ...(notRun === undefined || notRun.skippedSinceBaseline.length === 0
    ? undefined
    : { skippedSinceBaseline: notRun.skippedSinceBaseline }),
  ...(notRun === undefined || notRun.newNotRun.length === 0 ? undefined : { newNotRun: notRun.newNotRun })
})

/** Which tests stored evidence ran and skipped, once its reports name any; a head's skips are read against them. */
const ranTests = (tests: (typeof verificationEvidence.$inferSelect)['testsJson']) =>
  tests !== null && tests.reports > 0 && tests.ranDigests.length + tests.skippedTests.length > 0
    ? { skippedTests: tests.skippedTests, ranDigests: tests.ranDigests }
    : undefined

/** A check's stored evidence with JUnit reports, less its Run Files, which belong to the verification that kept them. */
const heldEvidence = (
  stored: Pick<
    typeof verificationEvidence.$inferSelect,
    'name' | 'command' | 'status' | 'exitCode' | 'durationMs' | 'outputTail' | 'testsJson'
  >
): { readonly evidence: CheckEvidence } | undefined =>
  stored.testsJson === null || stored.testsJson.reports === 0
    ? undefined
    : {
        evidence: {
          name: stored.name,
          command: stored.command,
          status: stored.status,
          ...(stored.exitCode === null ? undefined : { exitCode: stored.exitCode }),
          durationMs: stored.durationMs,
          outputTail: stored.outputTail,
          tests: stored.testsJson
        }
      }

/** What a rerun found for tests that skipped on the head after running on the baseline; left out when empty. */
export const skippedRerunField = (
  evidence: Pick<typeof verificationEvidence.$inferSelect, 'testsJson'>,
  notRun: TestsNotRun | undefined
) => {
  const rerun = evidence.testsJson?.skippedRerun

  if (rerun === undefined) return undefined
  const skippedBaseline = new Set(notRun?.skippedSinceBaseline ?? [])
  const skippedTests = rerun.skippedTests?.filter(id => skippedBaseline.has(id)) ?? []
  const failedTests = rerun.failedTests ?? []
  const rerunFailed = rerun.rerunFailed === true && skippedBaseline.size > skippedTests.length

  if (skippedTests.length === 0 && failedTests.length === 0 && !rerunFailed) return undefined

  return {
    skippedRerun: {
      ...(skippedTests.length === 0 ? undefined : { skippedTests }),
      ...(failedTests.length === 0 ? undefined : { failedTests }),
      ...(rerunFailed ? { rerunFailed: true } : undefined)
    }
  }
}
