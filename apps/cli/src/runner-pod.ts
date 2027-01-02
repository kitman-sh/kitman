import { askEngine } from '@kitman/agent-runtime/environment/engine-health'
import { KitmanProgram } from '@kitman/agent-runtime/environment/harnesses'
import { resolveRunnerDataDir, runnerDataLayout } from '@kitman/agent-runtime/runner-storage'
import { digestSha256 } from '@kitman/core/crypto'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import type { StoredAgentCredential } from './auth'
import { requireOpenApi } from './commands'
import {
  readJsonFile,
  refusedPairingCodesPath,
  runnerPodCheckedPath,
  runnerPodIdentityPath,
  writePrivateJsonFile
} from './config'
import { CliError } from './errors'
import { readRunnerCredentialFile, type RunnerCredentialFile } from './herdr-runner-credential'
import { redeemPairingCode, runnerServiceFile, runnerServiceName, ServiceManager } from './init'
import { openPodServices, type PodService } from './pod-services'
import { RunnerEgressProblem } from './runner-egress'
import { engineServiceName, runnerEngineCommand, runnerEnvironments } from './runner-engine'
import { runnerPodName, serviceLog } from './runner-pod-advice'
import { RunnerDrainedExitCode } from './runner-update'
import { checkMachine, firstCheck, joiningProblemOf, pairingReporter, requireVmSandbox } from './vm-joining'

/** How long a pod waits before it reads its pairing code again, sets itself up again, and looks at its services. */
export const RunnerPodPace = Context.Reference<{
  readonly code: Duration.Input
  readonly setUp: Duration.Input
  readonly readiness: Duration.Input
}>('kitman/cli/RunnerPodPace', {
  defaultValue: () => ({ code: '10 seconds', setUp: '1 minute', readiness: '2 seconds' })
})

/** What starts this `kitman` as the pod's Runner; tests substitute a program. */
export const RunnerPodProgram = Context.Reference<Effect.Effect<readonly string[]>>('kitman/cli/RunnerPodProgram', {
  defaultValue: () =>
    Effect.map(KitmanProgram, compiled =>
      compiled === undefined ? [process.execPath, `${import.meta.dirname}/index.ts`] : [process.execPath]
    )
})

const podSettings = Effect.gen(function* () {
  const name = yield* runnerPodName
  const ordinal = /-(\d+)$/u.exec(name ?? '')?.[1]

  if (name === undefined || ordinal === undefined)
    return yield* new CliError({
      message:
        'kitman runner pod runs in a pod of a StatefulSet, whose name KITMAN_POD_NAME gives, such as kitman-runner-0.'
    })

  return {
    name,
    ordinal,
    codes: yield* Config.String('KITMAN_PAIRING_CODES_DIR').pipe(Config.withDefault('/etc/kitman/pairing-codes')),
    state: yield* Config.String('KITMAN_POD_STATE_DIR').pipe(Config.withDefault('/run/kitman'))
  }
})

type PodSettings = Effect.Success<typeof podSettings>

const RefusedCodes = Schema.Record(Schema.String, Schema.String)

const readRefusedCodes = Effect.gen(function* () {
  const kept = Schema.decodeUnknownOption(RefusedCodes)(yield* readJsonFile(yield* refusedPairingCodesPath))

  return Option.getOrElse(kept, (): typeof RefusedCodes.Type => ({}))
})

const newCode = ({ ordinal }: PodSettings) =>
  `Make a pairing code for a new shared Runner on the Runners page, and store it in the Secret under ${ordinal}. This pod reads it again by itself, and joins then.`

/** Why Kitman refused a pairing code for good; undefined for a failure that another try may not have. */
const refusalOf = (error: Error) => {
  if (!(error instanceof KitmanClientError)) return undefined

  switch (error.code) {
    case 'pairing_code_redeemed':
      return 'was already used. Each code works once.'
    case 'pairing_code_expired':
      return 'has ended. A code works for 10 minutes.'
    case 'pairing_code_unknown':
      return 'is not one this Kitman knows. Check that it is copied whole, and that KITMAN_API_URL names the Kitman it comes from.'
    default:
      return error.status === 400 || error.status === 403 || error.status === 422
        ? `was refused: ${error.message}`
        : undefined
  }
}

type Reporter = Effect.Success<ReturnType<typeof pairingReporter>>

type Attempt =
  | {
      readonly apiUrl: string
      readonly runnerId: string
      readonly credential: StoredAgentCredential
      readonly report: Reporter
    }
  /** What a person is told, and the code that is worth another try only some time later, if any. */
  | { readonly said: string; readonly again?: string }

const toldWhy = (said: string, again?: string): Attempt => ({ said, ...(again === undefined ? undefined : { again }) })

/** The code under this pod's ordinal; empty without one. */
const readCode = (pod: PodSettings) =>
  Effect.flatMap(FileSystem.FileSystem, fs => fs.readFileString(`${pod.codes}/${pod.ordinal}`)).pipe(
    Effect.map(text => text.trim()),
    Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed(''))
  )

