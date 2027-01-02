import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { CheckEnvironments } from '../check-environments'
import { endedBy, environmentRoot, lost } from '../environment-shell'
import { RunningPostgres } from '../environment-snapshots'
import type { EngineValue } from './engine'
import type { EngineFiles } from './engine-files'
import { copySessions } from './step-sessions'

/** What the attempt that carries on in a kept Environment cannot see there itself. */
const ParkedNote = Schema.Struct({
  /** The Harness's session, which the next attempt resumes. */
  sessionId: Schema.String,
  /** The commit the Step's workspace was checked out at, and the files the agent began with; none without a repository. */
  checkout: Schema.optionalKey(
    Schema.Struct({
      revision: Schema.String,
      tree: Schema.String,
      /** The merge target's commit that was merged into it before the agent began. */
      merged: Schema.optionalKey(Schema.String)
    })
  ),
  /** The home directory of its user. */
  home: Schema.String,
  /** The Harness's and `kitman`'s programs, and what they need, which the Environment keeps at their versions. */
  harness: Schema.String,
  kitman: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
  /** Relative session root under `home`; defaults to Claude Code's `.claude/projects`. */
  sessionsRoot: Schema.optionalKey(Schema.String),
  /** Whether sessions live under the Step's config directory rather than `home`. */
  sessionsInConfigDir: Schema.optionalKey(Schema.Boolean),
  /** Relative SQLite session database path when the Harness uses one (e.g. `data/opencode/opencode.db`). */
  sessionDatabase: Schema.optionalKey(Schema.String),
  /** The Postgres running in the parked Environment, if any. */
  postgres: Schema.optionalKey(RunningPostgres)
})

type ParkedNote = typeof ParkedNote.Type

const ParkedNoteJson = Schema.fromJsonString(ParkedNote)

const noteFile = `${environmentRoot}/parked` as const

const noteMax = 64 * 1024

type Kept = { readonly engine: EngineValue; readonly environments: CheckEnvironments }

/** Notes in the Environment of an agent Step what its next attempt needs, before there is any work in it to lose. */
export const noteForParking = ({ engine, environments }: Kept, environment: string, note: ParkedNote) =>
  Effect.gen(function* () {
    const text = yield* Effect.orDie(Schema.encodeEffect(ParkedNoteJson)(note))
    yield* lost(engine.writeFile(environment, noteFile, new TextEncoder().encode(environments.sign(environment, text))))
  })

/**
 * Gives the Environment an attempt's Step was left in: resumed where it was parked, which it stays until the attempt's
 * agent starts in it, and as it is where its agent works on. Undefined when it is gone, so the Step starts over.
 */
export const parkedStep = (
  { engine, environments, files }: Kept & { readonly files: EngineFiles },
  attemptId: string
) =>
  Effect.gen(function* () {
    const resumed = yield* environments.resumed(attemptId)

    if (resumed === undefined) return undefined
    const { id: environment, isWorking } = resumed

    const discard = (reason: string) =>
      Effect.andThen(
        Effect.logWarning('parked_environment_discarded', { environment, reason }),
        environments.remove(environment)
      )

    // The agent can write this file too, so only what the Runner signed says which programs to start.
    const note = yield* engine.readFile(environment, noteFile, noteMax).pipe(
      Effect.map(bytes => environments.signed(environment, new TextDecoder().decode(bytes))),
      Effect.catchTags({
        EnvironmentFileMissing: () => Effect.undefined,
        EnvironmentFileTooLarge: () => Effect.undefined
      }),
      Effect.mapError(endedBy),
      Effect.flatMap(text =>
        text === undefined
          ? Effect.undefined
          : Schema.decodeEffect(ParkedNoteJson)(text).pipe(Effect.orElseSucceed(() => undefined))
      )
    )

    if (note === undefined) return yield* Effect.as(discard('its Runner left no note in it'), undefined)

    return {
      ...note,
      environment,
      /** Whether its agent was left at work in it, rather than stopped to wait on a person. */
      isWorking,
      /** Copies the Harness's sessions to `home` of this machine. */
      copySessions: (home: string, configDir?: string) =>
        lost(
          copySessions({
            files,
            environment,
            guestHome: note.sessionsInConfigDir === true ? `${environmentRoot}/step` : note.home,
            home: note.sessionsInConfigDir === true && configDir !== undefined ? configDir : home,
            ...(note.sessionsRoot === undefined ? undefined : { sessions: note.sessionsRoot }),
            ...(note.sessionDatabase === undefined
              ? undefined
              : { database: note.sessionDatabase, backupProgram: note.kitman })
          })
        ),
      /** Deletes it, so that the Step starts over. */
      discard
    }
  })

export type ParkedStep = NonNullable<Effect.Success<ReturnType<typeof parkedStep>>>
