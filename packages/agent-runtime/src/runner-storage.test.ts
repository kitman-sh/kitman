import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Predicate from 'effect/Predicate'
import * as Redacted from 'effect/Redacted'
import * as Sink from 'effect/Sink'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ensureRunnerDataDir, resolveRunnerDataDir, runnerDataLayout } from './runner-storage'

const withEnv = (env: Record<string, string>) =>
  Layer.merge(ConfigProvider.layer(ConfigProvider.fromEnv({ env })), BunServices.layer)

const fakeSpawner = (
  handler: (
    command: string,
    args: readonly string[]
  ) => Effect.Effect<{ readonly stdout?: string; readonly exitCode?: number }>
) => {
  const calls: { readonly command: string; readonly args: readonly string[] }[] = []

  const spawner = ChildProcessSpawner.make(command => {
    if (!ChildProcess.isStandardCommand(command)) return Effect.die(new Error('non-standard command'))

    const args = command.args.map(arg => (Predicate.isString(arg) ? arg : Redacted.value(arg)))

    calls.push({ command: command.command, args })

    return Effect.map(handler(command.command, args), result => {
      const stdout = result.stdout ?? ''
      const exitCode = result.exitCode ?? 0

      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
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
    })
  })

  return { calls, layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner) }
}

describe('runnerDataLayout', () => {
  it('places runs, repos, bases, cache, scratch, captures, engines, egress, sizes, authorities, and logins under the same data root', () => {
    expect(runnerDataLayout('/home/me/.kitman/runner/data/')).toEqual({
      root: '/home/me/.kitman/runner/data',
      runs: '/home/me/.kitman/runner/data/runs',
      repos: '/home/me/.kitman/runner/data/repos',
      bases: '/home/me/.kitman/runner/data/bases',
      cache: '/home/me/.kitman/runner/data/cache',
      scratch: '/home/me/.kitman/runner/data/scratch',
      captures: '/home/me/.kitman/runner/data/captures',
      engines: '/home/me/.kitman/runner/data/engines',
      egress: '/home/me/.kitman/runner/data/egress',
      engineArchive: '/home/me/.kitman/runner/data/engine-archive.tar.gz',
      sizes: '/home/me/.kitman/runner/data/sizes',
      environmentReports: '/home/me/.kitman/runner/data/environment-reports',
      authorities: '/home/me/.kitman/runner/data/authorities',
      logins: '/home/me/.kitman/runner/data/logins'
    })
  })
})

