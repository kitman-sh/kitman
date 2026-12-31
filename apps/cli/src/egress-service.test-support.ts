import { runCommand } from '@kitman/agent-runtime/command'
import { egressControl } from '@kitman/agent-runtime/egress/control'
import { egressFilesIn } from '@kitman/agent-runtime/egress/egress-files'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Schedule from 'effect/Schedule'
import { egressUnit } from './runner-egress'
import { quoteExecStopArg } from './systemd-owner-cleanup.test-support'
import { freePort } from './user-unit'

export const systemctl = (...args: readonly string[]) => runCommand('systemctl', ['--user', ...args])

// Units here are gone after a reboot.
const unitsDirectory = Effect.map(Config.String('XDG_RUNTIME_DIR'), runtime => `${runtime}/systemd/user`)

const ownerOf = (unit: string) => unit.replace(/\.service$/u, '-owner.service')

const cleanupScript = `${import.meta.dirname}/systemd-owner-cleanup.test-support.ts`

/**
 * A temporary directory, in `within` if given, for the files of the user unit `unit`. Both last until the scope closes
 * or this process ends, however it ends: an owner unit waits for this process, so systemd itself then stops `unit`,
 * kills what its `KillMode` spares, removes it and the directory, and stops its slice when empty.
 */
export const directoryOfThisProcess = Effect.fnUntraced(function* (
  unit: string,
  {
    runnerId,
    prefix,
    within
  }: { readonly runnerId: string; readonly prefix: string; readonly within: string | undefined }
) {
  const fs = yield* FileSystem.FileSystem
  const owner = ownerOf(unit)
  const unitFile = `${yield* unitsDirectory}/${unit}`

  const directory = yield* fs.makeTempDirectoryScoped({
    prefix,
    ...(within === undefined ? undefined : { directory: within })
  })

  const cleanup = [
    ['/usr/bin/systemctl', '--user', 'stop', unit],
    // With nothing left in the unit, systemd refuses this.
    ['/usr/bin/systemctl', '--user', 'kill', '--signal=SIGKILL', unit],
    ['/usr/bin/rm', '--force', unitFile],
    ['/usr/bin/rm', '--recursive', '--force', quoteExecStopArg(directory)],
    [quoteExecStopArg(process.execPath), quoteExecStopArg(cleanupScript), 'slice', quoteExecStopArg(runnerId)]
    // Without the colon, a `$` means something else once systemd has reloaded the owner.
  ].map(command => `--property=ExecStopPost=:-${command.join(' ')}`)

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

  return directory
})

/** Runs `definition` as the user unit `unit` for as long as its `directoryOfThisProcess` lasts. */
export const startOwnedUnit = Effect.fnUntraced(function* (unit: string, definition: string) {
  const fs = yield* FileSystem.FileSystem
  const units = yield* unitsDirectory
  const owner = ownerOf(unit)

  yield* fs.makeDirectory(units, { recursive: true })
  yield* fs.writeFileString(
    `${units}/${unit}`,
    [definition, '[Unit]', `BindsTo=${owner}`, `After=${owner}`, '[Service]', 'TimeoutStopSec=20', ''].join('\n')
  )
  yield* systemctl('daemon-reload')
  yield* systemctl('start', unit)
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
  const unit = `kitman-egress-${runnerId}.service`
  const files = egressFilesIn(yield* directoryOfThisProcess(unit, { runnerId, prefix: 'kegr-', within }))
  const control = egressControl(files.socket)

  const answers = control.binding.pipe(Effect.retry(Schedule.spaced('100 millis')), Effect.timeout('30 seconds'))

  const port = yield* freePort(`egress-${runnerId}`)

  yield* startOwnedUnit(unit, egressUnit({ runnerId, files, program, port }))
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
