import {
  programCredentialWorkUnitId,
  questionAdvice,
  runnerUpdate,
  type WorkUnit,
  type WorkUnitClaimInput,
  type WorkUnitClaimResult,
  type WorkUnitLeaseInput
} from '@kitman/core'
import { checkpointSessionFile } from '@kitman/core/run-file'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  Canceled,
  LeaseRevoked,
  NetworkHostsChanged,
  RunSettled,
  SessionUpdated,
  RunnerAuthentication,
  RunnerCapabilityRpcs,
  RunnerHeaders,
  RunnerJournalRpcs,
  RunnerReplicaRpcs,
  RunnerRpcError,
  RunnerRpcs,
  RunnerRunFileRpcs,
  Settled,
  Steer,
  UpdateAvailable,
  WorkAvailable,
  type ProgramLease,
  type RunnerSignal
} from '@kitman/live/rpc/runner'
import { servedProtocolVersions, type ProgramRunStoreValue } from '@kitman/application'
import { hostSteps, serveHostSteps } from '@kitman-sh/sdk/program'
import { currentDate, parseDate, toDate } from '@kitman/core/time'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Queue from 'effect/Queue'
import * as Schema from 'effect/Schema'
import type * as Scope from 'effect/Scope'
import * as Stream from 'effect/Stream'
import * as Headers from 'effect/http/Headers'
import { RpcServer } from 'effect/rpc'
import type { ActorContext } from '../auth/actor-context'
import { AgentBindings } from '../auth/agent-actor'
import { finishesHeldWork, outdatedClientProtocol } from '../auth/client-protocol'
import type { BetterAuthService } from '../auth/auth'
import { databaseFailureKind } from '../database-failure'
import { errorStatus, isDeliberate } from '../error-status'
import { loggedFailure } from '../logged-failure'
import { CurrentWork } from '../main-thread-watch'
import { invalidateAgentSessionCache, resolveActor } from '../plugins/actor'
import { isRefused, presigned, runFileRecord, uploadRecord } from '../services/run-file-records'
import { ClaimMissed, RunnerService, type ProgramCaller } from '../services/runner.service'
import type { WorkSignalFanoutNotification } from '../services/live-event-fanout.service'
import { askedBy, branchHeld, hostStepHandlersFor, unnamed, type StepCaller } from './host-step-handlers'
import { createRpcWebSocketHandlers } from './rpc-websocket'

type HeldWorkUnit = {
  readonly workUnitId: string
  readonly kind: WorkUnit['kind']
  readonly runId: string
  readonly lease: WorkUnitLeaseInput
  /** Steers already pushed to the replica. */
  readonly steered: Set<string>
}

type RunnerCaller = {
  readonly actor: ActorContext
  readonly runnerId: string
  /** Work Units this connection claimed and has not completed or released. */
  readonly held: Map<string, HeldWorkUnit>
  /** Why it may claim no more work: it speaks an outdated protocol, and may only finish what it holds. */
  readonly claimRefusal?: RunnerRpcError
}

/** A claim still open after this is logged, since one that hangs may never end. */
const SlowClaim = Duration.seconds(10)

/** How long to wait before waking a replica once more after offered work could not be claimed. */
export const ClaimMissedRecheck = Duration.seconds(1)

type ReplicaSignalTarget = {
  readonly offer: (signal: RunnerSignal) => Effect.Effect<void>
}

type ReplicaMissedClaimState = {
  readonly targets: Set<ReplicaSignalTarget>
  timer: Fiber.Fiber<void, never> | undefined
  rechecked: boolean
  epoch: number
}

const claimOutcome = (exit: Exit.Exit<WorkUnitClaimResult, RunnerRpcError>) => {
  if (Exit.isFailure(exit))
    return Cause.hasInterruptsOnly(exit.cause)
      ? { outcome: 'interrupted' as const }
      : { outcome: 'failed' as const, error: loggedFailure(exit.cause) }
  const { workUnit, replicaFull } = exit.value

  if (workUnit !== undefined) return { outcome: 'granted' as const, kind: workUnit.kind, workUnitId: workUnit.id }

  return { outcome: replicaFull === true ? ('replica_full' as const) : ('empty' as const) }
}

/** Logs how each claim ended and after how long, so a Runner that stops claiming shows why. */
export const loggedClaim =
  (runnerId: string, input: Pick<WorkUnitClaimInput, 'runnerReplicaId' | 'capacitySlot'>) =>
  <R>(claim: Effect.Effect<WorkUnitClaimResult, RunnerRpcError, R>) =>
    Effect.gen(function* () {
      const startedAt = yield* Clock.currentTimeMillis
      const claimant = { runnerId, runnerReplicaId: input.runnerReplicaId, capacitySlot: input.capacitySlot }

      const stillOpen = Effect.andThen(
        Effect.sleep(SlowClaim),
        Effect.logWarning('runner_claim_open', { ...claimant, waitedMs: Duration.toMillis(SlowClaim) })
      )

      return yield* Effect.scoped(Effect.andThen(Effect.forkScoped(stillOpen), claim)).pipe(
        Effect.onExit(exit =>
          Effect.flatMap(Clock.currentTimeMillis, now =>
            Effect.logInfo('runner_claim_ended', { ...claimant, ...claimOutcome(exit), tookMs: now - startedAt })
          )
        )
      )
    })

/** A program process the Runner spawned; it calls only program procedures, for its own lease. */
type ProgramProcess = { readonly runnerId: string; readonly programCredential: string }

const internalFailure = () =>
  new RunnerRpcError({ code: 'runner_internal_error', message: 'Kitman failed this Runner call', status: 500 })

const databaseUnavailable = () =>
  new RunnerRpcError({ code: 'runner_database_unavailable', message: 'Kitman cannot use its database', status: 503 })

const entryRefused = () =>
  new RunnerRpcError({ code: 'runner_entry_refused', message: 'Kitman cannot store this entry', status: 422 })

/** The reply to a failure Kitman did not mean to give: its text is for the API's log, and can hold SQL and stored data. */
const maskedReply = <Failure>(failure: Failure, onRefusedData: () => RunnerRpcError) => {
  const kind = databaseFailureKind(failure)

  if (kind === 'unavailable') return databaseUnavailable()

  return kind === 'refused_data' ? onRefusedData() : internalFailure()
}

