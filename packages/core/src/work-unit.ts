import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import { BuildDigests, PlatformDigests } from './build-digests'
import { BuildPlatform } from './build-platform'
import { CalverFormat } from './calver'
import { CheckStall } from './check-stall'
import { HarnessUsageReading, HarnessWayIn, RunnerExecutionBackend, RunSandbox } from './execution-backend'
import { Id, Timestamp } from './common'
import { RepoBindingProvider } from './repo-binding'
import { HarnessHoldReasons, LoopStepOutput, StepBrief } from './loop'
import { AttemptTokens } from './tokens'
import { AgentSandboxNetwork } from './agent-sandbox-policy'
import { BlockedNetworkHost, NetworkHost } from './network-host'
import { BlockedPolicies } from './policy'
import { ProjectPlatform } from './project-platform'
import { tagVersion } from './release'
import { ResourceClass, ResourcePool } from './resource-class'
import { CheckTests } from './test-report'
import { SecretHosts, SecretName, SecretScope } from './secret'
import { PushedImage, pushedImagesMax } from './registry-connection'
import { RunContext } from './run-context'
import { RunnerHostCause } from './runner-host-cause'
import { RanOutOfMemory, WorkSize } from './runner-size'
import {
  CaptureReport,
  CaptureRequest,
  SurfaceFailureClasses,
  SurfaceRefs,
  SurfacesReading,
  SurfacesSpec
} from './surface'

/** The authoritative lease fields shared by every externally executed WorkUnit kind. */
const WorkUnitLease = Schema.Struct({
  leaseOwnerId: Id,
  runnerReplicaId: Id,
  leaseId: Id,
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  fencingToken: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  capacitySlot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  leaseExpiresAt: Timestamp,
  lastHeartbeatAt: Timestamp
})

/** A read projection used for pending WorkUnits, where no active lease exists yet. */
export const WorkUnitLeaseProjection = Schema.Struct(Struct.map(WorkUnitLease.fields, Schema.optionalKey))

/** Frozen repository metadata required for local materialization; credential references stay server-side. */
export const WorkUnitRepoBinding = Schema.Struct({
  id: Id,
  provider: RepoBindingProvider,
  host: Schema.String.check(Schema.isMinLength(1)),
  owner: Schema.String.check(Schema.isMinLength(1)),
  name: Schema.String.check(Schema.isMinLength(1)),
  repositoryUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  pathPrefix: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  defaultTargetBranch: Schema.String.check(Schema.isMinLength(1)),
  expectedBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  expectedCommitSha: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

/** The complete tuple callers must present for a claim-owned mutation. */
export const WorkUnitLeaseInput = Schema.Struct({
  leaseOwnerId: Id,
  runnerReplicaId: Id,
  leaseId: Id,
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  fencingToken: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(240),
    Schema.isPattern(new RegExp('^[A-Za-z0-9._:-]+$', 'u'))
  ),
  capacitySlot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

const WorkUnitStatus = Schema.Union([
  Schema.Literal('pending'),
  Schema.Literal('claimed'),
  Schema.Literal('running'),
  Schema.Literal('waiting'),
  Schema.Literal('blocked'),
  Schema.Literal('completed'),
  Schema.Literal('failed'),
  Schema.Literal('canceled'),
  Schema.Literal('expired')
])

export const LoopCheckout = Schema.Union([Schema.Literal('none'), Schema.Literal('read'), Schema.Literal('write')])

/** Kitman's public storage origin, which Run File uploads go to; every sandbox allows its host. */
const StorageOrigin = Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)))

/** Hosts the Run's Workspace and Team block, which its sandbox refuses on an open network too. */
const BlockedHosts = Schema.optionalKey(Schema.Array(BlockedNetworkHost))

/**
 * Whose a Step's Secret is, which names its reference, the hosts that reference may be swapped for its value at, and
 * which value it is, so replacing the Secret revokes it.
 */
export const SecretDestination = Schema.Struct({
  scope: SecretScope,
  hosts: SecretHosts,
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128))
})

export type SecretDestination = (typeof SecretDestination)['Type']

const CommitSha = Schema.String.check(Schema.isPattern(/^[0-9a-fA-F]{7,64}$/))

/**
 * A merged ChangeRequest's change, as an `applyChange` Step's Runner applies it: `revision` is its merge revision and
 * `head` the head Kitman last recorded for it. With `revert` the Runner takes the change back out.
 */
export const ResolvedChange = Schema.Struct({
  revision: CommitSha,
  head: Schema.optionalKey(CommitSha),
  revert: Schema.optionalKey(Schema.Boolean)
})

export type ResolvedChange = (typeof ResolvedChange)['Type']

/**
 * What an `applyChange` Step's Runner did: the branch had the change already (for a revert, never had it), or it
 * committed it as `revision`, `clean` when no agent had a conflict to settle.
 */
export const RunnerAppliedChange = Schema.Union([
  Schema.Struct({ status: Schema.Literal('already') }),
  Schema.Struct({
    status: Schema.Literal('applied'),
    revision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/)),
    clean: Schema.Boolean
  })
])

export type RunnerAppliedChange = (typeof RunnerAppliedChange)['Type']

/** A push the forge refused because the credential it was made with may not change the workflow file it changes. */
export const RefusedPush = Schema.Struct({
  file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
  /** What the credential lacks: a GitHub App's permission, or the scope of a person's token. */
  missing: Schema.Literals(['workflows permission', 'workflow scope'])
})

export type RefusedPush = (typeof RefusedPush)['Type']

/** The file a checkpoint's commit holds alone, in place of the work itself, once the forge refused a workflow file in it. */
export const heldWorkBundle = 'kitman-work.bundle'

/** What a verification is called, wherever one is named: approved, or suggested by an agent's Output. */
export const CheckName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(new RegExp('^[A-Za-z0-9][A-Za-z0-9._:-]*$', 'u'))
)

/** A check as a verification names it: the repository's, or one an agent suggested. */
export const ApprovedCheck = Schema.Struct({
  name: CheckName,
  command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  workingDirectory: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  /** An agent suggested it, to run besides or in place of the repository's checks; only a Run sets it. */
  suggested: Schema.optionalKey(Schema.Boolean),
  /** The approved check an agent's check runs a part of: it gets that check's services, never its Secrets. */
  partOf: Schema.optionalKey(
    CheckName.annotate({
      description:
        "The name of the repository's check this one runs a part of, such as one of its tests. It gets the services that check gets, such as a Postgres, and none of its Secrets."
    })
  )
})

/** The Repository Command that, with `platforms`, builds and pushes the repository's images. */
export const buildCommandName = 'build'

/** What a `build` for one platform has that platform in. */
export const buildPlatformVariable = 'KITMAN_BUILD_PLATFORM'

/** The Repository Command a Deploy runs with the tag and previous tag as its arguments. */
export const deployCommandName = 'deploy'

/** The Repository Command a Release runs at the proved revision with the tag and revision as its arguments. */
export const releaseCommandName = 'release'

/** Environment variable names passed to the `release` Repository Command. */
export const releaseTagVariable = 'KITMAN_RELEASE_TAG'

export const releaseVersionVariable = 'KITMAN_RELEASE_VERSION'

export const releaseRevisionVariable = 'KITMAN_RELEASE_REVISION'

export const releasePreviousTagVariable = 'KITMAN_RELEASE_PREVIOUS_TAG'

/** The Repository Command a base sync runs after a clean merge, with the target commit as its argument. */
export const afterMergeCommandName = 'after-merge'

/** The repository's `after-merge` command line and directory, as its Repository Profile gives them. */
export const AfterMergeCommand = Schema.Struct({
  command: ApprovedCheck.fields.command,
  workingDirectory: ApprovedCheck.fields.workingDirectory
})

export type AfterMergeCommand = (typeof AfterMergeCommand)['Type']

/** A person's reply to an agent's open Question, which resumes the parked session for one turn to answer. */
export const StepQuestionReply = Schema.Struct({
  questionId: Id,
  messageId: Id,
  prompt: Schema.String,
  words: Schema.String,
  /** Whether the Question accepts a drafted option on `reply_to_question`. */
  acceptsDrafts: Schema.optionalKey(Schema.Boolean)
})

export type StepQuestionReply = (typeof StepQuestionReply)['Type']

