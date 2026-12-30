import { TranscriptAppendEntry } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'

/** What an attempt's Transcript was made of, for the Runner that goes on with it from the session alone. */
const TranscriptJournal = Schema.Struct({
  /** The lines of the session file, and the last entry, that were there as the attempt's own Transcript began. */
  skipLines: Schema.Int,
  from: Schema.Int,
  startedAt: Schema.Finite,
  /** Every entry since that the session does not hold. */
  own: Schema.Array(TranscriptAppendEntry)
})

export type TranscriptJournal = typeof TranscriptJournal.Type

const TranscriptJournalJson = Schema.fromJsonString(TranscriptJournal)

/** One journal in `file`. What cannot be read is as none, and what cannot be written only leaves the next Runner less. */
export const transcriptJournal = (file: string) => {
  const unwritten = Effect.catch((error: Error) =>
    Effect.logWarning('runner_transcript_journal_unwritten', error.message)
  )

  return {
    read: Effect.gen(function* () {
      const text = yield* (yield* FileSystem.FileSystem).readFileString(file)

      return yield* Schema.decodeEffect(TranscriptJournalJson)(text)
    }).pipe(Effect.orElseSucceed(() => undefined)),
    write: (journal: TranscriptJournal) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        yield* fs.makeDirectory((yield* Path.Path).dirname(file), { recursive: true })
        yield* fs.writeFileString(`${file}.next`, yield* Schema.encodeEffect(TranscriptJournalJson)(journal), {
          mode: 0o600
        })
        yield* fs.rename(`${file}.next`, file)
      }).pipe(unwritten),
    remove: Effect.flatMap(FileSystem.FileSystem, fs => fs.remove(file, { force: true })).pipe(unwritten)
  }
}
