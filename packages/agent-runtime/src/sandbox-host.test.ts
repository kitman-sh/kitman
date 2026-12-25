import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import {
  hostProjectPlatforms,
  probeSandboxHost,
  runnerProjectPlatforms,
  stepSandbox,
  type HostProbe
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