/** A program's agent Step: one StepAttempt, which any eligible Runner may run from the Step's base revision. */
export const AgentStepWorkUnit = Schema.Struct({
  kind: Schema.Literal('agent_step'),
  id: Id,
  /** The Workspace of its Run; its work shares a package cache on the Runner with no other Workspace's. */
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  runId: Id,
  stepKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  lease: WorkUnitLease,
  resourceClass: ResourceClass,
  /** When the Step's `timeout` runs out, across its attempts; absent when it declares none. */
  deadlineAt: Schema.optionalKey(Timestamp),
  brief: StepBrief,
  stepCredential: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  checkout: LoopCheckout,
  repoBinding: Schema.optionalKey(WorkUnitRepoBinding),
  /** The Run's TaskBranch; a write checkout pushes to it. */
  branch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** Where the checkout starts; absent means the branch's base. */
  baseRevision: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** The head of the Run's base branch, whose Repository Profile the Step reads; the default branch's when left out. */
  baseline: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
  /** The Agent's own network; the Runner adds the defaults. */
  network: Schema.optionalKey(AgentSandboxNetwork),
  /** Hosts the Run's Workspace, Team and RepoBinding allow; the Runner adds them unless the Agent opens the network. */
  hosts: Schema.optionalKey(Schema.Array(NetworkHost)),
  blockedHosts: BlockedHosts,
  /** What the Run's Workspace, its Team, the Run or the Agent blocks; the Runner adds the repository's. */
  policies: Schema.optionalKey(BlockedPolicies),
  /** The platform the repository's project needs, once Kitman knows it. */
  projectPlatform: Schema.optionalKey(ProjectPlatform),
  /** Kitman knows the repository's `deploy` command needs its Runner's SSH agent. */
  deployNeedsSshAgent: Schema.optionalKey(Schema.Literal(true)),
  /** Kitman knows the repository blocks subscription logins. */
  subscriptionsBlocked: Schema.optionalKey(Schema.Literal(true)),
  /** The SandboxBackend the Agent requires. */
  sandbox: Schema.optionalKey(Schema.Literal('docker')),
  /** The sandbox its Run was started in, over what the Runner's settings say. */
  runSandbox: Schema.optionalKey(RunSandbox),
  /** The values of the Secrets the Step names, for its sandbox's environment. */
  secrets: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** For each of `secrets`, whose it is and where its reference may be swapped for its value. */
  secretDestinations: Schema.optionalKey(Schema.Record(Schema.String, SecretDestination)),
  /** Where the Run's first Step started; a boundary's change is the Run's whole change from there. */
  runBaseRevision: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** A write checkout's target branch, whose head the Runner merges in before the agent starts. */
  mergeTarget: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** The Runner drops a merge an agent would have to settle, and starts none. */
  leavesConflicts: Schema.optionalKey(Schema.Literal(true)),
  /** A merged ChangeRequest's change the Runner applies to a write checkout, or reverts, before any agent starts. */
  applyChange: Schema.optionalKey(ResolvedChange),
  /** The Surfaces the Runner brings up for the Step before the agent starts, each with the definition Kitman approves. */
  surfaces: Schema.optionalKey(SurfaceRefs),
  /** Its work is finished and held at its checkpoint, as the forge refused the push: the Runner pushes it and runs no agent. */
  finishedWork: Schema.optionalKey(Schema.Literal(true)),
  /** What this attempt ran in before it was given back, such as to wait for an answer. */
  ranIn: Schema.optionalKey(RunnerExecutionBackend),
  /** Which of the Runner's ways in its Harness is to use in `vm`: a subscription only for a Run its owner requested. */
  wayIn: Schema.optionalKey(HarnessWayIn),
  /** What a Step that ran before is told when it carries on: its Question's answer and steers sent while it was away. */
  resumeNotes: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Set when this claim resumes the parked session for one turn to answer a person's reply to its open Question. */
  questionReply: Schema.optionalKey(StepQuestionReply),
  /** The steers sent while no Runner was there, for a Runner that takes again an agent still at work. */
  steers: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The last Transcript entry the attempt holds; a Step that ran before writes after it. */
  transcriptSequence: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** Set for an isolated Experiment side attempt: read-only Kitman grant, no push/ChangeRequest, scratch write checkout discarded. */
  experimentSide: Schema.optionalKey(
    Schema.Struct({
      experimentId: Id,
      arm: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
      pairElementId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      pinnedCommitSha: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
      checkout: Schema.Literals(['read', 'write']),
      attemptNumber: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      kitmanGrant: Schema.Literal('read_only_output'),
      allowPush: Schema.Literal(false),
      allowChangeRequest: Schema.Literal(false),
      discardWriteCheckout: Schema.Boolean
    })
  ),
  storageOrigin: StorageOrigin
})

/**
 * A program's `capture` Step: one StepAttempt, which launches no agent. Its Runner brings the Surface up, captures it and
 * keeps the files as Run Files under this lease.
 */
export const CaptureWorkUnit = Schema.Struct({
  kind: Schema.Literal('capture'),
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  runId: Id,
  stepKey: AgentStepWorkUnit.fields.stepKey,
  attempt: AgentStepWorkUnit.fields.attempt,
  lease: WorkUnitLease,
  repoBinding: WorkUnitRepoBinding,
  capture: CaptureRequest,
  storageOrigin: StorageOrigin
})

/** Encoded Exits by Activity `name/attempt` and by deferred name. */
export const RunJournal = Schema.Struct({
  activities: Schema.Record(Schema.String, Schema.Unknown),
  deferreds: Schema.Record(Schema.String, Schema.Unknown)
})

/** A Run's program to run or replay; it carries the whole journal so replay reads nothing remotely. */
export const OrchestrationWorkUnit = Schema.Struct({
  kind: Schema.Literal('orchestration'),
  id: Id,
  teamId: Schema.optionalKey(Id),
  runId: Id,
  loopDigest: Schema.String.check(
    Schema.isMinLength(64),
    Schema.isMaxLength(64),
    Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))
  ),
  input: Schema.Unknown,
  /** What was true of the Run when it was admitted, which its program reads as `runContext`. */
  context: Schema.optionalKey(RunContext),
  /** The capabilities the Run was granted; the program fails a Step that needs another. */
  granted: Schema.Array(Schema.String),
  lease: WorkUnitLease,
  journal: RunJournal,
  /** The hosts the Loop declares besides Kitman, or `open`. */
  network: Schema.optionalKey(AgentSandboxNetwork),
  blockedHosts: BlockedHosts,
  storageOrigin: StorageOrigin,
  /** The Runner spawns the Run's bundle with this Loop id and credential. */
  program: Schema.Struct({
    loopId: Schema.String.check(Schema.isMinLength(1)),
    credential: Schema.String.check(Schema.isMinLength(1))
  })
})

/**
 * What a Kit's process reads on stdin; its Loop id and credential come in its environment instead. Blocked hosts are left
 * out: a Kit built against an older SDK refuses a Work Unit with a field it does not know.
 */
export const ProgramWorkUnit = OrchestrationWorkUnit.mapFields(Struct.omit(['program', 'blockedHosts']))

export type ProgramWorkUnit = (typeof ProgramWorkUnit)['Type']

/** `inner` checks run in each round of a Loop's work, `gate` checks once before the change lands. */
export const CheckTier = Schema.Literals(['inner', 'gate'])

/** A check as a repository approves it. */
export const RepositoryCheck = Schema.Struct({
  ...ApprovedCheck.fields,
  /** Command to run in changed-only mode (`kitman verify run --changed`). */
  changedCommand: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000))),
  /** Glob patterns; skip the check in `--changed` mode when no matching files changed. */
  paths: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))).check(Schema.isMaxLength(100))
  ),
  /**
   * The repository's pipeline, for a forge that runs none: Conductor runs it on a ChangeRequest's head and reports the
   * result. A `verify` that names no checks and no tier runs it too.
   */
  pipeline: Schema.optionalKey(Schema.Boolean),
  /**
   * It reads the target branch, as the migration history test does, so its pass at a tree is reused only while the
   * target's head is the one it read: it runs again once the target moved.
   */
  readsTarget: Schema.optionalKey(Schema.Boolean),
  /** When it runs; `gate` for a check that is the pipeline or reads its target, else `inner`, when left out. */
  tier: Schema.optionalKey(CheckTier),
  /** What an `inner` or `landing` verify runs in place of `command`: only what the change affects since `KITMAN_BASE_REVISION`. */
  affected: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000))),
  /** The Secrets it gets in its environment, as references in a sandbox. */
  secrets: Schema.optionalKey(Schema.Array(SecretName).check(Schema.isMaxLength(50)))
})

const FullCommitSha = Schema.String.check(Schema.isPattern(new RegExp('^[0-9a-f]{40}([0-9a-f]{24})?$', 'u')))

/** The tier a check runs in. A pipeline check is always a `gate`, so no round of a Loop's work runs the pipeline. */
export const tierOf = (check: Pick<RepositoryCheck, 'tier' | 'pipeline' | 'readsTarget'>): CheckTier =>
  check.pipeline === true ? 'gate' : (check.tier ?? (check.readsTarget === true ? 'gate' : 'inner'))

/** A check as a verification runs it. */
export const SelectedCheck = Schema.Struct({
  ...Struct.omit(RepositoryCheck.fields, ['tier', 'affected']),
  /**
   * The whole check, when `command` runs only what the change affects. The baseline runs this one when `command` failed
   * on no test whose file is known: nothing is affected there, so `command` would pass without showing that failure.
   */
  fullCommand: Schema.optionalKey(RepositoryCheck.fields.command)
})

/** The check with its whole command, which it already has unless `command` runs only what the change affects. */
export const wholeCheck = ({ fullCommand, ...check }: SelectedCheck): SelectedCheck =>
  fullCommand === undefined ? check : { ...check, command: fullCommand }

/** Also how the evidence of a Runner that asked only of skipped tests names it, and what an older server knows it by. */
const onTestFiles = ({ command }: SelectedCheck) => `${command.slice(0, 1_900)} # on the files of skipped tests, `

/**
 * The check as its evidence names it when the baseline ran `command` on only the files of tests the head skipped or
 * failed, which `digest` tells from others. That evidence never answers for the check itself.
 */
export const testFilesCheck = (check: SelectedCheck, digest: string): SelectedCheck => ({
  ...wholeCheck(check),
  command: `${onTestFiles(check)}or failed ones, ${digest}`
})

/** Whether `command` is one `testFilesCheck` gave this check. */
export const isTestFilesCommand = (check: SelectedCheck, command: string) =>
  check.fullCommand !== undefined && command.startsWith(onTestFiles(check))

