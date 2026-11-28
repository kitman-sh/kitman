import { describe, expect, it } from '@effect/vitest'
import {
  ApplicationError,
  EffectUnconfirmedError,
  servedProtocolVersions,
  type ProgramRunStoreValue
} from '@kitman/application'
import type { Runner, WorkUnit } from '@kitman/core'
import {
  Canceled,
  LeaseRevoked,
  RunnerCapabilityRpcs,
  RunnerHeaders,
  RunnerJournalRpcs,
  RunnerRpcError,
  RunnerRpcProtocolVersion,
  RunnerRpcs,
  RunSettled,
  SessionUpdated,
  Settled,
  UpdateAvailable,
  WorkAvailable
} from '@kitman/live/rpc/runner'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { EffectDrizzleQueryError } from 'drizzle-orm/effect-core/errors'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Option from 'effect/Option'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import { ConnectionError, SqlError, UnknownError } from 'effect/sql/SqlError'
import * as Stream from 'effect/Stream'
import { RpcClient, RpcTest } from 'effect/rpc'
import { AgentBindings } from '../auth/agent-actor'
import { HeldWorkProtocols } from '../auth/client-protocol'
import { BetterAuthService } from '../auth/auth'
import { toApiError } from '../http-error'
import { RunnerService, type RunnerServiceValue } from '../services/runner.service'
import type { WorkSignalFanoutNotification } from '../services/live-event-fanout.service'
import { createRunnerWebSocketHandlers, runnerRpcLayer } from './runner-rpc'

const lease = {
  leaseOwnerId: 'runner-1',
  runnerReplicaId: 'replica-1',
  leaseId: 'lease-1',
  attempt: 1,
  fencingToken: 'fence-1',
  capacitySlot: 'slot-1'
}

// SAFETY: a partial WorkUnit; the handlers read its id, Run, Step and lease.
const work = {
  id: 'work-1',
  runId: 'run-1',
  stepKey: 'build',
  lease: { ...lease, leaseExpiresAt: '2026-01-01T00:01:00.000Z', lastHeartbeatAt: '2026-01-01T00:00:00.000Z' }
} as WorkUnit

const headers = {
  authorization: 'Bearer runner-token',
  [RunnerHeaders.runnerId]: 'runner-1',
  [RunnerHeaders.protocolVersion]: String(RunnerRpcProtocolVersion)
}

const programHeaders = {
  authorization: `Bearer kpc1.${Buffer.from('work-1').toString('base64url')}.mac`,
  'x-kitman-runner-id': 'runner-1',
  'x-kitman-rpc-protocol': '1'
}

type CallPayload = Readonly<Record<string, string | number>>

const RequestFrame = Schema.fromJsonString(
  Schema.TaggedStruct('Request', {
    id: Schema.String,
    tag: Schema.String,
    payload: Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Finite])),
    headers: Schema.Array(Schema.Tuple([Schema.String, Schema.String]))
  })
)

const ResponseFrame = Schema.fromJsonString(
  Schema.toCodecJson(
    Schema.Struct({ requestId: Schema.String, exit: Schema.Exit(Schema.Json, RunnerRpcError, Schema.Defect()) })
  )
)

const outcome = ({ exit }: typeof ResponseFrame.Type) =>
  Exit.match(exit, {
    onSuccess: () => 'served',
    onFailure: cause =>
      Option.match(Cause.findErrorOption(cause), { onNone: () => Cause.pretty(cause), onSome: error => error.code })
  })

type LeaseScript = { leaseState: 'held' | 'revoked' | 'settled'; canceled: boolean; identityRevoked?: boolean }

// SAFETY: a partial Runner; the Signals handler reads what decides its update.
const upToDate = {
  id: 'runner-1',
  version: '1.1.0',
  latestVersion: '1.1.0',
  container: false,
  automaticUpdates: true
} as Runner

