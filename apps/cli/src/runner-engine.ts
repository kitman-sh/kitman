import {
  engineCommand,
  type EngineFiles,
  engineFiles,
  engineFilesIn,
  engineProgram
} from '@kitman/agent-runtime/environment/engine-files'
import { askEngine, engineAnswers } from '@kitman/agent-runtime/environment/engine-health'
import { Engine as EngineService, type EngineValue, type Environment } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { installEngineVersion } from '@kitman/agent-runtime/environment/engine-install'
import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import { environmentRuns } from '@kitman/agent-runtime/environment/engine-pause'
import { makeHarnesses } from '@kitman/agent-runtime/environment/harnesses'
import { makeProgramEnvironments } from '@kitman/agent-runtime/program-environments'
import type { CheckEnvironments } from '@kitman/agent-runtime/check-environments'
import { SizeReportFailed, SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { defaultEnvironmentImage } from '@kitman/agent-runtime/environment/environment-image'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import { reportedSize } from '@kitman/agent-runtime/environment/reported-size'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import { runnerAuthorityDirectory } from '@kitman/agent-runtime/runner-authority'
import { ensureRunnerDataDir, resolveRunnerDataDir, runnerDataLayout } from '@kitman/agent-runtime/runner-storage'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import type * as Path from 'effect/Path'
import type { PinnedHarnessId, ReportedSize } from '@kitman/core'
import { CliError } from './errors'
import { runnerServiceFile, runnerServiceState, ServiceManager } from './init'
import {
  egressControlOf,
  egressInstalled,
  egressStatus,
  egressUpdate,
  ensureEgress,
  installEgress,
  removeEgress
} from './runner-egress'
import { runnerPodName, serviceLog } from './runner-pod-advice'
import { cutOffSwitch, forgetCutOffSwitch, type ServiceUpdate, switchService } from './service-switch'
import {
  commandWord,
  freePort,
  literal,
  loadedUnit,
  portIsFree,
  requireUserManager,
  systemctl,
  writeUnit
} from './user-unit'

export type EngineAction = 'install' | 'status' | 'remove'

export const engineServiceName = (runnerId: string) => `kitman-engine-${runnerId}`

/**
 * Linux keeps a Unix socket's path, with its closing NUL, in 108 bytes. smolvm first makes its socket as
 * `.smolvm-socket-XXXXXX/s` beside where it will be, and that path must fit too.
 */
const engineDirectoryMaxBytes = 107 - '/.smolvm-socket-XXXXXX/s'.length

/**
 * Takes back what smolvm hands on of its unit's cgroup to those of its VMs. While it is handed on, the kernel lets no
 * process into the unit's own, so systemd could not start the Engine again beside a VM. systemd takes it back itself
 * from version 261 on, and Ubuntu 24.04 has 255.
 */
const releasesCgroup = [
  'read -r own </proc/self/cgroup',
  // Where systemd runs this, below the unit's.
  'unit=/sys/fs/cgroup${own#0::}',
  'unit=${unit%/.control}',
  'for controller in $(cat "$unit/cgroup.subtree_control")',
  'do echo "-$controller" >"$unit/cgroup.subtree_control"',
  'done'
].join('; ')

/** The systemd unit of a Runner's Engine. */
export const engineUnit = (spec: {
  readonly runnerId: string
  readonly files: EngineFiles
  readonly version: string
  readonly port: number
}) =>
  [
    '[Unit]',
    'Description=Kitman Engine',
    '',
    '[Service]',
    `Slice=${runnerSliceName(spec.runnerId)}`,
    `ExecStart=${engineCommand(spec.files, spec.version, spec.port).map(commandWord).join(' ')}`,
    `WorkingDirectory=${literal(spec.files.directory)}`,
    'UMask=0077',
    'LimitNOFILE=524288',
    // Environments run in this unit, and keep running while the Engine restarts or one of them runs out of memory.
    'KillMode=process',
    // smolvm gives each VM a cgroup below the unit's, where systemd starts nothing again unless it is delegated.
    'Delegate=yes',
    `ExecStopPost=-/bin/sh -c ${commandWord(releasesCgroup)}`,
    'OOMPolicy=continue',
    'Restart=on-failure',
    'RestartSec=5',
    'RestartSteps=10',
    'RestartMaxDelaySec=300',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n')

/** What an installed unit says of its Engine. */
const unitSays = (definition: string | undefined) => {
  const directory = /^WorkingDirectory=(.*)$/mu.exec(definition ?? '')?.[1]?.replaceAll('%%', '%')
  const port = /--guest-rollout-port (\d+)/u.exec(definition ?? '')?.[1]

  return {
    directory,
    port: port === undefined ? undefined : Number(port),
    version: /\/versions\/([^/]+)\/smolvm\b/u.exec(definition ?? '')?.[1]
  }
}

/** Runner `runnerId`'s Engine on this machine: its unit, if written, and its files, where that unit says they are. */
export const engineOf = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const name = engineServiceName(runnerId)
    const unitFile = yield* runnerServiceFile('linux', name)
    const definition = yield* fs.readFileString(unitFile).pipe(Effect.orElseSucceed(() => undefined))
    const { dataDir } = yield* resolveRunnerDataDir
    const { directory } = unitSays(definition)

    const files =
      directory?.endsWith(`/engines/${runnerId}`) === true ? engineFilesIn(directory) : engineFiles(dataDir, runnerId)

    return { runnerId, unit: `${name}.service`, name, unitFile, definition, dataDir, files }
  })