/**
 * The checks a `verify` runs: those of one tier, `all`, or what a `landing` needs where the forge must pass its own
 * checks before the merge: both tiers but the pipeline, each on only what the change affects when it says how.
 */
export const VerifyTier = Schema.Literals(['inner', 'gate', 'all', 'landing'])

const BranchName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))

/** The branch at whose head a Runner reads the Repository Profile, running no checks. */
export const ProfileSpec = Schema.Struct({ branch: BranchName })

export type ProfileSpec = (typeof ProfileSpec)['Type']

/** Where a Runner read a Repository Profile: the head of `branch`, which is the default branch when the one asked for is gone. */
export const ProfileRead = Schema.Struct({ branch: Schema.String, revision: Schema.optionalKey(Schema.String) })

export type ProfileRead = (typeof ProfileRead)['Type']

/** What a `verify` asked for, which Kitman selects its checks by once a Runner has read the Repository Profile. */
export const VerifyRequest = Schema.Struct({
  /** The tier it runs when it names no checks; every check, each whole, when left out or `all`. */
  tier: Schema.optionalKey(VerifyTier),
  checks: Schema.optionalKey(Schema.Array(CheckName)),
  suggested: Schema.optionalKey(Schema.Array(ApprovedCheck)),
  extra: Schema.optionalKey(Schema.Array(ApprovedCheck)),
  /** A pipeline that passed on the tree within `gateProofHours` proves its checks, save those that read the target. */
  reuseProof: Schema.optionalKey(Schema.Boolean),
  /**
   * Runs only the checks whose `paths` match a file changed between this full commit SHA and the revision, those with
   * none and those it names.
   */
  changedSince: Schema.optionalKey(FullCommitSha),
  /** Runs no check: its Runner only reads the Repository Profile at the head of this branch, for Kitman to record. */
  profileOf: Schema.optionalKey(BranchName)
})

/** The most changed files a Runner reports for Kitman to select checks by; a larger change runs every check. */
export const changedFilesLimit = 10_000

/** The files a change touched, which Kitman selects a verification's checks by. */
export const ChangedFiles = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096))).check(
  Schema.isMaxLength(changedFilesLimit)
)

/** A check a verification did not run: `paths`, its globs matched no file the change touched. */
export const SkippedCheck = Schema.Struct({ name: CheckName, reason: Schema.Literal('paths') })

export type SkippedCheck = (typeof SkippedCheck)['Type']

/** How long a pass at a tree proves it to a gate: dependencies, services and images a check uses drift past that. */
export const gateProofHours = 24

/** The pipeline that proved a tree, so the `checks` it covers did not run again: the forge's at `revision`, or a Runner's. */
export const GateProof = Schema.Struct({
  source: Schema.Literals(['forge', 'runner']),
  /** The commit the pipeline passed at, whose tree is the one verified. */
  revision: Schema.String,
  checks: Schema.Array(CheckName)
})

export type GateProof = (typeof GateProof)['Type']

/** The checks of the Repository Profile a Runner read at the Run's base branch head, from `file`. */
export const ProfileChecks = Schema.Struct({
  /** Left out when the repository declares no checks there: no kitman.config.ts, and no conventional check. */
  file: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  checks: Schema.Array(RepositoryCheck).check(Schema.isMaxLength(200)),
  /** Read from the repository's task runners, as it has no kitman.config.ts. */
  conventional: Schema.optionalKey(Schema.Literal(true)),
  /** The branch whose head it was read at, which a ChangeRequest into that branch takes its checks from. */
  branch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))),
  /** The commit it was read at. */
  revision: Schema.optionalKey(FullCommitSha)
})

/**
 * What a Run takes of the Repository Profile a Runner read at its base branch head, from `file`: its standing
 * constraints, its platform, whether its deploy needs an SSH agent and whether it blocks subscription logins.
 */
export const ProfileConstraints = Schema.Struct({
  file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  constraints: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000))).check(
    Schema.isMaxLength(100)
  ),
  /** The platform its project needs, and the branch whose head it was read at; left out by a Runner from before it said so. */
  platform: Schema.optionalKey(ProjectPlatform),
  branch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255))),
  /** Its `deploy` command needs its Runner's SSH agent. */
  deployNeedsSshAgent: Schema.optionalKey(Schema.Literal(true)),
  /** Whether it blocks subscription logins; left out by a Runner from before it said so. */
  subscriptionsBlocked: Schema.optionalKey(Schema.Boolean)
})

/** The constraints the Run was held to only once its Runner read them. */
export const HeldConstraints = Schema.Struct({ added: Schema.Array(Schema.String) })

/** The checks Kitman selected for a verification with the values of their Secrets, or why it refused. */
export const ResolvedChecks = Schema.Union([
  Schema.Struct({
    checks: Schema.Array(SelectedCheck).check(Schema.isMaxLength(50)),
    /** Commits the forge's pipeline passed at lately: the Runner says which have the tree it verifies. */
    greenCommits: Schema.optionalKey(Schema.Array(Schema.String)),
    /** Files the checks may keep beyond their logs, counted from the checks selected here. */
    checkFiles: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    secretValues: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    secretDestinations: Schema.optionalKey(Schema.Record(Schema.String, SecretDestination)),
    skipped: Schema.optionalKey(Schema.Array(SkippedCheck).check(Schema.isMaxLength(200)))
  }),
  Schema.Struct({
    refused: Schema.String,
    /** The base branch declares no checks and the verification was given none, so its Step fails with this as its code. */
    failureClass: Schema.optionalKey(Schema.Literal('NoChecks'))
  })
])

const MetricName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(new RegExp('^[A-Za-z0-9][A-Za-z0-9._:-]*$', 'u'))
)

/**
 * How to benchmark a revision: `command` is one sample, run after `prepare` and `warmup` discarded samples. Each
 * sample reports `wall_ms` and `cpu_ms`, and the numbers in a JSON object its last output line prints. One metric is
 * primary; the others are guardrails. A `lowVariance` metric (instructions, allocations, queries) is what a noisy
 * machine should be judged on instead.
 */
export const MeasurePlan = Schema.Struct({
  command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  prepare: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000))),
  workingDirectory: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))),
  warmup: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(10))),
  metrics: Schema.Array(
    Schema.Struct({
      name: MetricName,
      direction: Schema.Literals(['lower', 'higher']),
      role: Schema.Literals(['primary', 'guardrail']),
      lowVariance: Schema.optionalKey(Schema.Boolean)
    })
  ).check(Schema.isMinLength(1), Schema.isMaxLength(20))
})

/** A benchmark of the verification's revision against `base`, with `base` against itself first when `calibrate`. */
export const MeasureSpec = Schema.Struct({
  base: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  plan: MeasurePlan,
  samples: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)),
  calibrate: Schema.Boolean
})

/** One sample's numbers by metric name. */
export const MeasureSample = Schema.Record(MetricName, Schema.Finite)

const MeasureSamples = Schema.Array(MeasureSample).check(Schema.isMaxLength(50))

/** The samples of a measurement, taken interleaved; `baseAgain` is the base measured against itself. */
export const MeasureEvidence = Schema.Struct({
  base: MeasureSamples,
  head: MeasureSamples,
  baseAgain: Schema.optionalKey(MeasureSamples)
})

/** Revisions to resolve to the commits they name now, running no checks. */
export const ResolveSpec = Schema.Struct({
  revisions: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(10)
  )
})

/** The commit each of a resolve's revisions names, in its order. */
export const ResolvedRevisions = Schema.Struct({
  commits: Schema.Array(Schema.String.check(Schema.isPattern(new RegExp('^[0-9a-f]{40}([0-9a-f]{24})?$', 'u'))))
})

const ReleaseTag = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

/** A release tag to deploy with the repository's own `deploy` command, given `<tag> [previousTag]`, running no checks. */
export const DeploySpec = Schema.Struct({
  tag: ReleaseTag,
  previousTag: Schema.optionalKey(ReleaseTag)
})

/** A released tag, and the commit it named when Kitman recorded its Release. */
export const ReleasedTag = Schema.Struct({ tag: ReleaseTag, revision: FullCommitSha })

export type ReleasedTag = (typeof ReleasedTag)['Type']

/**
 * What a deploy to a target that names Runners runs from: the tag it deploys, and the one its `deploy` command and
 * script come from, which is the same or a newer one a person chose.
 */
export const ReleasedDeploy = Schema.Struct({ deployed: ReleasedTag, script: ReleasedTag })

export type ReleasedDeploy = (typeof ReleasedDeploy)['Type']

/**
 * The values of the Secrets set for the Deploy Target of a deploy to a target that names Runners, by name: only such a
 * deploy, whose deploy files a person approved, holds any.
 */
const DeploySecrets = Schema.Record(Schema.String, Schema.String)

/**
 * A deploy as a Runner is given it: only one its Deploy Target names, or the Run owner's personal Runner when it names
 * none, is told it `runsScript`.
 */
export const DeployWork = Schema.Struct({
  ...DeploySpec.fields,
  /** Any other Runner answers none without the script, and hands the deploy back when it finds one. */
  runsScript: Schema.optionalKey(Schema.Literal(true)),
  /** For a target that names Runners; any other runs the base branch head's command. */
  released: Schema.optionalKey(ReleasedDeploy),
  deploySecrets: Schema.optionalKey(DeploySecrets)
})

/** The most of a command's output its result holds as its last line and its tail. */
export const commandTextLimit = 8000

