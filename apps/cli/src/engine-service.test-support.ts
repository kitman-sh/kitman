import { runCommand } from '@kitman/agent-runtime/command'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import { engineAnswers } from '@kitman/agent-runtime/environment/engine-health'
import { installEngineVersion } from '@kitman/agent-runtime/environment/engine-install'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { engineFilesWithKeptDownload } from './engine-downloads.test-support'
import { CliError } from './errors'
import { egressUnit } from './runner-egress'
import { engineUnit } from './runner-engine'
import { freePort } from './user-unit'

export const systemctl = (...args: readonly string[]) => runCommand('systemctl', ['--user', ...args])

/**
 * Runs `definition` as the user unit `unit` until the scope closes or this process ends, however it ends. An owner unit
 * waits for this process, so systemd itself then stops `unit`, kills what its `KillMode` spares and removes it.
 */
const unitOfThisProcess = Effect.fnUntraced(function* (unit: string, definition: string) {
  const fs = yield* FileSystem.FileSystem
  // Units here are gone after a reboot.
  const units = `${yield* Config.String('XDG_RUNTIME_DIR')}/systemd/user`
  const unitFile = `${units}/${unit}`
  const owner = unit.replace(/\.service$/u, '-owner.service')

  const cleanup = [
    ['/usr/bin/systemctl', '--user', 'stop', unit],
    // With nothing left in the unit, systemd refuses this.
    ['/usr/bin/systemctl', '--user', 'kill', '--signal=SIGKILL', unit],
    ['/usr/bin/rm', '--force', unitFile]
  ].map(command => `--property=ExecStopPost=-${command.join(' ')}`)

  yield* fs.makeDirectory(units, { recursive: true })
  yield* Effect.acquireRelease(
    runCommand('systemd-run', [
      '--user',
      '--quiet',
      '--collect',
      `--unit=${owner}`,
      // A machine may set a shorter default, after which systemd skips the rest of the cleanup.
      '--property=TimeoutStopSec=30',
      ...cleanup,
      '--',
      '/usr/bin/tail',
      `--pid=${process.pid}`,
      '--follow',
      '/dev/null'
    ]),
    () => Effect.ignore(systemctl('stop', owner))
  )

  yield* fs.writeFileString(
    unitFile,
    [definition, '[Unit]', `BindsTo=${owner}`, `After=${owner}`, '[Service]', 'TimeoutStopSec=20', ''].join('\n')
  )
  yield* systemctl('daemon-reload')
  yield* systemctl('start', unit)
})

/**
 * The pinned Engine run as the service `kitman runner engine install` writes, for these tests alone. With `startedBy`,
 * the command it gives for the service's directory starts the Engine. With `cpus`, the Engine and its VMs run on those
 * alone. Its files are in the temporary directory, or in `within`.
 */
export const engineService = Effect.fnUntraced(function* ({
  startedBy,
  cpus,
  within
}: {
  readonly startedBy?: (directory: string) => Effect.Effect<readonly string[], Error, FileSystem.FileSystem>
  readonly cpus?: string
  readonly within?: string
} = {}) {
  const fs = yield* FileSystem.FileSystem

  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: 'kenv-',
    ...(within === undefined ? undefined : { directory: within })
  })

  const files = yield* engineFilesWithKeptDownload(directory)

  const runnerId = `test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  const unit = `kitman-engine-${runnerId}.service`

  yield* installEngineVersion(files)
  yield* fs.makeDirectory(files.images)
  yield* fs.makeDirectory(files.snapshots)

  const starter = startedBy === undefined ? [] : yield* startedBy(directory)

  const port = yield* freePort(runnerId)

  yield* unitOfThisProcess(
    unit,
    engineUnit({ runnerId, files, version: pinnedEngine.version, port }).replace('ExecStart=', prefix =>
      [...(cpus === undefined ? [] : [`CPUAffinity=${cpus}\n`]), prefix, ...starter.map(word => `${word} `)].join('')
    )
  )

  if (!(yield* engineAnswers(files.socket, pinnedEngine.version, '30 seconds')))
    return yield* new CliError({ message: `${unit} does not answer on ${files.socket}` })

  return { files, unit, runnerId }
})

/**
 * The Egress of Runner `runnerId`, run as the service `kitman runner engine install` writes, for these tests alone. It
 * is `program`, or one that also reaches the servers of tests on this machine. Its files are in the temporary directory,
 * or in `within`.
 */
export const egressService = Effect.fnUntraced(function* (
  runnerId: string,
  {
    program = [process.execPath, `${import.meta.dirname}/egress-for-tests.ts`],
    within
  }: { readonly program?: readonly string[]; readonly within?: string } = {}
) {
  const fs = yield* FileSystem.FileSystem

  const files = egressFilesIn(
    yield* fs.makeTempDirectoryScoped({
      prefix: 'kegr-',
      ...(within === undefined ? undefined : { directory: within })
    })
  )

  const unit = `kitman-egress-${runnerId}.service`
  const control = egressControl(files.socket)

  const answers = control.binding.pipe(Effect.retry(Schedule.spaced('100 millis')), Effect.timeout('30 seconds'))

  const port = yield* freePort(`egress-${runnerId}`)

  yield* unitOfThisProcess(unit, egressUnit({ runnerId, files, program, port }))
  yield* answers

  return {
    files,
    unit,
    control,
    /** What it logged: one line for each connection it refused. */
    log: runCommand('journalctl', ['--user', '--unit', unit, '--output', 'cat', '--no-pager']),
    stop: Effect.asVoid(systemctl('stop', unit)),
    start: Effect.andThen(systemctl('start', unit), Effect.asVoid(answers))
  }
})