type Engine = Effect.Success<ReturnType<typeof engineOf>>

const present = (engine: Engine) =>
  Effect.gen(function* () {
    return engine.definition !== undefined || (yield* (yield* FileSystem.FileSystem).exists(engine.files.directory))
  })

/** Whether `runnerId` can name a unit and a directory. */
const isServiceId = (runnerId: string) => /^[\w-]+$/u.test(runnerId)

/** Runner `runnerId`'s Engine on this machine, or part of one; undefined when it has none. */
const installedEngine = (runnerId: string) =>
  Effect.gen(function* () {
    if (!isServiceId(runnerId)) return undefined
    const engine = yield* engineOf(runnerId)

    return (yield* present(engine)) ? engine : undefined
  })

/** Whether Runner `runnerId` has an Engine on this machine, or part of one or of its Egress. */
export const engineInstalled = (runnerId: string) =>
  Effect.gen(function* () {
    if (!isServiceId(runnerId)) return false

    return (yield* present(yield* engineOf(runnerId))) || (yield* egressInstalled(runnerId))
  })

/** What to do when Runner `runnerId`'s own Engine starts no VM. */
export const runnerEngineFix = (runnerId: string) =>
  Effect.gen(function* () {
    const log = yield* serviceLog(`${engineServiceName(runnerId)}.service`)

    return (yield* runnerPodName) === undefined
      ? `Look at the Engine with \`kitman runner engine status --runner ${runnerId}\` and at its log with ${log}. Once it is fixed, restart the Runner.`
      : `Look at the Engine's log with ${log}. Once it is fixed, delete the pod, which comes back as the same Runner.`
  })

/** Where Runner `runnerId`'s Engine has its files on this machine, and the image it boots, or why it has none. */
export const runnerEnvironments = (runnerId: string) =>
  Effect.gen(function* () {
    const { files } = yield* engineOf(runnerId)

    const booted = yield* defaultEnvironmentImage(files).pipe(
      Effect.map(image => ({ image, imageMissing: undefined })),
      Effect.catch(({ message }) => Effect.succeed({ image: undefined, imageMissing: message }))
    )

    return { files, ...booted }
  })

/** The Harnesses of a Runner's Environments, and this `kitman`, put on this machine once an Environment needs them. */
export const runnerHarnesses = (
  engine: EngineValue,
  files: EngineFiles,
  previous: Effect.Effect<readonly PinnedHarnessId[]>
) => {
  const make = makeHarnesses({ directory: files.harnesses, previous }).pipe(
    Effect.provideService(EngineService, engine)
  )

  let made: Effect.Success<typeof make> | undefined

  return (harnesses: readonly PinnedHarnessId[]) =>
    Effect.gen(function* () {
      made ??= yield* make

      return yield* made.forEnvironment(harnesses)
    })
}

/** The Environments of the Loop programs of Runner `runnerId`, a shared one, with this `kitman` in them. */
export const runnerProgramEnvironments = (input: {
  readonly runnerId: string
  readonly engine: EngineValue
  readonly environments: CheckEnvironments
  readonly files: EngineFiles
}) => {
  const { engine, environments, files, runnerId } = input

  return makeProgramEnvironments({
    engine,
    runnerId,
    environments,
    files,
    image: defaultEnvironmentImage(files),
    kitman: runnerHarnesses(engine, files, Effect.succeed([]))([])
  })
}