const CommandText = Schema.String.check(Schema.isMaxLength(commandTextLimit))

/**
 * What the repository's `deploy` command did, by its exit code: 0 deployed, or published a release candidate without
 * deploying it when its last line says `published`; 1 failed before production changed, 2 failed and rolled back, 3
 * failed and the rollback failed too; 4 with an `export_failed` line deployed, but the export after it failed; any
 * other exit, or none, is failed. none: the base branch head's Repository Profile gives no `deploy` command.
 */
export const DeployOutcome = Schema.Struct({
  status: Schema.Literals([
    'deployed',
    'published',
    'failed',
    'rolled_back',
    'rollback_failed',
    'export_failed',
    'none'
  ]),
  /** Left out when it did not run, or did not exit in time. */
  exitCode: Schema.optionalKey(Schema.Int),
  /** The detail of its last `kitman-deploy: <status> <detail>` line, else how it ended and its output's redacted end. */
  detail: Schema.String.check(Schema.isMaxLength(1200)),
  /** The redacted end of what the deploy command printed when it failed. */
  outputTail: Schema.optionalKey(CommandText)
})

const TagPrefix = Schema.String.check(Schema.isMaxLength(60), Schema.isPattern(/^[A-Za-z0-9._/-]*$/u))

/** A prerelease identifier, such as `rc`, `beta` or `next`. */
const PrereleaseId = Schema.String.check(Schema.isPattern(/^[0-9A-Za-z-]{1,40}$/u))

/**
 * Reads the repository's tags and their ancestry for the next version, running no checks. `series` are tag stems,
 * such as `0.14.0-rc.` or `2026.11.`, whose highest number the Runner reports from every tag in the repository.
 */
export const VersionsSpec = Schema.Struct({
  /** The commit whose ancestors count; the Run's base branch head when left out. */
  revision: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  prerelease: Schema.optionalKey(PrereleaseId),
  /** Counts only tags with it and puts it on each next tag; the one earlier tags use when left out. */
  prefix: Schema.optionalKey(TagPrefix),
  series: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))).check(Schema.isMaxLength(10))
  ),
  /** Reads `previous` as the latest ancestor tag of this CalVer format, and gives no `next`. */
  calver: Schema.optionalKey(CalverFormat)
})

const VersionTag = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))

/** A tag for each bump, as far as one has one. */
export const BumpTags = Schema.Struct({
  major: Schema.optionalKey(VersionTag),
  minor: Schema.optionalKey(VersionTag),
  patch: Schema.optionalKey(VersionTag)
})

const TaggedVersion = Schema.Struct({
  tag: VersionTag,
  version: VersionTag,
  revision: Schema.String.check(Schema.isMaxLength(240))
})

/**
 * What the tags say of `revision`: `previous`, the latest full semver tag among its ancestors; `containedIn`, the
 * latest full semver tag at a descendant of it, which already releases it; `next`, the free tag each bump of it gives;
 * `taken`, each bump whose tag exists but is not an ancestor; and each series' highest number.
 */
export const TagVersions = Schema.Struct({
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  previous: Schema.optionalKey(TaggedVersion),
  containedIn: Schema.optionalKey(TaggedVersion),
  next: BumpTags,
  taken: Schema.optionalKey(BumpTags),
  series: Schema.optionalKey(
    Schema.Array(Schema.Struct({ series: Schema.String, highest: Schema.optionalKey(Schema.Int) })).check(
      Schema.isMaxLength(10)
    )
  )
})

const CompareRevision = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

/** Where a train may be pushed: only here does Kitman replace what a branch held. */
export const trainBranchPrefix = 'kitman/train/'

const TrainBranch = Schema.String.check(
  Schema.isMaxLength(240),
  Schema.isPattern(/^kitman\/train\/(?!.*(?:\.\.|\/\/|@\{|\.lock(?:\/|$)))[A-Za-z0-9][A-Za-z0-9._/-]*(?<![/.])$/u)
)

/** The most heads one train merges. */
export const trainHeadMax = 20

/** Heads to merge onto a target branch's head, in order, and push together as `branch`, running no checks. */
export const TrainSpec = Schema.Struct({
  branch: TrainBranch,
  target: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  heads: Schema.Array(FullCommitSha).check(Schema.isMinLength(1), Schema.isMaxLength(trainHeadMax))
})

/**
 * A train as built: `target` is the target's head it starts from and `revision` its last commit, the target's own when
 * every head was `left`. Each car's `revision` is the train up to and with its head, so a shorter train needs no build.
 */
export const Train = Schema.Struct({
  target: FullCommitSha,
  revision: FullCommitSha,
  cars: Schema.Array(Schema.Struct({ head: FullCommitSha, revision: FullCommitSha })),
  /** Heads that did not merge onto those before them, or that no branch of the repository holds. */
  left: Schema.Array(
    Schema.Struct({
      head: FullCommitSha,
      reason: Schema.Literals(['conflicts', 'missing']),
      files: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(100)))
    })
  )
})

/** Reads a release tag's commit and the platforms its Repository Profile builds, running no checks. */
export const ReleaseBuildSpec = Schema.Struct({ tag: ReleaseTag })

/** The most of the evaluator's reason a `releaseBuild` Step answers. */
export const configErrorLimit = 4000

/** What a Runner reads of a release tag: its commit, and the platforms `build` lists in the Repository Profile there. */
export const TagBuild = Schema.Struct({
  /** Empty when the tag has no config, no `build` or no `platforms`, and when its config does not evaluate. */
  platforms: Schema.Array(BuildPlatform),
  /** Why the config at the tag does not evaluate, as one written for an earlier SDK may not. */
  configError: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(configErrorLimit))),
  /** The commit the tag names now. */
  tagCommit: FullCommitSha
})

/** What a `releaseBuild` Step answers: what its Runner read of the tag, and what Kitman keeps of it. */
export const ReleaseBuild = Schema.Struct({
  ...TagBuild.fields,
  /** Absent when Kitman has no Release of the tag. */
  release: Schema.optionalKey(
    Schema.Struct({
      /** The commit it was released at; absent while the forge has not given it. */
      commit: Schema.optionalKey(Schema.String)
    })
  ),
  /** The digests kept on the Release, by platform. */
  digests: PlatformDigests
})

/** Compares two revisions' histories, running no checks. */
export const CompareSpec = Schema.Struct({ base: CompareRevision, head: CompareRevision })

/** Reads how the Repository Profile differs between two revisions, running no checks. */
export const ProfileChangeSpec = Schema.Struct({ base: CompareRevision, head: CompareRevision })

export type ProfileChangeSpec = (typeof ProfileChangeSpec)['Type']

/** The most key paths, and the most files, a profile change lists, and the most characters of each. */
export const profileChangeMax = { count: 500, length: 1000 } as const

const ProfileChangeText = Schema.String.check(Schema.isMaxLength(profileChangeMax.length))

/**
 * How `head` changed the Repository Profile since it left the base branch. `base` is the commit it left at, so what
 * the base branch gained since is no part of it.
 */
export const ProfileChange = Schema.Struct({
  base: FullCommitSha,
  head: FullCommitSha,
  /** The key paths that differ, such as `checks.test`; a host is `network["host"]`, wherever it is listed. */
  changed: Schema.Array(
    Schema.Struct({ path: ProfileChangeText, change: Schema.Literals(['added', 'removed', 'changed']) })
  ).check(Schema.isMaxLength(profileChangeMax.count)),
  /** The files changed, from the repository's root. */
  files: Schema.Array(ProfileChangeText).check(Schema.isMaxLength(profileChangeMax.count)),
  /** The one `kitman.config.ts` the Profile at `head` is read from; left out when none applies there. */
  config: Schema.optionalKey(ProfileChangeText),
  /** The Kit's config at `base` that is where the repository's own would go, or that `config` replaced. */
  kitConfig: Schema.optionalKey(ProfileChangeText)
})

export type ProfileChange = (typeof ProfileChange)['Type']

/** The most commits two compared revisions may differ by, both sides together, so a Runner's report stays small. */
export const compareCommitMax = 100_000

const CompareCommits = Schema.Array(FullCommitSha).check(Schema.isMaxLength(compareCommitMax))

/** The most commit messages a side of a comparison reports, and the most characters of each. */
export const commitMessageMax = { count: 1000, length: 2000 } as const

const CommitMessages = Schema.Array(Schema.String.check(Schema.isMaxLength(commitMessageMax.length))).check(
  Schema.isMaxLength(commitMessageMax.count)
)

/**
 * The commits one side of a comparison has and the other lacks: all of them in history order, newest line first, with a
 * merge's other commits right after it, and its first-parent line from its own head down to the merge base. `messages`
 * are the first of those commits' messages, subject first, each cut to `commitMessageMax.length`.
 */
export const HistorySide = Schema.Struct({
  commits: CompareCommits,
  firstParent: CompareCommits,
  messages: Schema.optionalKey(CommitMessages)
})

/** What a Runner reads of two revisions: the commits they name, their merge base, and what each has the other lacks. */
export const CommitHistory = Schema.Struct({
  base: FullCommitSha,
  head: FullCommitSha,
  mergeBase: FullCommitSha,
  ahead: HistorySide,
  behind: HistorySide
})

/** A Task a compared ChangeRequest delivers. */
export const ComparedTask = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  title: Schema.String,
  outcome: Schema.optionalKey(Schema.String),
  labels: Schema.optionalKey(Schema.Array(Schema.String))
})

