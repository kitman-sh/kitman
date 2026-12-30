import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import { runCommand } from './command'
import { optionalEnv } from './env'
import { removeHerdrCoreMarker, runningHerdrCoreMarkers } from './herdr-core-marker'
import { endsHerdrCoreSession } from './herdr-core-session.test-support'
import { stepHerdrCoreEnvironment } from './step-herdr-core'
import { StepProcesses, stepProcessesLayer } from './step-processes'
import { unixSocketsAllowed } from './unix-sockets.test-support'

const systemctl = (...args: readonly string[]) => runCommand('systemctl', ['--user', ...args])

const canRun =
  unixSocketsAllowed &&
  (await Effect.runPromise(
    Effect.gen(function* () {
      if ((yield* optionalEnv('KITMAN_CHECK_SANDBOX')) !== undefined) return false

      return yield* Effect.all([runCommand('herdr-core', ['--version']), systemctl('show', '--property=Version')]).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
    }).pipe(Effect.provide(BunServices.layer))
  ))

const newRunner = () => `runner-${SecureRandom.uuidV4Unsafe().slice(0, 8)}`

const isThere = (marker: string) =>
  Effect.map(systemctl('show', marker, '--property=ActiveState', '--value'), state => state.trim() !== 'inactive')

/** Starts the herdr-core of a Step of `runnerId` whose Harness has a state directory of its own. */
const stepServer = Effect.fnUntraced(function* (runnerId: string) {
  const fs = yield* FileSystem.FileSystem
  const stateHome = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-marker-' })
  const session = stepHerdrCoreEnvironment(runnerId, 'attempt-1')
  const env = { ...session, XDG_STATE_HOME: stateHome }

  yield* endsHerdrCoreSession(session.HC_SESSION, stateHome)
  yield* runCommand('herdr-core', ['server', 'start'], { env })

  const [marker] = yield* runningHerdrCoreMarkers(session.HC_SESSION)

  return { stateHome, env, marker: yield* Effect.fromNullishOr(marker) }
})

describe.skipIf(!canRun)("the systemd marker of a Step's herdr-core", () => {
  it.live(
    'is gone once a Step ends that stopped its server itself',
    () =>
      Effect.gen(function* () {
        const processes = yield* StepProcesses
        const runnerId = newRunner()
        const { stateHome, env, marker } = yield* stepServer(runnerId)

        yield* runCommand('herdr-core', ['server', 'stop'], { env })
        expect(yield* isThere(marker)).toBe(true)

        yield* processes.reapAttempt(runnerId, 'attempt-1', stateHome)

        expect(yield* isThere(marker)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(stepProcessesLayer.pipe(Layer.provideMerge(BunServices.layer)))),
    60_000
  )

  it.live(
    "is gone, as another Runner's stays, once the Runner that crashed during the Step starts again",
    () =>
      Effect.gen(function* () {
        const processes = yield* StepProcesses
        const crashed = newRunner()
        const left = yield* stepServer(crashed)
        const neighbour = yield* stepServer(newRunner())

        yield* processes.reapRunner(crashed)

        expect(yield* isThere(left.marker)).toBe(false)
        expect(yield* isThere(neighbour.marker)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(stepProcessesLayer.pipe(Layer.provideMerge(BunServices.layer)))),
    60_000
  )

  it.live(
    'is never removed while its server runs',
    () =>
      Effect.gen(function* () {
        const { marker } = yield* stepServer(newRunner())

        expect(yield* removeHerdrCoreMarker(marker)).toBe(false)
        expect(yield* isThere(marker)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
    60_000
  )
})
