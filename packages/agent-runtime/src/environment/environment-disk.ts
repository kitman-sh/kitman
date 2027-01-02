import { minEnvironmentDiskGib, type RunnerProblemReport, type RunnerSettings } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import type * as Scope from 'effect/Scope'
import { ChildProcessSpawner } from 'effect/process'
import { runCommand } from '../command'
import { assessDiskSpace, clampDiskMessage, describeDisks, type DiskSpace, shownGib } from '../step-containers'
import type { Environment } from './engine'
import { type EngineFiles, engineProgram } from './engine-files'
import type { PausableEngine } from './engine-pause'
import { EngineRelease } from './engine-release'
import { HarnessReleases } from './harness-releases'
import { removeIdleHarness, unusedHarnesses } from './harnesses'
import { snapshotAboutFile } from '../environment-snapshots'
import { imageStagingPrefix } from '../project-image'

const gib = 1024 ** 3

/** The bytes Environments may keep on a disk of `size` bytes: `auto` is a third of it. */
export const environmentDiskBudget = (setting: RunnerSettings['environmentDiskGib'], size: number) =>
  Math.min(size, setting === 'auto' ? Math.max(minEnvironmentDiskGib * gib, size / 3) : setting * gib)

const parts = ['snapshots', 'images', 'harnesses', 'versions', 'state'] as const

/** The bytes in each part of an Engine's directory. */
export type EnvironmentDiskUse = Readonly<Record<(typeof parts)[number], number>>

const partNames: Readonly<Record<keyof EnvironmentDiskUse, string>> = {
  snapshots: 'snapshots',
  images: 'images',
  harnesses: 'Harnesses',
  versions: 'Engine versions',
  state: 'Environments and caches'
}

const totalOf = (use: EnvironmentDiskUse) => parts.reduce((total, part) => total + use[part], 0)

/** What a Runner asks of its machine to hold its Environments to their budget. */
export type EnvironmentDiskHost = {
  /** The disk the Engine's directory is on. */
  readonly space: Effect.Effect<DiskSpace | undefined>
  readonly use: Effect.Effect<EnvironmentDiskUse | undefined>
  /** Has `space` count what was just deleted, which some filesystems free only later. */
  readonly flush: Effect.Effect<void>
  /** Has the Engine delete what it unpacked of a snapshot, unless an Environment still needs it. */
  readonly pruneUnpacked: (checksum: string) => Effect.Effect<void, Error>
}

/** The parts of `du`'s listing, which counts a file with several names once. */
const useFromDu = (listing: string, files: EngineFiles): EnvironmentDiskUse | undefined => {
  const kib = new Map(
    listing.split('\n').flatMap(line => {
      const [, amount, path] = /^(\d+)\t(.*)$/u.exec(line) ?? []

      return amount === undefined || path === undefined ? [] : [[path, Number(amount)] as const]
    })
  )

  const bytes = (part: keyof EnvironmentDiskUse) => (kib.get(files[part]) ?? 0) * 1024

  return kib.size === 0
    ? undefined
    : {
        snapshots: bytes('snapshots'),
        images: bytes('images'),
        harnesses: bytes('harnesses'),
        versions: bytes('versions'),
        state: bytes('state')
      }
}

/** This machine, for the Engine whose files are `files`; `version` is the one its service runs. */
export const environmentDiskHost = (options: {
  readonly files: EngineFiles
  readonly version: Effect.Effect<string | undefined>
  readonly space: EnvironmentDiskHost['space']
}) =>
  Effect.gen(function* () {
    const { files } = options
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { version: pinned } = yield* EngineRelease

    const run = (...command: Parameters<typeof runCommand>) =>
      Effect.provideService(runCommand(...command), ChildProcessSpawner.ChildProcessSpawner, spawner)

    return {
      space: options.space,
      use: run(
        'sh',
        // A file that goes while it looks makes `du` fail, though it counted the rest.
        ['-c', 'du -sk -- "$@" 2>/dev/null || :', 'sh', ...parts.map(part => files[part])],
        { timeout: '1 minute' }
      ).pipe(
        Effect.map(listing => useFromDu(listing, files)),
        Effect.orElseSucceed(() => undefined)
      ),
      flush: Effect.ignore(run('sync', ['-f', files.directory], { timeout: '30 seconds' })),
      pruneUnpacked: checksum =>
        Effect.flatMap(options.version, (version = pinned) =>
          run(engineProgram(files, version), ['--state-dir', files.state, 'pack', 'prune', '--artifact', checksum], {
            timeout: '2 minutes'
          })
        )
    } satisfies EnvironmentDiskHost
  })

