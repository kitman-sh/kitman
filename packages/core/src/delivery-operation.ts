import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { DeliveryPolicyOperations } from './delivery-policy'
import type { DeliveryPolicyOperation } from './delivery-policy'
import type { LoopCapabilityKind } from './loop'

const SafeText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(10_000))

const Digest = Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u')))

const ReviewerNames = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))).check(
  Schema.isMaxLength(50)
)

const DeliveryOperationBase = {
  deliveryAttemptId: Id,
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))
}

export const DeliveryOperationRequest = Schema.Union([
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('create_branch') }),
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('push_commit') }),
  Schema.Struct({
    ...DeliveryOperationBase,
    operation: Schema.Literal('create_change_request'),
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
    managedContent: Schema.optionalKey(SafeText),
    draft: Schema.optionalKey(Schema.Boolean)
  }),
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('update_target') }),
  Schema.Struct({
    ...DeliveryOperationBase,
    operation: Schema.Literal('request_review'),
    reviewers: Schema.optionalKey(ReviewerNames),
    teamReviewers: Schema.optionalKey(ReviewerNames)
  }),
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('record_review') }),
  Schema.Struct({
    ...DeliveryOperationBase,
    operation: Schema.Literal('update_description'),
    expectedBodyDigest: Digest,
    managedContent: SafeText
  }),
  Schema.Struct({
    ...DeliveryOperationBase,
    operation: Schema.Literal('reply_review_thread'),
    commentId: Schema.String.check(Schema.isPattern(new RegExp('^\\d{1,20}$', 'u'))),
    body: SafeText
  }),
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('set_draft_state'), draft: Schema.Boolean }),
  Schema.Struct({
    ...DeliveryOperationBase,
    operation: Schema.Literal('publish_check'),
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
    status: Schema.Literals(['queued', 'in_progress', 'completed'] as const),
    conclusion: Schema.optionalKey(
      Schema.Literals([
        'success',
        'failure',
        'neutral',
        'cancelled',
        'skipped',
        'timed_out',
        'action_required'
      ] as const)
    ),
    title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
    summary: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000))
  }),
  Schema.Struct({
    ...DeliveryOperationBase,
    operation: Schema.Literal('set_change_request_state'),
    state: Schema.Literals(['open', 'closed'] as const)
  }),
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('enqueue_merge_queue') }),
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('delete_merged_branch') }),
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('merge_intermediate') }),
  Schema.Struct({
    ...DeliveryOperationBase,
    operation: Schema.Literal('create_final_change_request'),
    title: SafeText
  }),
  Schema.Struct({ ...DeliveryOperationBase, operation: Schema.Literal('merge_final') })
])

const DeliveryOperationDisposition = Schema.Literals([
  'applied',
  'unknown',
  'reconciled_absent',
  'reconciled_applied',
  'conflict',
  'manual'
] as const)

export const DeliveryOperationResult = Schema.Struct({
  deliveryAttemptId: Id,
  operation: Schema.Literals(DeliveryPolicyOperations),
  changeRequestId: Schema.optionalKey(Id),
  expectedBodyDigest: Schema.optionalKey(Digest),
  draft: Schema.optionalKey(Schema.Boolean),
  changeRequestState: Schema.optionalKey(Schema.Literals(['open', 'closed', 'merged'] as const)),
  externalEffectId: Id,
  disposition: DeliveryOperationDisposition,
  state: Schema.Literals([
    'prepared',
    'executing',
    'confirmed_applied',
    'confirmed_absent',
    'unknown',
    'reconciling',
    'manual'
  ] as const),
  reasonCode: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  observedAt: Timestamp
})

export const DeliveryOperationAvailability = Schema.Struct({
  deliveryAttemptId: Id,
  operation: Schema.Literals(DeliveryPolicyOperations),
  available: Schema.Boolean,
  reasons: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  changeRequestId: Schema.optionalKey(Id),
  expectedBodyDigest: Schema.optionalKey(Digest),
  draft: Schema.optionalKey(Schema.Boolean),
  changeRequestState: Schema.optionalKey(Schema.Literals(['draft', 'open', 'closed', 'merged'] as const))
})

export const TaskDeliveryOperations = Schema.Struct({ items: Schema.Array(DeliveryOperationAvailability) })

export type DeliveryOperationRequest = (typeof DeliveryOperationRequest)['Type']

type DeliveryOperationDisposition = (typeof DeliveryOperationDisposition)['Type']

export type DeliveryOperationResult = (typeof DeliveryOperationResult)['Type']

export type DeliveryOperationAvailability = (typeof DeliveryOperationAvailability)['Type']

export type TaskDeliveryOperations = (typeof TaskDeliveryOperations)['Type']

export function deliveryOperationLoopCapability(operation: DeliveryPolicyOperation): LoopCapabilityKind {
  switch (operation) {
    case 'create_branch':
    case 'push_commit':
    case 'delete_merged_branch':
      return 'write_provider_repository'
    case 'record_review':
      return 'approve_provider_change_request'
    case 'reply_review_thread':
      return 'write_provider_comment'
    case 'publish_check':
      return 'publish_provider_check'
    case 'merge_intermediate':
    case 'merge_final':
      return 'merge_provider_change_request'
    case 'reconcile':
      return 'read_change_request'
    case 'create_change_request':
    case 'create_final_change_request':
    case 'update_target':
    case 'request_review':
    case 'update_description':
    case 'set_draft_state':
    case 'set_change_request_state':
    case 'enqueue_merge_queue':
    case 'revert':
      return 'write_provider_change_request'
  }
}
