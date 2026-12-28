import { type HarnessHold, type PinnedHarnessId, PinnedHarnessIds } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Semaphore from 'effect/Semaphore'
import { runCommand } from '../command'
import { compiled } from '../srt-sandbox'
import { compareVersions } from '../tag-versions'
import { Engine, type EnvironmentMount, type EnvironmentPath } from './engine'
import {
  type HarnessRelease,
  HarnessReleases,
  type HarnessReleasesValue,
  type HarnessVersion
} from './harness-releases'
import { downloadPinnedArchive } from './pinned-archive'

/** What a Step waits as while its Harness cannot be fetched. */
const notFetched: HarnessHold = { reason: 'failed_to_start' }

/** A Harness's version is not on this machine and could not be put there. */
export class HarnessUnavailable extends Data.TaggedError('HarnessUnavailable')<{
  readonly harness: string
  readonly version: string
  readonly reason: string
}> {
  readonly hold = notFetched

  override get message() {
    return `${this.harness} ${this.version} is not on this Runner yet: ${this.reason}`
  }
}

/** What a Harness's maker serves is not what Kitman pinned. */
export class HarnessArchiveChanged extends Data.TaggedError('HarnessArchiveChanged')<{
  readonly harness: string
  readonly version: string
  readonly url: string
  readonly expected: string
  readonly found: string
}> {
  readonly hold = notFetched

  override get message() {
    return `The archive of ${this.harness} ${this.version} at ${this.url} does not match its pinned sha256: expected ${this.expected}, found ${this.found}. Nothing of it was unpacked or mounted.`
  }
}

/** A checkout's Runner that has no `kitman` program built for its Environments. */
export class KitmanProgramMissing extends Data.TaggedError('KitmanProgramMissing')<{ readonly build: string }> {
  override get message() {
    return `This kitman runs from a checkout, so its Environments get a \`kitman\` built here, and ${this.build} does not exist. In the checkout, \`bun scripts/compile-kitman.ts apps/cli/src/index.ts bun-linux-${process.arch} ${this.build}\` builds it.`
  }
}

/**
 * The compiled `kitman` Environments get, or undefined in a checkout; tests substitute their own. The kernel keeps the
 * running program readable here after an update has replaced its file.
 */
export const KitmanProgram = Context.Reference<string | undefined>('kitman/agent-runtime/KitmanProgram', {
  defaultValue: () => (compiled ? '/proc/self/exe' : undefined)
})

export type MountedHarness = {
  readonly version: string
  readonly program: EnvironmentPath
}

/** What an Environment is created with to have its Harnesses and Kitman's MCP. */
export type EnvironmentHarnesses = {
  readonly mounts: readonly EnvironmentMount[]
  readonly env: Readonly<Record<string, string>>
  readonly harnesses: { readonly [Harness in PinnedHarnessId]?: MountedHarness }
  /** The `kitman` program in the Environment. */
  readonly kitman: EnvironmentPath
}

/** Where an Environment has its Harnesses and `kitman`, all in one mount: a VM has room for few. */
const mountRoot = '/opt/kitman'

const sets = 'sets'

/** A set is named after what is in it, so its name says whether all of that is still in use. */
const setName = (entries: readonly string[]) => entries.map(entry => entry.replace('/', '@')).join('+')

const setEntries = (name: string) => name.split('+').map(entry => entry.replace('@', '/'))

const stagingPrefix = '.install-'

/** An install, or making an Environment from what was given for it, takes minutes, so nothing uses what is idle this long. */
const idleAfterMillis = 60 * 60 * 1000

const shortHash = (sha256: string) => sha256.slice(0, 12)

const versionEntry = (harness: PinnedHarnessId, { version, archives }: HarnessVersion) => {
  const archive = archives[process.arch]

  return archive === undefined ? undefined : `${harness}/${version}-${shortHash(archive.sha256)}`
}

const settingsEntry = (harness: PinnedHarnessId, content: string) =>
  `${harness}-settings/${shortHash(digestSha256(content, 'hex'))}`

const pinnedEntriesOf = (releases: HarnessReleasesValue) =>
  PinnedHarnessIds.flatMap(harness => {
    const { current, previous } = releases[harness]

    return [versionEntry(harness, current), versionEntry(harness, previous)].filter(entry => entry !== undefined)
  })

