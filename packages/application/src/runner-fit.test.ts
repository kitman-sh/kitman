import { claimCapabilities, type RunnerCapabilities } from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  ableRunners,
  claimantsOf,
  drainingForUpdate,
  pausedForDiskLow,
  drainWaits,
  heldBackByHostPressure,
  servesRun,
  unrunnable,
  verificationNeed,
  type OnlineRunner,
  type Reach
} from './runner-fit'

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
  takesWork: true,
  takesVerifications: true
})

const teamless = { teamId: null, requestedByUserId: 'ada', heldFor: null }

const codexStep = { kind: 'agent_step', choices: [{ harness: 'codex' }], sandbox: null } as const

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
  const step = { ...codexStep, choices: [{ harness: 'pi' }] }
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

  test('a Runner whose harness was opted out via disabledHarnesses is excluded from claiming that harness', () => {
    const reported = capabilities({ harnesses: ['claude', 'antigravity'] })

    const optedOut: OnlineRunner = {
      ...ada,
      capabilities: claimCapabilities(reported, 'antigravity', ['antigravity']),
      disabledHarnesses: ['antigravity'],
      disabledModels: ['claude/haiku']
    }

    expect(optedOut.capabilities.harnesses).toEqual(['claude'])
    expect(optedOut.capabilities.defaultHarness).toBe('claude')
    expect(optedOut.disabledHarnesses).toEqual(['antigravity'])
    expect(optedOut.disabledModels).toEqual(['claude/haiku'])
    expect(
      claimantsOf([optedOut], work, { kind: 'agent_step', choices: [{ harness: 'antigravity' }], sandbox: null })
    ).toEqual([])
    expect(
      claimantsOf([optedOut], work, { kind: 'agent_step', choices: [{ harness: 'claude' }], sandbox: null })
    ).toEqual([optedOut])
    expect(
      unrunnable([optedOut], teamless, { kind: 'agent_step', choices: [{ harness: 'antigravity' }], sandbox: null })
        ?.why
    ).toBe('Runner "ada-laptop" has none of its Harnesses (antigravity)')
  })
})

describe('which online Runner claims an OpenCode Step', () => {
  const google = { harness: 'opencode', model: 'google-ai-plan/gemini-4-neon' }
  const step = { kind: 'agent_step', choices: [google], sandbox: null } as const
  const work = { ...teamless, heldIn: null }

  const withProviders = (...providers: readonly string[]) =>
    personal('ada', { harnesses: ['opencode'], harnessProviders: { opencode: providers } })

  test('only one signed in to the choice’s provider', () => {
    const signedIn = withProviders('google-ai-plan')

    expect(claimantsOf([signedIn, withProviders('opencode-go'), personal('ada')], work, step)).toEqual([signedIn])
    expect(unrunnable([signedIn, withProviders('opencode-go')], teamless, step)).toBeUndefined()
  })

  test('names the provider each Runner lacks, with the Harness when it lacks that too', () => {
    expect(
      unrunnable(
        [withProviders('opencode-go'), personal('ada', { harnesses: ['opencode'] }), personal('ada')],
        teamless,
        {
          ...step,
          choices: [google, { ...google, model: 'google-ai-plan/other' }]
        }
      )?.why
    ).toBe(
      'Runner "ada-laptop" is not signed in to google-ai-plan on opencode; Runner "ada-laptop" is not signed in to google-ai-plan on opencode; Runner "ada-laptop" has none of its Harnesses (opencode) and is not signed in to google-ai-plan on opencode'
    )
  })

  test('says when a model names no provider', () => {
    expect(
      unrunnable([withProviders('opencode-go')], teamless, {
        ...step,
        choices: [{ harness: 'opencode', model: 'deepseek-v4.1-flash' }]
      })?.why
    ).toBe('Runner "ada-laptop" cannot launch deepseek-v4.1-flash, which names no provider')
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
    profile: false,
    isolated: false,
    requestedByUserId: null
  }

  test('a command, or a verify Kitman selects checks for, waits for a Runner that reads the Repository Profile', () => {
    const command = verificationNeed({ ...verification, deploy: false, deployScriptFound: false, command: true })
    const verify = verificationNeed({ ...verification, deploy: false, deployScriptFound: false, profile: true })
    const older = personal('ada', { command: true })
    const current = personal('ada', { command: true, profile: true })

    const inTeam = { ...teamless, teamId: 'team-1' }

    expect(unrunnable([older], inTeam, command)?.why).toContain('does not run checks from kitman.config.ts')
    expect(unrunnable([older], inTeam, verify)?.why).toContain('does not run checks from kitman.config.ts')
    expect(unrunnable([current], inTeam, command)).toBeUndefined()
    expect(unrunnable([current], inTeam, verify)).toBeUndefined()
  })

  test('an isolated verify waits for a Runner that runs it isolated', () => {
    const isolated = verificationNeed({
      ...verification,
      deploy: false,
      deployScriptFound: false,
      profile: true,
      isolated: true
    })

    const inTeam = { ...teamless, teamId: 'team-1' }

    expect(unrunnable([personal('ada', { profile: true })], inTeam, isolated)?.why).toContain(
      'does not run isolated checks'
    )
    expect(unrunnable([personal('ada', { profile: true, isolate: true })], inTeam, isolated)).toBeUndefined()
  })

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
      takesWork: true,
      takesVerifications: true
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
      takesWork: true,
      takesVerifications: true
    }

    expect(
      unrunnable([shared], { ...teamless, teamId: 'team-1' }, { ...codexStep, choices: [{ harness: 'pi' }] })?.why
    ).toBe('Runner "ci" takes no agent Steps')
  })
})

