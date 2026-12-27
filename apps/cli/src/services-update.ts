import type { Environment } from '@kitman/agent-runtime/environment/engine'
import type { PausableEngine } from '@kitman/agent-runtime/environment/engine-pause'
import { MaxServicesUpdateRuns, type RunnerProblemReport, type RunnerServicesUpdateReport } from '@kitman/core'
import { toIso } from '@kitman/core/time'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { endEngineVms } from './runner-engine'
import type { ServiceUpdate } from './service-switch'

/** How long a Runner looks for a moment without Environments before it stops claiming work that needs one. */
const claimsFor = Duration.hours(24)

const looksEvery = '1 second'

/** How long until a download that failed is tried again. */
const downloadRetryAfter = '10 minutes'

/** Reads and keeps since when the Runner waits, so its restarts do not make it wait anew. */
const waitKeptIn = (file: string) => {
  const now = Clock.currentTimeMillis

  return {
    since: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const kept = Date.parse(yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => '')))
      const since = Number.isNaN(kept) ? yield* now : Math.min(kept, yield* now)
      yield* fs.writeFileString(file, toIso(since))

      return since
    }).pipe(Effect.catch(() => now)),
    end: Effect.gen(function* () {
      yield* (yield* FileSystem.FileSystem).remove(file, { force: true })
    }).pipe(Effect.ignore)
  }
}

const problemOf = (
  runnerId: string,
  { service, version }: ServiceUpdate,
  step: 'download' | 'switch',
  { message }: Error
): RunnerProblemReport => {
  const unit = `kitman-${service.toLowerCase()}-${runnerId}.service`

  return {
    code: 'update_failed',
    message: `Updating the ${service} to ${version} failed at the ${step} step: ${message}`.slice(0, 500),
    fix:
      step === 'download'
        ? `It keeps running its current version and tries again every ${Duration.toMinutes(downloadRetryAfter)} minutes. Check that this machine reaches github.com and has free disk space.`
        : `See why in \`journalctl --user --unit ${unit}\`, then run \`kitman runner restart ${runnerId}\` here to try again.`
  }
}

/** The Problem of an Engine that does not answer while VMs of it may run, for which `updates` wait. */
const notAnswering = (
  runnerId: string,
  updates: readonly ServiceUpdate[],
  { message }: { readonly message: string }
): RunnerProblemReport => ({
  code: 'update_failed',
  message:
    `Updating the ${updates.map(({ service, version }) => `${service} to ${version}`).join(' and the ')} waits: the Engine does not say which Environments run on it, and VMs of it may. ${message}`.slice(
      0,
      500
    ),
  fix: `If this stays, end its VMs with \`${endEngineVms(runnerId)}\` here. Their work starts over, and the Runner then makes the update.`
})

/** `problems` with every `update_failed` in one, as Kitman keeps one Problem of a code. */
export const joinedUpdateFailures = (problems: readonly RunnerProblemReport[]): readonly RunnerProblemReport[] => {
  const failures = problems.filter(({ code }) => code === 'update_failed')
  const [first] = failures

  if (first === undefined || failures.length === 1) return problems
  const share = Math.floor(500 / failures.length) - 1

  const joined = (text: 'message' | 'fix') =>
    [...new Set(failures.map(problem => problem[text]))].map(each => each.slice(0, share)).join(' ')

  return problems.flatMap(problem => {
    if (problem === first) return [{ ...first, message: joined('message'), fix: joined('fix') }]

    return problem.code === 'update_failed' ? [] : [problem]
  })
}

/**
 * Takes the versions of the Engine and Egress that this `kitman` brings into use at a moment when no Environment runs.
 * It looks for one while the Runner claims as usual, and after `claimsFor` has the Runner claim no work that needs an
 * Environment until it comes. A version that does not answer is not tried again before the Runner restarts.
 */