const deliberateReply = <Failure>(failure: Failure) =>
  new RunnerRpcError({
    code:
      failure instanceof Error && 'code' in failure && RuntimeType.isString(failure.code)
        ? failure.code
        : 'runner_call_failed',
    message: failure instanceof Error ? failure.message : 'Runner call failed',
    status: errorStatus(failure)
  })

/**
 * Fails with the reply a Runner may read, leaving the whole of an unexpected failure in the API's log. Only a call that
 * stores what the Runner sent can blame that data, so `onRefusedData` is its own.
 */
const call = <A, E, R>(effect: Effect.Effect<A, E, R>, onRefusedData: () => RunnerRpcError = internalFailure) =>
  effect.pipe(
    Effect.catch(failure => {
      const reply = Effect.fail(isDeliberate(failure) ? deliberateReply(failure) : maskedReply(failure, onRefusedData))

      return errorStatus(failure) === 500
        ? Effect.andThen(Effect.logError('runner_rpc_failed', loggedFailure(failure)), reply)
        : reply
    })
  )

const refused = (message: string, status: number) =>
  new RunnerRpcError({ code: status === 401 ? 'unauthorized' : 'runner_call_refused', message, status })

const unsupportedProtocol = (protocol: string | undefined) =>
  protocol !== undefined && servedProtocolVersions.map(String).includes(protocol)
    ? undefined
    : new RunnerRpcError({
        code: 'protocol_unsupported',
        message: `The connection speaks ${protocol === undefined ? 'no Runner RPC protocol' : `Runner RPC protocol ${protocol}`}, and this Kitman serves ${servedProtocolVersions.join(', ')}`,
        status: 400
      })

/**
 * A program speaks its bundle's protocol, any served one. The Runner itself speaks the current client protocol, or one
 * of HeldWorkProtocols to finish the work it holds.
 */
const protocolRefusal = (headers: Headers.Headers) =>
  Effect.gen(function* () {
    const protocol = headers[RunnerHeaders.protocolVersion]
    const bearer = headers.authorization?.replace(/^Bearer /, '')

    if (bearer !== undefined && programCredentialWorkUnitId(bearer) !== undefined) return unsupportedProtocol(protocol)
    const outdated = outdatedClientProtocol(protocol)

    return outdated === undefined || (yield* finishesHeldWork(protocol)) ? undefined : new RunnerRpcError(outdated)
  })

const RefusedCall = Schema.TaggedStruct('Exit', {
  requestId: Schema.Union([Schema.String, Schema.Finite]),
  exit: Schema.Exit(Schema.Never, RunnerRpcError, Schema.Defect())
})

const required = <A>(method: A | undefined) =>
  method === undefined ? Effect.fail(refused('Runner control is not available', 503)) : Effect.succeed(method)

const DefaultRunnerStillHeldCacheTtlMs = 15_000

/** How long a verified Runner identity check is cached per `(clientId, runnerId)` connection; tests may set 0. */
export const RunnerStillHeldCacheTtlMs = Context.Reference<number>('RunnerStillHeldCacheTtlMs', {
  defaultValue: () => DefaultRunnerStillHeldCacheTtlMs
})

