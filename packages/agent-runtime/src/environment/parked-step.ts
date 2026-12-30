import { type HarnessWayIn, RunnerLoginKinds } from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import type { CheckEnvironments } from '../check-environments'
import { endedBy, environmentRoot, lost } from '../environment-shell'
import type { EngineValue } from './engine'
import type { EngineFiles } from './engine-files'
import type { StepEnvironments } from './step-environment'
import { copySessions } from './step-sessions'

/** What the attempt that carries on in a parked Environment cannot see there itself. */
const ParkedNote = Schema.Struct({
  /** The Harness's session, which the next attempt resumes. */
  sessionId: Schema.String,
  /** The commit the Step's workspace was checked out at, and the files the agent began with; none without a repository. */
  checkout: Schema.optionalKey(Schema.Struct({ revision: Schema.String, tree: Schema.String })),
  /** The home directory of its user. */
  home: Schema.String,
  /** The Harness's and `kitman`'s programs, and what they need, which the Environment keeps at their versions. */
  harness: Schema.String,
  kitman: Schema.String,
  env: Schema.Record(Schema.String, Schema.String),
  /** The kind of the login that is mounted in it, which the Engine cannot change; none for a Step on an API key. */
  login: Schema.optionalKey(Schema.Literals(RunnerLoginKinds))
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
 * Resumes the Environment an attempt's Step was parked in, which stays parked until the attempt's agent starts in it.
 * Undefined when it is gone, or its Harness signs in another way now, so the Step starts over.
 */
export const parkedStep = (
  { engine, environments, files, login }: Kept & { readonly files: EngineFiles } & Pick<StepEnvironments, 'login'>,
  attemptId: string,
  wayIn?: HarnessWayIn
) =>
  Effect.gen(function* () {
    const environment = yield* environments.resumed(attemptId)

    if (environment === undefined) return undefined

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

    const signsInWith = wayIn === 'subscription' ? (yield* login ?? Effect.undefined)?.kind : undefined

    if (note.login !== signsInWith)
      return yield* Effect.as(discard('its Harness signs in another way now'), undefined)

    return {
      ...note,
      environment,
      /** Copies the Harness's sessions to `home` of this machine. */
      copySessions: (home: string) => lost(copySessions({ files, environment, guestHome: note.home, home })),
      /** Deletes it, so that the Step starts over. */
      discard
    }
  })

export type ParkedStep = NonNullable<Effect.Success<ReturnType<typeof parkedStep>>>
