import { engineAnswers } from '@kitman/agent-runtime/environment/engine-health'
import { pinnedEngine } from '@kitman/agent-runtime/environment/engine-release'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { directoryOfThisProcess, startOwnedUnit } from './egress-service.test-support'
import { engineFilesWithKeptDownload, installKeptEngine } from './engine-downloads.test-support'
import { CliError } from './errors'
import { engineUnit } from './runner-engine'
import { freePort } from './user-unit'

export { egressService, systemctl } from './egress-service.test-support'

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

  const runnerId = `test-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

  const unit = `kitman-engine-${runnerId}.service`

  const directory = yield* directoryOfThisProcess(unit, { runnerId, prefix: 'kenv-', within })

  const files = yield* engineFilesWithKeptDownload(directory)

  yield* installKeptEngine(files)
  yield* fs.makeDirectory(files.images)
  yield* fs.makeDirectory(files.snapshots)

  const starter = startedBy === undefined ? [] : yield* startedBy(directory)

  const port = yield* freePort(runnerId)

  yield* startOwnedUnit(
    unit,
    engineUnit({ runnerId, files, version: pinnedEngine.version, port }).replace('ExecStart=', prefix =>
      [...(cpus === undefined ? [] : [`CPUAffinity=${cpus}\n`]), prefix, ...starter.map(word => `${word} `)].join('')
    )
  )

  if (!(yield* engineAnswers(files.socket, pinnedEngine.version, '30 seconds')))
    return yield* new CliError({ message: `${unit} does not answer on ${files.socket}` })

  return { files, unit, runnerId }
})
