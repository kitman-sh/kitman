import { runCommand } from '@kitman/agent-runtime/command'
import {
  DefaultReleaseChannel,
  newerKitmanVersion,
  type ReleaseChannel,
  releaseChannelOffers,
  type RunnerProblemReport,
  type RunnerUpdateDrainReport,
  type WorkUnit
} from '@kitman/core'
import { toIso } from '@kitman/core/time'
import * as Clock from 'effect/Clock'
import * as Console from 'effect/Console'
import * as Data from 'effect/Data'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Result from 'effect/Result'
import { downloadManagedKitman, linkManagedKitman, servedKitmanRelease } from './managed-install'
import type { HandoffFailed, PreparedRelease } from './runner-siblings'

/** Exit code a Runner in a pod uses once it has drained so its supervisor ends the pod instead of restarting it. */
export const RunnerDrainedExitCode = 75

/** A Runner in a pod has drained for a new image; it exits with `RunnerDrainedExitCode` so its supervisor ends the pod. */
export class RunnerDrained extends Data.TaggedError('RunnerDrained')<{ readonly version: string }> {
  override get message() {
    return `Drained for kitman ${this.version}; exiting so the pod can be replaced`
  }
}

/** The managed `kitman` links to `version` now; the Runner exits non-zero so its service manager restarts it there. */
export class RunnerUpdated extends Data.TaggedError('RunnerUpdated')<{ readonly version: string }> {
  override get message() {
    return `Updated to kitman ${this.version}; exiting so the Runner service restarts on it`
  }
}

class UpdateStepFailed extends Data.TaggedError('UpdateStepFailed')<{
  readonly step: string
  readonly reason: string
}> {}

const step =
  (name: string) =>
  <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.mapError(effect, error => new UpdateStepFailed({ step: name, reason: error.message }))

/** The control plane serves no release newer than this Runner's, as an API task mid-deploy can. */
class NothingNewer extends Data.TaggedError('NothingNewer')<{ readonly reason: string }> {}

/**
 * Agent Steps still running then resume elsewhere from their last checkpoint; those without one start again. A running
 * Verification holds the drain past it, since a Verification cut off starts its checks over.
 */
const DrainLimit = '5 minutes'

/** How long a Runner at a quiet moment waits for its programs; one still running then replays from its journal elsewhere. */
const ProgramGrace = '1 minute'

/** Work an update drain gave back to Kitman at DrainLimit. */
type HandedOver = { readonly status: 'deferred' }

const handedOver: HandedOver = { status: 'deferred' }

/** How long a Runner that Kitman refuses for its client protocol waits after a failed update before trying again. */
export const RequiredRetryAfter = Duration.minutes(10)

/** Exponential backoff delays while a Runner offered a release waits for the control plane to serve a newer one. */
export const OfferedRetryDelays: readonly Duration.Duration[] = [
  Duration.seconds(5),
  Duration.seconds(15),
  Duration.seconds(30),
  Duration.minutes(2)
]

const offeredRetryDelay = (attempt: number) =>
  OfferedRetryDelays[Math.min(attempt, OfferedRetryDelays.length - 1)] ?? Duration.minutes(2)