/** The Runner RPC groups' handlers and authentication. */
export const runnerRpcLayer = Effect.gen(function* () {
  const layerScope = yield* Effect.scope
  const services = yield* Effect.context<AgentBindings | BetterAuthService | RunnerService>()
  const runners = yield* RunnerService
  const bindings = yield* AgentBindings
  const callers = new Map<number, Effect.Effect<RunnerCaller | ProgramProcess, RunnerRpcError>>()
  const heldVerifiedUntil = new Map<string, number>()
  const missedClaimReplicas = new Map<string, ReplicaMissedClaimState>()

  const replicaKey = (runnerId: string, runnerReplicaId: string) => `${runnerId}\0${runnerReplicaId}`

  const resetMissedClaim = (runnerId: string, runnerReplicaId: string) =>
    Effect.suspend(() => {
      const state = missedClaimReplicas.get(replicaKey(runnerId, runnerReplicaId))

      if (state === undefined) return Effect.void
      state.epoch += 1
      state.rechecked = false
      const timer = state.timer
      state.timer = undefined

      return timer === undefined ? Effect.void : Fiber.interrupt(timer)
    })

  const scheduleMissedClaim = (runnerId: string, runnerReplicaId: string) =>
    Effect.gen(function* () {
      const state = missedClaimReplicas.get(replicaKey(runnerId, runnerReplicaId))

      if (state === undefined || state.timer !== undefined || state.rechecked || state.targets.size === 0) return

      const epoch = state.epoch

      const timer: Fiber.Fiber<void, never> = yield* Effect.sleep(ClaimMissedRecheck).pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (state.timer !== timer || state.epoch !== epoch || state.targets.size === 0) return Effect.void
            state.timer = undefined
            state.rechecked = true

            return Effect.forEach([...state.targets], active => active.offer(WorkAvailable.make({})), {
              discard: true
            })
          })
        ),
        Effect.forkIn(layerScope)
      )

      if (state.epoch === epoch && state.timer === undefined && !state.rechecked && state.targets.size > 0) {
        state.timer = timer
      } else {
        yield* Fiber.interrupt(timer)
      }
    })

  const heldCacheKey = (clientId: number, runnerId: string) => `${clientId}:${runnerId}`

  const clearHeldCacheForClient = (clientId: number) => {
    const prefix = `${clientId}:`

    for (const key of heldVerifiedUntil.keys()) {
      if (key.startsWith(prefix)) heldVerifiedUntil.delete(key)
    }
  }

  const authenticate = (headers: Headers.Headers) =>
    Effect.gen(function* () {
      const refusal = yield* protocolRefusal(headers)

      if (refusal !== undefined) return yield* refusal

      const runnerId = headers[RunnerHeaders.runnerId]

      if (runnerId === undefined) return yield* refused('The Runner id header is required', 400)
      const bearer = headers.authorization?.replace(/^Bearer /, '')

      if (bearer !== undefined && programCredentialWorkUnitId(bearer) !== undefined)
        return { runnerId, programCredential: bearer } satisfies ProgramProcess

      const actor = yield* call(resolveActor(new globalThis.Headers({ ...headers })))

      if (actor === null) return yield* refused('Runner authentication failed', 401)
      const outdated = outdatedClientProtocol(headers[RunnerHeaders.protocolVersion])

      if (outdated !== undefined && runners.clientProtocolOutdated !== undefined)
        yield* Effect.ignore(runners.clientProtocolOutdated(runnerId, headers[RunnerHeaders.protocolVersion]))

      return {
        actor,
        runnerId,
        held: new Map<string, HeldWorkUnit>(),
        ...(outdated === undefined ? undefined : { claimRefusal: new RunnerRpcError(outdated) })
      } satisfies RunnerCaller
    }).pipe(Effect.provideContext(services))

  const authenticated = (clientId: number) =>
    Effect.suspend(() => callers.get(clientId) ?? Effect.fail(refused('Runner authentication required', 401)))

  /** Refuses a Runner its identity no longer holds; the connection's next call signs in again. */
  const stillHeld = (clientId: number, runner: RunnerCaller) =>
    Effect.gen(function* () {
      const ttlMs = yield* RunnerStillHeldCacheTtlMs
      const cacheKey = heldCacheKey(clientId, runner.runnerId)

      if (ttlMs > 0) {
        const now = yield* Clock.currentTimeMillis
        const validUntil = heldVerifiedUntil.get(cacheKey)

        if (validUntil !== undefined && validUntil > now) return runner
      }

      const held =
        runner.actor.actorType === 'agent' && (yield* call(bindings.holdsRunner(runner.actor.agentId, runner.runnerId)))

      if (held) {
        if (ttlMs > 0) heldVerifiedUntil.set(cacheKey, (yield* Clock.currentTimeMillis) + ttlMs)

        return runner
      }

      heldVerifiedUntil.delete(cacheKey)
      callers.delete(clientId)

      if (runner.actor.actorType === 'agent') invalidateAgentSessionCache(runner.actor.agentId)

      return yield* new RunnerRpcError({
        code: 'runner_identity_revoked',
        message: "The Runner's identity was revoked",
        status: 401
      })
    })

  /** The Runner itself, its identity re-checked; a program credential reaches no Runner-only procedure. */
  const caller = (clientId: number) =>
    Effect.filterOrFail(
      authenticated(clientId),
      (authenticatedCaller): authenticatedCaller is RunnerCaller => 'actor' in authenticatedCaller,
      () => refused('A program credential calls only program procedures', 403)
    ).pipe(Effect.flatMap(runner => stillHeld(clientId, runner)))

  /** The Runner, its identity re-checked, or a program process for its own lease. */
  const programCaller = (clientId: number) =>
    Effect.flatMap(
      authenticated(clientId),
      (authenticatedCaller): Effect.Effect<{ runnerId: string; as: ProgramCaller }, RunnerRpcError> =>
        'actor' in authenticatedCaller
          ? Effect.map(stillHeld(clientId, authenticatedCaller), runner => ({
              runnerId: runner.runnerId,
              as: { actor: runner.actor }
            }))
          : Effect.succeed({
              runnerId: authenticatedCaller.runnerId,
              as: { programCredential: authenticatedCaller.programCredential }
            })
    )

  const authentication = Layer.succeed(RunnerAuthentication)(
    RunnerAuthentication.of((effect, { client, headers, rpc }) =>
      Effect.gen(function* () {
        if (!callers.has(client.id)) callers.set(client.id, yield* Effect.cached(authenticate(headers)))

        yield* authenticated(client.id).pipe(
          Effect.tapCause(cause =>
            Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.sync(() => callers.delete(client.id))
          )
        )

        return yield* effect
      }).pipe(
        // Every handler passes here, and sent as a Defect a defect would carry its text and this server's stack to the
        // Runner. It reaches the Runner as a retryable failure.
        Effect.catchDefect(defect =>
          Effect.andThen(
            Effect.logError('runner_rpc_defect', loggedFailure(defect)),
            Effect.fail(maskedReply(defect, internalFailure))
          )
        ),
        Effect.provideService(CurrentWork, `Runner RPC ${rpc._tag}`)
      )
    )
  )

  const signals = (
    clientId: number,
    runner: RunnerCaller,
    { runnerReplicaId, networkHosts }: { readonly runnerReplicaId: string; readonly networkHosts?: true }
  ) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscribe = yield* required(runners.subscribeWorkSignals)
        const leaseState = yield* required(runners.workUnitLeaseState)
        const queue = yield* Queue.sliding<RunnerSignal>(256)

        const offer = (signal: RunnerSignal) => Queue.offer(queue, signal).pipe(Effect.asVoid)

        const target: ReplicaSignalTarget = { offer }
        const key = replicaKey(runner.runnerId, runnerReplicaId)

        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const existing = missedClaimReplicas.get(key)

            if (existing !== undefined) {
              existing.targets.add(target)

              return existing
            }

            const created: ReplicaMissedClaimState = {
              targets: new Set([target]),
              timer: undefined,
              rechecked: false,
              epoch: 0
            }

            missedClaimReplicas.set(key, created)

            return created
          }),
          state =>
            Effect.suspend(() => {
              state.targets.delete(target)

              if (state.targets.size > 0) return Effect.void

              state.epoch += 1
              const timer = state.timer
              state.timer = undefined

              if (missedClaimReplicas.get(key) === state) missedClaimReplicas.delete(key)

              return timer === undefined ? Effect.void : Fiber.interrupt(timer)
            })
        )

        const offerWorkAvailable = Effect.andThen(
          resetMissedClaim(runner.runnerId, runnerReplicaId),
          offer(WorkAvailable.make({}))
        )

        const stopped = (held: HeldWorkUnit, signal: RunnerSignal) =>
          Effect.andThen(
            // The connection may have claimed the Work Unit again while its lease was read.
            Effect.sync(() => {
              if (runner.held.get(held.workUnitId) === held) runner.held.delete(held.workUnitId)
            }),
            offer(signal)
          )

        const pushSteers = (held: HeldWorkUnit) =>
          Effect.gen(function* () {
            const pending = yield* required(runners.pendingSteers)

            for (const steer of yield* pending(runner.actor, runner.runnerId, held.workUnitId)) {
              if (held.steered.has(steer.messageId)) continue
              held.steered.add(steer.messageId)
              yield* offer(Steer.make({ workUnitId: held.workUnitId, ...steer }))
            }
          })

        const check = (held: HeldWorkUnit, notification: WorkSignalFanoutNotification) =>
          Effect.gen(function* () {
            const lease = { workUnitId: held.workUnitId, leaseId: held.lease.leaseId }

            if (notification.workUnitId === held.workUnitId) {
              const state = yield* leaseState(runner.actor, runner.runnerId, lease)

              if (state === 'revoked') return yield* stopped(held, LeaseRevoked.make(lease))

              if (state === 'settled') return yield* stopped(held, Settled.make(lease))

              if (held.kind === 'agent_step' && notification.sessionUpdated === true)
                yield* offer(SessionUpdated.make({ workUnitId: held.workUnitId }))
              else if (held.kind === 'agent_step') yield* pushSteers(held)
            }

            if (notification.runId === held.runId) {
              const commands = yield* runners.listControlCommands(runner.actor, runner.runnerId, {
                runId: held.runId
              })

              if (commands.items.some(command => command.kind === 'cancel' && command.status === 'accepted'))
                yield* offer(Canceled.make(lease))
            }
          }).pipe(Effect.catch(error => Effect.logWarning('runner_signal_check_failed', loggedFailure(error))))

        /** Read from the leases: `runner.held` is empty on a connection made since the claims. */
        const pushNetworkHosts = (notification: WorkSignalFanoutNotification) =>
          Effect.gen(function* () {
            const heldUnder = yield* required(runners.heldUnderNetworkHosts)

            for (const workUnitId of yield* heldUnder(runner.runnerId, runnerReplicaId, notification))
              yield* offer(NetworkHostsChanged.make({ workUnitId }))
          }).pipe(Effect.catch(error => Effect.logWarning('runner_signal_check_failed', loggedFailure(error))))

        // A (re)connected replica rechecks for work it may have missed while disconnected.
        yield* offerWorkAvailable

        const update = runnerUpdate(yield* call((yield* required(runners.get))(runner.actor, runner.runnerId)))

        // A container Runner cannot update itself; offered the release, it reports update_required for it.
        if (update !== undefined && update.how !== 'manual')
          yield* offer(UpdateAvailable.make({ version: update.version }))

        yield* Effect.acquireRelease(
          subscribe(runner.actor, runner.runnerId, notification => {
            if (notification.networkHostsChange !== undefined)
              return networkHosts === true ? pushNetworkHosts(notification) : Effect.void

            return notification.updateVersion !== undefined
              ? notification.runnerId === runner.runnerId
                ? offer(
                    UpdateAvailable.make({
                      version: notification.updateVersion,
                      ...(notification.updateNow === true ? { now: true } : undefined),
                      ...(notification.updateRequested === true ? { requested: true } : undefined)
                    })
                  )
                : Effect.void
              : Effect.andThen(
                  notification.runSettled === true && notification.runId !== undefined
                    ? // A settled Run's leases stop counting, so a slot its replica had no room for can claim.
                      Effect.andThen(offer(RunSettled.make({ runId: notification.runId })), offerWorkAvailable)
                    : // A claim, completion, steer or SessionUpdate wakes no idle slot: the slot that completes claims again.
                      notification.claimable === false || notification.sessionUpdated === true
                      ? Effect.void
                      : offerWorkAvailable,
                  Effect.forEach(
                    [...runner.held.values()].filter(held => held.lease.runnerReplicaId === runnerReplicaId),
                    held => check(held, notification),
                    { discard: true }
                  )
                )
          }).pipe(call),
          subscription => Effect.ignore(subscription.dispose())
        )

        return Stream.mapEffect(Stream.fromQueue(queue), signal => Effect.as(stillHeld(clientId, runner), signal))
      })
    )

  const journal = <A>(
    clientId: number,
    lease: ProgramLease,
    write: (store: ProgramRunStoreValue) => Effect.Effect<A, Error>
  ) =>
    Effect.gen(function* () {
      const program = yield* programCaller(clientId)
      const authorize = yield* required(runners.authorizeProgramLease)

      return yield* call(Effect.flatMap(authorize(program.as, program.runnerId, lease), write))
    })

  /** The Run File store, for the Run the caller's lease holds. */
  const runFilesOf = (clientId: number, lease: ProgramLease) =>
    Effect.gen(function* () {
      const program = yield* programCaller(clientId)
      const runFiles = yield* required(runners.runFiles)

      return yield* call(runFiles(program.as, program.runnerId, lease))
    })

  const checkpointFilesOf = (clientId: number, lease: ProgramLease) =>
    Effect.gen(function* () {
      const runner = yield* caller(clientId)
      const checkpointFiles = yield* required(runners.checkpointFiles)

      return yield* call(checkpointFiles(runner.actor, runner.runnerId, lease))
    })

  const settled = (clientId: number, workUnitId: string) =>
    Effect.flatMap(authenticated(clientId), settling =>
      Effect.sync(() => void ('held' in settling ? settling.held.delete(workUnitId) : undefined))
    )

  const replicaHandlers = RunnerReplicaRpcs.toLayer({
    Claim: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)

        if (runner.claimRefusal !== undefined) return yield* runner.claimRefusal
        const claim = yield* required(runners.claimWorkUnit)

        let missed = false

        const result = yield* call(
          claim(runner.actor, runner.runnerId, input).pipe(
            Effect.provideService(ClaimMissed, () => {
              missed = true
            })
          )
        ).pipe(loggedClaim(runner.runnerId, input))

        if (missed && result.workUnit === undefined && result.replicaFull !== true && result.heldBack === undefined)
          yield* scheduleMissedClaim(runner.runnerId, input.runnerReplicaId)
        else if (result.workUnit !== undefined)
          yield* Effect.sync(() => {
            const state = missedClaimReplicas.get(replicaKey(runner.runnerId, input.runnerReplicaId))

            if (state !== undefined) state.rechecked = false
          })
        else yield* resetMissedClaim(runner.runnerId, input.runnerReplicaId)

        const work = result.workUnit

        if (work !== undefined)
          runner.held.set(work.id, {
            workUnitId: work.id,
            runId: work.runId,
            kind: work.kind,
            steered: new Set(),
            lease: {
              leaseOwnerId: work.lease.leaseOwnerId,
              runnerReplicaId: work.lease.runnerReplicaId,
              leaseId: work.lease.leaseId,
              attempt: work.lease.attempt,
              fencingToken: work.lease.fencingToken,
              capacitySlot: work.lease.capacitySlot
            }
          })

        return work === undefined || runners.storageOrigin === undefined
          ? result
          : { ...result, workUnit: { ...work, storageOrigin: runners.storageOrigin } }
      }),
    Heartbeat: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const heartbeat = yield* required(runners.heartbeatWorkUnit)

        return yield* call(heartbeat(runner.actor, runner.runnerId, input))
      }),
    Complete: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const complete = yield* required(runners.completeWorkUnit)
        yield* call(complete(runner.actor, runner.runnerId, input))
        runner.held.delete(input.workUnitId)
      }),
    Release: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const release = yield* required(runners.releaseWorkUnit)
        yield* call(release(runner.actor, runner.runnerId, input))

        // The connection may have claimed the Work Unit again since the lease it gives back.
        if (runner.held.get(input.workUnitId)?.lease.leaseId === input.lease.leaseId)
          runner.held.delete(input.workUnitId)
      }),
    ClaimEmbedding: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)

        if (runner.claimRefusal !== undefined) return yield* runner.claimRefusal
        const claim = yield* required(runners.claimEmbedding)

        return yield* call(claim(runner.actor, runner.runnerId, input))
      }),
    CompleteEmbedding: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const complete = yield* required(runners.completeEmbedding)

        return yield* call(complete(runner.actor, runner.runnerId, input))
      }),
    Signals: (replica, { client }) =>
      Stream.unwrap(Effect.map(caller(client.id), runner => signals(client.id, runner, replica))),
    NetworkHosts: ({ lease }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const networkHosts = yield* required(runners.networkHosts)

        return yield* call(networkHosts(runner.actor, runner.runnerId, lease))
      }),
    ReportSteer: (report, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const reportSteer = yield* required(runners.reportSteer)

        return yield* call(reportSteer(runner.actor, runner.runnerId, report))
      }),
    AppendTranscript: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const append = yield* required(runners.appendTranscript)

        return yield* call(append(runner.actor, runner.runnerId, input), entryRefused)
      }),
    ReportSizes: ({ sizes }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const reportSizes = yield* required(runners.reportSizes)

        return yield* call(reportSizes(runner.actor, runner.runnerId, sizes))
      }),
    ExpectedSize: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const expectedSize = yield* required(runners.expectedSize)

        return yield* call(expectedSize(runner.actor, runner.runnerId, input))
      }),
    ReportEnvironments: ({ ends }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const reportEnvironments = yield* required(runners.reportEnvironments)

        return yield* call(reportEnvironments(runner.actor, runner.runnerId, ends))
      }),
    ReportUnclaimedEnvironment: (environment, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const reportUnclaimedEnvironment = yield* required(runners.reportUnclaimedEnvironment)

        return yield* call(reportUnclaimedEnvironment(runner.actor, runner.runnerId, environment))
      }),
    CreateCheckpointFile: ({ lease, format, ...file }, { client }) =>
      Effect.gen(function* () {
        const { store, scope } = yield* checkpointFilesOf(client.id, lease)

        // The checkpoint scope sets the Step, maker and name from the lease.
        const slotted = yield* call(
          store
            .slot(scope, {
              ...file,
              step: 'session',
              madeBy: 'agent',
              ...checkpointSessionFile(format)
            })
            .pipe(Effect.catchIf(isRefused, Effect.succeed))
        )

        if (isRefused(slotted)) return yield* slotted

        return {
          file: runFileRecord(slotted.file),
          ...(slotted.upload === undefined ? undefined : { upload: uploadRecord(slotted.upload) })
        }
      }),
    CheckpointFileParts: ({ lease, fileId, partNumbers }, { client }) =>
      Effect.gen(function* () {
        const { store, scope } = yield* checkpointFilesOf(client.id, lease)
        const parts = yield* call(store.parts(scope, { fileId, partNumbers }))

        return { parts: parts.map(part => ({ partNumber: part.partNumber, ...presigned(part) })) }
      }),
    CompleteCheckpointFile: ({ lease, fileId, parts }, { client }) =>
      Effect.gen(function* () {
        const { store, scope } = yield* checkpointFilesOf(client.id, lease)

        return runFileRecord(
          yield* call(store.complete(scope, { fileId, ...(parts === undefined ? undefined : { parts }) }))
        )
      }),
    SaveCheckpoint: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const save = yield* required(runners.saveCheckpoint)

        return yield* call(save(runner.actor, runner.runnerId, input))
      }),
    AskAboutRefusedPush: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const ask = yield* required(runners.askAboutRefusedPush)

        return yield* call(ask(runner.actor, runner.runnerId, input))
      }),
    HoldRefusedPush: (input, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const hold = yield* required(runners.holdRefusedPush)

        return yield* call(hold(runner.actor, runner.runnerId, input))
      }),
    ResumeCheckpoint: ({ lease }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const resume = yield* required(runners.resumeCheckpoint)

        return yield* call(resume(runner.actor, runner.runnerId, lease))
      }),
    SettledCheckpoints: (_, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const settled = yield* required(runners.settledCheckpoints)

        return yield* call(settled(runner.actor, runner.runnerId))
      }),
    ForgetCheckpoints: ({ stepAttemptIds }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const forget = yield* required(runners.forgetCheckpoints)

        return yield* call(forget(runner.actor, runner.runnerId, stepAttemptIds))
      }),
    CommandRepositories: (request, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const record = yield* required(runners.commandRepositories)

        return yield* call(record(runner.actor, runner.runnerId, request))
      }),
    RegistryPushAccess: (request, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const access = yield* required(runners.registryPushAccess)

        return yield* call(access(runner.actor, runner.runnerId, request))
      }),
    ForgeAccess: (request, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const access = yield* required(runners.forgeAccess)

        return yield* call(access(runner.actor, runner.runnerId, request))
      }),
    RepositoryFetchAccess: ({ repoBindingId }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const access = yield* required(runners.repositoryFetchAccess)

        return yield* call(access(runner.actor, runner.runnerId, repoBindingId))
      }),
    CheckpointCleanupAccess: ({ repoBindingId }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const access = yield* required(runners.checkpointCleanupAccess)

        return yield* call(access(runner.actor, runner.runnerId, repoBindingId))
      }),
    GitCredential: ({ repoBindingId }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const credential = yield* required(runners.gitCredential)

        return yield* call(credential(runner.actor, runner.runnerId, repoBindingId))
      }),
    Bundle: ({ digest }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const loopBundle = yield* required(runners.loopBundle)

        return { bundle: yield* call(loopBundle(runner.actor, runner.runnerId, digest)) }
      }),
    SettledRuns: ({ runIds }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const settledRuns = yield* required(runners.settledRuns)

        return yield* call(settledRuns(runner.actor, runner.runnerId, runIds))
      }),
    SettledRunStates: ({ runIds }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const settledRunStates = yield* required(runners.settledRunStates)

        return yield* call(settledRunStates(runner.actor, runner.runnerId, runIds))
      }),
    WorkUnitHolds: ({ workUnitIds }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const workUnitHolds = yield* required(runners.workUnitHolds)

        return yield* call(workUnitHolds(runner.actor, runner.runnerId, workUnitIds))
      }),
    KnownEvidence: ({ lease, trees, targetHead, sameTree }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const known = yield* required(runners.knownVerificationEvidence)

        return yield* call(known(runner.actor, runner.runnerId, lease, { trees, targetHead, sameTree }))
      }),
    ResolveChecks: ({ lease, profile, changedFiles }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const resolve = yield* required(runners.resolveVerificationChecks)

        return yield* call(resolve(runner.actor, runner.runnerId, lease, profile, changedFiles))
      }),
    HoldConstraints: ({ lease, profile }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const hold = yield* required(runners.holdProfileConstraints)

        return yield* call(hold(runner.actor, runner.runnerId, lease, profile))
      }),
    ApprovedSurface: ({ lease, ref }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const approved = yield* required(runners.approvedSurface)

        return yield* call(approved(runner.actor, runner.runnerId, lease, ref))
      }),
    CheckBaseline: ({ lease }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const check = yield* required(runners.checkBaseline)

        return yield* call(check(runner.actor, runner.runnerId, lease))
      }),
    ApproveBaseline: ({ lease, definition }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const approve = yield* required(runners.approveBaseline)

        return yield* call(approve(runner.actor, runner.runnerId, lease, definition))
      }),
    SurfacePrepareSecrets: ({ lease, ref, names }, { client }) =>
      Effect.gen(function* () {
        const runner = yield* caller(client.id)
        const prepareSecrets = yield* required(runners.surfacePrepareSecrets)

        return yield* call(prepareSecrets(runner.actor, runner.runnerId, lease, ref, names))
      })
  })

  const journalHandlers = RunnerJournalRpcs.toLayer({
    RecordActivity: ({ lease, name, attempt, exit }, { client }) =>
      journal(client.id, lease, store => store.recordActivity(lease, { name, attempt, exit })),
    DeferredDone: ({ lease, name, exit }, { client }) =>
      journal(client.id, lease, store => store.deferredDone(lease, { name, exit })),
    ScheduleClock: ({ lease, name, deferredName, durationMillis }, { client }) =>
      journal(client.id, lease, store =>
        Effect.flatMap(currentDate, now =>
          store.scheduleClock(lease, { name, deferredName, firesAt: toDate(now.getTime() + durationMillis) })
        )
      ),
    Suspend: ({ lease }, { client }) =>
      Effect.andThen(
        journal(client.id, lease, store => store.suspend(lease)),
        settled(client.id, lease.workUnitId)
      ),
    FinishProgram: ({ lease, outcome }, { client }) =>
      Effect.andThen(
        journal(client.id, lease, store => store.finish(lease, outcome)),
        settled(client.id, lease.workUnitId)
      )
  })

  const hostStepHandlers = hostStepHandlersFor({ runners, programCaller, journal, runFilesOf, call, required })

  const runHostStep = serveHostSteps<typeof hostSteps, StepCaller, never>(hostSteps, hostStepHandlers)

  /** Without `created`, which an older tag's reply has no field for. */
  const withoutCreated = <Head extends { readonly created?: boolean | undefined }>({
    created: _created,
    ...head
  }: Head) => head

  const capabilityHandlers = RunnerCapabilityRpcs.toLayer({
    PutQuestion: (
      {
        lease,
        step,
        prompt,
        options,
        answerSchema,
        verification,
        humanOnly,
        default: fallback,
        auto,
        unattendedAuto,
        evidence,
        timeoutMillis,
        deferredName,
        questions: policy,
        to,
        ...advice
      },
      { client }
    ) =>
      journal(client.id, lease, store =>
        store
          .putQuestion(lease, {
            step,
            prompt,
            deferredName,
            ...questionAdvice(advice),
            ...(options === undefined ? undefined : { options }),
            ...(answerSchema === undefined ? undefined : { answerSchema }),
            ...(fallback === undefined ? undefined : { default: fallback }),
            ...(auto === undefined ? undefined : { auto }),
            ...(unattendedAuto === undefined ? undefined : { unattendedAuto }),
            ...(evidence === undefined ? undefined : { evidence }),
            ...(timeoutMillis === undefined ? undefined : { timeoutMillis }),
            ...(humanOnly === true || verification !== undefined ? { humanOnly: true } : undefined),
            ...(policy === undefined ? undefined : { questions: policy }),
            ...(to === undefined ? undefined : { to })
          })
          .pipe(Effect.map(question => ({ questionId: question.id })))
      ),
    StartAgentStep: ({ lease, ...step }, { client }) =>
      journal(client.id, lease, store => store.startAgentStep(lease, step)),
    StartCapture: ({ lease, ...capture }, { client }) =>
      journal(client.id, lease, store => store.startCapture(lease, capture)),
    StartVerification: ({ lease, checks, isolated, resourceClass, ...verification }, { client }) => {
      const askedClass = resourceClass ?? (isolated === true ? 'exclusive' : undefined)

      return Effect.gen(function* () {
        const release = verification.command?.release
        const hostEffects = runners.programHostEffects

        const releaseShips =
          release === undefined || hostEffects === undefined
            ? undefined
            : yield* Effect.gen(function* () {
                const program = yield* programCaller(client.id)
                const effects = yield* call(hostEffects(program.as, program.runnerId, lease))

                return yield* call(
                  effects.prepareReleaseShips(lease, {
                    step: verification.step,
                    tag: release.tag,
                    revision: release.revision,
                    ...(release.previousTag === undefined ? undefined : { previousTag: release.previousTag })
                  })
                )
              })

        return yield* journal(client.id, lease, store =>
          store.startVerification(lease, {
            ...verification,
            ...(checks === undefined ? undefined : { checks }),
            ...(askedClass === undefined ? undefined : { resourceClass: askedClass }),
            ...(releaseShips === undefined ? undefined : { releaseShips })
          })
        )
      })
    },
    AwaitEvent: ({ lease, timeoutMillis, filter, since, or, ...wait }, { client }) =>
      journal(client.id, lease, store =>
        Effect.flatMap(currentDate, now => {
          const from = since === undefined ? undefined : parseDate(since)

          return store.awaitEvent(lease, {
            ...wait,
            ...(filter === undefined ? undefined : { filter }),
            ...(from === undefined ? undefined : { since: from }),
            ...(or === undefined ? undefined : { or }),
            startedAt: now,
            timeoutAt: toDate(now.getTime() + timeoutMillis)
          })
        })
      ),
    ClaimResource: ({ lease, action, changeRequestId, claims, offer, hand, ...claim }, { client }) =>
      journal(client.id, lease, store =>
        action === 'let_go'
          ? store.releaseResource(lease, {
              ...claim,
              ...(claims === undefined ? undefined : { claims }),
              ...(hand === undefined ? undefined : { hand })
            })
          : store.claimResource(lease, {
              ...claim,
              takeOver: action === 'take_over',
              ...(changeRequestId === undefined ? undefined : { changeRequestId }),
              ...(offer === undefined ? undefined : { offer })
            })
      ),
    AdmitChild: ({ lease, constraints, ...child }, { client }) =>
      journal(client.id, lease, store =>
        store
          .admitChild(lease, { ...child, ...(constraints === undefined ? undefined : { constraints }) })
          .pipe(Effect.mapError(branchHeld))
      ),
    AdmitChildById: ({ lease, constraints, ...child }, { client }) =>
      journal(client.id, lease, store =>
        store
          .admitChild(lease, { ...child, ...(constraints === undefined ? undefined : { constraints }), byId: true })
          .pipe(Effect.mapError(branchHeld))
      ),
    CallableLoops: ({ lease, step, ...request }, { client }) =>
      hostStepHandlers.callableLoops(request, { lease, step, options: askedBy(client.id) }),
    StopLaunches: ({ lease, ...stop }, { client }) =>
      journal(client.id, lease, store => store.stopLaunches(lease, stop)),
    StoreArtifact: ({ lease, step, fileIds, ...artifact }, { client }) =>
      hostStepHandlers.artifact(
        { ...artifact, ...(fileIds === undefined ? undefined : { files: fileIds.map(id => ({ id })) }) },
        { lease, step, options: askedBy(client.id) }
      ),
    RecordNote: ({ lease, step, ...note }, { client }) =>
      hostStepHandlers.note(note, { lease, step, options: askedBy(client.id) }),
    PerformHostEffect: ({ lease, step, waitsWhenUnconfirmed, effect }, { client }) => {
      const caller = { lease, step, options: askedBy(client.id, waitsWhenUnconfirmed === true) }

      switch (effect.kind) {
        case 'change_request': {
          const { kind: _kind, ...request } = effect

          return hostStepHandlers.changeRequest(request, caller)
        }

        case 'write_back': {
          const { kind: _kind, ...request } = effect

          return Effect.as(hostStepHandlers.writeBack(request, caller), undefined)
        }

        case 'post_comment': {
          const { kind: _kind, ...request } = effect

          return Effect.as(hostStepHandlers.comment(request, caller), undefined)
        }
      }
    },
    // Protocol 1 names the Mission projectId and its activity project, as Runners of that protocol send and read them.
    ReadTranscripts: ({ lease, step, projectId, fileIntoProjectId, ...request }, { client }) =>
      hostStepHandlers.transcripts(
        {
          ...request,
          ...(projectId === undefined ? undefined : { missionId: projectId }),
          ...(fileIntoProjectId === undefined ? undefined : { fileIntoMissionId: fileIntoProjectId })
        },
        { lease, step, options: askedBy(client.id) }
      ),
    Propose: ({ lease, step, proposal }, { client }) => {
      const named: Parameters<typeof hostStepHandlers.propose>[0] =
        proposal.kind === 'task'
          ? (({ projectId, ...task }) => ({
              ...task,
              ...(projectId === undefined ? undefined : { missionId: projectId })
            }))(proposal)
          : proposal

      return hostStepHandlers.propose(named, { lease, step, options: askedBy(client.id) })
    },
    ReadProject: ({ lease, step, projectId }, { client }) =>
      Effect.map(
        hostStepHandlers.projectActivity({ missionId: projectId }, { lease, step, options: askedBy(client.id) }),
        ({ mission, ...activity }) => ({ project: mission, ...activity })
      ),
    DraftUpdate: ({ lease, step, projectId, ...request }, { client }) =>
      hostStepHandlers.draftUpdate({ ...request, missionId: projectId }, { lease, step, options: askedBy(client.id) }),
    CreatePlanTasks: ({ lease, projectId, ...request }, { client }) =>
      Effect.map(
        hostStepHandlers.createTasks(
          { ...request, ...(projectId === undefined ? undefined : { missionId: projectId }) },
          { lease, step: unnamed, options: askedBy(client.id) }
        ),
        made => made.tasks
      ),
    AlertTask: ({ lease, step, ...request }, { client }) =>
      hostStepHandlers.alertTask(request, { lease, step, options: askedBy(client.id) }),
    IntegrationBranch: ({ lease, repoBindingId }, { client }) =>
      Effect.map(
        hostStepHandlers.integrationBranch(repoBindingId === undefined ? {} : { repoBindingId }, {
          lease,
          step: unnamed,
          options: askedBy(client.id)
        }),
        withoutCreated
      ),
    DeliveryBase: ({ lease }, { client }) =>
      Effect.map(
        hostStepHandlers.deliveryBase({}, { lease, step: unnamed, options: askedBy(client.id) }),
        withoutCreated
      ),
    Branch: ({ lease, branch, from, repoBindingId, base }, { client }) => {
      const caller = { lease, step: unnamed, options: askedBy(client.id) }

      if (branch !== undefined)
        return hostStepHandlers.branch(
          {
            branch,
            ...(from === undefined ? undefined : { from }),
            ...(repoBindingId === undefined ? undefined : { repoBindingId })
          },
          caller
        )

      return hostStepHandlers.integrationBranch(
        base === true ? { base } : repoBindingId === undefined ? {} : { repoBindingId },
        caller
      )
    },
    BranchChangeRequest: ({ lease, step, waitsWhenUnconfirmed, ...request }, { client }) =>
      hostStepHandlers.changeRequestBetween(request, {
        lease,
        step,
        options: askedBy(client.id, waitsWhenUnconfirmed === true)
      }),
    MergeChangeRequest: ({ lease, step, waitsWhenUnconfirmed, ...request }, { client }) =>
      hostStepHandlers.mergeChangeRequest(request, {
        lease,
        step,
        options: askedBy(client.id, waitsWhenUnconfirmed === true)
      }),
    PipelineStatus: ({ lease, step, ...request }, { client }) =>
      hostStepHandlers.pipelineStatus(request, { lease, step, options: askedBy(client.id) }),
    ReportPipeline: ({ lease, step, ...request }, { client }) =>
      hostStepHandlers.reportPipeline(request, { lease, step, options: askedBy(client.id) }),
    ReviewThreads: ({ lease, step, changeRequestId }, { client }) =>
      hostStepHandlers.reviewThreads({ changeRequestId }, { lease, step, options: askedBy(client.id) }),
    OpenChangeRequests: ({ lease, step, authors }, { client }) =>
      hostStepHandlers.openChangeRequests({ authors }, { lease, step, options: askedBy(client.id) }),
    OwnChangeRequests: ({ lease, step }, { client }) =>
      hostStepHandlers.ownChangeRequests({}, { lease, step, options: askedBy(client.id) }),
    ApproveChangeRequest: ({ lease, step, ...request }, { client }) =>
      hostStepHandlers.approveChangeRequest(request, { lease, step, options: askedBy(client.id) }),
    CloseChangeRequest: ({ lease, step, ...request }, { client }) =>
      hostStepHandlers.closeChangeRequest(request, { lease, step, options: askedBy(client.id) }),
    RerunPipeline: ({ lease, step, ...request }, { client }) =>
      hostStepHandlers.rerunPipeline(request, { lease, step, options: askedBy(client.id) }),
    PublishRelease: ({ lease, step, waitsWhenUnconfirmed, ...request }, { client }) =>
      hostStepHandlers.release(request, { lease, step, options: askedBy(client.id, waitsWhenUnconfirmed === true) }),
    RecordDeploy: ({ lease, step, ...request }, { client }) =>
      hostStepHandlers.recordDeploy(request, { lease, step, options: askedBy(client.id) }),
    DeployTarget: ({ lease, step, target }, { client }) =>
      hostStepHandlers.deployTarget({ target }, { lease, step, options: askedBy(client.id) }),
    RunHostStep: (payload, { client }) => runHostStep(payload, askedBy(client.id)),
    ProgramSecrets: ({ lease }, { client }) =>
      Effect.gen(function* () {
        const program = yield* programCaller(client.id)
        const programSecrets = yield* required(runners.programSecrets)

        return yield* call(programSecrets(program.as, program.runnerId, lease))
      })
  })

  const runFileHandlers = RunnerRunFileRpcs.toLayer({
    CreateRunFile: ({ lease, caption, ...file }, { client }) =>
      Effect.gen(function* () {
        const { store, scope } = yield* runFilesOf(client.id, lease)

        const slotted = yield* call(
          store
            .slot(scope, { ...file, madeBy: 'program', ...(caption === undefined ? undefined : { caption }) })
            .pipe(Effect.catchIf(isRefused, Effect.succeed))
        )

        if (isRefused(slotted)) return yield* slotted

        return {
          file: runFileRecord(slotted.file),
          ...(slotted.upload === undefined ? undefined : { upload: uploadRecord(slotted.upload) })
        }
      }),
    RunFileParts: ({ lease, fileId, partNumbers }, { client }) =>
      Effect.gen(function* () {
        const { store, scope } = yield* runFilesOf(client.id, lease)
        const parts = yield* call(store.parts(scope, { fileId, partNumbers }))

        return { parts: parts.map(part => ({ partNumber: part.partNumber, ...presigned(part) })) }
      }),
    CompleteRunFile: ({ lease, fileId, parts }, { client }) =>
      Effect.gen(function* () {
        const { store, scope } = yield* runFilesOf(client.id, lease)

        return runFileRecord(
          yield* call(store.complete(scope, { fileId, ...(parts === undefined ? undefined : { parts }) }))
        )
      })
  })

  return {
    replicaHandlers,
    journalHandlers,
    capabilityHandlers,
    runFileHandlers,
    authentication,
    layer: Layer.mergeAll(replicaHandlers, journalHandlers, capabilityHandlers, runFileHandlers, authentication),
    disconnect: (clientId: number) =>
      Effect.sync(() => {
        callers.delete(clientId)
        clearHeldCacheForClient(clientId)
      })
  }
})