/** A merged ChangeRequest a comparison found by the commit it merged as. */
export const ComparedChange = Schema.Struct({
  id: Schema.String,
  number: Schema.String,
  title: Schema.String,
  url: Schema.String,
  mergedAt: Schema.String,
  tasks: Schema.Array(ComparedTask)
})

/**
 * What one side has that the other lacks: `commits` in all, the ChangeRequests that merged as any of them, in
 * that order, `unlinked`, the commits of its first-parent line no ChangeRequest Kitman knows merged as, and `messages`,
 * its commits' messages in that order, as far as the Runner reported them.
 */
export const ComparedSide = Schema.Struct({
  commits: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  changeRequests: Schema.Array(ComparedChange),
  unlinked: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  messages: Schema.optionalKey(Schema.Array(Schema.String))
})

/**
 * What `head` has that `base` lacks (`ahead`) and what `base` has that `head` lacks (`behind`), as full SHAs, commit
 * counts and ChangeRequests. `truncated`: a ChangeRequest list stops short; `commits` stay whole, and a side's
 * `messages` stop short where they are fewer than its `commits`.
 */
export const Comparison = Schema.Struct({
  base: FullCommitSha,
  head: FullCommitSha,
  mergeBase: FullCommitSha,
  ahead: ComparedSide,
  behind: ComparedSide,
  truncated: Schema.optionalKey(Schema.Literal(true))
})

/** The longest a `command` Step may run. */
export const commandTimeoutMillisLimit = 3 * 60 * 60 * 1000

/** How long a `command` Step runs when it names no timeout. */
export const commandTimeoutMillisDefault = 30 * 60 * 1000

const noExitWithin = (run: string) => `${run} did not exit within `

/** The failure of a `command` Step whose command `run` ran past `limit`, such as `3h`. */
export const commandTimedOutSummary = (run: string, limit: string) => `${noExitWithin(run)}${limit}`

/** Whether a failure is that of the command `run` running past its limit, as no failure class says so. */
export const isCommandTimedOut = (run: string, failureSummary: string) => failureSummary.startsWith(noExitWithin(run))

const CommandEnvName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u))

/** A `command` Step's request: the repository's command `run` with `args` appended, each one argument, never through a shell. */
export const CommandSpec = Schema.Struct({
  run: CheckName,
  args: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(4000))).check(Schema.isMaxLength(100))),
  env: Schema.optionalKey(Schema.Record(CommandEnvName, Schema.String.check(Schema.isMaxLength(4000)))),
  /** Secrets the Loop declares, in the command's environment. */
  secrets: Schema.optionalKey(Schema.Array(SecretName).check(Schema.isMaxLength(50))),
  timeoutMillis: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000), Schema.isLessThanOrEqualTo(commandTimeoutMillisLimit))
  ),
  /** The one platform of the `build` command it builds for, on a Runner of that architecture. */
  platform: Schema.optionalKey(BuildPlatform),
  /** Also on a Runner that emulates `platform`, which the `build` command must allow too. */
  emulate: Schema.optionalKey(Schema.Boolean),
  /** The release tag it builds for, on whose Release its images' digests are kept. */
  tag: Schema.optionalKey(ReleaseTag),
  /** The image digests kept on the Release being deployed, by platform, passed to `deploy` in `KITMAN_BUILD_DIGESTS`. */
  digests: Schema.optionalKey(PlatformDigests),
  /** Metadata for the `release` command: the tag, proved revision, and previous tag when known. */
  release: Schema.optionalKey(Schema.suspend((): typeof ReleaseCommandSpec => ReleaseCommandSpec))
})

/**
 * Why a `command` Step's `release` metadata is refused, if it is: `release` alone runs with `release` metadata, and
 * always requires it.
 */
export const releaseCommandRefusal = ({
  run,
  release
}: {
  readonly run: string
  readonly release?: ReleaseCommandSpec
}) => {
  if (release === undefined)
    return run === releaseCommandName
      ? `\`${releaseCommandName}\` requires release metadata with \`tag\` and \`revision\``
      : undefined

  if (run !== releaseCommandName)
    return `Only the \`${releaseCommandName}\` command takes \`release\` metadata, and this Step runs \`${run}\``

  return undefined
}

/**
 * Why a `command` Step's `platform`, `tag` and `digests` are refused, if they are: `build` alone lists platforms, and
 * alone may push images, whose digests are kept by both; `deploy` alone takes the digests of a tag's Release.
 */
export const platformRefusal = ({
  run,
  platform,
  tag,
  digests
}: {
  readonly run: string
  readonly platform?: BuildPlatform
  readonly tag?: string
  readonly digests?: PlatformDigests
}) => {
  if (digests !== undefined && run !== deployCommandName)
    return `Only the \`${deployCommandName}\` command takes \`digests\`, and this Step runs \`${run}\``

  if (platform === undefined)
    return tag === undefined ? undefined : 'A `tag` needs the `platform` it builds images for beside it'

  if (run !== buildCommandName)
    return `Only the \`${buildCommandName}\` command takes a \`platform\`, and this Step runs \`${run}\``

  return tag === undefined ? 'A `platform` needs the `tag` whose images it builds beside it' : undefined
}

/** The Run's branch a command's change is pushed to: it runs at the Run's head in a Loop that writes its checkout. */
const CommandBranch = Schema.String.check(Schema.isMinLength(1))

/**
 * Metadata for a `release` command: the release tag, the proved revision it runs at and publishes, and the previous
 * release tag when known.
 */
export const ReleaseCommandSpec = Schema.Struct({
  tag: ReleaseTag,
  revision: FullCommitSha,
  previousTag: Schema.optionalKey(ReleaseTag)
})

export type ReleaseCommandSpec = (typeof ReleaseCommandSpec)['Type']

/** Precomputed shipped commits stored on a `release` command for transactional `act: 'tag'` lease authorization. */
export const ReleaseShippedCommits = Schema.Struct({
  branches: Schema.Array(Schema.String),
  commits: Schema.Array(Schema.String),
  complete: Schema.Boolean
})

export type ReleaseShippedCommits = (typeof ReleaseShippedCommits)['Type']

/** A `command` Step as Kitman keeps it: its request, and the branch its change goes to. */
export const CommandLaunched = Schema.Struct({
  ...CommandSpec.fields,
  branch: Schema.optionalKey(CommandBranch),
  /** Where the Run's change began, which Oversight reads the Run's change from once the command's change is pushed. */
  runBase: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /** Precomputed commits shipped by a `release` command; never sent to Runners. */
  releaseShips: Schema.optionalKey(ReleaseShippedCommits)
})

/** Positional arguments passed to the `release` Repository Command. */
export const releaseCommandArgs = ({
  tag,
  revision
}: Pick<ReleaseCommandSpec, 'tag' | 'revision'>): readonly [string, string] => [tag, revision]

/** Environment variables passed to the `release` Repository Command; omits `KITMAN_RELEASE_PREVIOUS_TAG` when absent. */
export const releaseCommandEnv = ({ tag, revision, previousTag }: ReleaseCommandSpec) => ({
  [releaseTagVariable]: tag,
  [releaseVersionVariable]: tagVersion(tag).version,
  [releaseRevisionVariable]: revision,
  ...(previousTag === undefined ? undefined : { [releasePreviousTagVariable]: previousTag })
})

/**
 * A command as a Runner is given it: its request, its Secrets' values and, for each, where its reference may be swapped
 * for its value. Its command line the Runner reads from the base branch's Repository Profile, and that of one with a
 * `platform` or `release` from the Profile at its revision.
 */
export const CommandWork = Schema.Struct({
  ...Struct.omit(CommandLaunched.fields, ['releaseShips']),
  secretValues: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  secretDestinations: Schema.optionalKey(Schema.Record(Schema.String, SecretDestination)),
  /** The `deploy` command to a Runner that may not run it: missing without its file, else handed back as found. */
  findsOnly: Schema.optionalKey(Schema.Literal(true)),
  /** The `deploy` command to a target that names Runners comes from here, not the base branch. */
  released: Schema.optionalKey(ReleasedDeploy),
  deploySecrets: Schema.optionalKey(DeploySecrets)
})

/**
 * What a `command` Step came to. exited: it ran and exited, its output redacted of the Run's Secrets and credentials,
 * its full log the Run File `logFileId`. missing: the repository has no command of that name, or the file it runs
 * is not in the checkout, so nothing ran. interrupted: its Runner stopped while it ran, or its Environment ran out of
 * memory, which `reason` says; Kitman does not run it again.
 */
export const CommandResult = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('exited'),
    exitCode: Schema.Int,
    lastLine: CommandText,
    outputTail: CommandText,
    durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    logFileId: Schema.optionalKey(Schema.String),
    /** The images a `build` with `platforms` pushed to its Registry Connection's repository, the latest of them. */
    images: Schema.optionalKey(Schema.Array(PushedImage).check(Schema.isMaxLength(pushedImagesMax)))
  }),
  Schema.Struct({ status: Schema.Literal('missing') }),
  Schema.Struct({
    status: Schema.Literal('interrupted'),
    reason: Schema.optionalKey(Schema.Literal('out_of_memory')),
    /** The images a `build` that ran out of memory had pushed. */
    images: Schema.optionalKey(Schema.Array(PushedImage).check(Schema.isMaxLength(pushedImagesMax)))
  })
])

