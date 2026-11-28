import type {
  ApprovalQueueAction,
  ApprovalQueueItem,
  ApprovalQueueStatus,
  ApprovalQueueSourceType,
  ProposalRiskLevel
} from '@kitman/core'

export type ApprovalTone = 'primary' | 'success' | 'warning' | 'error' | 'neutral'

export type ApprovalStatus = ApprovalQueueStatus

export type ApprovalType = ApprovalQueueSourceType

export type ApprovalAction = ApprovalQueueAction

export type { ApprovalQueueItem }

export function approvalStatusTone(status: ApprovalStatus): ApprovalTone {
  if (status === 'approved' || status === 'applied') return 'success'

  if (status === 'rejected' || status === 'canceled') return 'error'

  if (status === 'superseded' || status === 'reverted') return 'neutral'

  return 'warning'
}

export function approvalRiskTone(riskLevel: ProposalRiskLevel): ApprovalTone {
  if (riskLevel === 'low') return 'success'

  if (riskLevel === 'medium') return 'warning'

  return 'error'
}

export function approvalActionState(item: ApprovalQueueItem, action: ApprovalAction) {
  return item.capabilities[action]
}

export function approvalActionLabel(action: ApprovalAction): string {
  if (action === 'approve') return 'Approve'

  if (action === 'reject') return 'Reject'

  return 'Apply'
}

export function approvalActionIcon(action: ApprovalAction) {
  if (action === 'approve') return 'i-lucide-check'

  if (action === 'reject') return 'i-lucide-x'

  return 'i-lucide-play'
}

export function approvalActionTone(action: ApprovalAction): ApprovalTone {
  if (action === 'approve') return 'success'

  if (action === 'reject') return 'error'

  return 'primary'
}
