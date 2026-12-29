import { createId } from '@kitman/core/id'
import {
  ReportedUnclaimedEnvironment,
  type UnclaimedEnvironmentKind,
  unclaimedEnvironmentRetentionDays
} from '@kitman/core/runner-environment'
import { toEpochMillis, toIso } from '@kitman/core/time'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import { keepIn, readKept } from './kept-file'

/** An Environment the Runner starts without a claim of its own. */
export type UnclaimedWork = {
  readonly kind: UnclaimedEnvironmentKind
  /** The agent Step's, for `after_merge`. */
  readonly workUnitId?: string
  readonly repoBindingId: string
}

/** Until Kitman is asked again to take what it did not. */
const retryTime = '10 seconds'

/** How often to look for Environments that ended with the process that made them. */
const lookInterval = '10 seconds'

/** A Kitman that does not answer keeps later tries waiting for no longer than this. */
const answerTime = '10 seconds'

/** How long a Runner that stops takes to report what just ended. */
const lastReportTime = '2 seconds'

const Kept = Schema.fromJsonString(
  Schema.Struct({
    /** What Kitman has yet to take, in the order it happened. */
    unsent: Schema.Array(ReportedUnclaimedEnvironment),
    /** The last that was reported of each that has not ended. */
    open: Schema.Array(ReportedUnclaimedEnvironment)
  })
)

type Kept = typeof Kept.Type

const nothing: Kept = { unsent: [], open: [] }

const isSame = (one: ReportedUnclaimedEnvironment) => (other: ReportedUnclaimedEnvironment) =>
  one.id === other.id && one.state === other.state

const isExpired = ({ at }: ReportedUnclaimedEnvironment, now: number) =>
  now - toEpochMillis(at) > Duration.toMillis(Duration.days(unclaimedEnvironmentRetentionDays))

/** An Environment that is wanted, whose end is reported when the scope that wanted it closes, or once it is gone. */
export type WantedEnvironment = {
  /** It started, as `environment`. */
  readonly started: (environment: string) => Effect.Effect<void>
  /** It ended before the scope closes. */
  readonly ended: Effect.Effect<void>
}

export type EnvironmentReports = {
  /** Says that an Environment for `work` is wanted, before anything it may have to wait for. */
  readonly want: (work: UnclaimedWork) => Effect.Effect<WantedEnvironment, never, Scope.Scope>
}

/**
 * Tells Kitman of each Environment a Runner makes without a claim, and never holds its work up: what Kitman does not
 * take stays in `directory`, in a file for each process, and is sent again in order. Once this process is alone it takes
 * over what others left there, and reports the end of each Environment that ended with them.
 */
