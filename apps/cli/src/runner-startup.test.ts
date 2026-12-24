import { describe, expect, it } from '@effect/vitest'
import { superviseReplica, type RunnerReplicaControl } from '@kitman/agent-runtime/runner-replica'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import { KitmanClientError } from '@kitman-sh/sdk/effect'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as TestClock from 'effect/testing/TestClock'
import {
  ClientProtocolOutdated,
  personalCheckBackend,
  RunnerStopped,
  startupStep,
  stopOnRefusal,
  stopWhenRefused
} from './runner-startup'

const replicaRefusedBy = (refusal: Error) =>
  superviseReplica({
    slots: ['slot-1'],
    control: (): RunnerReplicaControl => ({
      claim: () => Effect.never,
      heartbeatReplica: () => Effect.fail(refusal),
      heartbeatWork: () => Effect.void,
      complete: () => Effect.void,
      releaseUnstarted: () => Effect.void,
      release: () => Effect.void
    }),
    executor: { execute: () => Effect.never }
  })

describe('a running Runner whose credential Kitman refuses', () => {
  const refusals = [
    new KitmanClientError({ operation: 'heartbeatRunnerReplica', message: 'Agent revoked', status: 401 }),
    new RunnerRpcError({ code: 'runner_identity_revoked', message: 'revoked', status: 401 })
  ]

  for (const refusal of refusals)
    it.effect(`stops on credential_refused, naming \`kitman pair\`, when ${refusal._tag} refuses it`, () =>
      Effect.gen(function* () {
        const stopped = yield* stopWhenRefused(replicaRefusedBy(refusal)).pipe(Effect.flip)

        expect(stopped).toBeInstanceOf(RunnerStopped)
        expect(stopped).toMatchObject({
          problem: { code: 'credential_refused', fix: expect.stringContaining('kitman pair') }
        })
      })
    )
})

/** Runs a startup step whose heartbeat Kitman refuses `refusals` times, while the test clock moves on for ten minutes. */
const startWithRefusals = (refusals: number) =>
  Effect.gen(function* () {
    let attempts = 0

    const heartbeat = Effect.suspend(() =>
      (attempts += 1) <= refusals
        ? Effect.fail(new KitmanClientError({ operation: 'heartbeatRunner', message: 'INVALID_JWT', status: 401 }))
        : Effect.succeed('heartbeat')
    )

    const fiber = yield* Effect.forkChild(
      Effect.exit(startupStep('first heartbeat', '30 seconds', stopOnRefusal(heartbeat)))
    )

    for (let seconds = 0; seconds < 600 && fiber.pollUnsafe() === undefined; seconds += 1)
      yield* TestClock.adjust('1 second')

    return { attempts, exit: yield* Fiber.join(fiber) }
  })

describe('a Runner whose credential Kitman refuses as it starts', () => {
  it.effect('tries the refused step again, and starts once Kitman accepts it, as after the clock syncs at boot', () =>
    Effect.gen(function* () {
      const { attempts, exit } = yield* startWithRefusals(1)

      expect(attempts).toBe(2)
      expect(Exit.isSuccess(exit) ? exit.value : undefined).toBe('heartbeat')
    })
  )

  it.effect('stops on the refusal only after trying again for a while', () =>
    Effect.gen(function* () {
      const { attempts, exit } = yield* startWithRefusals(Number.POSITIVE_INFINITY)

      expect(attempts).toBeGreaterThan(1)
      expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBeInstanceOf(RunnerStopped)
    })
  )
})

describe('a Runner that Kitman refuses for its client protocol as it starts', () => {
  const refusals = [
    new KitmanClientError({
      operation: 'heartbeatRunner',
      message: 'protocol',
      status: 426,
      code: 'client_protocol_outdated'
    }),
    new RunnerRpcError({ code: 'client_protocol_outdated', message: 'protocol', status: 426 })
  ]

  for (const refusal of refusals)
    it.effect(`fails the step at once as ClientProtocolOutdated when ${refusal._tag} refuses it`, () =>
      Effect.gen(function* () {
        let attempts = 0
        const heartbeat = Effect.suspend(() => ((attempts += 1), Effect.fail(refusal)))

        const failed = yield* startupStep('first heartbeat', '30 seconds', stopOnRefusal(heartbeat)).pipe(Effect.flip)

        expect(failed).toBeInstanceOf(ClientProtocolOutdated)
        expect(attempts).toBe(1)
      })
    )
})

describe('a personal Runner’s checks', () => {
  it('run where its agents run, since they run code the agent wrote, and on the host only when its agents do', () => {
    expect(personalCheckBackend('srt', false)).toBe('srt')
    expect(personalCheckBackend('docker', true)).toBe('docker')
    expect(personalCheckBackend('host', true)).toBeUndefined()
  })
})
