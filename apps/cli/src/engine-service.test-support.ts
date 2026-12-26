import { runCommand } from '@kitman/agent-runtime/command'
import { engineFilesIn } from '@kitman/agent-runtime/environment/engine-files'
import { engineAnswers } from '@kitman/agent-runtime/environment/engine-health'
import { installEngineVersion } from '@kitman/agent-runtime/environment/engine-install'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { CliError } from './errors'
import { engineUnit, freePort } from './runner-engine'

export const systemctl = (...args: readonly string[]) => runCommand('systemctl', ['--user', ...args])

/** Where downloads are kept between runs. */
export const downloads = Config.String('XDG_CACHE_HOME').pipe(
  Config.orElse(() => Config.map(Config.String('HOME'), home => `${home}/.cache`)),
  Config.map(cache => `${cache}/kitman-test-environments`)
)

/**
 * The pinned Engine run as the service `kitman runner engine install` writes, for these tests alone. With `startedBy`,
 * the command it gives for the service's directory starts the Engine. With `cpus`, the Engine and its VMs run on those
 * alone.
 */
export const engineService = Effect.fnUntraced(function* ({
  startedBy,
  cpus
}: {
  readonly startedBy?: (directory: string) => Effect.Effect<readonly string[], Error, FileSystem.FileSystem>
  readonly cpus?: string
} = {}) {
  const fs = yield* FileSystem.FileSystem

  const runtime = yield* Config.String('XDG_RUNTIME_DIR')
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'kenv-' })

  // The download is kept between runs, apart from any archive with another hash; its machines and images are not.
  const files = {
    ...engineFilesIn(directory),
    versions: `${yield* downloads}/${pinnedEngine.archives[process.arch]?.sha256}`
  }

  const runnerId = `test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  const unit = `kitman-engine-${runnerId}.service`
  // Units here are gone after a reboot, should the tests be killed before they remove it.
  const units = `${runtime}/systemd/user`

  yield* installEngineVersion(files)
  yield* fs.makeDirectory(files.images)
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

  return { files, unit }
})