describe('resolveRunnerDataDir', () => {
  it.effect('defaults to ~/.kitman/runner/data when no legacy directory exists', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-storage-home-' })

        const resolved = yield* resolveRunnerDataDir.pipe(Effect.provide(withEnv({ HOME: home })))

        expect(resolved).toEqual({
          dataDir: `${home}/.kitman/runner/data`,
          legacyFallback: false
        })
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('respects KITMAN_HOME over HOME and ignores legacy ~/.kitman-herdr-runner', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-storage-home-' })
        const kitmanHome = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-storage-kh-' })

        yield* fs.makeDirectory(`${home}/.kitman-herdr-runner`, { recursive: true })

        const resolved = yield* resolveRunnerDataDir.pipe(
          Effect.provide(withEnv({ HOME: home, KITMAN_HOME: kitmanHome }))
        )

        expect(resolved).toEqual({
          dataDir: `${kitmanHome}/runner/data`,
          legacyFallback: false
        })
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('respects explicit KITMAN_HERDR_ROOT_DIR override', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const resolved = yield* resolveRunnerDataDir.pipe(
          Effect.provide(withEnv({ HOME: '/home/me', KITMAN_HERDR_ROOT_DIR: '/srv/runner' }))
        )

        expect(resolved).toEqual({
          dataDir: '/srv/runner/.kitman',
          legacyFallback: false
        })
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('falls back to existing ~/.kitman-herdr-runner when ~/.kitman/runner/data does not exist', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-storage-home-' })

        yield* fs.makeDirectory(`${home}/.kitman-herdr-runner`, { recursive: true })

        const resolved = yield* resolveRunnerDataDir.pipe(Effect.provide(withEnv({ HOME: home })))

        expect(resolved).toEqual({
          dataDir: `${home}/.kitman-herdr-runner/.kitman`,
          legacyFallback: true
        })
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('prefers ~/.kitman/runner/data when both canonical and legacy directories exist', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-storage-home-' })

        yield* fs.makeDirectory(`${home}/.kitman-herdr-runner`, { recursive: true })
        yield* fs.makeDirectory(`${home}/.kitman/runner/data`, { recursive: true })

        const resolved = yield* resolveRunnerDataDir.pipe(Effect.provide(withEnv({ HOME: home })))

        expect(resolved).toEqual({
          dataDir: `${home}/.kitman/runner/data`,
          legacyFallback: false
        })
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('refuses paths containing a colon and fails when no home env is set', () =>
    Effect.gen(function* () {
      const colonError = yield* resolveRunnerDataDir.pipe(
        Effect.provide(withEnv({ KITMAN_HOME: '/srv/kitman:a' })),
        Effect.flip
      )

      expect(colonError.message).toContain('has a colon in it')

      const missingError = yield* resolveRunnerDataDir.pipe(Effect.provide(withEnv({})), Effect.flip)

      expect(missingError.message).toBe('herdr_runner_root_unavailable')
    })
  )
})

describe('ensureRunnerDataDir', () => {
  it.effect('creates a btrfs subvolume on Linux btrfs hosts and creates all subdirs inside it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-btrfs-' })
        const dataDir = `${root}/.kitman/runner/data`

        const fake = fakeSpawner((command, args) =>
          Effect.gen(function* () {
            if (command === 'stat') return { stdout: 'btrfs\n', exitCode: 0 }

            if (command === 'btrfs' && args[0] === 'subvolume' && args[1] === 'create' && args[2] !== undefined) {
              yield* fs.makeDirectory(args[2], { recursive: true }).pipe(Effect.orDie)

              return { stdout: `Create subvolume '${args[2]}'\n`, exitCode: 0 }
            }

            return { exitCode: 1 }
          })
        )

        const result = yield* ensureRunnerDataDir(dataDir, { platform: 'linux' }).pipe(Effect.provide(fake.layer))

        expect(result.createdSubvolume).toBe(true)
        expect(fake.calls).toEqual([
          { command: 'stat', args: ['-f', '-c', '%T', `${root}/.kitman/runner`] },
          { command: 'btrfs', args: ['subvolume', 'create', dataDir] }
        ])

        for (const dir of [
          result.layout.runs,
          result.layout.repos,
          result.layout.bases,
          result.layout.cache,
          result.layout.scratch
        ])
          expect(yield* fs.exists(dir)).toBe(true)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('falls back cleanly to mkdir on non-btrfs Linux filesystems', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-ext4-' })
        const dataDir = `${root}/.kitman/runner/data`

        const fake = fakeSpawner(command =>
          Effect.succeed(command === 'stat' ? { stdout: 'ext2/ext3\n' } : { exitCode: 1 })
        )

        const result = yield* ensureRunnerDataDir(dataDir, { platform: 'linux' }).pipe(Effect.provide(fake.layer))

        expect(result.createdSubvolume).toBe(false)
        expect(fake.calls.map(call => call.command)).toEqual(['stat'])
        expect(yield* fs.exists(result.layout.runs)).toBe(true)
        expect(yield* fs.exists(result.layout.bases)).toBe(true)
        expect(yield* fs.exists(result.layout.cache)).toBe(true)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('falls back cleanly to mkdir when btrfs subvolume create fails', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-btrfs-fail-' })
        const dataDir = `${root}/.kitman/runner/data`

        const fake = fakeSpawner(command =>
          Effect.succeed(command === 'stat' ? { stdout: 'btrfs\n', exitCode: 0 } : { exitCode: 1 })
        )

        const result = yield* ensureRunnerDataDir(dataDir, { platform: 'linux' }).pipe(Effect.provide(fake.layer))

        expect(result.createdSubvolume).toBe(false)
        expect(fake.calls.map(call => call.command)).toEqual(['stat', 'btrfs'])
        expect(yield* fs.exists(result.layout.root)).toBe(true)
        expect(yield* fs.exists(result.layout.bases)).toBe(true)
      })
    ).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('skips btrfs on macOS and when dataDir already exists', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-darwin-' })
        const dataDir = `${root}/.kitman/runner/data`

        const fake = fakeSpawner(() => Effect.succeed({ stdout: 'btrfs\n', exitCode: 0 }))

        const darwinResult = yield* ensureRunnerDataDir(dataDir, { platform: 'darwin' }).pipe(
          Effect.provide(fake.layer)
        )

        expect(darwinResult.createdSubvolume).toBe(false)
        expect(fake.calls).toEqual([])

        const existingResult = yield* ensureRunnerDataDir(dataDir, { platform: 'linux' }).pipe(
          Effect.provide(fake.layer)
        )

        expect(existingResult.createdSubvolume).toBe(false)
        expect(fake.calls).toEqual([])
      })
    ).pipe(Effect.provide(BunServices.layer))
  )
})
