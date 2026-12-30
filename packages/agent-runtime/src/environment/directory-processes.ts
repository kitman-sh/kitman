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

/**
 * The processes that run from `directory` or were given a path in it. Linux tells nobody the program of a VM's process,
 * whose arguments name its files.
 */
const processesOf = (directory: string) =>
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

          return program.startsWith(inside) || given.includes(inside) ? [pid] : []
        }),
      { concurrency: 16 }
    )

    return found.flat()
  })

/** Kills every process of `directory`; those that still run after 10 seconds of it. */
export const endProcessesOf = (directory: string) =>
  Effect.gen(function* () {
    for (let tried = 0; tried < 100; tried += 1) {
      const running = yield* processesOf(directory)

      if (running.length === 0) return []
      yield* Effect.forEach(running, pid => Effect.ignore(Effect.try(() => process.kill(pid, 'SIGKILL'))))
      yield* Effect.sleep('100 millis')
    }

    return yield* processesOf(directory)
  })