/** Tries to join with the code under this pod's ordinal; `check` looks at the machine before a code is spent. */
const tryJoining = <E extends Error, R>(apiUrl: string, pod: PodSettings, check: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const code = yield* readCode(pod)

    if (code === '') return toldWhy(`There is no pairing code under ${pod.ordinal} in the Secret. ${newCode(pod)}`)

    const refusedPath = yield* refusedPairingCodesPath
    const refusedCodes = yield* readRefusedCodes
    const codeHash = digestSha256(`${apiUrl} ${code}`, 'hex')
    const refused = (refusal: string) => toldWhy(`The pairing code under ${pod.ordinal} ${refusal} ${newCode(pod)}`)
    const refusedBefore = refusedCodes[codeHash]

    if (refusedBefore !== undefined) return refused(refusedBefore)

    // It stays on the volume, so no later process of this pod sends the code again.
    const refuse = (refusal: string) =>
      Effect.as(writePrivateJsonFile(refusedPath, { ...refusedCodes, [codeHash]: refusal }), refused(refusal))

    const report = yield* pairingReporter(apiUrl, code)

    return yield* Effect.gen(function* () {
      yield* requireOpenApi(apiUrl)
      yield* report({ step: 'checking_machine' })
      yield* check
      yield* report({ step: 'installing' })
      const { redeemed, keys } = yield* redeemPairingCode(apiUrl, code, { sandbox: 'vm' })

      if (!('runnerId' in redeemed))
        return yield* refuse("signs a person in on their own machine, and was spent. A pod takes a Runner's code.")

      if (redeemed.role === 'deploy')
        return yield* refuse('is for a Runner that runs only deploys, on its machine itself, and was spent.')

      const { runnerId } = redeemed
      const credential = { agentId: redeemed.agentIdentityId, hostId: redeemed.credentialHostId, ...keys }
      const file: RunnerCredentialFile = { apiUrl, runnerId, ...credential }

      yield* writePrivateJsonFile(yield* runnerPodIdentityPath, file)

      return { apiUrl, runnerId, credential, report } satisfies Attempt
    }).pipe(
      Effect.catch(error => {
        const refusal = refusalOf(error)

        if (refusal !== undefined) return refuse(refusal)
        const problem = joiningProblemOf(error)

        return Effect.as(
          report({ step: 'failed', problem }),
          toldWhy(`This pod did not join yet, and tries again by itself. ${problem.message} ${problem.fix}`, code)
        )
      })
    )
  })

/** Waits until this pod joined with a code of its own, saying why it has not each time that changes. */
const joinWithCode = (apiUrl: string, pod: PodSettings) =>
  Effect.gen(function* () {
    const pace = yield* RunnerPodPace
    let machinePassed = false
    let lastSaid: string | undefined

    const untilOtherCode = (code: string) =>
      readCode(pod).pipe(
        Effect.filterOrFail(now => now !== code),
        Effect.retry(Schedule.spaced(pace.code))
      )

    const check = Effect.gen(function* () {
      if (machinePassed) return
      yield* checkMachine
      machinePassed = true
    })

    while (true) {
      const attempt = yield* tryJoining(apiUrl, pod, check).pipe(
        Effect.catch(({ message }) => Effect.succeed(toldWhy(`It tries again by itself. ${message}`)))
      )

      if ('runnerId' in attempt) {
        yield* Console.log(`${pod.name} joined ${apiUrl} as Runner ${attempt.runnerId}.`)

        return attempt
      }

      if (attempt.said !== lastSaid) yield* Console.error(`${pod.name} has not joined Kitman. ${attempt.said}`)
      lastSaid = attempt.said
      yield* Effect.sleep(pace.code)

      if (attempt.again !== undefined) yield* Effect.timeoutOption(untilOtherCode(attempt.again), pace.setUp)
    }
  })

/** The identity this pod's volume keeps, which it joins with but once. */
const podIdentity = (apiUrl: string, pod: PodSettings) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* runnerPodIdentityPath

    if (!(yield* fs.exists(path))) return yield* joinWithCode(apiUrl, pod)
    const known = yield* readRunnerCredentialFile(path)

    return { ...known, report: yield* pairingReporter(known.apiUrl, undefined) }
  })

/** What an Engine and Egress need of the pod's environment, without the keys of its agents. */
const unitVariables =
  /^(?:HOME|PATH|TMPDIR|LANG|LC_\w+|TZ|KITMAN_(?:HOME|HERDR_ROOT_DIR|POD_NAME)|XDG_\w+|SSL_CERT_\w+|NODE_EXTRA_CA_CERTS|(?:https?|no|all)_proxy)$/iu