export type EnvironmentDiskReport = {
  /** `disk_nearly_full` while the disk is, and nothing more can be deleted. */
  readonly problem: RunnerProblemReport | undefined
  /** Whether more may be kept: the disk is not nearly full, and Environments are within their budget. */
  readonly hasRoom: boolean
}

const unusedKinds = {
  paused: ['paused Environment', 'paused Environments'],
  snapshot: ['snapshot', 'snapshots'],
  /** What the Engine unpacked of one. */
  unpacked: ['snapshot copy', 'snapshot copies'],
  image: ['image', 'images'],
  /** What the Engine keeps of one it booted. */
  engineImage: ['image copy', 'image copies'],
  harness: ['Harness version', 'Harness versions'],
  engine: ['Engine version', 'Engine versions']
} as const

type UnusedKind = keyof typeof unusedKinds

/** Something no Environment uses. */
type Unused = {
  readonly kind: UnusedKind
  readonly path: string
  readonly usedAt: number
  /** Says whether it deleted it: it may be in use by now. */
  readonly remove: Effect.Effect<boolean, Error, FileSystem.FileSystem>
}

/** Kept this long after its last use: an Environment that is about to start from it may not be listed yet. */
const recentMillis = 5 * 60 * 1000

/** A build without an Environment, or an install, that went on for longer is one a crash cut off. */
const abandonedMillis = 60 * 60 * 1000

/** Measuring reads every file's size, so it is done this often while nothing is deleted. */
const measuredEveryMillis = 60 * 1000

const isHash = (name: string) => /^[a-f0-9]{64}$/u.test(name)

