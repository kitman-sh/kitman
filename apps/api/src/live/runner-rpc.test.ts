import { toDate } from '@kitman/core/time'
import { describe, expect, it } from '@effect/vitest'
import {
  ApplicationError,
  EffectUnconfirmedError,
  servedProtocolVersions,
  type HostEffects,
  type ProgramRunStoreValue,
  type RunFileStoreValue
} from '@kitman/application'
import { KitOutdated, type ProjectedRunner, type WorkUnit, type WorkUnitClaimResult } from '@kitman/core'
import {
  Canceled,
  LeaseRevoked,
  NetworkHostsChanged,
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
import * as DateTime from 'effect/DateTime'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Queue from 'effect/Queue'
import * as Schedule from 'effect/Schedule'
import * as Schema from 'effect/Schema'
import * as Scope from 'effect/Scope'
import { ConnectionError, SqlError, UnknownError } from 'effect/sql/SqlError'
import * as Stream from 'effect/Stream'
import { TestClock } from 'effect/testing'
import { RpcClient, RpcTest } from 'effect/rpc'
import {
  GateStarted,
  hostSteps,
  MissionConversation,
  MissionPmHeldBy,
  refusedStep,
  TargetDateNotMoved,
  type KitmanHostStep
} from '@kitman-sh/sdk/program'
import { AgentBindings } from '../auth/agent-actor'
import { HeldWorkProtocols } from '../auth/client-protocol'
import { BetterAuthService } from '../auth/auth'
import { toApiError } from '../http-error'
import { CurrentWork } from '../main-thread-watch'
import { AgentSessionCacheTtlMs } from '../plugins/actor'
import { ClaimMissed, RunnerService, type RunnerServiceValue } from '../services/runner.service'
import type { WorkSignalFanoutNotification } from '../services/live-event-fanout.service'
import { ClaimMissedRecheck, createRunnerWebSocketHandlers, loggedClaim, runnerRpcLayer } from './runner-rpc'

type ProgramHostEffects = Effect.Success<ReturnType<NonNullable<RunnerServiceValue['programHostEffects']>>>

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

const missionStanding = {
  at: '2026-12-10T10:00:00.000Z',
  status: 'active',
  targetDate: '2026-12-20',
  openTasks: 2,
  parked: [{ id: 'task-1', key: 'KIT-1' }],
  leadTimes: { teams: 7_200_000 },
  reported: { updateId: 'update-1', health: 'on_track' }
} as const

const missionWork = {
  tasks: [
    {
      id: 'task-1',
      key: 'KIT-1',
      title: 'Save drafts',
      stateCategory: 'completed',
      delivery: 'released',
      releaseTags: ['1.2.0']
    }
  ],
  milestones: [{ id: 'milestone-1', name: 'Beta' }]
} as const

const stuckTask = {
  task: {
    id: 'task-1',
    key: 'KIT-1',
    title: 'Save drafts',
    acceptanceCriteria: ['It saves'],
    labels: [],
    requestedByPerson: true,
    closed: false,
    parked: false
  },
  mission: { id: 'mission-1', name: 'Calm drafts', outOfScope: ['Sync'] },
  runs: [
    { id: 'run-2', loop: 'build', status: 'failed', steps: [{ name: 'verify', status: 'failed', failure: 'red' }] }
  ]
} as const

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
} as ProjectedRunner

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

const mergedChange = {
  id: 'cr-1',
  reference: '!12',
  title: 'Sign in with a passkey',
  url: 'https://gitlab.example.com/acme/app/-/merge_requests/12',
  mergeRevision: 'r1',
  status: 'merged' as const,
  targetBranch: 'main',
  mergedAt: '2026-01-01T00:00:00.000Z',
  tasks: [{ id: 'task-1', key: 'ENG-1', title: 'Passkeys' }],
  releases: [{ tag: 'v1.0.0', version: '1.0.0', prerelease: false }],
  later: []
}

const missionProposalRead = {
  proposalId: 'proposal-1',
  visionId: 'vision-1',
  status: 'applied',
  revision: 2,
  missionId: 'mission-1',
  mission: {
    name: 'Faster triage',
    promise: 'Every bug is triaged within a day.',
    scope: { in: ['Triage rules'], out: ['Support tooling'] },
    rationale: 'Open bugs falls when triage is quick.',
    measureIds: ['measure-1'],
    rank: 1,
    teamId: 'team-1'
  }
}

const recordedRevert = {
  revertedAt: '2026-01-02T00:00:00.000Z',
  revision: 'r2',
  tasks: [{ id: 'task-1', key: 'ENG-1', state: 'In Progress' }]
}

const recordedDeploy = {
  id: 'deploy-1',
  workspaceId: 'workspace-1',
  repoBindingId: 'repo-1',
  repository: 'acme/app',
  target: 'production',
  tag: 'v1.0.0',
  revision: 'r1',
  status: 'deployed' as const,
  source: 'run' as const,
  runId: 'run-1',
  deployedAt: '2026-01-01T00:00:00.000Z'
}

const questionGrounds = {
  question: { id: 'question-1', prompt: 'Ship it?', options: ['Yes', 'No'], recommended: 'Yes' },
  run: { id: 'build-1', loop: 'build', steps: [{ name: 'implement', status: 'succeeded' }] },
  task: { id: 'task-1', key: 'KIT-1', title: 'Ship', acceptanceCriteria: ['It ships'] },
  mission: { id: 'mission-1', name: 'Launch', promise: 'Plans ship themselves' }
}

const caughtUpFailure = {
  runId: 'build-1',
  loop: 'build',
  taskId: 'task-1',
  attempt: 1,
  step: 'implement',
  stepKind: 'agent',
  errorClass: 'AgentBackendRefusal',
  occurredAt: '2026-12-13T00:01:00.000Z'
}

const missionDiff = {
  name: 'Faster builds',
  promise: 'Builds finish within ten minutes.',
  scope: { in: ['Build caching'], out: [] },
  rationale: 'Moves Build finish rate.',
  measureIds: ['measure-1'],
  rank: 1,
  teamId: 'team-1'
}

