import { buildKit, writeKit, type KitBuild } from '@kitman-sh/sdk/build'
import { digestSha512 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { npmRegistryAt } from '@kitman/core/npm-registry'
import { npmKitVersions } from '@kitman/db'
import { and, eq } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { KitmanDb } from './db'

/** A Kit project to build and publish: its `kitman.config.ts` and any other files, by path. */
export type FixtureKit = {
  readonly name: string
  readonly version: string
  readonly config: string
  readonly files?: Readonly<Record<string, string>>
  /** Stands in for the Runner protocol the build names, as an older kitman's build would. */
  readonly protocolVersion?: number
  /** The Kitman release its SDK names, as a published SDK does. */
  readonly kitman?: string
  /** Stands in for the host Steps an older SDK names. */
  readonly hostSteps?: readonly string[]
  /** As a bundle built before Loops named their requirements. */
  readonly legacy?: boolean
  /** Stands in for the declarations a newer kitman's build writes, such as one naming a host Step this Kitman lacks. */
  readonly declarations?: (built: KitBuild['declarations']) => KitBuild['declarations']
}

type DistTag = 'latest' | 'next'

type Index = { latest?: string; next?: string; versions: Record<string, Record<string, string>> }

const sdk = Effect.map(Path.Path, path => path.resolve(import.meta.dirname, '../../sdk'))

const run = (command: string, args: readonly string[], cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const exit = yield* spawner.exitCode(ChildProcess.make(command, args, { cwd }))

    if (exit !== 0) return yield* Effect.die(new Error(`${command} ${args.join(' ')} exited ${exit} in ${cwd}`))
  })

/**
 * A local npm registry over real HTTP: Kits are built with `buildKit`, written as `kitman kit build` writes them, and
 * packed into tarballs whose integrity npm would report. It stops with the scope, or with this process.
 */