const settingsEntriesOf = (releases: HarnessReleasesValue) =>
  PinnedHarnessIds.flatMap(harness => {
    const { updatesOff } = releases[harness]

    return 'env' in updatesOff ? [] : [settingsEntry(harness, updatesOff.content)]
  })

const namesIn = (directory: string) =>
  Effect.gen(function* () {
    return yield* (yield* FileSystem.FileSystem).readDirectory(directory)
  }).pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed<string[]>([])))

/** An entry of a Runner's Harnesses that nothing uses, and when it was last used. */
export type UnusedHarness = { readonly entry: string; readonly usedAt: number }

/**
 * What of the Harnesses in `root` nothing uses: neither a `kitman` that pins `releases`, whose program is `own` or
 * else the newest, nor an Environment with one of `mounted`. A Harness with no pinned version here keeps its others, for
 * while its maker is down.
 */
export const unusedHarnesses = (options: {
  readonly root: string
  readonly releases: HarnessReleasesValue
  readonly mounted: ReadonlySet<string>
  readonly own?: string
}) =>
  Effect.gen(function* () {
    const { root, releases, mounted } = options
    const fs = yield* FileSystem.FileSystem
    const now = yield* Clock.currentTimeMillis

    /** Undefined for one another process of this Runner removed. */
    const usedAt = (entry: string) =>
      fs.stat(`${root}/${entry}`).pipe(
        Effect.map(({ mtime }) => Option.match(mtime, { onNone: () => now, onSome: at => at.getTime() })),
        Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined)
      )

    const entriesIn = (group: string) =>
      Effect.map(namesIn(`${root}/${group}`), names => names.map(name => `${group}/${name}`))

    const programs = yield* entriesIn('kitman')
    const programsUsedAt = yield* Effect.forEach(programs, usedAt)
    const newest = programs[programsUsedAt.indexOf(Math.max(...programsUsedAt.map(at => at ?? 0)))]

    const used = new Set([
      ...pinnedEntriesOf(releases),
      ...settingsEntriesOf(releases),
      ...[options.own ?? newest].filter(entry => entry !== undefined)
    ])

    const allSets = yield* entriesIn(sets)
    const isWholeInUse = (set: string) => setEntries(set.slice(sets.length + 1)).every(entry => used.has(entry))
    const inUse = new Set([...used, ...allSets.filter(isWholeInUse)])

    const candidates = [...programs, ...allSets]

    for (const harness of PinnedHarnessIds) {
      const versions = yield* entriesIn(harness)

      if (versions.some(entry => used.has(entry))) candidates.push(...versions)
      candidates.push(...(yield* entriesIn(`${harness}-settings`)))
    }

    candidates.push(...(yield* namesIn(root)).filter(name => name.startsWith(stagingPrefix)))
    const unused: UnusedHarness[] = []

    for (const entry of candidates) {
      if (inUse.has(entry) || mounted.has(`${root}/${entry}`)) continue
      const at = yield* usedAt(entry)

      if (at !== undefined && now - at > idleAfterMillis) unused.push({ entry, usedAt: at })
    }

    return unused
  })

/**
 * Removes `entry` of the Harnesses in `root` if it is still idle, and says whether it did. It is moved away first, so
 * one half deleted never passes for whole.
 */
export const removeIdleHarness = (root: string, entry: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { mtime } = yield* fs.stat(`${root}/${entry}`)
    const now = yield* Clock.currentTimeMillis

    if (!Option.exists(mtime, at => now - at.getTime() > idleAfterMillis)) return false
    const removed = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: stagingPrefix })
    yield* fs.rename(`${root}/${entry}`, `${removed}/removed`)

    return true
  }).pipe(
    Effect.scoped,
    // Another process of this Runner may have been first.
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(false))
  )

const entryVersion = (name: string) => name.slice(0, name.lastIndexOf('-'))

/**
 * The Harnesses of one Runner's Environments, kept in `directory` as their makers ship them and downloaded when an
 * Environment first needs one. `previous` names the ones set to their previous version, read for each Environment.
 */