describe('which online Runners hold work back while they drain for an update', () => {
  const step = { ...codexStep, choices: [{ harness: 'pi' }] }
  const work = { ...teamless, heldIn: null }
  const updateDrain = { version: '0.14.2', since: '2026-11-28T15:13:00.000Z', until: '2026-11-28T15:43:00.000Z' }
  const draining = { ...personal('ada'), takesWork: false, updateDrain }

  test('each that could run the work and drains, while none that could run it takes work', () => {
    expect(drainingForUpdate([draining], work, step)).toEqual([draining])
    expect(drainingForUpdate([draining, { ...personal('ada'), id: 'ada-desktop' }], work, step)).toEqual([])
  })

  test('none that could not run the work, or that takes no work for another reason', () => {
    expect(drainingForUpdate([draining], work, codexStep)).toEqual([])
    expect(drainingForUpdate([{ ...personal('ada'), takesWork: false }], work, step)).toEqual([])
    expect(drainingForUpdate([{ ...draining, personalOwnerUserId: 'bob' }], work, step)).toEqual([])
  })
})

describe('which online Runners paused claiming because their disk is low', () => {
  const step = { ...codexStep, choices: [{ harness: 'pi' }] }
  const work = { ...teamless, heldIn: null }
  const paused = { ...personal('ada'), takesWork: false, diskLow: true }

  test('each that could run the work and paused for disk_low, while none that could run it takes work', () => {
    expect(pausedForDiskLow([paused], work, step)).toEqual([paused])
    expect(pausedForDiskLow([paused, { ...personal('ada'), id: 'ada-desktop' }], work, step)).toEqual([])
  })

  test('none that could not run the work, or that takes no work for another reason', () => {
    expect(pausedForDiskLow([paused], work, codexStep)).toEqual([])
    expect(pausedForDiskLow([{ ...personal('ada'), takesWork: false }], work, step)).toEqual([])
    expect(pausedForDiskLow([{ ...paused, personalOwnerUserId: 'bob' }], work, step)).toEqual([])
  })
})

