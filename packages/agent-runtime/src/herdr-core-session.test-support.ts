import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { runCommand } from './command'
import { optionalEnv } from './env'
import { herdrCoreMarker, herdrCoreStateDirectory, removeHerdrCoreMarker } from './herdr-core-marker'
import { cleanedUpAfterThisProcess } from './process-owner.test-support'

/** The state directory of `session` under `stateHome`, or under this process's own. */
export const sessionStateDirectory = (session: string, stateHome?: string) =>
  Effect.gen(function* () {
    const home = stateHome ?? (yield* optionalEnv('XDG_STATE_HOME')) ?? `${yield* optionalEnv('HOME')}/.local/state`

    return herdrCoreStateDirectory(home, session)
  })

/**
 * Ends the herdr-core server a test may start in `session`, with all it runs and all herdr-core keeps for it, once the
 * scope closes or this process ends, however it ends.
 */
export const endsHerdrCoreSession = Effect.fnUntraced(function* (session: string, stateHome?: string) {
  const fs = yield* FileSystem.FileSystem
  const directory = yield* sessionStateDirectory(session, stateHome)
  const marker = herdrCoreMarker(directory)

  const env = {
    HC_SESSION: session,
    HC_SOCKET: '',
    XDG_STATE_HOME: directory.slice(0, -`/herdr-core/${session}`.length)
  }

  const stop = runCommand('herdr-core', ['server', 'stop'], { env, timeout: '10 seconds' })

  yield* Effect.addFinalizer(() =>
    stop.pipe(
      Effect.andThen(removeHerdrCoreMarker(marker)),
      Effect.andThen(fs.remove(directory, { recursive: true, force: true })),
      Effect.ignore
    )
  )

  // Where systemd does not run, herdr-core makes no units, and a killed process leaves its server.
  yield* Effect.ignore(
    cleanedUpAfterThisProcess(
      `${session}-${SecureRandom.uuidV4Unsafe().slice(0, 8)}-owner.service`,
      [
        ['/bin/sh', '-c', 'herdr-core server stop && systemctl --user stop "$1"', 'sh', marker],
        ['/bin/rm', '--recursive', '--force', directory]
      ],
      { ...env, PATH: (yield* optionalEnv('PATH')) ?? '/usr/bin:/bin' }
    )
  )
})
