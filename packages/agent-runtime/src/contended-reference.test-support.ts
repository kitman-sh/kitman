import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { TransferRetryWait } from './agent-step-executor'
import { runCommand } from './command'

/** Has a transfer make all its tries at once, where a test spends them: their real waits add up to 30 seconds. */
export const withoutRetryWaits = Effect.provideService(TransferRetryWait, '10 millis')

/** Runs `before` in a shell each time git reads from the origin of `clone`; `before` is given which read it is, from 1. */
const readingThrough = (clone: string, before: (count: string) => string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const scripts = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-origin-reads-' })
    const reads = `${scripts}/reads`

    yield* fs.writeFileString(reads, '')
    yield* fs.writeFileString(
      `${scripts}/upload-pack`,
      `#!/bin/sh
echo read >> '${reads}'
count=$(wc -l < '${reads}')
${before('$count')}
exec git upload-pack "$@"
`
    )
    yield* fs.chmod(`${scripts}/upload-pack`, 0o755)
    yield* runCommand('git', ['-C', clone, 'config', 'remote.origin.uploadpack', `${scripts}/upload-pack`])

    return {
      /** How many times git has read from the origin since. */
      reads: Effect.map(fs.readFileString(reads), text => text.split('\n').length - 1)
    }
  })

/**
 * Has another git process hold `reference` of `clone` through the next `held` times git reads from its origin: each
 * finds the reference locked as it comes to write it. The next one finds it free.
 */
export const contendedReference = (clone: string, reference: string, held: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const lock = `${clone}/.git/${reference}.lock`

    yield* fs.makeDirectory(lock.slice(0, lock.lastIndexOf('/')), { recursive: true })

    return yield* readingThrough(
      clone,
      count => `if [ ${count} -le ${held === Infinity ? 1_000 : held} ]; then : > '${lock}'; else rm -f '${lock}'; fi`
    )
  })

/** Drops each connection of `clone` to its origin once git has read from it `served` times. */
export const originLostAfter = (clone: string, served: number) =>
  readingThrough(
    clone,
    count =>
      `if [ ${count} -gt ${served === Infinity ? 1_000 : served} ]; then echo 'fatal: the remote end hung up unexpectedly' >&2; exit 128; fi`
  )
