import { sha256Hex } from '@kitman/core'
import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import type * as Context from 'effect/Context'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import type { ChildProcessSpawner } from 'effect/process'
import { cpus } from 'node:os'
import { CheckPostgresImage } from './check-postgres-container'
import { gitIn } from './checkout-git'
import type { EngineValue, EnvironmentImage } from './environment/engine'
import { miseConfigFiles, type SetupStep } from './repository-conventions'
import { lockfileHashAtRevision } from './warm-bases'

type HostServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/** Whose a snapshot is: it is offered to no other RepoBinding, not even one of the same repository, nor Workspace. */
export type SnapshotOwner = { readonly workspaceId: string; readonly repoBindingId: string }

/** A Postgres that runs in an Environment's Docker. */
export const RunningPostgres = Schema.Struct({
  id: Schema.String,
  container: Schema.String,
  hostPort: Schema.Int,
  user: Schema.String,
  password: Schema.String
})

export type RunningPostgres = typeof RunningPostgres.Type

const SnapshotContent = Schema.Struct({
  /** The commit its checkout is at. */
  revision: Schema.String,
  /** The names of the Git LFS objects its repository has. */
  lfsObjects: Schema.Array(Schema.String),
  /** Healthy when it was saved, and not yet used. */
  postgres: Schema.optionalKey(RunningPostgres),
  /** Runtime identity and size fields recorded when saved, so agent Steps can match across sizes. */
  imageDigest: Schema.optionalKey(Schema.String),
  engineVersion: Schema.optionalKey(Schema.String),
  cpuModel: Schema.optionalKey(Schema.String),
  layout: Schema.optionalKey(Schema.Int),
  cpus: Schema.optionalKey(Schema.Int),
  memoryGiB: Schema.optionalKey(Schema.Int)
})

/** What an Environment that starts from a snapshot finds in it. */
export type SnapshotContent = typeof SnapshotContent.Type

const SnapshotKey = Schema.Struct({
  /** Of all but the size. */
  madeOf: Schema.String,
  /** The Engine gives what it restores the size it was saved with. */
  size: Schema.String
})

/** Names all that an Environment and a snapshot must have in common for the one to start from the other. */
export type SnapshotKey = typeof SnapshotKey.Type

const About = Schema.fromJsonString(Schema.Struct({ key: SnapshotKey, content: SnapshotContent }))

export type Snapshot = SnapshotContent & {
  /** What the Engine saved. */
  readonly file: string
  readonly directory: string
}

/** How long a build that failed, as when a registry was away, is not tried again. */
export const snapshotRetryTime = Duration.hours(1)

/** How often in a row an Environment may start from a snapshot and be of no use before another snapshot is built. */
const unusableInARow = 3

/** No snapshot will come of the base branch until it changes. */
export class SnapshotNotMade extends Data.TaggedError('SnapshotNotMade')<{
  readonly reason: string
}> {
  override get message() {
    return this.reason
  }
}

/** The Secret that `steps` of a setup name, if any does: by a reference to it, or by one of the `names` a check has it by. */
export const secretNamedIn = (steps: readonly SetupStep[], names: readonly string[]) => {
  const text = steps.map(({ command }) => command).join('\n')

  return /secret:\/\/[^\s'"]+/u.exec(text)?.[0] ?? names.find(name => text.split(/[^A-Za-z0-9_]+/u).includes(name))
}

/** The files beside its own that mise reads the versions of a directory's tools from. */
const versionFiles = [
  '.tool-versions',
  'mise.lock',
  '.config/mise/conf.d',
  '.bazelversion',
  '.bun-version',
  '.crystal-version',
  '.deno-version',
  '.exenv-version',
  '.go-version',
  '.java-version',
  '.sdkmanrc',
  '.node-version',
  '.nvmrc',
  '.opentofu-version',
  '.packer-version',
  '.perl-version',
  '.python-version',
  '.python-versions',
  '.ruby-version',
  '.swift-version',
  '.terraform-version',
  '.terragrunt-version',
  '.yvmrc',
  '.zig-version',
  'global.json',
  'rust-toolchain',
  'rust-toolchain.toml'
]

const devcontainerFiles = ['.devcontainer/devcontainer.json', '.devcontainer.json']

const digestOf = (value: Schema.Json) => sha256Hex(encodeUnknownJsonStringSync(value))

/** The part of a snapshot's key that the base branch decides, by its commit `revision` in the Runner's `clone`. */
export const snapshotBase = (base: {
  readonly clone: string
  readonly revision: string
  readonly setup: SetupStep | undefined
  /** Where its setup and checks run, from the checkout's root. */
  readonly directories: readonly string[]
  readonly services: readonly { readonly kind: 'postgres'; readonly checks: readonly string[] }[]
  /** The names its checks have Secrets by: `setup` may name one it did not before. */
  readonly secrets: readonly string[]
}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const { clone, revision, setup, services, secrets } = base

    /** What git names the content of those of `files` that the commit has. */
    const named = (files: readonly string[]) =>
      gitIn(clone).with({ timeout: '30 seconds' })('ls-tree', '-z', revision, '--', ...files)

    // mise reads them from a directory up to the root.
    const read = new Set(['.'])

    for (const directory of base.directories)
      for (let at = path.normalize(directory); at !== '.' && !at.startsWith('..'); at = path.dirname(at)) read.add(at)

    return {
      revision,
      setup: digestOf(setup ?? (yield* named(devcontainerFiles))),
      lockfiles: (yield* lockfileHashAtRevision(clone, revision)) ?? '',
      versions: digestOf(
        yield* named(
          [...read].toSorted().flatMap(at => [...miseConfigFiles, ...versionFiles].map(file => path.join(at, file)))
        )
      ),
      services: digestOf(services.map(({ kind, checks }) => ({ kind, checks, image: CheckPostgresImage }))),
      secrets: digestOf(secrets.toSorted())
    }
  })