describe('Runner RPC group', () => {
  it.effect('names the procedure a call is of as the work it does', () =>
    Effect.gen(function* () {
      const works: string[] = []

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        claimWorkUnit: () => Effect.map(CurrentWork, current => (works.push(current), {}))
      })

      const client = yield* harness.client
      yield* authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
      )

      expect(works).toEqual(['Runner RPC Claim'])
    }).pipe(Effect.scoped)
  )

  it.effect('refuses a call without the Runner credential', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false })
      const client = yield* harness.client

      const refused = yield* Effect.exit(
        RpcClient.withHeaders(
          client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' }),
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
              client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' }),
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
            onOlder(
              client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
            )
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
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
      )

      expect(claimed.workUnit?.id).toBe('work-1')
      expect(harness.calls).toEqual(['claim:runner-1'])
    }).pipe(Effect.scoped)
  )

  it.effect('caches stillHeld checks per connection for 15 seconds before re-querying bindings', () =>
    Effect.gen(function* () {
      let holdChecks = 0
      const harness = runnerHarness({ leaseState: 'held', canceled: false })

      const services = harness.services.pipe(
        Context.add(
          AgentBindings,
          AgentBindings.of({
            holdsRunner: () => Effect.sync(() => (++holdChecks, true)),
            find: () => Effect.succeed({ workspaceId: 'ws-1', runnerId: 'runner-1' })
          })
        )
      )

      const { layer } = yield* runnerRpcLayer.pipe(Effect.provideContext(services))
      const client = yield* RpcTest.makeClient(RunnerRpcs).pipe(Effect.provide(layer))

      yield* authorized(client.Heartbeat({ workUnitId: 'work-1', lease }))
      yield* authorized(client.Heartbeat({ workUnitId: 'work-1', lease }))
      expect(holdChecks).toBe(1)

      yield* TestClock.adjust('15 seconds')
      yield* authorized(client.Heartbeat({ workUnitId: 'work-1', lease }))
      expect(holdChecks).toBe(2)
    }).pipe(Effect.scoped)
  )

  it.effect("refuses a revoked identity's call and signs the connection in again on its next call", () =>
    Effect.gen(function* () {
      const state: LeaseScript = { leaseState: 'held', canceled: false }
      const harness = runnerHarness(state)
      const client = yield* harness.client

      const claim = authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
      )

      yield* claim
      state.identityRevoked = true
      yield* TestClock.adjust('15 seconds')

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
      yield* TestClock.adjust('15 seconds')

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

      // An engine that takes host Steps through RunHostStep always waits.
      expect(
        yield* Effect.flatMap(harness.client, client =>
          refusal(
            client.RunHostStep({
              lease: workLease,
              step: 'merge',
              hostStep: 'mergeChangeRequest',
              request: { changeRequestId: 'cr-1' }
            })
          )
        )
      ).toMatchObject(waiting)

      // An unreachable forge outside the ledger was a failure an older engine replayed on, as it does on a 503.
      recordedUnknown = false

      expect(yield* outcomes({})).toMatchObject([waiting, waiting, waiting])
    }).pipe(Effect.scoped)
  )

  it.effect("takes each host Step through RunHostStep with that Step's own handler, and refuses one Kitman lacks", () =>
    Effect.gen(function* () {
      const asked: object[] = []

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        performHostEffect: (_as, _runnerId, _lease, request) => Effect.sync(() => void asked.push(request)),
        // SAFETY: test double; only merge and release are called.
        programHostEffects: () =>
          Effect.succeed({
            merge: ((_lease, request) =>
              Effect.sync(
                () => (asked.push(request), { status: 'merged' as const, revision: 'merged-head' })
              )) satisfies HostEffects['Service']['merge'],
            release: ((_lease, request) =>
              Effect.sync(
                () => (asked.push(request), { tag: request.tag, revision: 'tagged', url: 'https://forge/1.0.0' })
              )) satisfies HostEffects['Service']['release']
          } as never)
      })

      const client = yield* harness.client
      const workLease = { workUnitId: 'work-1', ...lease }

      const take = (step: string, hostStep: string, request: Schema.Json) =>
        RpcClient.withHeaders(client.RunHostStep({ lease: workLease, step, hostStep, request }), programHeaders)

      expect(yield* take('merge', 'mergeChangeRequest', { changeRequestId: 'cr-1', head: 'abc' })).toEqual({
        status: 'merged',
        revision: 'merged-head'
      })
      expect(yield* take('review', 'comment', { changeRequestId: 'cr-1', body: 'hi' })).toBeNull()
      expect(
        yield* take('release', 'release', { tag: '1.0.0', revision: 'abc', title: '1.0.0', notes: 'Notes' })
      ).toEqual({ tag: '1.0.0', revision: 'tagged', url: 'https://forge/1.0.0' })
      yield* take('rc', 'release', {
        tag: '1.1.0-rc.1',
        title: 'rc',
        notes: 'Notes',
        prerelease: true,
        previousTag: null
      })
      yield* take('patch', 'release', { tag: '1.0.1', title: 'patch', notes: 'Notes', previousTag: '1.0.0' })
      expect(asked).toEqual([
        { step: 'merge', changeRequestId: 'cr-1', head: 'abc' },
        { step: 'review', effect: { kind: 'post_comment', changeRequestId: 'cr-1', body: 'hi' } },
        { step: 'release', tag: '1.0.0', revision: 'abc', title: '1.0.0', notes: 'Notes' },
        { step: 'rc', tag: '1.1.0-rc.1', title: 'rc', notes: 'Notes', prerelease: true, previousTag: null },
        { step: 'patch', tag: '1.0.1', title: 'patch', notes: 'Notes', previousTag: '1.0.0' }
      ])
      expect(yield* Effect.flip(take('shout', 'shout', {}))).toMatchObject({ code: 'host_step_unknown', status: 400 })
      expect(yield* Effect.flip(take('merge', 'mergeChangeRequest', { head: 'abc' }))).toMatchObject({
        code: 'host_step_request_invalid',
        status: 400
      })
    }).pipe(Effect.scoped)
  )

  it.effect(
    'hands every host Step taken through RunHostStep to what Kitman does for it, and answers what that did',
    () =>
      Effect.gen(function* () {
        type Case = {
          readonly request: Schema.Json
          /** What the handler asks of the application, past the caller and lease. */
          readonly reaches?: readonly unknown[]
          readonly answer?: unknown
          readonly result?: Schema.Json
          readonly refused?: string
        }

        const head = { repoBindingId: 'repo-2', branch: 'release/1.0', revision: 'r1', created: true }
        const citations = [{ runId: 'run-0', stepAttemptId: 'attempt-0', sequence: 1 }]

        const pmMission = {
          id: 'mission-1',
          name: 'Ship',
          status: 'active',
          visionId: 'vision-1',
          leadId: 'user-1',
          gateTaskId: 'task-9',
          gateReady: true,
          pmChildRunId: 'run-2'
        }

        const cases = {
          changeRequest: {
            request: { title: 'T', body: 'B', integration: 'feature/x' },
            reaches: [
              'performHostEffect',
              { step: 's', effect: { kind: 'change_request', title: 'T', body: 'B', integration: 'feature/x' } }
            ],
            answer: { id: 'cr-1', number: '1', url: 'https://forge/1' },
            result: { id: 'cr-1', number: '1', url: 'https://forge/1' }
          },
          changeRequestBetween: {
            request: { title: 'T', body: 'B', source: 'a', target: 'b', repoBindingId: 'repo-2' },
            reaches: [
              'branchChangeRequest',
              { step: 's', title: 'T', body: 'B', source: 'a', target: 'b', repoBindingId: 'repo-2' }
            ],
            answer: { status: 'open', id: 'cr-2', number: '2', url: 'https://forge/2', opened: true },
            result: { status: 'open', id: 'cr-2', number: '2', url: 'https://forge/2', opened: true }
          },
          branch: {
            request: { branch: 'release/1.0', from: 'main', repoBindingId: 'repo-2' },
            reaches: ['branch', { branch: 'release/1.0', from: 'main', repoBindingId: 'repo-2' }],
            answer: head,
            result: head
          },
          writeBack: {
            request: { milestone: 'merged', changeRequestUrl: 'https://forge/1' },
            reaches: [
              'performHostEffect',
              { step: 's', effect: { kind: 'write_back', milestone: 'merged', changeRequestUrl: 'https://forge/1' } }
            ],
            result: null
          },
          artifact: {
            request: { kind: 'plan', title: 'P', text: 'text', data: { a: 1 }, files: [{ runFile: 'file-1' }] },
            reaches: [
              'storeArtifact',
              { step: 's', kind: 'plan', title: 'P', text: 'text', data: { a: 1 }, fileIds: ['file-1'] }
            ],
            answer: { artifactId: 'artifact-1' },
            result: { artifactId: 'artifact-1' }
          },
          file: { request: { path: 'out.png' }, refused: 'host_step_runner_local' },
          pageSections: {
            request: { file: { runFile: 'file-1' } },
            reaches: ['pageSections', { fileId: 'file-1' }],
            answer: { page: true, ids: ['list', 'list'], changed: ['list'] },
            result: { page: true, ids: ['list', 'list'], changed: ['list'] }
          },
          note: {
            request: { text: 'n', artifactId: 'artifact-1', kind: 'blocker' },
            reaches: ['recordNote', { step: 's', text: 'n', artifactId: 'artifact-1', kind: 'blocker' }],
            result: null
          },
          comment: {
            request: { changeRequestId: 'cr-1', body: 'hi' },
            reaches: [
              'performHostEffect',
              { step: 's', effect: { kind: 'post_comment', changeRequestId: 'cr-1', body: 'hi' } }
            ],
            result: null
          },
          createTasks: {
            request: {
              tickets: [
                { key: 'a', title: 'A', body: 'b', acceptanceCriteria: [], blockedBy: [], repoBindingId: 'repo-2' }
              ],
              missionId: 'project-1',
              builds: true
            },
            reaches: [
              'createPlanTasks',
              [{ key: 'a', title: 'A', body: 'b', acceptanceCriteria: [], blockedBy: [], repoBindingId: 'repo-2' }],
              'project-1',
              { builds: true }
            ],
            answer: [{ key: 'a', taskId: 'task-a' }],
            result: { tasks: [{ key: 'a', taskId: 'task-a' }] }
          },
          alertTask: {
            request: { fingerprint: 'f', title: 'T', windowHours: 24 },
            reaches: ['alertTask', { step: 's', fingerprint: 'f', title: 'T', windowHours: 24 }],
            answer: { taskId: 'task-1', created: true },
            result: { taskId: 'task-1', created: true }
          },
          followUp: {
            request: { kind: 'show', title: 'T', body: 'b', acceptanceCriteria: ['c'] },
            reaches: [
              'followUp',
              {
                step: 's',
                kind: 'show',
                title: 'T',
                body: 'b',
                acceptanceCriteria: ['c'],
                subject: [],
                existing: 'keep'
              }
            ],
            answer: { taskId: 'task-1', taskKey: 'KIT-1', created: true, added: 0 },
            result: { taskId: 'task-1', taskKey: 'KIT-1', created: true, added: 0 }
          },
          splitOff: {
            request: { criteria: ['c'], body: 'b' },
            reaches: ['splitOff', { step: 's', criteria: ['c'], body: 'b' }],
            answer: { taskId: 'task-1', taskKey: 'KIT-1', created: true, pickup: true, criteria: ['c'], dropped: [] },
            result: { taskId: 'task-1', taskKey: 'KIT-1', created: true, pickup: true, criteria: ['c'], dropped: [] }
          },
          integrationBranch: {
            request: { repoBindingId: 'repo-2' },
            reaches: ['integrationBranch', 'repo-2'],
            answer: head,
            result: head
          },
          deliveryBase: { request: {}, reaches: ['integrationBranch', undefined, true], answer: head, result: head },
          mergeChangeRequest: {
            request: { changeRequestId: 'cr-1', head: 'abc', rebase: true },
            reaches: ['merge', { step: 's', changeRequestId: 'cr-1', head: 'abc', rebase: true }],
            answer: { status: 'merged', revision: 'merged-head' },
            result: { status: 'merged', revision: 'merged-head' }
          },
          approveChangeRequest: {
            request: { changeRequestId: 'cr-1', head: 'abc', summary: 'ok' },
            reaches: ['approveChangeRequest', { step: 's', changeRequestId: 'cr-1', head: 'abc', summary: 'ok' }],
            answer: { approved: true, reviewId: 'review-1' },
            result: { approved: true, reviewId: 'review-1' }
          },
          closeChangeRequest: {
            request: { number: '2', head: 'abc', note: 'n' },
            reaches: ['closeChangeRequest', { step: 's', number: '2', head: 'abc', note: 'n' }],
            answer: { closed: true },
            result: { closed: true }
          },
          discardBranch: {
            request: { reason: 'It changed more' },
            reaches: ['discardBranch', { step: 's', reason: 'It changed more' }],
            answer: { deleted: true },
            result: { deleted: true }
          },
          deleteBranch: {
            request: { branch: 'compare/cmp-1/kit-1/vm', repoBindingId: 'repo-1' },
            reaches: ['deleteBranch', { step: 's', branch: 'compare/cmp-1/kit-1/vm', repoBindingId: 'repo-1' }],
            answer: { deleted: true },
            result: { deleted: true }
          },
          branchPipeline: {
            request: { branch: 'kitman/train/main', requiredBy: 'main' },
            reaches: ['branchPipeline', { branch: 'kitman/train/main', requiredBy: 'main' }],
            answer: {
              head: 'abc',
              status: 'failed',
              jobs: [{ name: 'e2e', status: 'failed' }],
              unrequired: { checks: ['e2e'], status: 'success' }
            },
            result: {
              head: 'abc',
              status: 'failed',
              jobs: [{ name: 'e2e', status: 'failed' }],
              unrequired: { checks: ['e2e'], status: 'success' }
            }
          },
          mergeQueue: {
            request: { changeRequestId: 'cr-1', logs: true },
            reaches: ['mergeQueue', { changeRequestId: 'cr-1', logs: true }],
            answer: {
              available: true,
              queued: false,
              draft: true,
              removed: { reason: 'failed_checks', at: '2026-12-25T16:10:41Z', failedChecks: ['platform'] }
            },
            result: {
              available: true,
              queued: false,
              draft: true,
              removed: { reason: 'failed_checks', at: '2026-12-25T16:10:41Z', failedChecks: ['platform'] }
            }
          },
          enqueueChangeRequest: {
            request: { changeRequestId: 'cr-1', head: 'abc' },
            reaches: ['enqueue', { step: 's', changeRequestId: 'cr-1', head: 'abc' }],
            answer: { status: 'queued' },
            result: { status: 'queued' }
          },
          dequeueChangeRequest: {
            request: { changeRequestId: 'cr-1' },
            reaches: ['dequeue', { step: 's', changeRequestId: 'cr-1' }],
            answer: { status: 'dequeued' },
            result: { status: 'dequeued' }
          },
          rerunPipeline: {
            request: { ref: 'main', all: true },
            reaches: ['rerunPipeline', { step: 's', ref: 'main', all: true }],
            answer: { head: 'abc', pipelines: 1 },
            result: { head: 'abc', pipelines: 1 }
          },
          reportPipeline: {
            request: { changeRequestId: 'cr-1', verification: 'verify' },
            reaches: ['reportPipeline', { step: 's', changeRequestId: 'cr-1', verification: 'verify' }],
            answer: { head: 'abc', status: 'success' },
            result: { head: 'abc', status: 'success' }
          },
          release: {
            request: { tag: '1.0.0', revision: 'abc', title: '1.0.0', notes: 'Notes' },
            reaches: ['release', { step: 's', tag: '1.0.0', revision: 'abc', title: '1.0.0', notes: 'Notes' }],
            answer: { tag: '1.0.0', revision: 'abc', url: 'https://forge/1.0.0' },
            result: { tag: '1.0.0', revision: 'abc', url: 'https://forge/1.0.0' }
          },
          recordRelease: {
            request: { tag: '1.0.0', revision: 'abc', title: '1.0.0', notes: 'Notes' },
            reaches: ['recordRelease', { step: 's', tag: '1.0.0', revision: 'abc', title: '1.0.0', notes: 'Notes' }],
            answer: { tag: '1.0.0', revision: 'abc' },
            result: { tag: '1.0.0', revision: 'abc' }
          },
          prepareCommandRelease: {
            request: { tag: '1.0.0', revision: 'abc', branch: 'main' },
            reaches: ['prepareCommandRelease', { tag: '1.0.0', revision: 'abc', branch: 'main' }],
            answer: { status: 'ready', branch: 'main', preRunBranchHead: 'def', preRunTags: {} },
            result: { status: 'ready', branch: 'main', preRunBranchHead: 'def', preRunTags: {} }
          },
          verifyCommandRelease: {
            request: {
              tag: '1.0.0',
              revision: 'abc',
              branch: 'main',
              preRunBranchHead: 'def',
              preRunTags: {},
              commandStatus: 'succeeded',
              commandStep: 'publish/release',
              title: '1.0.0',
              notes: 'Notes'
            },
            reaches: [
              'verifyCommandRelease',
              {
                tag: '1.0.0',
                revision: 'abc',
                branch: 'main',
                preRunBranchHead: 'def',
                preRunTags: {},
                commandStatus: 'succeeded',
                commandStep: 'publish/release',
                title: '1.0.0',
                notes: 'Notes'
              }
            ],
            answer: { status: 'published', tag: '1.0.0', revision: 'abc' },
            result: { status: 'published', tag: '1.0.0', revision: 'abc' }
          },
          transcripts: {
            request: { days: 7, teamId: 'team-1' },
            reaches: ['readTranscripts', { step: 's', days: 7, teamId: 'team-1' }],
            answer: { runs: [] },
            result: { runs: [] }
          },
          runTelemetry: {
            request: { runIds: ['run-1'] },
            reaches: ['readRunTelemetry', { runIds: ['run-1'] }],
            answer: { runs: [] },
            result: { runs: [] }
          },
          comparisonTasks: {
            request: { count: 10 },
            reaches: ['selectComparisonTasks', { count: 10 }],
            answer: { tasks: [] },
            result: { tasks: [] }
          },
          propose: {
            request: { kind: 'task', title: 'T', description: 'D', missionId: 'project-1', citations },
            reaches: [
              'propose',
              { step: 's', proposal: { kind: 'task', title: 'T', description: 'D', projectId: 'project-1', citations } }
            ],
            answer: { kind: 'task', id: 'task-1', task: { id: 'task-1', active: true } },
            result: { kind: 'task', id: 'task-1', task: { id: 'task-1', active: true } }
          },
          projectActivity: {
            request: { missionId: 'project-1' },
            reaches: ['readProject', 'project-1'],
            answer: { mission: { id: 'project-1', name: 'P' }, runs: [], taskChanges: [] },
            result: { mission: { id: 'project-1', name: 'P' }, runs: [], taskChanges: [] }
          },
          pipelineStatus: {
            request: { changeRequestId: 'cr-1' },
            reaches: ['pipelineStatus', { changeRequestId: 'cr-1' }],
            answer: { head: 'abc', status: 'success', source: 'forge', jobs: [] },
            result: { head: 'abc', status: 'success', source: 'forge', jobs: [] }
          },
          reviewThreads: {
            request: { changeRequestId: 'cr-1' },
            reaches: ['reviewThreads', { changeRequestId: 'cr-1' }],
            answer: { threads: [] },
            result: { threads: [] }
          },
          openChangeRequests: {
            request: { authors: ['someone'] },
            reaches: ['openChangeRequests', { authors: ['someone'] }],
            answer: { changeRequests: [] },
            result: { changeRequests: [] }
          },
          ownChangeRequests: {
            request: {},
            reaches: ['ownChangeRequests'],
            answer: { changeRequests: [] },
            result: { changeRequests: [] }
          },
          draftUpdate: {
            request: {
              missionId: 'project-1',
              health: 'on_track',
              note: 'n',
              writtenFrom: { runs: 1, taskChanges: 2, since: '2026-01-01' },
              draftKey: '7:milestone.closed'
            },
            reaches: [
              'draftUpdate',
              {
                projectId: 'project-1',
                step: 's',
                health: 'on_track',
                note: 'n',
                writtenFrom: { runs: 1, taskChanges: 2, since: '2026-01-01' },
                draftKey: '7:milestone.closed'
              }
            ],
            answer: { id: 'update-1' },
            result: { id: 'update-1' }
          },
          recordMeasure: {
            request: { visionId: 'vision-1', measureId: 'measure-1', value: 12, at: '2026-01-01T00:00:00Z' },
            reaches: [
              'recordMeasure',
              {
                visionId: 'vision-1',
                measureId: 'measure-1',
                value: 12,
                step: 's',
                at: DateTime.toDateUtc(DateTime.makeUnsafe('2026-01-01T00:00:00Z'))
              }
            ],
            answer: { at: '2026-01-01T00:00:00.000Z', recordedAt: '2026-01-02T00:00:00.000Z' },
            result: { at: '2026-01-01T00:00:00.000Z', recordedAt: '2026-01-02T00:00:00.000Z' }
          },
          callableLoops: {
            request: { taskId: 'task-1' },
            reaches: ['callableLoops', { taskId: 'task-1' }],
            answer: [],
            result: { loops: [] }
          },
          recordDeploy: {
            request: { target: 'production', tag: 'v1.0.0', revision: 'r1', status: 'deployed', detail: 'ok' },
            reaches: [
              'recordDeploy',
              { step: 's', target: 'production', tag: 'v1.0.0', revision: 'r1', status: 'deployed', detail: 'ok' }
            ],
            answer: recordedDeploy,
            result: {
              id: 'deploy-1',
              target: 'production',
              tag: 'v1.0.0',
              revision: 'r1',
              status: 'deployed',
              deployedAt: '2026-01-01T00:00:00.000Z'
            }
          },
          deployTarget: {
            request: { target: 'production' },
            reaches: ['deployTarget', 'production'],
            answer: { target: 'production' },
            result: { target: 'production' }
          },
          mergedChangeRequest: {
            request: { changeRequestId: 'cr-1' },
            reaches: ['mergedChangeRequest', 'cr-1'],
            answer: mergedChange,
            result: mergedChange
          },
          liveBranches: {
            request: { changeRequestId: 'cr-1' },
            reaches: ['liveBranches', 'cr-1'],
            answer: { branches: [{ branch: 'release/1.x', source: 'release', name: '1.2.0' }] },
            result: { branches: [{ branch: 'release/1.x', source: 'release', name: '1.2.0' }] }
          },
          claimOffers: {
            request: { resource: 'merge:repo:main' },
            reaches: ['claimOffers', 'merge:repo:main'],
            answer: [{ runId: 'run-2', changeRequestId: 'cr-2', offer: { head: 'abc' } }],
            result: { waiting: [{ runId: 'run-2', changeRequestId: 'cr-2', offer: { head: 'abc' } }] }
          },
          recordRevert: {
            request: { changeRequestId: 'cr-1', revertedBy: 'cr-2', reason: 'it broke sign-in' },
            reaches: [
              'recordRevert',
              { step: 's', changeRequestId: 'cr-1', revertedBy: 'cr-2', reason: 'it broke sign-in' }
            ],
            answer: recordedRevert,
            result: recordedRevert
          },
          taskCriteria: {
            request: {},
            reaches: ['taskCriteria'],
            answer: { acceptanceCriteria: ['Prints totals'] },
            result: { acceptanceCriteria: ['Prints totals'] }
          },
          runFileRoom: { request: {}, reaches: ['leasedFileRoom'], answer: 3, result: { files: 3 } },
          taskSplit: {
            request: {},
            reaches: ['taskSplit'],
            answer: {
              taskSplit: [{ criteria: ['Emails totals'], taskId: 'task-2', taskKey: 'KIT-2' }],
              taskSplitAsked: []
            },
            result: {
              taskSplit: [{ criteria: ['Emails totals'], taskId: 'task-2', taskKey: 'KIT-2' }],
              taskSplitAsked: []
            }
          },
          pmStanding: { request: {}, reaches: ['pmStanding'], answer: { driven: true }, result: { driven: true } },
          blockersInBase: {
            request: { ticket: { taskId: 'task-1', repoBindingId: 'repo-2' } },
            reaches: ['blockersInBase', { ticket: { taskId: 'task-1', repoBindingId: 'repo-2' } }],
            answer: { status: 'none' },
            result: { status: 'none' }
          },
          similar: {
            request: { scope: 'workspace', to: { kind: 'task', id: 'task-1' }, kinds: ['task'] },
            reaches: [
              'similar',
              { step: 's', input: { scope: 'workspace', to: { kind: 'task', id: 'task-1' }, kinds: ['task'] } }
            ],
            answer: {
              items: [],
              mode: 'lexical_only',
              lexicalReason: 'no_embedder',
              pageInfo: { limit: 24, hasNextPage: false }
            },
            result: {
              items: [],
              mode: 'lexical_only',
              lexicalReason: 'no_embedder',
              pageInfo: { limit: 24, hasNextPage: false }
            }
          },
          findingFates: {
            request: { refs: ['art-1:src/a.ts:10'] },
            reaches: ['findingFates', { step: 's', input: { refs: ['art-1:src/a.ts:10'] } }],
            answer: { fates: [{ ref: 'art-1:src/a.ts:10', fate: 'dismissed' }] },
            result: { fates: [{ ref: 'art-1:src/a.ts:10', fate: 'dismissed' }] }
          },
          suggestRelations: {
            request: {
              taskId: 'task-1',
              suggestions: [{ candidateTaskId: 'task-2', verdict: 'duplicate_of', reason: 'Same bug' }]
            },
            reaches: [
              'suggestRelations',
              {
                step: 's',
                input: {
                  taskId: 'task-1',
                  suggestions: [{ candidateTaskId: 'task-2', verdict: 'duplicate_of', reason: 'Same bug' }]
                }
              }
            ],
            answer: {
              suggestions: [{ candidateTaskId: 'task-2', verdict: 'duplicate_of', reason: 'Same bug', state: 'open' }]
            },
            result: {
              suggestions: [{ candidateTaskId: 'task-2', verdict: 'duplicate_of', reason: 'Same bug', state: 'open' }]
            }
          },
          proposal: {
            request: { proposalId: 'proposal-1', revision: 2 },
            reaches: ['missionProposal', { proposalId: 'proposal-1', revision: 2 }],
            answer: missionProposalRead,
            result: missionProposalRead
          },
          nextEvents: {
            request: { types: ['task.state_changed'], after: 3, until: '2026-01-01T00:00:00.000Z', wait: true },
            reaches: [
              'readEvents',
              {
                step: 's',
                types: ['task.state_changed'],
                after: 3,
                wait: { deferredName: 'next_events/s', until: toDate('2026-01-01T00:00:00.000Z') }
              }
            ],
            answer: { events: [], cursor: 3, waiting: true },
            result: { events: [], cursor: 3, waiting: true }
          },
          listMissions: {
            request: { visionId: 'vision-1' },
            reaches: ['listMissions', { visionId: 'vision-1' }],
            answer: { missions: [{ id: 'mission-1', name: 'Ship', status: 'active', gateReady: false }], cursor: 7 },
            result: { missions: [{ id: 'mission-1', name: 'Ship', status: 'active', gateReady: false }], cursor: 7 }
          },
          missionStanding: {
            request: { missionId: 'mission-1' },
            reaches: ['missionStanding', 'mission-1'],
            answer: missionStanding,
            result: missionStanding
          },
          missionWork: {
            request: { missionId: 'mission-1' },
            reaches: ['missionWork', 'mission-1'],
            answer: missionWork,
            result: missionWork
          },
          getMission: {
            request: { missionId: 'mission-1' },
            reaches: ['getMission', 'mission-1'],
            answer: { ...pmMission, may: { updateTargetDate: true, moveGateToPickup: false } },
            result: { ...pmMission, may: { updateTargetDate: true, moveGateToPickup: false } }
          },
          moveTargetDate: {
            request: { missionId: 'mission-1', questionId: 'question-1' },
            reaches: ['moveTargetDate', { missionId: 'mission-1', questionId: 'question-1' }],
            answer: TargetDateNotMoved.make({ reason: 'It moved since' }),
            result: TargetDateNotMoved.make({ reason: 'It moved since' })
          },
          claimMissionPm: {
            request: { missionId: 'mission-1', childRunId: 'run-2' },
            reaches: ['claimMissionPm', { missionId: 'mission-1', childRunId: 'run-2' }],
            answer: MissionPmHeldBy.make({ runId: 'run-3' }),
            result: MissionPmHeldBy.make({ runId: 'run-3' })
          },
          recoverRun: {
            request: { missionId: 'mission-1', runId: 'run-4', reason: 'Stuck' },
            reaches: ['recoverRun', { missionId: 'mission-1', runId: 'run-4', reason: 'Stuck' }],
            answer: { outcome: 'already_recovered' },
            result: { outcome: 'already_recovered' }
          },
          releaseMissionPm: {
            request: { missionId: 'mission-1', childRunId: 'run-2' },
            reaches: ['releaseMissionPm', { missionId: 'mission-1', childRunId: 'run-2' }],
            answer: { released: true },
            result: { released: true }
          },
          retryRun: {
            request: { runId: 'build-1', reason: 'Retried once' },
            reaches: ['retryRun', { runId: 'build-1', reason: 'Retried once' }],
            answer: { runId: 'build-1', attempt: 2 },
            result: { runId: 'build-1', attempt: 2 }
          },
          pmRunOf: {
            request: { runId: 'pm-child-1', missionId: 'mission-1' },
            reaches: ['pmRunOf', { runId: 'pm-child-1', missionId: 'mission-1' }],
            answer: { pm: true },
            result: { pm: true }
          },
          pmConversationGrounds: {
            request: { missionId: 'mission-1' },
            reaches: ['pmConversationGrounds', { missionId: 'mission-1' }],
            answer: MissionConversation.make({
              mission: { id: 'mission-1', name: 'Ship', status: 'active' },
              tasks: [],
              memories: [],
              pm: { state: 'off', actions: [] }
            }),
            result: MissionConversation.make({
              mission: { id: 'mission-1', name: 'Ship', status: 'active' },
              tasks: [],
              memories: [],
              pm: { state: 'off', actions: [] }
            })
          },
          pmAnswer: {
            request: {
              questionId: 'question-1',
              answer: 'Yes',
              reason: 'Checks passed',
              kind: 'routine',
              precedent: { mission: { missionId: 'mission-1', part: 'promise' } }
            },
            reaches: [
              'pmAnswer',
              {
                questionId: 'question-1',
                value: 'Yes',
                reason: 'Checks passed',
                kind: 'routine',
                precedent: { mission: { missionId: 'mission-1', part: 'promise' } }
              }
            ],
            answer: { id: 'question-1' },
            result: { questionId: 'question-1' }
          },
          handOn: {
            request: {
              questionId: 'question-1',
              kind: 'irreversible',
              recommendation: 'No',
              reason: 'It deletes data'
            },
            reaches: [
              'handOn',
              { questionId: 'question-1', kind: 'irreversible', recommendation: 'No', reason: 'It deletes data' }
            ],
            answer: { id: 'question-1' },
            result: { questionId: 'question-1' }
          },
          passTurn: {
            request: { questionId: 'question-1', reason: 'Not mine to decide yet' },
            reaches: ['passTurn', { questionId: 'question-1', reason: 'Not mine to decide yet' }],
            answer: { id: 'question-1' },
            result: { questionId: 'question-1' }
          },
          pmQuestionGrounds: {
            request: { questionId: 'question-1' },
            reaches: ['pmQuestionGrounds', { questionId: 'question-1' }],
            answer: questionGrounds,
            result: questionGrounds
          },
          missionCatchUp: {
            request: { missionId: 'mission-1' },
            reaches: ['missionCatchUp', { missionId: 'mission-1' }],
            answer: { failedRuns: [caughtUpFailure], openQuestions: [] },
            result: { failedRuns: [caughtUpFailure], openQuestions: [] }
          },
          failureStanding: {
            request: { runId: 'conductor-1', attempt: 1, failedAt: '2026-12-16T09:00:00.000Z', missionId: 'mission-1' },
            reaches: [
              'failureStanding',
              { runId: 'conductor-1', attempt: 1, failedAt: '2026-12-16T09:00:00.000Z', missionId: 'mission-1' }
            ],
            answer: { needed: false, why: 'task_done' },
            result: { needed: false, why: 'task_done' }
          },
          proposalGrounds: {
            request: { visionId: 'vision-1' },
            reaches: ['proposalGrounds', { visionId: 'vision-1' }],
            answer: {
              vision: { id: 'vision-1', name: 'Calm', status: 'active' },
              measures: [],
              missions: [],
              proposals: [],
              teams: [{ id: 'team-1', name: 'Kitman' }],
              at: '2026-01-01T00:00:00.000Z'
            },
            result: {
              vision: { id: 'vision-1', name: 'Calm', status: 'active' },
              measures: [],
              missions: [],
              proposals: [],
              teams: [{ id: 'team-1', name: 'Kitman' }],
              at: '2026-01-01T00:00:00.000Z'
            }
          },
          proposeMission: {
            request: { visionId: 'vision-1', mission: missionDiff },
            reaches: ['proposeMission', { visionId: 'vision-1', mission: missionDiff }],
            answer: { proposalId: 'proposal-1', revision: 1, revised: false },
            result: { proposalId: 'proposal-1', revision: 1, revised: false }
          },
          reviseMissionProposal: {
            request: { visionId: 'vision-1', proposalId: 'proposal-1', mission: missionDiff },
            reaches: [
              'reviseMissionProposal',
              { visionId: 'vision-1', proposalId: 'proposal-1', mission: missionDiff }
            ],
            answer: { proposalId: 'proposal-1', revision: 2, revised: true },
            result: { proposalId: 'proposal-1', revision: 2, revised: true }
          },
          withdrawMissionProposal: {
            request: { visionId: 'vision-1', proposalId: 'proposal-1', reason: 'No longer ranked' },
            reaches: [
              'withdrawMissionProposal',
              { visionId: 'vision-1', proposalId: 'proposal-1', reason: 'No longer ranked' }
            ],
            answer: { proposalId: 'proposal-1', withdrawn: true },
            result: { proposalId: 'proposal-1', withdrawn: true }
          },
          proposalComments: {
            request: { proposalId: 'proposal-1' },
            reaches: ['proposalComments', { proposalId: 'proposal-1' }],
            answer: { proposalId: 'proposal-1', comments: [] },
            result: { proposalId: 'proposal-1', comments: [] }
          },
          replyToProposal: {
            request: { proposalId: 'proposal-1', words: 'Here is why.' },
            reaches: ['replyToProposal', { proposalId: 'proposal-1', words: 'Here is why.' }],
            answer: { commentId: 'comment-1', proposalId: 'proposal-1' },
            result: { commentId: 'comment-1', proposalId: 'proposal-1' }
          },
          recordProposalRound: {
            request: { visionId: 'vision-1', at: '2026-01-01T00:00:00.000Z' },
            reaches: ['recordProposalRound', { visionId: 'vision-1', at: '2026-01-01T00:00:00.000Z' }],
            answer: { recorded: true },
            result: { recorded: true }
          },
          startGate: {
            request: { missionId: 'mission-1' },
            reaches: ['startGate', { missionId: 'mission-1' }],
            answer: GateStarted.make({ taskId: 'gate-1', stateId: 'pickup' }),
            result: GateStarted.make({ taskId: 'gate-1', stateId: 'pickup' })
          },
          activateMission: {
            request: { missionId: 'mission-1' },
            reaches: ['activateMission', { missionId: 'mission-1' }],
            answer: { missionId: 'mission-1', activated: true },
            result: { missionId: 'mission-1', activated: true }
          },
          parkTask: {
            request: { taskId: 'task-1', missionId: 'mission-1', note: 'It needs a design first' },
            reaches: [
              'parkTask',
              { step: 's', taskId: 'task-1', missionId: 'mission-1', note: 'It needs a design first' }
            ],
            answer: { taskId: 'task-1', stateId: 'backlog' },
            result: { taskId: 'task-1', stateId: 'backlog' }
          },
          diagnosisGrounds: {
            request: { taskId: 'task-1', missionId: 'mission-1' },
            reaches: ['diagnosisGrounds', { taskId: 'task-1', missionId: 'mission-1' }],
            answer: stuckTask,
            result: stuckTask
          },
          narrowTask: {
            request: { taskId: 'task-1', missionId: 'mission-1', keep: ['It saves'] },
            reaches: ['narrowTask', { taskId: 'task-1', missionId: 'mission-1', keep: ['It saves'] }],
            answer: { taskId: 'task-1', splitOff: { taskId: 'task-2', taskKey: 'KIT-2' } },
            result: { taskId: 'task-1', splitOff: { taskId: 'task-2', taskKey: 'KIT-2' } }
          },
          stopIdleRun: {
            request: { missionId: 'mission-1', runId: 'run-2', reason: 'Nothing moves it' },
            reaches: ['stopIdleRun', { missionId: 'mission-1', runId: 'run-2', reason: 'Nothing moves it' }],
            answer: { outcome: 'stopped' },
            result: { outcome: 'stopped' }
          },
          landingGrounds: {
            request: { missionId: 'mission-1', taskId: 'task-1', changeRequestId: 'cr-1', blocker: 'KIT-2' },
            reaches: [
              'landingGrounds',
              { missionId: 'mission-1', taskId: 'task-1', changeRequestId: 'cr-1', blocker: 'KIT-2' }
            ],
            answer: {
              readAt: '2026-12-24T16:40:00.000Z',
              head: 'abc',
              baseHead: 'def',
              runnerVersions: { oldest: '0.186.0', newest: '0.187.0' }
            },
            result: {
              readAt: '2026-12-24T16:40:00.000Z',
              head: 'abc',
              baseHead: 'def',
              runnerVersions: { oldest: '0.186.0', newest: '0.187.0' }
            }
          },
          proposeLesson: {
            request: { missionId: 'mission-1', about: 'vision', text: 'Build one export at a time.' },
            reaches: [
              'proposeLesson',
              { step: 's', missionId: 'mission-1', about: 'vision', text: 'Build one export at a time.' }
            ],
            answer: { status: 'proposed', memoryId: 'memory-1' },
            result: { status: 'proposed', memoryId: 'memory-1' }
          },
          fileKitmanBug: {
            request: {
              missionId: 'mission-1',
              taskId: 'task-1',
              runIds: ['run-2'],
              suspectedCause: 'It lost its lease'
            },
            reaches: [
              'fileKitmanBug',
              {
                step: 's',
                missionId: 'mission-1',
                taskId: 'task-1',
                runIds: ['run-2'],
                suspectedCause: 'It lost its lease'
              }
            ],
            answer: {
              blockerTaskId: 'task-2',
              blockerTaskKey: 'KIT-2',
              errorClass: 'StepFailed',
              created: true,
              sending: 'person'
            },
            result: {
              blockerTaskId: 'task-2',
              blockerTaskKey: 'KIT-2',
              errorClass: 'StepFailed',
              created: true,
              sending: 'person'
            }
          },
          sendKitmanBug: {
            request: { missionId: 'mission-1', blockerTaskId: 'task-2', runIds: ['run-2'] },
            reaches: [
              'sendKitmanBug',
              { step: 's', missionId: 'mission-1', blockerTaskId: 'task-2', runIds: ['run-2'] }
            ],
            answer: { feedbackId: 'feedback-1', fixed: false },
            result: { feedbackId: 'feedback-1', fixed: false }
          },
          confirmKitmanBug: {
            request: {
              missionId: 'mission-1',
              blockerTaskId: 'task-2',
              runIds: ['run-2'],
              recommendation: 'Send',
              reason: 'Only a fix unblocks it'
            },
            reaches: [
              'confirmKitmanBug',
              {
                step: 's',
                missionId: 'mission-1',
                blockerTaskId: 'task-2',
                runIds: ['run-2'],
                recommendation: 'Send',
                reason: 'Only a fix unblocks it'
              }
            ],
            answer: { questionId: 'question-1', runId: 'run-1' },
            result: { questionId: 'question-1', runId: 'run-1' }
          },
          blockOnFeedback: {
            request: { missionId: 'mission-1', blockerTaskId: 'task-2', feedbackId: 'feedback-1' },
            reaches: [
              'blockOnFeedback',
              { step: 's', missionId: 'mission-1', blockerTaskId: 'task-2', feedbackId: 'feedback-1' }
            ],
            answer: { feedbackId: 'feedback-1', fixed: true },
            result: { feedbackId: 'feedback-1', fixed: true }
          },
          unparkTasks: {
            request: { missionId: 'mission-1', blockerTaskId: 'task-2' },
            reaches: ['unparkTasks', { missionId: 'mission-1', blockerTaskId: 'task-2' }],
            answer: { unparked: [{ taskId: 'task-1', stateId: 'todo' }], withoutPickup: ['task-3'] },
            result: { unparked: [{ taskId: 'task-1', stateId: 'todo' }], withoutPickup: ['task-3'] }
          },
          releaseBacklog: {
            request: { missionId: 'mission-1' },
            reaches: ['releaseBacklog', { missionId: 'mission-1' }],
            answer: { released: [{ taskId: 'task-1', stateId: 'pickup' }] },
            result: { released: [{ taskId: 'task-1', stateId: 'pickup' }] }
          },
          openQuestion: {
            request: {
              prompt: 'Ship it?',
              options: ['Yes', 'No'],
              recommended: 'Yes',
              recommendationReason: 'Ready',
              to: 'user-2'
            },
            reaches: [
              'openQuestion',
              's',
              {
                prompt: 'Ship it?',
                options: ['Yes', 'No'],
                recommended: 'Yes',
                recommendationReason: 'Ready',
                to: 'user-2'
              }
            ],
            answer: { questionId: 'question-1', runId: 'run-1' },
            result: { questionId: 'question-1', runId: 'run-1' }
          },
          withdraw: {
            request: { name: 'confirm' },
            reaches: ['withdrawQuestionByName', { name: 'confirm' }],
            answer: { name: 'confirm', withdrawn: true },
            result: { name: 'confirm', withdrawn: true }
          },
          withdrawQuestion: {
            request: { questionId: 'question-1' },
            reaches: ['withdrawQuestion', { questionId: 'question-1' }],
            answer: { questionId: 'question-1', withdrawn: true },
            result: { questionId: 'question-1', withdrawn: true }
          },
          startChild: {
            request: {
              loop: 'build',
              input: { taskId: 'task-1' },
              constraints: ['No new dependencies'],
              purpose: 'pm:takeover',
              steer: 'Start from the parser'
            },
            reaches: [
              'admitChild',
              {
                step: 's',
                loop: 'build',
                input: { taskId: 'task-1' },
                deferredName: 'start_child/s',
                constraints: ['No new dependencies'],
                purpose: 'pm:takeover',
                steer: 'Start from the parser'
              }
            ],
            answer: { runId: 'child-1', parentRunId: 'run-1' },
            result: { runId: 'child-1', parentRunId: 'run-1' }
          },
          stopChild: {
            request: { runId: 'child-1', reason: 'Superseded' },
            reaches: ['stopChild', { runId: 'child-1', reason: 'Superseded' }],
            answer: { runId: 'child-1', loop: 'build', step: 'b', status: 'canceled', paused: false },
            result: { runId: 'child-1', loop: 'build', step: 'b', status: 'canceled', paused: false }
          },
          pauseChild: {
            request: { runId: 'child-1', reason: 'Hold' },
            reaches: ['pauseChild', { runId: 'child-1', reason: 'Hold' }],
            answer: { runId: 'child-1', loop: 'build', status: 'running', paused: true },
            result: { runId: 'child-1', loop: 'build', status: 'running', paused: true }
          },
          resumeChild: {
            request: { runId: 'child-1', reason: 'Go on' },
            reaches: ['resumeChild', { runId: 'child-1', reason: 'Go on' }],
            answer: { runId: 'child-1', loop: 'build', status: 'running', paused: false },
            result: { runId: 'child-1', loop: 'build', status: 'running', paused: false }
          },
          childRuns: {
            request: {},
            reaches: ['childRuns'],
            answer: [{ runId: 'child-1', loop: 'build', status: 'completed', paused: false }],
            result: { children: [{ runId: 'child-1', loop: 'build', status: 'completed', paused: false }] }
          },
          startRun: {
            request: {
              loop: 'plan',
              input: { missionId: 'mission-1' },
              byId: true,
              idempotencyKey: 'plan:mission-1',
              steer: 'Plan the parser first'
            },
            reaches: [
              'startRun',
              {
                step: 's',
                loop: 'plan',
                input: { missionId: 'mission-1' },
                idempotencyKey: 'plan:mission-1',
                steer: 'Plan the parser first'
              }
            ],
            answer: { runId: 'run-2', status: 'running', startedByRunId: 'run-1' },
            result: { runId: 'run-2', status: 'running', startedByRunId: 'run-1' }
          },
          runResult: {
            request: { runId: 'run-2' },
            reaches: ['runResult', { runId: 'run-2' }],
            answer: { runId: 'run-2', loop: 'plan', status: 'completed', output: { planned: true } },
            result: { runId: 'run-2', loop: 'plan', status: 'completed', output: { planned: true } }
          },
          runArtifact: {
            request: { runId: 'run-2', kind: 'plan' },
            reaches: ['runArtifact', { runId: 'run-2', kind: 'plan' }],
            answer: { artifact: { artifactId: 'artifact-1', title: 'Plan', text: 'Ship it', data: { tickets: [] } } },
            result: { artifact: { artifactId: 'artifact-1', title: 'Plan', text: 'Ship it', data: { tickets: [] } } }
          },
          openConversation: {
            request: { role: 'pm', agent: 'agent-pm', prompt: 'Shape it', output: { type: 'object' } },
            reaches: [
              'openConversation',
              {
                step: 's',
                deferredName: 'converse/s',
                role: 'pm',
                agent: 'agent-pm',
                prompt: 'Shape it',
                output: { type: 'object' }
              }
            ],
            answer: {},
            result: {}
          },
          askerReply: {
            request: {
              questionId: 'q-1',
              words: 'Here is why.',
              idempotencyKey: 'reply:m-1'
            },
            reaches: [
              'askerReply',
              {
                step: 's',
                questionId: 'q-1',
                reply: { words: 'Here is why.', idempotencyKey: 'reply:m-1' }
              }
            ],
            answer: {
              id: 'm-2',
              questionId: 'q-1',
              author: { kind: 'asker', runId: 'run-1', stepKey: 's' },
              words: 'Here is why.',
              createdAt: '2026-01-01T00:00:00.000Z'
            },
            result: { messageId: 'm-2' }
          },
          askerWriting: {
            request: {
              decision: { ref: 'question', id: 'q-1' },
              state: 'started'
            },
            reaches: ['recordRunAskerWriting', { ref: 'question', id: 'q-1' }, 'started'],
            answer: undefined,
            result: {}
          },
          decisionWriteBackGrounds: {
            request: { decisionId: 'dec-1' },
            reaches: ['decisionWriteBackGrounds', { decisionId: 'dec-1' }],
            answer: {
              decision: {
                id: 'dec-1',
                scopeType: 'mission',
                scopeId: 'mission-1',
                title: 'Use tabs',
                decision: 'Tabs',
                rationale: 'Answered by a person.',
                noPm: false
              },
              tasteMemories: []
            },
            result: {
              decision: {
                id: 'dec-1',
                scopeType: 'mission',
                scopeId: 'mission-1',
                title: 'Use tabs',
                decision: 'Tabs',
                rationale: 'Answered by a person.',
                noPm: false
              },
              tasteMemories: []
            }
          },
          applyDecisionWriteBacks: {
            request: {
              decisionId: 'dec-1',
              items: [{ kind: 'taste_memory_proposed', content: 'Prefer tabs.' }],
              reason: 'Matches choice.'
            },
            reaches: [
              'applyDecisionWriteBacks',
              {
                step: 's',
                decisionId: 'dec-1',
                items: [{ kind: 'taste_memory_proposed', content: 'Prefer tabs.' }],
                reason: 'Matches choice.'
              }
            ],
            answer: [
              {
                kind: 'taste_memory_proposed',
                status: 'applied',
                ids: ['mem-1'],
                at: '2026-12-31T00:00:00.000Z'
              }
            ],
            result: [
              {
                kind: 'taste_memory_proposed',
                status: 'applied',
                ids: ['mem-1'],
                at: '2026-12-31T00:00:00.000Z'
              }
            ]
          }
        } satisfies { readonly [Id in KitmanHostStep['id']]: Case }

        const reached: unknown[][] = []
        let answer: unknown

        const answering =
          (method: string, skipped: number) =>
          (...args: readonly unknown[]) =>
            // SAFETY: each case's answer is what the method it reaches answers.
            Effect.sync(() => (reached.push([method, ...args.slice(skipped)]), answer as never))

        /** Answers every method it is asked for, recording what it was given past the lease. */
        const recorder = () => new Proxy({}, { get: (_target, method: string) => answering(method, 1) })

        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          performHostEffect: answering('performHostEffect', 3),
          readTranscripts: answering('readTranscripts', 3),
          readRunTelemetry: answering('readRunTelemetry', 3),
          selectComparisonTasks: answering('selectComparisonTasks', 3),
          propose: answering('propose', 3),
          readProject: answering('readProject', 3),
          proposeLesson: answering('proposeLesson', 3),
          applyDecisionWriteBacks: answering('applyDecisionWriteBacks', 3),
          draftUpdate: answering('draftUpdate', 3),
          recordMeasure: answering('recordMeasure', 3),
          moveTargetDate: answering('moveTargetDate', 3),
          // SAFETY: test double; each method records what it was given and answers the case's answer.
          programHostEffects: () => Effect.succeed(recorder() as never),
          // SAFETY: test double; its store records what each method was given and answers the case's answer.
          authorizeProgramLease: () => Effect.succeed(recorder() as never),
          // SAFETY: test double; as authorizeProgramLease's store, and a program lease's scope nothing reads.
          runFiles: () => Effect.succeed({ store: recorder() as never, scope: { lease: {} } as never })
        })

        const client = yield* harness.client
        const workLease = { workUnitId: 'work-1', ...lease }

        expect(Object.keys(cases).toSorted()).toEqual(hostSteps.map(step => step.id).toSorted())

        for (const [hostStep, { request, reaches, result, refused, ...given }] of Object.entries<Case>(cases)) {
          reached.length = 0
          answer = given.answer

          const taken = yield* RpcClient.withHeaders(
            client.RunHostStep({ lease: workLease, step: 's', hostStep, request }),
            programHeaders
          ).pipe(
            Effect.map(answered => ({ answered })),
            Effect.catchTag('RunnerRpcError', error => Effect.succeed({ refused: error.code }))
          )

          expect({ hostStep, taken, reached }).toEqual({
            hostStep,
            taken: refused === undefined ? { answered: result } : { refused },
            reached: reaches === undefined ? [] : [reaches]
          })
        }
      }).pipe(Effect.scoped)
  )

  it.effect.each([
    { hostStep: 'claimMissionPm', code: 'not_the_pm', status: 403 },
    { hostStep: 'releaseMissionPm', code: 'not_the_pm', status: 403 },
    { hostStep: 'claimMissionPm', code: 'child_run_settled', status: 409 },
    { hostStep: 'startGate', code: 'gate_start_not_allowed', status: 400 },
    { hostStep: 'startGate', code: 'gate_not_ready', status: 400 },
    { hostStep: 'startGate', code: 'no_pickup_state', status: 400 },
    { hostStep: 'startGate', code: 'not_found', status: 404 },
    { hostStep: 'parkTask', code: 'not_the_pm', status: 403 },
    { hostStep: 'parkTask', code: 'no_backlog_state', status: 400 },
    { hostStep: 'parkTask', code: 'task_closed', status: 400 },
    { hostStep: 'parkTask', code: 'not_found', status: 404 },
    { hostStep: 'diagnosisGrounds', code: 'not_the_pm', status: 403 },
    { hostStep: 'narrowTask', code: 'narrow_criteria_mismatch', status: 400 },
    { hostStep: 'narrowTask', code: 'narrow_takes_all', status: 400 },
    { hostStep: 'narrowTask', code: 'narrow_not_approved', status: 400 },
    { hostStep: 'narrowTask', code: 'narrowed_before', status: 400 },
    { hostStep: 'stopIdleRun', code: 'not_the_pm', status: 403 },
    { hostStep: 'fileKitmanBug', code: 'not_the_pm', status: 403 },
    { hostStep: 'sendKitmanBug', code: 'step_refused', status: 400 },
    { hostStep: 'confirmKitmanBug', code: 'question_addressee_refused', status: 400 },
    { hostStep: 'blockOnFeedback', code: 'not_found', status: 404 },
    { hostStep: 'unparkTasks', code: 'not_the_pm', status: 403 },
    { hostStep: 'releaseBacklog', code: 'not_the_pm', status: 403 },
    { hostStep: 'releaseBacklog', code: 'not_found', status: 404 },
    { hostStep: 'pmAnswer', code: 'pm_turn_not_open', status: 400 },
    { hostStep: 'pmAnswer', code: 'question_not_open', status: 409 },
    { hostStep: 'pmAnswer', code: 'HumanOnly', status: 403 },
    { hostStep: 'handOn', code: 'pm_recommendation_required', status: 400 },
    { hostStep: 'handOn', code: 'pm_turn_not_open', status: 400 },
    { hostStep: 'passTurn', code: 'pm_reason_required', status: 400 },
    { hostStep: 'passTurn', code: 'pm_turn_not_open', status: 400 },
    { hostStep: 'passTurn', code: 'question_not_open', status: 409 },
    { hostStep: 'startRun', code: 'task_run_unsettled', status: 423 },
    { hostStep: 'startChild', code: 'task_run_unsettled', status: 423 },
    { hostStep: 'pageSections', code: 'run_file_not_found', status: 404 },
    { hostStep: 'pageSections', code: 'run_file_unavailable', status: 409 },
    { hostStep: 'pageSections', code: 'run_file_page_too_large', status: 400 },
    { hostStep: 'pageSections', code: 'run_file_page_too_complex', status: 400 },
    { hostStep: 'similar', code: 'invalid_similar_input', status: 400 },
    { hostStep: 'similar', code: 'cursor_expired', status: 409 }
  ] as const)(
    'answers $hostStep refused with $code and $status, which fails the Step rather than replaying it',
    ({ hostStep, code, status }) =>
      Effect.gen(function* () {
        const refusal = new ApplicationError(code, 'refused')

        const store: Pick<
          ProgramRunStoreValue,
          | 'claimMissionPm'
          | 'releaseMissionPm'
          | 'startGate'
          | 'parkTask'
          | 'diagnosisGrounds'
          | 'narrowTask'
          | 'stopIdleRun'
          | 'fileKitmanBug'
          | 'sendKitmanBug'
          | 'confirmKitmanBug'
          | 'blockOnFeedback'
          | 'unparkTasks'
          | 'releaseBacklog'
          | 'pmAnswer'
          | 'handOn'
          | 'passTurn'
          | 'startRun'
          | 'admitChild'
          | 'similar'
        > = {
          claimMissionPm: () => Effect.fail(refusal),
          releaseMissionPm: () => Effect.fail(refusal),
          startGate: () => Effect.fail(refusal),
          parkTask: () => Effect.fail(refusal),
          diagnosisGrounds: () => Effect.fail(refusal),
          narrowTask: () => Effect.fail(refusal),
          stopIdleRun: () => Effect.fail(refusal),
          fileKitmanBug: () => Effect.fail(refusal),
          sendKitmanBug: () => Effect.fail(refusal),
          confirmKitmanBug: () => Effect.fail(refusal),
          blockOnFeedback: () => Effect.fail(refusal),
          unparkTasks: () => Effect.fail(refusal),
          releaseBacklog: () => Effect.fail(refusal),
          pmAnswer: () => Effect.fail(refusal),
          handOn: () => Effect.fail(refusal),
          passTurn: () => Effect.fail(refusal),
          startRun: () => Effect.fail(refusal),
          admitChild: () => Effect.fail(refusal),
          similar: () => Effect.fail(refusal)
        }

        const files: Pick<RunFileStoreValue, 'pageSections'> = { pageSections: () => Effect.fail(refusal) }

        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          // SAFETY: a store double; this call reaches only the methods it gives.
          authorizeProgramLease: () => Effect.succeed(store as ProgramRunStoreValue),
          // SAFETY: a store double; this call reaches only pageSections.
          runFiles: () => Effect.succeed({ store: files, scope: {} } as never)
        })

        const client = yield* harness.client

        const refused = yield* RpcClient.withHeaders(
          Effect.flip(
            client.RunHostStep({
              lease: { workUnitId: 'work-1', ...lease },
              step: 's',
              hostStep,
              request:
                hostStep === 'similar'
                  ? { scope: 'workspace', to: { kind: 'task', id: 'task-1' }, kinds: ['task'] }
                  : {
                      file: { runFile: 'file-1' },
                      loop: 'conductor',
                      input: { changeRequestId: 'cr-1' },
                      missionId: 'mission-1',
                      taskId: 'task-1',
                      childRunId: 'run-2',
                      runId: 'run-2',
                      keep: [],
                      runIds: ['run-2'],
                      suspectedCause: 'It lost its lease',
                      blockerTaskId: 'task-2',
                      feedbackId: 'feedback-1',
                      questionId: 'question-1',
                      answer: 'Yes',
                      kind: hostStep === 'pmAnswer' ? 'routine' : 'irreversible',
                      ...(hostStep === 'pmAnswer'
                        ? { precedent: { mission: { missionId: 'mission-1', part: 'promise' } } }
                        : undefined),
                      recommendation: hostStep === 'confirmKitmanBug' ? 'Send' : 'No',
                      reason: 'It deletes data'
                    }
            })
          ),
          programHeaders
        )

        expect({
          code: refused.code,
          message: refused.message,
          status: refused.status,
          refused: refusedStep(refused)
        }).toEqual({ code, message: 'refused', status, refused: true })
      }).pipe(Effect.scoped)
  )

  it.effect.each([
    { hostStep: 'startRun', code: 'task_branch_busy' },
    { hostStep: 'startRun', code: 'epic_landing' },
    { hostStep: 'startChild', code: 'task_branch_busy' },
    { hostStep: 'startChild', code: 'epic_landing' }
  ] as const)('replays $hostStep refused with $code until the branch is free', ({ hostStep, code }) =>
    Effect.gen(function* () {
      const refusal = new ApplicationError(code, 'refused')

      const store: Pick<ProgramRunStoreValue, 'startRun' | 'admitChild'> = {
        startRun: () => Effect.fail(refusal),
        admitChild: () => Effect.fail(refusal)
      }

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        // SAFETY: a store double; this call reaches only startRun and admitChild.
        authorizeProgramLease: () => Effect.succeed(store as ProgramRunStoreValue)
      })

      const client = yield* harness.client

      const failed = yield* RpcClient.withHeaders(
        Effect.flip(
          client.RunHostStep({
            lease: { workUnitId: 'work-1', ...lease },
            step: 's',
            hostStep,
            request: { loop: 'conductor', input: { changeRequestId: 'cr-1' } }
          })
        ),
        programHeaders
      )

      expect({ code: failed.code, status: failed.status, refused: refusedStep(failed) }).toEqual({
        code,
        status: 500,
        refused: false
      })
    }).pipe(Effect.scoped)
  )

  it.effect.each(['next week', 'Tue, 01 Dec 2026 10:00:00 PST'])(
    'refuses a nextEvents whose until %s Kitman cannot read as a time, before it reads anything',
    until =>
      Effect.gen(function* () {
        const reached: unknown[] = []

        const store: Pick<ProgramRunStoreValue, 'readEvents'> = {
          readEvents: (_lease, read) => Effect.sync(() => (reached.push(read), { events: [], cursor: 0 }))
        }

        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          // SAFETY: a store double; this call reaches only readEvents.
          authorizeProgramLease: () => Effect.succeed(store as ProgramRunStoreValue)
        })

        const client = yield* harness.client

        const refused = yield* RpcClient.withHeaders(
          Effect.flip(
            client.RunHostStep({
              lease: { workUnitId: 'work-1', ...lease },
              step: 's',
              hostStep: 'nextEvents',
              request: { types: ['task.state_changed'], after: 0, until, wait: true }
            })
          ),
          programHeaders
        )

        expect(refused).toMatchObject({ code: 'host_step_request_invalid', status: 400 })
        expect(reached).toEqual([])
      }).pipe(Effect.scoped)
  )

  it.effect('holds a Deploy to its checks through RunHostStep, and answers the older Deploy calls as before', () =>
    Effect.gen(function* () {
      const reached: unknown[] = []

      const store: Pick<ProgramRunStoreValue, 'recordDeploy' | 'deployTarget'> = {
        recordDeploy: (_lease, request) => Effect.sync(() => (reached.push(request), recordedDeploy)),
        deployTarget: (_lease, target) => Effect.sync(() => (reached.push(target), { target, order: [] }))
      }

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        // SAFETY: a store double; these calls reach only recordDeploy and deployTarget.
        authorizeProgramLease: () => Effect.succeed(store as ProgramRunStoreValue)
      })

      const client = yield* harness.client
      const asked = { lease: { workUnitId: 'work-1', ...lease }, step: 's' }
      const deploy = { target: 'production', tag: 'v1.0.0', status: 'deployed' as const }

      const refusals = yield* RpcClient.withHeaders(
        Effect.forEach(
          [
            { hostStep: 'recordDeploy', request: { ...deploy, tag: ' ' } },
            { hostStep: 'recordDeploy', request: { ...deploy, revision: '' } },
            { hostStep: 'recordDeploy', request: { ...deploy, target: 'not a name' } },
            { hostStep: 'deployTarget', request: { target: '' } }
          ],
          step => Effect.flip(client.RunHostStep({ ...asked, ...step }))
        ),
        programHeaders
      )

      expect(refusals).toMatchObject(refusals.map(() => ({ code: 'host_step_request_invalid', status: 400 })))
      expect(reached).toEqual([])

      expect(
        yield* RpcClient.withHeaders(
          Effect.all([
            client.RecordDeploy({ ...asked, ...deploy }),
            client.DeployTarget({ ...asked, target: 'production' })
          ]),
          programHeaders
        )
      ).toEqual([recordedDeploy, { target: 'production', order: [] }])
      expect(reached).toEqual([{ step: 's', ...deploy }, 'production'])
    }).pipe(Effect.scoped)
  )

  it.effect(
    'makes a named branch through branch, and the integration and base branches, as RunHostStep and the older calls name them',
    () =>
      Effect.gen(function* () {
        const calls: unknown[] = []
        const head = { repoBindingId: 'repo-1', branch: 'release/1.0', revision: 'r1', created: true }

        const effects: Pick<ProgramHostEffects, 'branch' | 'integrationBranch'> = {
          branch: (_lease, request) =>
            Effect.sync(() => {
              calls.push(['branch', request])

              return head
            }),
          integrationBranch: (_lease, repoBindingId, base) =>
            Effect.sync(() => {
              calls.push(['integrationBranch', repoBindingId, base])

              return head
            })
        }

        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          // SAFETY: test double; only the branch effects are called.
          programHostEffects: () => Effect.succeed(effects as never)
        })

        const workLease = { workUnitId: 'work-1', ...lease }

        const answers = yield* Effect.flatMap(harness.client, client =>
          RpcClient.withHeaders(
            Effect.all([
              client.Branch({ lease: workLease, branch: 'release/1.0', from: 'main' }),
              client.Branch({ lease: workLease, repoBindingId: 'repo-2' }),
              client.Branch({ lease: workLease, base: true }),
              client.IntegrationBranch({ lease: workLease, repoBindingId: 'repo-2' }),
              client.DeliveryBase({ lease: workLease }),
              ...[
                { hostStep: 'branch', request: { branch: 'release/1.0', from: 'main' } },
                { hostStep: 'integrationBranch', request: { repoBindingId: 'repo-2' } },
                { hostStep: 'integrationBranch', request: { repoBindingId: 'repo-2', base: true } },
                { hostStep: 'deliveryBase', request: {} }
              ].map(({ hostStep, request }) => client.RunHostStep({ lease: workLease, step: 'b', hostStep, request }))
            ]),
            programHeaders
          )
        )

        const { created: _created, ...older } = head

        expect(answers).toEqual([head, head, head, older, older, head, head, head, head])
        expect(calls).toEqual([
          ['branch', { branch: 'release/1.0', from: 'main' }],
          ['integrationBranch', 'repo-2', undefined],
          ['integrationBranch', undefined, true],
          ['integrationBranch', 'repo-2', undefined],
          ['integrationBranch', undefined, true],
          ['branch', { branch: 'release/1.0', from: 'main' }],
          ['integrationBranch', 'repo-2', undefined],
          ['integrationBranch', undefined, true],
          ['integrationBranch', undefined, true]
        ])
      }).pipe(Effect.scoped)
  )

  it.effect('reads a pipeline with `behind` and `forgeChecksRequired` only when the program asks for each', () =>
    Effect.gen(function* () {
      const requests: unknown[] = []

      const read = {
        head: 'h1',
        status: 'success' as const,
        source: 'forge' as const,
        jobs: [],
        behind: true,
        draft: true
      }

      const effects: Pick<ProgramHostEffects, 'pipelineStatus'> = {
        pipelineStatus: (_lease, request) =>
          Effect.sync(() => {
            requests.push(request)

            return read
          })
      }

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        // SAFETY: test double; only pipelineStatus is called.
        programHostEffects: () => Effect.succeed(effects as never)
      })

      const workLease = { workUnitId: 'work-1', ...lease }

      const answers = yield* Effect.flatMap(harness.client, client =>
        RpcClient.withHeaders(
          Effect.all([
            client.PipelineStatus({ lease: workLease, step: 'held', changeRequestId: 'cr-1', behind: true }),
            client.PipelineStatus({
              lease: workLease,
              step: 'forge-checks',
              changeRequestId: 'cr-1',
              forgeChecksRequired: true
            }),
            client.PipelineStatus({ lease: workLease, step: 'pipeline', changeRequestId: 'cr-1' })
          ]),
          programHeaders
        )
      )

      expect(answers).toEqual([read, read, read])
      expect(requests).toEqual([
        { changeRequestId: 'cr-1', behind: true },
        { changeRequestId: 'cr-1', forgeChecksRequired: true },
        { changeRequestId: 'cr-1' }
      ])
    }).pipe(Effect.scoped)
  )

  it.effect(
    'computes releaseShips server-side for command.release and fails closed when prepareReleaseShips fails',
    () =>
      Effect.gen(function* () {
        const revision = 'a'.repeat(40)
        const ships = { branches: ['main'], commits: [revision], complete: true }

        const started: Array<{ readonly releaseShips?: typeof ships }> = []

        const prepared: Array<{
          readonly step: string
          readonly tag: string
          readonly revision: string
          readonly previousTag?: string | null
        }> = []

        let shouldFail = false

        const store = {
          startVerification: (_lease: typeof workLease, launch: { readonly releaseShips?: typeof ships }) =>
            Effect.sync(() => {
              started.push(launch)

              return { verificationId: 'v-1' }
            })
        }

        const effects = {
          prepareReleaseShips: (
            _lease: typeof workLease,
            request: {
              readonly step: string
              readonly tag: string
              readonly revision: string
              readonly previousTag?: string | null
            }
          ) =>
            Effect.suspend(() => {
              prepared.push(request)

              return shouldFail
                ? Effect.fail(
                    new RunnerRpcError({ code: 'forge_unavailable', message: 'forge unreachable', status: 503 })
                  )
                : Effect.succeed(ships)
            })
        }

        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          // SAFETY: test double; only startVerification is called.
          authorizeProgramLease: () => Effect.succeed(store as never),
          // SAFETY: test double; only prepareReleaseShips is called.
          programHostEffects: () => Effect.succeed(effects as never)
        })

        const workLease = { workUnitId: 'work-1', ...lease }

        const callStart = () =>
          Effect.flatMap(harness.client, client =>
            RpcClient.withHeaders(
              client.StartVerification({
                lease: workLease,
                step: 'publish/release',
                deferredName: 'command/publish/release',
                revision,
                command: {
                  run: 'release',
                  release: { tag: 'v1.4.0', revision, previousTag: 'v1.3.2' }
                }
              }),
              programHeaders
            )
          )

        expect(yield* callStart()).toEqual({ verificationId: 'v-1' })
        expect(prepared).toEqual([{ step: 'publish/release', tag: 'v1.4.0', revision, previousTag: 'v1.3.2' }])
        expect(started).toHaveLength(1)
        expect(started[0]?.releaseShips).toEqual(ships)

        shouldFail = true
        const failed = yield* Effect.flip(callStart())

        expect(failed).toMatchObject({ code: 'runner_internal_error', status: 500 })
        expect(started).toHaveLength(1)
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

  it.effect(
    'refuses PutQuestion with KitOutdated for pre-7 bundles, and asks through PutDecisionQuestion for a protocol-7 one',
    () =>
      Effect.gen(function* () {
        expect(servedProtocolVersions).toEqual([1, 2, 4, 5, 6, 7])

        const reached: (readonly [string, unknown])[] = []
        const outdatedCalls: (readonly [unknown, number | undefined])[] = []

        const store: Pick<ProgramRunStoreValue, 'putQuestion' | 'openQuestion' | 'refuseOutdatedQuestion'> = {
          putQuestion: (_lease, question) =>
            Effect.sync(() => reached.push(['putQuestion', question])).pipe(
              // SAFETY: a partial Question; the handlers read its id and Run.
              Effect.as({ id: 'question-1', runId: 'run-1' } as Effect.Success<
                ReturnType<ProgramRunStoreValue['putQuestion']>
              >)
            ),
          openQuestion: (_lease, step, question) =>
            Effect.sync(() => reached.push(['openQuestion', { step, ...question }])).pipe(
              Effect.as({ questionId: 'question-2', runId: 'run-1' })
            ),
          refuseOutdatedQuestion: (lease, protocolVersion) =>
            Effect.sync(() => outdatedCalls.push([lease, protocolVersion])).pipe(
              Effect.andThen(
                Effect.fail(
                  new KitOutdated({
                    kit: '@kitman-sh/software-engineering',
                    builtWith: protocolVersion ?? 0,
                    updateTo: '2.0.0'
                  })
                )
              )
            )
        }

        const client = yield* runnerHarness({ leaseState: 'held', canceled: false }, work, {
          // SAFETY: a store double; the procedures call only these.
          authorizeProgramLease: () => Effect.succeed(store as ProgramRunStoreValue)
        }).client

        const speaking = (protocol: number) => ({ ...programHeaders, 'x-kitman-rpc-protocol': String(protocol) })
        const asking = { lease: { workUnitId: 'work-1', ...lease }, step: 'merge', prompt: 'Merge it?' }

        const old = {
          options: ['Merge it', 'Wait'],
          recommended: 'Merge it',
          recommendationReason: 'The checks pass.',
          deferredName: 'ask/merge'
        }

        const decision = {
          options: [
            { id: 'merge', label: 'Merge it', consequence: 'It lands.' },
            { id: 'wait', label: 'Wait', consequence: 'Nothing lands.' }
          ],
          recommendation: { option: 'merge', why: 'The checks pass.' },
          holds: ['task-1']
        }

        for (const legacyProtocol of [1, 5, 6]) {
          const refused = yield* Effect.flip(
            RpcClient.withHeaders(client.PutQuestion({ ...asking, ...old }), speaking(legacyProtocol))
          )

          expect(refused).toBeInstanceOf(RunnerRpcError)
          expect(refused).toMatchObject({
            code: 'KitOutdated',
            status: 400,
            message: expect.stringContaining('@kitman-sh/software-engineering')
          })
          expect(refused.message).toContain(`protocol ${legacyProtocol}`)
          expect(refused.message).toContain('2.0.0')
        }

        const malformed = yield* Effect.flip(
          RpcClient.withHeaders(client.PutQuestion({ step: 'merge', prompt: 'No lease?' }), speaking(5))
        )

        expect(malformed).toBeInstanceOf(RunnerRpcError)
        expect(malformed).toMatchObject({
          code: 'KitOutdated',
          status: 400
        })

        expect(
          yield* RpcClient.withHeaders(
            client.PutDecisionQuestion({ ...asking, decision, deferredName: 'ask/merge' }),
            speaking(7)
          )
        ).toEqual({ questionId: 'question-1', runId: 'run-1' })
        expect(
          yield* RpcClient.withHeaders(client.PutDecisionQuestion({ ...asking, decision, to: 'ada' }), speaking(7))
        ).toEqual({ questionId: 'question-2', runId: 'run-1' })

        const { lease: _lease, ...question } = asking

        expect(outdatedCalls.map(([, protocol]) => protocol)).toEqual([1, 5, 6])
        expect(reached).toEqual([
          ['putQuestion', { ...question, decision, deferredName: 'ask/merge' }],
          ['openQuestion', { ...question, decision, to: 'ada' }]
        ])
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

      yield* current.call('3', 'Claim', {
        runnerReplicaId: 'replica-1',
        capacitySlot: 'slot-1',
        pool: 'io',
        idempotencyKey: 'k'
      })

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
        authorized(
          client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
        )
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
          authorized(
            client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
          )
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
          pool: 'io',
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
        Context.add(AgentSessionCacheTtlMs, 0),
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
        pool: 'io',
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
        authorized(
          client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
        )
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
          authorized(
            client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
          )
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

  it.effect("admits a child named by id through the store's checks, and lists what a Task's Team may call", () =>
    Effect.gen(function* () {
      const admitted: unknown[] = []
      const listed: unknown[] = []

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        authorizeProgramLease: () => {
          const store: Pick<ProgramRunStoreValue, 'admitChild' | 'callableLoops'> = {
            admitChild: (_, child) =>
              Effect.sync(() => admitted.push(child)).pipe(Effect.as({ runId: 'child-1', parentRunId: 'run-1' })),
            callableLoops: (_, request) => Effect.sync(() => listed.push(request)).pipe(Effect.as([]))
          }

          // SAFETY: a store double; these calls reach only admitChild and callableLoops.
          return Effect.succeed(store as ProgramRunStoreValue)
        }
      })

      const { capabilityHandlers, authentication } = yield* harness.server

      const client = yield* RpcTest.makeClient(RunnerCapabilityRpcs).pipe(
        Effect.provide(Layer.merge(capabilityHandlers, authentication))
      )

      const child = {
        lease: { workUnitId: 'work-1', ...lease },
        step: 'run',
        loop: 'build',
        input: { taskId: 'task-1' },
        deferredName: 'call/run'
      }

      yield* RpcClient.withHeaders(client.AdmitChildById(child), programHeaders)
      yield* RpcClient.withHeaders(client.AdmitChild(child), programHeaders)
      yield* RpcClient.withHeaders(
        client.CallableLoops({ lease: child.lease, step: 'catalog', taskId: 'task-1' }),
        programHeaders
      )

      expect(admitted).toEqual([
        expect.objectContaining({ loop: 'build', byId: true }),
        expect.not.objectContaining({ byId: expect.anything() })
      ])
      expect(listed).toEqual([{ taskId: 'task-1' }])
    }).pipe(Effect.scoped)
  )

  it.effect('keeps the code, message and status of a deliberate refusal', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        claimWorkUnit: () => Effect.fail(new ApplicationError('stale_lease', 'The lease moved on'))
      })

      const client = yield* harness.client

      const failed = yield* Effect.flip(
        authorized(
          client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
        )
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
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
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

        yield* authorized(
          client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
        )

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
          LeaseRevoked.make({ workUnitId: 'work-1', leaseId: 'lease-1' })
        ])
      }).pipe(Effect.scoped)
  )

  it.effect('names the lost lease, and keeps watching the newer one the replica claimed while that was read', () =>
    Effect.gen(function* () {
      const leases = ['lease-1', 'lease-2']
      const reading = yield* Deferred.make<void>()
      const read = yield* Deferred.make<void>()

      const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
        claimWorkUnit: () =>
          Effect.sync(() => ({ workUnit: { ...work, lease: { ...work.lease, leaseId: leases.shift() ?? '' } } })),
        workUnitLeaseState: (_actor, _runnerId, { leaseId }) =>
          leaseId === 'lease-1'
            ? Effect.andThen(Deferred.succeed(reading, undefined), Effect.as(Deferred.await(read), 'revoked' as const))
            : Effect.succeed('revoked' as const)
      })

      const client = yield* harness.client

      const claim = authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
      )

      yield* claim

      const signals = yield* authorized(
        Stream.runCollect(Stream.take(client.Signals({ runnerReplicaId: 'replica-1' }), 3))
      ).pipe(Effect.forkChild)

      const changed = harness.push({ workspaceId: 'ws-1', workUnitId: 'work-1', claimable: false })

      yield* Effect.yieldNow
      const first = yield* Effect.forkChild(changed)
      yield* Deferred.await(reading)
      yield* claim
      yield* Deferred.succeed(read, undefined)
      yield* Fiber.join(first)
      yield* changed

      expect(yield* Fiber.join(signals)).toEqual([
        WorkAvailable.make({}),
        LeaseRevoked.make({ workUnitId: 'work-1', leaseId: 'lease-1' }),
        LeaseRevoked.make({ workUnitId: 'work-1', leaseId: 'lease-2' })
      ])
    }).pipe(Effect.scoped)
  )

  it.effect('wakes an idle slot when a Run settles, since its leases stop counting against the replica', () =>
    Effect.gen(function* () {
      const harness = runnerHarness({ leaseState: 'held', canceled: false })
      const client = yield* harness.client

      yield* authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
      )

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

      yield* authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
      )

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
        Canceled.make({ workUnitId: 'work-1', leaseId: 'lease-1' }),
        WorkAvailable.make({}),
        Settled.make({ workUnitId: 'work-1', leaseId: 'lease-1' })
      ])
    }).pipe(Effect.scoped)
  )

  it.effect('pushes a SessionUpdate to the replica holding the work without waking it to claim', () =>
    Effect.gen(function* () {
      // SAFETY: a partial WorkUnit; the Signals handler reads its kind to push SessionUpdates.
      const agentWork = { ...work, kind: 'agent_step' } as WorkUnit
      const harness = runnerHarness({ leaseState: 'held', canceled: false }, agentWork)
      const client = yield* harness.client

      yield* authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
      )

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

  it.effect('names the held work a change of network hosts applies to, only to a replica that reads it', () =>
    Effect.gen(function* () {
      const asked: unknown[] = []

      // The connection claimed nothing itself, as one made after a drop has not.
      const heardAs = (replica: { readonly networkHosts?: true }) =>
        Effect.gen(function* () {
          const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
            heldUnderNetworkHosts: (runnerId, runnerReplicaId, { teamId }) =>
              Effect.sync(() => {
                asked.push([runnerId, runnerReplicaId, teamId])

                return ['work-1', 'work-2']
              })
          })

          const client = yield* harness.client

          const signals = yield* authorized(
            Stream.runCollect(
              Stream.takeUntil(
                client.Signals({ runnerReplicaId: 'replica-1', ...replica }),
                Predicate.isTagged('RunSettled')
              )
            )
          ).pipe(Effect.forkChild)

          yield* Effect.repeat(Effect.yieldNow, { times: 20 })
          yield* harness.push({
            workspaceId: 'ws-1',
            teamId: 'team-1',
            networkHostsChange: 'change-1',
            claimable: false
          })
          yield* harness.push({ workspaceId: 'ws-1', runId: 'run-9', runSettled: true })

          return yield* Fiber.join(signals)
        })

      expect(yield* heardAs({ networkHosts: true })).toEqual([
        WorkAvailable.make({}),
        NetworkHostsChanged.make({ workUnitId: 'work-1' }),
        NetworkHostsChanged.make({ workUnitId: 'work-2' }),
        RunSettled.make({ runId: 'run-9' })
      ])
      expect(yield* heardAs({})).toEqual([WorkAvailable.make({}), RunSettled.make({ runId: 'run-9' })])
      expect(asked).toEqual([['runner-1', 'replica-1', 'team-1']])
    }).pipe(Effect.scoped)
  )

  it.effect('stops signalling for work the replica completed', () =>
    Effect.gen(function* () {
      const state: LeaseScript = { leaseState: 'revoked', canceled: false }
      const harness = runnerHarness(state)
      const client = yield* harness.client

      yield* authorized(
        client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
      )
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
    const firstSignals = (runner: ProjectedRunner) =>
      Effect.gen(function* () {
        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          get: () => Effect.succeed(runner)
        })

        const client = yield* harness.client
        yield* authorized(
          client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
        )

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
        yield* authorized(
          client.Claim({ runnerReplicaId: 'replica-1', capacitySlot: 'slot-1', pool: 'io', idempotencyKey: 'k' })
        )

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

  describe('waking a replica after a missed claim', () => {
    const claimInput = (slot: string) => ({
      runnerReplicaId: 'replica-1',
      capacitySlot: slot,
      pool: 'io' as const,
      idempotencyKey: slot
    })

    const miss = Effect.flatMap(ClaimMissed, notify => Effect.sync(() => notify?.()))

    const watchSignals = (client: Effect.Success<ReturnType<typeof runnerHarness>['client']>, scope?: Scope.Scope) =>
      Effect.gen(function* () {
        const heard: (typeof WorkAvailable.Type)[] = []
        const seen = yield* Queue.unbounded<typeof WorkAvailable.Type>()

        const stream = authorized(
          client.Signals({ runnerReplicaId: 'replica-1' }).pipe(
            Stream.filter(Predicate.isTagged('WorkAvailable')),
            Stream.runForEach(signal =>
              Effect.andThen(
                Effect.sync(() => void heard.push(signal)),
                Queue.offer(seen, signal)
              )
            )
          )
        )

        yield* scope === undefined ? Effect.forkScoped(stream) : Effect.forkIn(stream, scope)

        yield* Queue.take(seen)

        return { heard, next: Queue.take(seen) }
      })

    it.effect('asks once more shortly after a missed claim, without spinning, and resets on a real signal', () =>
      Effect.gen(function* () {
        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          claimWorkUnit: () => Effect.as(miss, {})
        })

        const client = yield* harness.client
        const { heard, next } = yield* watchSignals(client)

        yield* authorized(client.Claim(claimInput('slot-1')))
        yield* TestClock.adjust('999 millis')
        expect(heard).toHaveLength(1)

        yield* TestClock.adjust('1 millis')
        expect(yield* next).toEqual(WorkAvailable.make({}))
        expect(heard).toEqual([WorkAvailable.make({}), WorkAvailable.make({})])

        // A second miss without a fresh signal or granted claim does not spin.
        yield* authorized(client.Claim(claimInput('slot-2')))
        yield* TestClock.adjust('5 seconds')
        expect(heard).toHaveLength(2)

        yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'work-2' })
        yield* next
        expect(heard).toHaveLength(3)

        yield* authorized(client.Claim(claimInput('slot-3')))
        yield* TestClock.adjust(ClaimMissedRecheck)
        yield* next
        expect(heard).toHaveLength(4)
      }).pipe(Effect.scoped)
    )

    it.effect('coalesces concurrent missed claims into one wake and keeps it when another slot claims work', () =>
      Effect.gen(function* () {
        let grants = false

        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          claimWorkUnit: () => (grants ? Effect.succeed({ workUnit: work }) : Effect.as(miss, {}))
        })

        const client = yield* harness.client
        const { heard, next } = yield* watchSignals(client)

        yield* authorized(client.Claim(claimInput('slot-1')))
        yield* authorized(client.Claim(claimInput('slot-2')))
        grants = true
        yield* authorized(client.Claim(claimInput('slot-3')))

        yield* TestClock.adjust(ClaimMissedRecheck)
        yield* next
        expect(heard).toHaveLength(2)
      }).pipe(Effect.scoped)
    )

    it.effect('does not wake again when the claim reports replicaFull or heldBack', () =>
      Effect.gen(function* () {
        let answer: WorkUnitClaimResult = { replicaFull: true }

        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          claimWorkUnit: () => Effect.as(miss, answer)
        })

        const client = yield* harness.client
        const { heard } = yield* watchSignals(client)

        yield* authorized(client.Claim(claimInput('slot-1')))
        yield* TestClock.adjust('5 seconds')
        expect(heard).toHaveLength(1)

        answer = { heldBack: { workUnitId: 'work-1', runId: 'run-1', neededMemoryMib: 1024, freeMemoryMib: 512 } }
        yield* authorized(client.Claim(claimInput('slot-2')))
        yield* TestClock.adjust('5 seconds')
        expect(heard).toHaveLength(1)
      }).pipe(Effect.scoped)
    )

    it.effect('cancels an already-pending missed-claim wake when a later claim reports replicaFull or heldBack', () =>
      Effect.gen(function* () {
        let mode: 'miss' | 'replicaFull' | 'heldBack' = 'miss'

        const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
          claimWorkUnit: () => {
            if (mode === 'miss') return Effect.as(miss, {})

            if (mode === 'replicaFull') return Effect.succeed({ replicaFull: true })

            return Effect.succeed({
              heldBack: { workUnitId: 'work-1', runId: 'run-1', neededMemoryMib: 1024, freeMemoryMib: 512 }
            })
          }
        })

        const client = yield* harness.client
        const { heard, next } = yield* watchSignals(client)

        // Arm a pending wake from a missed claim.
        yield* authorized(client.Claim(claimInput('slot-1')))
        yield* TestClock.adjust('500 millis')
        expect(heard).toHaveLength(1)

        // replicaFull must cancel the pending wake.
        mode = 'replicaFull'
        yield* authorized(client.Claim(claimInput('slot-2')))
        yield* TestClock.adjust('5 seconds')
        expect(heard).toHaveLength(1)

        // Reset via a real signal, arm again, and verify heldBack cancels it too.
        yield* harness.push({ workspaceId: 'ws-1', workUnitId: 'work-2' })
        yield* next
        expect(heard).toHaveLength(2)

        mode = 'miss'
        yield* authorized(client.Claim(claimInput('slot-3')))
        yield* TestClock.adjust('500 millis')
        expect(heard).toHaveLength(2)

        mode = 'heldBack'
        yield* authorized(client.Claim(claimInput('slot-4')))
        yield* TestClock.adjust('5 seconds')
        expect(heard).toHaveLength(2)
      }).pipe(Effect.scoped)
    )

    it.effect(
      'keeps a pending wake when an older signal stream disconnects while another remains connected, and cancels it when the last disconnects',
      () =>
        Effect.gen(function* () {
          const handlers = new Set<(notification: WorkSignalFanoutNotification) => Effect.Effect<void, Error>>()

          const harness = runnerHarness({ leaseState: 'held', canceled: false }, work, {
            claimWorkUnit: () => Effect.as(miss, {}),
            subscribeWorkSignals: (_actor, _runnerId, handler) =>
              Effect.sync(() => {
                handlers.add(handler)

                return { dispose: () => Effect.sync(() => void handlers.delete(handler)) }
              })
          })

          const pushAll = (notification: WorkSignalFanoutNotification) =>
            Effect.forEach([...handlers], handler => handler(notification), { discard: true }).pipe(Effect.orDie)

          const client = yield* harness.client
          const scope1 = yield* Scope.make()
          const scope2 = yield* Scope.make()
          const target1 = yield* watchSignals(client, scope1)
          const target2 = yield* watchSignals(client, scope2)

          // Both connections are active; arm a pending wake from a missed claim.
          yield* authorized(client.Claim(claimInput('slot-1')))
          yield* TestClock.adjust('500 millis')
          expect(target1.heard).toHaveLength(1)
          expect(target2.heard).toHaveLength(1)

          // Disconnect older target T1; T2 must still receive the pending wake.
          yield* Scope.close(scope1, Exit.void)
          yield* TestClock.adjust('500 millis')
          expect(yield* target2.next).toEqual(WorkAvailable.make({}))
          expect(target1.heard).toHaveLength(1)
          expect(target2.heard).toHaveLength(2)

          // Real signal resets rechecked; arm again, then disconnect last target T2.
          yield* pushAll({ workspaceId: 'ws-1', workUnitId: 'work-2' })
          yield* target2.next
          expect(target2.heard).toHaveLength(3)

          yield* authorized(client.Claim(claimInput('slot-2')))
          yield* TestClock.adjust('500 millis')
          yield* Scope.close(scope2, Exit.void)
          yield* TestClock.adjust('5 seconds')
          expect(target2.heard).toHaveLength(3)

          // Reconnecting afterwards works cleanly and can schedule a new wake.
          const scope3 = yield* Scope.make()
          const target3 = yield* watchSignals(client, scope3)
          yield* authorized(client.Claim(claimInput('slot-3')))
          yield* TestClock.adjust(ClaimMissedRecheck)
          expect(yield* target3.next).toEqual(WorkAvailable.make({}))
          expect(target3.heard).toHaveLength(2)
          yield* Scope.close(scope3, Exit.void)
        }).pipe(Effect.scoped)
    )
  })
})

