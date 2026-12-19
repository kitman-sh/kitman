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

/** Work an update drain gave back to Kitman at DrainLimit. */
type HandedOver = { readonly status: 'deferred' }

const handedOver: HandedOver = { status: 'deferred' }

/** How long a Runner that Kitman refuses for its client protocol waits after a failed update before trying again. */
export const RequiredRetryAfter = Duration.minutes(10)

/** How long a Runner offered a release waits to check again when the control plane serves none newer, as mid-deploy. */
const OfferedRetryAfter = Duration.minutes(2)

/** Whether this Work Unit is a Verification, whose checks, command or deploy an update drain lets finish past DrainLimit. */
export const holdsUpdateDrain = (work: WorkUnit) => work.kind === 'verification'

/**
 * Updates a Runner's managed `kitman` when its control plane signals a new version: download and verify it, check that
 * it starts, stop claiming, wait for the work in flight, switch the link and exit. A failure before the switch keeps
 * this version running and claiming, and is reported as `update_failed` until the Runner restarts; that version is
 * not tried again before then.
 */
export const runnerUpdater = (input: {
  readonly apiUrl: string
  readonly runnerId: string
  readonly platform: NodeJS.Platform
  readonly inFlight: Effect.Effect<number>
  /** True while a Verification runs on this Runner, which the drain lets finish past DrainLimit. */
  readonly checksInFlight?: Effect.Effect<boolean>
  /** The kitman this Runner runs, so a refusal from an older Kitman mid-deploy does not downgrade it. */
  readonly version?: string
  /** The channel its Workspace follows now; `stable` when left out. */
  readonly releaseChannel?: () => ReleaseChannel | undefined
}) => {
  let claiming = true
  /** Done at a drain's DrainLimit: work run through `handsOver` goes back to Kitman then. */
  let handOver = Deferred.makeUnsafe<void>()
  let updating = false
  let problems: readonly RunnerProblemReport[] = []
  let draining: { readonly report: RunnerUpdateDrainReport; readonly switchNow: Deferred.Deferred<void> } | undefined
  const failed = new Set<string>()
  let requiredFailedAt: number | undefined
  /** The newest release offered while an update is under way, which it switches to instead. */
  let newestOffered: string | undefined

  /**
   * Stops claiming and waits for the work in flight, reporting the drain for `version` when it knows it, and runs
   * `meanwhile` every second and once more at the end. It stops waiting after DrainLimit, or once told to switch now.
   */
  const drain = <R = never>(version: string | undefined, meanwhile: Effect.Effect<void, never, R> = Effect.void) =>
    Effect.gen(function* () {
      claiming = false
      const since = yield* Clock.currentTimeMillis
      const switchNow = yield* Deferred.make<void>()

      if (version !== undefined)
        draining = {
          report: {
            version,
            since: toIso(since),
            until: toIso(since + Duration.toMillis(DrainLimit))
          },
          switchNow
        }

      const checksInFlight = input.checksInFlight ?? Effect.succeed(false)

      const idle = Effect.gen(function* () {
        while ((yield* input.inFlight) > 0) yield* Effect.sleep('1 second')
      })

      const checksDone = Effect.gen(function* () {
        while (yield* checksInFlight) yield* Effect.sleep('1 second')
      })

      // Interrupting it waits for a run of `meanwhile` under way.
      const following = yield* Effect.forkChild(
        Effect.forever(Effect.andThen(Effect.uninterruptible(meanwhile), Effect.sleep('1 second')))
      )

      const handBack = Effect.sync(() => Deferred.doneUnsafe(handOver, Exit.void))

      // After DrainLimit agent Steps hand over, while a running Verification finishes unless told to switch now.
      yield* Effect.raceFirst(
        idle.pipe(Effect.timeoutOrElse({ duration: DrainLimit, orElse: () => Effect.andThen(handBack, checksDone) })),
        Deferred.await(switchNow)
      )
      yield* Fiber.interrupt(following)
      yield* meanwhile
    }).pipe(Effect.ensuring(Effect.sync(() => (draining = undefined))))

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

  const attempt = Effect.gen(function* () {
    let ready = yield* prepare(input.version)
    const tried = new Set<string>()

    /** Gets a newer release offered during the drain, which it then reports; failing to get it keeps the one it has. */
    const getNewest = Effect.suspend(() => {
      const offered = newestOffered
      const current = ready

      if (offered === undefined || tried.has(offered) || !newerKitmanVersion(offered, current.version))
        return Effect.void
      tried.add(offered)

      return prepare(current.version).pipe(
        Effect.flatMap(newer =>
          Effect.sync(() => {
            ready = newer

            if (draining !== undefined)
              draining = { ...draining, report: { ...draining.report, version: newer.version } }
          })
        ),
        Effect.catch(error =>
          Console.error(`Not switching to kitman ${offered}: ${error.reason}. Switching to ${current.version}.`)
        )
      )
    })

    yield* drain(ready.version, getNewest)

    yield* linkManagedKitman(ready.kitman).pipe(step('switch'))

    return yield* new RunnerUpdated({ version: ready.version })
  }).pipe(Effect.ensuring(Effect.sync(() => (newestOffered = undefined))))

  /**
   * Updates to `version` once the work in flight finishes; `now` ends a drain already under way without waiting. A
   * release offered while an update is under way joins it, which switches to the newest.
   */
  const update = (version: string, options?: { readonly now?: boolean }) =>
    Effect.suspend(() => {
      if (updating && (newestOffered === undefined || newerKitmanVersion(version, newestOffered)))
        newestOffered = version

      if (options?.now === true && draining !== undefined) return Deferred.succeed(draining.switchNow, undefined)

      if (updating || failed.has(version)) return Effect.void
      updating = true

      // No later signal comes while this replica stays connected, so it checks again itself.
      const untilNewer = Effect.gen(function* () {
        for (;;) {
          const reason = yield* attempt.pipe(Effect.catchTag('NothingNewer', ({ reason }) => Effect.succeed(reason)))

          yield* Console.error(
            `Not updating kitman to ${version} yet: ${reason}. Checking again in ${Duration.toMinutes(OfferedRetryAfter)} minutes.`
          )
          yield* Effect.sleep(OfferedRetryAfter)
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
        Effect.ensuring(Effect.sync(() => (updating = false)))
      )
    })

  /**
   * Updates to the release the control plane serves after it refused this Runner's client protocol. A failure keeps
   * this version running, and is tried again after RequiredRetryAfter; Kitman reports it as `update_required`.
   */
  const updateRequired = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis

    if (updating || (requiredFailedAt !== undefined && now - requiredFailedAt < Duration.toMillis(RequiredRetryAfter)))
      return
    updating = true

    const retryLater = (failedStep: string, reason: string) =>
      Effect.gen(function* () {
        requiredFailedAt = yield* Clock.currentTimeMillis
        resumeClaiming()

        yield* Console.error(
          `Kitman refuses this Runner's client protocol, and updating kitman failed at the ${failedStep} step: ${reason}. Trying again in ${Duration.toMinutes(RequiredRetryAfter)} minutes.`
        )
      })

    return yield* attempt.pipe(
      Effect.catchTags({
        NothingNewer: ({ reason }) => retryLater('download', reason),
        UpdateStepFailed: ({ step: failedStep, reason }) => retryLater(failedStep, reason)
      }),
      Effect.ensuring(Effect.sync(() => (updating = false)))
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

  return {
    /** False while the Runner drains for an update. */
    claiming: () => claiming,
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
    updateRequired,
    stopWhenDrained
  }
}
