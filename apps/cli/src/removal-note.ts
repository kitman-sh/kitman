import { processIdentity, processState } from '@kitman/agent-runtime/process-identity'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { readJsonFile, removingRunnersDir, writePrivateJsonFile } from './config'

const RemovalNote = Schema.Struct({
  apiUrl: Schema.String,
  dataDir: Schema.String,
  /** Names the process that removes the Runner. */
  process: Schema.optionalKey(Schema.String),
  /** Kitman no longer has the Runner. */
  gone: Schema.optionalKey(Schema.Boolean),
  /** The logins that were on the machine, by their kind. */
  logins: Schema.Array(Schema.Literals(['setup_token', 'normal', 'unknown'])),
  deleted: Schema.Array(Schema.String)
})

/** What `kitman runner remove` has done to a Runner so far, so that another run of it can go on from there. */
export type RemovalNote = (typeof RemovalNote)['Type']

const noteFile = (runnerId: string) => Effect.map(removingRunnersDir, directory => `${directory}/${runnerId}.json`)

export const removalNote = (runnerId: string) =>
  Effect.gen(function* () {
    const read = yield* readJsonFile(yield* noteFile(runnerId)).pipe(
      Effect.catchTag('SchemaError', () => Effect.undefined)
    )

    return Option.getOrUndefined(Schema.decodeUnknownOption(RemovalNote)(read))
  })

export const writeRemovalNote = (runnerId: string, note: Omit<RemovalNote, 'process'>) =>
  Effect.gen(function* () {
    const own = yield* processIdentity(process.pid)

    yield* writePrivateJsonFile(yield* noteFile(runnerId), {
      ...note,
      ...(own === undefined ? undefined : { process: own })
    })
  })

export const forgetRemoval = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = yield* noteFile(runnerId)
    yield* fs.remove(file, { force: true })
    const directory = (yield* Path.Path).dirname(file)
    const others = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))

    if (others.length === 0) yield* fs.remove(directory, { recursive: true, force: true })
  })

/** The Runners whose removal was begun and did not finish. */
export const runnersBeingRemoved = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const files = yield* fs.readDirectory(yield* removingRunnersDir).pipe(Effect.orElseSucceed(() => []))

  return files.flatMap(file => /^([\w-]+)\.json$/u.exec(file)?.[1] ?? [])
})

/** How often a Runner looks whether it is being removed. */
const lookEvery = '1 second'

/** How long after its note is written a Runner surely claims no more. */
export const claimsEndWithin = '1500 millis'

/** Says, for as long as the scope is open, whether `kitman runner remove` is at work on Runner `runnerId`. */
export const watchRemoval = (runnerId: string) =>
  Effect.gen(function* () {
    let removing = false

    const look = Effect.gen(function* () {
      const by = (yield* removalNote(runnerId))?.process

      removing = by !== undefined && (yield* processState(by)) === 'running'
    }).pipe(Effect.ignore)

    yield* look
    yield* Effect.forkScoped(Effect.repeat(look, Schedule.spaced(lookEvery)))

    return () => removing
  })