/**
 * The version of Runner `runnerId`'s Engine that its service runs, for as long as that is all it may run: undefined
 * without a service, and after a switch that was cut off, which goes back to another version.
 */
export const engineVersionInUse = (runnerId: string) =>
  Effect.gen(function* () {
    const { definition, files } = yield* engineOf(runnerId)

    return (yield* cutOffSwitch(files.directory)) === undefined ? unitSays(definition).version : undefined
  })

/** Runner `runnerId`'s Engine on this machine, or undefined when none is installed; tests substitute one. */
export const OpenRunnerEngine = Context.Reference<
  (runnerId: string) => Effect.Effect<EngineValue | undefined, Error, FileSystem.FileSystem | Path.Path>
>('kitman/cli/OpenRunnerEngine', {
  defaultValue: () => runnerId =>
    Effect.gen(function* () {
      const engine = yield* installedEngine(runnerId)

      return engine === undefined
        ? undefined
        : yield* Effect.provide(
            Effect.service(EngineService),
            engineLayer(engine.files.socket, yield* egressControlOf(runnerId))
          )
    })
})

/**
 * Runner `runnerId`'s Engine, which measures its Environments while it is open; undefined without one, or
 * when it cannot be found, which never keeps the Runner from starting. Each finished size goes to `report`, again after
 * a failure.
 */
export const openMeasuredEngine = (runnerId: string, report: (size: ReportedSize) => Effect.Effect<void, Error>) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux') return undefined
    const engine = yield* (yield* OpenRunnerEngine)(runnerId)

    if (engine === undefined) return undefined
    const { definition, dataDir } = yield* engineOf(runnerId)

    if (definition === undefined) return engine

    // Without one the Runner reports `egress_down`, whose fix installs it.
    yield* ensureEgress(runnerId).pipe(
      Effect.catch(error => Effect.logWarning('runner_egress_not_installed', { error: String(error) }))
    )

    const measured = yield* Layer.build(
      measuredEngine({ runnerId, file: `${runnerDataLayout(dataDir).sizes}/${runnerId}.json` }).pipe(
        Layer.provide(Layer.succeed(EngineService, engine)),
        Layer.provide(
          Layer.succeed(SizeReports, {
            report: size => {
              const reported = reportedSize(size)

              return reported === undefined
                ? Effect.void
                : Effect.mapError(report(reported), error => new SizeReportFailed({ reason: error.message }))
            }
          })
        )
      )
    )

    return Context.get(measured, EngineService)
  }).pipe(
    Effect.catch(error => Effect.as(Effect.logWarning('runner_engine_not_opened', { error: String(error) }), undefined))
  )

/** The pinned Engine for Runner `runnerId`, when its Engine is another; undefined without one installed. */
const engineUpdate = (runnerId: string) =>
  Effect.gen(function* () {
    const { definition, files, unit, unitFile } = yield* engineOf(runnerId)
    const installed = unitSays(definition).version

    if (definition === undefined || installed === undefined) return undefined
    const { version } = yield* EngineRelease
    const running = yield* askEngine(files.socket)
    const replaced = yield* cutOffSwitch(files.directory)
    const cutOff = running === undefined && replaced !== undefined

    if (!cutOff && (running?.version ?? installed) === version) {
      yield* forgetCutOffSwitch(files.directory)

      return undefined
    }

    const previous = replaced ?? definition

    return {
      service: 'Engine',
      version,
      cutOff,
      unusable: false,
      prepare: installEngineVersion(files),
      take: Effect.gen(function* () {
        const port = unitSays(previous).port ?? (yield* freePort(runnerId))

        yield* switchService({
          unit,
          unitFile,
          directory: files.directory,
          versions: files.versions,
          previous: { definition: previous, version: unitSays(previous).version },
          next: { definition: engineUnit({ runnerId, files, version, port }), version },
          answers: (expected, within) =>
            expected === undefined ? Effect.succeed(false) : engineAnswers(files.socket, expected, within)
        })
      })
    } satisfies ServiceUpdate
  })