/**
 * Runs the repository's checks at a revision with no agent, and where it left `baseline`, the default branch when left
 * out; or, with `measure`, benchmarks the revision against a base; or, with `resolve`, resolves revisions to commits; or, with
 * `deploy`, runs the repository's deploy script for a tag; or, with `versions`, reads its tags for the next version; or,
 * with `compare`, reads what two revisions' histories each have that the other lacks; or, with `surfaces`, reads the
 * Surfaces its Repository Profile declares, or which a change touches; or, with `profileChange`, reads how
 * the Repository Profile differs between two revisions; or, with `releaseBuild`, reads a release tag's commit and the
 * platforms it builds; or, with `command`, runs one of the repository's commands at the revision.
 */
export const VerificationWorkUnit = Schema.Struct({
  kind: Schema.Literal('verification'),
  id: Id,
  /** The Workspace of its Run; its work shares a package cache on the Runner with no other Workspace's. */
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  runId: Id,
  stepKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  lease: WorkUnitLease,
  repoBinding: WorkUnitRepoBinding,
  /** The platform the repository's project needs, once Kitman knows it. */
  projectPlatform: Schema.optionalKey(ProjectPlatform),
  /** The sandbox its Run was started in, over what the Runner's settings say; left out for work that does not cover. */
  runSandbox: Schema.optionalKey(RunSandbox),
  /** Kitman knows the repository's `deploy` command needs its Runner's SSH agent. */
  deployNeedsSshAgent: Schema.optionalKey(Schema.Literal(true)),
  /** Kitman knows the repository blocks subscription logins. */
  subscriptionsBlocked: Schema.optionalKey(Schema.Literal(true)),
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  baseline: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
  checks: Schema.Array(SelectedCheck).check(Schema.isMaxLength(50)),
  measure: Schema.optionalKey(MeasureSpec),
  resolve: Schema.optionalKey(ResolveSpec),
  deploy: Schema.optionalKey(DeployWork),
  versions: Schema.optionalKey(VersionsSpec),
  compare: Schema.optionalKey(CompareSpec),
  surfaces: Schema.optionalKey(SurfacesSpec),
  profileChange: Schema.optionalKey(ProfileChangeSpec),
  releaseBuild: Schema.optionalKey(ReleaseBuildSpec),
  train: Schema.optionalKey(TrainSpec),
  command: Schema.optionalKey(CommandWork),
  /** Its command or train is finished and held, as the forge refused the push: the Runner pushes it and runs nothing. */
  heldWork: Schema.optionalKey(Schema.suspend((): typeof HeldVerification => HeldVerification)),
  resourceClass: ResourceClass,
  /**
   * How many files its checks leave may be kept beyond their logs: the room the Run has under its file limit, less a
   * log for each check at the head, at the baseline and run again. All of them when left out.
   */
  checkFiles: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Hosts the Run's Workspace, Team and RepoBinding allow, which the check's sandbox adds. */
  hosts: Schema.optionalKey(Schema.Array(NetworkHost)),
  /** The commit whose change to `revision` selects the checks: the Runner reports the files changed since it. */
  changedSince: VerifyRequest.fields.changedSince,
  blockedHosts: BlockedHosts,
  storageOrigin: StorageOrigin
})

export const WorkUnit = Schema.Union([OrchestrationWorkUnit, AgentStepWorkUnit, CaptureWorkUnit, VerificationWorkUnit])

const MemoryMib = Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))

/** The first work in line that needs an Environment, for which a claim's `freeMemoryMib` was too little. */
export const HeldBackWork = Schema.Struct({
  workUnitId: Id,
  runId: Id,
  /** Left out for the Run's own program. */
  step: Schema.optionalKey(Schema.String),
  /** What it is expected to need. */
  neededMemoryMib: MemoryMib,
  freeMemoryMib: MemoryMib
})

export type HeldBackWork = (typeof HeldBackWork)['Type']

export const WorkUnitClaimResult = Schema.Struct({
  workUnit: Schema.optionalKey(WorkUnit),
  /** What `workUnit` is expected to need, where the Runner runs it in an Environment. */
  expected: Schema.optionalKey(WorkSize),
  /** The claim was offered no work that needs an Environment, since this did not fit. */
  heldBack: Schema.optionalKey(HeldBackWork),
  /** No Work Unit, though work waits for this Runner: Kitman counts every slot of the replica as filled. */
  replicaFull: Schema.optionalKey(Schema.Literal(true))
})

/** The most Work Units a claim names as those it carries on. */
export const MaxCarriedOnWorkUnits = 100

/** Runner-supplied lease identity for an immediate claim. */
export const WorkUnitClaimInput = Schema.Struct({
  /** Optional only for the Runner control plane; it selects eligible work server-side. */
  teamId: Schema.optionalKey(Id),
  runnerReplicaId: Id,
  capacitySlot: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  leaseDurationSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  ),
  /**
   * The pool of the slot that claims: it is offered work of that pool's resource classes alone. Only a Runner from
   * before pools leaves it out, and its claim is refused for its protocol once decoded.
   */
  pool: ResourcePool.pipe(Schema.withDecodingDefaultKey(Effect.succeed('io' as const))),
  /** `true` to take back only a lease this idempotency key already holds, and no new work. */
  heldOnly: Schema.optionalKey(Schema.Boolean),
  /** `true` to take only a `resolveRevisions` or `releaseBuild` Step, which hold none of the Runner's slots. */
  resolveOnly: Schema.optionalKey(Schema.Boolean),
  /** `true` to take only a deploy to a target that names the Runner, which holds none of its slots. */
  deployOnly: Schema.optionalKey(Schema.Boolean),
  /** `true` to take only a deploy to a target that names no Runner, which holds none of the Runner's slots. */
  unnamedDeployOnly: Schema.optionalKey(Schema.Boolean),
  /** `true` to be offered no verify Step, measure or command but `deploy`, as while the Runner can start no Environment. */
  withoutChecks: Schema.optionalKey(Schema.Boolean),
  /** `true` to be offered no Loop program, as while the Runner runs them in Environments and can start none. */
  withoutPrograms: Schema.optionalKey(Schema.Boolean),
  /** `true` to be offered no agent Step the Runner would run in an Environment, as while it can start none. */
  withoutAgents: Schema.optionalKey(Schema.Boolean),
  /** `true` to be offered no work of a Run started in `vm`, as while the Runner can start no Environment. */
  withoutVmRuns: Schema.optionalKey(Schema.Boolean),
  /**
   * Verify Steps whose checks run on in an Environment of this Runner, and agent Steps whose agent works on or is paused
   * in one: a claim `withoutChecks`, `withoutAgents` or `withoutVmRuns` is offered them too. An agent Step whose lease
   * ran out goes on in its Environment when named, and starts from its checkpoint when it is not. Left out while the
   * Runner cannot say.
   */
  carriesOn: Schema.optionalKey(Schema.Array(Id).check(Schema.isMaxLength(MaxCarriedOnWorkUnits))),
  /** The memory the Runner has for one more Environment; no limit when left out, as while it runs none. */
  freeMemoryMib: Schema.optionalKey(MemoryMib)
})

/** Canonical lease-renewal payload for any externally executed Work Unit. */
export const WorkUnitHeartbeatInput = Schema.Struct({
  workUnitId: Id,
  lease: WorkUnitLeaseInput,
  leaseDurationSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(3600))
  ),
  /** An agent Step's Harness started under this lease. */
  harnessStarted: Schema.optionalKey(Schema.Literal(true)),
  /** What an agent Step's Harness runs in, with `harnessStarted`, or what a verification's checks do. */
  ranIn: Schema.optionalKey(RunnerExecutionBackend),
  /** With `ranIn` `vm`: what signed the Harness in. */
  wayIn: Schema.optionalKey(HarnessWayIn),
  /** Latest rate-limit usage reading the Harness reported for this attempt: only shares, windows, and times. */
  usageReading: Schema.optionalKey(HarnessUsageReading),
  /** The Secrets an agent Step holds references to, and their versions, for Kitman to say which are revoked. */
  secrets: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ name: SecretName, version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)) })
    ).check(Schema.isMaxLength(256))
  )
})

/** Who holds a Work Unit, as its Runner sees it: `held` by that Runner itself, under a lease that has not ended. */
export const WorkUnitHold = Schema.Union([
  Schema.Struct({ workUnitId: Schema.String, state: Schema.Literals(['settled', 'held', 'held_elsewhere']) }),
  Schema.Struct({
    workUnitId: Schema.String,
    state: Schema.Literal('unclaimed'),
    /** How long ago its last lease ended, or it was first offered. */
    unclaimedMillis: Schema.Finite
  })
])

/** `settled` means the control plane already recorded this Work Unit's outcome; the Runner stops and reports nothing. */
export const WorkUnitHeartbeatResult = Schema.Struct({
  settled: Schema.Boolean,
  /** An agent Step's Output was accepted; the Runner pushes its work and completes the Step. */
  outputSubmitted: Schema.optionalKey(Schema.Boolean),
  /**
   * The Output answers `merged`, or `applied` for an `applyChange` Step: the Runner commits the merge or change it opened
   * for the Step, and otherwise aborts it.
   */
  outputMerged: Schema.optionalKey(Schema.Boolean),
  /** An agent Step's agent waits on a Question: the Runner parks the Step rather than hold its slot. */
  questionOpen: Schema.optionalKey(Schema.Boolean),
  /** An agent Step's reply turn already recorded an asker reply via `reply_to_question`, so the turn can end. */
  replyTurnDone: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether an agent Step with a time budget has spent it; left out for a Step with none. The `deadlineAt` its Runner
   * claimed it with moves when a human-only Question stops the budget's clock.
   */
  budgetSpent: Schema.optionalKey(Schema.Boolean),
  /** Those of the heartbeat's `secrets` deleted or replaced since they were delivered: their references stop working. */
  revokedSecrets: Schema.optionalKey(Schema.Array(SecretName)),
  /** The `revision` of the Work Unit's `WorkUnitNetworkHosts`; a Runner that applied another reads them again. */
  networkRevision: Schema.optionalKey(Schema.String)
})

