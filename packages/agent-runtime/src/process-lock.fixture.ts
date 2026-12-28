import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { withProcessLock } from './process-lock'

const [path = ''] = process.argv.slice(2)

/** Holds the lock at `path` until it is killed. */
BunRuntime.runMain(
  Effect.andThen(Console.log('locked'), Effect.never).pipe(withProcessLock(path), Effect.provide(BunServices.layer))
)
