import * as Schema from 'effect/Schema'
import { Id } from './common'

const BranchTemplate = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))

/**
 * How the Team's changes ship. `gated`: a person decides each merge and release. `auto`: Kitman takes a Loop's
 * full-auto answer at once, so a passing, non-blocking Review of the head carries a change through merge, tag and
 * deploy with nobody asked.
 */
export const DeliveryMode = Schema.Literals(['gated', 'auto'])

export type DeliveryMode = (typeof DeliveryMode)['Type']

/** Hours queued work of the Team waits for each priority level it gains, up to urgent; a more urgent Task still goes first. */
const HoursPerPriorityLevel = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(168))

export const TeamDeliverySettings = Schema.Struct({
  defaultRepoBindingId: Schema.optionalKey(Id),
  standardBranchTemplate: BranchTemplate,
  epicBranchTemplate: BranchTemplate,
  isolatedChildBranchTemplate: BranchTemplate,
  delivery: DeliveryMode,
  hoursPerPriorityLevel: HoursPerPriorityLevel,
  /** An agent's new Task without a Promise is refused, with how to scope one. */
  agentsStateScope: Schema.Boolean,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

export const TeamDeliverySettingsUpdate = Schema.Struct({
  defaultRepoBindingId: Schema.optionalKey(Schema.Union([Id, Schema.Null])),
  standardBranchTemplate: Schema.optionalKey(BranchTemplate),
  epicBranchTemplate: Schema.optionalKey(BranchTemplate),
  isolatedChildBranchTemplate: Schema.optionalKey(BranchTemplate),
  /** Only a Workspace owner or admin, signed in as themselves, may change it. */
  delivery: Schema.optionalKey(DeliveryMode),
  hoursPerPriorityLevel: Schema.optionalKey(HoursPerPriorityLevel),
  /** Only a person may change it. */
  agentsStateScope: Schema.optionalKey(Schema.Boolean),
  expectedRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
})

/** A Team as agents and repository choices name it. */
export const TeamReference = Schema.Struct({ id: Id, workspaceId: Id, key: Schema.String, name: Schema.String })

export const TeamReferenceList = Schema.Struct({ items: Schema.Array(TeamReference) })

export type TeamReference = (typeof TeamReference)['Type']

export type TeamDeliverySettings = (typeof TeamDeliverySettings)['Type']

export type TeamDeliverySettingsUpdate = (typeof TeamDeliverySettingsUpdate)['Type']
