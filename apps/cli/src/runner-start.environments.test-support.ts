import { type EngineValue, EnvironmentImage } from '@kitman/agent-runtime/environment/engine'
import { EnvironmentImageRelease } from '@kitman/agent-runtime/environment/environment-image'
import type { KvmAccess } from '@kitman/agent-runtime/kvm-host'
import { makeFakeHerdrCore } from '@kitman/agent-runtime/herdr-core-connection.test-support'
import { type WorkUnit } from '@kitman/core'
import { type RunnerRpcClient } from '@kitman/live/rpc/runner-client'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import { type OpenRunnerRpc, RunnerHostPressureReader, RunnerKvmDevice } from './commands'
import { RunnerRpcError } from '@kitman/live/rpc/runner'
import { RunnerEgressProblem } from './runner-egress'
import { OpenRunnerEngine } from './runner-engine'
import {
  fakeKitman,
  storeRunnerCredential,
  withSettings,
  type createRunnerStartWork,
  onCore,
  fakeRunnerRpc,
  idleHost
} from './runner-start.test-support'

export const environmentImage = EnvironmentImage.make(`registry.test/environment@sha256:${'0'.repeat(64)}`)

/** What starts Runners whose checks run in Environments by the `start` of a test file's own `createRunnerStartWork`. */
export const createVmRunners = (start: ReturnType<typeof createRunnerStartWork>['start']) => {
  const startInVm = (
    engine: EngineValue,
    open: (typeof OpenRunnerRpc)['Service'],
    checkSandbox: 'vm' | 'srt' = 'vm',
    kvm: KvmAccess = { kind: 'open' }
  ) =>
    start(fakeKitman(withSettings(() => ({ checkSandbox }))).fetch, open).pipe(
      onCore(makeFakeHerdrCore()),
      Effect.provideService(RunnerHostPressureReader, idleHost),
      Effect.provideService(OpenRunnerEngine, () => Effect.succeed(engine)),
      Effect.provideService(RunnerEgressProblem, () => Effect.undefined),
      Effect.provideService(EnvironmentImageRelease, environmentImage),
      Effect.provideService(RunnerKvmDevice, Effect.succeed({ open: Effect.succeed(kvm) }))
    )

  type Client = Effect.Success<ReturnType<(typeof OpenRunnerRpc)['Service']>>

  /** Starts one on `engine` that claims what `queued` gives a slot, and gives what it first completes and releases. */
  const runnerInVm = (
    engine: EngineValue,
    queued: (capacitySlot: string) => WorkUnit | undefined,
    answers: Partial<Client> = {},
    checkSandbox?: 'vm' | 'srt',
    kvm?: KvmAccess
  ) =>
    Effect.gen(function* () {
      yield* storeRunnerCredential
      const rpc = yield* fakeRunnerRpc(undefined)
      const completed = yield* Deferred.make<Parameters<RunnerRpcClient['complete']>[0]>()
      const released = yield* Deferred.make<Parameters<RunnerRpcClient['release']>[0]>()

      const open: (typeof OpenRunnerRpc)['Service'] = () =>
        Effect.map(rpc.open(), client => ({
          ...client,
          claim: ({ capacitySlot }) =>
            Effect.suspend(() => {
              const workUnit = queued(capacitySlot)

              return workUnit === undefined ? Effect.never : Effect.succeed({ workUnit })
            }),
          holdConstraints: () => Effect.succeed({ added: [] }),
          knownEvidence: () => Effect.succeed([]),
          createRunFile: () => Effect.fail(new RunnerRpcError({ code: 'refused', message: 'no files', status: 409 })),
          complete: completion => Effect.asVoid(Deferred.succeed(completed, completion)),
          release: input => Effect.asVoid(Deferred.succeed(released, input)),
          ...answers
        }))

      const runner = yield* Effect.forkChild(startInVm(engine, open, checkSandbox, kvm))

      return { runner, completed: Deferred.await(completed), released: Deferred.await(released) }
    })

  return { startInVm, runnerInVm }
}
