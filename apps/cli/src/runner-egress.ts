import { egressControl } from '@kitman/agent-runtime/egress/control'
import { type EgressFiles, egressFiles, egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { KitmanProgram } from '@kitman/agent-runtime/environment/harnesses'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import { ensureRunnerDataDir, resolveRunnerDataDir } from '@kitman/agent-runtime/runner-storage'
import type { RunnerProblemReport } from '@kitman/core'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import type * as Path from 'effect/Path'
import * as Schedule from 'effect/Schedule'
import type * as Duration from 'effect/Duration'
import { CliError } from './errors'
import { runnerServiceFile, runnerServiceState } from './init'
import { kitmanVersion } from './kitman-version'
import { commandWord, freePort, literal, loadedUnit, portIsFree, systemctl, writeUnit } from './user-unit'

const egressServiceName = (runnerId: string) => `kitman-egress-${runnerId}`

/** The systemd unit of a Runner's Egress, which `program` starts: a `kitman`, or what runs one from a checkout. */
export const egressUnit = (spec: {
  readonly runnerId: string
  readonly files: EgressFiles
  readonly program: readonly string[]
  readonly port: number
}) =>
  [
    '[Unit]',
    'Description=Kitman Egress',
    // No Environment starts without it, so systemd never gives up on it.
    'StartLimitIntervalSec=0',
    '',
    '[Service]',
    `Slice=${runnerSliceName(spec.runnerId)}`,
    `ExecStart=${[
      ...spec.program,
      'egress',
      'serve',
      '--runner',
      spec.runnerId,
      '--port',
      String(spec.port),
      '--directory',
      spec.files.directory
    ]
      .map(commandWord)
      .join(' ')}`,
    `WorkingDirectory=${literal(spec.files.directory)}`,
    'UMask=0077',
    'LimitNOFILE=524288',
    'Restart=always',
    'RestartSec=1',
    'RestartSteps=10',
    'RestartMaxDelaySec=60',
    // Bun's runMain exits so when systemd stops it.
    'SuccessExitStatus=130',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')

/** What an installed unit says of its Egress. */
const unitSays = (definition: string | undefined) => {
  const port = /--port (\d+)/u.exec(definition ?? '')?.[1]

  return {
    directory: /^WorkingDirectory=(.*)$/mu.exec(definition ?? '')?.[1]?.replaceAll('%%', '%'),
    port: port === undefined ? undefined : Number(port),
    version: /\/versions\/([^/]+)\/kitman\b/u.exec(definition ?? '')?.[1]
  }
}

/** Runner `runnerId`'s Egress on this machine: its unit, if written, and its files, where that unit says they are. */
const egressOf = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const name = egressServiceName(runnerId)
    const unitFile = yield* runnerServiceFile('linux', name)
    const definition = yield* fs.readFileString(unitFile).pipe(Effect.orElseSucceed(() => undefined))
    const { dataDir } = yield* resolveRunnerDataDir
    const { directory } = unitSays(definition)

    const files =
      directory?.endsWith(`/egress/${runnerId}`) === true ? egressFilesIn(directory) : egressFiles(dataDir, runnerId)

    return { runnerId, name, unit: `${name}.service`, unitFile, definition, dataDir, files }
  })

/** Whether Runner `runnerId` has an Egress on this machine, or part of one. */
export const egressInstalled = (runnerId: string) =>
  Effect.gen(function* () {
    const { definition, files } = yield* egressOf(runnerId)

    return definition !== undefined || (yield* (yield* FileSystem.FileSystem).exists(files.directory))
  })

/** What tells Runner `runnerId`'s Egress of its Environments. */
export const egressControlOf = (runnerId: string) =>
  Effect.map(egressOf(runnerId), ({ files }) => egressControl(files.socket))

/** Whether the Egress of `files` answers within `within`. */
const egressAnswers = (files: EgressFiles, within: Duration.Input) =>
  egressControl(files.socket).binding.pipe(
    Effect.retry(Schedule.spaced('100 millis')),
    Effect.as(true),
    Effect.timeoutOrElse({ duration: within, orElse: () => Effect.succeed(false) })
  )

const programOf = (files: EgressFiles, version: string) => `${files.versions}/${version}/kitman`

/** What starts an Egress of this `kitman`: a copy of it, as an update deletes the original. A checkout runs its source. */
const ownProgram = (files: EgressFiles) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const running = yield* KitmanProgram

    if (running === undefined) return [process.execPath, `${import.meta.dirname}/index.ts`]
    const program = programOf(files, kitmanVersion ?? 'unreleased')
    yield* fs.makeDirectory(program.slice(0, program.lastIndexOf('/')), { recursive: true })
    yield* fs.copyFile(running, `${program}.next`)
    yield* fs.chmod(`${program}.next`, 0o700)
    yield* fs.rename(`${program}.next`, program)

    return [program]
  })

