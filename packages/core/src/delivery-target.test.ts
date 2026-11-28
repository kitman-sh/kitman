import { describe, expect, it } from 'vitest'
import { deliveryBranches, renderBranchTemplate, resolveDeliveryTarget } from './delivery-target'
import {
  branchTemplatesCollide,
  DefaultEpicBranchTemplate,
  DefaultIsolatedChildBranchTemplate,
  DefaultStandardBranchTemplate
} from './task-key'

const templates = {
  standard: DefaultStandardBranchTemplate,
  epic: DefaultEpicBranchTemplate,
  isolatedChild: DefaultIsolatedChildBranchTemplate
}

describe('resolveDeliveryTarget', () => {
  it('takes the most specific layer that sets one', () => {
    expect(
      resolveDeliveryTarget({ project: 'epic_branch', team: 'default_branch', workspace: 'default_branch' })
    ).toEqual({
      target: 'epic_branch',
      layer: 'project'
    })
    expect(resolveDeliveryTarget({ project: null, team: 'epic_branch' })).toEqual({
      target: 'epic_branch',
      layer: 'team'
    })
    expect(resolveDeliveryTarget({ run: 'default_branch', project: 'epic_branch' })).toEqual({
      target: 'default_branch',
      layer: 'run'
    })
  })

  it('falls back to the Workspace, which lands on the default branch until it says otherwise', () => {
    expect(resolveDeliveryTarget({})).toEqual({ target: 'default_branch', layer: 'workspace' })
    expect(resolveDeliveryTarget({ workspace: 'epic_branch' })).toEqual({ target: 'epic_branch', layer: 'workspace' })
  })
})

describe('deliveryBranches', () => {
  it('names every Task by the standard template under default delivery', () => {
    expect(deliveryBranches(templates, 'default_branch', { key: 'KIT-2', epicKey: 'KIT-1' })).toEqual({
      branch: 'feature/KIT-2'
    })
  })

  it('puts a sub-task on its own branch from the epic branch under epic delivery', () => {
    expect(deliveryBranches(templates, 'epic_branch', { key: 'KIT-2', epicKey: 'KIT-1' })).toEqual({
      branch: 'feature/KIT-1-KIT-2',
      base: 'feature/KIT-1'
    })
  })

  it('lands the epic from the epic branch itself, and builds the epic beside it', () => {
    expect(deliveryBranches(templates, 'epic_branch', { key: 'KIT-1', epicKey: 'KIT-1', landsEpic: true })).toEqual({
      branch: 'feature/KIT-1'
    })
    expect(deliveryBranches(templates, 'epic_branch', { key: 'KIT-1', epicKey: 'KIT-1' })).toEqual({
      branch: 'feature/KIT-1-work',
      base: 'feature/KIT-1'
    })
  })

  it('lands a Task with no epic on the default branch', () => {
    expect(deliveryBranches(templates, 'epic_branch', { key: 'KIT-3' })).toEqual({ branch: 'feature/KIT-3' })
  })
})

describe('branch templates', () => {
  it('fills both keys', () => {
    expect(renderBranchTemplate('x/{epicTaskKey}/{taskKey}', { taskKey: 'A-2', epicTaskKey: 'A-1' })).toBe('x/A-1/A-2')
  })

  it('refuses templates git cannot hold at once', () => {
    expect(branchTemplatesCollide([templates.standard, templates.epic, templates.isolatedChild])).toBe(false)
    expect(
      branchTemplatesCollide(['feature/{taskKey}', 'feature/{epicTaskKey}', 'feature/{epicTaskKey}/{taskKey}'])
    ).toBe(true)
  })

  it("refuses an epic's own branch inside its epic branch", () => {
    expect(branchTemplatesCollide(['feature/{taskKey}/work', 'feature/{epicTaskKey}', templates.isolatedChild])).toBe(
      true
    )
  })
})
