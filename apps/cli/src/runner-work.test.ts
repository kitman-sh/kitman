import { describe, expect, it } from '@effect/vitest'
import { stepProcessEnvironment } from '@kitman/agent-runtime/step-processes'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a Step's process outlives the Effect that starts it
import { spawn } from 'node:child_process'
import { HerdrCoreRpcError } from '@kitman/agent-runtime/herdr-core-connection'
import { herdrCoreSession, OpenHerdrCore } from './runner-startup'
import { systemRunnerWork } from './runner-work'
import { cliTest, exists, makeDir } from './test-support'

/** A process that a Step of Runner `runnerId` left on this machine. */
const leftBy = (runnerId: string) =>
  Effect.acquireRelease(
    Effect.sync(() =>
      spawn('sleep', ['600'], {
        stdio: 'ignore',
        env: { PATH: '/usr/bin:/bin', ...stepProcessEnvironment(runnerId, 'attempt-1', {}) }
      })
    ),
    left => Effect.sync(() => left.kill('SIGKILL'))
  )

describe('what a Runner runs on the machine itself', () => {
  it.live("finds and ends what that Runner's Steps left, and nothing of another's", () =>
    cliTest(() =>
      Effect.gen(function* () {
        const id = SecureRandom.uuidV4Unsafe()
        const own = yield* leftBy(`${id}-a`)
        const others = yield* leftBy(`${id}-b`)

        expect(yield* systemRunnerWork.running(`${id}-a`)).toBe(1)
        expect(yield* systemRunnerWork.end(`${id}-a`)).toEqual([])

        // Node reports the exit a moment after the process is gone.
        yield* Effect.sleep('20 millis').pipe(Effect.repeat({ until: () => own.signalCode !== null, times: 250 }))
        expect(own.signalCode).toBe('SIGTERM')
        expect(others.signalCode).toBeNull()
        expect(yield* systemRunnerWork.running(`${id}-a`)).toBe(0)
      })
    )
  )

  it.live('says why it left the herdr-core session of a Runner, whose server would not stop', () =>
    cliTest(home =>
      Effect.gen(function* () {
        const id = SecureRandom.uuidV4Unsafe()
        const session = `${home}/.local/state/herdr-core/${herdrCoreSession(id, false)}`
        yield* makeDir(session, { recursive: true })
        const core = yield* (yield* OpenHerdrCore)({})

        const left = yield* systemRunnerWork.end(id).pipe(
          Effect.provideService(OpenHerdrCore, () =>
            Effect.succeed({
              ...core,
              stopServer: Effect.fail(
                new HerdrCoreRpcError({ method: 'server.stop', kind: 'busy', message: 'it is busy' })
              )
            })
          )
        )

        expect(left).toEqual([{ what: `its herdr-core session ${session}`, why: 'it is busy' }])
        expect(yield* exists(session)).toBe(true)
        expect(yield* systemRunnerWork.end(id)).toEqual([])
        expect(yield* exists(session)).toBe(false)
      })
    )
  )
})