describe('which online Runners hold work back under host pressure', () => {
  const step = { ...codexStep, choices: [{ harness: 'pi' }] }
  const check = { kind: 'verification' } as const
  const work = { ...teamless, heldIn: null }
  const cpu = [{ code: 'host_overloaded', reading: 'other processes use 62% of the host CPU' }] as const
  const overloaded = { ...personal('ada'), hostPressure: cpu }
  const draining = { ...overloaded, takesWork: false }

  test('under CPU contention it holds back no agent Step, check it has room for, or orchestration', () => {
    expect(heldBackByHostPressure([overloaded], work, step)).toEqual([])
    expect(heldBackByHostPressure([overloaded], { ...work, teamId: 'team-1' }, check)).toEqual([])
    expect(heldBackByHostPressure([overloaded], work, { kind: 'orchestration', openNetwork: false })).toEqual([])
  })

  test('with its checks throttled under CPU contention to the ones it runs, it holds back checks', () => {
    const throttledIds = new Set([overloaded.id])

    expect(heldBackByHostPressure([overloaded], { ...work, teamId: 'team-1' }, check, throttledIds)).toEqual([
      overloaded
    ])
    expect(heldBackByHostPressure([personal('ada')], { ...work, teamId: 'team-1' }, check, throttledIds)).toEqual([])
  })

  test('a Runner of an earlier version that takes no checks under CPU pressure holds them back', () => {
    const degraded = { ...overloaded, takesVerifications: false }

    expect(heldBackByHostPressure([degraded], { ...work, teamId: 'team-1' }, check)).toEqual([degraded])
  })

  test('under pressure it holds back no resolveRevisions Step it claims beside its slots', () => {
    const resolve = { kind: 'verification', capability: 'resolve' } as const
    const inTeam = { ...work, teamId: 'team-1' }

    const runner = (capabilities: Parameters<typeof personal>[1]) => ({
      ...personal('ada', capabilities),
      hostPressure: cpu,
      takesVerifications: false
    })

    const older = runner({ resolve: true })
    const besideSlots = runner({ resolve: true, resolveBesideSlots: true })

    expect(heldBackByHostPressure([besideSlots], inTeam, resolve)).toEqual([])
    expect(heldBackByHostPressure([besideSlots], inTeam, check)).toEqual([besideSlots])
    expect(heldBackByHostPressure([older], inTeam, resolve)).toEqual([older])
  })

  test('draining under pressure it holds back every kind of work', () => {
    expect(heldBackByHostPressure([draining], work, step)).toEqual([draining])
    expect(heldBackByHostPressure([draining], work, { kind: 'orchestration', openNetwork: false })).toEqual([draining])
  })

  test('none while another Runner that could run the work takes it, or for one that takes no work for another reason', () => {
    expect(heldBackByHostPressure([draining, { ...personal('ada'), id: 'ada-desktop' }], work, step)).toEqual([])
    expect(heldBackByHostPressure([{ ...personal('ada'), takesWork: false }], work, step)).toEqual([])
  })
})

describe('which online Runners could run a Work Unit, whether or not they take work now', () => {
  const step = { ...codexStep, choices: [{ harness: 'pi' }] }
  const ada = personal('ada')
  const attached = { ...ada, workspaceId: 'elsewhere', reach: { ...personalReach, ownRunsOnly: true } }

  test('a dev version’s only its author’s Runner of the Workspace it was deployed to, as its claim', () => {
    const dev = { ...teamless, heldFor: 'ada', heldIn: 'home' }

    expect(ableRunners([ada, attached], dev, step)).toEqual([ada])
    expect(ableRunners([ada, attached], { ...teamless, heldIn: null }, step)).toEqual([ada, attached])
  })
})

describe('which Runs a draining Runner waits for a reader may name', () => {
  const held = (runId: string, more: { readable?: boolean; workspaceId?: string } = {}) => ({
    runId,
    loopId: 'build',
    workspaceId: more.workspaceId ?? 'space',
    teamId: null,
    privateTeam: false,
    readable: more.readable ?? true
  })

  test('names those the reader may read and `seen` lets through, and counts the rest', () => {
    expect(
      drainWaits(
        [held('run-1'), held('run-2', { readable: false }), held('run-3', { workspaceId: 'other' })],
        run => run.workspaceId === 'space'
      )
    ).toEqual({ waitingFor: [{ runId: 'run-1', loopId: 'build' }], othersWaitingFor: 2 })
    expect(drainWaits([held('run-1')], () => true)).toEqual({ waitingFor: [{ runId: 'run-1', loopId: 'build' }] })
  })
})