const enumerated = (items: readonly string[]) =>
  items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`

/**
 * Holds what a Runner's Environments keep on disk to one budget, and the disk itself from running full: deletes what no
 * Environment uses, by last use, snapshots first, then images, then Harness and Engine versions no longer pinned.
 */
export const makeEnvironmentDisk = (options: {
  readonly files: EngineFiles
  readonly engine: PausableEngine
  readonly host: EnvironmentDiskHost
  /** What it holds to now. */
  readonly settings: () => {
    readonly environmentDiskGib: RunnerSettings['environmentDiskGib']
    /** How many checks run at once, which decides how much is to be free. */
    readonly concurrency: number
  }
  /** False while another process of the Runner may use what is there, or the Engine is being switched. */
  readonly mayDelete: () => boolean
  /** The version of the Engine its service runs beside the pinned one; undefined when unknown, which keeps them all. */
  readonly versionInUse: Effect.Effect<string | undefined>
  /** Deletes the spare Environment, whose disk may build on what is to be deleted, and has none made until the scope closes. */
  readonly withheldSpare: Effect.Effect<void, never, Scope.Scope>
  /** Paused agent Environments (parked Steps and idle Run Environments) deleted before any snapshot, longest paused first. */
  readonly paused?: {
    readonly pausedAt: (environment: string) => number | undefined
    readonly remove: (environment: string) => Effect.Effect<boolean>
  }
}) =>
  Effect.gen(function* () {
    const { files, engine, host } = options
    const fs = yield* FileSystem.FileSystem
    const scope = yield* Effect.scope
    const releases = yield* HarnessReleases
    const { version: pinnedVersion } = yield* EngineRelease
    const engineCache = `${files.state}/.cache`

    let looking: Fiber.Fiber<void> | undefined
    let size: number | undefined
    let measured: { readonly at: number; readonly use: EnvironmentDiskUse | undefined } | undefined
    let report: EnvironmentDiskReport = { problem: undefined, hasRoom: true }
    /** What was deleted since there last was room. */
    const deleted = new Map<UnusedKind, number>()
    /** When each paused Environment without a recorded `pausedAt` was first seen paused. */
    const firstSeenPaused = new Map<string, number>()

    /** It answers at once, or is away: a launch may wait for this. */
    const listed = Effect.timeout(engine.engine.list({}), '5 seconds')

    const namesIn = (directory: string) =>
      fs.readDirectory(directory).pipe(Effect.orElseSucceed((): readonly string[] => []))

    /** When any of `paths` was last used; undefined when none is there. */
    const lastUse = (paths: readonly string[]) =>
      Effect.map(
        Effect.forEach(paths, path =>
          fs.stat(path).pipe(
            Effect.map(({ mtime }) => Option.toArray(mtime).map(at => at.getTime())),
            Effect.orElseSucceed((): number[] => [])
          )
        ),
        times => (times.flat().length === 0 ? undefined : Math.max(...times.flat()))
      )

    const unusedIf = (
      kind: UnusedKind,
      path: string,
      idleFor: number,
      {
        at = [path],
        remove = Effect.as(fs.remove(path, { recursive: true, force: true }), true)
      }: {
        /** What its last use shows on. */
        readonly at?: readonly string[]
        readonly remove?: Unused['remove']
      } = {}
    ) =>
      Effect.gen(function* () {
        const usedAt = yield* lastUse(at)
        const now = yield* Clock.currentTimeMillis

        return usedAt === undefined || now - usedAt < idleFor ? [] : [{ kind, path, usedAt, remove } satisfies Unused]
      })

    /** What is unused in the group `directory`, by what `unused` says of each entry's path and name. */
    const eachIn = <R>(
      directory: string,
      unused: (path: string, name: string) => Effect.Effect<readonly Unused[], never, R>
    ) =>
      Effect.gen(function* () {
        const found = yield* Effect.forEach(yield* namesIn(directory), name => unused(`${directory}/${name}`, name))

        return found.flat()
      })

    const unusedSnapshots = (isLive: (repoBindingId: string) => boolean) =>
      Effect.gen(function* () {
        const saved = yield* eachIn(files.snapshots, workspace =>
          eachIn(workspace, (repository, repoBindingId) =>
            isLive(repoBindingId)
              ? Effect.succeed([])
              : eachIn(repository, path =>
                  Effect.gen(function* () {
                    const isWhole = yield* Effect.orElseSucceed(fs.exists(`${path}/${snapshotAboutFile}`), () => true)

                    return yield* unusedIf('snapshot', path, isWhole ? recentMillis : abandonedMillis)
                  })
                )
          )
        )

        // An Environment has its own links to the files it was restored with.
        const unpacked = yield* eachIn(`${engineCache}/smolvm/vms/_shared`, (path, name) =>
          /^[a-f0-9]{8}$/u.test(name)
            ? unusedIf('unpacked', path, recentMillis, {
                at: [path, `${path}.artifact-sha256`],
                remove: Effect.andThen(
                  host.pruneUnpacked(name),
                  Effect.map(fs.exists(path), isThere => !isThere)
                )
              })
            : Effect.succeed([])
        )

        return [...saved, ...unpacked]
      })

    /** Deletes one of the Engine's own images, which a machine's disk may build on, while there is no machine. */
    const removeEngineImage = (path: string, name: string) =>
      engine.whilePaused(
        Effect.gen(function* () {
          if (engine.launching().length > 0 || (yield* listed).length > 0) return false
          // The Engine finishes deleting one under this name, and never boots it.
          const removed = `${path.slice(0, -name.length)}.evicting-${name}`
          yield* fs.rename(path, removed)
          yield* fs.remove(removed, { recursive: true, force: true })

          return true
        })
      )

    const unusedImages = (isLive: (repoBindingId: string) => boolean, noneLives: boolean) =>
      Effect.gen(function* () {
        const ofProjects = yield* eachIn(`${files.images}/projects`, (repository, repoBindingId) =>
          isLive(repoBindingId)
            ? Effect.succeed([])
            : eachIn(repository, (path, name) => {
                if (name.endsWith('.tar')) return unusedIf('image', path, recentMillis)

                return name.startsWith(imageStagingPrefix)
                  ? unusedIf('image', path, abandonedMillis)
                  : Effect.succeed([])
              })
        )

        const ofEngine = yield* Effect.forEach(
          noneLives ? [`${engineCache}/smolvm/image-seeds`, `${engineCache}/smolvm-image-archives`] : [],
          directory =>
            eachIn(directory, (path, name) =>
              isHash(name)
                ? Effect.flatMap(namesIn(path), held =>
                    unusedIf('engineImage', path, recentMillis, {
                      at: [path, ...held.map(file => `${path}/${file}`)],
                      remove: removeEngineImage(path, name)
                    })
                  )
                : Effect.succeed([])
            )
        )

        return [...ofProjects, ...ofEngine.flat()]
      })

    const unusedVersions = (environments: readonly Environment[], noneLives: boolean) =>
      Effect.gen(function* () {
        const root = yield* Effect.orElseSucceed(fs.realPath(files.harnesses), () => files.harnesses)
        const mounted = new Set(environments.flatMap(({ mounts = [] }) => mounts.map(({ source }) => source)))

        const harnesses = yield* unusedHarnesses({ root, releases, mounted }).pipe(
          Effect.catch(({ message }) => Effect.as(Effect.logWarning('unused_harnesses_not_found', message), []))
        )

        const inUse = noneLives ? yield* options.versionInUse : undefined

        const engines =
          inUse === undefined
            ? []
            : yield* eachIn(files.versions, (path, name) =>
                name === pinnedVersion || name === inUse
                  ? Effect.succeed([])
                  : unusedIf('engine', path, abandonedMillis)
              )

        return [
          ...harnesses.map(({ entry, usedAt }): Unused => ({
            kind: 'harness',
            path: `${root}/${entry}`,
            usedAt,
            remove: removeIdleHarness(root, entry)
          })),
          ...engines
        ]
      })

    const pausedEnvironments = (environments: readonly Environment[]) =>
      Effect.gen(function* () {
        const paused = options.paused

        if (paused === undefined) return []
        const now = yield* Clock.currentTimeMillis
        const candidates = environments.filter(env => env.work.kind === 'agent' && env.state === 'paused')
        const candidateIds = new Set(candidates.map(({ id }) => id))

        for (const id of firstSeenPaused.keys()) if (!candidateIds.has(id)) firstSeenPaused.delete(id)

        return candidates.map((env): Unused => {
          const recorded = paused.pausedAt(env.id)
          const usedAt = recorded ?? firstSeenPaused.get(env.id) ?? now

          if (recorded === undefined && !firstSeenPaused.has(env.id)) firstSeenPaused.set(env.id, now)

          return {
            kind: 'paused',
            path: env.id,
            usedAt,
            remove: paused.remove(env.id)
          }
        })
      })

    /** What to delete next, but for what is in `kept`; fails while the Engine does not say what is in use. */
    const nextUnused = (kept: ReadonlySet<string>) =>
      Effect.gen(function* () {
        // Before the list, which may miss one that is on its way.
        const launching = engine.launching()
        const environments = yield* listed

        const live = new Set([...launching, ...environments.map(({ work }) => work)].map(work => work?.repoBindingId))

        const isLive = (repoBindingId: string) => live.has(repoBindingId)
        const noneLives = live.size === 0

        for (const group of [
          pausedEnvironments(environments),
          unusedSnapshots(isLive),
          unusedImages(isLive, noneLives),
          unusedVersions(environments, noneLives)
        ]) {
          const [oldest] = (yield* group)
            .filter(({ path }) => !kept.has(path))
            .toSorted((a, b) => a.usedAt - b.usedAt || a.path.localeCompare(b.path))

          if (oldest !== undefined) return oldest
        }

        return undefined
      })

    const measure = (anew: boolean) =>
      Effect.gen(function* () {
        const space = yield* host.space

        if (space === undefined) return undefined
        const at = yield* Clock.currentTimeMillis
        size = space.size

        if (anew || measured === undefined || at - measured.at >= measuredEveryMillis)
          measured = { at, use: yield* host.use }

        const { environmentDiskGib, concurrency } = options.settings()
        const used = measured.use === undefined ? 0 : totalOf(measured.use)

        return {
          space,
          use: measured.use,
          isNearlyFull: assessDiskSpace([space], concurrency).tier !== 'ok',
          isOverBudget: used > environmentDiskBudget(environmentDiskGib, space.size)
        }
      })

    const problemOf = (
      { space, use }: { readonly space: DiskSpace; readonly use: EnvironmentDiskUse | undefined },
      couldLook: boolean
    ): RunnerProblemReport => {
      const counts = [...deleted].map(([kind, count]) => `${count} ${unusedKinds[kind][count === 1 ? 0 : 1]}`)

      const did =
        counts.length > 0
          ? `It deleted ${enumerated(counts)}.`
          : couldLook
            ? 'It found nothing unused to delete.'
            : 'It deleted nothing, as it cannot tell now what is in use.'

      const room =
        use === undefined
          ? []
          : [
              ...parts.map(part => ({ name: partNames[part], bytes: use[part] })),
              { name: 'other files on that disk', bytes: space.size - space.available - totalOf(use) }
            ]
              .filter(({ bytes }) => bytes >= gib / 10)
              .toSorted((a, b) => b.bytes - a.bytes)
              // More would not fit in a Problem.
              .slice(0, 4)
              .map(({ name, bytes }) => `${name} ${shownGib(bytes)}`)

      return {
        code: 'disk_nearly_full',
        message: clampDiskMessage(
          [
            `The disk is nearly full, so this Runner starts no new work in VMs until there is room: ${describeDisks([space])}.`,
            did,
            ...(room.length === 0 ? [] : [`What still takes room: ${enumerated(room)}.`])
          ].join(' ')
        ),
        fix: "Delete other files on that disk, or give the Runner's host a larger one. The Runner goes on by itself once there is room."
      }
    }

    /** Deletes what is unused until there is room, or nothing of it is left. */
    const look = Effect.gen(function* () {
      const tried = new Set<string>()
      let couldLook = options.mayDelete()
      let now = yield* measure(false)

      const makesRoom = () =>
        couldLook && options.mayDelete() && now !== undefined && (now.isNearlyFull || now.isOverBudget)

      if (makesRoom()) yield* options.withheldSpare

      while (makesRoom()) {
        const unused = yield* nextUnused(tried).pipe(
          Effect.catch(({ message }) =>
            Effect.gen(function* () {
              couldLook = false
              yield* Effect.logWarning('unused_environment_files_not_found', message)

              return undefined
            })
          )
        )

        if (unused === undefined) break
        const { kind, path, remove } = unused
        tried.add(path)

        const isGone = yield* remove.pipe(
          Effect.catch(({ message }) =>
            Effect.as(Effect.logWarning('unused_environment_files_not_deleted', { path, reason: message }), false)
          )
        )

        if (!isGone) continue
        deleted.set(kind, (deleted.get(kind) ?? 0) + 1)
        yield* Effect.logInfo('unused_environment_files_deleted', { kind, path })
        yield* host.flush
        now = yield* measure(true)
      }

      if (now === undefined) {
        report = { problem: undefined, hasRoom: true }

        return
      }

      report = {
        problem: now.isNearlyFull ? problemOf(now, couldLook) : undefined,
        hasRoom: !now.isNearlyFull && !now.isOverBudget
      }

      if (!now.isNearlyFull) deleted.clear()
    }).pipe(
      Effect.scoped,
      Effect.catchCause(cause => Effect.logWarning('environment_disk_not_looked_at', cause)),
      Effect.provideService(FileSystem.FileSystem, fs)
    )

    return {
      /** Looks at the disk and makes room. Deleting much outlasts a heartbeat, so it goes on after this returns. */
      check: Effect.gen(function* () {
        if (looking === undefined || looking.pollUnsafe() !== undefined) looking = yield* Effect.forkIn(look, scope)

        yield* Effect.timeoutOption(Fiber.await(looking), '5 seconds')
      }),
      /** What it last found. */
      report: () => report,
      /** The GiB `setting` comes to on this disk; undefined before it is measured. */
      budgetGib: (setting: RunnerSettings['environmentDiskGib']) =>
        size === undefined ? undefined : Math.floor((environmentDiskBudget(setting, size) / gib) * 100) / 100
    }
  })

export type EnvironmentDisk = Effect.Success<ReturnType<typeof makeEnvironmentDisk>>