/** Installs Runner `runnerId`'s Egress and starts it, or repairs what is wrong with it. One that has a `kitman` keeps it. */
export const installEgress = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { dataDir, definition: installed, files, unit, unitFile } = yield* egressOf(runnerId)
    const says = unitSays(installed)
    const loaded = yield* loadedUnit(unit)

    const port =
      says.port !== undefined && (loaded.active || (yield* portIsFree(says.port)))
        ? says.port
        : yield* freePort(`egress-${runnerId}`)

    if (!(yield* fs.exists(files.directory))) yield* ensureRunnerDataDir(dataDir)
    yield* fs.makeDirectory(files.directory, { recursive: true, mode: 0o700 })

    const kept = says.version === undefined ? undefined : programOf(files, says.version)
    const program = kept !== undefined && (yield* fs.exists(kept)) ? [kept] : yield* ownProgram(files)
    const definition = egressUnit({ runnerId, files, program, port })
    const written = installed === definition

    const running = written && loaded.active && loaded.current && (yield* egressAnswers(files, '5 seconds'))

    if (running && loaded.enabled) return yield* Console.log(`Runner ${runnerId}: its Egress already runs as ${unit}`)

    if (!running) {
      // Whatever listens on the port it leaves may have been shown the token.
      if (port !== says.port) yield* fs.remove(files.token, { force: true })

      if (!written) yield* writeUnit(unitFile, definition)
      yield* systemctl('daemon-reload')
    }

    yield* systemctl('enable', unit)

    if (!running) yield* systemctl('restart', unit)

    if (!running && !(yield* egressAnswers(files, '30 seconds')))
      return yield* new CliError({
        message: `Egress was installed, but ${unit} does not answer on ${files.socket}. \`journalctl --user --unit ${unit}\` shows why; then run this again.`
      })

    return yield* Console.log(`Runner ${runnerId}: its Egress runs as ${unit}`)
  })

/** Installs an Egress for a Runner that has none, such as one whose Engine an earlier `kitman` installed. */
export const ensureEgress = (runnerId: string) =>
  Effect.gen(function* () {
    if ((yield* egressOf(runnerId)).definition === undefined) yield* installEgress(runnerId)
  })

/** What `kitman runner engine status` says of Runner `runnerId`'s Egress. */
export const egressStatus = (runnerId: string) =>
  Effect.gen(function* () {
    const { definition, files, name } = yield* egressOf(runnerId)
    const answers = yield* egressAnswers(files, '2 seconds')

    const runs =
      definition === undefined
        ? 'not installed'
        : (unitSays(definition).version ?? 'from the checkout it was installed with')

    return [
      `Egress of Runner ${runnerId}`,
      `  kitman: ${runs}`,
      `  service: ${yield* runnerServiceState(name)}`,
      `  socket: ${files.socket} (${answers ? 'answers' : 'does not answer'})`
    ].join('\n')
  })

export const removeEgress = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { definition, files, unit, unitFile } = yield* egressOf(runnerId)

    if (definition !== undefined) {
      yield* systemctl('stop', unit)
      yield* systemctl('disable', unit)
      yield* fs.remove(unitFile, { force: true })
      yield* systemctl('daemon-reload')
    }

    yield* fs.remove(files.directory, { recursive: true, force: true })
  })

/** The Problem of a Runner whose Egress does not answer within `within`. */
const egressProblem = (runnerId: string, within: Duration.Input) =>
  Effect.gen(function* () {
    const { definition, files, unit } = yield* egressOf(runnerId)

    if (definition !== undefined && (yield* egressAnswers(files, within))) return undefined

    return {
      code: 'egress_down',
      message:
        "Egress, which every connection out of this Runner's Environments goes through, does not run. They reach nothing, and the Runner starts no new one until it is back.",
      fix:
        definition === undefined
          ? `Install it with \`kitman runner engine install --runner ${runnerId}\`.`
          : `Restart it with \`systemctl --user restart ${unit}\`. If it stops again, \`journalctl --user --unit ${unit}\` shows why.`
    } satisfies RunnerProblemReport
  }).pipe(
    Effect.catch(({ message }) =>
      Effect.succeed({
        code: 'egress_down',
        message: `The Runner cannot look for its Egress, so it starts no new Environment: ${message}`.slice(0, 500),
        fix: `Look at it with \`kitman runner engine status --runner ${runnerId}\`.`
      } satisfies RunnerProblemReport)
    )
  )

/**
 * Looks whether Runner `runnerId`'s Egress runs, waiting for `within` until it does, and gives the Problem when it does
 * not; tests substitute an answer.
 */
export const RunnerEgressProblem = Context.Reference<
  (
    runnerId: string,
    within: Duration.Input
  ) => Effect.Effect<RunnerProblemReport | undefined, never, FileSystem.FileSystem | Path.Path>
>('kitman/cli/RunnerEgressProblem', { defaultValue: () => egressProblem })
