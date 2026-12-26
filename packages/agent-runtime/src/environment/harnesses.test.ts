import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { type PinnedHarnessId, PinnedHarnessIds } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from '../command'
import { Engine, EnvironmentImage, type EnvironmentSpec, GiB } from './engine'
import { archiveServer } from './archive-server.test-support'
import { type HarnessRelease, HarnessReleases, type HarnessReleasesValue, pinnedHarnesses } from './harness-releases'
import { HarnessArchiveChanged, HarnessUnavailable, KitmanProgram, makeHarnesses } from './harnesses'
import { makeInMemoryEngine } from './in-memory-engine.test-support'

const spec: EnvironmentSpec = {
  runnerId: 'runner-1',
  work: { kind: 'agent', runId: 'run-1', workUnitId: 'unit-1', repoBindingId: undefined },
  image: EnvironmentImage.make(`registry.test/image@sha256:${'0'.repeat(64)}`),
  cpus: 1,
  memory: GiB.make(1)
}

const sha256 = (bytes: Uint8Array) => digestSha256(bytes, 'hex')

/** An archive laid out as `harness`'s own, whose program prints `version`. */
const archiveOf = (harness: PinnedHarnessId, release: HarnessRelease, version: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harness-archive-' })
    const program = release.current.archives.x64?.program ?? ''
    const [top = ''] = program.split('/')

    if (program !== top) yield* fs.makeDirectory(`${directory}/${top}`)
    yield* fs.writeFileString(`${directory}/${program}`, `#!/bin/sh\necho ${harness} ${version}\n`, { mode: 0o755 })
    yield* runCommand('chmod', ['755', `${directory}/${program}`])
    yield* runCommand('tar', ['-czf', `${directory}/archive.tar.gz`, '-C', directory, top])

    return { program, bytes: yield* fs.readFile(`${directory}/archive.tar.gz`) }
  })

/** A Runner's Engine and data directory, and a server on this machine with two versions of every Harness. */
const setup = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-harnesses-' })
  const server = yield* archiveServer
  const kitman = `${yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-program-' })}/kitman`
  yield* fs.writeFileString(kitman, '#!/bin/sh\necho kitman\n')

  const pin = (harness: PinnedHarnessId, version: string) =>
    Effect.gen(function* () {
      const { bytes, program } = yield* archiveOf(harness, pinnedHarnesses[harness], version)
      const url = server.serve(`/${harness}-${version}.tar.gz`, bytes)
      const archive = { url, sha256: sha256(bytes), program }

      return { version, archives: { x64: archive, arm64: archive } }
    })

  const releases = { ...pinnedHarnesses }

  for (const harness of PinnedHarnessIds)
    releases[harness] = {
      ...pinnedHarnesses[harness],
      current: yield* pin(harness, '2.0.0'),
      previous: yield* pin(harness, '1.0.0')
    }

  const fake = makeInMemoryEngine()

  /** The Harnesses of a `kitman` that pins `pinned`, with `previous` at their previous version. */
  const harnesses = (
    previous: () => readonly PinnedHarnessId[] = () => [],
    pinned: HarnessReleasesValue = releases,
    program: { readonly built: string | undefined } = { built: kitman }
  ) =>
    makeHarnesses({ directory, previous: Effect.sync(previous) }).pipe(
      Effect.provide(fake.layer),
      Effect.provideService(HarnessReleases, pinned),
      Effect.provideService(KitmanProgram, program.built)
    )

  return {
    directory,
    engine: yield* Effect.provide(Engine, fake.layer),
    fake,
    harnesses,
    kitman,
    pin,
    releases,
    server
  }
})

/** Makes everything in a Runner's `directory` look as if it was last used two hours ago. */
const leaveIdle = (directory: string) =>
  runCommand('find', [directory, '-mindepth', '1', '-exec', 'touch', '-h', '-d', '2 hours ago', '{}', '+'])

/** The versions of `harness` in a Runner's `directory`. */
const versionsIn = (directory: string, harness: PinnedHarnessId) =>
  Effect.gen(function* () {
    const names = yield* (yield* FileSystem.FileSystem).readDirectory(`${directory}/${harness}`)

    return names.map(name => name.replace(/-[a-f0-9]+$/u, '')).toSorted()
  })

