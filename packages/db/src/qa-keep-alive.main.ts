import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import { DefaultRunnerHeartbeatStaleAfterSeconds } from '@kitman/core'
import { TasksDbLive } from '@kitman/tasks/infrastructure'
import type { EffectDrizzleQueryError } from 'drizzle-orm/effect-core/errors'
import * as Config from 'effect/Config'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import type * as SqlError from 'effect/sql/SqlError'
import { kitmanPgClientLayer } from './pg'
import { keepAliveOnce } from './qa-keep-alive'

const intervalSetting = 'KITMAN_QA_KEEP_ALIVE_INTERVAL_MS'

const staleAfterMillis = DefaultRunnerHeartbeatStaleAfterSeconds * 1000

// The database may still be migrating or restarting; only another Workspace in it ends the keep-alive.
const missed = (error: SqlError.SqlError | EffectDrizzleQueryError) => Effect.logWarning('qa.keep_alive_missed', error)

Effect.gen(function* () {
  const url = yield* Config.Redacted('POSTGRES_URL')
  const interval = yield* Config.Int(intervalSetting).pipe(Config.withDefault(staleAfterMillis / 4))

  if (interval <= 0 || interval >= staleAfterMillis)
    return yield* Effect.fail(`${intervalSetting} must be above 0 and below ${staleAfterMillis}`)

  yield* keepAliveOnce.pipe(
    Effect.catchTags({
      EffectDrizzleQueryError: missed,
      SqlError: missed
    }),
    Effect.repeat(Schedule.spaced(interval)),
    Effect.provide(TasksDbLive.pipe(Layer.provideMerge(kitmanPgClientLayer({ url }))))
  )
}).pipe(BunRuntime.runMain)
