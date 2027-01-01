import {
  claimCapabilities,
  type AgentChoice,
  type HarnessProviders,
  type HarnessWayIn,
  type RunnerCapabilities,
  type StepNeeds
} from '@kitman/core'
import { describe, expect, test } from 'vitest'
import {
  ableRunners,
  agentStepCapabilities,
  agentStepRunSandbox,
  captureNeed,
  claimantsOf,
  drainingForUpdate,
  pausedForDiskLow,
  drainWaits,
  heldBackByHostPressure,
  servesRun,
  takesBesideSlots,
  takesNeed,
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
  takesCompute: true,
  takesNamedDeploys: true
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

describe('a Harness its Runner signs in to in vm only with a subscription', () => {
  const inVm = (
    owner: string,
    waysIn: readonly HarnessWayIn[],
    recorded: readonly string[] = ['claude']
  ): OnlineRunner => {
    const runner = personal(owner, { harnesses: ['claude'] })

    return {
      ...runner,
      capabilities: { ...runner.capabilities, vmLogins: { waysIn: { claude: waysIn }, ownerUserId: owner, recorded } }
    }
  }

  const step = {
    kind: 'agent_step',
    choices: [{ harness: 'claude' }],
    sandbox: null,
    login: { requestedByUserId: 'ada', secrets: [] }
  } as const

  const adasRun = { teamId: 'team-1', requestedByUserId: 'ada', heldFor: null }

  test('is named as the reason when only the subscription stands in the way of another person’s Run', () => {
    expect(unrunnable([inVm('bob', ['subscription'])], adasRun, step)).toMatchObject({
      why: 'Runner "bob-laptop" signs in to claude in vm only with a subscription, which serves only Runs its owner requested',
      lacking: [{ lack: { kind: 'harness', harnesses: [], subscriptions: ['claude'] } }]
    })
  })

  test('takes its owner’s own Run, and with a key everyone’s', () => {
    expect(unrunnable([inVm('ada', ['subscription'])], adasRun, step)).toBeUndefined()
    expect(unrunnable([inVm('bob', ['api_key', 'subscription'])], adasRun, step)).toBeUndefined()
  })

  test('is refused to a Run without a requester, and to its owner while Kitman has no record of the login', () => {
    const nobodys = { ...step, login: { requestedByUserId: null, secrets: [] } }

    expect(
      unrunnable([inVm('ada', ['subscription'])], { ...adasRun, requestedByUserId: null }, nobodys)?.why
    ).toContain('only with a subscription')
    expect(unrunnable([inVm('ada', ['subscription'], [])], adasRun, step)?.why).toContain('only with a subscription')
  })

  test('is no reason for a Step that never signs in with its Runner’s logins', () => {
    const { login: _, ...elsewhere } = step

    expect(unrunnable([inVm('bob', ['subscription'])], adasRun, elsewhere)).toBeUndefined()
  })
})

describe('a Step that subscription logins are blocked for', () => {
  const signedIn = (owner: string, waysIn: readonly HarnessWayIn[]): OnlineRunner => {
    const runner = personal(owner, { harnesses: ['claude'] })

    return {
      ...runner,
      capabilities: {
        ...runner.capabilities,
        vmLogins: { waysIn: { claude: waysIn }, ownerUserId: owner, recorded: ['claude'] }
      }
    }
  }

  const blocked = (choice: AgentChoice, more: Partial<NonNullable<StepNeeds['keyOnly']>> = {}) =>
    ({
      kind: 'agent_step',
      choices: [choice],
      sandbox: null,
      keyOnly: { level: 'workspace', secrets: [], inDocker: false, ...more }
    }) as const

  const claude = { harness: 'claude' }
  const adasRun = { teamId: 'team-1', requestedByUserId: 'ada', heldFor: null }

  test('names the policy and its level for its owner’s own Run in vm too, and none once a Runner has a key', () => {
    expect(unrunnable([signedIn('ada', ['subscription'])], adasRun, blocked(claude))?.why).toBe(
      'Runner "ada-laptop" has no API key for claude while the Workspace blocks subscription logins (policy "subscriptions")'
    )
    expect(
      unrunnable([signedIn('ada', ['subscription'])], adasRun, blocked(claude, { level: 'repository' }))?.why
    ).toContain('while the repository blocks subscription logins')
    expect(unrunnable([signedIn('ada', ['api_key', 'subscription'])], adasRun, blocked(claude))).toBeUndefined()
  })

  test('goes by the keys a Runner reports where its agents run outside vm, and takes one that reports none to have none', () => {
    const onHost = (harnessKeys?: HarnessProviders) =>
      personal('ada', { harnesses: ['claude'], ...(harnessKeys === undefined ? undefined : { harnessKeys }) })

    expect(unrunnable([onHost()], adasRun, blocked(claude))?.why).toContain('has no API key for claude')
    expect(unrunnable([onHost({ codex: [] })], adasRun, blocked(claude))?.why).toContain('has no API key for claude')
    expect(unrunnable([onHost({ claude: [] })], adasRun, blocked(claude))).toBeUndefined()
  })

  test('asks for a key of the provider its model names, where the keys are one provider’s each', () => {
    const pi = personal('ada', { harnesses: ['pi'], harnessKeys: { pi: ['anthropic'] } })
    const onPi = (model: string) => blocked({ harness: 'pi', model })

    expect(unrunnable([pi], adasRun, onPi('anthropic/claude-opus-5-6'))).toBeUndefined()
    expect(unrunnable([pi], adasRun, onPi('openai-codex/gpt-6'))?.why).toContain('no API key for openai-codex on pi')
  })

  test('needs nothing of its Runner for a Harness its own Secrets sign in', () => {
    const runner = signedIn('ada', ['subscription'])

    expect(unrunnable([runner], adasRun, blocked(claude, { secrets: ['ANTHROPIC_API_KEY'] }))).toBeUndefined()
    expect(unrunnable([runner], adasRun, blocked(claude, { secrets: ['OTHER_TOKEN'] }))).toBeDefined()
  })

  test('takes a Secret of Pi’s for its own provider alone, beside the Runner’s keys', () => {
    const pi = personal('ada', { harnesses: ['pi'], harnessKeys: { pi: ['anthropic'] } })

    const onPi = (model: string) =>
      unrunnable([pi], adasRun, blocked({ harness: 'pi', model }, { secrets: ['OPENAI_API_KEY'] }))

    expect(onPi('openai/gpt-6')).toBeUndefined()
    expect(onPi('anthropic/claude-opus-5-6')).toBeUndefined()
    expect(onPi('google/gemini-4')?.why).toContain('no API key for google on pi')
  })

  test('needs a key of its own in docker, whatever keys its Runner has', () => {
    const keyed = signedIn('ada', ['api_key'])

    const inDocker = (harness: string, ...secrets: readonly string[]) =>
      unrunnable(
        [{ ...keyed, capabilities: { ...keyed.capabilities, harnesses: [harness], harnessKeys: { [harness]: [] } } }],
        adasRun,
        blocked({ harness }, { inDocker: true, secrets })
      )?.why

    expect(inDocker('claude')).toContain('no API key for claude while the Workspace blocks subscription logins')
    expect(inDocker('claude', 'CLAUDE_CODE_OAUTH_TOKEN')).toContain('no API key for claude')
    expect(inDocker('claude', 'ANTHROPIC_API_KEY')).toBeUndefined()
    expect(inDocker('codex')).toContain('no API key for codex')
    expect(inDocker('codex', 'OPENAI_API_KEY')).toBeUndefined()
  })

  test('goes by the keys outside vm for a macOS project, which runs in srt', () => {
    const mac = signedIn('ada', ['api_key'])
    const withPlatform = { ...mac, capabilities: { ...mac.capabilities, projectPlatforms: ['macos' as const] } }
    const step = { ...blocked(claude), projectPlatform: 'macos' } as const

    expect(unrunnable([withPlatform], adasRun, step)?.why).toContain('has no API key for claude')
    expect(
      unrunnable(
        [{ ...withPlatform, capabilities: { ...withPlatform.capabilities, harnessKeys: { claude: [] } } }],
        adasRun,
        step
      )
    ).toBeUndefined()
  })
})

describe('the platform a project needs', () => {
  const inTeam = { ...teamless, teamId: 'team-1' }
  const macosStep = { ...codexStep, choices: [{ harness: 'pi' }], projectPlatform: 'macos' } as const
  const linux = personal('ada', { projectPlatforms: ['linux'] })
  const mac = personal('bob', { projectPlatforms: ['macos', 'linux'] })

  test('is named as why none fits when only Linux Runners are online for a macOS project', () => {
    expect(unrunnable([linux, personal('eve')], inTeam, macosStep)?.why).toBe(
      'Runner "ada-laptop" runs no macOS projects; Runner "eve-laptop" runs no macOS projects'
    )
    expect(unrunnable([linux, mac], inTeam, macosStep)).toBeUndefined()
  })

  test('leaves out a Linux project only where a Runner reports platforms without it', () => {
    const step = { ...macosStep, projectPlatform: 'linux' } as const

    expect(unrunnable([personal('ada')], inTeam, step)).toBeUndefined()
    expect(unrunnable([personal('ada', { projectPlatforms: ['macos'] })], inTeam, step)?.why).toBe(
      'Runner "ada-laptop" runs no Linux projects'
    )
  })

  test('leaves a Harness that cannot run in srt out of a macOS project, which always runs there', () => {
    const codexMac = personal('bob', { harnesses: ['codex'], projectPlatforms: ['macos', 'linux'] })

    expect(unrunnable([codexMac], inTeam, { ...codexStep, projectPlatform: 'macos' })?.why).toBe(
      'Runner "bob-laptop" has none of its Harnesses (codex)'
    )
    expect(unrunnable([codexMac], inTeam, { ...codexStep, projectPlatform: 'linux' })).toBeUndefined()
  })

  test('leaves out a Harness the Mac reports does not start in srt', () => {
    const failing = personal('bob', { projectPlatforms: ['macos', 'linux'], harnessesInSrt: [] })

    expect(unrunnable([failing], inTeam, macosStep)?.why).toBe('Runner "bob-laptop" has none of its Harnesses (pi)')
    expect(unrunnable([failing], inTeam, { ...macosStep, projectPlatform: 'linux' })).toBeUndefined()
  })

  test('puts srt before an Agent that requires docker for a macOS project, and no other', () => {
    const docker = { ...macosStep, sandbox: 'docker' } as const

    expect(unrunnable([mac], inTeam, docker)).toBeUndefined()
    expect(unrunnable([mac], inTeam, { ...docker, projectPlatform: 'linux' })?.why).toContain('docker')
  })
})

describe('why no online Runner can run a Work Unit', () => {
  const verification = {
    deploy: true,
    deployCommand: false,
    deployScriptFound: true,
    measure: false,
    resolve: false,
    versions: false,
    compare: false,
    profileChange: false,
    releaseBuild: false,
    command: false,
    profile: false,
    heldWork: false,
    profileOnly: false,
    surfaces: false,
    resourceClass: 'compute' as const,
    requestedByUserId: null,
    verificationPlatform: null,
    buildPlatform: null,
    emulatesBuild: false,
    runSandbox: null,
    namedDeploy: null,
    outOfMemory: null
  }

  test('an agent Step that ran out of memory lacks memory only on a Runner that would launch it in an Environment', () => {
    const ranOut = {
      kind: 'agent_step',
      choices: [{ harness: 'claude' }, { harness: 'antigravity' }],
      sandbox: null,
      environment: 'agents',
      ranOutAtMib: 8192
    } as const

    const inVm = {
      ...personal('ada', { harnesses: ['claude'], environmentMemoryMib: 8192 }),
      inEnvironments: ['agents']
    } as const

    const onAntigravity = {
      ...personal('ada', { harnesses: ['antigravity'], environmentMemoryMib: 8192 }),
      inEnvironments: ['agents']
    } as const

    expect(unrunnable([inVm], teamless, ranOut)?.why).toContain('no more than the 8 GiB of memory it ran out of')
    expect(unrunnable([onAntigravity], teamless, ranOut)).toBeUndefined()
  })

  test('a build for one platform waits for a Runner whose Docker builds on its architecture, which it names', () => {
    const build = { ...verification, deploy: false, deployScriptFound: false, command: true }
    const arm64 = verificationNeed({ ...build, buildPlatform: 'linux/arm64' })
    const emulated = verificationNeed({ ...build, buildPlatform: 'linux/arm64', emulatesBuild: true })
    const amd64 = verificationNeed({ ...build, buildPlatform: 'linux/amd64', emulatesBuild: true })

    const reporting = (dockerBuild?: RunnerCapabilities['dockerBuild']) =>
      personal('ada', { command: true, profile: true, ...(dockerBuild === undefined ? undefined : { dockerBuild }) })

    const none = reporting()
    const onAmd64 = reporting({ architecture: 'amd64' })
    const onArm64 = reporting({ architecture: 'arm64' })
    const inTeam = { ...teamless, teamId: 'team-1' }
    const why = (runner: typeof none, need: typeof arm64) => unrunnable([runner], inTeam, need)?.why

    expect(why(onAmd64, arm64)).toBe('Runner "ada-laptop" does not build Docker images on arm64')
    expect(why(none, arm64)).toBe('Runner "ada-laptop" does not build Docker images on arm64')
    expect(why(onArm64, arm64)).toBeUndefined()
    expect(unrunnable([onAmd64, onArm64], inTeam, arm64)).toBeUndefined()

    expect(why(none, emulated)).toBe('Runner "ada-laptop" does not build Docker images on arm64 or amd64')
    expect(why(onAmd64, emulated)).toBeUndefined()

    // Emulating amd64 on arm64 was never tried.
    expect(why(onArm64, amd64)).toBe('Runner "ada-laptop" does not build Docker images on amd64')
    expect(why(onAmd64, amd64)).toBeUndefined()

    expect(why(none, verificationNeed(build))).toBeUndefined()
  })

  test('a command, or a verify Kitman selects checks for, waits for a Runner that reads the Repository Profile', () => {
    const command = verificationNeed({ ...verification, deploy: false, deployScriptFound: false, command: true })
    const verify = verificationNeed({ ...verification, deploy: false, deployScriptFound: false, profile: true })
    const older = personal('ada', { command: true })
    const current = personal('ada', { command: true, profile: true })

    const inTeam = { ...teamless, teamId: 'team-1' }

    expect(unrunnable([older], inTeam, command)?.why).toContain('does not run work that reads kitman.config.ts')
    expect(unrunnable([older], inTeam, verify)?.why).toContain('does not run work that reads kitman.config.ts')
    expect(unrunnable([current], inTeam, command)).toBeUndefined()
    expect(unrunnable([current], inTeam, verify)).toBeUndefined()
  })

  test('work with Surfaces waits for a Runner that brings them up', () => {
    const read = verificationNeed({ ...verification, deploy: false, deployScriptFound: false, surfaces: true })

    const look = {
      kind: 'agent_step',
      choices: [{ harness: 'claude' }],
      sandbox: null,
      capabilities: ['surfaces']
    } as const

    const inTeam = { ...teamless, teamId: 'team-1' }

    for (const need of [read, look]) {
      expect(unrunnable([personal('ada', {})], inTeam, need)?.why).toContain('does not run Surfaces')
      expect(unrunnable([personal('ada', { surfaces: true, harnesses: ['claude'] })], inTeam, need)).toBeUndefined()
    }
  })

  test("a capture waits for a personal Runner that runs a branch's code on its host", () => {
    const inTeam = { ...teamless, teamId: 'team-1' }
    const host = personal('ada', { surfaces: true, capture: true })
    const { personalOwnerUserId: _owner, ...shared } = host
    const whyNot = (runner: OnlineRunner) => unrunnable([runner], inTeam, captureNeed)?.why

    expect(whyNot(host)).toBeUndefined()
    expect(whyNot(personal('ada'))).toContain('does not run Surfaces')
    expect(whyNot(personal('ada', { surfaces: true }))).toBe('Runner "ada-laptop" does not run Steps on its host')
    expect(whyNot(shared)).toBe('Runner "ada-laptop" does not run Steps on its host')
  })

  test('a verification that only reads the Repository Profile needs no Environment, as one that runs checks does', () => {
    const verify = { ...verification, deploy: false, deployScriptFound: false, profile: true }

    expect(verificationNeed(verify)).toMatchObject({ environment: 'checks' })
    expect(verificationNeed({ ...verify, profileOnly: true })).not.toHaveProperty('environment')
    expect(verificationNeed({ ...verify, profileOnly: true }).capabilities).toEqual(['profile'])
  })

  test.each(['deploy', 'measure', 'command'] as const)(
    'a %s waits for a Runner that also reads the Repository Profile',
    capability => {
      const need = verificationNeed({ ...verification, deploy: false, deployScriptFound: false, [capability]: true })
      const inTeam = { ...teamless, teamId: 'team-1' }

      const lackOf = (more: Partial<RunnerCapabilities>) =>
        unrunnable([personal('ada', more)], inTeam, need)?.lacking.map(({ lack }) => lack)

      expect(lackOf({ profile: true })).toEqual([{ kind: 'capability', capability }])
      expect(lackOf({ [capability]: true })).toEqual([{ kind: 'capability', capability: 'profile' }])
      expect(lackOf({ [capability]: true, profile: true })).toBeUndefined()
    }
  )

  test('a release build read waits for a Runner that reads them, named as such, and needs no Environment', () => {
    const read = verificationNeed({ ...verification, deploy: false, deployScriptFound: false, releaseBuild: true })
    const inTeam = { ...teamless, teamId: 'team-1' }
    const older = personal('ada', { resolve: true, resolveBesideSlots: true })
    const current = personal('ada', { resolve: true, resolveBesideSlots: true, releaseBuild: true })

    expect(read).not.toHaveProperty('environment')
    expect(unrunnable([older], inTeam, read)?.why).toContain('does not run release build reads')
    expect(unrunnable([current], inTeam, read)).toBeUndefined()
  })

  test('a finished command waits for a Runner that pushes held work, which needs no Environment', () => {
    const command = { ...verification, deploy: false, deployScriptFound: false, command: true }
    const need = verificationNeed({ ...command, heldWork: true })
    const inTeam = { ...teamless, teamId: 'team-1' }
    const able = { command: true, profile: true }

    expect(unrunnable([personal('ada', able)], inTeam, need)?.lacking.map(({ lack }) => lack)).toEqual([
      { kind: 'capability', capability: 'finishedWork' }
    ])
    expect(unrunnable([personal('ada', { ...able, finishedWork: true })], inTeam, need)).toBeUndefined()
    expect(verificationNeed(command)).toHaveProperty('environment', 'checks')
    expect(need).not.toHaveProperty('environment')
  })

  test.each(['deploy', 'measure', 'command'] as const)(
    'an exclusive %s waits for a Runner that runs it alone',
    kind => {
      const need = verificationNeed({
        ...verification,
        deploy: false,
        deployScriptFound: false,
        [kind]: true,
        resourceClass: 'exclusive'
      })

      expect(
        unrunnable([personal('ada', { [kind]: true, profile: true })], { ...teamless, teamId: 'team-1' }, need)?.why
      ).toContain('does not run isolated checks')
    }
  )

  test('an agent Step in a repository waits for a Runner that reads the Repository Profile', () => {
    const need = (inRepository: boolean) => ({
      ...codexStep,
      capabilities: agentStepCapabilities({
        appliesChange: false,
        finishedWork: false,
        usesSurfaces: false,
        inRepository
      })
    })

    const older = personal('ada', { harnesses: ['codex'] })

    expect(unrunnable([older], teamless, need(true))?.why).toContain('does not run work that reads kitman.config.ts')
    expect(unrunnable([older], teamless, need(false))).toBeUndefined()
    expect(unrunnable([personal('ada', { harnesses: ['codex'], profile: true })], teamless, need(true))).toBeUndefined()
  })

  test('an exclusive verify waits for a Runner that runs it alone', () => {
    const exclusive = verificationNeed({
      ...verification,
      deploy: false,
      deployScriptFound: false,
      profile: true,
      resourceClass: 'exclusive'
    })

    const inTeam = { ...teamless, teamId: 'team-1' }

    expect(unrunnable([personal('ada', { profile: true })], inTeam, exclusive)?.why).toContain(
      'does not run isolated checks'
    )
    expect(unrunnable([personal('ada', { isolate: true })], inTeam, exclusive)?.why).toContain(
      'does not run work that reads kitman.config.ts'
    )
    expect(unrunnable([personal('ada', { profile: true, isolate: true })], inTeam, exclusive)).toBeUndefined()
  })

  test('a found deploy script of a Run with no requester waits for a Runner no one can bring online', () => {
    expect(unrunnable([personal('ada', { deploy: true })], teamless, verificationNeed(verification))?.why).toBe(
      "only its requester's personal Runner runs its repository's deploy command, and its Run has no requester"
    )
  })

  test('a deploy to a target that names Runners waits for one of those, whichever Teams they serve', () => {
    const named = verificationNeed({
      ...verification,
      namedDeploy: { target: 'fleet', runners: [{ id: 'bob-laptop', name: 'bob-laptop', serves: true }] }
    })

    const able = { deploy: true, deployBesideSlots: true, deployFromRelease: true, deploySecrets: true, profile: true }

    expect(unrunnable([personal('ada', able)], teamless, named)?.why).toBe(
      'only the Runners Deploy Target "fleet" names deploy to it, and none is online: "bob-laptop"'
    )
    expect(unrunnable([personal('bob', able)], teamless, named)).toBeUndefined()
    expect(unrunnable([personal('bob', { deploy: true, profile: true })], teamless, named)?.why).toContain(
      'Runner "bob-laptop"'
    )
    expect(unrunnable([personal('bob', { ...able, deployFromRelease: false })], teamless, named)?.why).toContain(
      'does not run deploys from a released tag'
    )
    expect(unrunnable([personal('bob', { ...able, deploySecrets: false })], teamless, named)?.why).toContain(
      'does not run deploys with the Secrets of their target'
    )
  })

  test('a Runner with the role `deploy` runs nothing but deploys, so other work never waits for it', () => {
    const machine: OnlineRunner = { ...personal('ada', { profile: true, command: true }), role: 'deploy' }
    const command = verificationNeed({ ...verification, deploy: false, deployScriptFound: false, command: true })

    expect(servesRun([machine], teamless)).toBe(false)
    expect(ableRunners([machine], { ...teamless, heldIn: null }, command)).toEqual([])
  })

  test('a shared Runner without docker cannot run an open Loop, where a personal Runner can', () => {
    const shared: OnlineRunner = {
      id: 'ci',
      workspaceId: 'home',
      name: 'ci',
      capabilities: capabilities(),
      reach: { teams: 'every', teamless: 'any', ownRunsOnly: false },
      takesWork: true,
      takesCompute: true,
      takesNamedDeploys: true
    }

    const open = { kind: 'orchestration', openNetwork: true } as const
    const inTeam = { ...teamless, teamId: 'team-1' }

    expect(unrunnable([shared], inTeam, open)?.why).toBe('Runner "ci" has no docker sandbox')
    expect(unrunnable([shared, personal('bob')], inTeam, open)).toBeUndefined()

    const inDocker = { ...shared, capabilities: capabilities({ sandboxBackends: ['docker'] }) }
    const inVm: OnlineRunner = { ...inDocker, id: 'vm', name: 'vm', inEnvironments: ['programs'] }

    expect(unrunnable([inDocker], inTeam, open)).toBeUndefined()
    expect(unrunnable([inVm], inTeam, open)?.why).toBe(
      'Runner "vm" runs Loop programs in vm, where none opens the network'
    )
    expect(unrunnable([inVm, inDocker], inTeam, open)).toBeUndefined()
    expect(unrunnable([inVm], inTeam, { ...open, openNetwork: false })).toBeUndefined()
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
      takesCompute: true,
      takesNamedDeploys: true
    }

    expect(
      unrunnable([shared], { ...teamless, teamId: 'team-1' }, { ...codexStep, choices: [{ harness: 'pi' }] })?.why
    ).toBe('Runner "ci" takes no agent Steps')
  })
})

