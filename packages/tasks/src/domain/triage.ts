import * as Schema from 'effect/Schema'
import { LabelId, TaskTypeId, TeamId, UserId, WorkflowStateId } from './ids'
import { Priority } from './priority'
import type { TaskOrigin } from './task'

/** Why a Task is in Triage: made by a non-member, an Event, or a Run nobody launched, or from the Triage view. */
export const TriageReason = Schema.Literals(['non_member', 'event', 'unattended_run', 'from_triage'])

export type TriageReason = typeof TriageReason.Type

export class TriageRefused extends Schema.TaggedError<TriageRefused>()('TriageRefused', { reason: Schema.String }) {
  override get message() {
    return this.reason
  }
}

/**
 * Why a new open Task goes to its Team's Triage, or nothing when it goes where it was asked. `person` is who made it,
 * or launched the Run that did; there is none for an Event or an unattended Run.
 */
export const triageReason = (
  team: { readonly triageEnabled: boolean },
  intake: {
    readonly origin: TaskOrigin
    readonly person?: string
    readonly members: ReadonlySet<string>
    readonly fromTriage?: boolean
  }
): TriageReason | undefined => {
  if (!team.triageEnabled || intake.origin.kind === 'follow_up') return undefined

  if (intake.origin.kind === 'event') return 'event'

  if (intake.person === undefined) return 'unattended_run'

  if (!intake.members.has(intake.person)) return 'non_member'

  return intake.fromTriage === true ? 'from_triage' : undefined
}

export const isSnoozed = (task: { readonly snoozedUntil?: Date }, now: Date) =>
  task.snoozedUntil !== undefined && task.snoozedUntil > now

export const TriageRuleId = Schema.String.pipe(Schema.brand('TriageRuleId'))

export type TriageRuleId = typeof TriageRuleId.Type

export const OriginKind = Schema.Literals([
  'manual',
  'plan_ticket',
  'launch',
  'event',
  'alert',
  'follow_up',
  'migrated'
])

const nonEmpty = <S extends Schema.Top>(item: S) => Schema.Array(item).check(Schema.isMinLength(1))

/** What a Triage Rule asks of a Task; `negate` asks the opposite. */
export const TriageCondition = Schema.Union([
  Schema.Struct({ field: Schema.Literal('creator'), userIds: nonEmpty(UserId), negate: Schema.Boolean }),
  /** The creator is a member of the Team whose rules run. */
  Schema.Struct({ field: Schema.Literal('creatorIsMember'), negate: Schema.Boolean }),
  Schema.Struct({ field: Schema.Literal('origin'), kinds: nonEmpty(OriginKind), negate: Schema.Boolean }),
  Schema.Struct({
    field: Schema.Literal('labels'),
    match: Schema.Literals(['any', 'all']),
    labelIds: nonEmpty(LabelId),
    negate: Schema.Boolean
  }),
  Schema.Struct({ field: Schema.Literal('priority'), priorities: nonEmpty(Priority), negate: Schema.Boolean }),
  /** In one of the Repositories, or in none when `none` is set. */
  Schema.Struct({
    field: Schema.Literal('repository'),
    repoBindingIds: Schema.Array(Schema.String),
    none: Schema.Boolean,
    negate: Schema.Boolean
  }).check(
    Schema.makeFilter(condition => condition.none || condition.repoBindingIds.length > 0 || 'Name a Repository or none')
  ),
  /** The title or description contains the text, ignoring case. */
  Schema.Struct({
    field: Schema.Literal('text'),
    text: Schema.Trimmed.check(Schema.isNonEmpty()),
    negate: Schema.Boolean
  })
])

export type TriageCondition = typeof TriageCondition.Type

/** What a Triage Rule does to a Task it matches; `setRepository` without a Repository clears it. */
export const TriageAction = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('setTeam'), teamId: TeamId }),
  Schema.Struct({ kind: Schema.Literal('setType'), typeId: TaskTypeId }),
  Schema.Struct({ kind: Schema.Literal('assign'), assigneeId: UserId }),
  Schema.Struct({ kind: Schema.Literal('addLabels'), labelIds: nonEmpty(LabelId) }),
  Schema.Struct({ kind: Schema.Literal('setPriority'), priority: Priority }),
  Schema.Struct({ kind: Schema.Literal('setRepository'), repoBindingId: Schema.optionalKey(Schema.String) }),
  Schema.Struct({ kind: Schema.Literal('accept'), stateId: WorkflowStateId })
])

export type TriageAction = typeof TriageAction.Type

/** One action of each kind, and a hand-off is not also accepted, since the state would be the other Team's. */
const oneOfEach = Schema.makeFilter((actions: readonly TriageAction[]) => {
  const kinds = new Set(actions.map(action => action.kind))

  if (kinds.size !== actions.length) return 'A rule has one action of each kind'

  return kinds.has('setTeam') && kinds.has('accept') ? 'A rule either moves the Task or accepts it' : undefined
})

/** What a person writes of a Triage Rule. */
export const TriageRuleDraft = Schema.Struct({
  name: Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(80)),
  enabled: Schema.Boolean,
  match: Schema.Literals(['all', 'any']),
  conditions: nonEmpty(TriageCondition),
  actions: nonEmpty(TriageAction).check(oneOfEach)
})

export type TriageRuleDraft = typeof TriageRuleDraft.Type

export class TriageRule extends Schema.Class<TriageRule>('TriageRule')({
  id: TriageRuleId,
  workspaceId: Schema.String,
  teamId: TeamId,
  position: Schema.Int,
  ...TriageRuleDraft.fields
}) {}

/** A Team's rotation without `userId`, its turn kept on the member who was next. */
export const withoutOnDuty = (
  rotation: { readonly memberIds: readonly UserId[]; readonly index: number },
  userId: UserId
) => {
  const removed = rotation.memberIds.indexOf(userId)

  if (removed === -1) return rotation

  const memberIds = rotation.memberIds.filter(memberId => memberId !== userId)
  const current = rotation.memberIds.length === 0 ? 0 : rotation.index % rotation.memberIds.length
  const index = removed < current ? current - 1 : current

  return { memberIds, index: memberIds.length === 0 ? 0 : index % memberIds.length }
}

/** Who is on triage duty, and the rotation after their turn; nobody when the rotation is empty. */
export const triageTurn = (rotation: { readonly memberIds: readonly UserId[]; readonly index: number }) => {
  const count = rotation.memberIds.length
  const current = count === 0 ? 0 : rotation.index % count
  const assignee = rotation.memberIds[current]

  return assignee === undefined ? undefined : { assignee, index: (current + 1) % count }
}

export class TriageRuleInvalid extends Schema.TaggedError<TriageRuleInvalid>()('TriageRuleInvalid', {
  reason: Schema.String
}) {
  override get message() {
    return this.reason
  }
}

export class TriageRuleNotFound extends Schema.TaggedError<TriageRuleNotFound>()('TriageRuleNotFound', {
  ruleId: Schema.String
}) {
  override get message() {
    return 'Triage Rule not found'
  }
}
