import {
  type EngineFiles,
  engineFiles,
  engineFilesIn,
  engineProgram
} from '@kitman/agent-runtime/environment/engine-files'
import { askEngine, engineAnswers } from '@kitman/agent-runtime/environment/engine-health'
import { Engine as EngineService, type EngineValue } from '@kitman/agent-runtime/environment/engine'
import { engineLayer } from '@kitman/agent-runtime/environment/engine-http'
import { installEngineVersion } from '@kitman/agent-runtime/environment/engine-install'
import { EngineRelease } from '@kitman/agent-runtime/environment/engine-release'
import { SizeReportFailed, SizeReports } from '@kitman/agent-runtime/environment/environment-sizes'
import { defaultEnvironmentImage } from '@kitman/agent-runtime/environment/environment-image'
import { measuredEngine } from '@kitman/agent-runtime/environment/measured-engine'
import { reportedSize } from '@kitman/agent-runtime/environment/reported-size'
import { runnerSliceName } from '@kitman/agent-runtime/runner-slice'
import { ensureRunnerDataDir, resolveRunnerDataDir, runnerDataLayout } from '@kitman/agent-runtime/runner-storage'
import * as Console from 'effect/Console'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import type { ReportedSize } from '@kitman/core'
import { createServer } from 'node:net'
import { CliError } from './errors'
import { runnerServiceFile, runnerServiceState, ServiceManager } from './init'

export type EngineAction = 'install' | 'status' | 'remove'

const engineServiceName = (runnerId: string) => `kitman-engine-${runnerId}`

/** Linux keeps a Unix socket's path, with its closing NUL, in 108 bytes. */
const socketPathMaxBytes = 107

/** smolvm's own default, 10081, would let one Engine run per machine. These are below the ports Linux hands out itself. */
const loopbackPorts = { first: 20_000, count: 10_000 }

const systemctl = (...args: readonly string[]) =>
  Effect.gen(function* () {
    return yield* (yield* ServiceManager).run('systemctl', ['--user', ...args])
  })

/** `text` with systemd's specifiers taken literally. */
const literal = (text: string) => text.replaceAll('%', '%%')