describe('why no online Runner can run the work of a Run started in a chosen sandbox', () => {
  const inTeam = { ...teamless, teamId: 'team-1' }
  const step = { ...codexStep, choices: [{ harness: 'claude' }] }

  const started = {
    finishedWork: false,
    onSubscription: false,
    sandbox: null,
    stepPlatform: null,
    runSandbox: 'vm'
  } as const

  const inVm = { ...step, ...agentStepRunSandbox(started) }
  const outsideVm = { ...step, ...agentStepRunSandbox({ ...started, runSandbox: 'current' }) }

  const both = personal('ada', {
    harnesses: ['claude'],
    runSandboxes: { agents: { vm: ['claude'], current: ['claude', 'codex'] }, checks: ['vm', 'current'] }
  })

  const older = personal('bob', { harnesses: ['claude'] })

  test('names one that runs none there, whatever its settings run', () => {
    expect(unrunnable([both], inTeam, inVm)).toBeUndefined()
    expect(unrunnable([both], inTeam, outsideVm)).toBeUndefined()
    expect(unrunnable([{ ...older, inEnvironments: ['agents'] }], inTeam, inVm)?.why).toBe(
      'Runner "bob-laptop" cannot run one Run\'s agents in vm, where the Run was started'
    )
    expect(unrunnable([older], inTeam, outsideVm)?.why).toBe(
      'Runner "bob-laptop" cannot run one Run\'s agents outside vm, where the Run was started'
    )
  })

  test('names the Harness that does not start there', () => {
    const codex = { ...both, capabilities: { ...both.capabilities, harnesses: ['claude', 'codex'] } }

    expect(unrunnable([codex], inTeam, { ...inVm, choices: [{ harness: 'codex' }] })?.why).toBe(
      'Runner "ada-laptop" starts no agent on codex in vm, where the Run was started'
    )
  })

  test('names the subscription, not the sandbox, where only that stands in the way', () => {
    const login = { requestedByUserId: 'bob', secrets: [] }
    const vmLogins = { waysIn: { claude: ['subscription'] }, ownerUserId: 'ada', recorded: ['claude'] } as const

    for (const logins of [vmLogins, { ...vmLogins, onlyForVmRuns: true } as const]) {
      const adas = { ...both, capabilities: { ...both.capabilities, vmLogins: logins } }

      expect(unrunnable([adas], inTeam, { ...inVm, login })?.why).toBe(
        'Runner "ada-laptop" signs in to claude in vm only with a subscription, which serves only Runs its owner requested'
      )
      expect(unrunnable([adas], inTeam, { ...outsideVm, login })).toBeUndefined()
    }
  })

  test('says why a Step never runs in vm', () => {
    const why = (more: Partial<Parameters<typeof agentStepRunSandbox>[0]>) =>
      unrunnable([both], inTeam, { ...step, ...agentStepRunSandbox({ ...started, ...more }) })?.why

    expect(why({ sandbox: 'docker' })).toContain('its Agent requires docker')
    expect(why({ onSubscription: true })).toContain('it signs in with a Claude subscription')
    expect(why({ stepPlatform: 'macos' })).toContain('its project needs macOS')
    expect(why({ sandbox: 'docker', finishedWork: true })).toBeUndefined()
  })

  test('holds its checks to the same sandbox, and neither a deploy nor a Docker build', () => {
    const checks = {
      deploy: false,
      deployCommand: false,
      deployScriptFound: false,
      measure: false,
      resolve: false,
      versions: false,
      compare: false,
      surfaces: false,
      profileChange: false,
      releaseBuild: false,
      command: false,
      profile: true,
      heldWork: false,
      profileOnly: false,
      resourceClass: 'compute',
      requestedByUserId: null,
      verificationPlatform: null,
      buildPlatform: null,
      emulatesBuild: false,
      runSandbox: 'vm',
      namedDeploy: null,
      outOfMemory: null
    } as const

    const reads = personal('bob', { profile: true, command: true })

    expect(unrunnable([reads], inTeam, verificationNeed(checks))?.why).toBe(
      'Runner "bob-laptop" cannot run one Run\'s checks in vm, where the Run was started'
    )
    expect(
      unrunnable([{ ...both, capabilities: { ...both.capabilities, profile: true } }], inTeam, verificationNeed(checks))
    ).toBeUndefined()
    expect(
      verificationNeed({ ...checks, command: true, deployCommand: true, profile: false }).runSandbox
    ).toBeUndefined()
    expect(verificationNeed({ ...checks, command: true, buildPlatform: 'linux/amd64' }).runSandbox).toBeUndefined()

    const givesGib = (gib: number) => ({
      ...both,
      capabilities: { ...both.capabilities, profile: true, environmentMemoryMib: gib * 1024 }
    })

    const ranOut = verificationNeed({ ...checks, outOfMemory: { memoryMib: 8 * 1024 } })

    expect(unrunnable([givesGib(16)], inTeam, ranOut)).toBeUndefined()
    expect(unrunnable([givesGib(8)], inTeam, ranOut)?.why).toContain('no more than the 8 GiB of memory it ran out of')
  })
})

