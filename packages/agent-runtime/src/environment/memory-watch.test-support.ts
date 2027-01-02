import type * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Latch from 'effect/Latch'
import type { CommandExit } from './engine'
import type { InMemoryCommand } from './in-memory-engine.test-support'

/**
 * Stands in for the kernel of an in-memory Environment's VM: `run` answers what Kitman asks of what that ended. Its watch
 * tells of an ended process `watchedAfter` it was ended, as the real one waits for it to exit.
 */
export const makeFakeKernel = ({ watchedAfter }: { readonly watchedAfter?: Duration.Input } = {}) => {
  const ended: { readonly line: string; readonly process: string }[] = []
  let changed = Latch.makeUnsafe()

  const run = ({ command, print }: InMemoryCommand): Effect.Effect<CommandExit> =>
    Effect.gen(function* () {
      const [, , script = '', , watchFile, last] = command

      if (!script.includes('ended_processes')) return { exitCode: 0 }

      if (watchFile === undefined) {
        yield* print(ended.map(({ line }) => `${line}\n`).join(''))

        return { exitCode: 0 }
      }

      while ((ended.at(-1)?.line ?? '') === last) yield* Latch.await(changed)

      if (watchedAfter !== undefined) yield* Effect.sleep(watchedAfter)
      yield* print(ended.map(({ line, process }) => `${process}${line}\n`).join(''))

      return { exitCode: 1, outOfMemory: true }
    })

  return {
    run,
    /** Ends a process for memory, which the kernel's log knows by another pid than the VM's programs. */
    end: ({ pid, name, command }: { readonly pid: number; readonly name: string; readonly command: string }) =>
      Effect.sync(() => {
        ended.push({
          line: `[${ended.length + 1}.000000] Out of memory: Killed process ${pid + 1_000_000} (${name}) total-vm:4194304kB, anon-rss:2097152kB`,
          process: `:gone ${pid} 9 ${name}\t${command} \n`
        })
        const waited = changed
        changed = Latch.makeUnsafe()
        Latch.openUnsafe(waited)
      })
  }
}