export const servicesUpdater = (input: {
  readonly runnerId: string
  readonly engine: PausableEngine
  /** Where it keeps since when it waits. */
  readonly waitFile: string
}) => {
  const wait = waitKeptIn(input.waitFile)
  let claiming = true
  let switching = false
  let notDownloaded: readonly RunnerProblemReport[] = []
  let notSwitched: readonly RunnerProblemReport[] = []
  let engineSilent: RunnerProblemReport | undefined
  let replacesUnusable = false
  let report: RunnerServicesUpdateReport | undefined

  /** Downloads and checks each of `updates`, and gives those that are ready. */
  const prepare = (updates: readonly ServiceUpdate[]) =>
    Effect.gen(function* () {
      const failed: RunnerProblemReport[] = []

      const ready = yield* Effect.filter(updates, update =>
        update.prepare.pipe(
          Effect.as(true),
          Effect.catch(error =>
            Effect.sync(() => {
              failed.push(problemOf(input.runnerId, update, 'download', error))

              return false
            })
          )
        )
      )

      notDownloaded = failed

      return ready
    })

  const take = (updates: readonly ServiceUpdate[]) =>
    Effect.acquireUseRelease(
      Effect.sync(() => (switching = true)),
      () =>
        Effect.forEach(
          updates,
          update =>
            update.take.pipe(
              Effect.tap(() =>
                Effect.logInfo('runner_service_updated', { service: update.service, version: update.version })
              ),
              Effect.catch(error =>
                Effect.sync(() => {
                  notSwitched = [...notSwitched, problemOf(input.runnerId, update, 'switch', error)]
                })
              )
            ),
          { discard: true }
        ),
      () => Effect.sync(() => (switching = false))
    )

  const waitingFor = (updates: readonly ServiceUpdate[], since: number, running: readonly Environment[]) => {
    const versionOf = (service: ServiceUpdate['service']) => updates.find(update => update.service === service)?.version
    const engine = versionOf('Engine')
    const egress = versionOf('Egress')

    return {
      ...(engine === undefined ? undefined : { engine }),
      ...(egress === undefined ? undefined : { egress }),
      since: toIso(since),
      claimsUntil: toIso(updates.some(({ unusable }) => unusable) ? since : since + Duration.toMillis(claimsFor)),
      runIds: [...new Set(running.flatMap(({ work }) => work.runId ?? []))].toSorted().slice(0, MaxServicesUpdateRuns)
    } satisfies RunnerServicesUpdateReport
  }

  /** Takes what `ready` gives at the first moment without Environments, and gives what it took. */
  const takeOnceNoneRuns = (ready: () => readonly ServiceUpdate[]) =>
    Effect.gen(function* () {
      const since = yield* wait.since
      let running: readonly Environment[] = []

      while (true) {
        // A download that failed before may be ready by now.
        const updates = ready()
        const waiting = waitingFor(updates, since, running)
        report = waiting
        replacesUnusable = updates.some(({ unusable }) => unusable)
        claiming = (yield* Clock.currentTimeMillis) < Date.parse(waiting.claimsUntil)

        const looked = yield* input.engine.whileNoneRuns(take(updates)).pipe(
          Effect.tap(() => Effect.sync(() => (engineSilent = undefined))),
          Effect.catch(error => {
            engineSilent = notAnswering(input.runnerId, updates, error)

            return Effect.undefined
          })
        )

        if (looked?.done === true) {
          yield* wait.end

          return updates
        }

        if (looked !== undefined) {
          running = looked.running
          report = waitingFor(updates, since, running)
        }

        yield* Effect.sleep(looksEvery)
      }
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          claiming = true
          replacesUnusable = false
          engineSilent = undefined
          report = undefined
        })
      )
    )

  return {
    /** False while the Runner is to claim no work that needs an Environment. */
    claiming: () => claiming && !switching,
    /** Whether it waits to replace an Egress that this Runner cannot use. */
    replacesUnusable: () => replacesUnusable,
    /** Whether a service is being switched, and so may not answer. */
    switching: () => switching,
    /** The update it waits to make, and what for, which its heartbeat reports. */
    report: () => report,
    problems: () => [...notDownloaded, ...notSwitched, ...(engineSilent === undefined ? [] : [engineSilent])],
    /** Makes `updates`, and runs `switched` after each switch, also one that put the old version back. */
    update: <E, R>(updates: readonly ServiceUpdate[], switched: Effect.Effect<void, E, R>) =>
      Effect.gen(function* () {
        if (updates.length === 0) return yield* wait.end
        let left = updates
        let ready: readonly ServiceUpdate[] = []

        const download = Effect.gen(function* () {
          const prepared = yield* prepare(left)
          left = left.filter(update => !prepared.includes(update))
          ready = [...ready, ...prepared]
        })

        const downloadLeft = Effect.gen(function* () {
          while (left.length > 0) {
            yield* Effect.sleep(downloadRetryAfter)
            yield* download
          }
        })

        const takeReady = Effect.gen(function* () {
          while (ready.length > 0 || left.length > 0) {
            if (ready.length === 0) {
              yield* Effect.sleep(looksEvery)
              continue
            }

            const cutOff = ready.filter(update => update.cutOff)

            if (cutOff.length > 0) yield* input.engine.whilePaused(take(cutOff))
            const taken = cutOff.length > 0 ? cutOff : yield* takeOnceNoneRuns(() => ready)
            ready = ready.filter(update => !taken.includes(update))
            yield* switched
          }
        })

        yield* download
        yield* Effect.all([downloadLeft, takeReady], { concurrency: 'unbounded', discard: true })
      })
  }
}
