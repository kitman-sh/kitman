// oxlint-disable-next-line effecttsgo/node-builtin-import -- reads the recorded wire at collection
import { readFileSync } from 'node:fs'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import { RunHostStep, RunnerRpcError } from '@kitman/live/rpc/runner'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { RpcGroup, RpcTest } from 'effect/rpc'
import { StepFailed, type AnyHostStep } from '../loop'
import { ReleaseStep } from '../loop/activities'
import { defineStep } from '../loop/host-step'
import { hostStepCall, hostSteps, serveHostSteps, type HostStepHandlers } from './host-steps'

const Echo = defineStep({
  id: 'echo',
  kind: 'echo',
  capability: 'propose',
  request: Schema.Struct({ text: Schema.String.check(Schema.isMinLength(1)) }),
  result: Schema.Struct({ echoed: Schema.String, step: Schema.String }),
  double: (request, step) => Effect.succeed({ echoed: request.text, step })
})

const lease = {
  workUnitId: 'work-1',
  leaseOwnerId: 'runner-1',
  runnerReplicaId: 'replica-1',
  leaseId: 'lease-1',
  attempt: 1,
  fencingToken: 'fence-1',
  capacitySlot: 'slot-1'
}

const HostStepRpcs = RpcGroup.make(RunHostStep)

/** The control plane's one handler for Echo. */
const echoHandlers: HostStepHandlers<typeof Echo, undefined, never> = {
  echo: (request, caller) =>
    request.text === 'refuse'
      ? Effect.fail(new RunnerRpcError({ code: 'step_refused', message: 'Refused', status: 400 }))
      : Effect.succeed({ echoed: `${request.text} from ${caller.lease.workUnitId}`, step: caller.step })
}

const serveEcho = serveHostSteps([Echo], echoHandlers)

/** Served on the Runner RPC as Kitman serves every host Step. */
const served = HostStepRpcs.toLayer({ RunHostStep: payload => serveEcho(payload, undefined) })

const runnerCall = Effect.map(RpcTest.makeClient(HostStepRpcs), client =>
  hostStepCall(Echo, payload =>
    client
      .RunHostStep({ lease, ...payload })
      .pipe(Effect.mapError(error => new StepFailed({ step: payload.step, reason: error.message, code: error.code })))
  )
)

describe('host Steps over the Runner RPC', () => {
  it.effect('takes a Step defined with defineStep through its one control-plane handler', () =>
    Effect.gen(function* () {
      const echo = yield* runnerCall

      expect(yield* echo({ text: 'hi' }, 'say')).toEqual({ echoed: 'hi from work-1', step: 'say' })
      expect(yield* Effect.flip(echo({ text: 'refuse' }, 'say'))).toEqual(
        new StepFailed({ step: 'say', reason: 'Refused', code: 'step_refused' })
      )
    }).pipe(Effect.provide(served), Effect.scoped)
  )

  it.effect("takes a request its schema's checks refuse, as the older Runner calls did", () =>
    Effect.gen(function* () {
      const echo = yield* runnerCall

      expect(yield* echo({ text: '' }, 'say')).toEqual({ echoed: ' from work-1', step: 'say' })
    }).pipe(Effect.provide(served), Effect.scoped)
  )

  it.effect('leaves a key the request leaves undefined out, and sends a null one as null', () =>
    Effect.gen(function* () {
      const sent: Schema.Json[] = []

      const release = hostStepCall(ReleaseStep, payload =>
        Effect.sync(() => (sent.push(payload.request), { tag: '1.0.0', revision: 'abc', url: 'https://forge/1.0.0' }))
      )

      const notes = { tag: '1.0.0', title: '1.0.0', notes: 'Notes' }

      yield* release({ ...notes, revision: undefined, prerelease: undefined, previousTag: undefined }, 'release')
      yield* release({ ...notes, prerelease: true, previousTag: null }, 'release')

      expect(sent).toEqual([notes, { ...notes, prerelease: true, previousTag: null }])
    })
  )

  it.effect('refuses a host Step Kitman does not define, and a request its schema refuses', () =>
    Effect.gen(function* () {
      expect(
        yield* Effect.flip(serveEcho({ lease, step: 'say', hostStep: 'shout', request: { text: 'hi' } }, undefined))
      ).toMatchObject({ code: 'host_step_unknown', status: 400 })
      expect(
        yield* Effect.flip(serveEcho({ lease, step: 'say', hostStep: 'echo', request: { words: 'hi' } }, undefined))
      ).toMatchObject({ code: 'host_step_request_invalid', status: 400 })
    })
  )
})

/** A host Step's request and result as RunHostStep carries them. */
const wireOf = (step: AnyHostStep) => ({
  request: Schema.toJsonSchemaDocument(Schema.toCodecJson(step.request)),
  result: Schema.toJsonSchemaDocument(Schema.toCodecJson(step.result))
})

const recorded = Schema.decodeUnknownEffect(Schema.Record(Schema.String, Schema.Json))(
  decodeJsonStringSync(readFileSync(new URL('./host-steps-wire.json', import.meta.url), 'utf8'))
)

describe('host Steps on the wire', () => {
  it.effect('keep the request and result every bundle that takes them through RunHostStep was built against', () =>
    Effect.gen(function* () {
      const record = yield* recorded
      const served = Object.fromEntries(hostSteps.map(step => [step.id, wireOf(step)]))

      expect(Object.fromEntries(Object.keys(record).map(id => [id, served[id]]))).toEqual(record)
    })
  )

  it.effect('record each host Step Kitman serves, so a later change to it shows here', () =>
    Effect.gen(function* () {
      const record = yield* recorded
      const unrecorded = hostSteps.filter(step => !(step.id in record))

      expect(
        Object.fromEntries(unrecorded.map(step => [step.id, wireOf(step)])),
        'Add these to host-steps-wire.json as they are'
      ).toEqual({})
    })
  )
})
