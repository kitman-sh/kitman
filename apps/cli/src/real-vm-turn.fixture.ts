// Takes the turn of the lock it is given, says so, and keeps it until it is stopped.
import * as BunRuntime from '@effect/platform-bun/BunRuntime'
import * as BunServices from '@effect/platform-bun/BunServices'
import * as Console from 'effect/Console'
import * as Effect from 'effect/Effect'
import { takeTurn } from './real-vm-turn.test-global-setup'

takeTurn({ lock: process.argv[2] ?? '', run: 'the first run', say: Console.error }).pipe(
  Effect.andThen(Console.log('taken')),
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.provide(BunServices.layer),
  BunRuntime.runMain
)
