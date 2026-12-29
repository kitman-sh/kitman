import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Path from 'effect/Path'
import type { ChildProcessSpawner } from 'effect/process'
import { systemctl, writeUnit } from './user-unit'

/** How long a service may take to answer after a switch, before the version it ran is put back. */
const answersWithin = '60 seconds'

type UpdateServices = FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner

/** A version of a service beside the Runner that this `kitman` brings, and that does not run yet. */
export type ServiceUpdate = {
  readonly service: 'Engine' | 'Egress'
  readonly version: string
  /** A switch to it was cut off, and the service does not answer: no Environment can have started since. */
  readonly cutOff: boolean
  /** The Runner cannot use the one that runs, so it starts no Environment before the switch. */
  readonly unusable: boolean
  /** Downloads and checks it, and leaves the one that runs alone. */
  readonly prepare: Effect.Effect<void, Error, UpdateServices>
  /** Runs it in place of the one that runs, which comes back when the new one does not answer. */
  readonly take: Effect.Effect<void, Error, UpdateServices>
}

/** A service did not answer at its new version. */
export class ServiceNotSwitched extends Data.TaggedError('ServiceNotSwitched')<{
  readonly reason: string
  /** Whether the version before answers again. */
  readonly putBack: boolean
}> {
  override get message() {
    return `${this.reason}. ${this.putBack ? 'The version before runs again.' : 'The version before was put back, and does not answer either.'}`
  }
}

/** Keeps the unit a service in `directory` had until a switch of it has ended, for a Runner that is cut off meanwhile. */
const keptUnitFile = (directory: string) => `${directory}/before-switch.service`

/** The unit that a switch of the service in `directory` replaced, when it was cut off. */
export const cutOffSwitch = (directory: string) =>
  Effect.gen(function* () {
    return yield* (yield* FileSystem.FileSystem)
      .readFileString(keptUnitFile(directory))
      .pipe(Effect.orElseSucceed(() => undefined))
  })

export const forgetCutOffSwitch = (directory: string) =>
  Effect.gen(function* () {
    yield* (yield* FileSystem.FileSystem).remove(keptUnitFile(directory), { force: true })
  })

/** Deletes every version of a service in `versions` but those of `kept`. */
const removeOtherVersions = (versions: string, kept: readonly (string | undefined)[]) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    for (const version of yield* fs.readDirectory(versions))
      if (!kept.includes(version)) yield* fs.remove(`${versions}/${version}`, { recursive: true, force: true })
  }).pipe(
    Effect.catch(({ message }) => Effect.logWarning('service_versions_not_removed', { versions, reason: message }))
  )

/** Has a service run `next` in place of `previous`, and `previous` again when `next` does not answer. */
export const switchService = (service: {
  readonly unit: string
  readonly unitFile: string
  readonly directory: string
  readonly versions: string
  readonly previous: { readonly definition: string; readonly version: string | undefined }
  readonly next: { readonly definition: string; readonly version: string }
  /** Whether the service answers at `version` within `within`. */
  readonly answers: (version: string | undefined, within: typeof answersWithin) => Effect.Effect<boolean, Error>
}) =>
  Effect.gen(function* () {
    const { unit, unitFile, directory, versions, previous, next, answers } = service

    const answersWith = ({ definition, version }: typeof previous) =>
      Effect.gen(function* () {
        yield* writeUnit(unitFile, definition)
        yield* systemctl('daemon-reload')
        // A version that kept failing uses up the starts systemd allows.
        yield* Effect.ignore(systemctl('reset-failed', unit))
        yield* systemctl('restart', unit)

        return yield* answers(version, answersWithin)
      })

    yield* writeUnit(keptUnitFile(directory), previous.definition)

    const failure = yield* answersWith(next).pipe(
      Effect.map(answered => (answered ? undefined : `${unit} did not answer within ${answersWithin}`)),
      Effect.catch(({ message }) => Effect.succeed(message))
    )

    if (failure === undefined) {
      yield* forgetCutOffSwitch(directory)

      return yield* removeOtherVersions(versions, [next.version])
    }

    const putBack = yield* answersWith(previous).pipe(
      // Its unit may not be back, so the next Runner to start puts it there.
      Effect.mapError(({ message }) => new ServiceNotSwitched({ reason: `${failure}; ${message}`, putBack: false }))
    )

    yield* forgetCutOffSwitch(directory)
    yield* removeOtherVersions(versions, [previous.version, next.version])

    return yield* new ServiceNotSwitched({ reason: failure, putBack })
  })
