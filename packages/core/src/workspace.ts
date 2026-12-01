import * as Schema from 'effect/Schema'
import { Id, Slug, Timestamp } from './common'
import { ReleaseChannel } from './release-channel'
import { RunnerCreate, RunnerCredentialProvisionInput, RunnerOwnership } from './runner'

const WorkspacePlan = Schema.Union([Schema.Literal('free'), Schema.Literal('solo_pro'), Schema.Literal('team_starter')])

export const WorkspaceNotificationPreferences = Schema.Struct({
  decisionsRequiringAttention: Schema.Boolean,
  workReadyForReview: Schema.Boolean
})

/** An http(s) address of an image; Kitman stores the address, not the image. */
export const ImageUrl = Schema.String.check(Schema.isMaxLength(2_048), Schema.isPattern(/^https?:\/\/\S+$/))

export const Workspace = Schema.Struct({
  id: Id,
  name: Schema.String.check(Schema.isMinLength(1)),
  slug: Slug,
  logo: Schema.optionalKey(ImageUrl),
  plan: WorkspacePlan,
  notificationPreferences: Schema.optionalKey(WorkspaceNotificationPreferences),
  /** The releases its Runners and unpinned npm Kits follow; `stable` until an admin chooses `next`. */
  releaseChannel: Schema.optionalKey(ReleaseChannel),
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
  releaseChannel: Schema.optionalKey(ReleaseChannel)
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

/** What a Workspace has set up, each part read from the rows that exist; onboarding stores only when it was seen. */
export const WorkspaceSetup = Schema.Struct({
  forgeConnected: Schema.Boolean,
  /** The first repository bound in the Workspace; a first Research Run reads it. */
  firstRepoBinding: Schema.NullOr(Schema.Struct({ id: Id, owner: Schema.String, name: Schema.String })),
  verificationsApproved: Schema.Boolean,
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

/** Whether the machine has redeemed a Pairing Code yet. */
export const PairingStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literals(['waiting', 'expired']) }),
  Schema.Struct({ state: Schema.Literal('redeemed'), redeemedAt: Timestamp })
])

/** The Runner a Pairing Code pairs instead of signing its person in: a new shared Runner, or an existing one re-keyed. */
export const PairingTarget = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('shared'),
    name: RunnerCreate.fields.name,
    labels: RunnerCreate.fields.labels,
    ownership: Schema.optionalKey(Schema.Union([RunnerOwnership.members[0], RunnerOwnership.members[1]])),
    teamId: RunnerCreate.fields.teamId
  }),
  Schema.Struct({ kind: Schema.Literal('runner'), runnerId: Id })
])

export const PairingMint = Schema.Struct({ target: Schema.optionalKey(PairingTarget) })

/** A code with a target needs the machine's new public key. */
export const PairingRedeem = Schema.Struct({
  code: Schema.String,
  publicKey: Schema.optionalKey(RunnerCredentialProvisionInput.fields.publicKey)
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
  credentialHostId: Id
})

export const PairingRedemption = Schema.Union([PairingCredentials, PairedRunner])

export type Workspace = (typeof Workspace)['Type']

export type PairingCode = (typeof PairingCode)['Type']

export type PairingRedeem = (typeof PairingRedeem)['Type']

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

export type WorkspaceDelete = (typeof WorkspaceDelete)['Type']

export type WorkspaceDeleteResult = (typeof WorkspaceDeleteResult)['Type']