export type SnapshotBase = Effect.Success<ReturnType<typeof snapshotBase>>

/** Changes with where Kitman puts what it brings into an Environment, so that no snapshot from before is used. */
const layout = 1

/** Images built on this machine, by what identifies the file they were read from. */
const archiveDigests = new Map<string, string>()

/** The digest of an image's content: the name of Kitman's own archive holds none. */
const imageDigest = (image: EnvironmentImage) =>
  Effect.gen(function* () {
    const named = /(?:@sha256:([a-f0-9]{64})|\/([a-f0-9]{64})\.tar)$/u.exec(image)?.slice(1).find(Boolean)

    if (named !== undefined) return named
    const fs = yield* FileSystem.FileSystem
    const { ino, mtime, size } = yield* fs.stat(image)
    const file = `${image} ${Option.getOrUndefined(ino)} ${Option.getOrUndefined(mtime)?.getTime()} ${size}`
    const known = archiveDigests.get(file)

    if (known !== undefined) return known
    const hasher = new Bun.CryptoHasher('sha256')
    yield* Stream.runForEach(fs.stream(image), chunk => Effect.sync(() => void hasher.update(chunk)))
    const digest = hasher.digest('hex')
    archiveDigests.set(file, digest)

    return digest
  })

/** The runtime identity and size fields shared by a snapshot key and its `about.json` content. */
export const snapshotIdentity = (made: {
  readonly engine: Pick<EngineValue, 'version'>
  readonly image: EnvironmentImage
  readonly size: { readonly cpus: number; readonly memory: number }
}) =>
  Effect.gen(function* () {
    return {
      imageDigest: yield* imageDigest(made.image),
      engineVersion: yield* made.engine.version,
      cpuModel: cpus()[0]?.model ?? '',
      layout,
      cpus: made.size.cpus,
      memoryGiB: made.size.memory
    }
  })

export const snapshotKey = (made: {
  readonly engine: EngineValue
  readonly owner: SnapshotOwner
  readonly image: EnvironmentImage
  readonly size: { readonly cpus: number; readonly memory: number }
  readonly base: SnapshotBase
}) =>
  Effect.gen(function* () {
    const { owner, size, base } = made
    const identity = yield* snapshotIdentity(made)

    return {
      madeOf: digestOf([
        identity.layout,
        owner.workspaceId,
        owner.repoBindingId,
        identity.imageDigest,
        base.setup,
        base.lockfiles,
        base.versions,
        base.services,
        base.secrets,
        identity.engineVersion,
        identity.cpuModel
      ]),
      size: `${size.cpus} CPUs, ${size.memory} GiB`
    } satisfies SnapshotKey
  })

/** Written last, so a directory without one is of a build that did not end. */
export const snapshotAboutFile = 'about.json'

export type EnvironmentSnapshots = Effect.Success<ReturnType<typeof makeEnvironmentSnapshots>>

/**
 * The snapshots of a Runner in `directory`, at most one of each size for each owner, built in the background until the
 * scope closes. One process has one of these.
 */