export const makeEnvironmentReports = (options: {
  readonly directory: string
  readonly report: (reported: ReportedUnclaimedEnvironment) => Effect.Effect<void, Error>
  /** Whether no other process of the Runner uses `directory`. */
  readonly isAlone: () => boolean
  /** Whether an Environment this process is done with may still run, as its Engine did not delete it. */
  readonly wasNotRemoved: (environment: string) => boolean
  /** The ids of the Environments the Runner's Engine has now. */
  readonly running: Effect.Effect<readonly string[], Error>
}): Effect.Effect<EnvironmentReports, never, FileSystem.FileSystem | Path.Path | Scope.Scope> =>
  Effect.gen(function* () {
    const { directory } = options
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path>()
    const ownName = `${createId()}.json`
    let unsent: readonly ReportedUnclaimedEnvironment[] = []
    const open = new Map<string, ReportedUnclaimedEnvironment>()
    /** Those of `open` that end once the Engine no longer has them: nothing else will say so. */
    const left = new Set<string>()
    /** The files of other processes whose reports are here too, until they are removed. */
    const takenOver = new Set<string>()
    const waiting = yield* Queue.sliding<void>(1)
    let isRefused = false
    const keep = yield* keepIn({ file: path.join(directory, ownName), schema: Kept, written: nothing })
    const save = keep(() => ({ unsent, open: [...open.values()] }))

    const note = (reported: ReportedUnclaimedEnvironment) =>
      Effect.suspend(() => {
        unsent = [...unsent, reported]

        if (reported.state === 'ended') {
          open.delete(reported.id)
          left.delete(reported.id)
        } else open.set(reported.id, reported)

        return Effect.andThen(save, Queue.offer(waiting, undefined))
      }).pipe(Effect.uninterruptible, Effect.asVoid)

    const now = Effect.map(Clock.currentTimeMillis, toIso)

    const endOf = (id: string) =>
      Effect.flatMap(now, at => {
        const last = open.get(id)

        if (last === undefined) return Effect.void
        const { kind, repoBindingId, workUnitId } = last

        return note({
          id,
          kind,
          repoBindingId,
          ...(workUnitId === undefined ? undefined : { workUnitId }),
          state: 'ended',
          at
        })
      })

    /** Its work is over, and it ended unless its Environment may still run. */
    const done = (id: string) =>
      Effect.suspend(() => {
        const last = open.get(id)

        if (last?.state !== 'started' || !options.wasNotRemoved(last.environment)) return endOf(id)

        return Effect.sync(() => void left.add(id))
      })

    /** Fails with what Kitman did not take, which stays first in line. */
    const send = Effect.gen(function* () {
      while (true) {
        const [next] = unsent

        if (next === undefined) return

        if (!isExpired(next, yield* Clock.currentTimeMillis)) {
          yield* options.report(next).pipe(Effect.timeout(answerTime))
          isRefused = false
        }

        unsent = unsent.filter(reported => reported !== next)
        yield* save
      }
    })

    /** Takes over what a process that is gone left in its file, which stays until this process has kept that itself. */
    const takeOver = (name: string) =>
      Effect.gen(function* () {
        const file = path.join(directory, name)

        if (!takenOver.has(name)) {
          const kept =
            (yield* readKept({ file, schema: Kept, unreadable: 'environment_reports_unreadable' })) ?? nothing

          // It is in two files when an earlier take-over was cut off.
          unsent = [...unsent, ...kept.unsent.filter(reported => !unsent.some(isSame(reported)))]

          for (const reported of kept.open) {
            open.set(reported.id, reported)
            left.add(reported.id)
          }

          takenOver.add(name)
          yield* Queue.offer(waiting, undefined)
        }

        if (!(yield* save)) return
        yield* fs.remove(file, { force: true })
        takenOver.delete(name)
      }).pipe(Effect.uninterruptible)

    const lookForEnded = Effect.gen(function* () {
      if (options.isAlone() && (yield* fs.exists(directory)))
        for (const name of yield* fs.readDirectory(directory))
          if (name.endsWith('.json') && name !== ownName) yield* takeOver(name)

      if (left.size === 0) return

      for (const id of left) if (open.get(id)?.state === 'wanted') yield* endOf(id)
      const running = yield* options.running

      for (const id of left) {
        const last = open.get(id)

        if (last?.state === 'started' && !running.includes(last.environment)) yield* endOf(id)
      }
    }).pipe(Effect.provideContext(services))

    // What ends as the Runner stops is still told, unless Kitman is away.
    yield* Effect.addFinalizer(() => send.pipe(Effect.timeout(lastReportTime), Effect.ignoreCause))

    yield* lookForEnded.pipe(
      Effect.catchCause(cause => Effect.logWarning('ended_environments_not_looked_for', cause)),
      Effect.andThen(Effect.sleep(lookInterval)),
      Effect.forever,
      Effect.forkScoped
    )

    yield* Queue.take(waiting).pipe(
      Effect.andThen(
        send.pipe(
          Effect.catchCause(cause =>
            Effect.gen(function* () {
              if (!isRefused) yield* Effect.logWarning('unclaimed_environments_not_taken', cause)
              isRefused = true
              yield* Effect.sleep(retryTime)
              yield* Queue.offer(waiting, undefined)
            })
          )
        )
      ),
      Effect.forever,
      Effect.forkScoped
    )

    return {
      want: work =>
        Effect.gen(function* () {
          const made = { ...work, id: createId() }

          yield* Effect.acquireRelease(
            Effect.flatMap(now, at => note({ ...made, state: 'wanted', at })),
            () => done(made.id)
          )

          return {
            started: environment => Effect.flatMap(now, at => note({ ...made, state: 'started', environment, at })),
            ended: done(made.id)
          }
        })
    }
  })
