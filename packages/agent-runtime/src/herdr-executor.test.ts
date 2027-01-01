import type { AgentStepWorkUnit } from '@kitman/core'
import { describe, expect, it } from 'vitest'
import { agentStepExecutionLimit, agentStepOutOfTime, agentStepSandboxPolicy, homeDirectories } from './herdr-executor'
import { stepSandboxPolicy } from './agent-step-attempt'
import { harnessAdapter, harnessNetworkHosts } from './harness-adapters'
import { profileNetwork, withHosts } from './repository-profile'

const work: AgentStepWorkUnit = {
  kind: 'agent_step',
  resourceClass: 'io',
  workspaceId: 'workspace-1',
  id: 'attempt-1',
  teamId: 'team-1',
  runId: 'run-1',
  stepKey: 'draft',
  attempt: 1,
  lease: {
    leaseOwnerId: 'runner-1',
    runnerReplicaId: 'replica-1',
    leaseId: 'lease-1',
    attempt: 1,
    fencingToken: '1',
    capacitySlot: 'slot-1',
    leaseExpiresAt: '2999-01-01T00:00:00.000Z',
    lastHeartbeatAt: '2999-01-01T00:00:00.000Z'
  },
  brief: { stepAttemptId: 'attempt-1', harness: 'pi', prompt: 'Draft it', outputSchema: { type: 'object' } },
  stepCredential: 'credential',
  checkout: 'none'
}

describe('agentStepSandboxPolicy', () => {
  it("denies the agent the Runner's Kitman auth store, wherever it is configured", () => {
    expect(
      agentStepSandboxPolicy(
        work,
        'https://kitman.test',
        {
          workRoot: '/runner/.kitman',
          bundleCache: '/opt/kitman/.bundles',
          kitmanConfigDir: '/srv/xdg/kitman',
          authStore: '/srv/xdg/kitman/auth.json'
        },
        'srt'
      ).readDeniedPaths
    ).toEqual(expect.arrayContaining(['~/.config/kitman/auth.json', '/srv/xdg/kitman/auth.json']))
  })

  it('denies the home directory and allows back only toolchains', () => {
    const policy = agentStepSandboxPolicy(
      work,
      'https://kitman.test',
      {
        workRoot: '/runner/.kitman',
        bundleCache: '/opt/kitman/.bundles',
        kitmanConfigDir: '/srv/xdg/kitman',
        authStore: '/srv/xdg/kitman/auth.json',
        toolchain: homeDirectories(['/home/me/.local/bin', '/usr/bin', '/home/me', '/home/meow/bin'], '/home/me')
      },
      'srt'
    )

    expect(policy.readDeniedPaths).toContain('~')
    expect(policy.readAllowedPaths).toEqual(expect.arrayContaining(['~/.bun', '/home/me/.local/bin']))
    expect(policy.readAllowedPaths).not.toContain('/usr/bin')
    expect(policy.readAllowedPaths).not.toContain('/home/me')
    expect(policy.readAllowedPaths).not.toContain('/home/meow/bin')
  })

  it("lets the agent use its own Workspace's package cache, and no other's", () => {
    const policy = agentStepSandboxPolicy(
      work,
      'https://kitman.test',
      {
        workRoot: '/runner/.kitman',
        bundleCache: '/opt/kitman/.bundles',
        kitmanConfigDir: '/srv/xdg/kitman',
        authStore: '/srv/xdg/kitman/auth.json',
        packageCache: '/runner/.kitman/cache'
      },
      'srt'
    )

    const own = '/runner/.kitman/cache/workspace-1'

    expect(policy.readDeniedPaths).toContain('/runner/.kitman')
    expect(policy.readAllowedPaths).toContain(own)
    expect(policy.readAllowedPaths).not.toContain('/runner/.kitman/cache')
    expect(policy.writablePaths).toContain(own)
    expect(policy.writablePaths).not.toContain('/runner/.kitman/cache')
    expect(policy.environment).toMatchObject({
      BUN_INSTALL_CACHE_DIR: `${own}/bun`,
      BUN_OPTIONS: '--backend=copyfile'
    })
  })
})