describe('A claim in the log', () => {
  const claimant = { runnerId: 'runner-1', runnerReplicaId: 'replica-1', capacitySlot: 'slot-1' }

  const capture = () => {
    const logged: unknown[] = []

    return { logged, layer: Logger.layer([Logger.make<unknown, void>(({ message }) => void logged.push(message))]) }
  }

  it.effect('shows while it is still open, and when the Runner gives it up', () => {
    const { logged, layer } = capture()

    return Effect.gen(function* () {
      const claim = yield* Effect.forkChild(loggedClaim('runner-1', claimant)(Effect.never))
      yield* TestClock.adjust('10 seconds')

      expect(logged).toEqual([['runner_claim_open', { ...claimant, waitedMs: 10_000 }]])

      yield* TestClock.adjust('5 seconds')
      yield* Fiber.interrupt(claim)

      expect(logged.slice(1)).toEqual([['runner_claim_ended', { ...claimant, outcome: 'interrupted', tookMs: 15_000 }]])
    }).pipe(Effect.provide(layer))
  })

  it.effect('says why it failed, and only once when it is quick', () => {
    const { logged, layer } = capture()

    return Effect.gen(function* () {
      const refused = new RunnerRpcError({ code: 'refused', message: 'The replica is draining', status: 409 })
      yield* Effect.exit(loggedClaim('runner-1', claimant)(Effect.fail(refused)))
      yield* TestClock.adjust('1 minute')

      expect(logged).toEqual([
        [
          'runner_claim_ended',
          { ...claimant, outcome: 'failed', error: expect.stringContaining('The replica is draining'), tookMs: 0 }
        ]
      ])
    }).pipe(Effect.provide(layer))
  })
})
