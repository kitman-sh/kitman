import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {
  agentSandbox,
  deployProjectPlatforms,
  hostProjectPlatforms,
  probeSandboxHost,
  runnerProjectPlatforms,
  stepSandbox,
  vmSupport,
  withVm,
  type HostProbe,
  type SandboxHost
} from './sandbox-host'

/** A host with these commands, where bwrap may create a user namespace only when `namespaces`. */
const host =
  (commands: readonly string[], namespaces = true): HostProbe =>
  (command, args) =>
    Effect.succeed(
      command === 'bwrap' ? namespaces : commands.some(installed => args.join(' ') === `-c command -v ${installed}`)
    )

const docker = {
  backend: 'docker',
  missing: ['the docker daemon is not reachable', 'its settings name no Docker image']
}

describe('probeSandboxHost', () => {
  it.effect('offers srt on Linux with bubblewrap, socat, ripgrep and user namespaces', () =>
    Effect.gen(function* () {
      expect(yield* probeSandboxHost(host(['bwrap', 'socat', 'rg']), 'linux')).toEqual({
        backends: ['host', 'srt'],
        unavailable: [docker]
      })
    })
  )

  it.effect('names each missing dependency instead of offering srt', () =>
    Effect.gen(function* () {
      expect(yield* probeSandboxHost(host(['rg']), 'linux')).toEqual({
        backends: ['host'],
        unavailable: [
          { backend: 'srt', missing: ['bubblewrap (bwrap) is not installed', 'socat is not installed'] },
          docker
        ]
      })
    })
  )

  it.effect('names user namespaces when bubblewrap cannot create one', () =>
    Effect.gen(function* () {
      const probed = yield* probeSandboxHost(host(['bwrap', 'socat', 'rg'], false), 'linux')

      expect(probed.backends).toEqual(['host'])
      expect(probed.unavailable[0]?.missing).toEqual([
        'unprivileged user namespaces are not allowed (on Ubuntu: sysctl kernel.apparmor_restrict_unprivileged_userns=0)'
      ])
    })
  )

  it.effect(
    'offers docker with a reachable daemon and an image pinned by digest, and says what is missing otherwise',
    () =>
      Effect.gen(function* () {
        const withDocker: HostProbe = (command, args) =>
          command === 'docker' ? Effect.succeed(true) : host(['bwrap', 'socat', 'rg'])(command, args)

        expect(
          (yield* probeSandboxHost(withDocker, 'linux', { dockerImage: `agents@sha256:${'a'.repeat(64)}` })).backends
        ).toEqual(['host', 'srt', 'docker'])
        expect((yield* probeSandboxHost(withDocker, 'linux', { dockerImage: 'agents:latest' })).unavailable).toEqual([
          { backend: 'docker', missing: ['its Docker image is not pinned by digest (image@sha256:...)'] }
        ])
      })
  )

  it.effect('uses Seatbelt on macOS', () =>
    Effect.gen(function* () {
      expect((yield* probeSandboxHost(host(['sandbox-exec', 'rg']), 'darwin')).backends).toEqual(['host', 'srt'])
    })
  )
})

describe('the platform a project needs', () => {
  it('is Linux on Linux, and also macOS on a Mac that has srt', () => {
    expect(hostProjectPlatforms(['host', 'srt', 'docker'], 'linux')).toEqual(['linux'])
    expect(hostProjectPlatforms(['host', 'srt'], 'darwin')).toEqual(['macos', 'linux'])
    expect(hostProjectPlatforms(['host', 'docker'], 'darwin')).toEqual(['linux'])
  })

  it('is not macOS on a Mac none of whose Harnesses starts in srt', () => {
    expect(runnerProjectPlatforms(['host', 'srt'], [], 'darwin')).toEqual(['linux'])
    expect(runnerProjectPlatforms(['host', 'srt'], ['claude'], 'darwin')).toEqual(['macos', 'linux'])
    expect(runnerProjectPlatforms(['host', 'srt'], ['claude'], 'linux')).toEqual(['linux'])
  })

  it('is macOS too for a deploy on a Mac, which needs neither srt nor a Harness', () => {
    expect(deployProjectPlatforms('darwin')).toEqual(['macos', 'linux'])
    expect(deployProjectPlatforms('linux')).toEqual(['linux'])
  })

  it('runs a macOS project on a Mac in srt, whatever the Runner is set to and its Agent requires', () => {
    for (const setting of ['host', 'docker', 'srt'] as const) {
      expect(stepSandbox({ projectPlatform: 'macos' }, setting, 'darwin')).toBe('srt')
      expect(stepSandbox({ projectPlatform: 'macos', sandbox: 'docker' }, setting, 'darwin')).toBe('srt')
    }
  })

  it('leaves a Linux project where its Agent requires, else where the Runner is set', () => {
    expect(stepSandbox({ projectPlatform: 'linux' }, 'host', 'darwin')).toBe('host')
    expect(stepSandbox({ projectPlatform: 'linux', sandbox: 'docker' }, 'srt', 'darwin')).toBe('docker')
    expect(stepSandbox({}, 'docker', 'linux')).toBe('docker')
  })
})