/** One word of an `ExecStart=`, as systemd reads it back unchanged. */
const commandWord = (word: string) => {
  const escaped = literal(word).replaceAll('$', () => '$$')

  return /[\s"'\\;]/u.test(escaped) ? `"${escaped.replace(/["\\]/gu, String.raw`\$&`)}"` : escaped
}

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
    `ExecStart=${[
      engineProgram(spec.files, spec.version),
      'serve',
      '--state-dir',
      spec.files.state,
      'start',
      '--listen',
      `unix://${spec.files.socket}`,
      '--guest-rollout-port',
      String(spec.port),
      '--local-image-dir',
      spec.files.images
    ]
      .map(commandWord)
      .join(' ')}`,
    `WorkingDirectory=${literal(spec.files.directory)}`,
    'UMask=0077',
    'LimitNOFILE=524288',
    // Environments run in this unit, and keep running while the Engine restarts or one of them runs out of memory.
    'KillMode=process',
    // smolvm gives each VM a cgroup below the unit's, where systemd starts nothing again unless it is delegated.
    'Delegate=yes',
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
const engineOf = (runnerId: string) =>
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

/** Runner `runnerId`'s Engine on this machine, or part of one; undefined when it has none. */
const installedEngine = (runnerId: string) =>
  Effect.gen(function* () {
    if (!/^[\w-]+$/u.test(runnerId)) return undefined
    const engine = yield* engineOf(runnerId)

    return (yield* present(engine)) ? engine : undefined
  })

/** Whether Runner `runnerId` has an Engine on this machine, or part of one. */
export const engineInstalled = (runnerId: string) =>
  Effect.map(installedEngine(runnerId), engine => engine !== undefined)

/** What to do when Runner `runnerId`'s own Engine starts no VM. */
export const runnerEngineFix = (runnerId: string) =>
  `Look at the Engine with \`kitman runner engine status --runner ${runnerId}\` and at its log with \`journalctl --user --unit ${engineServiceName(runnerId)}.service\`. Once it is fixed, restart the Runner.`

/** Where Runner `runnerId`'s Engine has its files on this machine, and why it has no image to boot, if it has none. */
export const runnerEnvironments = (runnerId: string) =>
  Effect.gen(function* () {
    const { files } = yield* engineOf(runnerId)

    const imageMissing = yield* defaultEnvironmentImage(files).pipe(
      Effect.as(undefined),
      Effect.catch(({ message }) => Effect.succeed(message))
    )

    return { files, imageMissing }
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
        : yield* Effect.provide(Effect.service(EngineService), engineLayer(engine.files.socket))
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

const requireUserManager = systemctl('show', '--property=Version').pipe(
  Effect.mapError(
    error =>
      new CliError({
        message: `This machine has no systemd user manager Kitman can reach, and the Engine runs as one of its services: ${error.message}`
      })
  )
)

/** What systemd has loaded of `unit`. */
const loadedEngine = (unit: string) =>
  Effect.map(systemctl('show', unit, '--property=ActiveState,NeedDaemonReload,UnitFileState'), shown => ({
    active: /^ActiveState=active$/mu.test(shown),
    current: !/^NeedDaemonReload=yes$/mu.test(shown),
    enabled: /^UnitFileState=enabled$/mu.test(shown)
  }))

const portIsFree = (port: number) =>
  Effect.callback<boolean>(resume => {
    const server = createServer()

    server.once('error', () => resume(Effect.succeed(false)))
    server.listen(port, '127.0.0.1', () => server.close(() => resume(Effect.succeed(true))))
  })

/** The first free loopback port, from one that differs between Runners, so two stopped Engines rarely share one. */
export const freePort = (runnerId: string) =>
  Effect.gen(function* () {
    const offset = Array.from(runnerId).reduce(
      (hash, char) => (hash * 31 + (char.codePointAt(0) ?? 0)) % loopbackPorts.count,
      0
    )

    for (let tried = 0; tried < loopbackPorts.count; tried += 1) {
      const port = loopbackPorts.first + ((offset + tried) % loopbackPorts.count)

      if (yield* portIsFree(port)) return port
    }

    return yield* new CliError({ message: 'No loopback port is free for the Engine' })
  })

/** Replaces the unit file whole, so systemd never reads half of one. */
const writeUnit = (engine: Engine, definition: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const temporary = path.join(path.dirname(engine.unitFile), `.${engine.unit}.${process.pid}.tmp`)

    yield* fs.makeDirectory(path.dirname(engine.unitFile), { recursive: true })
    yield* fs.writeFileString(temporary, definition).pipe(
      Effect.andThen(fs.rename(temporary, engine.unitFile)),
      Effect.tapError(() => Effect.ignore(fs.remove(temporary, { force: true })))
    )
  })

const install = (engine: Engine) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { version } = yield* EngineRelease
    const { files, runnerId, unit } = engine

    if (new TextEncoder().encode(files.socket).length > socketPathMaxBytes)
      return yield* new CliError({
        message: `The Engine's socket ${files.socket} would have a path longer than the ${socketPathMaxBytes} bytes Linux allows. Set KITMAN_HOME to a shorter directory.`
      })

    const loaded = yield* loadedEngine(unit)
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
      yield* installEngineVersion(files)
      yield* fs.chmod(files.directory, 0o700)
      // smolvm does not start without it.
      yield* fs.makeDirectory(files.images, { recursive: true })

      if (!written) yield* writeUnit(engine, definition)
      yield* systemctl('daemon-reload')
    }

    yield* systemctl('enable', unit)

    if (!running) yield* systemctl('restart', unit)

    if (!running && !(yield* engineAnswers(files.socket, version, '30 seconds')))
      return yield* new CliError({
        message: `The Engine was installed, but ${unit} does not answer on ${files.socket}. \`journalctl --user --unit ${unit}\` shows why; then run this again.`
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
        `  smolvm: ${version ?? 'not installed'}${version === pinned ? '' : `; this kitman runs ${pinned}: \`kitman runner engine install --runner ${engine.runnerId}\``}`,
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
    yield* Console.log(`Runner ${engine.runnerId}: removed its Engine, with every version and Environment of it`)
  })

/** `kitman runner engine install | status | remove` for Runner `runnerId`, which runs on this machine. */
export const runnerEngineCommand = (action: EngineAction, runnerId: string) =>
  Effect.gen(function* () {
    if ((yield* ServiceManager).platform !== 'linux')
      return yield* new CliError({ message: 'The Engine runs only on Linux' })

    yield* requireUserManager
    const engine = yield* engineOf(runnerId)

    if (action === 'install') return yield* install(engine)

    if (!(yield* present(engine)))
      return yield* Console.log(
        `No Engine is installed for Runner ${runnerId}. \`kitman runner engine install --runner ${runnerId}\` installs it.`
      )

    return yield* action === 'status' ? status(engine) : remove(engine)
  })