/** `kitman runner pod`: joins this pod once, then keeps its Runner, Engine and Egress running, each on its own. */
export const runnerPodCommand = (apiUrl: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const pod = yield* podSettings
    const pace = yield* RunnerPodPace
    const home = yield* Config.String('HOME')
    const readyFile = `${pod.state}/ready`
    const runnerReadyFile = `${pod.state}/runner-ready`
    const drainedFile = `${pod.state}/drained`

    // An earlier process of this pod may have left them.
    yield* fs.makeDirectory(pod.state, { recursive: true })
    yield* fs.remove(readyFile, { force: true })
    yield* fs.remove(runnerReadyFile, { force: true })

    // A drained pod waits to be deleted so Kubernetes replaces it from the StatefulSet's image; a container restart in
    // the same pod must not resume claiming on the old image.
    if (yield* fs.exists(drainedFile)) {
      yield* Console.log(
        `${pod.name} drained and stopped. Delete it so Kubernetes replaces it from the StatefulSet's image.`
      )

      return
    }

    const services = yield* openPodServices({
      units: (yield* runnerServiceFile('linux', 'any')).replace(/\/[^/]*$/u, ''),
      unitEnvironment: Object.fromEntries(Object.entries(process.env).filter(([name]) => unitVariables.test(name)))
    })

    return yield* Effect.gen(function* () {
      const { apiUrl: ownApiUrl, credential, report, runnerId } = yield* podIdentity(apiUrl, pod)
      const runnerService = `${runnerServiceName(runnerId)}.service`
      const checkedPath = yield* runnerPodCheckedPath

      const setUp = Effect.gen(function* () {
        const checked = yield* fs.exists(checkedPath)

        if (!checked) yield* requireVmSandbox(ownApiUrl, runnerId, credential)
        yield* runnerEngineCommand('install', runnerId)

        if (checked) return
        yield* report({ step: 'first_check' })
        yield* firstCheck(runnerId, `Look for its Engine in ${yield* serviceLog(engineServiceName(runnerId))}.`)
        yield* writePrivateJsonFile(checkedPath, { runnerId })
        yield* fs.remove(runnerDataLayout((yield* resolveRunnerDataDir).dataDir).engineArchive, { force: true })
      })

      yield* setUp.pipe(
        Effect.tapError(error => {
          const problem = joiningProblemOf(error)

          return Effect.andThen(
            report({ step: 'failed', problem }),
            Console.error(`${pod.name} is not set up yet, and tries again by itself. ${problem.message} ${problem.fix}`)
          )
        }),
        Effect.retry(Schedule.spaced(pace.setUp))
      )

      const drained = yield* Deferred.make<void>()

      const runner: PodService = {
        command: [
          ...(yield* yield* RunnerPodProgram),
          'runner',
          'start',
          '--credential-file',
          yield* runnerPodIdentityPath
        ],
        directory: home,
        umask: '0022',
        environment: { ...process.env, KITMAN_RUNNER_READY_FILE: runnerReadyFile },
        restartAfter: Duration.seconds(5),
        longest: Duration.minutes(5),
        stopWithin: '100 seconds',
        exitOn: {
          code: RunnerDrainedExitCode,
          onExit: Effect.gen(function* () {
            yield* fs.writeFileString(drainedFile, '').pipe(Effect.ignore)
            yield* fs.remove(readyFile, { force: true }).pipe(Effect.ignore)
            yield* Deferred.succeed(drained, undefined)
          })
        }
      }

      yield* services.start(runnerService, runner)

      const { files } = yield* runnerEnvironments(runnerId)
      const egressProblem = yield* RunnerEgressProblem

      const isReady = Effect.gen(function* () {
        const claims = yield* fs.readFileString(runnerReadyFile).pipe(Effect.orElseSucceed(() => ''))

        return (
          claims !== '' &&
          claims === String(services.pid(runnerService)) &&
          (yield* askEngine(files.socket)) !== undefined &&
          (yield* egressProblem(runnerId, '1 second')) === undefined
        )
      })

      let wasReady = false
      let everReady = false

      const watchReadiness = Effect.gen(function* () {
        while (true) {
          const ready = yield* isReady

          if (ready !== wasReady) {
            yield* ready ? fs.writeFileString(readyFile, '') : fs.remove(readyFile, { force: true })
            yield* Console.log(
              ready
                ? `${pod.name} is ready: Runner ${runnerId} takes work.`
                : `${pod.name} is not ready: its Runner, Engine or Egress does not answer.`
            )

            if (ready && !everReady) yield* report({ step: 'ready' })
            everReady ||= ready
          }

          wasReady = ready
          yield* Effect.sleep(pace.readiness)
        }
      })

      yield* Effect.raceFirst(watchReadiness, Deferred.await(drained))
      yield* Console.log(
        `${pod.name} drained and stopped. Delete it so Kubernetes replaces it from the StatefulSet's image.`
      )
    }).pipe(Effect.provideService(ServiceManager, services.manager))
  }).pipe(Effect.scoped)