const runnerHarness = (
  state: LeaseScript,
  claimed: WorkUnit = work,
  overrides: Partial<RunnerServiceValue> = {},
  heldWorkProtocols: readonly number[] = []
) => {
  const calls: string[] = []
  const sessions: string[] = []
  let notify: ((notification: WorkSignalFanoutNotification) => Effect.Effect<void, Error>) | undefined

  const runners: Partial<RunnerServiceValue> = {
    claimWorkUnit: (_actor, runnerId) => Effect.sync(() => (calls.push(`claim:${runnerId}`), { workUnit: claimed })),
    heartbeatWorkUnit: () => Effect.succeed({ settled: false }),
    completeWorkUnit: () => Effect.sync(() => void calls.push('complete')),
    releaseWorkUnit: () => Effect.sync(() => void calls.push('release')),
    listControlCommands: () =>
      Effect.succeed({
        // SAFETY: partial commands; the Runner group reads only their kind and status.
        items: (state.canceled ? [{ kind: 'cancel', status: 'accepted' }] : []) as never
      }),
    workUnitLeaseState: () => Effect.sync(() => state.leaseState),
    get: () => Effect.succeed(upToDate),
    subscribeWorkSignals: (_actor, _runnerId, handler) =>
      Effect.sync(() => {
        notify = handler

        return { dispose: () => Effect.sync(() => void (notify = undefined)) }
      }),
    ...overrides
  }

  const auth = {
    api: {
      getAgentSession: ({ headers: request }: { readonly headers: Headers }) => {
        sessions.push('session')

        return Promise.resolve(
          request.get('authorization') === 'Bearer runner-token'
            ? { agent: { id: 'agent-1', mode: 'autonomous' } }
            : null
        )
      }
    }
  }

  // SAFETY: test double; only the members the Runner group calls are provided.
  const services = Context.make(RunnerService, runners as RunnerServiceValue).pipe(
    // SAFETY: test double; only getAgentSession is called for an agent bearer.
    Context.add(BetterAuthService, { auth } as never),
    Context.add(HeldWorkProtocols, heldWorkProtocols),
    Context.add(
      AgentBindings,
      AgentBindings.of({
        holdsRunner: () => Effect.sync(() => state.identityRevoked !== true),
        find: () => Effect.succeed({ workspaceId: 'ws-1', runnerId: 'runner-1' })
      })
    )
  )

  const server = runnerRpcLayer.pipe(Effect.provideContext(services))

  return {
    calls,
    sessions,
    push: (notification: WorkSignalFanoutNotification) =>
      Effect.suspend(() => notify?.(notification) ?? Effect.void).pipe(Effect.orDie),
    services,
    server,
    client: Effect.gen(function* () {
      const { layer } = yield* server

      return yield* RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer))
    })
  }
}

const authorized = <A, E, R>(effect: Effect.Effect<A, E, R>) => RpcClient.withHeaders(effect, headers)