export function createRunnerWebSocketHandlers(
  run: <A, E>(effect: Effect.Effect<A, E, AgentBindings | BetterAuthService | RunnerService>) => Promise<A>,
  options: { readonly scope?: Scope.Scope } = {}
) {
  let disconnect: (clientId: number) => Effect.Effect<void> = () => Effect.void

  return createRpcWebSocketHandlers({
    server: protocol =>
      Effect.gen(function* () {
        const runner = yield* runnerRpcLayer
        disconnect = runner.disconnect

        return yield* RpcServer.make(RunnerRpcs).pipe(Effect.provide(Layer.merge(runner.layer, protocol)))
      }),
    run,
    onDisconnect: clientId => Effect.suspend(() => disconnect(clientId)),
    ...(options.scope === undefined ? undefined : { scope: options.scope }),
    // Before dispatch, so an unserved version is refused even for a tag or payload this Kitman cannot decode.
    refuse: request =>
      Effect.flatMap(protocolRefusal(Headers.fromInput(request.headers)), refusal =>
        refusal === undefined
          ? Effect.succeedNone
          : Schema.encodeEffect(Schema.toCodecJson(RefusedCall))(
              RefusedCall.make({ requestId: request.id, exit: Exit.fail(refusal) })
            ).pipe(Effect.orDie, Effect.asSome)
      )
  })
}
