import { describe, expect, it } from 'bun:test'
import { deriveGrantDeployPlan } from './delivery-grant-plan'

const deploying = (...deployTargets: readonly string[]) => ({ ceiling: 'deploy' as const, deployTargets })

describe('deriveGrantDeployPlan', () => {
  it.each(['merge', 'tag'] as const)('deploys nothing under a %s grant', ceiling => {
    expect(deriveGrantDeployPlan({ ceiling, deployTargets: [] }, ['staging'])).toEqual({ kind: 'plan', deploy: false })
  })

  it.each([
    { order: ['staging', 'production'], granted: ['staging'], target: 'staging', promote: false },
    { order: ['staging', 'production'], granted: ['production', 'staging'], target: 'production', promote: true },
    { order: ['staging', 'eu', 'production'], granted: ['staging', 'production'], target: 'staging', promote: false },
    { order: ['staging', 'eu', 'production'], granted: ['eu', 'staging'], target: 'eu', promote: true },
    { order: ['production'], granted: ['production', 'eu'], target: 'production', promote: false },
    { order: [], granted: ['eu'], target: 'eu', promote: false }
  ])('goes to $target along $order when granted $granted', ({ order, granted, target, promote }) => {
    expect(deriveGrantDeployPlan(deploying(...granted), order)).toEqual({
      kind: 'plan',
      deploy: true,
      deployTarget: target,
      deployPromote: promote
    })
  })

  it('leaves it to a person when the first Deploy Target is not granted, rather than skip it', () => {
    expect(deriveGrantDeployPlan(deploying('production'), ['staging', 'production'])).toEqual({
      kind: 'ask',
      reason: expect.stringContaining('staging')
    })
  })

  it('leaves it to a person when it names several targets and the repository orders none', () => {
    expect(deriveGrantDeployPlan(deploying('staging', 'production'), [])).toEqual({
      kind: 'ask',
      reason: expect.stringContaining('staging, production')
    })
  })
})
