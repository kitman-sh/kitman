import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { procStatFields } from '../process-identity'

/** This process and those that started it, whose arguments may name a directory only to work on it. */
const ownProcesses = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const own = new Set<number>()
  let pid = process.pid

  while (pid > 1 && !own.has(pid)) {
    own.add(pid)
    const stat = yield* fs.readFileString(`/proc/${pid}/stat`).pipe(Effect.orElseSucceed(() => ''))
    pid = Number(procStatFields(stat).parent ?? 0)
  }

  return own
})

/** Whether a process with arguments that name the directory is one of its own; `program` is '' when Linux hides it. */
type IsOwn = (program: string) => boolean

/**
 * The processes that run from `directory`, and those that were given a path in it and are its own. Linux tells nobody
 * the program of a VM's process, whose arguments name its files.
 */
const processesOf = (directory: string, isOwn: IsOwn) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const inside = `${directory}/`
    const own = yield* ownProcesses

    const pids = (yield* fs.readDirectory('/proc').pipe(Effect.orElseSucceed(() => []))).filter(name =>
      /^\d+$/u.test(name)
    )

    const found = yield* Effect.forEach(
      pids.map(Number).filter(pid => !own.has(pid)),
      pid =>
        Effect.gen(function* () {
          const program = yield* fs.readLink(`/proc/${pid}/exe`).pipe(Effect.orElseSucceed(() => ''))
          const given = yield* fs.readFileString(`/proc/${pid}/cmdline`).pipe(Effect.orElseSucceed(() => ''))

          return program.startsWith(inside) || (given.includes(inside) && isOwn(program)) ? [pid] : []
        }),
      { concurrency: 16 }
    )

    return found.flat()
  })

const endProcesses = (directory: string, isOwn: IsOwn) =>
  Effect.gen(function* () {
    for (let tried = 0; tried < 100; tried += 1) {
      const running = yield* processesOf(directory, isOwn)

      if (running.length === 0) return []
      yield* Effect.forEach(running, pid => Effect.ignore(Effect.try(() => process.kill(pid, 'SIGKILL'))))
      yield* Effect.sleep('100 millis')
    }

    return yield* processesOf(directory, isOwn)
  })

/** Kills every process that runs from `directory` or was given a path in it; those that still run after 10 seconds. */
export const endProcessesOf = (directory: string) => endProcesses(directory, () => true)

/** `endProcessesOf` but for the user's own programs, such as an editor of a log in `directory`. */
export const endProgramsOf = (directory: string) => endProcesses(directory, program => program === '')