const formatRetryDelay = (delay: Duration.Duration) => {
  const seconds = Math.round(Duration.toMillis(delay) / 1000)

  return seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`
}

/** How long an update under way waits to check again for a newer release offered that the control plane does not serve yet. */
const NewestRetryAfter = Duration.seconds(15)

/** Whether this Work Unit is a Verification, whose checks, command or deploy an update drain lets finish past DrainLimit. */
export const holdsUpdateDrain = (work: WorkUnit) => work.kind === 'verification'

/**
 * Updates a Runner's managed `kitman` when its control plane signals a new version: download and verify it, check that
 * it starts, and hand over to a worker of that version beside this one, which goes on until its last Step ends. Without
 * `handOff` it keeps claiming until a moment when no Step runs, however long that takes, switches the link and exits;
 * only a person or a protocol refusal then makes it drain. A failure before the switch keeps this version running and claiming, and
 * is reported as `update_failed` until the Runner restarts; only a person makes it try that version again before then.
 */
export const runnerUpdater = (input: {
  readonly apiUrl: string
  readonly runnerId: string
  readonly platform: NodeJS.Platform
  readonly inFlight: Effect.Effect<number>
  /**
   * The agent Steps and verifications it holds, which exiting would cut, and its claims awaiting a reply, which can bring
   * one. Read before each claim, so a slot that ends the last Step does not claim past a waiting update. When left out,
   * `inFlight` counts as Steps, and is read only once a second.
   */
  readonly steps?: () => { readonly running: number; readonly claims: number }
  /** True while a Verification runs on this Runner, which the drain lets finish past DrainLimit. */
  readonly checksInFlight?: Effect.Effect<boolean>
  /** The kitman this Runner runs, so a refusal from an older Kitman mid-deploy does not downgrade it. */
  readonly version?: string
  /** The channel its Workspace follows now; `stable` when left out. */
  readonly releaseChannel?: () => ReleaseChannel | undefined
  /** Whether its owner lets it update by itself now, without which an offered update stays waiting; true when left out. */
  readonly automaticUpdates?: () => boolean
  /** Starts a worker of the release beside this one; done once that one claims in its place. */
  readonly handOff?: (release: PreparedRelease) => Effect.Effect<void, HandoffFailed>
}) => {
  let claiming = true
  let handedOff = false
  const finished = Deferred.makeUnsafe<void>()
  /** Done at a drain's DrainLimit: work run through `handsOver` goes back to Kitman then. */
  let handOver = Deferred.makeUnsafe<void>()
  let updating = false
  let problems: readonly RunnerProblemReport[] = []
  let draining: { readonly report: RunnerUpdateDrainReport; readonly switchNow: Deferred.Deferred<void> } | undefined
  const failed = new Set<string>()
  let requiredFailedAt: number | undefined
  /** The newest release offered while an update is under way, which it switches to instead. */
  let newestOffered: string | undefined

  /** An offered update waiting for a quiet moment, which a person can switch now and a protocol refusal turns into a drain. */
  let waitingForQuiet:
    | {
        readonly switchNow: Deferred.Deferred<void>
        readonly drainNow: Deferred.Deferred<void>
        readonly maySwitch: () => boolean
      }
    | undefined

  /** Kitman refused this Runner's client protocol during an update under way, so it drains instead of waiting. */
  let mustDrain = false

  /** A person told the update under way to switch now, which it does as soon as its release is ready. */
  let mustSwitchNow = false

  /** Runs `meanwhile` every second while `effect` runs, and once more at the end. */
  const following = <A, R, R2>(effect: Effect.Effect<A, never, R>, meanwhile: Effect.Effect<void, never, R2>) =>
    Effect.gen(function* () {
      // Interrupting it waits for a run of `meanwhile` under way.
      const fiber = yield* Effect.forkChild(
        Effect.forever(Effect.andThen(Effect.uninterruptible(meanwhile), Effect.sleep('1 second')))
      )

      const result = yield* effect
      yield* Fiber.interrupt(fiber)
      yield* meanwhile

      return result
    })

  const idle = Effect.gen(function* () {
    while ((yield* input.inFlight) > 0) yield* Effect.sleep('1 second')
  })

  const checksInFlight = input.checksInFlight ?? Effect.succeed(false)

  const checksDone = Effect.gen(function* () {
    while (yield* checksInFlight) yield* Effect.sleep('1 second')
  })

  /** Holding no Step and no claim that can bring one. It lasts until the update switches, since no claim goes out in it. */
  const quietNow = () => {
    if (waitingForQuiet === undefined || input.steps === undefined || !waitingForQuiet.maySwitch()) return false
    const { running, claims } = input.steps()

    return running === 0 && claims === 0
  }

  /**
   * Stops claiming and waits for the work in flight, reporting the drain for `version` when it knows it, and runs
   * `meanwhile` every second and once more at the end. It stops waiting after DrainLimit, except for a running
   * Verification, or once told to switch now.
   */
  const drain = <R = never>(version: string | undefined, meanwhile: Effect.Effect<void, never, R> = Effect.void) =>
    Effect.gen(function* () {
      claiming = false
      const since = yield* Clock.currentTimeMillis
      const switchNow = yield* Deferred.make<void>()

      if (mustSwitchNow) yield* Deferred.succeed(switchNow, undefined)

      if (version !== undefined)
        draining = {
          report: {
            version,
            since: toIso(since),
            until: toIso(since + Duration.toMillis(DrainLimit))
          },
          switchNow
        }

      const handBack = Effect.sync(() => Deferred.doneUnsafe(handOver, Exit.void))

      // After DrainLimit agent Steps hand over, while a running Verification finishes unless told to switch now.
      yield* following(
        Effect.raceFirst(
          idle.pipe(Effect.timeoutOrElse({ duration: DrainLimit, orElse: () => Effect.andThen(handBack, checksDone) })),
          Deferred.await(switchNow)
        ),
        meanwhile
      )
    }).pipe(Effect.ensuring(Effect.sync(() => (draining = undefined))))

  /**
   * Keeps claiming until a moment when no Step runs or is being claimed and `maySwitch` allows it, then stops claiming.
   * Programs release their lease whenever they await, so it waits for them only up to ProgramGrace. Answers `drain` once
   * a person requests the update or Kitman refuses this Runner's client protocol.
   */
  const quietMoment = <R>(maySwitch: () => boolean, meanwhile: Effect.Effect<void, never, R>) =>
    Effect.gen(function* () {
      const switchNow = yield* Deferred.make<void>()
      const drainNow = yield* Deferred.make<void>()
      waitingForQuiet = { switchNow, drainNow, maySwitch }

      if (mustDrain) return 'drain' as const

      if (mustSwitchNow) yield* Deferred.succeed(switchNow, undefined)

      const quiet = Effect.gen(function* () {
        while (input.steps === undefined ? !maySwitch() || (yield* input.inFlight) > 0 : !quietNow())
          yield* Effect.sleep('1 second')

        claiming = false
        yield* idle.pipe(Effect.timeoutOrElse({ duration: ProgramGrace, orElse: () => Effect.void }))
      })

      return yield* following(
        Effect.raceAll([
          Effect.as(quiet, 'switch' as const),
          Deferred.await(switchNow).pipe(
            Effect.andThen(Effect.sync(() => (claiming = false))),
            Effect.as('switch' as const)
          ),
          Effect.as(Deferred.await(drainNow), 'drain' as const)
        ]),
        meanwhile
      )
    }).pipe(
      Effect.onInterrupt(() => Effect.sync(() => (claiming = true))),
      Effect.ensuring(Effect.sync(() => (waitingForQuiet = undefined)))
    )

  /** A drain that ends without switching lets this Runner claim again, and run what it claims to its end. */
  const resumeClaiming = () => {
    claiming = true

    if (Deferred.isDoneUnsafe(handOver)) handOver = Deferred.makeUnsafe<void>()
  }

  const channel = () => input.releaseChannel?.() ?? DefaultReleaseChannel

  /** Whether this Runner may run `version`, whatever the control plane serves: a release candidate only on `next`, never a dev build. */
  const onChannel = (version: string) => releaseChannelOffers(channel(), version)

  /** Checks the served manifest before downloading the ~100 MB binary, then verifies it starts. */
  const prepare = (than: string | undefined) =>
    Effect.gen(function* () {
      const manifest = yield* servedKitmanRelease(input.apiUrl).pipe(
        Effect.filterOrFail(
          (found): found is NonNullable<typeof found> => found !== undefined,
          () => new UpdateStepFailed({ step: 'download', reason: `${input.apiUrl} serves no kitman` })
        ),
        step('download')
      )

      // Mid-deploy the old API task still serves the current release; reject before downloading the binary.
      if (than !== undefined && !newerKitmanVersion(manifest.version, than))
        return yield* new NothingNewer({
          reason: `${input.apiUrl} serves kitman ${manifest.version}, not newer than ${than}`
        })

      if (!onChannel(manifest.version))
        return yield* new NothingNewer({
          reason: `${input.apiUrl} serves kitman ${manifest.version}, which the ${channel()} channel this Runner follows does not offer`
        })

      const downloaded = yield* downloadManagedKitman(input.apiUrl, input.platform, manifest).pipe(
        Effect.filterOrFail(
          (found): found is NonNullable<typeof found> => found !== undefined,
          () => new UpdateStepFailed({ step: 'download', reason: `${input.apiUrl} serves no kitman` })
        ),
        step('download')
      )

      const reported = (yield* runCommand(downloaded.kitman, ['--version'], { timeout: '30 seconds' }).pipe(
        step('start')
      )).trim()

      if (reported !== downloaded.version)
        return yield* new UpdateStepFailed({ step: 'start', reason: `it reported version ${reported || 'none'}` })

      return downloaded
    })

  /**
   * Installs the served release; an offered one first waits for a quiet moment, one a person requested or Kitman
   * requires drains at once.
   */
  const attempt = (how: 'offered' | 'requested' | 'required') =>
    Effect.gen(function* () {
      let ready = yield* prepare(input.version)
      const failedOffers = new Set<string>()
      let notServedUntil = 0
      let offChannelRetryAttempt = 0

      /**
       * Gets a newer release offered while the update waits or drains, which a drain then reports; one not served yet,
       * as mid-deploy, is checked again after NewestRetryAfter, and one that fails keeps the release it has. Once the
       * release it has is off its channel, it looks for one to switch to instead with OfferedRetryDelays backoff.
       */
      const getNewest = Effect.gen(function* () {
        const offered = newestOffered
        const current = ready
        const now = yield* Clock.currentTimeMillis

        const offChannel = !onChannel(current.version)

        const newerOffered =
          offered !== undefined && !failedOffers.has(offered) && newerKitmanVersion(offered, current.version)

        if (now < notServedUntil || !(offChannel || newerOffered)) return

        const retryAfter = offChannel ? offeredRetryDelay(offChannelRetryAttempt) : NewestRetryAfter

        yield* prepare(offChannel ? input.version : current.version).pipe(
          Effect.flatMap(newer =>
            Effect.sync(() => {
              ready = newer
              offChannelRetryAttempt = 0

              if (draining !== undefined)
                draining = { ...draining, report: { ...draining.report, version: newer.version } }
            })
          ),
          Effect.catchTags({
            NothingNewer: () =>
              Effect.sync(() => {
                if (offChannel) offChannelRetryAttempt += 1
                notServedUntil = now + Duration.toMillis(retryAfter)
              }),
            UpdateStepFailed: error =>
              Effect.andThen(
                Effect.sync(() => {
                  if (offered !== undefined) failedOffers.add(offered)

                  if (offChannel) {
                    offChannelRetryAttempt += 1
                    notServedUntil = now + Duration.toMillis(retryAfter)
                  }
                }),
                Console.error(
                  `Not switching to ${offered === undefined ? 'a release on its channel' : `kitman ${offered}`}: ${error.reason}. Keeping ${current.version} ready.`
                )
              )
          })
        )
      })

      const maySwitch = () => input.automaticUpdates?.() !== false && onChannel(ready.version)

      if (input.handOff !== undefined) {
        const mayHandOff = Effect.gen(function* () {
          while (!maySwitch() && !mustSwitchNow && !mustDrain) yield* Effect.sleep('1 second')
        })

        if (how === 'offered') yield* following(mayHandOff, getNewest)

        return yield* handOverTo(input.handOff, ready)
      }

      if (how !== 'offered' || (yield* quietMoment(maySwitch, getNewest)) === 'drain')
        yield* drain(ready.version, getNewest)

      yield* linkManagedKitman(ready.kitman).pipe(step('switch'))

      return yield* new RunnerUpdated({ version: ready.version })
    })

  /** Hands over to `release`, then waits for this worker's own work, for its programs only up to ProgramGrace. */
  const handOverTo = (handOff: NonNullable<typeof input.handOff>, release: PreparedRelease) =>
    Effect.gen(function* () {
      yield* handOff(release).pipe(step('start'))
      handedOff = true
      claiming = false

      while (input.steps === undefined ? (yield* input.inFlight) > 0 : input.steps().running > 0)
        yield* Effect.sleep('1 second')

      yield* idle.pipe(Effect.timeoutOrElse({ duration: ProgramGrace, orElse: () => Effect.void }))
      yield* Deferred.succeed(finished, undefined)
    })

  /** Turns an update under way that waits, or will wait, for a quiet moment into a drain. */
  const drainAtOnce = Effect.suspend(() => {
    mustDrain = true

    return waitingForQuiet === undefined ? Effect.void : Deferred.succeed(waitingForQuiet.drainNow, undefined)
  })

  const settled = Effect.sync(() => {
    updating = false
    mustDrain = false
    mustSwitchNow = false
    newestOffered = undefined
  })

  /**
   * Updates to `version` once no Step runs; one `requested`, which a person asked for on a Runner without automatic
   * updates, drains at once, also for an update already under way. `now` switches as soon as the release is ready, also
   * for an update already under way. A release offered while an update is under way joins it, which switches to the newest.
   */
  const update = (version: string, options?: { readonly now?: boolean; readonly requested?: boolean }) =>
    Effect.suspend(() => {
      if (handedOff) return Effect.void

      if (updating && (newestOffered === undefined || newerKitmanVersion(version, newestOffered)))
        newestOffered = version

      const now = options?.now === true

      if (now && updating) {
        mustSwitchNow = true
        const switchNow = draining?.switchNow ?? waitingForQuiet?.switchNow

        return switchNow === undefined ? Effect.void : Deferred.succeed(switchNow, undefined)
      }

      if (updating && options?.requested === true) return drainAtOnce

      const byPerson = now || options?.requested === true

      if (updating || (failed.has(version) && !byPerson)) return Effect.void

      if (failed.delete(version)) problems = []
      updating = true
      mustSwitchNow = now
      const how = options?.requested === true ? 'requested' : 'offered'

      // No later signal comes while this replica stays connected, so it checks again itself with exponential backoff.
      const untilNewer = Effect.gen(function* () {
        let retryAttempt = 0
        let retryVersion = newestOffered ?? version

        for (;;) {
          const reason = yield* attempt(how).pipe(
            Effect.as(undefined),
            Effect.catchTag('NothingNewer', ({ reason }) => Effect.succeed(reason))
          )

          if (reason === undefined) {
            retryAttempt = 0

            return
          }

          const targetVersion = newestOffered ?? version

          if (targetVersion !== retryVersion) {
            retryVersion = targetVersion
            retryAttempt = 0
          }

          const delay = offeredRetryDelay(retryAttempt)
          retryAttempt += 1

          yield* Console.error(
            `Not updating kitman to ${targetVersion} yet: ${reason}. Checking again in ${formatRetryDelay(delay)}.`
          )
          yield* Effect.sleep(delay)
        }
      })

      return untilNewer.pipe(
        Effect.catchTags({
          UpdateStepFailed: ({ step: failedStep, reason }) =>
            Effect.sync(() => {
              failed.add(version)
              resumeClaiming()
              problems = [
                {
                  code: 'update_failed',
                  message: `Updating kitman to ${version} failed at the ${failedStep} step: ${reason}`.slice(0, 500),
                  fix: `It keeps running its current version. Check that this machine reaches ${input.apiUrl}, then run \`kitman runner restart ${input.runnerId}\` here to try again.`.slice(
                    0,
                    500
                  )
                }
              ]
            })
        }),
        Effect.ensuring(settled)
      )
    })

  /**
   * Updates to the release the control plane serves after it refused this Runner's client protocol. A failure keeps
   * this version running, and is tried again after RequiredRetryAfter; Kitman reports it as `update_required`.
   */
  const updateRequired = Effect.gen(function* () {
    if (handedOff) return
    const now = yield* Clock.currentTimeMillis

    // Kitman gives it no work, so an offered update waiting for a quiet moment drains instead.
    if (updating) return yield* drainAtOnce

    if (requiredFailedAt !== undefined && now - requiredFailedAt < Duration.toMillis(RequiredRetryAfter)) return
    updating = true

    const retryLater = (failedStep: string, reason: string) =>
      Effect.gen(function* () {
        requiredFailedAt = yield* Clock.currentTimeMillis
        resumeClaiming()

        yield* Console.error(
          `Kitman refuses this Runner's client protocol, and updating kitman failed at the ${failedStep} step: ${reason}. Trying again in ${Duration.toMinutes(RequiredRetryAfter)} minutes.`
        )
      })

    return yield* attempt('required').pipe(
      Effect.catchTags({
        NothingNewer: ({ reason }) => retryLater('download', reason),
        UpdateStepFailed: ({ step: failedStep, reason }) => retryLater(failedStep, reason)
      }),
      Effect.ensuring(settled)
    )
  })

  /** Whether the control plane serves a release newer than this one; one serving none counts as newer. */
  const servesNewer = (served: { readonly version: string } | undefined) =>
    input.version === undefined ||
    served === undefined ||
    (newerKitmanVersion(served.version, input.version) && onChannel(served.version))

  /**
   * For a Runner that cannot update itself: once its work in flight finishes, or DrainLimit passes, fails with `stop`.
   * While the control plane serves no newer release, as mid-deploy, it keeps running and checks again after
   * RequiredRetryAfter.
   */
  const stopWhenDrained = <E>(stop: E) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis

      if (
        updating ||
        (requiredFailedAt !== undefined && now - requiredFailedAt < Duration.toMillis(RequiredRetryAfter))
      )
        return
      updating = true

      const served =
        input.version === undefined
          ? Result.succeed(undefined)
          : yield* Effect.result(servedKitmanRelease(input.apiUrl))

      if (Result.isSuccess(served) && servesNewer(served.success))
        return yield* Effect.andThen(drain(served.success?.version), Effect.fail(stop))

      requiredFailedAt = now
      updating = false

      const reason = Result.isSuccess(served)
        ? `serves kitman ${served.success?.version}, not newer than this Runner's ${input.version} on its ${channel()} channel`
        : `its release could not be read: ${served.failure.message}`

      yield* Console.error(
        `Kitman refuses this Runner's client protocol, but ${reason}. Checking again in ${Duration.toMinutes(RequiredRetryAfter)} minutes.`
      )
    })

  /** For a Runner that cannot update itself, such as one in a container, offered `version`. */
  const cannotUpdate = (version: string) =>
    Effect.sync(() => {
      problems = [
        {
          code: 'update_required',
          message: `This Runner cannot update itself here, and its control plane serves kitman ${version}, newer than the one it runs.`,
          fix: `Run it from an image with kitman ${version}, then start it again.`
        }
      ]
    })

  /**
   * For a Runner in a container that a person asked to drain: stops claiming, reports `updateDrain` for `version`,
   * waits for its work in flight (up to DrainLimit for agent Steps, until finished for Verifications), then fails with
   * `stop` so its supervisor ends the pod.
   */
  const drainAndStop = <E>(version: string, stop: E) =>
    Effect.suspend(() => {
      if (updating) return Effect.void
      updating = true

      return Effect.andThen(drain(version), Effect.fail(stop)).pipe(Effect.ensuring(settled))
    })

  return {
    /** False while the Runner drains for an update, or pauses claiming to switch to one. */
    claiming: () => claiming && !quietNow(),
    /** Done once this worker handed over and its last work ended. */
    finished: Deferred.await(finished),
    /** The drain for an update under way, which its heartbeat reports. */
    updateDrain: () => draining?.report,
    problems: () => problems,
    /**
     * Runs `work`, such as an agent Step, until a drain reaches DrainLimit, then gives it back to Kitman as deferred, so
     * it resumes elsewhere from its last checkpoint while this Runner's Verifications finish.
     */
    handsOver: <A, E, R>(work: Effect.Effect<A, E, R>): Effect.Effect<A | HandedOver, E, R> =>
      Effect.suspend(() => Effect.raceFirst(work, Effect.as(Deferred.await(handOver), handedOver))),
    update,
    cannotUpdate,
    drainAndStop,
    updateRequired,
    stopWhenDrained
  }
}
