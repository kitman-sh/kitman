import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { probeSandboxHost, vmSupport, withVm, type HostProbe, type SandboxHost } from './sandbox-host'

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

describe('vmSupport', () => {
  const both = ['agents', 'checks'] as const

  const srtHost: SandboxHost = {
    backends: ['host', 'srt'],
    unavailable: [{ backend: 'docker', missing: ['no image'] }]
  }

  it('runs neither agents nor checks in VMs with this kitman, whatever the machine can do', () => {
    expect(vmSupport({ work: both, kvm: 'ready' })).toEqual({
      runs: [],
      missing: ['this version of kitman cannot run agents and checks in VMs yet']
    })
    expect(vmSupport({ work: ['checks'], kvm: 'ready' }).missing).toEqual([
      'this version of kitman cannot run checks in VMs yet'
    ])
  })

  it('names KVM first on a machine that cannot start VMs', () => {
    expect(vmSupport({ work: ['checks'], kvm: 'broken' }).missing).toEqual([
      'KVM starts no VMs on this machine, as its `no_kvm` Problem explains',
      'this version of kitman cannot run checks in VMs yet'
    ])
  })

  it('runs a kind of work in VMs only where kitman can and a test VM started', () => {
    expect(vmSupport({ work: both, kvm: 'ready', runnable: both })).toEqual({ runs: both, missing: [] })
    expect(vmSupport({ work: both, kvm: 'ready', runnable: ['checks'] })).toEqual({
      runs: ['checks'],
      missing: ['this version of kitman cannot run agents in VMs yet']
    })

    for (const kvm of ['broken', 'no_engine', 'untested'] as const) {
      const { runs, missing } = vmSupport({ work: both, kvm, runnable: both })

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
    const checksOnly = vmSupport({ work: both, kvm: 'ready', runnable: ['checks'] })
    const unavailable = [...srtHost.unavailable, { backend: 'vm', missing: checksOnly.missing }]

    expect(withVm(srtHost, checksOnly, 'checks')).toEqual({ backends: ['host', 'srt', 'vm'], unavailable })
    expect(withVm(srtHost, checksOnly, 'agents')).toEqual({ backends: ['host', 'srt'], unavailable })
  })
})
