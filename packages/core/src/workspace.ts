import * as Schema from 'effect/Schema'
import { Id, Slug, Timestamp } from './common'
import {
  CatalogModel,
  ProviderAcceptance,
  RoutingPreviewMatrix,
  WorkDomain,
  WorkspaceModelRoutingPolicy
} from './model-routing'
import { ReleaseChannel } from './release-channel'
import { DecisionLimits, DecisionLimitsUpdate } from './decision-question'
import {
  HarnessProviders,
  RunnerCreate,
  RunnerCredentialProvisionInput,
  RunnerHarnessHoldEntry,
  RunnerOwnership,
  RunnerProblemCodes,
  RunnerProblemReport
} from './runner'

const WorkspacePlan = Schema.Union([Schema.Literal('free'), Schema.Literal('solo_pro'), Schema.Literal('team_starter')])

export const WorkspaceNotificationPreferences = Schema.Struct({
  decisionsRequiringAttention: Schema.Boolean,
  workReadyForReview: Schema.Boolean
})

/** An http(s) address of an image; Kitman stores the address, not the image. */
export const ImageUrl = Schema.String.check(Schema.isMaxLength(2_048), Schema.isPattern(/^https?:\/\/\S+$/))

export const KitmanHosting = Schema.Literals(['cloud', 'self_hosted'])

export const DefaultKitmanHosting: KitmanHosting = 'self_hosted'

export const AgentFeedbackBugs = Schema.Literals(['on', 'off'])

/** Default number of days shown on the Decision Inbox caught-up chart. */
export const defaultCaughtUpDays = 14

/** Maximum number of days shown on the Decision Inbox caught-up chart. */
export const maxCaughtUpDays = 365

/** Number of days shown on the Decision Inbox caught-up chart. */
export const CaughtUpDays = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(1),
  Schema.isLessThanOrEqualTo(maxCaughtUpDays)
)

export type CaughtUpDays = (typeof CaughtUpDays)['Type']

export const Workspace = Schema.Struct({
  id: Id,
  name: Schema.String.check(Schema.isMinLength(1)),
  slug: Slug,
  logo: Schema.optionalKey(ImageUrl),
  plan: WorkspacePlan,
  notificationPreferences: Schema.optionalKey(WorkspaceNotificationPreferences),
  /** The releases its Runners and unpinned npm Kits follow; `stable` until an admin chooses `next`. */
  releaseChannel: Schema.optionalKey(ReleaseChannel),
  /** Workspace-level dynamic model routing policy; defaults apply when unset. */
  modelRouting: Schema.optionalKey(WorkspaceModelRoutingPolicy),
  /** How much one decision may hold; the API always sends it, with the defaults where none is set. */
  decisionLimits: Schema.optionalKey(DecisionLimits),
  /** Where its control plane runs; the API always sends it, and one that leaves it out is self-hosted. */
  hosting: Schema.optionalKey(KitmanHosting),
  /** An owner's or admin's choice whether its agents send Kitman Feedback bugs; left out while unset. */
  agentFeedbackBugs: Schema.optionalKey(AgentFeedbackBugs),
  /** Days shown in the Decision Inbox caught-up chart; the API always sends it, defaulting to 14. */
  caughtUpDays: Schema.optionalKey(CaughtUpDays),
  createdByUserId: Schema.optionalKey(Id),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const WorkspaceCreate = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  slug: Schema.optionalKey(Slug)
})

export const WorkspaceUpdate = Schema.Struct({
  name: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  slug: Schema.optionalKey(Slug),
  /** null removes the logo. */
  logo: Schema.optionalKey(Schema.NullOr(ImageUrl)),
  notificationPreferences: Schema.optionalKey(WorkspaceNotificationPreferences),
  releaseChannel: Schema.optionalKey(ReleaseChannel),
  modelRouting: Schema.optionalKey(WorkspaceModelRoutingPolicy),
  /** The limits it names change; the others stay. */
  decisionLimits: Schema.optionalKey(DecisionLimitsUpdate),
  /** Days shown in the Decision Inbox caught-up chart (1–365). */
  caughtUpDays: Schema.optionalKey(CaughtUpDays)
})

/** Whether a Workspace's agents send Kitman Feedback bugs: `stored` is what an owner or admin chose, null while unset. */
export const WorkspaceAgentFeedback = Schema.Struct({
  hosting: KitmanHosting,
  stored: Schema.NullOr(AgentFeedbackBugs),
  agentFeedbackBugs: AgentFeedbackBugs
})

export const WorkspaceAgentFeedbackSet = Schema.Struct({ agentFeedbackBugs: AgentFeedbackBugs })

