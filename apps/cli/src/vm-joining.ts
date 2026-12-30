import { claudeKeyVariable } from '@kitman/agent-runtime/env'
import { herdrCoreProgram } from '@kitman/agent-runtime/environment/herdr-core-program'
import { temporaryEngine } from '@kitman/agent-runtime/environment/temporary-engine'
import { runFirstCheck } from '@kitman/agent-runtime/first-check'
import { HERDR_CORE_INSTALL_COMMAND } from '@kitman/agent-runtime/herdr-core-connection'
import { makeVmHost } from '@kitman/agent-runtime/kvm-host'
import { ensureRunnerDataDir, resolveRunnerDataDir, runnerDataLayout } from '@kitman/agent-runtime/runner-storage'
import type { PairingReport, RunnerRole } from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { KitmanEffectClient } from '@kitman-sh/sdk/effect'
import * as Config from 'effect/Config'
import * as Console from 'effect/Console'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { userInfo } from 'node:os'
import type { StoredAgentCredential } from './auth'
import { RunnerKvmDevice } from './commands'
import { joiningPath, readJsonFile, writePrivateJsonFile } from './config'
import { createHerdrRunnerClient, storedHerdrRunnerCredential } from './herdr-runner-credential'
import { runnerServiceDefinition, runnerServiceFile, runnerServiceName, ServiceManager, type StepReport } from './init'
import { egressServiceName } from './runner-egress'
import { engineServiceName, OpenRunnerEngine, runnerEngineCommand, runnerEnvironments } from './runner-engine'
import { podKvmFix } from './runner-pod-advice'
import { freePort, loadedUnit, requireUserManager } from './user-unit'

type PairingProblem = Extract<PairingReport, { readonly step: 'failed' }>['problem']

type WithoutCode<Report> = Report extends unknown ? Omit<Report, 'code'> : never

/** This machine did not join, for a reason a person can fix. */
export class JoiningStopped extends Data.TaggedError('JoiningStopped')<{ readonly problem: PairingProblem }> {
  override get message() {
    return `${this.problem.message}\n${this.problem.fix}`
  }
}

/** Joining is safe to repeat: what is done already is kept. */
const runAgain = 'Then run the same command again.'

const longestProblemText = 500

/** `problem` in texts as long as Kitman takes them. */
const stoppedBy = ({ code, message, fix }: PairingProblem) =>
  new JoiningStopped({
    problem: { code, message: message.slice(0, longestProblemText), fix: fix.slice(0, longestProblemText) }
  })

/** `problem` with `runAgain` after its fix, where both fit. */
const askingToRunAgain = (problem: PairingProblem): PairingProblem => {
  const whole = `${problem.fix} ${runAgain}`

  return whole.length > longestProblemText ? problem : { ...problem, fix: whole }
}

const stopped = (message: string, fix: string) => stoppedBy({ code: 'first_check_failed', message, fix })

export const joiningProblemOf = (error: Error) =>
  (error instanceof JoiningStopped ? error : stopped(error.message || error.name, 'Fix what the message names.'))
    .problem

/** Tells whoever minted `code` how far this machine is. A report that is not taken stops nothing. */
export const pairingReporter = (apiUrl: string, code: string | undefined) =>
  Effect.map(FetchHttpClient.Fetch, fetch => {
    const kitman = new KitmanEffectClient({ baseUrl: apiUrl, fetch })

    return (report: WithoutCode<PairingReport>) =>
      code === undefined
        ? Effect.void
        : kitman.reportPairingProgress({ code, ...report }).pipe(
            Effect.timeout('5 seconds'),
            Effect.asVoid,
            Effect.catch(({ message }) =>
              Console.error(`Kitman was not told that this machine is at ${report.step}: ${message}`)
            )
          )
  })

const engineFix =
  "Check that this machine reaches github.com and mirror.gcr.io, and look for KVM's error in `sudo dmesg | grep -i kvm`."

/**
 * Starts and stops a VM on an Engine that is gone once this ends, before Kitman knows this machine. Its archive is kept
 * for the Runner's own Engine once the machine passed.
 */
export const checkMachine = Effect.gen(function* () {
  yield* requireUserManager.pipe(
    Effect.mapError(({ message }) =>
      stopped(
        message,
        'Sign in to this machine as this user itself rather than through `su` or `sudo`, or run `sudo loginctl enable-linger $USER` and sign in again.'
      )
    )
  )

  const fs = yield* FileSystem.FileSystem
  const { dataDir } = yield* resolveRunnerDataDir
  const kept = runnerDataLayout(dataDir).engineArchive
  const host = makeVmHost(yield* yield* RunnerKvmDevice, () => Effect.undefined, yield* podKvmFix)

  const check = (engine: Parameters<typeof host.check>[0]['engine']) =>
    Effect.flatMap(host.check({ usesVm: true, runnerId: 'joining', engine, engineFix }), problem =>
      problem === undefined ? Effect.void : Effect.fail(stoppedBy(problem))
    )

  yield* check(undefined)
  yield* Console.log('Checking that this machine starts VMs, with an Engine that is removed afterwards')

  yield* Effect.gen(function* () {
    const { engine, archive } = yield* temporaryEngine({
      within: yield* Config.String('HOME'),
      kept: [kept],
      port: yield* freePort(`kvm-check-${process.pid}`)
    })

    yield* check(engine)
    yield* ensureRunnerDataDir(dataDir)

    // The data directory may be a file system of its own, so a rename alone could not reach it.
    yield* fs.copyFile(archive, `${kept}.next`).pipe(
      Effect.andThen(fs.rename(`${kept}.next`, kept)),
      Effect.onError(() => Effect.ignore(fs.remove(`${kept}.next`, { force: true }))),
      Effect.uninterruptible
    )
  }).pipe(Effect.scoped)
})