export const programCrashOutputChars = 4000

/**
 * The error class a failed Step names as its code: a conflict only a person or a rebase settles, herdr-core refusing
 * the Step's pane, a check that stalled with no progress, services a check needs that a Runner could not start — these
 * three are the Runner's infrastructure — a verify with nothing to run as the base branch declares no checks, a Surface
 * the Step was given that could not be brought up or was lost, a deploy that started nothing, as its released tags do
 * not allow it, or a person refused its deploy files, a merge, tag or deploy its Mission's delivery grant does not
 * cover, or work that ran out of the most memory it can have.
 */
export const WorkUnitFailureClass = Schema.Literals([
  'BranchConflict',
  'HerdrCoreRpcError',
  'CheckStalled',
  'ServicesUnavailable',
  'NoChecks',
  ...SurfaceFailureClasses,
  'DeployRefused',
  'DeployNotApproved',
  'ReleaseCommandRefused',
  'out_of_memory',
  'DeliveryGrantRequired'
])

export type WorkUnitFailureClass = (typeof WorkUnitFailureClass)['Type']

/** One check's run at a tree: what an EvidenceRef records. */
/** The most of a check's output its evidence keeps. */
export const checkOutputTailLimit = 8000

export const CheckEvidence = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)),
  status: Schema.Union([Schema.Literal('passed'), Schema.Literal('failed')]),
  exitCode: Schema.optionalKey(Schema.Int),
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** The end of the output, with credentials redacted. */
  outputTail: Schema.String.check(Schema.isMaxLength(checkOutputTailLimit)),
  /** The Run Files the check kept: its log and what it left in `KITMAN_RUN_FILES_DIR`. */
  fileIds: Schema.optionalKey(Schema.Array(Schema.String).check(Schema.isMaxLength(51))),
  /** What the JUnit reports the check left in `KITMAN_RUN_FILES_DIR` say; absent from older Runners. */
  tests: Schema.optionalKey(CheckTests),
  /** Evidence Kitman already held, with the tests it skipped run again; it is recorded over what Kitman held. */
  rechecked: Schema.optionalKey(Schema.Boolean)
})

/** Checks run at one revision; `tree` is the revision's git tree id. Checks the tree already had are left out. */
export const TreeEvidence = Schema.Struct({
  revision: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  tree: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  /** A digest of how the checkout was set up for its checks; absent from older Runners. */
  setup: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  checks: Schema.Array(CheckEvidence).check(Schema.isMaxLength(50))
})

/** A check its Runner ended as it made no progress, and what the verification's other checks came to before that. */
export const StalledCheck = Schema.Struct({
  check: CheckStall.fields.check,
  silentMs: CheckStall.fields.silentMs,
  /** The checks that finished, by tree, which the next try does not run again. */
  finished: Schema.Array(TreeEvidence).check(Schema.isMaxLength(2))
})

export type StalledCheck = typeof StalledCheck.Type

/** Why a Runner could not run a Work Unit's program or verification, and the end of what it wrote, unredacted. */
export const ProgramCrash = Schema.Struct({
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  output: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(programCrashOutputChars))),
  /** `output` starts partway through what the program wrote. */
  outputCut: Schema.optionalKey(Schema.Boolean),
  /** The error class behind the failure, carried into the Step's failure code if retries run out. */
  failureClass: Schema.optionalKey(WorkUnitFailureClass),
  /** The cause on the Runner's own host, as the Runner found it. */
  hostCause: Schema.optionalKey(RunnerHostCause),
  /** The check that stalled, when one did. */
  stalled: Schema.optionalKey(StalledCheck),
  /** The agent Step's Environment was open and then lost, with the agent's work in it. Left out for one that never opened. */
  environmentLost: Schema.optionalKey(Schema.Literal(true)),
  /** The program or the agent Step's Harness ended as its Environment ran out of memory: it goes on with more. */
  outOfMemory: Schema.optionalKey(RanOutOfMemory)
})

export type ProgramCrash = typeof ProgramCrash.Type

/** Releases an uncompleted WorkUnit after verifying the complete lease tuple. */
export const WorkUnitReleaseInput = Schema.Struct({
  workUnitId: Id,
  lease: WorkUnitLeaseInput,
  /** The Runner gives it back because it could not run it: a program crashed, or an executor failed. */
  crashed: Schema.optionalKey(ProgramCrash),
  /**
   * The Runner never started it: it is offered again, a command included. As if never claimed, unless `crashed` says
   * why, as when its repository could not be fetched: a verification then waits first, and fails once it keeps happening.
   */
  unstarted: Schema.optionalKey(Schema.Literal(true)),
  /**
   * The agent works on in an Environment of the stopping Runner: its credential still holds, and the Step is offered to
   * that Runner alone until it has been gone for 10 minutes.
   */
  left: Schema.optionalKey(Schema.Literal(true)),
  /** What a parked agent Step's Harness reported it spent before the Runner gave it back. */
  tokens: Schema.optionalKey(AttemptTokens),
  /** The model an agent Step's Harness ran, as its session named it. */
  ranModel: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)))
})

/** A write checkout's change since the Run began, bounded and redacted by the Runner; Kitman bounds it again. */
export const BoundaryChange = Schema.Struct({
  kind: Schema.Literal('change'),
  changedPaths: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096))).check(
    Schema.isMaxLength(1_000)
  ),
  omittedPaths: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  files: Schema.Array(
    Schema.Struct({
      path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)),
      excerpt: Schema.String.check(Schema.isMaxLength(250_000)),
      redacted: Schema.Boolean,
      truncated: Schema.Boolean
    })
  ).check(Schema.isMaxLength(20)),
  truncated: Schema.Boolean
})

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** How busy a Runner was at one moment: its machine's load and free memory, and the other Work Units its process ran. */
export const RunnerLoad = Schema.Struct({
  at: Schema.String.check(Schema.isMaxLength(40)),
  /** The machine's 1, 5 and 15 minute load averages. */
  loadAverage: Schema.Array(Schema.Finite).check(Schema.isMaxLength(3)),
  freeMemoryMb: Count,
  /** The Work Units besides this one its Runner process ran, by kind, save `resolveRevisions` and `releaseBuild` Steps. */
  otherWork: Schema.Struct({
    verifications: Count,
    agentSteps: Count,
    programs: Count,
    /** Those of them that are `compute` or `exclusive`; absent from older Runners. */
    compute: Schema.optionalKey(Count)
  })
})

/** The Runner a verification ran on, as it was when the verification started and finished. */
export const VerificationEnvironment = Schema.Struct({
  /** The cores its Runner may use. */
  cores: Count,
  /** All the cores of its machine, which its load is on; absent from older Runners. */
  machineCores: Schema.optionalKey(Count),
  totalMemoryMb: Count,
  /** Its resource class was `exclusive`, so no other compute ran beside it. */
  isolated: Schema.Boolean,
  started: RunnerLoad,
  finished: RunnerLoad
})

export type RunnerLoad = (typeof RunnerLoad)['Type']

export type VerificationEnvironment = (typeof VerificationEnvironment)['Type']

export const VerificationEvidence = Schema.Struct({
  head: TreeEvidence,
  /** The Runner's load and other work while the checks ran; absent from older Runners. */
  environment: Schema.optionalKey(VerificationEnvironment),
  baseline: Schema.optionalKey(TreeEvidence),
  measurement: Schema.optionalKey(MeasureEvidence),
  resolved: Schema.optionalKey(ResolvedRevisions),
  deployed: Schema.optionalKey(DeployOutcome),
  /**
   * A Runner that may not run the deploy script, or the `deploy` command, found it, so it waits for the Run owner's
   * personal Runner.
   */
  deployScriptFound: Schema.optionalKey(Schema.Literal(true)),
  versions: Schema.optionalKey(TagVersions),
  commanded: Schema.optionalKey(CommandResult),
  /** The digests a `build` for one platform wrote of the images it pushed. */
  buildDigests: Schema.optionalKey(BuildDigests),
  tagBuild: Schema.optionalKey(TagBuild),
  /** What a command's change pushed to the Run's branch. */
  pushed: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  /** The Run's whole change once a command's change is pushed, as Oversight reads an agent Step's. */
  boundary: Schema.optionalKey(BoundaryChange),
  history: Schema.optionalKey(CommitHistory),
  profileChange: Schema.optionalKey(ProfileChange),
  train: Schema.optionalKey(Train),
  surfaces: Schema.optionalKey(SurfacesReading),
  /** The checks the Runner did not run, as Kitman told it; Kitman records its own selection. */
  skipped: Schema.optionalKey(Schema.Array(SkippedCheck).check(Schema.isMaxLength(200)))
})

/** A finished command's change, or a train, whose push the forge refused: a bundle on a hidden ref, and what it reports. */
export const HeldVerification = Schema.Struct({
  ref: Schema.String.check(Schema.isPattern(/^refs\/kitman\/checkpoints\/[A-Za-z0-9._/-]+$/)),
  /** The commit that holds the bundle. */
  revision: Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/)),
  evidence: VerificationEvidence
})

