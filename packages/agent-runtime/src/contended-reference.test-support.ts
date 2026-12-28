import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'

/**
 * Has another git process hold `reference` of `clone` through the next `held` times git reads from its origin: each
 * finds the reference locked as it comes to write it. The next one finds it free.
 */
export const contendedReference = (clone: string, reference: string, held: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const scripts = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-contended-' })
    const lock = `${clone}/.git/${reference}.lock`

    yield* fs.makeDirectory(lock.slice(0, lock.lastIndexOf('/')), { recursive: true })
    yield* fs.writeFileString(`${scripts}/reads`, '')
    yield* fs.writeFileString(
      `${scripts}/upload-pack`,
      `#!/bin/sh
echo read >> '${scripts}/reads'
if [ "$(wc -l < '${scripts}/reads')" -le ${held === Infinity ? 1_000 : held} ]; then : > '${lock}'; else rm -f '${lock}'; fi
exec git upload-pack "$@"
`
    )
    yield* fs.chmod(`${scripts}/upload-pack`, 0o755)
    yield* runCommand('git', ['-C', clone, 'config', 'remote.origin.uploadpack', `${scripts}/upload-pack`])

    return {
      /** How many times git has read from the origin since. */
      reads: Effect.map(fs.readFileString(`${scripts}/reads`), text => text.split('\n').length - 1)
    }
  })
