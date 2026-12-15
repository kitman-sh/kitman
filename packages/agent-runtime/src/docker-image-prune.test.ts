import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import * as Redacted from 'effect/Redacted'
import * as Sink from 'effect/Sink'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  dockerImageRepository,
  parseDockerImages,
  pruneUnusedDockerImages,
  selectPrunableDockerImages
} from './docker-image-prune'

const fakeDocker = (handler: (args: readonly string[]) => { readonly stdout?: string; readonly exitCode?: number }) => {
  const calls: (readonly string[])[] = []

  const spawner = ChildProcessSpawner.make(command => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die(new Error('non-standard command'))

    const args = command.args.map(arg => (Predicate.isString(arg) ? arg : Redacted.value(arg)))

    calls.push(args)
    const result = handler(args)
    const stdout = result.stdout ?? ''

    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode ?? 0)),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.make(new TextEncoder().encode(stdout)),
        stderr: Stream.empty,
        all: Stream.make(new TextEncoder().encode(stdout)),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty
      })
    )
  })

  return { calls, layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner) }
}

describe('dockerImageRepository', () => {
  it('extracts repository names with tags, digests, and registry ports', () => {
    expect(dockerImageRepository('docker:28-dind-rootless@sha256:aaa')).toBe('docker')
    expect(dockerImageRepository('registry:3@sha256:bbb')).toBe('registry')
    expect(dockerImageRepository('oven/bun@sha256:ccc')).toBe('oven/bun')
    expect(dockerImageRepository('localhost:5000/org/runner:1.2@sha256:ddd')).toBe('localhost:5000/org/runner')
    expect(dockerImageRepository('localhost:5000/org/runner')).toBe('localhost:5000/org/runner')
  })
})

describe('selectPrunableDockerImages', () => {
  it('prunes dangling and old Kitman images while preserving configured, in-use, and user images', () => {
    const checkDocker = 'docker:28-dind-rootless@sha256:keep-dind'
    const checkRegistry = 'registry:3@sha256:keep-reg'

    const images = parseDockerImages(
      [
        'sha256:img-keep-dind\tdocker\t28-dind-rootless\tsha256:keep-dind',
        'sha256:img-keep-reg\tregistry\t3\tsha256:keep-reg',
        'sha256:img-old-dind\tdocker\t27-dind-rootless\tsha256:old-dind',
        'sha256:img-dangling\t<none>\t<none>\t<none>',
        'sha256:img-in-use-dangling\t<none>\t<none>\t<none>',
        'sha256:img-user-app\tmyapp/web\tlatest\tsha256:user123'
      ].join('\n')
    )

    const prunable = selectPrunableDockerImages({
      images,
      keepImages: [checkDocker, checkRegistry],
      keepImageIds: new Set(['sha256:img-keep-dind', 'sha256:img-keep-reg']),
      inUseImageIds: new Set(['sha256:img-in-use-dangling'])
    })

    expect(prunable).toEqual(['sha256:img-old-dind', 'sha256:img-dangling'])
  })
})

describe('pruneUnusedDockerImages', () => {
  it.effect('skips pruning when busy unless forceWhenBusy is set', () =>
    Effect.gen(function* () {
      const docker = fakeDocker(() => ({ stdout: '' }))

      const result = yield* pruneUnusedDockerImages({
        keepImages: ['docker:28-dind-rootless@sha256:keep'],
        isIdle: () => false
      }).pipe(Effect.provide(docker.layer))

      expect(result).toEqual({ pruned: false, reason: 'busy', removedIds: [] })
      expect(docker.calls).toEqual([])
    })
  )

  it.effect(
    'removes dangling and stale Kitman images via docker rmi without --force and preserves configured images',
    () =>
      Effect.gen(function* () {
        const checkDocker = 'docker:28-dind-rootless@sha256:keep-dind'
        const checkRegistry = 'registry:3@sha256:keep-reg'

        const docker = fakeDocker(args => {
          if (args[0] === 'images')
            return {
              stdout: [
                'sha256:id-keep-dind\tdocker\t28-dind-rootless\tsha256:keep-dind',
                'sha256:id-keep-reg\tregistry\t3\tsha256:keep-reg',
                'sha256:id-old-dind\tdocker\t27-dind-rootless\tsha256:old-dind',
                'sha256:id-dangling\t<none>\t<none>\t<none>',
                'sha256:id-running\tdocker\t26-dind-rootless\tsha256:running-dind',
                'sha256:id-user\tpersonal/postgres\t16\tsha256:user-pg'
              ].join('\n')
            }

          if (args[0] === 'ps') return { stdout: 'container-1\n' }

          if (args[0] === 'inspect') return { stdout: 'sha256:id-running\n' }

          if (args[0] === 'image' && args[1] === 'inspect') {
            if (args[4] === checkDocker) return { stdout: 'sha256:id-keep-dind\n' }

            if (args[4] === checkRegistry) return { stdout: 'sha256:id-keep-reg\n' }

            return { exitCode: 1 }
          }

          if (args[0] === 'rmi') return { stdout: `Deleted: ${args[1]}\n` }

          return { exitCode: 1 }
        })

        const result = yield* pruneUnusedDockerImages({
          keepImages: [checkDocker, checkRegistry],
          isIdle: () => true
        }).pipe(Effect.provide(docker.layer))

        expect(result).toEqual({
          pruned: true,
          reason: 'pruned',
          removedIds: ['sha256:id-old-dind', 'sha256:id-dangling']
        })

        const rmiCalls = docker.calls.filter(call => call[0] === 'rmi')

        expect(rmiCalls).toEqual([
          ['rmi', 'sha256:id-old-dind'],
          ['rmi', 'sha256:id-dangling']
        ])
      })
  )

  it.effect('returns docker_unavailable cleanly when docker daemon is unreachable', () =>
    Effect.gen(function* () {
      const docker = fakeDocker(() => ({ exitCode: 1 }))

      const result = yield* pruneUnusedDockerImages({
        keepImages: [],
        isIdle: () => true
      }).pipe(Effect.provide(docker.layer))

      expect(result).toEqual({ pruned: false, reason: 'docker_unavailable', removedIds: [] })
    })
  )
})