describe('where a Runner whose agents run in vm runs a Step', () => {
  const step = (harness: string, secrets?: Record<string, string>) => ({
    brief: { harness },
    ...(secrets === undefined ? undefined : { secrets })
  })

  it('is vm for Claude Code and Codex, and its other sandbox for every other Harness', () => {
    expect(agentSandbox(step('claude'), { inVm: true, otherwise: 'srt' })).toBe('vm')
    expect(agentSandbox(step('codex'), { inVm: true, otherwise: 'srt' })).toBe('vm')

    for (const harness of ['opencode', 'pi'])
      expect(agentSandbox(step(harness), { inVm: true, otherwise: 'srt' })).toBe('srt')
  })

  it('sends Codex to vm only when the Runner reports a way in for it', () => {
    expect(agentSandbox(step('codex'), { inVm: true, otherwise: 'docker', vmHarnesses: { claude: ['api_key'] } })).toBe(
      'docker'
    )
    expect(agentSandbox(step('codex'), { inVm: true, otherwise: 'docker', vmHarnesses: { codex: ['api_key'] } })).toBe(
      'vm'
    )
  })

  it('is its other sandbox for Claude Code on a subscription login, which Egress never swaps', () => {
    const secrets = { CLAUDE_CODE_OAUTH_TOKEN: 'token' }

    expect(agentSandbox(step('claude', secrets), { inVm: true, otherwise: 'docker' })).toBe('docker')
    expect(agentSandbox(step('claude', { GRAFANA_TOKEN: 'token' }), { inVm: true, otherwise: 'docker' })).toBe('vm')
  })

  it('is its other sandbox while its agents do not run in vm', () => {
    expect(agentSandbox(step('claude'), { inVm: false, otherwise: 'srt' })).toBe('srt')
  })

  it('is nothing for what cannot run in vm where the machine has no other sandbox', () => {
    const secrets = { CLAUDE_CODE_OAUTH_TOKEN: 'token' }

    expect(agentSandbox(step('claude'), { inVm: true, otherwise: 'vm' })).toBe('vm')
    expect(agentSandbox(step('claude'), { inVm: false, otherwise: 'vm' })).toBeUndefined()
    expect(agentSandbox(step('claude', secrets), { inVm: true, otherwise: 'vm' })).toBeUndefined()
    expect(agentSandbox(step('pi'), { inVm: true, otherwise: 'vm' })).toBeUndefined()
    expect(stepSandbox({ sandbox: 'docker' }, undefined, 'linux')).toBe('docker')
  })

  it('stays docker for an Agent that requires it', () => {
    expect(stepSandbox({ sandbox: 'docker' }, 'vm', 'linux')).toBe('docker')
  })
})

describe('vmSupport', () => {
  const both = ['agents', 'checks'] as const

  const srtHost: SandboxHost = {
    backends: ['host', 'srt'],
    unavailable: [{ backend: 'docker', missing: ['no image'] }]
  }

  it('runs in VMs the work that lacks nothing, and says what the rest lacks', () => {
    expect(vmSupport({ work: both, kvm: 'ready' })).toEqual({ runs: both, missing: [] })
    expect(vmSupport({ work: both, kvm: 'ready', lacks: { agents: ['no key is set'] } })).toEqual({
      runs: ['checks'],
      missing: ['no key is set']
    })
    expect(vmSupport({ work: ['checks'], kvm: 'ready', lacks: { agents: ['no key is set'] } })).toEqual({
      runs: ['checks'],
      missing: []
    })
  })

  it('runs nothing in VMs without an image to boot, and says why there is none', () => {
    expect(vmSupport({ work: ['checks'], kvm: 'ready', imageMissing: 'no image was built' })).toEqual({
      runs: [],
      missing: ['no image was built']
    })
  })

  it('runs nothing in VMs on a machine that cannot start one, and names that first', () => {
    expect(vmSupport({ work: both, kvm: 'broken', lacks: { agents: ['no key is set'] } })).toEqual({
      runs: [],
      missing: ['KVM starts no VMs on this machine, as its `no_kvm` Problem explains', 'no key is set']
    })

    for (const kvm of ['no_engine', 'untested'] as const) {
      const { runs, missing } = vmSupport({ work: both, kvm })

      expect(runs).toEqual([])
      expect(missing).toHaveLength(1)
    }
  })

  it('misses nothing while no work uses VMs, and leaves the host as it was', () => {
    const unused = vmSupport({ work: [], kvm: 'broken' })

    expect(unused).toEqual({ runs: [], missing: [] })
    expect(withVm(srtHost, unused, 'agents')).toEqual(srtHost)
  })

  it('offers vm to the work that runs in it alone, and says what is missing for the rest', () => {
    const checksOnly = vmSupport({ work: both, kvm: 'ready', lacks: { agents: ['no key is set'] } })
    const unavailable = [...srtHost.unavailable, { backend: 'vm', missing: checksOnly.missing }]

    expect(withVm(srtHost, checksOnly, 'checks')).toEqual({ backends: ['host', 'srt', 'vm'], unavailable })
    expect(withVm(srtHost, checksOnly, 'agents')).toEqual({ backends: ['host', 'srt'], unavailable })
  })
})
