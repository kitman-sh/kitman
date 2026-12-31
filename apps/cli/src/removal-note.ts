import { processIdentity, processState } from '@kitman/agent-runtime/process-identity'
import { createId } from '@kitman/core/id'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { readJsonFile, removingRunnersDir, runnersNotedIn, writePrivateJsonFile } from './config'

const RemovalNote = Schema.Struct({
  apiUrl: Schema.String,
  dataDir: Schema.String,
  /** Names the process that removes the Runner. */
  process: Schema.optionalKey(Schema.String),
  /** Kitman no longer has the Runner. */
  gone: Schema.optionalKey(Schema.Boolean),
  /** The logins that were on the machine, by their kind. */
  logins: Schema.Array(Schema.Literals(['setup_token', 'normal', 'codex', 'unknown'])),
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

const HeldWork = Schema.Struct({ held: Schema.Finite })

/** Where each worker of a Runner that is being removed answers with how much claimed work it holds. */
const answersDir = (runnerId: string) => Effect.map(removingRunnersDir, directory => `${directory}/${runnerId}`)

const forgetAnswers = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.remove(yield* answersDir(runnerId), { recursive: true, force: true })
  })

/** Has Runner `runnerId` claim no more, and say anew what it holds. */
export const beginRemoval = (runnerId: string, note: Omit<RemovalNote, 'process'>) =>
  Effect.andThen(forgetAnswers(runnerId), writeRemovalNote(runnerId, note))

/** How much claimed work Runner `runnerId` has said it holds since its removal began. */
export const workHeld = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* answersDir(runnerId)
    const files = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))

    const answers = yield* Effect.forEach(files, file =>
      readJsonFile(`${directory}/${file}`).pipe(
        Effect.map(read => Option.getOrUndefined(Schema.decodeUnknownOption(HeldWork)(read))?.held ?? 0),
        Effect.orElseSucceed(() => 0)
      )
    )

    return answers.reduce((total, held) => total + held, 0)
  })

export const forgetRemoval = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const file = yield* noteFile(runnerId)
    yield* forgetAnswers(runnerId)
    yield* fs.remove(file, { force: true })
    const directory = (yield* Path.Path).dirname(file)
    const others = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))

    if (others.length === 0) yield* fs.remove(directory, { recursive: true, force: true })
  })

/** The Runners whose removal was begun and did not finish. */
export const runnersBeingRemoved = Effect.flatMap(removingRunnersDir, runnersNotedIn)

/** How often a Runner looks whether it is being removed. */
const lookEvery = '1 second'

/** How long after its note is written a Runner surely claims no more. */
export const claimsEndWithin = '1500 millis'

/**
 * Says, for as long as the scope is open, whether `kitman runner remove` is at work on Runner `runnerId`, and answers it
 * with how much claimed work `held` counts.
 */
export const watchRemoval = (runnerId: string, held: () => number) =>
  Effect.gen(function* () {
    const answerFile = `${yield* answersDir(runnerId)}/${createId()}.json`
    let removing = false
    let answered: number | undefined

    const look = Effect.gen(function* () {
      const by = (yield* removalNote(runnerId))?.process

      removing = by !== undefined && (yield* processState(by)) === 'running'
      const holds = removing ? held() : undefined

      if (holds !== undefined && holds !== answered) yield* writePrivateJsonFile(answerFile, { held: holds })
      answered = holds
    }).pipe(Effect.ignore)

    yield* look
    yield* Effect.forkScoped(Effect.repeat(look, Schedule.spaced(lookEvery)))

    return () => removing
  })