export type HeldVerification = (typeof HeldVerification)['Type']

export type BoundaryChange = (typeof BoundaryChange)['Type']

/** The most paths a catch-up report lists in each of its lists. */
export const catchUpPathLimit = 200

const CatchUpPaths = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1000))).check(
  Schema.isMaxLength(catchUpPathLimit)
)

const Revision = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40,64}$/))

/**
 * What a base sync's merge did to the branch's own change, as the Runner found it in git: the branch's own diff is
 * `git diff <merge-base with the target>..<head>`, compared file by file without line numbers.
 */
export const CatchUp = Schema.Struct({
  /** The branch's head before the merge. */
  from: Revision,
  /** The head the Step pushed. */
  head: Revision,
  /** The files the merge conflicted on, settled by the agent. */
  conflicted: CatchUpPaths,
  /** The files changed besides the merge, while it was open or after it, such as migrations `db:rebase` regenerated. */
  rewritten: CatchUpPaths,
  /** The files whose own diff at `head` differs from theirs at `from`. */
  changed: CatchUpPaths,
  /** A list was longer than `catchUpPathLimit` and was cut. */
  truncated: Schema.Boolean
})

export type CatchUp = (typeof CatchUp)['Type']

/** An agent Step's Harness cannot run on this Runner: Kitman holds it and starts the Step again on the next choice. */
export const HarnessHold = Schema.Struct({
  reason: Schema.Literals(HarnessHoldReasons),
  /** When the Harness can run again, as it reported; Kitman holds it for a while when this is missing or implausible. */
  until: Schema.optionalKey(Timestamp),
  /** The cause is this Step's own, such as a missing login Secret: only this Step passes the choice over, on any Runner. */
  scope: Schema.optionalKey(Schema.Literal('step'))
})

export type HarnessHold = (typeof HarnessHold)['Type']

/**
 * Kitman starts the Step again: its Harness lost its login while it ran, such as to a revoked token, so it signs in
 * afresh; it stopped in its error state; it stopped at a setup prompt the Runner answers before launch; or the Runner
 * could not fetch the repository through a forge outage.
 */
export const StepRestart = Schema.Struct({
  reason: Schema.Literals(['login_revoked', 'harness_error', 'setup_prompt', 'forge_unreachable'])
})

export type StepRestart = (typeof StepRestart)['Type']

export const UnsettledSync = Schema.Struct({
  /** The files that conflict; empty when the merge was clean and the repository's `after-merge` command failed. */
  files: Schema.Array(Schema.String),
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))
})

export type UnsettledSync = typeof UnsettledSync.Type

export const WorkUnitOutcome = Schema.Struct({
  status: Schema.Union([
    Schema.Literal('completed'),
    Schema.Literal('failed'),
    Schema.Literal('blocked'),
    Schema.Literal('canceled')
  ]),
  result: Schema.optionalKey(LoopStepOutput),
  /** What an agent Step's write checkout pushed to the Run's branch. */
  revision: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  /** What a verification ran. */
  evidence: Schema.optionalKey(VerificationEvidence),
  /** What a completed `capture` Step captured. */
  capture: Schema.optionalKey(CaptureReport),
  boundary: Schema.optionalKey(BoundaryChange),
  /** What a base sync that merged did to the branch's own change. */
  catchUp: Schema.optionalKey(CatchUp),
  /** The target's commit a base sync merged in, or tried to: what a review of the branch diffs against. */
  syncedTarget: Schema.optionalKey(Revision),
  /** How a base sync's merge went when it had nothing to settle, which the agent's answer cannot gainsay. */
  cleanSync: Schema.optionalKey(Schema.Literals(['up_to_date', 'merged'])),
  /** What the Runner dropped a merge for, when the Step leaves conflicts; the branch is as it was. */
  unsettledSync: Schema.optionalKey(UnsettledSync),
  /** What an `applyChange` Step's Runner did to the branch, which the agent's answer cannot gainsay. */
  appliedChange: Schema.optionalKey(RunnerAppliedChange),
  harnessHold: Schema.optionalKey(HarnessHold),
  /** An agent Step's Harness never started, though nothing holds it, so a later attempt may still resume its session. */
  harnessStarted: Schema.optionalKey(Schema.Literal(false)),
  restart: Schema.optionalKey(StepRestart),
  /** What an agent Step's Harness reported it spent in this attempt. */
  tokens: Schema.optionalKey(AttemptTokens),
  /** The model an agent Step's Harness ran, as its session named it. */
  ranModel: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  /** Latest rate-limit usage reading the Harness reported for this attempt: only shares, windows, and times. */
  usageReading: Schema.optionalKey(HarnessUsageReading),
  failureSummary: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))),
  /** A failure's cause on the Runner's own host, as the Runner found it, such as its disk being full. */
  hostCause: Schema.optionalKey(RunnerHostCause),
  /** The error class a failed Step failed with, when it tells why without reading its summary. */
  failureClass: Schema.optionalKey(WorkUnitFailureClass),
  /** What of a verification its Environment had too little memory for, which says nothing of the code it ran. */
  outOfMemory: Schema.optionalKey(RanOutOfMemory)
})

export const WorkUnitCompletion = Schema.Struct({
  workUnitId: Id,
  lease: WorkUnitLeaseInput,
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  outcome: WorkUnitOutcome
})

type WorkUnitLease = (typeof WorkUnitLease)['Type']

export type WorkUnitLeaseProjection = (typeof WorkUnitLeaseProjection)['Type']

type WorkUnitRepoBinding = (typeof WorkUnitRepoBinding)['Type']

export type WorkUnitLeaseInput = (typeof WorkUnitLeaseInput)['Type']

type WorkUnitStatus = (typeof WorkUnitStatus)['Type']

export type WorkUnit = (typeof WorkUnit)['Type']

export type OrchestrationWorkUnit = (typeof OrchestrationWorkUnit)['Type']

export type AgentStepWorkUnit = (typeof AgentStepWorkUnit)['Type']

export type CaptureWorkUnit = (typeof CaptureWorkUnit)['Type']

export type ApprovedCheck = (typeof ApprovedCheck)['Type']

export type RepositoryCheck = (typeof RepositoryCheck)['Type']

export type CheckTier = (typeof CheckTier)['Type']

export type VerifyTier = (typeof VerifyTier)['Type']

export type SelectedCheck = (typeof SelectedCheck)['Type']

export type VerifyRequest = (typeof VerifyRequest)['Type']

export type ProfileChecks = (typeof ProfileChecks)['Type']

export type ResolvedChecks = (typeof ResolvedChecks)['Type']

export type ProfileConstraints = (typeof ProfileConstraints)['Type']

export type HeldConstraints = (typeof HeldConstraints)['Type']

export type VerificationWorkUnit = (typeof VerificationWorkUnit)['Type']

export type CheckEvidence = (typeof CheckEvidence)['Type']

export type TreeEvidence = (typeof TreeEvidence)['Type']

export type VerificationEvidence = (typeof VerificationEvidence)['Type']

export type MeasurePlan = (typeof MeasurePlan)['Type']

export type MeasureSpec = (typeof MeasureSpec)['Type']

export type MeasureEvidence = (typeof MeasureEvidence)['Type']

export type ResolveSpec = (typeof ResolveSpec)['Type']

export type ResolvedRevisions = (typeof ResolvedRevisions)['Type']

export type DeploySpec = (typeof DeploySpec)['Type']

export type DeployWork = (typeof DeployWork)['Type']

export type DeployOutcome = (typeof DeployOutcome)['Type']

export type CommandSpec = (typeof CommandSpec)['Type']

export type CommandLaunched = (typeof CommandLaunched)['Type']

export type CommandWork = (typeof CommandWork)['Type']

export type CommandResult = (typeof CommandResult)['Type']

export type ReleaseBuildSpec = (typeof ReleaseBuildSpec)['Type']

export type TagBuild = (typeof TagBuild)['Type']

export type ReleaseBuild = (typeof ReleaseBuild)['Type']

export type VersionsSpec = (typeof VersionsSpec)['Type']

export type TagVersions = (typeof TagVersions)['Type']

export type TrainSpec = (typeof TrainSpec)['Type']

export type Train = (typeof Train)['Type']

export type CompareSpec = (typeof CompareSpec)['Type']

export type HistorySide = (typeof HistorySide)['Type']

export type CommitHistory = (typeof CommitHistory)['Type']

export type ComparedChange = (typeof ComparedChange)['Type']

export type ComparedSide = (typeof ComparedSide)['Type']

export type Comparison = (typeof Comparison)['Type']

export type LoopCheckout = (typeof LoopCheckout)['Type']

export type RunJournal = (typeof RunJournal)['Type']

export type WorkUnitClaimResult = (typeof WorkUnitClaimResult)['Type']

export type WorkUnitClaimInput = (typeof WorkUnitClaimInput)['Type']

export type WorkUnitHeartbeatInput = (typeof WorkUnitHeartbeatInput)['Type']

export type WorkUnitHeartbeatResult = (typeof WorkUnitHeartbeatResult)['Type']

export type WorkUnitHold = (typeof WorkUnitHold)['Type']

export type WorkUnitReleaseInput = (typeof WorkUnitReleaseInput)['Type']

export type WorkUnitOutcome = (typeof WorkUnitOutcome)['Type']

export type WorkUnitCompletion = (typeof WorkUnitCompletion)['Type']
