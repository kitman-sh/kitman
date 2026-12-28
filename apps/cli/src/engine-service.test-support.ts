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

  const runtime = yield* Config.String('XDG_RUNTIME_DIR')

  const directory = yield* fs.makeTempDirectoryScoped({
    prefix: 'kenv-',
    ...(within === undefined ? undefined : { directory: within })
  })

  const files = yield* engineFilesWithKeptDownload(directory)

  const runnerId = `test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  const unit = `kitman-engine-${runnerId}.service`
  // Units here are gone after a reboot, should the tests be killed before they remove it.
  const units = `${runtime}/systemd/user`

  yield* installEngineVersion(files)
  yield* fs.makeDirectory(files.images)
  yield* fs.makeDirectory(files.snapshots)
  yield* fs.makeDirectory(units, { recursive: true })

  const starter = startedBy === undefined ? [] : yield* startedBy(directory)

  yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const port = yield* freePort(runnerId)
      yield* fs.writeFileString(
        `${units}/${unit}`,
        engineUnit({ runnerId, files, version: pinnedEngine.version, port }).replace('ExecStart=', prefix =>
          [...(cpus === undefined ? [] : [`CPUAffinity=${cpus}\n`]), prefix, ...starter.map(word => `${word} `)].join(
            ''
          )
        )
      )
      yield* systemctl('daemon-reload')
      yield* systemctl('start', unit)
    }),
    () =>
      Effect.gen(function* () {
        yield* Effect.ignore(systemctl('stop', unit))
        // Its Environments outlive it; with none left, systemd refuses this.
        yield* Effect.ignore(systemctl('kill', '--signal=SIGKILL', unit))
        yield* Effect.ignore(fs.remove(`${units}/${unit}`, { force: true }))
        yield* Effect.ignore(systemctl('daemon-reload'))
      })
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
  const units = `${yield* Config.String('XDG_RUNTIME_DIR')}/systemd/user`

  const files = egressFilesIn(
    yield* fs.makeTempDirectoryScoped({
      prefix: 'kegr-',
      ...(within === undefined ? undefined : { directory: within })
    })
  )

  const unit = `kitman-egress-${runnerId}.service`
  const control = egressControl(files.socket)

  const answers = control.binding.pipe(Effect.retry(Schedule.spaced('100 millis')), Effect.timeout('30 seconds'))

  yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const port = yield* freePort(`egress-${runnerId}`)
      yield* fs.writeFileString(`${units}/${unit}`, egressUnit({ runnerId, files, program, port }))
      yield* systemctl('daemon-reload')
      yield* systemctl('start', unit)
    }),
    () =>
      Effect.gen(function* () {
        yield* Effect.ignore(systemctl('stop', unit))
        yield* Effect.ignore(fs.remove(`${units}/${unit}`, { force: true }))
        yield* Effect.ignore(systemctl('daemon-reload'))
      })
  )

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
