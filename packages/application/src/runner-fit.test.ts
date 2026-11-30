import type { RunnerCapabilities } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import { claimantsOf, servesRun, unrunnable, verificationNeed, type OnlineRunner, type Reach } from './runner-fit'

const capabilities = (more: Partial<RunnerCapabilities> = {}): RunnerCapabilities => ({
  harnesses: ['pi'],
  configWriters: [],
  sandboxBackends: ['host'],
  deliveryTools: [],
  bun: { available: true },
  secretProviderTypes: [],
  ...more
})

const personalReach: Reach = { teams: 'every', teamless: 'own', ownRunsOnly: false }

const personal = (owner: string, more: Partial<RunnerCapabilities> = {}): OnlineRunner => ({
  id: `${owner}-laptop`,
  workspaceId: 'home',
  name: `${owner}-laptop`,
  version: '0.10.93',
  personalOwnerUserId: owner,
  capabilities: capabilities(more),
  reach: personalReach,
  takesWork: true
})

const teamless = { teamId: null, requestedByUserId: 'ada', heldFor: null }

const codexStep = { kind: 'agent_step', harnesses: ['codex'], sandbox: null } as const

describe('which online Runner reaches work in no Team', () => {
  test("another user's personal Runner neither hides the wait nor is named as its reason", () => {
    const bob = personal('bob', { harnesses: ['codex'] })

    expect(unrunnable([bob], teamless, codexStep)).toBeUndefined()

    expect(unrunnable([bob, personal('ada')], teamless, codexStep)?.why).toBe(
      'Runner "ada-laptop" has none of its Harnesses (codex)'
    )
  })

  test('a personal Runner serves a Run in no Team only for its owner, as the claim offers it', () => {
    expect(servesRun([personal('bob')], { teamId: undefined, requestedByUserId: 'ada' })).toBe(false)
    expect(servesRun([personal('ada')], { teamId: undefined, requestedByUserId: 'ada' })).toBe(true)
    expect(servesRun([personal('bob')], { teamId: 'team-1', requestedByUserId: 'ada' })).toBe(true)
  })

  test('an attached Runner reaches only its owner’s Runs, in Teams its owner reads', () => {
    const attached: OnlineRunner = {
      ...personal('bob'),
      reach: { teams: new Set(['team-1']), teamless: 'own', ownRunsOnly: true }
    }

    expect(servesRun([attached], { teamId: 'team-1', requestedByUserId: 'ada' })).toBe(false)
    expect(servesRun([attached], { teamId: 'team-1', requestedByUserId: 'bob' })).toBe(true)
    expect(servesRun([attached], { teamId: 'team-2', requestedByUserId: 'bob' })).toBe(false)
  })
})

describe('which online Runner claims an agent Step', () => {
  const step = { ...codexStep, harnesses: ['pi'] }
  const work = { ...teamless, heldIn: null }
  const ada = personal('ada')

  test('one that reaches it, can run it and takes work', () => {
    const draining = { ...ada, takesWork: false }

    expect(claimantsOf([ada, draining, personal('bob')], work, step)).toEqual([ada])
    expect(claimantsOf([ada], work, codexStep)).toEqual([])
  })

  test('a dev version’s only in the Workspace it was deployed to, though its author attached the Runner elsewhere', () => {
    const attached = { ...ada, reach: { ...personalReach, teams: new Set(['team-1']), ownRunsOnly: true } }
    const dev = { ...work, heldFor: 'ada' }

    expect(claimantsOf([attached], { ...dev, heldIn: 'elsewhere' }, step)).toEqual([])
    expect(claimantsOf([ada], { ...dev, heldIn: 'home' }, step)).toEqual([ada])
    expect(claimantsOf([attached], work, step)).toEqual([attached])
  })
})

describe('why no online Runner can run a Work Unit', () => {
  const verification = {
    deploy: true,
    deployScriptFound: true,
    measure: false,
    resolve: false,
    versions: false,
    compare: false,
    command: false,
    requestedByUserId: null
  }

  test('a found deploy script of a Run with no requester waits for a Runner no one can bring online', () => {
    expect(unrunnable([personal('ada', { deploy: true })], teamless, verificationNeed(verification))?.why).toBe(
      "only its requester's personal Runner runs its .kitman/deploy, and its Run has no requester"
    )
  })

  test('a shared Runner without docker cannot run an open Loop, where a personal Runner can', () => {
    const shared: OnlineRunner = {
      id: 'ci',
      workspaceId: 'home',
      name: 'ci',
      capabilities: capabilities(),
      reach: { teams: 'every', teamless: 'any', ownRunsOnly: false },
      takesWork: true
    }

    const open = { kind: 'orchestration', openNetwork: true } as const
    const inTeam = { ...teamless, teamId: 'team-1' }

    expect(unrunnable([shared], inTeam, open)?.why).toBe('Runner "ci" has no docker sandbox')
    expect(unrunnable([shared, personal('bob')], inTeam, open)).toBeUndefined()
  })

  test('a Runner that takes no agent Steps says so', () => {
    const shared: OnlineRunner = {
      id: 'ci',
      workspaceId: 'home',
      name: 'ci',
      capabilities: capabilities({
        runs: {
          supported: true,
          stepKinds: [],
          sandboxBackends: [],
          providerActions: { comment: 'disabled', requestChanges: 'disabled', approve: 'disabled', merge: 'disabled' }
        }
      }),
      reach: { teams: 'every', teamless: 'any', ownRunsOnly: false },
      takesWork: true
    }

    expect(unrunnable([shared], { ...teamless, teamId: 'team-1' }, { ...codexStep, harnesses: ['pi'] })?.why).toBe(
      'Runner "ci" takes no agent Steps'
    )
  })
})