describe('Runner RPC group', () => {
  it.effect('refuses a call without the Runner credential', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false })
      const client = yield* harness.client

      const refused = yield* Effect.exit(
        RpcClient.withHeaders(
          client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }),
          {
            'x-kitman-runner-id': 'runner-1'
          }
        )
      )

      expect(Exit.isFailure(refused)).toBe(true)
      expect(harness.calls).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect('refuses a Runner that speaks an older client protocol, or none, with 426', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false })
      const client = yield* harness.client
      const { [RunnerHeaders.protocolVersion]: _, ...unversioned } = headers

      for (const sent of [unversioned, { ...unversioned, [RunnerHeaders.protocolVersion]: '1' }])
        expect(
          yield* Effect.flip(
            RpcClient.withHeaders(
              client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }),
              sent
            )
          )
        ).toMatchObject({ code: 'client_protocol_outdated', status: 426 })

      expect(harness.calls).toEqual([])
    }).pipe(Effect.scoped)
  )

  it.effect(
    'lets a Runner on an older protocol whose held work it reads finish that work, refusing it new work and opening update_required',
    () =>
      Effect.gen(function* () {
        const outdated: (string | undefined)[] = []

        const older = RunnerRpcProtocolVersion - 1

        const harness = runnerHarness(
          { leaseState: 'held', canceled: false },
          work,
          { clientProtocolOutdated: (_runnerId, sent) => Effect.sync(() => void outdated.push(sent)) },
          [older]
        )

        const client = yield* harness.client

        const onOlder = <A, E, R>(call: Effect.Effect<A, E, R>) =>
          RpcClient.withHeaders(call, { ...headers, [RunnerHeaders.protocolVersion]: String(older) })

        expect(
          yield* Effect.flip(
            onOlder(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))
          )
        ).toMatchObject({ code: 'client_protocol_outdated', status: 426 })
        expect(yield* onOlder(client.Heartbeat({ workUnitId: 'work-1', lease }))).toEqual({ settled: false })
        yield* onOlder(
          client.Complete({
            workUnitId: 'work-1',
            lease,
            idempotencyKey: 'work-1:fence-1',
            outcome: { status: 'failed' }
          })
        )
        yield* onOlder(client.Release({ workUnitId: 'work-1', lease }))

        expect(harness.calls).toEqual(['complete', 'release'])
        expect(outdated).toEqual([String(older)])
      }).pipe(Effect.scoped)
  )

  it.effect('refuses every call of a Runner on an older protocol whose held work it cannot read', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false })
      const client = yield* harness.client
      const unserved = String(RunnerRpcProtocolVersion - 1)
      expect(
        yield* Effect.flip(
          RpcClient.withHeaders(client.Heartbeat({ workUnitId: 'work-1', lease }), {
            ...headers,
            [RunnerHeaders.protocolVersion]: unserved
          })
        )
      ).toMatchObject({ code: 'client_protocol_outdated', status: 426 })
    }).pipe(Effect.scoped)
  )

  it.effect('claims for the Runner named in the headers', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false })
      const client = yield* harness.client

      const claimed = yield* authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' })
      )

      expect(claimed.workUnit?.id).toBe('work-1')
      expect(harness.calls).toEqual(['claim:runner-1'])
    }).pipe(Effect.scoped)
  )

  it.effect("refuses a revoked identity's call and signs the connection in again on its next call", () =>
    Effect.gen(function* () {
      const state: LeaseScript = { leaseState: 'held', canceled: false }
      const harness = runnerHarness(state)
      const client = yield* harness.client

      const claim = authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' })
      )

      yield* claim
      state.identityRevoked = true

      expect(yield* Effect.flip(claim)).toMatchObject({ code: 'runner_identity_revoked', status: 401 })

      state.identityRevoked = false
      yield* claim

      expect(harness.sessions).toHaveLength(2)
      expect(harness.calls).toEqual(['claim:runner-1', 'claim:runner-1'])
    }).pipe(Effect.scoped)
  )

  it.effect("refuses a revoked identity's program call, and checks no identity for a program credential", () =>
    Effect.gen(function* () {
      const state: LeaseScript = { leaseState: 'held', canceled: false }
      const performed: string[] = []

      const harness = runnerHarness(state, work, {
        performHostEffect: (as, runnerId) =>
          Effect.sync(() => {
            performed.push('actor' in as ? `runner:${runnerId}` : `program:${runnerId}`)

            return undefined
          })
      })

      const perform = (client: Effect.Success<typeof harness.client>) =>
        client.PerformHostEffect({
          lease: { workUnitId: 'work-1', ...lease },
          step: 'review',
          effect: { kind: 'post_comment', changeRequestId: 'cr-1', body: 'hi' }
        })

      const runner = yield* harness.client

      yield* authorized(perform(runner))
      state.identityRevoked = true

      expect(yield* Effect.flip(authorized(perform(runner)))).toMatchObject({
        code: 'runner_identity_revoked',
        status: 401
      })

      yield* RpcClient.withHeaders(perform(yield* harness.client), programHeaders)

      expect(performed).toEqual(['runner:runner-1', 'program:runner-1'])
    }).pipe(Effect.scoped)
  )

  it.effect("answers an older engine's unconfirmed effect as before, and tells a waiting engine to wait", () =>
    Effect.gen(function* () {
      let recordedUnknown = true

      const unconfirmed = Effect.failSync(
        () => new EffectUnconfirmedError('Kitman could not confirm the effect', { recordedUnknown })
      )

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        performHostEffect: () => unconfirmed,
        // SAFETY: test double; only merge and release are called.
        programHostEffects: () => Effect.succeed({ merge: () => unconfirmed, release: () => unconfirmed } as never)
      })

      const workLease = { workUnitId: 'work-1', ...lease }

      const refusal = <A, E>(request: Effect.Effect<A, E>) =>
        Effect.flip(RpcClient.withHeaders(request, programHeaders))

      const outcomes = (waits: { readonly waitsWhenUnconfirmed?: boolean }) =>
        Effect.flatMap(harness.client, client =>
          Effect.all([
            refusal(
              client.PerformHostEffect({
                lease: workLease,
                step: 'review',
                effect: { kind: 'post_comment', changeRequestId: 'cr-1', body: 'hi' },
                ...waits
              })
            ),
            refusal(client.MergeChangeRequest({ lease: workLease, step: 'merge', changeRequestId: 'cr-1', ...waits })),
            refusal(
              client.PublishRelease({
                lease: workLease,
                step: 'release',
                tag: '1.0.0',
                title: '1.0.0',
                notes: '',
                ...waits
              })
            )
          ])
        )

      const refused = { code: 'step_refused', status: 400 }
      const waiting = { code: 'effect_unconfirmed', status: 503 }

      expect(yield* outcomes({})).toMatchObject([refused, refused, refused])
      expect(yield* outcomes({ waitsWhenUnconfirmed: true })).toMatchObject([waiting, waiting, waiting])

      // An unreachable forge outside the ledger was a failure an older engine replayed on, as it does on a 503.
      recordedUnknown = false

      expect(yield* outcomes({})).toMatchObject([waiting, waiting, waiting])
    }).pipe(Effect.scoped)
  )

  it.effect("serves a program's bundle every protocol version deploy accepts, and refuses the next one or none", () =>
    Effect.gen(function* () {
      const performed: string[] = []

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        performHostEffect: () => Effect.sync(() => void performed.push('performed'))
      })

      const { 'x-kitman-rpc-protocol': _, ...unversioned } = programHeaders

      const perform = (protocol: { readonly 'x-kitman-rpc-protocol'?: string }) =>
        Effect.flatMap(harness.client, client =>
          RpcClient.withHeaders(
            client.PerformHostEffect({
              lease: { workUnitId: 'work-1', ...lease },
              step: 'review',
              effect: { kind: 'post_comment', changeRequestId: 'cr-1', body: 'hi' }
            }),
            { ...unversioned, ...protocol }
          )
        )

      for (const version of servedProtocolVersions) yield* perform({ 'x-kitman-rpc-protocol': String(version) })
      const next = String(Math.max(...servedProtocolVersions) + 1)

      expect(yield* Effect.flip(perform({ 'x-kitman-rpc-protocol': next }))).toMatchObject({
        code: 'protocol_unsupported',
        message: expect.stringContaining(`protocol ${next}`)
      })
      expect(yield* Effect.flip(perform({}))).toMatchObject({ code: 'protocol_unsupported' })
      expect(performed).toEqual(servedProtocolVersions.map(() => 'performed'))
    }).pipe(Effect.scoped)
  )

  it.live('refuses an unserved protocol over the WebSocket before it looks the call up or decodes it', () =>
    Effect.gen(function* () {
      const claims: string[] = []

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        claimWorkUnit: (_actor, runnerId) => Effect.sync(() => (claims.push(runnerId), {}))
      })

      let server: Fiber.Fiber<unknown, unknown> | undefined

      const handlers = createRunnerWebSocketHandlers(effect => {
        const fiber = Effect.runForkWith(harness.services)(effect)

        server = fiber

        return Effect.runPromiseWith(harness.services)(Effect.andThen(Fiber.await(fiber), Effect.never))
      })

      yield* Effect.addFinalizer(() =>
        Effect.suspend(() => (server === undefined ? Effect.void : Fiber.interrupt(server)))
      )

      const connect = (connection: Readonly<Record<string, string>>) => {
        const frames: string[] = []

        const ws = {
          raw: { send: (frame: string) => frames.push(frame), close: () => undefined },
          data: { request: new Request('http://kitman/rpc', { headers: connection }) }
        }

        handlers.open(ws)

        return {
          call: (id: string, tag: string, payload: CallPayload, requestHeaders: ReadonlyArray<[string, string]> = []) =>
            Effect.flatMap(
              Schema.encodeEffect(RequestFrame)(RequestFrame.make({ id, tag, payload, headers: requestHeaders })),
              frame => Effect.sync(() => handlers.message(ws, frame))
            ),
          exits: (count: number) =>
            Effect.repeat(
              Effect.forEach(frames, frame => Schema.decodeEffect(ResponseFrame)(frame)),
              { until: responses => responses.length >= count, schedule: Schedule.spaced('10 millis'), times: 200 }
            )
        }
      }

      const unserved = String(Math.max(...servedProtocolVersions) + 1)
      const future = connect({ ...programHeaders, 'x-kitman-rpc-protocol': unserved })

      yield* future.call('1', 'FutureProcedure', {})
      yield* future.call('2', 'Claim', { runnerReplicaId: 3 })

      expect((yield* future.exits(2)).map(response => [response.requestId, outcome(response)])).toEqual([
        ['1', 'protocol_unsupported'],
        ['2', 'protocol_unsupported']
      ])

      const overridden = connect(programHeaders)
      const futureOnRequest: ReadonlyArray<[string, string]> = [['X-Kitman-Rpc-Protocol', unserved]]

      yield* overridden.call('1', 'FutureProcedure', {}, futureOnRequest)
      yield* overridden.call('2', 'Claim', { runnerReplicaId: 3 }, futureOnRequest)

      expect((yield* overridden.exits(2)).map(response => [response.requestId, outcome(response)])).toEqual([
        ['1', 'protocol_unsupported'],
        ['2', 'protocol_unsupported']
      ])

      const current = connect(headers)

      yield* current.call('3', 'Claim', { runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' })

      expect((yield* current.exits(1)).map(response => [response.requestId, outcome(response)])).toEqual([
        ['3', 'served']
      ])
      expect(claims).toEqual(['runner-1'])
    }).pipe(Effect.scoped)
  )

  it.effect("serves a program's journal write from the journal group's handlers alone", () =>
    Effect.gen(function* () {
      const recorded: string[] = []

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        authorizeProgramLease: as => {
          const store: Pick<ProgramRunStoreValue, 'recordActivity'> = {
            recordActivity: (_lease, entry) =>
              Effect.sync(() => void recorded.push(`${'actor' in as ? 'runner' : 'program'}:${entry.name}`))
          }

          // SAFETY: a store double; RecordActivity calls only recordActivity.
          return Effect.succeed(store as ProgramRunStoreValue)
        }
      })

      const { journalHandlers, authentication } = yield* harness.server

      const client = yield* RpcTest.makeClient(RunnerJournalRpcs).pipe(
        Effect.provide(Layer.merge(journalHandlers, authentication))
      )

      yield* RpcClient.withHeaders(
        client.RecordActivity({ lease: { workUnitId: 'work-1', ...lease }, name: 'greet', attempt: 1, exit: null }),
        programHeaders
      )

      expect(recorded).toEqual(['program:greet'])
    }).pipe(Effect.scoped)
  )

  it.effect('answers a handler defect with a retryable 500 that carries none of the defect', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        claimWorkUnit: () => Effect.die(new Error('internal detail'))
      })

      const client = yield* harness.client

      const failed = yield* Effect.flip(
        authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))
      )

      expect(failed).toMatchObject({
        code: 'runner_internal_error',
        message: 'Kitman failed this Runner call',
        status: 500
      })
    }).pipe(Effect.scoped)
  )

  const queryFailure = () =>
    new EffectDrizzleQueryError({
      query: 'insert into "transcript_entries" ("event_json") values ($1)',
      params: ['the token an agent read'],
      cause: new Error('unsupported Unicode escape sequence')
    })

  const internalReply = {
    code: 'runner_internal_error',
    message: 'Kitman failed this Runner call',
    status: 500
  }

  const logging = () => {
    const logged: unknown[] = []

    return {
      text: () => logged.flat().map(String).join('\n'),
      layer: Logger.layer([Logger.make<unknown, void>(({ message }) => void logged.push(message))])
    }
  }

  it.effect('answers a failed query with a stable reply, and logs it here without its params', () => {
    const log = logging()

    return Effect.gen(function* () {
      for (const failure of [queryFailure(), toApiError(queryFailure())]) {
        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          claimWorkUnit: () => Effect.fail(failure)
        })

        const client = yield* harness.client

        const failed = yield* Effect.flip(
          authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))
        )

        expect(failed).toMatchObject(internalReply)
      }

      expect(log.text()).toContain('runner_rpc_failed')
      expect(log.text()).toContain('insert into "transcript_entries"')
      expect(log.text()).toContain('unsupported Unicode escape sequence')
      expect(log.text()).not.toContain('the token an agent read')
    }).pipe(Effect.provide(log.layer), Effect.scoped)
  })

  const postgresFailure = (code: string, message: string) => {
    const cause = Object.assign(new Error(message), { severity: 'ERROR', code })

    return new EffectDrizzleQueryError({
      query: 'insert into "transcript_entries" ("event_json") values ($1)',
      params: ['the token an agent read'],
      cause: new SqlError({ reason: new UnknownError({ cause, message, operation: 'execute' }) })
    })
  }

  const connectionLost = () =>
    new EffectDrizzleQueryError({
      query: 'select 1',
      params: ['the token an agent read'],
      cause: new SqlError({
        reason: new ConnectionError({ cause: new Error('closed'), message: 'closed', operation: 'query' })
      })
    })

  const unavailableReply = {
    code: 'runner_database_unavailable',
    message: 'Kitman cannot use its database',
    status: 503
  }

  const appended = (failure: Error) =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        appendTranscript: () => Effect.fail(failure)
      })

      const client = yield* harness.client

      return yield* Effect.flip(authorized(client.AppendTranscript({ workUnitId: 'wu-1', entries: [] })))
    })

  it.effect('refuses an entry Postgres cannot store with a stable 422, and logs why here', () => {
    const log = logging()

    return Effect.gen(function* () {
      expect(yield* appended(postgresFailure('22P05', 'unsupported Unicode escape sequence'))).toMatchObject({
        code: 'runner_entry_refused',
        message: 'Kitman cannot store this entry',
        status: 422
      })

      expect(log.text()).toContain('runner_rpc_failed')
      expect(log.text()).toContain('Postgres 22P05: unsupported Unicode escape sequence')
      expect(log.text()).not.toContain('the token an agent read')
    }).pipe(Effect.provide(log.layer), Effect.scoped)
  })

  it.effect('answers a database that is away or busy with a stable 503, which keeps the entries', () => {
    const log = logging()

    return Effect.gen(function* () {
      for (const failure of [
        connectionLost(),
        toApiError(connectionLost()),
        postgresFailure('57P01', 'terminating connection due to administrator command'),
        postgresFailure('53300', 'sorry, too many clients already')
      ])
        expect(yield* appended(failure)).toMatchObject(unavailableReply)

      expect(log.text()).toContain('runner_rpc_failed')
      expect(log.text()).not.toContain('the token an agent read')
    }).pipe(Effect.provide(log.layer), Effect.scoped)
  })

  const signingInFailsWith = (failure: Error) => {
    const harness = runnerHarness({ leaseState: 'held', canceled: false })
    const rejected = () => Promise.reject(failure)

    // SAFETY: test double; only the two sign-in calls are provided.
    const services = Context.add(harness.services, BetterAuthService, {
      auth: { api: { getAgentSession: rejected, getSession: rejected } }
    } as never)

    return Effect.flatMap(runnerRpcLayer.pipe(Effect.provideContext(services)), ({ layer }) =>
      RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer))
    )
  }

  it.effect('answers a Runner signing in while Postgres is away with a 503, as the auth pool reports it', () => {
    const log = logging()

    const refused = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), { code: 'ECONNREFUSED' })

    return Effect.gen(function* () {
      for (const failure of [
        new DrizzleQueryError('select "id" from "agents" where "id" = $1', ['the token an agent read'], refused),
        new DrizzleQueryError('select 1', [], new Error('Connection terminated unexpectedly')),
        new Error('timeout exceeded when trying to connect'),
        postgresFailure('08006', 'connection failure')
      ]) {
        const client = yield* signingInFailsWith(failure)

        const claim = client.Claim({
          runnerReplicaId: 'replica-1',
          capacitySlot: 'slot-1',
          idempotencyKey: 'k'
        })

        expect(yield* Effect.flip(authorized(claim))).toMatchObject(unavailableReply)
      }

      expect(log.text()).not.toContain('the token an agent read')
    }).pipe(Effect.provide(log.layer), Effect.scoped)
  })

  it.effect("keeps the connection's caller when its sign-in is interrupted", () =>
    Effect.gen(function* () {
      const bearers: (string | null)[] = []
      let finds = 0
      const harness = runnerHarness({ leaseState: 'held', canceled: false })

      const services = harness.services.pipe(
        // SAFETY: test double; only getAgentSession is called for an agent bearer.
        Context.add(BetterAuthService, {
          auth: {
            api: {
              getAgentSession: ({ headers: request }: { readonly headers: Headers }) => {
                bearers.push(request.get('authorization'))

                return Promise.resolve({
                  agent: { id: 'agent-1', mode: 'autonomous' }
                })
              }
            }
          }
        } as never),
        Context.add(
          AgentBindings,
          AgentBindings.of({
            holdsRunner: () => Effect.succeed(true),
            find: () =>
              finds++ === 0
                ? Effect.interrupt
                : Effect.succeed({
                    workspaceId: 'ws-1',
                    runnerId: 'runner-1'
                  })
          })
        )
      )

      const { layer } = yield* runnerRpcLayer.pipe(Effect.provideContext(services))
      const client = yield* RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer))

      const claim = client.Claim({
        runnerReplicaId: 'replica-1',
        capacitySlot: 'slot-1',
        idempotencyKey: 'k'
      })

      const interrupted = yield* Effect.exit(authorized(claim))

      expect(Exit.hasInterrupts(interrupted)).toBe(true)

      // The caller holds the headers it signed in with, so a new one would show the second call's.
      yield* RpcClient.withHeaders(claim, {
        ...headers,
        authorization: 'Bearer another-token'
      })

      expect(bearers).toEqual(['Bearer runner-token', 'Bearer runner-token'])
    }).pipe(Effect.scoped)
  )

  it.effect('blames the data only on a call that stores what the Runner sent', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        claimWorkUnit: () => Effect.fail(postgresFailure('22P05', 'unsupported Unicode escape sequence'))
      })

      const client = yield* harness.client

      const failed = yield* Effect.flip(
        authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))
      )

      expect(failed).toMatchObject(internalReply)
    }).pipe(Effect.scoped)
  )

  it.effect('keeps the text of a refusal that has no status of its own, and logs it as a 500', () => {
    const log = logging()

    return Effect.gen(function* () {
      for (const [code, message] of [
        ['no_person', 'This Run acts for no person'],
        ['conflict', 'The claim on deploy kept changing hands; try again'],
        ['EFFECT_RESERVATION_ALREADY_HELD', 'An active effect reservation already exists']
      ] as const) {
        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          claimWorkUnit: () => Effect.fail(new ApplicationError(code, message))
        })

        const client = yield* harness.client

        const failed = yield* Effect.flip(
          authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))
        )

        expect(failed).toMatchObject({ code, message, status: 500 })
      }

      expect(log.text()).toContain('runner_rpc_failed')
    }).pipe(Effect.provide(log.layer), Effect.scoped)
  })

  it.effect("refuses a child Run on a branch or Task another Run holds with a 423, so the program's Step fails", () => {
    const log = logging()

    return Effect.gen(function* () {
      for (const [code, message] of [
        ['task_branch_busy', 'Run r-1 is still working on the branch feature/KIT-1; wait for it, or stop it first'],
        ['epic_landing', 'Run r-1 is landing the epic on feature/KIT-1 already'],
        ['task_run_unsettled', 'KIT-1 already has Run r-1, which has not settled; wait for it, or stop it first']
      ] as const) {
        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          authorizeProgramLease: () => {
            const store: Pick<ProgramRunStoreValue, 'admitChild'> = {
              admitChild: () => Effect.fail(new ApplicationError(code, message))
            }

            // SAFETY: a store double; AdmitChild calls only admitChild.
            return Effect.succeed(store as ProgramRunStoreValue)
          }
        })

        const { capabilityHandlers, authentication } = yield* harness.server

        const client = yield* RpcTest.makeClient(RunnerCapabilityRpcs).pipe(
          Effect.provide(Layer.merge(capabilityHandlers, authentication))
        )

        const failed = yield* Effect.flip(
          RpcClient.withHeaders(
            client.AdmitChild({
              lease: { workUnitId: 'work-1', ...lease },
              step: 'land-epic',
              loop: 'land-epic',
              input: { taskId: 'task-epic' },
              deferredName: 'child/land-epic'
            }),
            programHeaders
          )
        )

        expect(failed).toMatchObject({ code, message, status: 423 })
      }

      expect(log.text()).not.toContain('runner_rpc_failed')
    }).pipe(Effect.provide(log.layer), Effect.scoped)
  })

  it.effect('keeps the code, message and status of a deliberate refusal', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        claimWorkUnit: () => Effect.fail(new ApplicationError('stale_lease', 'The lease moved on'))
      })

      const client = yield* harness.client

      const failed = yield* Effect.flip(
        authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))
      )

      expect(failed).toMatchObject({ code: 'stale_lease', message: 'The lease moved on', status: 409 })
    }).pipe(Effect.scoped)
  )

  it.effect('answers a defect outside any one handler the same way: on a stream, and while signing in', () => {
    const log = logging()

    return Effect.gen(function* () {
      const streaming = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        subscribeWorkSignals: () => Effect.die(queryFailure())
      })

      const streamClient = yield* streaming.client

      const signals = yield* Effect.flip(
        authorized(Stream.runDrain(streamClient.Signals({ runnerReplicaId: 'replica-1' })))
      )

      expect(signals).toMatchObject(internalReply)

      let signIn = 0

      const signingIn = runnerHarness({ leaseState: 'held', canceled: false })

      const services = Context.add(
        signingIn.services,
        AgentBindings,
        AgentBindings.of({
          holdsRunner: () => (signIn++ === 0 ? Effect.die(queryFailure()) : Effect.succeed(true)),
          find: () => Effect.succeed({ workspaceId: 'ws-1', runnerId: 'runner-1' })
        })
      )

      const { layer } = yield* runnerRpcLayer.pipe(Effect.provideContext(services))
      const client = yield* RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer))

      const claim = authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' })
      )

      expect(yield* Effect.flip(claim)).toMatchObject(internalReply)
      expect(yield* claim).toEqual({ workUnit: work })
      expect(log.text()).toContain('runner_rpc_defect')
      expect(log.text()).not.toContain('the token an agent read')
    }).pipe(Effect.provide(log.layer), Effect.scoped)
  })

  it.effect(
    'pushes a recheck on connect and a revocation for a lease the replica holds, but no recheck for a change that makes nothing claimable',
    () =>
      Effect.gen(function* () {
        const state: LeaseScript = { leaseState: 'held', canceled: false }
        const harness = runnerHarness(state)
        const client = yield* harness.client

        yield* authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))

        const signals = yield* authorized(
          Stream.runCollect(Stream.take(client.Signals({ runnerReplicaId: 'replica-1' }), 3))
        ).pipe(Effect.forkChild)

        yield* Effect.yieldNow
        yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'other-work' })
        // Another replica's claim makes no work claimable, but it does take over this one's lease.
        yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'other-work', claimable: false })
        state.leaseState = 'revoked'
        yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'work-1', claimable: false })

        expect(yield* Fiber.join(signals)).toEqual([
          WorkAvailable.make({}),
          WorkAvailable.make({}),
          LeaseRevoked.make({ workUnitId: 'work-1' })
        ])
      }).pipe(Effect.scoped)
  )

  it.effect('wakes an idle slot when a Run settles, since its leases stop counting against the replica', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false })
      const client = yield* harness.client

      yield* authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))

      const signals = yield* authorized(
        Stream.runCollect(Stream.take(client.Signals({ runnerReplicaId: 'replica-1' }), 3))
      ).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* harness.push({ workspaceId: 'ws-1', runId: 'run-9', runSettled: true })

      expect(yield* Fiber.join(signals)).toEqual([
        WorkAvailable.make({}),
        RunSettled.make({ runId: 'run-9' }),
        WorkAvailable.make({})
      ])
    }).pipe(Effect.scoped)
  )

  it.effect('pushes a cancellation and a settlement for held work', () =>
    Effect.gen(function* () {
      const state: LeaseScript = { leaseState: 'held', canceled: true }
      const harness = runnerHarness(state)
      const client = yield* harness.client

      yield* authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))

      const signals = yield* authorized(
        Stream.runCollect(Stream.take(client.Signals({ runnerReplicaId: 'replica-1' }), 5))
      ).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* harness.push({ workspaceId: 'ws-1', runId: 'run-1' })
      state.leaseState = 'settled'
      yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'work-1' })

      expect(yield* Fiber.join(signals)).toEqual([
        WorkAvailable.make({}),
        WorkAvailable.make({}),
        Canceled.make({ workUnitId: 'work-1' }),
        WorkAvailable.make({}),
        Settled.make({ workUnitId: 'work-1' })
      ])
    }).pipe(Effect.scoped)
  )

  it.effect('pushes a SessionUpdate to the replica holding the work without waking it to claim', () =>
    Effect.gen(function* () {
      // SAFETY: a partial WorkUnit; the Signals handler reads its kind to push SessionUpdates.
      const agentWork = { ...work, kind: 'agent_step' } as WorkUnit
      const harness = runnerHarness({ leaseState: 'held', canceled: false }, agentWork)
      const client = yield* harness.client

      yield* authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))

      const signals = yield* authorized(
        Stream.runCollect(Stream.take(client.Signals({ runnerReplicaId: 'replica-1' }), 3))
      ).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'other-work', sessionUpdated: true })
      yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'work-1', sessionUpdated: true })
      yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'other-work' })

      expect(yield* Fiber.join(signals)).toEqual([
        WorkAvailable.make({}),
        SessionUpdated.make({ workUnitId: 'work-1' }),
        WorkAvailable.make({})
      ])
    }).pipe(Effect.scoped)
  )

  it.effect('stops signalling for work the replica completed', () =>
    Effect.gen(function* () {
      const state: LeaseScript = { leaseState: 'revoked', canceled: false }
      const harness = runnerHarness(state)
      const client = yield* harness.client

      yield* authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))
      yield* authorized(
        client.Complete({
          workUnitId: 'work-1',
          lease,
          idempotencyKey: 'work-1:fence-1',
          outcome: { status: 'failed' }
        })
      )

      const signals = yield* authorized(
        Stream.runCollect(Stream.take(client.Signals({ runnerReplicaId: 'replica-1' }), 2))
      ).pipe(Effect.forkChild)

      yield* Effect.yieldNow
      yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'work-1' })

      expect(yield* Fiber.join(signals)).toEqual([WorkAvailable.make({}), WorkAvailable.make({})])
      expect(harness.calls).toEqual(['claim:runner-1', 'complete'])
    }).pipe(Effect.scoped)
  )

  describe('tells a replica to update', () => {
    /** The first two signals a replica gets when it connects as `runner` and then work may be claimable. */
    const firstSignals = (runner: Runner) =>
      Effect.gen(function* () {
        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          get: () => Effect.succeed(runner)
        })

        const client = yield* harness.client
        yield* authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))

        const signals = yield* authorized(
          Stream.runCollect(Stream.take(client.Signals({ runnerReplicaId: 'replica-1' }), 2))
        ).pipe(Effect.forkChild)

        yield* Effect.yieldNow
        yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'other-work' })

        return yield* Fiber.join(signals)
      })

    const update = [
      ['when it reports an older version', { ...upToDate, version: '1.0.0' }],
      ['when it runs an older version in a container', { ...upToDate, version: '1.0.0', container: true }]
    ] as const

    for (const [when, runner] of update)
      it.effect(`to the version its control plane serves, ${when}`, () =>
        Effect.gen(function* () {
          expect(yield* firstSignals(runner)).toEqual([
            WorkAvailable.make({}),
            UpdateAvailable.make({ version: '1.1.0' })
          ])
        }).pipe(Effect.scoped)
      )

    const noUpdate = [
      ['when it reports the version its control plane serves', upToDate],
      ['when it reports a newer version, as mid-deploy', { ...upToDate, version: '1.2.0' }],
      ['when automatic updates are off for it', { ...upToDate, version: '1.0.0', automaticUpdates: false }]
    ] as const

    for (const [when, runner] of noUpdate)
      it.effect(`not ${when}`, () =>
        Effect.gen(function* () {
          expect(yield* firstSignals(runner)).toEqual([WorkAvailable.make({}), WorkAvailable.make({})])
        }).pipe(Effect.scoped)
      )

    it.effect('once per connection when a person asks for its update, and not for another Runner', () =>
      Effect.gen(function* () {
        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          get: () => Effect.succeed({ ...upToDate, version: '1.0.0', automaticUpdates: false })
        })

        const client = yield* harness.client
        yield* authorized(client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', idempotencyKey: 'k' }))

        const signals = yield* authorized(
          Stream.runCollect(Stream.take(client.Signals({ runnerReplicaId: 'replica-1' }), 3))
        ).pipe(Effect.forkChild)

        yield* Effect.yieldNow
        yield* harness.push({ workspaceId: 'ws-1', runnerId: 'runner-2', updateVersion: '1.1.0' })
        yield* harness.push({ workspaceId: 'ws-1', runnerId: 'runner-1', updateVersion: '1.1.0' })
        yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'other-work' })

        expect(yield* Fiber.join(signals)).toEqual([
          WorkAvailable.make({}),
          UpdateAvailable.make({ version: '1.1.0' }),
          WorkAvailable.make({})
        ])
      }).pipe(Effect.scoped)
    )
  })
})
