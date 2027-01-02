import { describe, expect, test } from 'vitest'
import type { DockerBuildSupport } from './docker-build-probe'
import {
  assertHerdrRunnerCapability,
  herdrRunnerCapabilities,
  herdrRunnerCapabilitiesForRepoBinding
} from './herdr-capabilities'

const pi = { harnesses: ['pi' as const], unavailable: [] }

describe('herdr Runner capabilities', () => {
  test('offer each detected Harness, default to the first, and say why the others are missing', () => {
    const codexMissing = { harness: 'codex', missing: ['`codex` is not installed'] }

    const capabilities = herdrRunnerCapabilities({
      harnesses: { harnesses: ['pi', 'claude'], unavailable: [codexMissing] }
    })

    expect(capabilities).toMatchObject({
      harnesses: ['pi', 'claude'],
      defaultHarness: 'pi',
      harnessUnavailable: [codexMissing],
      runs: { stepKinds: ['agent'] }
    })
    expect(() => assertHerdrRunnerCapability(capabilities)).not.toThrow()
  })

  test('report each Harness’s ways in to vm, and nothing while it has none', () => {
    const waysInVm = { claude: ['api_key', 'subscription'] } as const

    expect(herdrRunnerCapabilities({ harnesses: pi, waysInVm }).harnessWaysInVm).toEqual(waysInVm)
    expect(herdrRunnerCapabilities({ harnesses: pi, waysInVm: {} })).not.toHaveProperty('harnessWaysInVm')
  })

  test('report which Harnesses an API key signs in outside vm, also that none does', () => {
    expect(herdrRunnerCapabilities({ harnesses: pi, harnessKeys: { pi: ['anthropic'] } }).harnessKeys).toEqual({
      pi: ['anthropic']
    })
    expect(herdrRunnerCapabilities({ harnesses: pi, harnessKeys: {} }).harnessKeys).toEqual({})
  })

  test('leave out a Harness that cannot run in srt when agents run there, so its Steps go elsewhere', () => {
    const codex = { harnesses: ['codex' as const, 'claude' as const], unavailable: [] }
    const inSrt = herdrRunnerCapabilities({ harnesses: codex, agentSandbox: 'srt' })

    expect(inSrt).toMatchObject({
      harnesses: ['claude'],
      defaultHarness: 'claude',
      harnessUnavailable: [{ harness: 'codex', missing: [expect.stringContaining('srt')] }]
    })
    expect(herdrRunnerCapabilities({ harnesses: codex, agentSandbox: 'docker' }).harnesses).toEqual(['codex', 'claude'])
    expect(
      herdrRunnerCapabilities({ harnesses: { harnesses: ['codex'], unavailable: [] }, agentSandbox: 'srt' }).runs
        ?.stepKinds
    ).toEqual([])
  })

  test('take captures only on a personal Runner that runs its agents on the host', () => {
    const captures = (profile: Pick<Parameters<typeof herdrRunnerCapabilities>[0], 'shared' | 'agentSandbox'>) =>
      herdrRunnerCapabilities({ harnesses: pi, ...profile }).capture

    expect(captures({ agentSandbox: 'host' })).toBe(true)

    for (const profile of [
      {},
      { agentSandbox: 'srt' },
      { agentSandbox: 'docker' },
      { agentSandbox: 'host', shared: true }
    ] as const)
      expect(captures(profile)).toBeUndefined()
  })

  test('offer Claude Code in vm wherever the machine has it, and other Harnesses as its other sandbox runs them', () => {
    const detected = {
      harnesses: ['codex' as const, 'pi' as const],
      unavailable: [{ harness: 'claude', missing: ['`claude` is not installed'] }]
    }

    expect(herdrRunnerCapabilities({ harnesses: detected, agentSandbox: 'srt', agentsInVm: true })).toMatchObject({
      harnesses: ['claude', 'pi'],
      harnessUnavailable: [{ harness: 'codex', missing: [expect.stringContaining('srt')] }]
    })
    expect(herdrRunnerCapabilities({ harnesses: detected, agentSandbox: 'srt' }).harnesses).toEqual(['pi'])
  })

  test('offer Codex in vm only when the Runner has a key for it, and never in srt', () => {
    const detected = {
      harnesses: ['codex' as const, 'pi' as const],
      unavailable: []
    }

    expect(
      herdrRunnerCapabilities({
        harnesses: detected,
        agentSandbox: 'srt',
        agentsInVm: true,
        waysInVm: { claude: ['api_key'] }
      })
    ).toMatchObject({
      harnesses: ['claude', 'pi'],
      harnessUnavailable: [{ harness: 'codex', missing: [expect.stringContaining('srt')] }]
    })

    expect(
      herdrRunnerCapabilities({
        harnesses: detected,
        agentSandbox: 'srt',
        agentsInVm: true,
        waysInVm: { codex: ['api_key'] },
        runSandboxes: { agents: ['vm', 'current'], checks: ['vm'] }
      })
    ).toMatchObject({
      harnesses: ['codex', 'pi'],
      harnessWaysInVm: { codex: ['api_key'] },
      runSandboxes: { agents: { vm: ['codex'], current: ['pi'] }, checks: ['vm'] }
    })

    expect(
      herdrRunnerCapabilities({
        harnesses: detected,
        agentSandbox: 'srt',
        agentsInVm: true,
        waysInVm: { claude: ['api_key'], codex: ['api_key'] },
        runSandboxes: { agents: ['vm', 'current'], checks: ['vm'] }
      })
    ).toMatchObject({
      harnesses: ['claude', 'codex', 'pi'],
      runSandboxes: { agents: { vm: ['claude', 'codex'], current: ['pi'] }, checks: ['vm'] }
    })
  })

  test('offer Claude Code alone in vm on a machine that has no other sandbox', () => {
    const detected = { harnesses: ['pi' as const, 'claude' as const], unavailable: [] }

    expect(herdrRunnerCapabilities({ harnesses: detected, agentSandbox: 'vm', agentsInVm: true })).toMatchObject({
      harnesses: ['claude'],
      harnessUnavailable: [{ harness: 'pi', missing: [expect.stringContaining('cannot run in vm now')] }]
    })
  })

  test('offer no Harness while a machine that has no other sandbox starts no VMs', () => {
    const detected = { harnesses: ['pi' as const, 'claude' as const], unavailable: [] }

    expect(herdrRunnerCapabilities({ harnesses: detected, agentSandbox: 'vm', agentsInVm: false })).toMatchObject({
      harnesses: [],
      harnessUnavailable: [
        { harness: 'pi', missing: [expect.stringContaining('cannot run in vm now')] },
        { harness: 'claude', missing: [expect.stringContaining('cannot run in vm now')] }
      ],
      runs: { stepKinds: [] }
    })
  })

  test('name the Harnesses it runs in each sandbox a person may start a Run in, whatever its agents run in now', () => {
    const profile = {
      harnesses: {
        harnesses: ['codex' as const, 'pi' as const],
        unavailable: [{ harness: 'claude', missing: ['`claude` is not installed'] }]
      },
      agentSandbox: 'srt' as const
    }

    for (const agentsInVm of [true, false])
      expect(
        herdrRunnerCapabilities({
          ...profile,
          agentsInVm,
          runSandboxes: { agents: ['vm', 'current'], checks: ['current'] }
        }).runSandboxes
      ).toEqual({ agents: { vm: ['claude'], current: ['pi'] }, checks: ['current'] })

    expect(herdrRunnerCapabilities({ ...profile, runSandboxes: { agents: [], checks: ['vm'] } }).runSandboxes).toEqual({
      agents: {},
      checks: ['vm']
    })
    expect(herdrRunnerCapabilities(profile)).not.toHaveProperty('runSandboxes')
  })

  test('report the platforms whose projects the Runner runs', () => {
    expect(herdrRunnerCapabilities({ harnesses: pi, projectPlatforms: ['macos', 'linux'] }).projectPlatforms).toEqual([
      'macos',
      'linux'
    ])
  })

  test('report which Harnesses start in srt beside those the Runner offers, only where it runs macOS projects', () => {
    const profile = {
      harnesses: { harnesses: ['pi' as const, 'claude' as const], unavailable: [] },
      agentSandbox: 'host' as const,
      harnessesInSrt: ['claude']
    }

    expect(herdrRunnerCapabilities({ ...profile, projectPlatforms: ['macos', 'linux'] })).toMatchObject({
      harnesses: ['pi', 'claude'],
      harnessesInSrt: ['claude']
    })
    expect(herdrRunnerCapabilities({ ...profile, projectPlatforms: ['linux'] })).not.toHaveProperty('harnessesInSrt')
  })

  test('take no agent Steps with no Harness, and still start', () => {
    const capabilities = herdrRunnerCapabilities({
      harnesses: { harnesses: [], unavailable: [{ harness: 'pi', missing: ['`pi` is not installed'] }] }
    })

    expect(capabilities.harnesses).toEqual([])
    expect(capabilities.defaultHarness).toBeUndefined()
    expect(capabilities.runs?.stepKinds).toEqual([])
    expect(() => assertHerdrRunnerCapability(capabilities)).not.toThrow()
  })

  test('report each RepoBinding it probed as authenticated only where it reached it, and none it did not probe', () => {
    const none = { id: 'rb-none', provider: 'gitlab' as const, host: 'gitlab.com', credentialRefs: [] }

    const secret = {
      id: 'rb-secret',
      provider: 'github' as const,
      host: 'github.com',
      credentialRefs: [
        { kind: 'runner_secret' as const, runnerSecretName: 'github-token', providerType: 'env' as const }
      ]
    }

    const capabilities = herdrRunnerCapabilitiesForRepoBinding(none, {
      harnesses: pi,
      reached: [
        { repoBinding: none, reachable: false },
        { repoBinding: secret, reachable: true }
      ]
    })

    expect(capabilities.repoBindings).toEqual([
      expect.objectContaining({ repoBindingId: 'rb-none', authenticated: false, canPush: false }),
      expect.objectContaining({ repoBindingId: 'rb-secret', authenticated: true, credentialProviderTypes: ['env'] })
    ])
    expect(herdrRunnerCapabilitiesForRepoBinding(none, { harnesses: pi }).repoBindings).toBeUndefined()
  })

  const overSsh = {
    id: 'rb-ssh',
    provider: 'gitlab' as const,
    host: 'gitlab.com',
    credentialRefs: [{ kind: 'ssh_agent' as const }]
  }

  test.each([
    { sshAgent: 'ready' as const, usable: true },
    { sshAgent: 'empty' as const, usable: false },
    { sshAgent: 'unreachable' as const, usable: false }
  ])('offer what needs ssh_agent credentials with a $sshAgent agent: $usable', ({ sshAgent, usable }) => {
    const input = {
      harnesses: pi,
      fullAccess: true,
      sshAgent,
      reached: [{ repoBinding: overSsh, reachable: true }]
    }

    const capabilities = herdrRunnerCapabilitiesForRepoBinding(overSsh, input)

    expect(capabilities.sshAgent).toBe(sshAgent)
    expect(capabilities.deliveryTools).toEqual([expect.objectContaining({ kind: 'glab', authenticated: usable })])
    expect(capabilities.repoBindings).toEqual([expect.objectContaining({ authenticated: usable, canPush: usable })])
    expect(herdrRunnerCapabilities(input).repoBindings).toEqual([expect.objectContaining({ authenticated: usable })])
  })

  test('report the architecture Docker builds on, or why it does not, and neither before that was tried', () => {
    const found = (dockerBuild?: DockerBuildSupport) => {
      const reported = herdrRunnerCapabilities({ harnesses: pi, ...(dockerBuild && { dockerBuild }) })

      return { dockerBuild: reported.dockerBuild, dockerBuildUnavailable: reported.dockerBuildUnavailable }
    }

    expect(found({ architecture: 'arm64' })).toEqual({ dockerBuild: { architecture: 'arm64' } })
    expect(found({ unavailable: 'no Docker' })).toEqual({ dockerBuildUnavailable: 'no Docker' })
    expect(found()).toEqual({})
  })

  test('advertise host execution and no SandboxBackend', () => {
    const repoBinding = { id: 'rb-1', provider: 'gitlab' as const, host: 'gitlab.com', credentialRefs: [] }

    for (const capabilities of [
      herdrRunnerCapabilities({ harnesses: pi }),
      herdrRunnerCapabilities({ harnesses: pi, fullAccess: true }),
      herdrRunnerCapabilitiesForRepoBinding(repoBinding, { harnesses: pi })
    ]) {
      expect(capabilities.executionBackends).toEqual(['host'])
      expect(capabilities.sandboxBackends).toEqual([])
      expect(capabilities.sandboxCapabilities).toBeUndefined()
      expect(capabilities.runs).toMatchObject({ executionBackends: ['host'], sandboxBackends: [] })
    }
  })

  test('offer approve, merge and release with full access, and leave whether a person decides to the Team', () => {
    expect(herdrRunnerCapabilities({ harnesses: pi, fullAccess: true }).runs?.providerActions).toEqual({
      comment: 'allowed',
      requestChanges: 'allowed',
      approve: 'allowed',
      merge: 'allowed',
      release: 'allowed'
    })
    expect(herdrRunnerCapabilities({ harnesses: pi }).runs?.providerActions).toEqual({
      comment: 'disabled',
      requestChanges: 'disabled',
      approve: 'disabled',
      merge: 'disabled',
      release: 'disabled'
    })
  })

  test('advertise srt where the host enforces it, and take agent Steps on a shared Runner', () => {
    const capabilities = herdrRunnerCapabilities({
      harnesses: pi,
      shared: true,
      sandbox: { backends: ['host', 'srt'], unavailable: [{ backend: 'docker', missing: ['no docker'] }] }
    })

    expect(capabilities.sandboxBackends).toEqual(['srt'])
    expect(capabilities.sandboxUnavailable).toEqual([{ backend: 'docker', missing: ['no docker'] }])
    expect(capabilities.runs).toMatchObject({ stepKinds: ['agent'], sandboxBackends: ['srt'] })
  })

  test('advertise no agent Steps on a shared Runner that cannot sandbox, and say why', () => {
    const missing = [{ backend: 'srt' as const, missing: ['socat is not installed'] }]

    const shared = herdrRunnerCapabilities({
      harnesses: pi,
      shared: true,
      sandbox: { backends: ['host'], unavailable: missing }
    })

    expect(shared.runs?.stepKinds).toEqual([])
    expect(shared.sandboxUnavailable).toEqual(missing)
    expect(
      herdrRunnerCapabilities({ harnesses: pi, sandbox: { backends: ['host'], unavailable: missing } }).runs?.stepKinds
    ).toEqual(['agent'])
  })

  test('reports toollessMode and only the detected Harnesses with tool-less adapters', () => {
    const capabilities = herdrRunnerCapabilities({
      harnesses: { harnesses: ['antigravity', 'codex', 'claude', 'pi'], unavailable: [] },
      sandbox: { backends: ['host', 'srt'], unavailable: [] }
    })

    expect(capabilities.toollessMode).toBe(true)
    expect(capabilities.toollessHarnesses).toEqual(['claude', 'pi'])
    expect(capabilities.sandboxBackends).toEqual(['srt'])

    const onlyNonToolless = herdrRunnerCapabilities({
      harnesses: { harnesses: ['codex', 'antigravity'], unavailable: [] }
    })

    expect(onlyNonToolless.toollessMode).toBe(true)
    expect(onlyNonToolless.toollessHarnesses).toBeUndefined()
  })
})
