import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'

type KeptFile<Value> = {
  readonly file: string
  /** To the file's text. */
  readonly schema: Schema.Codec<Value, string>
}

/** What `file` keeps, or undefined without one. One that cannot be read is logged as `unreadable` and set aside. */
export const readKept = <Value>({ file, schema, unreadable }: KeptFile<Value> & { readonly unreadable: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    return yield* fs.readFileString(file).pipe(
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.undefined),
      Effect.flatMap(text => (text === undefined ? Effect.undefined : Schema.decodeEffect(schema)(text))),
      Effect.catch(error =>
        Effect.logWarning(unreadable, { file, reason: error.message }).pipe(
          Effect.andThen(Effect.ignore(fs.rename(file, `${file}.unreadable`))),
          Effect.as(undefined)
        )
      )
    )
  })

/**
 * Replaces `file`, which holds `written` or is not there, with each other value it is given. It never fails, and answers
 * whether what it was given is kept.
 */
export const keepIn = <Value>({ file, schema, written }: KeptFile<Value> & { readonly written: Value }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const writing = Semaphore.makeUnsafe(1)
    let writtenText = yield* Effect.orDie(Schema.encodeEffect(schema)(written))

    return (value: () => Value) =>
      Effect.gen(function* () {
        const text = yield* Schema.encodeEffect(schema)(value())

        if (text === writtenText) return true
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        yield* fs.writeFileString(`${file}.next`, text, { mode: 0o600 })
        yield* fs.rename(`${file}.next`, file)
        writtenText = text

        return true
      }).pipe(
        writing.withPermits(1),
        Effect.uninterruptible,
        Effect.catchCause(cause => Effect.as(Effect.logWarning('file_not_kept', { file }, cause), false))
      )
  })