export const fakeNpmRegistry = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const served = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-npm-registry-' })
  const indexes = new Map<string, Index>()

  const server = yield* spawner.spawn(
    ChildProcess.make('bun', [path.join(yield* sdk, '../application/fixtures/npm-registry.ts'), served], {
      stderr: 'inherit'
    })
  )

  const listening = yield* server.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead)

  const { port } = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Struct({ port: Schema.Finite })))(
    Option.getOrElse(listening, () => '')
  ).pipe(Effect.orDie)

  const base = `http://127.0.0.1:${port}`

  const writeIndex = (name: string, index: Index) => {
    indexes.set(name, index)

    return fs.writeFileString(path.join(served, `${encodeURIComponent(name)}.json`), encodeJsonStringSync(index))
  }

  /** Packs `directory` as npm does, under `package/`, and tags it `tag`: `next` for a prerelease, else `latest`. */
  const pack = (
    name: string,
    version: string,
    directory: string,
    entries: readonly string[],
    tag: DistTag = version.includes('-') ? 'next' : 'latest'
  ) =>
    Effect.gen(function* () {
      const staging = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-npm-pack-' })

      yield* fs.makeDirectory(path.join(staging, 'package'))

      for (const entry of entries) yield* fs.copy(path.join(directory, entry), path.join(staging, 'package', entry))

      yield* run('tar', ['-czf', 'package.tgz', 'package'], staging)

      const tarball = yield* fs.readFile(path.join(staging, 'package.tgz'))

      yield* fs.writeFile(path.join(served, `${encodeURIComponent(name)}@${version}.tgz`), tarball)
      yield* writeIndex(name, {
        ...indexes.get(name),
        [tag]: version,
        versions: {
          ...indexes.get(name)?.versions,
          [version]: { integrity: `sha512-${digestSha512(tarball, 'base64')}` }
        }
      })
    }).pipe(Effect.scoped)

  const setDist = (name: string, version: string, dist: (tarball: Uint8Array) => Record<string, string>) =>
    Effect.gen(function* () {
      const index = indexes.get(name)

      if (index === undefined) return

      const tarball = yield* fs.readFile(path.join(served, `${encodeURIComponent(name)}@${version}.tgz`))

      yield* writeIndex(name, { ...index, versions: { ...index.versions, [version]: dist(tarball) } })
    }).pipe(Effect.orDie)

  return {
    url: base,
    /** The NpmRegistry service reading this registry. */
    registry: npmRegistryAt(base),
    /** Builds and publishes a Kit. */
    publish: (kit: FixtureKit, tag?: DistTag) =>
      Effect.gen(function* () {
        const root = yield* sdk
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-npm-kit-' })

        const files = {
          'package.json': encodeJsonStringSync({ name: kit.name, version: kit.version, type: 'module' }),
          'kitman.config.ts': kit.config,
          ...kit.files
        }

        for (const [file, content] of Object.entries(files)) {
          yield* fs.makeDirectory(path.dirname(path.join(directory, file)), { recursive: true })
          yield* fs.writeFileString(path.join(directory, file), content)
        }

        yield* fs.makeDirectory(path.join(directory, 'node_modules/@kitman-sh'), { recursive: true })
        yield* fs.symlink(root, path.join(directory, 'node_modules/@kitman-sh/sdk'))
        yield* fs.symlink(
          yield* fs.realPath(path.join(root, 'node_modules/effect')),
          path.join(directory, 'node_modules/effect')
        )

        const built = yield* buildKit(directory, kit.kitman === undefined ? {} : { kitman: kit.kitman }).pipe(
          Effect.orDie
        )

        const declarations = kit.declarations?.(built.declarations) ?? built.declarations

        yield* writeKit(
          directory,
          {
            ...built,
            protocolVersion: kit.protocolVersion ?? built.protocolVersion,
            declarations: {
              ...declarations,
              loops: declarations.loops.map(({ requires, ...loop }) =>
                kit.legacy === true || requires === undefined
                  ? loop
                  : {
                      ...loop,
                      requires: kit.hostSteps === undefined ? requires : { ...requires, hostSteps: kit.hostSteps }
                    }
              )
            }
          },
          path.join(directory, 'dist/kit')
        ).pipe(Effect.orDie)
        yield* pack(kit.name, kit.version, directory, ['package.json', 'dist'], tag)

        return built
      }).pipe(Effect.scoped),
    /** Publishes a package with only these files, as a package that is no Kit would be. */
    publishFiles: (name: string, version: string, files: Readonly<Record<string, string>>) =>
      Effect.gen(function* () {
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-npm-files-' })

        for (const [file, content] of Object.entries(files)) {
          yield* fs.makeDirectory(path.dirname(path.join(directory, file)), { recursive: true })
          yield* fs.writeFileString(path.join(directory, file), content)
        }

        yield* pack(name, version, directory, Object.keys(files))
      }).pipe(Effect.scoped),
    /** Publishes `tarball` as it is, with npm's integrity of it. */
    publishTarball: (name: string, version: string, tarball: Uint8Array) =>
      Effect.andThen(
        fs.writeFile(path.join(served, `${encodeURIComponent(name)}@${version}.tgz`), tarball),
        writeIndex(name, {
          latest: version,
          versions: { [version]: { integrity: `sha512-${digestSha512(tarball, 'base64')}` } }
        })
      ),
    tarball: (name: string, version: string) =>
      fs.readFile(path.join(served, `${encodeURIComponent(name)}@${version}.tgz`)).pipe(Effect.orDie),
    /** Makes npm report an integrity the version's tarball does not have. */
    tamper: (name: string, version: string) =>
      setDist(name, version, () => ({ integrity: `sha512-${digestSha512(new Uint8Array([1]), 'base64')}` })),
    /** Makes npm report the version's `dist`, but its tarball, as `dist` computes it from the tarball. */
    setDist
  }
})

export type FakeNpmRegistry = Effect.Success<typeof fakeNpmRegistry>

/** Forgets the copy a run before this one left of `kit`, which this run's registry serves as a new tarball. */
export const forgetHeld = (kit: Pick<FixtureKit, 'name' | 'version'>) =>
  KitmanDb.use(db =>
    db.delete(npmKitVersions).where(and(eq(npmKitVersions.name, kit.name), eq(npmKitVersions.version, kit.version)))
  )