/** The services beside Runner `runnerId` that run at another version than this `kitman` brings. */
export const serviceUpdates = (runnerId: string) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux' || !isServiceId(runnerId)) return []

    const updates: readonly (ServiceUpdate | undefined)[] = [
      yield* egressUpdate(runnerId),
      yield* engineUpdate(runnerId)
    ]

    return updates.filter(update => update !== undefined)
  })

/** The file that keeps since when Runner `runnerId` waits to update its services, through restarts of it. */
export const servicesWaitFile = (runnerId: string) =>
  Effect.map(engineOf(runnerId), ({ files }) => `${files.directory}/update-waits-since`)

/** Where this machine lists its processes; tests substitute a directory. */
export const ProcessDirectory = Context.Reference<string>('kitman/cli/ProcessDirectory', {
  defaultValue: () => '/proc'
})

/**
 * Whether VMs run in the unit of Runner `runnerId`'s Engine, which outlive it. smolvm keeps itself in the cgroup
 * `supervisor` below the unit's, and each VM in one of its own beside that. A paused Environment has no VM.
 */
export const engineVmsRun = (runnerId: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* ProcessDirectory
    const inUnit = `/${engineServiceName(runnerId)}.service/`

    const cgroups = yield* Effect.forEach(
      (yield* fs.readDirectory(directory)).filter(name => /^\d+$/u.test(name)),
      // A process may have ended since.
      pid => fs.readFileString(`${directory}/${pid}/cgroup`).pipe(Effect.orElseSucceed(() => '')),
      { concurrency: 16 }
    )

    return cgroups
      .flatMap(cgroup => cgroup.split('\n'))
      .some(path => path.includes(inUnit) && path.split(inUnit)[1] !== 'supervisor')
  })

/** How long `runner engine install` waits for the Engine to list its running Environments before checking VMs directly. */
export const EngineListTimeout = Context.Reference<Duration.Input>('kitman/cli/EngineListTimeout', {
  defaultValue: () => '20 seconds'
})

/**
 * How many Environments run on an installed Engine, which is started to ask it. The spare is none of them, and is
 * deleted when there are no others.
 */
const runningEnvironments = (engine: Engine) =>
  Effect.gen(function* () {
    if (!(yield* loadedUnit(engine.unit)).active) yield* Effect.ignore(systemctl('start', engine.unit))

    const { list, remove: removeEnvironment } = yield* Effect.provide(
      Effect.service(EngineService),
      engineLayer(engine.files.socket, yield* egressControlOf(engine.runnerId))
    )

    const listTimeout = yield* EngineListTimeout

    const found = yield* list({}).pipe(
      Effect.timeout(listTimeout),
      Effect.catch(({ message }) =>
        Effect.gen(function* () {
          if (!(yield* engineVmsRun(engine.runnerId))) return []

          return yield* new CliError({
            message: `The Engine of Runner ${engine.runnerId} does not say which Environments run on it, and VMs of some do, so it was not updated: ${message}. \`systemctl --user kill --signal=SIGKILL ${engine.unit}\` ends them; then run this again.`
          })
        })
      )
    )

    const isSpare = ({ work }: Environment) => work.kind === 'spare'
    const running = found.filter(environment => environmentRuns(environment) && !isSpare(environment)).length

    if (running === 0)
      yield* Effect.forEach(found.filter(isSpare), ({ id }) => removeEnvironment(id), { discard: true })

    return running
  })

