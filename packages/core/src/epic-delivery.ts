import { type DeliveryPolicy } from './delivery-policy'

const EpicDeliveryFactKinds = [
  'integration_branch_observed',
  'task_branch_observed',
  'task_change_request_opened',
  'task_intermediate_merged',
  'shared_branch_contribution_accepted',
  'shared_branch_contribution_lost',
  'task_failed',
  'task_reverted',
  'effect_unknown',
  'target_moved',
  'review_invalidated',
  'final_change_request_opened',
  'final_change_request_closed',
  'final_merge_reconciled'
] as const

export type EpicDeliveryFactKind = (typeof EpicDeliveryFactKinds)[number]

/** The immutable WorkUnit lease tuple required by every delivery mutation. */
export interface DeliveryWorkUnitFence {
  readonly leaseOwnerId: string
  readonly runnerReplicaId: string
  readonly leaseId: string
  readonly attempt: number
  readonly fencingToken: string
  readonly capacitySlot: string
  readonly leaseExpiresAt: string
}

export interface EpicDeliveryWriterLease {
  readonly key: string
  readonly workspaceId: string
  readonly teamId: string
  readonly epicTaskId: string
  readonly repoBindingId: string
  readonly provider: DeliveryPolicy['repositoryIdentity']['provider']
  readonly host: string
  readonly providerRepositoryId: string
  readonly policyDigest: string
  readonly integrationBranchRef: string
  readonly integrationBranchSha: string
  readonly ownerId: string
  readonly workUnitId: string
  readonly fence: DeliveryWorkUnitFence
  readonly resourceVersion: number
  readonly status: 'held' | 'released'
  readonly expiresAt: string
  readonly createdAt: string
  readonly updatedAt: string
}

export type { DeliveryAttempt, DeliveryPolicy } from './delivery-policy'

export type SafeDeliveryEvidence = { readonly [key: string]: string | number | boolean | null }
