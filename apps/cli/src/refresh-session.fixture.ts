import * as BunServices from '@effect/platform-bun/BunServices'
import * as Clock from 'effect/Clock'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import { readAuthStore, sessionForApi } from './auth'
import { refreshSession } from './client'

const apiUrl = 'https://api.kitman.test'

const [authPath, spentDirectory, startAt, mode] = process.argv.slice(2)

if (authPath === undefined || spentDirectory === undefined || startAt === undefined)
  throw new Error('Usage: <authPath> <spentDirectory> <startAt> [crash-once]')

/** One process's `kitman` refreshing, against a token endpoint shared through files: each token spends once. */
const refreshing = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const runPromise = Effect.runPromiseWith(yield* Effect.context<FileSystem.FileSystem>())
  const session = sessionForApi(yield* readAuthStore(authPath), apiUrl)

  yield* Effect.sleep(Math.max(0, Number(startAt) - (yield* Clock.currentTimeMillis)))

  if (!session) return yield* Effect.die('No stored session')

  const crashOnce =
    mode === 'crash-once'
      ? fs
          .writeFileString(`${spentDirectory}/crashed`, '', { flag: 'wx' })
          .pipe(
            Effect.andThen(Effect.sync(() => process.kill(process.pid, 'SIGKILL'))),
            Effect.andThen(Effect.never),
            Effect.ignore
          )
      : Effect.void

  const spend = (token: string) =>
    Effect.sleep('200 millis').pipe(
      Effect.andThen(crashOnce),
      Effect.andThen(fs.writeFileString(`${spentDirectory}/${token}`, '', { flag: 'wx' })),
      Effect.as(Response.json({ access_token: 'new-token', refresh_token: 'new-refresh', expires_in: 3600 })),
      Effect.orElseSucceed(() => Response.json({ error: 'invalid_grant' }, { status: 400 }))
    )

  const refreshed = yield* refreshSession({
    apiUrl: apiUrl,
    session,
    authPath,
    fetch: (_resource, init) =>
      runPromise(spend(init?.body instanceof URLSearchParams ? (init.body.get('refresh_token') ?? 'none') : 'none'))
  })

  yield* Console.log(refreshed.accessToken)
})

await Effect.runPromise(refreshing.pipe(Effect.provide(BunServices.layer)))