const SpentPairing = Schema.Struct({ code: Schema.String, runnerId: Schema.optionalKey(Schema.String) })

/** Notes that this machine spent `code`, for `runnerId` when it named a Runner, so the same command can go on from there. */
export const rememberSpentPairing = (code: string, runnerId: string | undefined) =>
  Effect.gen(function* () {
    yield* writePrivateJsonFile(yield* joiningPath, {
      code: digestSha256(code, 'hex'),
      ...(runnerId === undefined ? undefined : { runnerId })
    })
  })

/** What this machine noted when it spent `code`, if it did and has not joined since. */
export const spentPairing = (code: string) =>
  Effect.gen(function* () {
    const noted = Schema.decodeUnknownOption(SpentPairing)(yield* readJsonFile(yield* joiningPath))

    return Option.getOrUndefined(Option.filter(noted, spent => spent.code === digestSha256(code, 'hex')))
  })

/** A Runner of this machine, and the client of its owner when that person is signed in here. */
type Joined = {
  readonly runnerId: string
  readonly role: RunnerRole | undefined
  readonly owner: KitmanEffectClient | undefined
}

/** Fails unless Kitman keeps the sandbox of `runnerId` at `vm`, as its Runner reads with its own `credential`. */
export const requireVmSandbox = (apiUrl: string, runnerId: string, credential: StoredAgentCredential) =>
  Effect.gen(function* () {
    const { client } = yield* createHerdrRunnerClient({ apiUrl, runnerId, credential })
    const { settings } = yield* client.heartbeatRunner(runnerId, {})

    if (settings?.sandbox !== 'vm')
      return yield* stopped(
        `Kitman keeps the sandbox of Runner ${runnerId} at ${settings?.sandbox ?? 'its default'}, which only a person may change.`,
        `Have a Workspace admin run \`kitman runner settings ${runnerId} --sandbox vm\`, or set it on the Runner's page.`
      )
  })

/** Sets `sandbox: vm`. The Runner itself may only give a setting nobody has set. */
const useVms = (apiUrl: string, { runnerId, owner }: Joined) =>
  Effect.gen(function* () {
    if (owner !== undefined) return yield* Effect.asVoid(owner.updateRunnerSettings(runnerId, { sandbox: 'vm' }))
    const credential = yield* storedHerdrRunnerCredential(apiUrl, runnerId)

    if (credential === undefined)
      return yield* stopped(
        `This machine no longer holds the credential of Runner ${runnerId}.`,
        'Mint another Pairing Code for that Runner, and use it in the command.'
      )

    yield* requireVmSandbox(apiUrl, runnerId, credential)
  })

/** Keeps this user's services running while nobody is signed in, or says which command does. */
const keepRunning = Effect.gen(function* () {
  const { run } = yield* ServiceManager
  const user = userInfo().username
  const shown = yield* run('loginctl', ['show-user', user, '--property=Linger']).pipe(Effect.orElseSucceed(() => ''))

  if (/^Linger=yes$/mu.test(shown)) return

  yield* run('loginctl', ['--no-ask-password', 'enable-linger']).pipe(
    Effect.catch(() =>
      Console.log(
        `The Runner stops when you sign out of this machine. To keep it running, run: sudo loginctl enable-linger ${user}`
      )
    )
  )
})

const seconds = (millis: number) => `${(millis / 1000).toFixed(1)} s`

/** Runs a check in an Environment of Runner `runnerId`'s Engine; `fix` says where to look when it does not pass. */
export const firstCheck = (runnerId: string, fix: string) =>
  Effect.gen(function* () {
    const failed = (message: string) => stopped(message, fix)

    const engine = yield* (yield* OpenRunnerEngine)(runnerId)
    const { image, imageMissing } = yield* runnerEnvironments(runnerId)

    if (engine === undefined || image === undefined)
      return yield* failed(imageMissing ?? `Runner ${runnerId} has no Engine.`)

    yield* Console.log('Running a first check in an Environment, whose image is downloaded first')

    const { readyMillis, checkMillis } = yield* Effect.mapError(
      runFirstCheck({ engine, runnerId, image }),
      ({ message }) => failed(message)
    )

    yield* Console.log(
      `First check: passed in ${seconds(checkMillis)} (its Environment was ready after ${seconds(readyMillis)})`
    )
  })