export const makeHarnesses = (options: {
  readonly directory: string
  readonly previous: Effect.Effect<readonly PinnedHarnessId[]>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const engine = yield* Engine
    const releases = yield* HarnessReleases
    const kitmanProgram = yield* KitmanProgram
    const installing = new Map<string, Semaphore.Semaphore>()
    const cleaning = Semaphore.makeUnsafe(1)
    let kitmanEntry: string | undefined

    yield* fs.makeDirectory(options.directory, { recursive: true })
    // An Engine gives a mount's source without the links in it.
    const root = yield* fs.realPath(options.directory)
    const absolute = (entry: string) => `${root}/${entry}`

    const pinnedEntries = pinnedEntriesOf(releases)

    /** Marks `entry` as in use now; false when it is not there. */
    const touched = (entry: string) =>
      Effect.gen(function* () {
        const nowSeconds = (yield* Clock.currentTimeMillis) / 1000
        yield* fs.utimes(absolute(entry), nowSeconds, nowSeconds)

        return true
      }).pipe(Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(false)))

    /** Removes what nothing uses: neither this `kitman`, whose program is `own`, nor an Environment. */
    const removeUnused = (own: string) =>
      Effect.gen(function* () {
        const mounted = new Set(
          (yield* engine.list({})).flatMap(({ mounts = [] }) => mounts.map(({ source }) => source))
        )

        for (const { entry } of yield* unusedHarnesses({ root, releases, mounted, own }))
          yield* removeIdleHarness(root, entry)
      }).pipe(
        Effect.catch(error => Effect.logWarning('harness_versions_not_removed', { reason: error.message })),
        cleaning.withPermits(1)
      )

    /** The directory `entry`, filled by `fill` unless it is there. It appears whole, and once however many ask for it. */
    const placed = <E, R>(entry: string, fill: (directory: string, staging: string) => Effect.Effect<void, E, R>) => {
      const permit = installing.get(entry) ?? Semaphore.makeUnsafe(1)
      installing.set(entry, permit)
      const directory = absolute(entry)

      return Effect.gen(function* () {
        if (yield* touched(entry)) return directory

        yield* fs.makeDirectory(directory.slice(0, directory.lastIndexOf('/')), { recursive: true })
        const staging = yield* fs.makeTempDirectoryScoped({ directory: root, prefix: stagingPrefix })
        const filling = `${staging}/filled`
        yield* fs.makeDirectory(filling)
        yield* fill(filling, staging)
        // Any user of an Environment runs it, whatever this process's umask.
        yield* fs.chmod(filling, 0o755)

        yield* fs.rename(filling, directory).pipe(
          // Another process of this Runner may have been first.
          Effect.catch(error =>
            Effect.flatMap(fs.exists(directory), there => (there ? Effect.void : Effect.fail(error)))
          )
        )
        // Unpacking can give it the time of its archive.
        yield* touched(entry)

        return directory
      }).pipe(Effect.scoped, permit.withPermits(1))
    }

    const placedFile = (entry: string, name: string, content: Uint8Array, mode: number) =>
      placed(entry, directory =>
        Effect.gen(function* () {
          yield* fs.writeFile(`${directory}/${name}`, content)
          yield* fs.chmod(`${directory}/${name}`, mode)
        })
      )

    const install = (harness: PinnedHarnessId, wanted: HarnessVersion) =>
      Effect.gen(function* () {
        const { name } = releases[harness]
        const { version } = wanted
        const unavailable = (reason: string) => new HarnessUnavailable({ harness: name, version, reason })
        const archive = wanted.archives[process.arch]
        const entry = versionEntry(harness, wanted)

        if (archive === undefined || entry === undefined)
          return yield* unavailable(`its maker has no Linux release for ${process.arch}`)

        yield* placed(entry, (directory, staging) =>
          Effect.gen(function* () {
            const bytes = yield* downloadPinnedArchive(archive).pipe(
              Effect.catchTags({
                ArchiveUnavailable: ({ message }) => Effect.fail(unavailable(message)),
                ArchiveChanged: ({ expected, found, url }) =>
                  Effect.fail(new HarnessArchiveChanged({ harness: name, version, url, expected, found }))
              })
            )

            const download = `${staging}/archive.tar.gz`
            yield* fs.writeFile(download, bytes)

            yield* runCommand('tar', ['-xzpf', download, '-C', directory, '--no-same-owner'], {
              timeout: '5 minutes'
            }).pipe(Effect.mapError(error => unavailable(error.message)))

            if (!(yield* fs.exists(`${directory}/${archive.program}`)))
              return yield* unavailable(`its archive holds no ${archive.program}`)
          })
        )

        return { entry, version, program: archive.program }
      })

    /** The newest version of `harness` on this machine from before `wanted`, also one only an earlier `kitman` pinned. */
    const newestBefore = (harness: PinnedHarnessId, wanted: HarnessVersion) =>
      Effect.gen(function* () {
        const { current, previous }: HarnessRelease = releases[harness]

        const older = (yield* namesIn(absolute(harness)))
          .map(name => ({ entry: `${harness}/${name}`, version: entryVersion(name) }))
          .filter(
            ({ entry, version }) =>
              compareVersions(version, wanted.version) < 0 &&
              // A pinned version under another hash is one whose pin was corrected.
              (pinnedEntries.includes(entry) || ![current.version, previous.version].includes(version))
          )
          .toSorted((a, b) => compareVersions(b.version, a.version))

        const programs = [current, previous].flatMap(({ archives }) => archives[process.arch]?.program ?? [])

        for (const { entry, version } of older)
          for (const program of programs)
            if ((yield* fs.exists(absolute(`${entry}/${program}`))) && (yield* touched(entry)))
              return { entry, version, program }

        return undefined
      })

    /** `harness` at the version it is set to, or the newest one before it that is there while its maker is down. */
    const installed = (harness: PinnedHarnessId, usesPrevious: boolean) => {
      const { current, previous }: HarnessRelease = releases[harness]
      const wanted = usesPrevious ? previous : current

      return install(harness, wanted).pipe(
        Effect.catchTag('HarnessUnavailable', error =>
          Effect.gen(function* () {
            const older = yield* newestBefore(harness, wanted)

            if (older === undefined) return yield* error
            yield* Effect.logWarning('harness_older_version_used', {
              harness,
              version: older.version,
              reason: error.message
            })

            return older
          })
        )
      )
    }

    const given = (harness: PinnedHarnessId, usesPrevious: boolean) =>
      Effect.gen(function* () {
        const { entry, program, version } = yield* installed(harness, usesPrevious)
        const { updatesOff } = releases[harness]
        const mounted: MountedHarness = { version, program: `${mountRoot}/${harness}/${program}` }

        if ('env' in updatesOff) return { harness, entry, mounted, settings: [], env: updatesOff.env }

        const { content, directory, file } = updatesOff

        const source = yield* placedFile(
          settingsEntry(harness, content),
          file,
          new TextEncoder().encode(content),
          0o644
        )

        const settings: EnvironmentMount = { source, target: directory }

        return { harness, entry, mounted, settings: [settings], env: {} }
      })

    /** The entry of the `kitman` program, copied, as an update replaces the original. */
    const kitman = Effect.gen(function* () {
      if (kitmanEntry !== undefined && (yield* touched(kitmanEntry))) return kitmanEntry
      const build = absolute('kitman-build')

      if (kitmanProgram === undefined && !(yield* fs.exists(build))) return yield* new KitmanProgramMissing({ build })
      const program = yield* fs.readFile(kitmanProgram ?? build)
      const entry = `kitman/${shortHash(digestSha256(program, 'hex'))}`
      kitmanEntry = entry
      yield* placedFile(entry, 'kitman', program, 0o755)

      return entry
    })

    /** One directory with each of `entries` under the name of its Harness, or `kitman`, as hard links: no copies. */
    const placedSet = (entries: readonly string[]) =>
      placed(`${sets}/${setName(entries)}`, directory =>
        Effect.forEach(
          entries,
          entry => runCommand('cp', ['-al', absolute(entry), `${directory}/${entry.slice(0, entry.indexOf('/'))}`]),
          { discard: true }
        )
      )

    return {
      /** What an Environment for `harnesses` is created with; nothing when one of them cannot be had. */
      forEnvironment: (harnesses: readonly PinnedHarnessId[]) =>
        Effect.gen(function* () {
          const previous = yield* options.previous
          const wanted = PinnedHarnessIds.filter(harness => harnesses.includes(harness))

          const [own, all] = yield* Effect.all(
            [
              kitman,
              Effect.forEach(wanted, harness => given(harness, previous.includes(harness)), {
                // Each download is held in memory until its hash is checked.
                concurrency: 2
              })
            ],
            { concurrency: 2 }
          )

          const source = yield* placedSet([...all.map(({ entry }) => entry), own])
          yield* removeUnused(own)

          return {
            mounts: [{ source, target: mountRoot }, ...all.flatMap(({ settings }) => settings)],
            env: Object.assign({}, ...all.map(({ env }) => env)),
            harnesses: Object.fromEntries(all.map(({ harness, mounted }) => [harness, mounted])),
            kitman: `${mountRoot}/kitman/kitman`
          } satisfies EnvironmentHarnesses
        })
    }
  })
