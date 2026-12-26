import { sha256 } from '@kitman/core'
import * as Effect from 'effect/Effect'
import { ChildProcessSpawner } from 'effect/process'
import { runCommand } from './command'

/**
 * Gives what the StepAttempt, Work Unit or check `id` starts a herdr-core server of its own, so `herdr-core server stop`
 * there never reaches the one the Runner and its owner use. `HC_SOCKET` is blank because it would win over `HC_SESSION`.
 */
export const stepHerdrCoreEnvironment = (id: string) => ({
  // Short, as the session is part of a Unix socket's path.
  HC_SESSION: `kitman-step-${sha256(id).slice(0, 16)}`,
  HC_SOCKET: ''
})

/**
 * `argv` with that environment set by its own command: herdr-core gives each terminal the `HC_SESSION` of the core it
 * runs in, whatever environment the terminal is started with.
 */
export const withStepHerdrCore = (id: string, argv: readonly string[]) => [
  'env',
  ...Object.entries(stepHerdrCoreEnvironment(id)).map(([name, value]) => `${name}=${value}`),
  ...argv
]

/** Stops the herdr-core server of `id`, with every program it runs; starts none, and is no error, where none runs. */
export type StopStepHerdrCore = (id: string) => Effect.Effect<void>

export const stopStepHerdrCore = Effect.map(
  ChildProcessSpawner.ChildProcessSpawner,
  (spawner): StopStepHerdrCore =>
    id =>
      runCommand('herdr-core', ['server', 'stop'], { env: stepHerdrCoreEnvironment(id), timeout: '10 seconds' }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.ignore
      )
)