/** The parts of a Workspace that decide whether its agents send Kitman Feedback bugs. */
export type WorkspaceFeedbackPolicy = Pick<Workspace, 'hosting' | 'agentFeedbackBugs'>

export const defaultAgentFeedbackBugs = (hosting: KitmanHosting): AgentFeedbackBugs =>
  hosting === 'cloud' ? 'on' : 'off'

/** Whether the Workspace's agents may send a Kitman Feedback bug. Agents never send ideas, so there is no idea counterpart. */
export const agentMaySendBug = (workspace: WorkspaceFeedbackPolicy) =>
  (workspace.agentFeedbackBugs ?? defaultAgentFeedbackBugs(workspace.hosting ?? DefaultKitmanHosting)) === 'on'

export const resolveAgentFeedback = (workspace: WorkspaceFeedbackPolicy): WorkspaceAgentFeedback => ({
  hosting: workspace.hosting ?? DefaultKitmanHosting,
  stored: workspace.agentFeedbackBugs ?? null,
  agentFeedbackBugs: agentMaySendBug(workspace) ? 'on' : 'off'
})

/** Deleting a Workspace asks for its name, typed again. */
export const WorkspaceDelete = Schema.Struct({
  confirmation: Schema.String.check(Schema.isMaxLength(120))
})

/** The erased lifecycle case that records the deletion. */
export const WorkspaceDeleteResult = Schema.Struct({
  deleted: Schema.Literal(true),
  lifecycleCaseId: Id
})

export const WorkspaceList = Schema.Struct({
  items: Schema.Array(Workspace)
})

export const WorkspaceModelRoutingFleetRunner = Schema.Struct({
  id: Id,
  name: Schema.String,
  harnesses: Schema.Array(Schema.String),
  harnessProviders: Schema.optionalKey(HarnessProviders),
  disabledHarnesses: Schema.Array(Schema.String),
  disabledModels: Schema.Array(Schema.String),
  holds: Schema.Array(RunnerHarnessHoldEntry)
})

export const WorkspaceModelRoutingFleet = Schema.Struct({
  onlineRunnerCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  harnesses: Schema.Array(Schema.String),
  runners: Schema.Array(WorkspaceModelRoutingFleetRunner)
})

export const WorkspaceModelRouting = Schema.Struct({
  policy: WorkspaceModelRoutingPolicy,
  /** Absent from an API older than provider acceptance. */
  providerAcceptance: Schema.optionalKey(Schema.Array(ProviderAcceptance)),
  catalogue: Schema.Array(CatalogModel),
  fleet: WorkspaceModelRoutingFleet,
  preview: RoutingPreviewMatrix
})

export const WorkspaceModelRoutingQuery = Schema.Struct({
  domain: Schema.optionalKey(WorkDomain)
})

/** What a Workspace has set up, each part read from the rows that exist; onboarding stores only when it was seen. */
export const WorkspaceSetup = Schema.Struct({
  forgeConnected: Schema.Boolean,
  /** The first repository bound in the Workspace; a first Research Run reads it. */
  firstRepoBinding: Schema.NullOr(Schema.Struct({ id: Id, owner: Schema.String, name: Schema.String })),
  /** The caller's own Runner heartbeating now, the Harnesses it offers, and what each other Harness lacks. */
  machine: Schema.Struct({
    ready: Schema.Boolean,
    harnesses: Schema.Array(Schema.String),
    missing: Schema.Array(Schema.String)
  }),
  /** Someone besides the caller is a member; a pending invitation is not one. */
  secondMember: Schema.Boolean,
  /** The caller requested a Run on a Task. */
  taskRun: Schema.Boolean,
  onboardingSeenAt: Schema.NullOr(Timestamp),
  /** The forges this deployment connects in one click. */
  oneClickConnect: Schema.Struct({ github: Schema.Boolean, gitlab: Schema.Boolean })
})

/** A minted Pairing Code and the one command that pairs a machine with it. */
export const PairingCode = Schema.Struct({ id: Id, code: Schema.String, expiresAt: Timestamp, command: Schema.String })

/** Why a joining machine stopped, and the one command or action that fixes it. */
export const PairingProblem = Schema.Struct({
  code: Schema.Literals([...RunnerProblemCodes, 'first_check_failed']),
  message: RunnerProblemReport.fields.message,
  fix: RunnerProblemReport.fields.fix
})

const PairingStepReached = { step: Schema.Literals(['checking_machine', 'installing', 'first_check', 'ready']) }

const PairingStepFailed = { step: Schema.Literal('failed'), problem: PairingProblem }

/** The last step a joining machine reported, and when. */
export const PairingProgress = Schema.Union([
  Schema.Struct({ ...PairingStepReached, at: Timestamp }),
  Schema.Struct({ ...PairingStepFailed, at: Timestamp })
])

