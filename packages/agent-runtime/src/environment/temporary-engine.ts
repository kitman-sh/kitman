import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as Stream from 'effect/Stream'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { closedEgress } from '../egress/closed-egress'
import { processIdentity } from '../process-identity'
import { Engine } from './engine'
import { engineCommand, engineFilesIn } from './engine-files'
import { engineAnswers } from './engine-health'
import { engineLayer } from './engine-http'
import { engineArchive, EngineInstallError, installEngineVersion } from './engine-install'
import { EngineRelease } from './engine-release'

const directoryPrefix = '.kitman-kvm-'

/** Names the process `pid` in a directory's name, for as long as it runs. */
const ownerMark = (pid: number) =>
  Effect.map(processIdentity(pid), identity =>
    identity === undefined ? undefined : `${pid}-${digestSha256(identity, 'hex').slice(0, 8)}`
  )

/**
 * The processes that run from `directory` or were given a path in it. Linux tells nobody the program of a VM's process,
 * whose arguments name its files.
 */
const processesOf = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const inside = `${directory}/`

    const pids = (yield* fs.readDirectory('/proc').pipe(Effect.orElseSucceed(() => []))).filter(name =>
      /^\d+$/u.test(name)
    )

    const found = yield* Effect.forEach(
      pids.map(Number).filter(pid => pid !== process.pid),
      pid =>
        Effect.gen(function* () {
          const program = yield* fs.readLink(`/proc/${pid}/exe`).pipe(Effect.orElseSucceed(() => ''))
          const given = yield* fs.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.orElseSucceed(() => ''))

          return program.startsWith(inside) || given.includes(inside) ? [pid] : []
        }),
      { concurrency: 16 }
    )

    return found.flat()
  })

/** Ends every process of `directory`, then deletes it. */
const removeEngineDirectory = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem

    for (let tried = 0; tried < 100; tried += 1) {
      const running = yield* processesOf(directory)

      if (running.length === 0) break
      yield* Effect.forEach(running, pid => Effect.ignore(Effect.try(() => process.kill(pid, 'SIGKILL'))))
      yield* Effect.sleep('100 millis')
    }

    yield* fs.remove(directory, { recursive: true, force: true })
  }).pipe(
    Effect.catch(({ message }) => Effect.logWarning('temporary_engine_not_removed', { directory, reason: message }))
  )

/** Removes the directories in `within` whose process was killed before it could, with what still runs from them. */
const removeLeftEngines = (within: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const names = yield* fs.readDirectory(within).pipe(Effect.orElseSucceed(() => []))

    for (const name of names.filter(each => each.startsWith(directoryPrefix))) {
      const owner = /^(\d+)-[0-9a-f]{8}/u.exec(name.slice(directoryPrefix.length))

      if (owner !== null && (yield* ownerMark(Number(owner[1]))) === owner[0]) continue
      yield* Effect.uninterruptible(removeEngineDirectory(`${within}/${name}`))
    }
  })

const shownOutput = 1000

/**
 * The pinned Engine, run from a new directory in `within` that only this user can open, for as long as the scope is
 * open. Its VMs reach nothing. Closing the scope ends it and its VMs and deletes the directory, as this does first for
 * one that a killed process left. `archive` is its checked archive, taken from one of `kept` when that holds it.
 */
export const temporaryEngine = ({
  within,
  kept,
  port
}: {
  readonly within: string
  readonly kept: readonly string[]
  /** A free loopback port for it to hold. */
  readonly port: number
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const { version } = yield* EngineRelease

    yield* removeLeftEngines(within)

    const bytes = yield* engineArchive(kept)
    const owner = (yield* ownerMark(process.pid)) ?? 'unknown'

    const directory = yield* Effect.acquireRelease(
      fs.makeTempDirectory({ directory: within, prefix: `${directoryPrefix}${owner}-` }),
      removeEngineDirectory
    )

    const files = engineFilesIn(directory)
    const archive = `${directory}/engine.tar.gz`

    yield* fs.writeFile(archive, bytes, { mode: 0o600 })
    yield* installEngineVersion(files, archive)
    // smolvm does not start without it.
    yield* fs.makeDirectory(files.images)

    const [program, ...args] = engineCommand(files, version, port)

    const server = yield* (yield* ChildProcessSpawner.ChildProcessSpawner).spawn(
      ChildProcess.make(program, args, {
        cwd: directory,
        extendEnv: true,
        stdin: 'ignore',
        forceKillAfter: '5 seconds'
      })
    )

    let output = ''

    const ended = yield* Stream.runForEach(Stream.decodeText(server.all), text =>
      Effect.sync(() => void (output = `${output}${text}`.slice(-shownOutput)))
    ).pipe(Effect.ignore, Effect.forkScoped)

    const answers = yield* Effect.raceFirst(
      engineAnswers(files.socket, version, '30 seconds'),
      Effect.as(Fiber.join(ended), false)
    )

    if (!answers)
      return yield* new EngineInstallError({
        message: `smolvm ${version} did not start on this machine. ${output.trim()}`.trim()
      })

    const engine = yield* Effect.provide(Effect.service(Engine), engineLayer(files.socket, closedEgress()))

    return { engine, archive }
  })