const install = (engine: Engine) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { version } = yield* EngineRelease
    const { files, runnerId, unit } = engine
    const installed = unitSays(engine.definition).version

    if (installed !== undefined && installed !== version) {
      const running = yield* runningEnvironments(engine)

      if (running > 0)
        return yield* Console.log(
          `Runner ${runnerId}: its Engine stays at smolvm ${installed} while Environments run on it (${running} now). The Runner switches to smolvm ${version} by itself once none runs.`
        )
    }

    if (new TextEncoder().encode(files.directory).length > engineDirectoryMaxBytes)
      return yield* new CliError({
        message: `The path of the Engine's directory ${files.directory} is longer than ${engineDirectoryMaxBytes} bytes, which leaves no room for its socket. Set KITMAN_HOME to a shorter directory for this command, and for your services with a line KITMAN_HOME=<that directory> in ~/.config/environment.d/kitman.conf.`
      })

    const loaded = yield* loadedUnit(unit)
    const { port: ownPort } = unitSays(engine.definition)

    const port =
      ownPort !== undefined && (loaded.active || (yield* portIsFree(ownPort))) ? ownPort : yield* freePort(runnerId)

    const definition = engineUnit({ runnerId, files, version, port })
    const written = engine.definition === definition

    const running =
      written &&
      loaded.active &&
      loaded.current &&
      (yield* fs.exists(engineProgram(files, version))) &&
      (yield* engineAnswers(files.socket, version, '5 seconds'))

    if (running && loaded.enabled)
      return yield* Console.log(`Runner ${runnerId}: its Engine, smolvm ${version}, already runs as ${unit}`)

    if (!running) {
      if (!(yield* fs.exists(files.directory))) yield* ensureRunnerDataDir(engine.dataDir)
      yield* installEngineVersion(files, runnerDataLayout(engine.dataDir).engineArchive)
      yield* fs.chmod(files.directory, 0o700)
      // smolvm does not start without it.
      yield* fs.makeDirectory(files.images, { recursive: true })

      if (!written) yield* writeUnit(engine.unitFile, definition)
      yield* systemctl('daemon-reload')
    }

    yield* systemctl('enable', unit)

    if (!running) yield* systemctl('restart', unit)

    if (!running && !(yield* engineAnswers(files.socket, version, '30 seconds')))
      return yield* new CliError({
        message: `The Engine was installed, but ${unit} does not answer on ${files.socket}. ${yield* serviceLog(unit)} shows why; then run this again.`
      })

    return yield* Console.log(`Runner ${runnerId}: its Engine, smolvm ${version}, runs as ${unit}`)
  })

const status = (engine: Engine) =>
  Effect.gen(function* () {
    const pinned = (yield* EngineRelease).version
    const { version } = unitSays(engine.definition)
    const answers = (yield* askEngine(engine.files.socket)) !== undefined

    const image = yield* defaultEnvironmentImage(engine.files).pipe(
      Effect.catchTags({
        EnvironmentImageMissing: ({ message }) => Effect.succeed(message),
        EnvironmentImageUnpinned: ({ message }) => Effect.succeed(message)
      })
    )

    yield* Console.log(
      [
        `Engine of Runner ${engine.runnerId}`,
        `  smolvm: ${version ?? 'not installed'}${version === pinned ? '' : `; this kitman runs ${pinned}, which the Runner switches to once no Environment runs`}`,
        `  service: ${yield* runnerServiceState(engine.name)}`,
        `  socket: ${engine.files.socket} (${answers ? 'answers' : 'does not answer'})`,
        `  Environment image: ${image}`
      ].join('\n')
    )
  })

const remove = (engine: Engine) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    if (engine.definition !== undefined) {
      yield* systemctl('stop', engine.unit)
      // Stopping the Engine leaves its Environments running; with none left, systemd refuses this.
      yield* Effect.ignore(systemctl('kill', '--signal=SIGKILL', engine.unit))
      yield* systemctl('disable', engine.unit)
      yield* fs.remove(engine.unitFile, { force: true })
      yield* systemctl('daemon-reload')
    }

    yield* fs.remove(engine.files.directory, { recursive: true, force: true })
    yield* fs.remove(runnerAuthorityDirectory(engine.dataDir, engine.runnerId), { recursive: true, force: true })
    yield* removeEgress(engine.runnerId)
    yield* Console.log(
      `Runner ${engine.runnerId}: removed its Engine, with every version and Environment of it, and its Egress`
    )
  })

/** `kitman runner engine install | status | remove` for Runner `runnerId`, which runs on this machine. */
export const runnerEngineCommand = (action: EngineAction, runnerId: string) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux')
      return yield* new CliError({ message: 'The Engine runs only on Linux' })

    yield* requireUserManager
    const engine = yield* engineOf(runnerId)

    if (action === 'install') return yield* Effect.andThen(install(engine), installEgress(runnerId))

    if (!(yield* engineInstalled(runnerId)))
      return yield* Console.log(
        `No Engine is installed for Runner ${runnerId}. \`kitman runner engine install --runner ${runnerId}\` installs it.`
      )

    if (action === 'remove') return yield* remove(engine)
    yield* status(engine)

    return yield* Console.log(yield* egressStatus(runnerId))
  })
