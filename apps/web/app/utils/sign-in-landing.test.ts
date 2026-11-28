import type { WorkspaceSetup } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { setUpOffer, signInLanding } from './sign-in-landing'

const open: WorkspaceSetup = {
  forgeConnected: true,
  firstRepoBinding: { id: 'rb-1', owner: 'acme', name: 'platform' },
  verificationsApproved: false,
  machine: { ready: true, harnesses: ['claude'], missing: [] },
  secondMember: true,
  taskRun: false,
  onboardingSeenAt: null,
  oneClickConnect: { github: false, gitlab: false }
}

const seen = { ...open, onboardingSeenAt: '2026-10-26T08:00:00.000Z' }

describe('where sign-in lands', () => {
  test('opens onboarding the first time, then the Inbox', () => {
    expect(signInLanding(open)).toBe('/onboarding')
    expect(signInLanding(seen)).toBe('/inbox')
    expect(signInLanding({ ...seen, taskRun: true })).toBe('/inbox')
  })

  test('offers "Set up Kitman" at the first open step only while a step is open', () => {
    expect(setUpOffer(seen)).toEqual({ label: 'Set up Kitman', to: '/onboarding' })
    expect(setUpOffer({ ...seen, forgeConnected: false })).toEqual({ label: 'Set up Kitman', to: '/onboarding' })
    expect(setUpOffer({ ...seen, taskRun: true })).toBeUndefined()
  })
})
