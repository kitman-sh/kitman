import type { WorkspaceSetup } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { onboardingView } from './setup-steps'

const fresh: WorkspaceSetup = {
  forgeConnected: false,
  firstRepoBinding: null,
  verificationsApproved: false,
  machine: { ready: false, harnesses: [], missing: [] },
  secondMember: false,
  taskRun: false,
  onboardingSeenAt: null,
  oneClickConnect: { github: false, gitlab: false }
}

const repository = { id: 'rb-1', teamId: 'p-1', owner: 'acme', name: 'platform' }

const connected: WorkspaceSetup = { ...fresh, forgeConnected: true, firstRepoBinding: repository }

const ready: WorkspaceSetup = { ...connected, machine: { ready: true, harnesses: ['claude'], missing: [] } }

const done: WorkspaceSetup = { ...ready, secondMember: true, taskRun: true }

const doneSteps = (setup: WorkspaceSetup) =>
  onboardingView(setup)
    .steps.filter(step => step.done)
    .map(step => step.id)

describe('onboarding steps', () => {
  test('lists the five steps in order', () => {
    expect(onboardingView(fresh).steps.map(step => [step.id, step.label])).toEqual([
      ['connect', 'Connect a forge'],
      ['repositories', 'Choose repositories'],
      ['machine', 'Pair your machine'],
      ['invite', 'Invite your team'],
      ['handOff', 'Hand off your first Task']
    ])
  })

  test('marks each step done from what exists, whatever finished it', () => {
    expect(doneSteps(fresh)).toEqual([])
    expect(doneSteps({ ...fresh, forgeConnected: true })).toEqual(['connect'])
    expect(doneSteps({ ...fresh, firstRepoBinding: repository })).toEqual(['repositories'])
    expect(doneSteps({ ...fresh, machine: { ready: true, harnesses: [], missing: [] } })).toEqual(['machine'])
    expect(doneSteps({ ...fresh, secondMember: true })).toEqual(['invite'])
    expect(doneSteps({ ...fresh, taskRun: true })).toEqual(['handOff'])
  })

  test('opens at the first step that is not done', () => {
    expect(onboardingView(fresh).step).toBe('connect')
    expect(onboardingView(connected).step).toBe('machine')
    expect(onboardingView({ ...ready, taskRun: true }).step).toBe('invite')
  })

  test('opens an invited member of a set-up Workspace at "Pair your machine", then the first Task', () => {
    const invited: WorkspaceSetup = { ...connected, secondMember: true }

    expect(onboardingView(invited).step).toBe('machine')
    expect(onboardingView(invited).next).toBe('handOff')
    expect(onboardingView({ ...invited, machine: ready.machine }).step).toBe('handOff')
  })

  test('opens at any step asked for, done or not', () => {
    expect(onboardingView(connected, 'connect').step).toBe('connect')
    expect(onboardingView(fresh, 'handOff').step).toBe('handOff')
    expect(onboardingView(fresh, 'nonsense').step).toBe('connect')
  })

  test('skipping moves to the next step and leaves the skipped one open', () => {
    const skipped = onboardingView(fresh, onboardingView(fresh).next)

    expect(skipped.step).toBe('repositories')
    expect(skipped.steps[0]).toMatchObject({ id: 'connect', done: false, skipped: true })
    expect(onboardingView(fresh).step).toBe('connect')
    expect(onboardingView(fresh, 'handOff').next).toBeUndefined()
    expect(onboardingView(fresh, 'handOff').previous).toBe('invite')
    expect(onboardingView(fresh).previous).toBeUndefined()
  })

  test('is complete once every step is done, and open while any is not', () => {
    expect(onboardingView(done).complete).toBe(true)
    expect(onboardingView({ ...done, secondMember: false }).complete).toBe(false)
  })
})
