import * as Schema from 'effect/Schema'
import { guard } from './schema'
import * as RuntimeType from './runtime-type'
import { Id, Timestamp } from './common'
import { DecisionBody } from './decision-question'
import { ProposalRiskLevel, ProposalStatuses } from './proposal'

export const ApprovalQueueSourceTypes = ['proposal', 'mcp'] as const

export const ApprovalQueueSourceType = Schema.Literals(ApprovalQueueSourceTypes)

const ApprovalQueueActions = ['approve', 'reject', 'apply'] as const

export const ApprovalQueueAction = Schema.Literals(ApprovalQueueActions)

export const ApprovalQueueStatuses = [...ProposalStatuses, 'waiting_for_interaction'] as const

export const ApprovalQueueStatus = Schema.Literals([...new Set(ApprovalQueueStatuses)])

export const ApprovalQueueCapability = Schema.Struct({
  available: Schema.Boolean,
  reason: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
})

export const ApprovalQueueItem = Schema.Struct({
  id: Id,
  type: ApprovalQueueSourceType,
  status: ApprovalQueueStatus,
  riskLevel: ProposalRiskLevel,
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  target: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  scope: Schema.Struct({
    kind: Schema.Union([Schema.Literal('workspace'), Schema.Literal('team')]),
    workspaceId: Id,
    teamId: Schema.optionalKey(Id),
    label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500))
  }),
  proposer: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  reviewer: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  expiresAt: Schema.optionalKey(Timestamp),
  safeDiffSummary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  checkSummary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  rollbackNotes: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  evidenceLinks: Schema.Array(
    Schema.Struct({
      label: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      path: Schema.String.check(Schema.isPattern(new RegExp('^/(?!/)', 'u')), Schema.isMaxLength(1_000))
    })
  ).check(Schema.isMaxLength(8)),
  /** A tool approval as the decision a person answers by option id. */
  decision: Schema.optionalKey(DecisionBody),
  capabilities: Schema.Struct({
    approve: ApprovalQueueCapability,
    reject: ApprovalQueueCapability,
    apply: ApprovalQueueCapability
  })
})

export const ApprovalQueueSourceCompleteness = Schema.Struct({
  source: ApprovalQueueSourceType,
  state: Schema.Union([Schema.Literal('complete'), Schema.Literal('not_authorized'), Schema.Literal('failed')]),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)))
})

const ApprovalQueuePageInfo = Schema.Union([
  Schema.Struct({ hasNextPage: Schema.Literal(false) }),
  Schema.Struct({
    hasNextPage: Schema.Literal(true),
    endCursor: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512))
  })
])

export const ApprovalQueuePage = Schema.Struct({
  items: Schema.Array(ApprovalQueueItem).check(Schema.isMaxLength(100)),
  pageInfo: ApprovalQueuePageInfo,
  freshness: Schema.Struct({ state: Schema.Literal('current'), asOf: Timestamp }),
  completeness: Schema.Array(ApprovalQueueSourceCompleteness).check(Schema.isMinLength(2), Schema.isMaxLength(2)),
  actionableCount: Schema.Struct({
    value: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    confidence: Schema.Union([Schema.Literal('exact'), Schema.Literal('lower_bound')])
  })
})

const ApprovalQueuePageValidator = guard(ApprovalQueuePage)

export function parseApprovalQueuePage<InputType>(input: InputType): ApprovalQueuePage {
  if (!ApprovalQueuePageValidator(input)) throw new Error('Approval Queue returned an invalid bounded page.')

  if (!approvalQueueInvariantsHold(input)) throw new Error('Approval Queue returned an inconsistent bounded page.')

  return input
}

function approvalQueueInvariantsHold(page: ApprovalQueuePage) {
  if (new Set(page.completeness.map(source => source.source)).size !== ApprovalQueueSourceTypes.length) return false

  if (!ApprovalQueueSourceTypes.every(source => page.completeness.some(status => status.source === source)))
    return false

  return page.items.every(item => {
    if (item.scope.kind === 'team' && item.scope.teamId === undefined) return false

    if (item.scope.kind === 'workspace' && item.scope.teamId !== undefined) return false

    if (item.type === 'mcp')
      return (
        item.status === 'waiting_for_interaction' &&
        item.scope.kind === 'workspace' &&
        item.expiresAt !== undefined &&
        !item.capabilities.apply.available
      )

    return RuntimeType.isOneOf(ProposalStatuses, item.status) && !item.capabilities.apply.available
  })
}

export type ApprovalQueueSourceType = (typeof ApprovalQueueSourceType)['Type']

export type ApprovalQueueAction = (typeof ApprovalQueueAction)['Type']

export type ApprovalQueueStatus = (typeof ApprovalQueueStatus)['Type']

export type ApprovalQueueCapability = (typeof ApprovalQueueCapability)['Type']

export type ApprovalQueueItem = (typeof ApprovalQueueItem)['Type']

export type ApprovalQueueSourceCompleteness = (typeof ApprovalQueueSourceCompleteness)['Type']

type ApprovalQueuePageInfo = (typeof ApprovalQueuePageInfo)['Type']

export type ApprovalQueuePage = (typeof ApprovalQueuePage)['Type']