describe('which work a Runner claims beside its slots', () => {
  const verification = {
    deploy: false,
    deployCommand: false,
    deployScriptFound: false,
    measure: false,
    resolve: false,
    versions: false,
    compare: false,
    profileChange: false,
    releaseBuild: false,
    command: false,
    profile: false,
    heldWork: false,
    profileOnly: false,
    surfaces: false,
    resourceClass: 'compute' as const,
    requestedByUserId: 'ada',
    verificationPlatform: null,
    buildPlatform: null,
    emulatesBuild: false,
    runSandbox: null,
    namedDeploy: null,
    outOfMemory: null
  }

  const script = verificationNeed({ ...verification, deploy: true })
  const command = verificationNeed({ ...verification, command: true, deployCommand: true })
  const current = personal('ada', { deployBesideSlots: true, unnamedDeployBesideSlots: true })

  test('a deploy to a target that names no Runner, by script or by command, on a Runner that says so', () => {
    const older = personal('ada', { deployBesideSlots: true })

    for (const deploy of [script, command]) {
      expect(takesBesideSlots(current, deploy)).toBe(true)
      expect(takesBesideSlots(older, deploy)).toBe(false)
    }
  })

  test('a `releaseBuild` Step, as it does a `resolveRevisions` Step', () => {
    const read = verificationNeed({ ...verification, releaseBuild: true })

    expect(takesBesideSlots(personal('ada', { releaseBuild: true, resolveBesideSlots: true }), read)).toBe(true)
    expect(takesBesideSlots(personal('ada', { releaseBuild: true }), read)).toBe(false)
  })

  test('neither another command nor a check', () => {
    expect(takesBesideSlots(current, verificationNeed({ ...verification, command: true }))).toBe(false)
    expect(takesBesideSlots(current, verificationNeed({ ...verification, profile: true }))).toBe(false)
  })

  test('such a deploy still waits while the Runner takes no work, unlike one to a target that names it', () => {
    const named = verificationNeed({
      ...verification,
      deploy: true,
      namedDeploy: { target: 'production', runners: [{ id: 'ada-laptop', name: 'ada-laptop', serves: true }] }
    })

    const cpuPressure = { ...current, takesCompute: false }
    const memoryPressure = { ...cpuPressure, takesWork: false }

    expect(takesNeed(cpuPressure, script)).toBe(true)
    expect(takesNeed(memoryPressure, script)).toBe(false)
    expect(takesNeed(memoryPressure, named)).toBe(true)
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
  const check = { kind: 'verification', pool: 'compute' } as const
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

  test('a Runner that takes no compute work under CPU pressure holds checks back', () => {
    const degraded = { ...overloaded, takesCompute: false }

    expect(heldBackByHostPressure([degraded], { ...work, teamId: 'team-1' }, check)).toEqual([degraded])
  })

  test('holding back only compute work, it holds back no resolveRevisions Step', () => {
    const resolve = { kind: 'verification', capabilities: ['resolve'] } as const
    const inTeam = { ...work, teamId: 'team-1' }

    const runner = (capabilities: Parameters<typeof personal>[1]) => ({
      ...personal('ada', capabilities),
      hostPressure: cpu,
      takesCompute: false
    })

    const older = runner({ resolve: true })
    const besideSlots = runner({ resolve: true, resolveBesideSlots: true })

    expect(heldBackByHostPressure([besideSlots], inTeam, resolve)).toEqual([])
    expect(heldBackByHostPressure([besideSlots], inTeam, check)).toEqual([besideSlots])
    // Resolving revisions is io work, which pressure that stops only compute work leaves alone.
    expect(heldBackByHostPressure([older], inTeam, resolve)).toEqual([])
  })

  test('draining under pressure it holds back every kind of work', () => {
    expect(heldBackByHostPressure([draining], work, step)).toEqual([draining])
    expect(heldBackByHostPressure([draining], work, { kind: 'orchestration', openNetwork: false })).toEqual([draining])
  })

  test('it holds back no deploy to a target that names it, which an update or a low disk still does', () => {
    const memory = [{ code: 'memory_pressure', reading: '4% RAM free' }] as const

    const deploy = {
      kind: 'verification',
      pool: 'compute',
      named: { target: 'production', runners: [{ id: 'ada-laptop', name: 'ada-laptop', serves: true }] }
    } as const

    const pressured = {
      ...personal('ada', { deployBesideSlots: true, deployUnderMemoryPressure: true }),
      hostPressure: memory,
      takesWork: false,
      takesCompute: false
    }

    expect(takesNeed(pressured, deploy)).toBe(true)
    expect(takesNeed(pressured, check)).toBe(false)
    expect(heldBackByHostPressure([pressured], work, deploy)).toEqual([])

    const diskLow = { ...pressured, takesNamedDeploys: false, diskLow: true }

    expect(takesNeed(diskLow, deploy)).toBe(false)
    expect(heldBackByHostPressure([diskLow], work, deploy)).toEqual([])
    expect(pausedForDiskLow([diskLow], work, deploy)).toEqual([diskLow])
  })

  test('memory pressure alone holds such a deploy back on a Runner that does not claim it then', () => {
    const memory = { code: 'memory_pressure', reading: '4% RAM free' } as const
    const cpu = { code: 'host_overloaded' } as const

    const deploy = {
      kind: 'verification',
      pool: 'compute',
      named: { target: 'production', runners: [{ id: 'ada-laptop', name: 'ada-laptop', serves: true }] }
    } as const

    const older = {
      ...personal('ada', { deployBesideSlots: true }),
      hostPressure: [cpu, memory],
      takesWork: false,
      takesCompute: false,
      takesNamedDeploys: false
    }

    expect(heldBackByHostPressure([older], work, deploy)).toEqual([{ ...older, hostPressure: [memory] }])
    expect(heldBackByHostPressure([{ ...older, hostPressure: [cpu] }], work, deploy)).toEqual([])
    expect(heldBackByHostPressure([{ ...older, takesNamedDeploys: true }], work, deploy)).toEqual([])
  })

  test('short of memory for the first in line it holds back only what it would run in an Environment', () => {
    const memoryShort = [{ code: 'memory_short', reading: '9 GiB needed, 4 GiB free' }] as const
    const short = { ...personal('ada'), hostPressure: memoryShort, inEnvironments: ['checks'] } as const
    const inTeam = { ...work, teamId: 'team-1' }
    const checks = { kind: 'verification', pool: 'compute', environment: 'checks' } as const

    expect(heldBackByHostPressure([short], inTeam, checks)).toEqual([short])
    expect(heldBackByHostPressure([short], inTeam, check)).toEqual([])
    expect(heldBackByHostPressure([short], work, { ...step, environment: 'agents' })).toEqual([])

    const agents = {
      ...short,
      inEnvironments: ['agents'],
      capabilities: capabilities({ harnesses: ['claude', 'antigravity'] })
    } as const

    const agentOn = (...harnesses: readonly string[]) =>
      ({ ...step, environment: 'agents', choices: harnesses.map(harness => ({ harness })) }) as const

    expect(heldBackByHostPressure([agents], work, agentOn('claude', 'antigravity'))).toEqual([agents])
    expect(heldBackByHostPressure([agents], work, agentOn('codex', 'claude'))).toEqual([agents])
    expect(heldBackByHostPressure([agents], work, agentOn('antigravity', 'claude'))).toEqual([])
    expect(heldBackByHostPressure([short, { ...personal('ada'), id: 'ada-desktop' }], inTeam, checks)).toEqual([])
    expect(heldBackByHostPressure([{ ...short, takesCompute: false, takesWork: false }], inTeam, checks)).toEqual([])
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

describe('classifier tool-less runner fit', () => {
  const classifierStep = {
    kind: 'agent_step' as const,
    choices: [{ harness: 'claude', model: 'haiku' }],
    sandbox: null,
    toolless: true,
    toollessMode: true
  }

  const run = { teamId: 'team-1', requestedByUserId: 'ada', heldFor: null }

  test('reports no_toolless_mode when a Runner lacks toollessMode, host-enforcing sandbox, or toolless adapter', () => {
    const legacy = personal('ada', { harnesses: ['claude'], sandboxBackends: ['srt'] })

    const hostOnly = personal('ada', {
      harnesses: ['claude'],
      sandboxBackends: ['host'],
      toollessMode: true,
      toollessHarnesses: ['claude']
    })

    const missingAdapter = personal('ada', {
      harnesses: ['claude', 'codex'],
      sandboxBackends: ['srt'],
      toollessMode: true,
      toollessHarnesses: ['pi']
    })

    const capable = personal('ada', {
      harnesses: ['claude'],
      sandboxBackends: ['srt'],
      toollessMode: true,
      toollessHarnesses: ['claude']
    })

    expect(unrunnable([legacy], run, classifierStep)?.why).toContain('does not support tool-less sandboxed mode')
    expect(unrunnable([hostOnly], run, classifierStep)?.why).toContain('does not support tool-less sandboxed mode')
    expect(unrunnable([missingAdapter], run, classifierStep)?.why).toContain(
      'does not support tool-less sandboxed mode for claude'
    )
    expect(unrunnable([capable], run, classifierStep)).toBeUndefined()
  })

  test('reports mixed harness and no_toolless_mode lacks cleanly', () => {
    const runner = personal('ada', {
      harnesses: ['codex'],
      sandboxBackends: ['srt'],
      toollessMode: true,
      toollessHarnesses: ['claude', 'pi']
    })

    const mixed = {
      ...classifierStep,
      choices: [{ harness: 'codex' }, { harness: 'pi' }]
    }

    const why = unrunnable([runner], run, mixed)?.why

    expect(why).toContain('has none of its Harnesses (pi)')
    expect(why).toContain('does not support tool-less sandboxed mode for codex')
  })
})