/** What the program at `path` in an Environment prints, run from where its mount comes from on this machine. */
const prints = (
  given: { readonly mounts: readonly { readonly source: string; readonly target: string }[] },
  path: string | undefined
) => {
  const mount = given.mounts.find(({ target }) => path?.startsWith(`${target}/`) === true)

  return runCommand(`${mount?.source}${path?.slice(mount?.target.length)}`, [])
}

describe('the Harnesses of an Environment', () => {
  it.live('are each downloaded, checked and unpacked once for two Environments', () =>
    Effect.gen(function* () {
      const { directory, engine, fake, harnesses, server } = yield* setup
      const fs = yield* FileSystem.FileSystem
      const { forEnvironment } = yield* harnesses()

      const create = Effect.gen(function* () {
        const { env, mounts } = yield* forEnvironment(PinnedHarnessIds)

        return yield* engine.create({ ...spec, env, mounts })
      })

      const [first, second] = yield* Effect.all([create, create], { concurrency: 2 })
      const given = yield* forEnvironment(PinnedHarnessIds)

      for (const { id } of [first, second]) expect(fake.spec(id)?.mounts).toEqual(given.mounts)

      expect(server.downloads()).toEqual(PinnedHarnessIds.map(harness => `/${harness}-2.0.0.tar.gz`).toSorted())

      for (const harness of PinnedHarnessIds) {
        expect(given.harnesses[harness]?.version).toBe('2.0.0')
        expect(yield* prints(given, given.harnesses[harness]?.program)).toBe(`${harness} 2.0.0\n`)
      }

      const left = yield* fs.readDirectory(directory, { recursive: true })
      expect(left.filter(name => name.includes('.install-') || name.endsWith('.tar.gz'))).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('come with the `kitman` program, also when an update has since replaced the Runner', () =>
    Effect.gen(function* () {
      const { harnesses, kitman } = yield* setup
      const fs = yield* FileSystem.FileSystem
      const { forEnvironment } = yield* harnesses()

      const given = yield* forEnvironment([])
      yield* fs.remove(kitman)

      expect(given.mounts).toHaveLength(1)
      expect(yield* prints(given, given.kitman)).toBe('kitman\n')
      expect((yield* forEnvironment([])).mounts).toEqual(given.mounts)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('are readable by any user of the Environment, whatever the umask of the Runner', () =>
    Effect.gen(function* () {
      const { harnesses } = yield* setup
      const { forEnvironment } = yield* harnesses()

      const umask = yield* Effect.acquireRelease(
        Effect.sync(() => process.umask(0o077)),
        before => Effect.sync(() => void process.umask(before))
      )

      expect(umask).not.toBe(0o077)

      const { mounts } = yield* forEnvironment(PinnedHarnessIds)

      for (const { source } of mounts)
        expect(
          yield* runCommand('find', [source, '!', '-perm', '-o=r', '-o', '-type', 'd', '!', '-perm', '-o=x'])
        ).toBe('')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.live('mount nothing from a changed archive, and name both hashes', () =>
    Effect.gen(function* () {
      const { directory, harnesses, releases, server } = yield* setup
      const fs = yield* FileSystem.FileSystem
      const changed = new Uint8Array([1, 2, 3])
      server.serve('/codex-2.0.0.tar.gz', changed)
      const running = yield* harnesses(() => ['codex'])
      yield* running.forEnvironment(['codex'])
      const { forEnvironment } = yield* harnesses()

      const error = yield* Effect.flip(forEnvironment(['claude', 'codex']))

      expect(error).toBeInstanceOf(HarnessArchiveChanged)
      expect(error.message).toContain('Codex 2.0.0')
      expect(error.message).toContain(releases.codex.current.archives.x64?.sha256)
      expect(error.message).toContain(sha256(changed))
      expect((yield* fs.readDirectory(`${directory}/codex`)).filter(name => !name.startsWith('1.0.0'))).toEqual([])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('need nothing of their makers once they are there', () =>
    Effect.gen(function* () {
      const { harnesses, server } = yield* setup
      const before = yield* (yield* harnesses()).forEnvironment(PinnedHarnessIds)
      server.goDown()

      // As after a restart of the Runner.
      expect(yield* (yield* harnesses()).forEnvironment(PinnedHarnessIds)).toEqual(before)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('fall back to the previous version that is there while a maker is down, and else fail to start', () =>
    Effect.gen(function* () {
      const { harnesses, server } = yield* setup
      yield* (yield* harnesses(() => ['pi'])).forEnvironment(['pi'])
      server.goDown()
      const { forEnvironment } = yield* harnesses()

      expect((yield* forEnvironment(['pi'])).harnesses.pi?.version).toBe('1.0.0')

      const error = yield* forEnvironment(['opencode']).pipe(
        Effect.catchTag(['CommandFailed', 'KitmanProgramMissing', 'PlatformError'], Effect.die),
        Effect.flip
      )

      expect(error).toBeInstanceOf(HarnessUnavailable)
      expect(error.message).toContain('OpenCode 2.0.0')
      expect(error.hold).toEqual({ reason: 'failed_to_start' })

      server.comeUp()
      expect((yield* forEnvironment(['pi', 'opencode'])).harnesses).toMatchObject({
        pi: { version: '2.0.0' },
        opencode: { version: '2.0.0' }
      })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('never put a newer version in place of one set to its previous', () =>
    Effect.gen(function* () {
      const { harnesses, server } = yield* setup
      yield* (yield* harnesses()).forEnvironment(['claude'])
      server.goDown()

      const error = yield* Effect.flip((yield* harnesses(() => ['claude'])).forEnvironment(['claude']))
      expect(error.message).toContain('Claude Code 1.0.0')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('follow the setting from one Environment to the next', () =>
    Effect.gen(function* () {
      const { harnesses } = yield* setup
      let previous: readonly PinnedHarnessId[] = []
      const { forEnvironment } = yield* harnesses(() => previous)

      const mounted = Effect.map(forEnvironment(['codex', 'pi']), ({ harnesses: { codex, pi } }) => [
        codex?.version,
        pi?.version
      ])

      expect(yield* mounted).toEqual(['2.0.0', '2.0.0'])
      previous = ['codex']
      expect(yield* mounted).toEqual(['1.0.0', '2.0.0'])
      previous = []
      expect(yield* mounted).toEqual(['2.0.0', '2.0.0'])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('keep two versions, and any other for as long as an Environment has it mounted', () =>
    Effect.gen(function* () {
      const { directory, engine, harnesses, pin, releases } = yield* setup
      const fs = yield* FileSystem.FileSystem

      const versions = versionsIn(directory, 'codex')

      const old = yield* (yield* harnesses(() => ['codex'])).forEnvironment(['codex'])
      const { id } = yield* engine.create({ ...spec, mounts: old.mounts })
      const usedOld = prints(old, old.harnesses.codex?.program)
      yield* (yield* harnesses()).forEnvironment(['codex'])
      expect(yield* versions).toEqual(['1.0.0', '2.0.0'])

      const { codex } = releases
      const third = { ...releases, codex: { ...codex, current: yield* pin('codex', '3.0.0'), previous: codex.current } }
      yield* leaveIdle(directory)
      yield* (yield* harnesses(() => [], third)).forEnvironment(['codex'])
      expect(yield* versions).toEqual(['2.0.0', '3.0.0'])
      expect(yield* usedOld).toBe('codex 1.0.0\n')

      yield* engine.remove(id)

      const fourth = {
        ...third,
        codex: { ...codex, current: yield* pin('codex', '4.0.0'), previous: third.codex.current }
      }

      yield* leaveIdle(directory)
      const given = yield* (yield* harnesses(() => [], fourth)).forEnvironment(['codex'])
      expect(yield* versions).toEqual(['3.0.0', '4.0.0'])
      expect(yield* fs.exists(old.mounts[0]?.source ?? '')).toBe(false)
      expect(yield* prints(given, given.harnesses.codex?.program)).toBe('codex 4.0.0\n')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('keep and use the newest older version while a maker is down after an update that pins neither', () =>
    Effect.gen(function* () {
      const { directory, harnesses, pin, releases, server } = yield* setup
      yield* (yield* harnesses(() => ['codex'])).forEnvironment(['codex'])
      yield* (yield* harnesses()).forEnvironment(['codex'])
      const current = yield* pin('codex', '4.0.0')
      const skipped = { ...releases, codex: { ...releases.codex, current, previous: yield* pin('codex', '3.0.0') } }
      yield* leaveIdle(directory)
      server.goDown()

      for (const previous of [[], ['codex']] as const) {
        const { forEnvironment } = yield* harnesses(() => previous, skipped)
        yield* forEnvironment([])
        const given = yield* forEnvironment(['codex'])

        expect(given.harnesses.codex?.version).toBe('2.0.0')
        expect(yield* prints(given, given.harnesses.codex?.program)).toBe('codex 2.0.0\n')
      }

      server.comeUp()
      yield* leaveIdle(directory)
      const given = yield* (yield* harnesses(() => [], skipped)).forEnvironment(['codex'])
      expect(given.harnesses.codex?.version).toBe('4.0.0')
      expect(yield* versionsIn(directory, 'codex')).toEqual(['4.0.0'])
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('never use an archive whose pinned hash was corrected', () =>
    Effect.gen(function* () {
      const { harnesses, pin, releases, server } = yield* setup
      yield* (yield* harnesses(() => ['codex'])).forEnvironment(['codex'])
      const [archive] = Object.values(releases.codex.previous.archives)
      const corrected = { ...archive, program: archive?.program ?? '', url: archive?.url ?? '', sha256: '0'.repeat(64) }

      const codex = {
        ...releases.codex,
        current: yield* pin('codex', '3.0.0'),
        previous: { version: '1.0.0', archives: { x64: corrected, arm64: corrected } }
      }

      server.goDown()

      const error = yield* Effect.flip((yield* harnesses(() => [], { ...releases, codex })).forEnvironment(['codex']))
      expect(error).toBeInstanceOf(HarnessUnavailable)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('stay for the Environment about to be made from them, whichever `kitman` cleans up', () =>
    Effect.gen(function* () {
      const { directory, harnesses, kitman, pin, releases } = yield* setup
      const fs = yield* FileSystem.FileSystem
      const updated = `${kitman}-updated`
      yield* fs.writeFileString(updated, '#!/bin/sh\necho updated\n')

      const next = {
        ...releases,
        codex: { ...releases.codex, current: yield* pin('codex', '3.0.0'), previous: releases.codex.current }
      }

      const before = yield* harnesses(() => ['codex'])
      const after = yield* harnesses(() => [], next, { built: updated })
      yield* before.forEnvironment(['codex'])
      yield* leaveIdle(directory)

      const given = yield* before.forEnvironment(['codex'])
      yield* after.forEnvironment(['codex'])

      for (const { source } of given.mounts) expect(yield* fs.exists(source)).toBe(true)
      expect(yield* prints(given, given.harnesses.codex?.program)).toBe('codex 1.0.0\n')

      yield* leaveIdle(directory)
      yield* after.forEnvironment(['codex'])
      expect(yield* fs.exists(given.mounts[0]?.source ?? '')).toBe(false)
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('have updating themselves switched off for every program in the Environment', () =>
    Effect.gen(function* () {
      const { harnesses } = yield* setup
      const fs = yield* FileSystem.FileSystem
      const { env, mounts } = yield* (yield* harnesses()).forEnvironment(PinnedHarnessIds)

      const read = (target: string, file: string) =>
        fs.readFileString(`${mounts.find(mount => mount.target === target)?.source}/${file}`)

      expect(env).toEqual({
        DISABLE_UPDATES: '1',
        PI_SKIP_VERSION_CHECK: '1',
        OPENCODE_DISABLE_AUTOUPDATE: '1',
        AGY_CLI_DISABLE_AUTO_UPDATE: 'true'
      })
      expect(yield* read('/etc/codex', 'config.toml')).toBe('check_for_update_on_startup = false\n')
      expect((yield* (yield* harnesses()).forEnvironment(['pi'])).env).toEqual({ PI_SKIP_VERSION_CHECK: '1' })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.live('say how to build the `kitman` a checkout has none of', () =>
    Effect.gen(function* () {
      const { directory, harnesses } = yield* setup
      const { forEnvironment } = yield* harnesses(undefined, undefined, { built: undefined })

      expect((yield* Effect.flip(forEnvironment([]))).message).toContain(`${directory}/kitman-build`)
    }).pipe(Effect.provide(BunServices.layer))
  )
})

describe('the pinned Harnesses', () => {
  it.each(PinnedHarnessIds)('%s has two versions, each from its maker with a hash for x64 and arm64', harness => {
    const { current, previous } = pinnedHarnesses[harness]
    expect(current.version).not.toBe(previous.version)

    const archives = [current, previous].flatMap(({ archives: { arm64, x64 }, version }) =>
      [arm64, x64].map(archive => {
        expect(archive?.url).toMatch(/^https:\/\/github\.com\//u)
        expect(archive?.url).toContain(version)

        return archive?.sha256
      })
    )

    expect(new Set(archives).size).toBe(4)

    for (const hash of archives) expect(hash).toMatch(/^[a-f0-9]{64}$/u)
  })
})