/** How far the machine holding a Pairing Code is. */
export const PairingReport = Schema.Union([
  Schema.Struct({ code: Schema.String, ...PairingStepReached }),
  Schema.Struct({ code: Schema.String, ...PairingStepFailed })
])

/** Whether the machine has redeemed a Pairing Code yet, and how far it says it is. */
export const PairingStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literal('waiting'), progress: Schema.optionalKey(PairingProgress) }),
  Schema.Struct({ state: Schema.Literal('expired') }),
  Schema.Struct({
    state: Schema.Literal('redeemed'),
    redeemedAt: Timestamp,
    progress: Schema.optionalKey(PairingProgress)
  })
])

/** The Runner a Pairing Code pairs instead of signing its person in: a new shared Runner, or an existing one re-keyed. */
export const PairingTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('shared'),
    name: RunnerCreate.fields.name,
    labels: RunnerCreate.fields.labels,
    ownership: Schema.optionalKey(Schema.Union([RunnerOwnership.members[0], RunnerOwnership.members[1]])),
    teamId: RunnerCreate.fields.teamId,
    role: RunnerCreate.fields.role
  }),
  Schema.Struct({ kind: Schema.Literal('runner'), runnerId: Id })
])

export const PairingMint = Schema.Struct({ target: Schema.optionalKey(PairingTarget) })

/** A code with a target needs the machine's new public key. */
export const PairingRedeem = Schema.Struct({
  code: Schema.String,
  publicKey: Schema.optionalKey(RunnerCredentialProvisionInput.fields.publicKey),
  /** The only role the machine joins with: a code for a Runner with another is refused, unspent. */
  role: RunnerCreate.fields.role,
  /** What the code's Runner runs its work in from now on, set as the person who minted the code. */
  sandbox: Schema.optionalKey(Schema.Literal('vm'))
})

/** The credentials `kitman login` stores, for the person and Workspace the code was minted for. */
export const PairingCredentials = Schema.Struct({
  accessToken: Schema.String,
  refreshToken: Schema.optional(Schema.String),
  expiresIn: Schema.optional(Schema.Finite),
  workspaceId: Id,
  userId: Id
})

/** The Runner a code with a target paired, and the identity the redeemed public key now holds. */
export const PairedRunner = Schema.Struct({
  runnerId: Id,
  workspaceId: Id,
  agentIdentityId: Id,
  credentialHostId: Id,
  role: RunnerCreate.fields.role
})

export const PairingRedemption = Schema.Union([PairingCredentials, PairedRunner])

export type Workspace = (typeof Workspace)['Type']

export type KitmanHosting = (typeof KitmanHosting)['Type']

export type AgentFeedbackBugs = (typeof AgentFeedbackBugs)['Type']

export type WorkspaceAgentFeedback = (typeof WorkspaceAgentFeedback)['Type']

export type WorkspaceAgentFeedbackSet = (typeof WorkspaceAgentFeedbackSet)['Type']

export type PairingCode = (typeof PairingCode)['Type']

export type PairingRedeem = (typeof PairingRedeem)['Type']

export type PairingProgress = (typeof PairingProgress)['Type']

export type PairingReport = (typeof PairingReport)['Type']

export type PairingStatus = (typeof PairingStatus)['Type']

export type PairingCredentials = (typeof PairingCredentials)['Type']

export type PairingTarget = (typeof PairingTarget)['Type']

export type PairingMint = (typeof PairingMint)['Type']

export type PairedRunner = (typeof PairedRunner)['Type']

export type PairingRedemption = (typeof PairingRedemption)['Type']

export type WorkspaceSetup = (typeof WorkspaceSetup)['Type']

export type WorkspaceNotificationPreferences = (typeof WorkspaceNotificationPreferences)['Type']

export type WorkspaceCreate = (typeof WorkspaceCreate)['Type']

export type WorkspaceUpdate = (typeof WorkspaceUpdate)['Type']

export type WorkspaceList = (typeof WorkspaceList)['Type']

export type WorkspaceModelRoutingFleetRunner = (typeof WorkspaceModelRoutingFleetRunner)['Type']

export type WorkspaceModelRoutingFleet = (typeof WorkspaceModelRoutingFleet)['Type']

export type WorkspaceModelRouting = (typeof WorkspaceModelRouting)['Type']

export type WorkspaceModelRoutingQuery = (typeof WorkspaceModelRoutingQuery)['Type']

export type WorkspaceDelete = (typeof WorkspaceDelete)['Type']

export type WorkspaceDeleteResult = (typeof WorkspaceDeleteResult)['Type']
