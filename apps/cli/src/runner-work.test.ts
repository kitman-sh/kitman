import { describe, expect, it } from '@effect/vitest'
import { stepProcessEnvironment } from '@kitman/agent-runtime/step-processes'
import * as Effect from 'effect/Effect'
import * as SecureRandom from 'effect/crypto/SecureRandom'
// oxlint-disable-next-line effecttsgo/node-builtin-import -- a Step's process outlives the Effect that starts it
import { spawn } from 'node:child_process'
import { systemRunnerWork } from './runner-work'
import { cliTest } from './test-support'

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
        expect(yield* systemRunnerWork.end(`${id}-a`)).toBe(0)

        expect(own.signalCode).toBe('SIGTERM')
        expect(others.signalCode).toBeNull()
        expect(yield* systemRunnerWork.running(`${id}-a`)).toBe(0)
      })
    )
  )
})