describe("agentStepSandboxPolicy's network", () => {
  const runner = {
    workRoot: '/runner/.kitman',
    bundleCache: '/opt/kitman/.bundles',
    kitmanConfigDir: '/srv/xdg/kitman',
    authStore: '/srv/xdg/kitman/auth.json'
  }

  it('adds the hosts its Team and RepoBinding allow to the allowlist srt and docker enforce', () => {
    const { network } = agentStepSandboxPolicy(
      { ...work, hosts: ['github.com', '*.rune.dev'] },
      'https://kitman.test',
      runner,
      'srt'
    )

    expect(network === 'open' ? network : network.hosts).toEqual(
      expect.arrayContaining(['kitman.test', 'github.com', '*.rune.dev'])
    )
  })

  it('lets a Claude Code subscription Step in vm reach only api.anthropic.com and platform.claude.com', () => {
    const { network } = agentStepSandboxPolicy(
      {
        ...work,
        brief: { ...work.brief, harness: 'claude' },
        wayIn: 'subscription'
      },
      'https://kitman.test',
      runner,
      'vm'
    )

    const hosts = network === 'open' ? [] : network.hosts

    expect(hosts).toEqual(expect.arrayContaining(['api.anthropic.com', 'platform.claude.com']))
    expect(hosts).not.toContain('claude.ai')
    expect(hosts).not.toContain('console.anthropic.com')
  })

  it("lets each login its Harness carries reach its provider's hosts", () => {
    const { network } = agentStepSandboxPolicy(work, 'https://kitman.test', runner, 'srt')

    expect(network === 'open' ? network : network.hosts).toEqual(
      expect.arrayContaining(['api.anthropic.com', 'chatgpt.com', 'cloudcode-pa.googleapis.com', '*.githubcopilot.com'])
    )
  })

  it("leaves out another Team's hosts, which its Work Unit does not carry", () => {
    const { network } = agentStepSandboxPolicy(work, 'https://kitman.test', runner, 'srt')

    expect(network === 'open' ? network : network.hosts).not.toContain('github.com')
  })

  it('leaves out what the Workspace or Team blocks, and holds an open network to it too', () => {
    const blocked = {
      ...work,
      hosts: ['github.com', '*.rune.dev'],
      blockedHosts: [
        { host: 'evil.rune.dev', level: 'team' },
        { host: 'chatgpt.com', level: 'workspace' }
      ]
    } satisfies AgentStepWorkUnit

    const { blockedHosts, network } = agentStepSandboxPolicy(blocked, 'https://kitman.test', runner, 'srt')

    expect(blockedHosts).toEqual(['evil.rune.dev', 'chatgpt.com'])
    expect(network === 'open' ? network : network.hosts).toEqual(expect.arrayContaining(['github.com', '*.rune.dev']))
    expect(network === 'open' ? network : network.hosts).not.toContain('chatgpt.com')
    expect(agentStepSandboxPolicy({ ...blocked, network: 'open' }, 'https://kitman.test', runner, 'srt')).toMatchObject(
      {
        network: 'open',
        blockedHosts: ['evil.rune.dev', 'chatgpt.com']
      }
    )
  })

  it("leaves out a blocked host the repository's kitman.config.ts names", () => {
    const blocked = {
      ...work,
      blockedHosts: [{ host: '*.leak.example', level: 'workspace' }]
    } satisfies AgentStepWorkUnit

    const { network } = agentStepSandboxPolicy(
      withHosts(blocked, profileNetwork({ network: ['repo.leak.example', 'github.com'] })),
      'https://kitman.test',
      runner,
      'srt'
    )

    expect(network === 'open' ? network : network.hosts).toContain('github.com')
    expect(network === 'open' ? network : network.hosts).not.toContain('repo.leak.example')
  })

  it('stays open only for an Agent that opens it, and stays an allowlist with allowed hosts', () => {
    expect(
      agentStepSandboxPolicy({ ...work, network: 'open', hosts: ['github.com'] }, 'https://kitman.test', runner, 'srt')
        .network
    ).toBe('open')
    expect(
      agentStepSandboxPolicy({ ...work, hosts: ['github.com'] }, 'https://kitman.test', runner, 'srt').network
    ).not.toBe('open')
  })

  it('gives an Agent that opens its network the hosts of an Environment in vm, which has none that is open', () => {
    const open = {
      ...work,
      network: 'open',
      hosts: ['github.example'],
      blockedHosts: [{ host: 'deb.debian.org', level: 'team' }]
    } satisfies AgentStepWorkUnit

    const { network, ...policy } = agentStepSandboxPolicy(open, 'https://kitman.test', runner, 'vm')

    expect(network).toEqual({ hosts: expect.arrayContaining(['kitman.test', 'github.example', 'nodejs.org']) })
    expect(network).not.toEqual({ hosts: expect.arrayContaining(['deb.debian.org']) })
    expect(policy).not.toHaveProperty('runnerHosts')
  })

  it("lets an Environment reach its Agent's hosts, and the private ones of its repository", () => {
    const { network, privateHosts } = agentStepSandboxPolicy(
      { ...work, network: { hosts: ['docs.example'] }, privateHosts: ['db.internal'] },
      'https://kitman.test',
      runner,
      'vm'
    )

    expect(network).toEqual({ hosts: expect.arrayContaining(['docs.example']) })
    expect(privateHosts).toEqual(['kitman.test:443', 'db.internal'])
    expect(
      agentStepSandboxPolicy({ ...work, privateHosts: ['db.internal'] }, 'https://kitman.test', runner, 'srt')
    ).not.toHaveProperty('privateHosts')
  })

  it("leaves an open network Kitman and the Step's git host on the Runner's machine, each on its own port", () => {
    const repoBinding = {
      id: 'repo-1',
      provider: 'gitlab' as const,
      host: 'git.example',
      owner: 'kitman',
      name: 'kitman',
      defaultTargetBranch: 'main'
    }

    const open = { ...work, repoBinding, network: 'open' as const, hosts: ['db.example'] }

    expect(agentStepSandboxPolicy(open, 'http://10.0.0.5:3000', runner, 'srt').runnerHosts).toEqual([
      '10.0.0.5:3000',
      'git.example:443'
    ])
    expect(agentStepSandboxPolicy(work, 'https://kitman.test', runner, 'srt')).not.toHaveProperty('runnerHosts')
  })

  it('fences toolless Steps to no package cache writes and Kitman + provider hosts only', () => {
    const toollessWork: AgentStepWorkUnit = {
      ...work,
      repoBinding: {
        id: 'repo-1',
        provider: 'github',
        host: 'github.com',
        owner: 'acme',
        name: 'app',
        defaultTargetBranch: 'main'
      },
      network: 'open',
      hosts: ['docs.example.com'],
      blockedHosts: [{ host: 'console.anthropic.com', level: 'workspace' }],
      brief: { ...work.brief, harness: 'claude', toolless: true }
    }

    const runnerWithCache = { ...runner, packageCache: '/runner/.kitman/cache' }
    const srtPolicy = agentStepSandboxPolicy(toollessWork, 'https://kitman.test', runnerWithCache, 'srt')

    expect(srtPolicy.writablePaths).toEqual([])
    expect(srtPolicy.readAllowedPaths).not.toContain('/runner/.kitman/cache/workspace-1')
    expect(srtPolicy.environment).toEqual({})
    expect(srtPolicy.network).toEqual({ hosts: ['kitman.test', 'api.anthropic.com', 'claude.ai'] })
    expect(srtPolicy).not.toHaveProperty('runnerHosts')

    const vmPolicy = agentStepSandboxPolicy(
      { ...toollessWork, privateHosts: ['db.internal'] },
      'https://kitman.test',
      runnerWithCache,
      'vm'
    )

    expect(vmPolicy.writablePaths).toEqual([])
    expect(vmPolicy.network).toEqual({ hosts: ['kitman.test', 'api.anthropic.com', 'claude.ai'] })
    expect(vmPolicy.privateHosts).toEqual(['kitman.test:443'])
  })

  it.each(['claude', 'pi'] as const)(
    'computes a fenced classifier sandbox policy for %s with checkout none, no Secrets, no workspace write, and exact provider + Kitman hosts',
    harness => {
      const adapter = harnessAdapter(harness)

      if (adapter === undefined) throw new Error(`missing adapter ${harness}`)

      const classifierWork: AgentStepWorkUnit = {
        ...work,
        checkout: 'none',
        repoBinding: {
          id: 'repo-1',
          provider: 'github',
          host: 'repo-host.example.com',
          owner: 'acme',
          name: 'app',
          defaultTargetBranch: 'main'
        },
        network: 'open',
        hosts: ['team.example.com', 'repo.example.com', 'secret-dest.example.com'],
        brief: {
          ...work.brief,
          harness,
          ...(harness === 'claude' ? { model: 'haiku' } : undefined),
          effort: 'low',
          toolless: true
        }
      }

      const runnerWithCache = { ...runner, packageCache: '/runner/.kitman/cache' }
      const basePolicy = agentStepSandboxPolicy(classifierWork, 'https://api.kitman.test', runnerWithCache, 'srt')

      expect(classifierWork.checkout).toBe('none')
      expect(basePolicy.writablePaths).toEqual([])
      expect(basePolicy.readAllowedPaths).not.toContain('/runner/.kitman/cache/workspace-1')
      expect(basePolicy.readAllowedPaths.some(path => path.includes('repo-1'))).toBe(false)
      expect(basePolicy.environment).toEqual({})
      expect(basePolicy.network).toEqual({
        hosts: ['api.kitman.test', ...harnessNetworkHosts(adapter)]
      })

      for (const excluded of [
        'repo-host.example.com',
        'team.example.com',
        'repo.example.com',
        'secret-dest.example.com'
      ]) {
        expect(basePolicy.network === 'open' ? [] : basePolicy.network.hosts).not.toContain(excluded)
      }

      const effective = stepSandboxPolicy({
        policy: basePolicy,
        adapter,
        workspace: '/tmp/classifier-empty-workspace',
        configDir: '/tmp/kitman-harness-classifier',
        environment: { KITMAN_STEP_CREDENTIAL: 'ksa1.cred', KITMAN_STEP_TOOLS: 'output' },
        toolless: true
      })

      expect(effective.writablePaths).toEqual(['/tmp/kitman-harness-classifier'])
      expect(effective.writablePaths).not.toContain('/tmp/classifier-empty-workspace')
      expect(effective.readAllowedPaths).not.toContain('/tmp/classifier-empty-workspace')
      expect(effective.readAllowedPaths).toContain('/tmp/kitman-harness-classifier')
      expect(effective.network).toEqual({
        hosts: ['api.kitman.test', ...harnessNetworkHosts(adapter)]
      })
    }
  )

  it.each(['srt', 'docker', 'vm'] as const)(
    'fences toolless %s Steps with non-none checkout and refuses open network in stepSandboxPolicy',
    backend => {
      const adapter = harnessAdapter('pi')

      if (adapter === undefined) throw new Error('missing adapter pi')

      const toollessWork: AgentStepWorkUnit = {
        ...work,
        checkout: 'write',
        repoBinding: {
          id: 'repo-1',
          provider: 'github',
          host: 'repo-host.example.com',
          owner: 'acme',
          name: 'app',
          defaultTargetBranch: 'main'
        },
        network: 'open',
        hosts: ['team.example.com', 'repo.example.com', 'kit-mcp.example.com', 'login.example.com'],
        brief: { ...work.brief, harness: 'pi', toolless: true }
      }

      const runnerWithCache = { ...runner, packageCache: '/runner/.kitman/cache' }
      const basePolicy = agentStepSandboxPolicy(toollessWork, 'https://api.kitman.test', runnerWithCache, backend)

      expect(basePolicy.writablePaths).toEqual([])
      expect(basePolicy.readAllowedPaths.some(path => path.includes('repo-1'))).toBe(false)
      expect(basePolicy.readAllowedPaths).not.toContain('/runner/.kitman/cache/workspace-1')
      expect(basePolicy.network).toEqual({ hosts: ['api.kitman.test', ...harnessNetworkHosts(adapter)] })

      // stepSandboxPolicy refuses open network and excludes workspace from both readAllowedPaths and writablePaths
      // while keeping carried custom provider hosts (for Pi's models.json).
      const effective = stepSandboxPolicy({
        policy: { ...basePolicy, network: 'open' },
        adapter,
        workspace: '/tmp/repo-worktree',
        configDir: '/tmp/kitman-harness-classifier',
        environment: { KITMAN_STEP_CREDENTIAL: 'ksa1.cred' },
        hosts: ['custom-provider.example.com'],
        toolless: true
      })

      expect(effective.writablePaths).toEqual(['/tmp/kitman-harness-classifier'])
      expect(effective.writablePaths).not.toContain('/tmp/repo-worktree')
      expect(effective.readAllowedPaths).not.toContain('/tmp/repo-worktree')
      expect(effective.readAllowedPaths).toContain('/tmp/kitman-harness-classifier')
      expect(effective.network).toEqual({ hosts: ['custom-provider.example.com'] })
    }
  )
})

describe('agentStepOutOfTime', () => {
  it.each([
    [{ settled: false, budgetSpent: false }, false],
    [{ settled: false, budgetSpent: true }, true],
    [{ settled: false }, true],
    [{ settled: true, budgetSpent: false }, true]
  ])('reads the heartbeat %o as %s', (state, outOfTime) => {
    expect(agentStepOutOfTime(state)).toBe(outOfTime)
  })
})

describe('agentStepExecutionLimit', () => {
  const now = Date.parse('2026-11-05T20:00:00.000Z')

  it("gives the agent what is left of the Step's own timeout, past the backend's limit", () => {
    expect(agentStepExecutionLimit({ ...work, deadlineAt: '2026-11-05T21:00:00.000Z' }, now)).toEqual({
      executionTimeoutMs: 3_600_000
    })
  })

  it("leaves a Step that declares no timeout to the backend's limit", () => {
    expect(agentStepExecutionLimit(work, now)).toBeUndefined()
  })
})