/** Fails unless each of the Runner's services still runs. */
const requireServices = (runnerId: string) =>
  Effect.forEach(
    [engineServiceName(runnerId), egressServiceName(runnerId), runnerServiceName(runnerId)],
    name =>
      Effect.gen(function* () {
        const unit = `${name}.service`

        if (!(yield* loadedUnit(unit)).active)
          return yield* stopped(
            `${unit} does not run on this machine.`,
            `\`journalctl --user --unit ${unit}\` shows why; fix that.`
          )
      }),
    { discard: true }
  )

/** What agents need on this machine beside what its checks do, each with what gives it. */
const missingForAgents = (apiUrl: string, runnerId: string, personal: boolean) =>
  Effect.gen(function* () {
    const { platform } = yield* ServiceManager
    const service = runnerServiceName(runnerId)
    const definition = yield* runnerServiceDefinition(yield* runnerServiceFile(platform, service))
    const holdsKey = definition?.includes(`${claudeKeyVariable}=`) === true

    const hasHerdrCore = yield* herdrCoreProgram.pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false)
    )

    return [
      ...(holdsKey
        ? []
        : [
            personal
              ? [
                  `an API key for Claude Code, or your own Claude login with \`kitman runner login add claude ${runnerId}\`. For a key, run \`systemctl --user edit ${service}.service\`, add these lines and save:`,
                  '    [Service]',
                  `    Environment=${claudeKeyVariable}=<your key>`
                ].join('\n')
              : [
                  `an API key for Claude Code. Run \`systemctl --user edit ${service}.service\`, add these lines and save:`,
                  '    [Service]',
                  `    Environment=${claudeKeyVariable}=<your key>`
                ].join('\n')
          ]),
      ...(hasHerdrCore ? [] : [`herdr-core, which holds their terminals: ${HERDR_CORE_INSTALL_COMMAND}`]),
      ...(new URL(apiUrl).protocol === 'https:' ? [] : [`a Kitman served over HTTPS, which ${apiUrl} is not`])
    ]
  })

/**
 * Joins this machine as a Runner that works in VMs: checks that it starts them before `register` makes it known, runs the
 * Engine, Egress and the Runner as services, and ends with a check in an Environment.
 */
export const joinForVms = <E extends Error, R, E2 extends Error, R2>({
  apiUrl,
  code,
  register,
  startService,
  step
}: {
  readonly apiUrl: string
  readonly code: string | undefined
  readonly register: Effect.Effect<Joined, E, R>
  readonly startService: (runner: Joined) => Effect.Effect<void, E2, R2>
  readonly step: StepReport
}) =>
  Effect.gen(function* () {
    const report = yield* pairingReporter(apiUrl, code)

    yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem

      yield* report({ step: 'checking_machine' })
      yield* checkMachine
      yield* step('VMs', 'set_up', 'this machine starts them')

      yield* report({ step: 'installing' })
      const runner = yield* register
      const { runnerId } = runner

      if (runner.role === 'deploy')
        return yield* stopped(
          `Runner ${runnerId} runs only deploys, which run on its machine itself.`,
          `Start it with \`kitman runner install ${runnerId}\`, or mint a Pairing Code for another Runner.`
        )

      yield* useVms(apiUrl, runner)
      yield* step('Sandbox', 'set_up', 'vm')
      yield* keepRunning
      yield* runnerEngineCommand('install', runnerId)
      yield* startService(runner)

      yield* report({ step: 'first_check' })
      yield* firstCheck(runnerId, `Look at its Engine with \`kitman runner engine status --runner ${runnerId}\`.`)
      yield* requireServices(runnerId)

      const { dataDir } = yield* resolveRunnerDataDir
      yield* fs.remove(runnerDataLayout(dataDir).engineArchive, { force: true })
      yield* fs.remove(yield* joiningPath, { force: true })
      yield* report({ step: 'ready' })

      const missing = yield* missingForAgents(apiUrl, runnerId, runner.owner !== undefined)

      yield* Console.log(
        missing.length === 0
          ? 'This machine is ready: its Runner runs checks and Claude Code in VMs.'
          : [
              'This machine is ready: its Runner runs checks in VMs. To run Claude Code there too, it still needs:',
              ...missing.map(need => `- ${need}`),
              `Then run \`kitman runner restart ${runnerId}\`.`
            ].join('\n')
      )
    }).pipe(
      Effect.mapError(error =>
        error instanceof JoiningStopped ? new JoiningStopped({ problem: askingToRunAgain(error.problem) }) : error
      ),
      Effect.tapError(error => {
        const problem = joiningProblemOf(error)

        return report({
          step: 'failed',
          problem: error instanceof JoiningStopped ? problem : askingToRunAgain(problem)
        })
      })
    )
  })
