import type { TeamDeliverySettings } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { NoDefaultRepository, teamDeliveryEdit } from './team-delivery'

const opened: TeamDeliverySettings = {
  defaultRepoBindingId: 'disabled-binding',
  standardBranchTemplate: 'feature/{taskKey}',
  epicBranchTemplate: 'work/{epicTaskKey}',
  isolatedChildBranchTemplate: 'work/{epicTaskKey}/{taskKey}',
  delivery: 'gated',
  hoursPerPriorityLevel: 1,
  agentsStateScope: false,
  revision: 3
}

const { delivery: _, revision: __, ...draft } = { ...opened, defaultRepoBindingId: 'disabled-binding' }

describe('Team delivery settings', () => {
  test('sends only what the draft edits', () => {
    expect(teamDeliveryEdit(opened, draft)).toEqual({})
    expect(teamDeliveryEdit(opened, { ...draft, agentsStateScope: true })).toEqual({ agentsStateScope: true })
    expect(teamDeliveryEdit(opened, { ...draft, defaultRepoBindingId: NoDefaultRepository })).toEqual({
      defaultRepoBindingId: null
    })
    expect(
      teamDeliveryEdit(opened, {
        ...draft,
        standardBranchTemplate: 'task/{taskKey}',
        epicBranchTemplate: 'epic/{epicTaskKey}',
        isolatedChildBranchTemplate: 'epic/{epicTaskKey}-{taskKey}',
        hoursPerPriorityLevel: 4
      })
    ).toEqual({
      standardBranchTemplate: 'task/{taskKey}',
      epicBranchTemplate: 'epic/{epicTaskKey}',
      isolatedChildBranchTemplate: 'epic/{epicTaskKey}-{taskKey}',
      hoursPerPriorityLevel: 4
    })
  })
})
