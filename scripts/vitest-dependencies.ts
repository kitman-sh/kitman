import * as Cause from 'effect/Cause'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'

const Recording = Schema.Struct({ at: Schema.Finite, deps: Schema.Array(Schema.Finite) })

type Recording = typeof Recording.Type

/** The cache `vitest --sinceLastRun` reads: the modules each test file loaded on its last recording run, relative to the root. */
export const RecordedDependencies = Schema.Struct({
  version: Schema.Finite,
  projects: Schema.Record(
    Schema.String,
    Schema.Struct({
      modules: Schema.Array(Schema.String),
      config: Schema.optional(Recording),
      globalSetup: Schema.optional(Recording),
      files: Schema.Record(Schema.String, Recording)
    })
  )
})

export type RecordedDependencies = typeof RecordedDependencies.Type

const RecordedVersion = Schema.Struct({ version: Schema.Finite })

export const DependenciesJson = Schema.fromJsonString(RecordedDependencies)

/** The cache format the pruning below understands, vitest 5.1.2's. */
export const recordedDependenciesVersion = 2

const within = (directory: string, file: string) => file === directory || file.startsWith(`${directory}/`)

/** Whether a module, as an absolute path, is one no checkout keeps: a Vite virtual module, or a file in a temporary directory. */
export const isEphemeral = (file: string, root: string, temporaryDirectories: readonly string[]) =>
  file.startsWith('/@vite/') ||
  temporaryDirectories.some(directory => within(directory, file) && (within(root, directory) || !within(root, file)))

/** The modules some record still lists that `isGone` names. */
export const listedModules = (recorded: RecordedDependencies, isGone: (module: string) => boolean) =>
  new Set(
    Object.values(recorded.projects).flatMap(project =>
      [project.config, project.globalSetup, ...Object.values(project.files)]
        .flatMap(recording => recording?.deps ?? [])
        .flatMap(index => project.modules[index] ?? [])
        .filter(isGone)
    )
  )

export const withoutModules = (
  recorded: RecordedDependencies,
  forgotten: ReadonlySet<string>
): RecordedDependencies => ({
  ...recorded,
  projects: Object.fromEntries(
    Object.entries(recorded.projects).map(([name, project]) => {
      const keep = (recording: Recording): Recording => ({
        ...recording,
        deps: recording.deps.filter(index => !forgotten.has(project.modules[index] ?? ''))
      })

      return [
        name,
        {
          ...project,
          ...(project.config === undefined ? undefined : { config: keep(project.config) }),
          ...(project.globalSetup === undefined ? undefined : { globalSetup: keep(project.globalSetup) }),
          files: Object.fromEntries(Object.entries(project.files).map(([file, recording]) => [file, keep(recording)]))
        }
      ]
    })
  )
})

/**
 * Drops the ephemeral modules that are gone from the dependency cache at `file`, which vitest would read as changed on
 * every run. It never fails: a cache it cannot read or replace is left for vitest, which rebuilds what it cannot read.
 */
export const forgetVanishedDependencies = (
  file: string,
  options: { readonly root: string; readonly temporaryDirectories: readonly string[] }
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    if (!(yield* fs.exists(file))) return

    const json = yield* fs.readFileString(file)
    const { version } = yield* Schema.decodeEffect(Schema.fromJsonString(RecordedVersion))(json)

    if (version !== recordedDependenciesVersion) {
      return yield* Console.warn(
        `${file} is version ${version}, not ${recordedDependenciesVersion}: update scripts/vitest-dependencies.ts, or tests whose dependencies vanished rerun every time.`
      )
    }

    const recorded = yield* Schema.decodeEffect(DependenciesJson)(json)

    const candidates = listedModules(recorded, module =>
      isEphemeral(path.resolve(options.root, module), options.root, options.temporaryDirectories)
    )

    const present = new Set(
      yield* Effect.filter(candidates, module => fs.exists(path.resolve(options.root, module)), {
        concurrency: 'unbounded'
      })
    )

    const vanished = new Set([...candidates].filter(module => !present.has(module)))

    if (vanished.size === 0) return

    const pruned = yield* Schema.encodeEffect(DependenciesJson)(withoutModules(recorded, vanished))
    const directory = yield* fs.makeTempDirectoryScoped({ directory: path.dirname(file), prefix: 'dependencies.json.' })
    const temporary = path.join(directory, 'dependencies.json')

    yield* fs.writeFileString(temporary, pruned)
    yield* fs.rename(temporary, file)
  }).pipe(
    Effect.scoped,
    Effect.catchCause(cause =>
      Console.warn(`Left ${file} as it is, which vitest rebuilds if it cannot read it: ${Cause.pretty(cause)}`)
    )
  )
