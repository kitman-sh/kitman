import * as Effect from 'effect/Effect'
import { optionalEnv } from '../env'
import { HerdrCoreMissing } from '../herdr-core-connection'

/** Whether `file` is a Linux program rather than a script: it starts with ELF's mark. */
const isProgram = (file: string) =>
  Effect.tryPromise(() => Bun.file(file).slice(0, 4).text()).pipe(
    Effect.map(start => start === '\u007FELF'),
    Effect.orElseSucceed(() => false)
  )

/**
 * The herdr-core this machine runs: one static binary, which runs in an Environment too. A script of that name earlier
 * on the PATH, such as a guard that refuses to stop the machine's own core, only starts it, so it is passed over.
 */
export const herdrCoreProgram = Effect.gen(function* () {
  const folders = ((yield* optionalEnv('PATH')) ?? '').split(':').filter(folder => folder !== '')

  for (const folder of folders) {
    const found = Bun.which('herdr-core', { PATH: folder })

    if (found !== null && (yield* isProgram(found))) return found
  }

  return yield* new HerdrCoreMissing()
})
