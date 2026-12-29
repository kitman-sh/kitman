import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import * as Headers from 'effect/http/Headers'
import { type Rpc, type RpcGroup, RpcMessage, RpcServer } from 'effect/rpc'
import { RunnerAuthentication, RunnerRpcs } from './runner-group'

/** Every tag a protocol-1 Runner may send, written out so a renamed or dropped one fails here. */
const protocolOneTags = [
  'Claim',
  'Heartbeat',
  'Complete',
  'Release',
  'RecordActivity',
  'DeferredDone',
  'ScheduleClock',
  'PutQuestion',
  'StartAgentStep',
  'StartVerification',
  'KnownEvidence',
  'AwaitEvent',
  'AdmitChild',
  'StoreArtifact',
  'RecordNote',
  'PerformHostEffect',
  'CreatePlanTasks',
  'IntegrationBranch',
  'DeliveryBase',
  'MergeChangeRequest',
  'PublishRelease',
  'ReportSteer',
  'ReportSizes',
  'ReportEnvironments',
  'ReportUnclaimedEnvironment',
  'SaveCheckpoint',
  'ResumeCheckpoint',
  'SettledCheckpoints',
  'ForgetCheckpoints',
  'Bundle',
  'SettledRuns',
  'ProgramSecrets',
  'Suspend',
  'FinishProgram',
  'Signals'
] as const

const runFileTags = ['CreateRunFile', 'RunFileParts', 'CompleteRunFile'] as const

const checkpointFileTags = ['CreateCheckpointFile', 'CheckpointFileParts', 'CompleteCheckpointFile'] as const

const dispatched: string[] = []

type RunnerTag = Rpc.Tag<RpcGroup.Rpcs<typeof RunnerRpcs>>

// SAFETY: the entries are keyed by every tag of the group.
const recordingHandlers = Object.fromEntries(
  [...RunnerRpcs.requests.keys()].map(tag => [
    tag,
    () =>
      Effect.andThen(
        Effect.sync(() => dispatched.push(tag)),
        Effect.interrupt
      )
  ])
) as Record<RunnerTag, () => Effect.Effect<never>>

const server = RunnerRpcs.toLayer(recordingHandlers).pipe(
  Layer.provideMerge(Layer.succeed(RunnerAuthentication)(RunnerAuthentication.of(effect => effect)))
)

describe('the protocol-1 Runner RPC', () => {
  it.effect('dispatches every earlier tag, the Run File tags and the checkpoint file tags to their handlers', () =>
    Effect.gen(function* () {
      const tags = [...protocolOneTags, ...runFileTags, ...checkpointFileTags]
      const exits = yield* Queue.unbounded<string>()

      const rpc = yield* RpcServer.makeNoSerialization(RunnerRpcs, {
        disableClientAcks: true,
        onFromServer: response =>
          response._tag === 'Exit' ? Queue.offer(exits, String(response.requestId)).pipe(Effect.asVoid) : Effect.void
      })

      for (const [index, tag] of tags.entries())
        yield* rpc.write(0, {
          _tag: 'Request',
          id: RpcMessage.RequestId(index),
          tag,
          // SAFETY: an undecoded channel hands the payload to the handler as it is.
          payload: {} as never,
          headers: Headers.empty
        })

      yield* Effect.forEach(tags, () => Queue.take(exits), { discard: true })

      expect(dispatched.toSorted()).toEqual(tags.toSorted())
    }).pipe(Effect.provide(server), Effect.scoped)
  )
})

describe('the PipelineStatus Runner RPC', () => {
  it("carries a ChangeRequest's source and target branches to the Loop", () => {
    const success = RunnerRpcs.requests.get('PipelineStatus')?.successSchema ?? Schema.Never

    const status = {
      head: 'abc',
      status: 'success',
      source: 'forge',
      jobs: [],
      sourceBranch: 'fix/cache-key',
      targetBranch: 'main'
    }

    const wire = Schema.encodeUnknownSync(success)(status)

    expect(Schema.decodeSync(success)(wire)).toEqual(status)
  })

  it('carries whether the branch is behind its target', () => {
    const success = RunnerRpcs.requests.get('PipelineStatus')?.successSchema ?? Schema.Never
    const status = { head: 'abc', status: 'success', source: 'forge', jobs: [], behind: true }

    expect(Schema.decodeSync(success)(Schema.encodeUnknownSync(success)(status))).toEqual(status)
  })
})

describe("the PipelineStatus Runner RPC's failing pipeline", () => {
  it('carries the checks the target does not require and the commits without a sign-off', () => {
    const success = RunnerRpcs.requests.get('PipelineStatus')?.successSchema ?? Schema.Never

    const status = {
      head: 'abc',
      status: 'failed',
      source: 'forge',
      jobs: [{ name: 'DCO', status: 'failed' }],
      unrequired: { checks: ['DCO'], status: 'success' },
      missingSignOff: { checks: ['DCO'], commits: ['c0c0f63d5'] }
    }

    expect(Schema.decodeSync(success)(Schema.encodeUnknownSync(success)(status))).toEqual(status)
  })
})

describe('the RecordDeploy Runner RPC', () => {
  it('refuses a blank tag or revision', () => {
    const payload = RunnerRpcs.requests.get('RecordDeploy')?.payloadSchema ?? Schema.Never

    const request = {
      lease: {
        workUnitId: 'unit-1',
        leaseOwnerId: 'runner-1',
        runnerReplicaId: 'replica-1',
        leaseId: 'lease-1',
        attempt: 1,
        fencingToken: '1',
        capacitySlot: 'slot-1'
      },
      step: 'record',
      target: 'production',
      tag: 'v1.0.0',
      revision: 'abc',
      status: 'deployed'
    }

    const accepted = Schema.is(payload)

    expect(accepted(request)).toBe(true)
    expect(accepted({ ...request, tag: ' ' })).toBe(false)
    expect(accepted({ ...request, revision: '' })).toBe(false)
  })
})
