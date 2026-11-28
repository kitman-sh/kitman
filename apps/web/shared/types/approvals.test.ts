import type { ApprovalQueueItem } from '@kitman/core'
import { expect, test } from 'vitest'
import { approvalActionState } from './approvals'

test('uses server-computed action authority without reconstructing permissions in the browser', () => {
  // SAFETY: the presenter only reads capabilities from the approval item.
  const item = {
    capabilities: {
      approve: { available: false, reason: 'Authors cannot approve their own durable changes.' },
      reject: { available: true, reason: 'An authorized reviewer may reject.' },
      apply: { available: false, reason: 'The item must be approved first.' }
    }
  } as ApprovalQueueItem

  expect(approvalActionState(item, 'approve')).toEqual(item.capabilities.approve)
  expect(approvalActionState(item, 'reject')).toEqual(item.capabilities.reject)
})
