import type { Environment } from '@kitman/agent-runtime/environment/engine'
import type { PausableEngine } from '@kitman/agent-runtime/environment/engine-pause'
import { MaxServicesUpdateRuns, type RunnerProblemReport, type RunnerServicesUpdateReport } from '@kitman/core'
import { toIso } from '@kitman/core/time'
import * as Clock from 'effect/Clock'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Scope from 'effect/Scope'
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

/** The Engine does not list its Environments, and VMs of some still run, so nobody can say when they have ended. */
const unknownProblem = (
  runnerId: string,
  updates: readonly ServiceUpdate[],
  { message }: Error
): RunnerProblemReport => {
  const unit = `kitman-engine-${runnerId}.service`
  const versions = updates.map(({ service, version }) => `the ${service} to ${version}`).join(' and ')

  return {
    code: 'update_failed',
    message:
      `Updating ${versions} waits for the Environments that run, and the Engine does not say when they end: ${message}`.slice(
        0,
        500
      ),
    fix: `See why in \`journalctl --user --unit ${unit}\`. To not wait, end them with \`systemctl --user kill --signal=SIGKILL ${unit}\`, then run \`kitman runner engine install --runner ${runnerId}\`.`
  }
}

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
  /** Whether VMs of the Engine run, for when it does not say so itself. */
  readonly vmsRun: Effect.Effect<boolean, Error, FileSystem.FileSystem>
  /** Where it keeps since when it waits. */
  readonly waitFile: string
  /** False while another process of the Runner may start Environments, whose services stay as they are; true when left out. */
  readonly maySwitch?: () => boolean
  /** Deletes the spare Environment and has none made until the scope closes. */
  readonly withheldSpare?: Effect.Effect<void, never, Scope.Scope>
}) => {
  const maySwitch = input.maySwitch ?? (() => true)
  const withheldSpare = input.withheldSpare ?? Effect.void
  const wait = waitKeptIn(input.waitFile)
  let claiming = true
  let switching = false
  let notDownloaded: readonly RunnerProblemReport[] = []
  let notSwitched: readonly RunnerProblemReport[] = []
  let unknown: RunnerProblemReport | undefined
  /** Those that are downloaded, and wait to be switched to. */
  let ready: readonly ServiceUpdate[] = []
  let report: RunnerServicesUpdateReport | undefined

  /** Downloads and checks each of `updates`, and gives those that are ready. */
  const prepare = (updates: readonly ServiceUpdate[]) =>
    Effect.gen(function* () {
      const failed: RunnerProblemReport[] = []

      const prepared = yield* Effect.filter(updates, update =>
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

      return prepared
    })

  const take = (updates: readonly ServiceUpdate[]) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        switching = true
        ready = ready.filter(update => !updates.includes(update))
      }),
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

  /** Takes all that are `ready` at a moment when no Environment runs, those downloaded while it waits too. */
  const takeOnceNoneRuns = Effect.gen(function* () {
    const since = yield* wait.since
    let running: readonly Environment[] = []
    let spareWithheld = false

    const look = input.engine.whileNoneRuns(
      Effect.suspend(() => take(ready)),
      input.vmsRun
    )

    while (true) {
      report = waitingFor(ready, since, running)
      claiming = (yield* Clock.currentTimeMillis) < Date.parse(report.claimsUntil)

      if (!maySwitch()) {
        yield* Effect.sleep(looksEvery)
        continue
      }

      if (!claiming && !spareWithheld) {
        spareWithheld = true
        yield* withheldSpare
      }

      const looked = yield* look.pipe(
        Effect.filterOrElse(
          found => found.done || found.onlySpare !== true,
          () => Effect.scoped(Effect.andThen(withheldSpare, look))
        ),
        Effect.tap(() => Effect.sync(() => (unknown = undefined))),
        Effect.catch(error =>
          Effect.sync(() => {
            unknown = unknownProblem(input.runnerId, ready, error)
          })
        )
      )

      if (looked !== undefined) {
        if (looked.done) return yield* wait.end
        running = looked.running
        report = waitingFor(ready, since, running)
      }

      yield* Effect.sleep(looksEvery)
    }
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        claiming = true
        report = undefined
        unknown = undefined
      })
    ),
    Effect.scoped
  )

  return {
    /** False while the Runner is to claim no work that needs an Environment. */
    claiming: () => claiming && !switching,
    /** Whether it claims no such work only so that what runs ends: checks that were left running go on. */
    waitsForWork: () => !claiming && !switching,
    /** Whether it is to replace an Egress that runs, but that this Runner cannot tell of new Environments. */
    replacesUnusable: () => ready.some(({ unusable }) => unusable),
    /** Whether a service is being switched, and so may not answer. */
    switching: () => switching,
    /** The update it waits to make, and what for, which its heartbeat reports. */
    report: () => report,
    problems: () => [...notDownloaded, ...(unknown === undefined ? [] : [unknown]), ...notSwitched],
    /** Makes `updates`, and runs `switched` after each switch, also one that put the old version back. */
    update: <E, R>(updates: readonly ServiceUpdate[], switched: Effect.Effect<void, E, R>) =>
      Effect.gen(function* () {
        if (updates.length === 0) return yield* wait.end
        let missing = updates

        const download = Effect.gen(function* () {
          const prepared = yield* prepare(missing)
          missing = missing.filter(update => !prepared.includes(update))
          ready = [...ready, ...prepared]
        })

        yield* download

        yield* Effect.gen(function* () {
          while (missing.length > 0) {
            yield* Effect.sleep(downloadRetryAfter)
            yield* download
          }
        }).pipe(Effect.forkScoped)

        while (ready.length > 0 || missing.length > 0) {
          if (ready.length === 0) {
            yield* Effect.sleep(looksEvery)
            continue
          }

          const cutOff = ready.filter(update => update.cutOff)

          if (cutOff.length > 0 && !maySwitch()) {
            yield* Effect.sleep(looksEvery)
            continue
          }

          // Before the pause, which what makes a spare would wait for.
          if (cutOff.length > 0)
            yield* Effect.scoped(Effect.andThen(withheldSpare, input.engine.whilePaused(take(cutOff))))

          if (ready.length > 0) yield* takeOnceNoneRuns

          yield* switched
        }
      }).pipe(Effect.scoped)
  }
}