export const makeEnvironmentSnapshots = ({
  directory,
  isAlone = () => true,
  hasRoom = () => true,
  engine
}: {
  readonly directory: string
  /** Whether no other process of the Runner uses `directory`: a build deletes what another may still be saving there. */
  readonly isAlone?: () => boolean
  /** Whether the disk takes another: with none, an Environment starts from its image. */
  readonly hasRoom?: () => boolean
  /** Supplies the running Engine version when matching kept snapshots across sizes for agent Steps. */
  readonly engine?: Pick<EngineValue, 'version'>
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const scope = yield* Effect.scope
    const services = yield* Effect.context<HostServices>()
    const runners: (work: Context.Context<never>) => typeof services = () => services
    const building = new Set<string>()
    /** What each owner's last build of a size was of, when it came to nothing, and until when another is not tried. */
    const futile = new Map<string, { readonly of: string; readonly until: number }>()

    /** How often in a row each snapshot, by its directory, was started from in vain. */
    const inVain = new Map<string, number>()

    const directoryOf = ({ workspaceId, repoBindingId }: SnapshotOwner) =>
      path.join(directory, workspaceId, repoBindingId)

    const remove = (at: string) => Effect.ignore(fs.remove(at, { recursive: true, force: true }))

    /** Deletes one the Engine refused, or that is of no use. */
    const refuse = (snapshot: Snapshot, reason: string) =>
      Effect.gen(function* () {
        inVain.delete(snapshot.directory)
        yield* Effect.logWarning('environment_snapshot_refused', { snapshot: snapshot.directory, reason })
        yield* remove(snapshot.directory)
      })

    const entriesOf = (at: string) => fs.readDirectory(at).pipe(Effect.orElseSucceed((): readonly string[] => []))

    /** What the snapshot in `entry` says of itself, if it is whole. */
    const aboutOf = (entry: string) =>
      fs
        .readFileString(path.join(entry, snapshotAboutFile))
        .pipe(Effect.flatMap(Schema.decodeEffect(About)), Effect.option)

    /** Deletes what `owner` has, but for those that differ from `key` only in size. */
    const makeWay = (owner: SnapshotOwner, key: SnapshotKey) =>
      Effect.gen(function* () {
        const at = directoryOf(owner)

        for (const name of yield* entriesOf(at)) {
          const entry = path.join(at, name)
          const about = yield* aboutOf(entry)

          const isOfAnotherSize =
            Option.isSome(about) && about.value.key.madeOf === key.madeOf && about.value.key.size !== key.size

          if (!isOfAnotherSize) yield* remove(entry)
        }
      })

    return {
      /** The one of `owner` that has `key`. */
      find: (owner: SnapshotOwner, key: SnapshotKey) =>
        Effect.gen(function* () {
          const at = directoryOf(owner)

          for (const name of yield* entriesOf(at)) {
            const found = path.join(at, name)

            const about = yield* aboutOf(found)

            if (Option.isSome(about) && about.value.key.madeOf === key.madeOf && about.value.key.size === key.size) {
              const nowSeconds = (yield* Clock.currentTimeMillis) / 1000
              // Those used last are the last to be deleted for room.
              yield* Effect.ignore(fs.utimes(found, nowSeconds, nowSeconds))

              return {
                ...about.value.content,
                file: path.join(found, 'snapshot'),
                directory: found
              } satisfies Snapshot
            }
          }

          return undefined
        }),
      /**
       * Finds the best kept snapshot under `owner` for an agent Step without scanning across Workspaces or triggering
       * builds. Matches all four runtime identity fields, prefers an exact `{ cpus, memory }` match, and otherwise
       * picks the most recently modified snapshot within `1 <= cpus <= like.cpus` and `2 <= memoryGiB <= like.memory`.
       */
      findExistingForStep: (
        owner: SnapshotOwner,
        like: { readonly image: EnvironmentImage; readonly cpus: number; readonly memory: number }
      ) =>
        Effect.gen(function* () {
          if (engine === undefined) return undefined

          const wantedDigest = yield* imageDigest(like.image)
          const wantedEngineVersion = yield* engine.version
          const wantedCpuModel = cpus()[0]?.model ?? ''
          const at = directoryOf(owner)

          let best:
            | {
                readonly found: string
                readonly content: SnapshotContent
                readonly isExact: boolean
                readonly mtimeMs: number
              }
            | undefined

          for (const name of yield* entriesOf(at)) {
            const found = path.join(at, name)
            const about = yield* aboutOf(found)

            if (Option.isNone(about)) continue

            const { content } = about.value

            if (
              content.imageDigest === undefined ||
              content.engineVersion === undefined ||
              content.cpuModel === undefined ||
              content.layout === undefined ||
              content.cpus === undefined ||
              content.memoryGiB === undefined
            )
              continue

            if (
              content.imageDigest !== wantedDigest ||
              content.engineVersion !== wantedEngineVersion ||
              content.cpuModel !== wantedCpuModel ||
              content.layout !== layout
            )
              continue

            if (
              content.cpus < 1 ||
              content.cpus > like.cpus ||
              content.memoryGiB < 2 ||
              content.memoryGiB > like.memory
            )
              continue

            const isExact = content.cpus === like.cpus && content.memoryGiB === like.memory

            const mtimeMs = yield* fs.stat(found).pipe(
              Effect.map(info => Option.getOrUndefined(info.mtime)?.getTime() ?? 0),
              Effect.orElseSucceed(() => 0)
            )

            const isBetter =
              best === undefined || (isExact && !best.isExact) || (isExact === best.isExact && mtimeMs > best.mtimeMs)

            if (isBetter) best = { found, content, isExact, mtimeMs }
          }

          if (best === undefined) return undefined

          const nowSeconds = (yield* Clock.currentTimeMillis) / 1000
          // Those used last are the last to be deleted for room.
          yield* Effect.ignore(fs.utimes(best.found, nowSeconds, nowSeconds))

          return {
            ...best.content,
            file: path.join(best.found, 'snapshot'),
            directory: best.found
          } satisfies Snapshot
        }).pipe(
          Effect.catch(({ message }) =>
            Effect.as(
              Effect.logWarning('environment_snapshot_not_looked_for', { ...owner, reason: message }),
              undefined
            )
          )
        ),
      refuse,
      /** Notes that the checks could start from one. */
      used: (snapshot: Snapshot) => Effect.sync(() => void inVain.delete(snapshot.directory)),
      /**
       * Notes that an Environment started from one and the checks could not use it, which may pass. Deletes it, and gives
       * true, once that happened `unusableInARow` times.
       */
      unusable: (snapshot: Snapshot, reason: string) =>
        Effect.gen(function* () {
          const times = (inVain.get(snapshot.directory) ?? 0) + 1

          if (times >= unusableInARow) return yield* Effect.as(refuse(snapshot, reason), true)
          inVain.set(snapshot.directory, times)
          yield* Effect.logWarning('environment_snapshot_not_used', { snapshot: snapshot.directory, reason })

          return false
        }),
      /**
       * Has `build` save a snapshot to the file it is given, in the background, in place of all that `owner` has but
       * those of other sizes that `key` otherwise names. Does nothing beside another process of the Runner, without
       * room, while one is being built for `owner`, or once a build of the same came to nothing: for good after a
       * `SnapshotNotMade`, and for `snapshotRetryTime` after any other failure.
       */
      build: (
        owner: SnapshotOwner,
        key: SnapshotKey,
        revision: string,
        build: (file: string) => Effect.Effect<SnapshotContent, Error, HostServices>
      ) =>
        Effect.gen(function* () {
          const at = directoryOf(owner)
          const of = `${key.madeOf} ${revision}`
          const ofSize = `${at} ${key.size}`
          const failed = futile.get(ofSize)
          const now = yield* Clock.currentTimeMillis

          if (!isAlone() || !hasRoom() || building.has(at) || (failed?.of === of && now < failed.until)) return
          building.add(at)

          const holdOff = (error?: Error) =>
            Effect.map(Clock.currentTimeMillis, failedAt => {
              const until =
                error instanceof SnapshotNotMade
                  ? Number.POSITIVE_INFINITY
                  : failedAt + Duration.toMillis(snapshotRetryTime)

              futile.set(ofSize, { of, until })
            })

          yield* Effect.gen(function* () {
            yield* fs.makeDirectory(at, { recursive: true, mode: 0o700 })

            yield* makeWay(owner, key)

            const made = yield* fs.makeTempDirectory({ directory: at, prefix: 'snapshot-' })

            yield* Effect.gen(function* () {
              const content = yield* build(path.join(made, 'snapshot'))
              yield* fs.writeFileString(
                path.join(made, snapshotAboutFile),
                yield* Schema.encodeEffect(About)({ key, content })
              )
            }).pipe(Effect.onError(() => remove(made)))

            yield* Effect.logInfo('environment_snapshot_built', { ...owner, revision })
          }).pipe(
            Effect.catch(error =>
              Effect.andThen(
                holdOff(error),
                Effect.logWarning('environment_snapshot_not_built', { ...owner, reason: error.message })
              )
            ),
            Effect.catchDefect(defect =>
              Effect.andThen(holdOff(), Effect.logError('environment_snapshot_not_built', defect))
            ),
            Effect.ensuring(Effect.sync(() => building.delete(at))),
            // Nothing of the work it is built beside, which may end first.
            Effect.updateContext(runners),
            Effect.forkIn(scope),
            Effect.asVoid
          )
        })
    }
  })
