import { guard } from '@kitman/core/schema'
import * as Clock from 'effect/Clock'
import { toDate } from '@kitman/core/time'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  createId,
  LiveAuthenticateInput as LiveAuthenticateInputSchema,
  LiveTokenPrefix,
  SessionEnd as SessionEndSchema,
  SessionUpdateCreate as SessionUpdateCreateSchema,
  type KitmanLiveClientKind,
  type LiveAckInput,
  type LiveAckResult,
  type LiveEvent,
  type LiveFrame,
  type LivePresencePublishInput,
  type LivePresenceSubscribeInput,
  type LiveReplayInput,
  type LiveSubscribeInput,
  type LiveWebAckInput,
  type LiveWebAckResult,
  type LiveWebReplayInput,
  type LiveWebReplayResult,
  type LiveWebSubscribeInput,
  type LiveSubscriptionStatus,
  type LivePresenceEntry,
  type LiveScope,
  type Session,
  type SessionEnd,
  type SessionUpdate,
  type SessionUpdateCreate,
  type Telemetry,
  formatTraceparent
} from '@kitman/core'
import * as Cause from 'effect/Cause'
import * as Effect from 'effect/Effect'
import * as Semaphore from 'effect/Semaphore'
import { BetterAuthService } from '../auth/auth'
import { oauthUserInfoToActorContext, type ActorContext } from '../auth/actor-context'
import { agentSessionActor, type AgentBindings } from '../auth/agent-actor'
import { BadRequestError, ForbiddenError, InternalError, toApiError } from '../http-error'
import { CurrentWork } from '../main-thread-watch'
import type { RunEffect } from '../plugins/effect'
import {
  LiveEventService,
  type LiveEventSink,
  type LiveFrameSink,
  type LiveFrameSubscriptionHandle,
  type LivePresenceSink,
  type LivePresenceSubscriptionHandle,
  type LiveSubscriptionHandle
} from '../services/live-event.service'
import { SessionService } from '../services/session.service'
import { WorkspaceAccessService, type WorkspaceAccessSnapshot } from '../services/workspace-access.service'

type LiveAuthenticateInput = (typeof LiveAuthenticateInputSchema)['Type']

type LiveTokenScope = {
  readonly kind: 'workspace'
  readonly workspaceId: string
}

type LiveTokenPayload = {
  readonly sub: string
  readonly kitmanLiveTokenVersion: 1
  readonly authSessionId: string
  readonly sessionGeneration: string
  readonly workspaceId: string
  readonly clientKind: 'web'
  readonly clientInstanceId: string
  readonly exp: number
  readonly permittedScope: LiveTokenScope
  readonly revocationState: 'active'
}

type LiveAuthSession = {
  readonly id: string
  readonly userId: string
  readonly updatedAt: Date
  readonly expiresAt: Date
}

type LiveAuthorizationOptions = {
  readonly forceRefresh?: boolean
  /** Accept Workspace membership that passed within the watchdog interval (frame delivery only). */
  readonly reuseRecentMembership?: boolean
}

type LiveAuthorization = (
  options?: LiveAuthorizationOptions
) => Effect.Effect<void, Error, AgentBindings | BetterAuthService | WorkspaceAccessService>

type AuthenticatedLiveSession = {
  readonly actor: ActorContext
  readonly workspaceId: string
  readonly clientKind: KitmanLiveClientKind
  readonly clientInstanceId?: string
  readonly authorize: LiveAuthorization
}

type LiveRequirements = AgentBindings | BetterAuthService | WorkspaceAccessService | LiveEventService | SessionService

type LiveSubscriptionLifecycle = {
  readonly checkNow: (
    forceRefresh?: boolean
  ) => Effect.Effect<void, Error, AgentBindings | BetterAuthService | WorkspaceAccessService>
  readonly start: Effect.Effect<void, never, AgentBindings | BetterAuthService | WorkspaceAccessService>
  readonly admissionError: () => LiveUnauthorizedError | undefined
  readonly invalidate: (cause: Error) => Effect.Effect<void, Error>
  readonly dispose: Effect.Effect<void, Error>
}

type LiveScopedInput = {
  readonly scope: LiveScope
}

type BetterAuthSessionContext = {
  readonly version?: string
  readonly adapter?: {
    readonly findOne: (input: {
      readonly model: 'session'
      readonly where: readonly {
        readonly field: string
        readonly value: string
      }[]
    }) => Promise<object | null>
  }
}

type BetterAuthSessionAdapter = {
  readonly lookupById: (userId: string, sessionId: string) => Effect.Effect<LiveAuthSession | undefined, Error>
}

type BetterAuthJwtPayload = { readonly [key: string]: JsonValue }

type BetterAuthJwtApi = {
  readonly verifyJWT?: (input: {
    readonly body: { readonly token: string }
  }) => Promise<{ readonly payload: BetterAuthJwtPayload | null }>
}

type LiveUnauthorizedReason =
  | 'token_expired'
  | 'session_revoked'
  | 'session_generation_changed'
  | 'client_instance_required'
  | 'client_instance_mismatch'
  | 'scope_unauthorized'
  | 'token_workspace_mismatch'
  | 'token_client_kind_mismatch'
  | 'token_invalid'

export class LiveUnauthorizedError extends ForbiddenError {
  override readonly code = 'live_unauthorized' as const
  readonly recovery = 'reauthenticate' as const

  constructor(readonly reasonCode: LiveUnauthorizedReason) {
    super('Live authorization is no longer valid')
  }
}

const LiveAuthenticateInputValidator = guard(LiveAuthenticateInputSchema)

const SessionUpdateCreateInputValidator = guard(SessionUpdateCreateSchema)

const SessionEndInputValidator = guard(SessionEndSchema)

// This adapter is deliberately pinned to the installed Better Auth version. The auth context is private API;
// keeping this access in one bounded adapter makes upgrades fail closed instead of spreading it across live RPCs.
const BetterAuthPrivateSessionAdapterVersion = '1.7.18'

export const LiveSubscriptionWatchdogIntervalMs = 30_000

export class KitmanLiveSession {
  readonly clientInstanceId?: string
  private disposalPromise: Promise<void> | undefined

  constructor(
    readonly actor: ActorContext,
    readonly workspaceId: string,
    readonly clientKind: KitmanLiveClientKind,
    private readonly run: RunEffect<LiveRequirements>,
    private readonly authorize: LiveAuthorization,
    clientInstanceId?: string,
    private readonly telemetry?: Telemetry,
    private readonly parentTraceparent?: string
  ) {
    if (clientInstanceId !== undefined) this.clientInstanceId = clientInstanceId
    this.watchdog = createLiveSessionWatchdog(authorize, telemetry)
  }

  private readonly watchdog: LiveSessionWatchdog

  private readonly subscriptionOwner = createId()

  dispose(): Promise<void> {
    const actor = this.actor
    const workspaceId = this.workspaceId

    const session = {
      clientKind: this.clientKind,
      ...(this.clientInstanceId === undefined ? undefined : { clientInstanceId: this.clientInstanceId })
    }

    this.disposalPromise ??= this.run(
      Effect.gen(function* () {
        const liveEvents = yield* LiveEventService

        if (liveEvents.clearPresence !== undefined) yield* liveEvents.clearPresence(actor, workspaceId, session)
      }).pipe(Effect.provideService(CurrentWork, 'live.disconnect'))
    )

    return this.disposalPromise
  }

  [Symbol.dispose](): void {
    void this.dispose().catch(() => {})
  }

  private traced<A>(
    name: string,
    effect: Effect.Effect<A, Error, LiveRequirements>,
    onFailure: Effect.Effect<void, Error> = Effect.void
  ) {
    const authorize = this.authorize

    const span = this.telemetry?.startSpan(name, {
      ...(this.parentTraceparent === undefined ? undefined : { parent: this.parentTraceparent }),
      attributes: { operation: name, transport: 'live' }
    })

    return this.run(
      Effect.gen(function* () {
        yield* authorize()

        return yield* effect
      }).pipe(
        Effect.onError(() => Effect.ignore(onFailure)),
        Effect.provideService(CurrentWork, name)
      )
    ).then(
      result => {
        span?.end('ok')
        this.telemetry?.log('live.operation.completed', { operation: name, outcome: 'ok' }, span)

        return result
      },
      error => {
        const reasonCode = liveFailureReasonCode(error)
        span?.recordException(error)
        span?.end('error')
        this.telemetry?.counter('live_replay_bad_total', { reason_code: reasonCode })
        this.telemetry?.log(
          'live.operation.failed',
          { operation: name, outcome: 'error', reason_code: reasonCode },
          span
        )
        throw error
      }
    )
  }

  replay(input: LiveReplayInput): Promise<readonly LiveEvent[]> {
    const actor = this.actor
    const workspaceId = this.workspaceId

    return this.traced(
      'live.replay',
      Effect.gen(function* () {
        yield* requireLiveScope(input, workspaceId)
        const liveEvents = yield* LiveEventService

        return yield* liveEvents.replay(actor, input)
      })
    )
  }

  webReplay(input: LiveWebReplayInput): Promise<LiveWebReplayResult> {
    const actor = this.actor
    const workspaceId = this.workspaceId

    return this.traced(
      'live.web.replay',
      Effect.gen(function* () {
        yield* requireLiveScope(input, workspaceId)
        const liveEvents = yield* LiveEventService

        if (liveEvents.replayWeb === undefined)
          return yield* new InternalError({ message: 'Web live replay is unavailable' })

        return yield* liveEvents.replayWeb(actor, input)
      })
    )
  }

  webSubscribe(input: LiveWebSubscribeInput, sink: LiveFrameSink): Promise<KitmanLiveWebSubscription> {
    const actor = this.actor
    const run = this.run
    const subscriptionOwner = this.subscriptionOwner
    const telemetry = this.telemetry
    this.telemetry?.log('live.web.subscribe.requested', {
      resume_mode:
        input !== null &&
        RuntimeType.isObject(input) &&
        'afterCursor' in input &&
        RuntimeType.isString(input.afterCursor)
          ? 'cursor'
          : 'origin'
    })
    let subscription: LiveFrameSubscriptionHandle | undefined

    const lifecycle = createLiveSubscriptionLifecycle(
      this.authorize,
      this.watchdog,
      this.workspaceId,
      input,
      Effect.suspend(() => subscription?.dispose() ?? Effect.void),
      this.telemetry
    )

    const guardedSink: LiveFrameSink = {
      deliverFrame: guardedLiveDelivery(run, this.authorize, this.workspaceId, input, sink.deliverFrame, lifecycle)
    }

    return this.traced(
      'live.web.subscribe',
      Effect.gen(function* () {
        const liveEvents = yield* LiveEventService

        if (liveEvents.subscribeWeb === undefined)
          return yield* new InternalError({ message: 'Web live subscribe is unavailable' })
        subscription = yield* liveEvents.subscribeWeb(actor, input, guardedSink, subscriptionOwner)
        yield* lifecycle.checkNow(true)
        yield* lifecycle.start

        return new KitmanLiveWebSubscription(subscription, run, lifecycle, telemetry)
      }),
      lifecycle.dispose
    )
  }

  webAck(input: LiveWebAckInput): Promise<LiveWebAckResult> {
    const actor = this.actor
    const workspaceId = this.workspaceId
    const subscriptionOwner = this.subscriptionOwner

    return this.traced(
      'live.web.ack',
      Effect.gen(function* () {
        yield* requireLiveScope(input, workspaceId)
        const liveEvents = yield* LiveEventService

        if (liveEvents.ackWeb === undefined) return yield* new InternalError({ message: 'Web live ack is unavailable' })

        return yield* liveEvents.ackWeb(actor, input, subscriptionOwner)
      })
    )
  }

  subscribe(input: LiveSubscribeInput, sink: LiveEventSink): Promise<KitmanLiveSubscription> {
    const actor = this.actor
    const run = this.run
    let subscription: LiveSubscriptionHandle | undefined

    const lifecycle = createLiveSubscriptionLifecycle(
      this.authorize,
      this.watchdog,
      this.workspaceId,
      input,
      Effect.suspend(() => subscription?.dispose() ?? Effect.void),
      this.telemetry
    )

    const guardedSink: LiveEventSink = {
      deliver: guardedLiveDelivery(run, this.authorize, this.workspaceId, input, sink.deliver, lifecycle)
    }

    return this.traced(
      'live.subscribe',
      Effect.gen(function* () {
        const liveEvents = yield* LiveEventService

        if (!liveEvents.subscribe) return yield* new InternalError({ message: 'Live subscribe is unavailable' })
        subscription = yield* liveEvents.subscribe(actor, input, guardedSink)
        yield* lifecycle.checkNow(true)
        yield* lifecycle.start

        return new KitmanLiveSubscription(subscription, run, lifecycle)
      }),
      lifecycle.dispose
    )
  }

  ack(input: LiveAckInput): Promise<LiveAckResult> {
    const actor = this.actor
    const workspaceId = this.workspaceId

    return this.traced(
      'live.ack',
      Effect.gen(function* () {
        yield* requireLiveScope(input, workspaceId)
        const liveEvents = yield* LiveEventService

        if (!liveEvents.ack) return yield* new InternalError({ message: 'Live ack is unavailable' })

        return yield* liveEvents.ack(actor, input)
      })
    )
  }

  publishPresence(input: LivePresencePublishInput): Promise<LivePresenceEntry> {
    const actor = this.actor
    const workspaceId = this.workspaceId

    const session = {
      clientKind: this.clientKind,
      ...(this.clientInstanceId === undefined ? undefined : { clientInstanceId: this.clientInstanceId })
    }

    return this.traced(
      'live.presence.publish',
      Effect.gen(function* () {
        yield* requireLiveScope(input, workspaceId)
        const liveEvents = yield* LiveEventService

        if (!liveEvents.publishPresence)
          return yield* new InternalError({ message: 'Live presence publish is unavailable' })

        return yield* liveEvents.publishPresence(actor, session, input)
      })
    )
  }

  subscribePresence(
    input: LivePresenceSubscribeInput,
    sink: LivePresenceSink
  ): Promise<KitmanLivePresenceSubscription> {
    const actor = this.actor
    const run = this.run
    let subscription: LivePresenceSubscriptionHandle | undefined

    const lifecycle = createLiveSubscriptionLifecycle(
      this.authorize,
      this.watchdog,
      this.workspaceId,
      input,
      Effect.suspend(() => subscription?.dispose() ?? Effect.void),
      this.telemetry
    )

    const guardedSink: LivePresenceSink = {
      deliverPresence: guardedLiveDelivery(
        run,
        this.authorize,
        this.workspaceId,
        input,
        sink.deliverPresence,
        lifecycle
      )
    }

    return this.traced(
      'live.presence.subscribe',
      Effect.gen(function* () {
        const liveEvents = yield* LiveEventService

        if (!liveEvents.subscribePresence)
          return yield* new InternalError({ message: 'Live presence subscribe is unavailable' })
        subscription = yield* liveEvents.subscribePresence(actor, input, guardedSink)
        yield* lifecycle.checkNow(true)
        yield* lifecycle.start

        return new KitmanLivePresenceSubscription(subscription, run, lifecycle)
      }),
      lifecycle.dispose
    )
  }

  clearPresence(scope?: LiveScope): Promise<void> {
    const actor = this.actor
    const workspaceId = this.workspaceId

    const session = {
      clientKind: this.clientKind,
      ...(this.clientInstanceId === undefined ? undefined : { clientInstanceId: this.clientInstanceId })
    }

    return this.traced(
      'live.presence.clear',
      Effect.gen(function* () {
        const liveEvents = yield* LiveEventService

        if (!liveEvents.clearPresence) return

        return yield* liveEvents.clearPresence(actor, workspaceId, session, scope)
      })
    )
  }

  recordSessionUpdate(sessionId: string, input: SessionUpdateCreate): Promise<SessionUpdate> {
    const actor = this.actor

    return this.traced(
      'live.session.update',
      Effect.gen(function* () {
        const sessions = yield* SessionService

        return yield* sessions.recordUpdate(
          actor,
          validateSessionId(sessionId),
          validateSessionUpdateCreateInput(input)
        )
      })
    )
  }

  endSession(sessionId: string, input: SessionEnd): Promise<Session> {
    const actor = this.actor

    return this.traced(
      'live.session.end',
      Effect.gen(function* () {
        const sessions = yield* SessionService

        return yield* sessions.end(actor, validateSessionId(sessionId), validateSessionEndInput(input))
      })
    )
  }
}

export class KitmanLiveSubscription {
  private cleanupPromise: Promise<void> | undefined

  constructor(
    private readonly handle: LiveSubscriptionHandle,
    private readonly run: RunEffect<never>,
    private readonly lifecycle: LiveSubscriptionLifecycle
  ) {}

  get subscriptionId(): string {
    return this.handle.subscriptionId
  }

  get events(): readonly LiveEvent[] {
    return this.handle.events
  }

  dispose(): Promise<void> {
    this.cleanupPromise ??= this.run(Effect.provideService(this.lifecycle.dispose, CurrentWork, 'live.unsubscribe'))

    return this.cleanupPromise
  }

  [Symbol.dispose](): void {
    void this.dispose().catch(() => {})
  }
}

class KitmanLiveWebSubscription {
  private cleanupPromise: Promise<void> | undefined

  constructor(
    private readonly handle: LiveFrameSubscriptionHandle,
    private readonly run: RunEffect<never>,
    private readonly lifecycle: LiveSubscriptionLifecycle,
    private readonly telemetry?: Telemetry
  ) {}

  get subscriptionId(): string {
    return this.handle.subscriptionId
  }

  get frames(): readonly LiveFrame[] {
    return this.handle.frames
  }

  get scannedThrough() {
    return this.handle.scannedThrough
  }

  status(): Promise<LiveSubscriptionStatus> {
    this.telemetry?.log('live.subscription.status.requested', {})

    return this.run(Effect.provideService(this.handle.status(), CurrentWork, 'live.subscription.status')).then(
      result => {
        this.telemetry?.log('live.subscription.status.completed', {
          state: result.state,
          ...(result.state === 'recovery_required' ? { reason_code: result.reason } : undefined)
        })

        return result
      }
    )
  }

  dispose(): Promise<void> {
    this.cleanupPromise ??= this.run(Effect.provideService(this.lifecycle.dispose, CurrentWork, 'live.unsubscribe'))

    return this.cleanupPromise
  }

  [Symbol.dispose](): void {
    void this.dispose().catch(() => {})
  }
}

export class KitmanLivePresenceSubscription {
  private cleanupPromise: Promise<void> | undefined

  constructor(
    private readonly handle: LivePresenceSubscriptionHandle,
    private readonly run: RunEffect<never>,
    private readonly lifecycle: LiveSubscriptionLifecycle
  ) {}

  get subscriptionId(): string {
    return this.handle.subscriptionId
  }

  get entries(): readonly LivePresenceEntry[] {
    return this.handle.entries
  }

  dispose(): Promise<void> {
    this.cleanupPromise ??= this.run(Effect.provideService(this.lifecycle.dispose, CurrentWork, 'live.unsubscribe'))

    return this.cleanupPromise
  }

  [Symbol.dispose](): void {
    void this.dispose().catch(() => {})
  }
}

export class KitmanLiveWebSession {
  constructor(private readonly delegate: KitmanLiveSession) {}

  get actor() {
    return this.delegate.actor
  }

  get workspaceId() {
    return this.delegate.workspaceId
  }

  get clientKind() {
    return this.delegate.clientKind
  }

  get clientInstanceId() {
    return this.delegate.clientInstanceId
  }

  dispose(): Promise<void> {
    return this.delegate.dispose()
  }

  [Symbol.dispose](): void {
    this.delegate[Symbol.dispose]()
  }

  replayWeb(input: LiveWebReplayInput): Promise<LiveWebReplayResult> {
    return this.delegate.webReplay(input)
  }

  subscribeWeb(input: LiveWebSubscribeInput, sink: LiveFrameSink): Promise<KitmanLiveWebSubscription> {
    return this.delegate.webSubscribe(input, sink)
  }

  ackWeb(input: LiveWebAckInput): Promise<LiveWebAckResult> {
    return this.delegate.webAck(input)
  }

  publishPresence(input: Parameters<KitmanLiveSession['publishPresence']>[0]) {
    return this.delegate.publishPresence(input)
  }

  subscribePresence(input: Parameters<KitmanLiveSession['subscribePresence']>[0], sink: LivePresenceSink) {
    return this.delegate.subscribePresence(input, sink)
  }

  clearPresence(scope?: LiveScope) {
    return this.delegate.clearPresence(scope)
  }

  recordSessionUpdate(sessionId: string, input: SessionUpdateCreate): Promise<SessionUpdate> {
    return this.delegate.recordSessionUpdate(sessionId, input)
  }

  endSession(sessionId: string, input: SessionEnd): Promise<Session> {
    return this.delegate.endSession(sessionId, input)
  }
}

export class KitmanLiveRoot {
  constructor(
    private readonly run: RunEffect<LiveRequirements>,
    private readonly telemetry?: Telemetry,
    private readonly parentTraceparent?: string
  ) {}

  authenticate(input: LiveAuthenticateInput & { readonly clientKind: 'web' }): Promise<KitmanLiveWebSession>
  authenticate(
    input: LiveAuthenticateInput & { readonly clientKind: Exclude<KitmanLiveClientKind, 'web'> }
  ): Promise<KitmanLiveSession>
  authenticate(input: LiveAuthenticateInput): Promise<KitmanLiveSession | KitmanLiveWebSession> {
    return this.authenticateSession(input).then(session =>
      session.clientKind === 'web' ? new KitmanLiveWebSession(session) : session
    )
  }

  /** The authenticated session, whatever its client kind. */
  authenticateSession(input: LiveAuthenticateInput): Promise<KitmanLiveSession> {
    const span = this.telemetry?.startSpan('live.authenticate', {
      ...(this.parentTraceparent === undefined ? undefined : { parent: this.parentTraceparent }),
      attributes: { operation: 'authenticate', transport: 'live' }
    })

    return this.run(Effect.provideService(authenticateLiveSession(input), CurrentWork, 'live.authenticate')).then(
      session => {
        span?.end('ok')

        return new KitmanLiveSession(
          session.actor,
          session.workspaceId,
          session.clientKind,
          this.run,
          session.authorize,
          session.clientInstanceId,
          this.telemetry,
          span === undefined || !this.telemetry?.isTracePropagationEnabled()
            ? this.parentTraceparent
            : formatTraceparent(span.context)
        )
      },
      error => {
        span?.recordException(error)
        span?.end('error')
        throw error
      }
    )
  }
}

function authenticateLiveSession(
  candidate: LiveAuthenticateInput
): Effect.Effect<AuthenticatedLiveSession, Error, AgentBindings | BetterAuthService | WorkspaceAccessService> {
  return Effect.gen(function* () {
    const input = validateAuthenticateInput(candidate)
    const liveTokenSession = yield* resolveLiveTokenSession(input)

    if (liveTokenSession !== undefined) return liveTokenSession

    const actor = yield* resolveBearerActor(input.token)
    const workspaceId = requestedWorkspaceId(actor, input.workspaceId)
    const workspaceAccess = yield* WorkspaceAccessService

    requireTokenWorkspaceCompatibility(actor, workspaceId)
    const snapshot = yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)

    const sessionActor = actorWithWorkspace(actor, workspaceId, snapshot)
    const authorize = workspaceAuthorization(sessionActor, workspaceId)

    return {
      actor: sessionActor,
      workspaceId,
      clientKind: input.clientKind,
      authorize,
      ...(input.clientInstanceId === undefined ? undefined : { clientInstanceId: input.clientInstanceId })
    }
  })
}

function resolveLiveTokenSession(input: LiveAuthenticateInput) {
  return Effect.gen(function* () {
    if (!input.token.startsWith(LiveTokenPrefix)) return

    const { auth } = yield* BetterAuthService
    const token = input.token.slice(LiveTokenPrefix.length)

    const result = yield* Effect.tryPromise({
      try: () =>
        // SAFETY: better-auth does not export the plugin API and adapter types this call needs.
        (auth.api as BetterAuthJwtApi).verifyJWT?.({ body: { token } }) ??
        Promise.reject(new Error('JWT verification endpoint is unavailable')),
      catch: () => new ForbiddenError('Live authentication failed')
    })

    const payload = liveTokenPayload(result.payload)

    if (payload === undefined) return yield* new LiveUnauthorizedError('token_invalid')

    if (payload.exp <= Math.floor((yield* Clock.currentTimeMillis) / 1000))
      return yield* new LiveUnauthorizedError('token_expired')

    if (input.clientKind !== payload.clientKind) return yield* new LiveUnauthorizedError('token_client_kind_mismatch')

    if (input.workspaceId !== undefined && input.workspaceId !== payload.workspaceId)
      return yield* new LiveUnauthorizedError('token_workspace_mismatch')

    if (input.clientInstanceId === undefined) return yield* new LiveUnauthorizedError('client_instance_required')

    if (input.clientInstanceId !== payload.clientInstanceId)
      return yield* new LiveUnauthorizedError('client_instance_mismatch')

    const actor: ActorContext = {
      actorType: 'human',
      actorId: payload.sub,
      userId: payload.sub,
      workspaceId: payload.workspaceId,
      activeWorkspaceId: payload.workspaceId,
      credentialType: 'human_oauth'
    }

    const authorize = liveTokenAuthorization(payload, actor)
    yield* authorize()
    const workspaceAccess = yield* WorkspaceAccessService
    const snapshot = yield* workspaceAccess.requireWorkspaceMember(actor, payload.workspaceId)
    const sessionActor = actorWithWorkspace(actor, payload.workspaceId, snapshot)

    return {
      actor: sessionActor,
      workspaceId: payload.workspaceId,
      clientKind: payload.clientKind,
      authorize,
      clientInstanceId: payload.clientInstanceId
    }
  })
}

function liveTokenPayload(payload: BetterAuthJwtPayload | null): LiveTokenPayload | undefined {
  if (payload === null) return undefined

  if (payload.kitmanLiveTokenVersion !== 1) return undefined

  if (payload.clientKind !== 'web') return undefined

  if (!RuntimeType.isString(payload.sub) || payload.sub.length === 0) return undefined

  if (!RuntimeType.isString(payload.authSessionId) || payload.authSessionId.length === 0) return undefined

  if (!RuntimeType.isString(payload.sessionGeneration) || payload.sessionGeneration.length === 0) return undefined

  if (!RuntimeType.isString(payload.workspaceId) || payload.workspaceId.length === 0) return undefined

  if (!RuntimeType.isString(payload.clientInstanceId) || payload.clientInstanceId.length === 0) return undefined

  if (!RuntimeType.isNumber(payload.exp) || !Number.isSafeInteger(payload.exp)) return undefined

  if (payload.revocationState !== 'active') return undefined
  const permittedScope = liveTokenScope(payload.permittedScope)

  if (permittedScope === undefined || permittedScope.workspaceId !== payload.workspaceId) return undefined

  return {
    sub: payload.sub,
    kitmanLiveTokenVersion: 1,
    authSessionId: payload.authSessionId,
    sessionGeneration: payload.sessionGeneration,
    workspaceId: payload.workspaceId,
    clientKind: 'web',
    clientInstanceId: payload.clientInstanceId,
    exp: payload.exp,
    permittedScope,
    revocationState: 'active'
  }
}

/**
 * Workspace membership. Frame delivery may reuse a pass from within the watchdog interval: the frame's events were
 * access-checked as they were read, so delivery needs only the revocation fence. A check that runs forgets the last
 * pass first, so a failure is never reused.
 */
function workspaceAuthorization(actor: ActorContext, workspaceId: string): LiveAuthorization {
  let passedAt: number | undefined

  return (options = {}) =>
    Effect.gen(function* () {
      const nowMillis = yield* Clock.currentTimeMillis

      if (
        options.reuseRecentMembership === true &&
        passedAt !== undefined &&
        nowMillis - passedAt < LiveSubscriptionWatchdogIntervalMs
      )
        return

      passedAt = undefined
      const workspaceAccess = yield* WorkspaceAccessService
      yield* workspaceAccess.requireWorkspaceMember(actor, workspaceId)
      passedAt = nowMillis
    }).pipe(
      Effect.catchIf(
        error => error instanceof ForbiddenError,
        () => Effect.fail(new LiveUnauthorizedError('scope_unauthorized'))
      )
    )
}

function liveTokenAuthorization(payload: LiveTokenPayload, actor: ActorContext): LiveAuthorization {
  const membership = workspaceAuthorization(actor, payload.workspaceId)
  let sessionAdapter: BetterAuthSessionAdapter | undefined
  let cachedSession: { readonly checkedAt: number; readonly session: LiveAuthSession } | undefined
  const refreshPermit = Semaphore.makeUnsafe(1)
  let authorizationPoison: LiveUnauthorizedError | undefined

  const poison = (reason: LiveUnauthorizedReason) => {
    authorizationPoison ??= new LiveUnauthorizedError(reason)
  }

  const poisonAndGet = (reason: LiveUnauthorizedReason) => {
    poison(reason)

    return authorizationPoison ?? new LiveUnauthorizedError(reason)
  }

  const refreshSession = <AuthType>(auth: AuthType, nowMillis: number) =>
    refreshPermit.withPermit(
      Effect.gen(function* () {
        if (authorizationPoison !== undefined) return

        sessionAdapter ??= createBetterAuthSessionAdapter(auth)

        const session =
          sessionAdapter === undefined
            ? undefined
            : yield* sessionAdapter
                .lookupById(payload.sub, payload.authSessionId)
                .pipe(Effect.orElseSucceed(() => undefined))

        if (session === undefined || session.expiresAt.getTime() <= nowMillis) {
          poison('session_revoked')

          return
        }

        if (sessionGeneration(session) !== payload.sessionGeneration) {
          poison('session_generation_changed')

          return
        }

        cachedSession = { checkedAt: nowMillis, session }

        return session
      })
    )

  return (options = {}) =>
    Effect.gen(function* () {
      if (authorizationPoison !== undefined) return yield* authorizationPoison

      if (payload.revocationState !== 'active') return yield* poisonAndGet('session_revoked')

      const nowMillis = yield* Clock.currentTimeMillis

      if (payload.exp <= Math.floor(nowMillis / 1000)) return yield* poisonAndGet('token_expired')

      let currentSession: LiveAuthSession | undefined
      const forceRefresh = options.forceRefresh === true

      const cacheFresh =
        cachedSession !== undefined && nowMillis - cachedSession.checkedAt < LiveSubscriptionWatchdogIntervalMs

      if (!forceRefresh && cacheFresh) {
        currentSession = cachedSession?.session
      } else {
        const { auth } = yield* BetterAuthService
        currentSession = yield* refreshSession(auth, nowMillis)
      }

      if (authorizationPoison !== undefined) return yield* Effect.fail(authorizationPoison)

      if (currentSession === undefined || currentSession.expiresAt.getTime() <= nowMillis)
        return yield* poisonAndGet('session_revoked')

      if (sessionGeneration(currentSession) !== payload.sessionGeneration)
        return yield* poisonAndGet('session_generation_changed')

      yield* membership(options)

      if (authorizationPoison !== undefined) return yield* Effect.fail(authorizationPoison)
    })
}

function createBetterAuthSessionAdapter<AuthType>(auth: AuthType): BetterAuthSessionAdapter | undefined {
  let contextPromise: Promise<BetterAuthSessionContext> | undefined

  try {
    // SAFETY: better-auth does not export the plugin API and adapter types this call needs.
    contextPromise = (auth as { readonly $context?: Promise<BetterAuthSessionContext> }).$context
  } catch {
    return undefined
  }

  if (contextPromise === undefined) return undefined
  const sessionContext = contextPromise

  return {
    lookupById: (userId, sessionId) =>
      Effect.gen(function* () {
        const context = yield* Effect.tryPromise({ try: () => sessionContext, catch: toApiError })
        const adapter = context.adapter

        if (context.version !== BetterAuthPrivateSessionAdapterVersion || adapter === undefined)
          return yield* new InternalError({ message: 'Unsupported Better Auth private session adapter' })

        const rawSession = yield* Effect.tryPromise({
          try: () =>
            adapter.findOne({
              model: 'session',
              where: [
                { field: 'id', value: sessionId },
                { field: 'userId', value: userId }
              ]
            }),
          catch: toApiError
        })

        const session = rawSession === null ? undefined : normalizeLiveAuthSession(rawSession)

        return session?.userId === userId ? session : undefined
      })
  }
}

function normalizeLiveAuthSession<ValueObject extends object>(value: ValueObject): LiveAuthSession | undefined {
  const id = stringProperty(value, 'id')
  const userId = stringProperty(value, 'userId')
  const updatedAt = dateProperty(property(value, 'updatedAt'))
  const expiresAt = dateProperty(property(value, 'expiresAt'))

  if (id === undefined || userId === undefined || updatedAt === undefined || expiresAt === undefined) return undefined

  return { id, userId, updatedAt, expiresAt }
}

function sessionGeneration(session: LiveAuthSession) {
  // Better Auth persists updatedAt; binding its exact value makes generation changes revoke the token.
  return session.updatedAt.toISOString()
}

function liveTokenScope<ValueType>(value: ValueType): LiveTokenScope | undefined {
  const scope = objectValue(value)
  const kind = property(scope, 'kind')
  const workspaceId = stringProperty(scope, 'workspaceId')

  if (kind !== 'workspace' || workspaceId === undefined) return undefined

  return { kind: 'workspace', workspaceId }
}

function requireLiveScope(input: LiveScopedInput, workspaceId: string) {
  const requestedWorkspaceId = input.scope.workspaceId

  if (requestedWorkspaceId !== undefined && requestedWorkspaceId !== workspaceId)
    return Effect.fail(new LiveUnauthorizedError('scope_unauthorized'))

  return Effect.void
}

type LiveInvalidation = (cause: Error) => Effect.Effect<void, Error>

type LiveSessionWatchdog = {
  readonly watch: (
    invalidate: LiveInvalidation
  ) => Effect.Effect<void, never, AgentBindings | BetterAuthService | WorkspaceAccessService>
  readonly unwatch: (invalidate: LiveInvalidation) => void
}

/**
 * Rechecks a live session's authorization every interval while it has subscriptions. They all share its auth session
 * and Workspace, so one check covers every one, and a failed check invalidates them all.
 */
function createLiveSessionWatchdog(authorize: LiveAuthorization, telemetry?: Telemetry): LiveSessionWatchdog {
  const watched = new Set<LiveInvalidation>()
  let running = false

  const check = authorize({ forceRefresh: true }).pipe(
    // A check that dies fails closed too; left to end the loop, it would leave `running` set and these unchecked.
    Effect.catchDefect(defect =>
      Effect.andThen(
        Effect.logError('live_authorization_check_died', Cause.pretty(Cause.die(defect))),
        Effect.fail(new InternalError({ message: 'Live authorization check failed', cause: defect }))
      )
    ),
    Effect.catch(error =>
      Effect.sync(() =>
        telemetry?.log('live.subscription.authorization_failed', {
          reason_code: error instanceof LiveUnauthorizedError ? error.reasonCode : 'authorization_check_failed'
        })
      ).pipe(
        Effect.andThen(Effect.forEach([...watched], invalidate => Effect.ignore(invalidate(error)), { discard: true }))
      )
    )
  )

  // Stopping and the emptiness test happen in one synchronous step, so a subscription watched meanwhile restarts it.
  const loop: Effect.Effect<void, never, AgentBindings | BetterAuthService | WorkspaceAccessService> = Effect.sleep(
    LiveSubscriptionWatchdogIntervalMs
  ).pipe(
    Effect.andThen(
      Effect.suspend(() => {
        if (watched.size > 0) return Effect.andThen(check, loop)
        running = false

        return Effect.void
      })
    )
  )

  return {
    watch: invalidate =>
      Effect.suspend(() => {
        watched.add(invalidate)

        if (running) return Effect.void
        running = true

        return Effect.asVoid(Effect.forkDetach(Effect.provideService(loop, CurrentWork, 'live.authorization.check')))
      }),
    unwatch: invalidate => {
      watched.delete(invalidate)
    }
  }
}

function createLiveSubscriptionLifecycle(
  authorize: LiveAuthorization,
  watchdog: LiveSessionWatchdog,
  workspaceId: string,
  input: LiveScopedInput,
  disposeUnderlying: Effect.Effect<void, Error>,
  telemetry?: Telemetry
): LiveSubscriptionLifecycle {
  let disposed = false
  let invalidationError: LiveUnauthorizedError | undefined

  const dispose = Effect.suspend(() => {
    if (disposed) return Effect.void
    disposed = true
    watchdog.unwatch(invalidate)

    return disposeUnderlying
  })

  const invalidate: LiveInvalidation = cause =>
    Effect.suspend(() => {
      if (disposed || invalidationError !== undefined) return Effect.void

      invalidationError = cause instanceof LiveUnauthorizedError ? cause : new LiveUnauthorizedError('session_revoked')

      return dispose
    })

  const checkNow = (forceRefresh = false) =>
    Effect.suspend(() => {
      if (disposed) return invalidationError === undefined ? Effect.void : Effect.fail(invalidationError)

      return authorize({ forceRefresh }).pipe(
        Effect.andThen(requireLiveScope(input, workspaceId)),
        Effect.tapError(error =>
          Effect.sync(() =>
            telemetry?.log('live.subscription.authorization_failed', {
              reason_code: error instanceof LiveUnauthorizedError ? error.reasonCode : 'authorization_check_failed'
            })
          ).pipe(Effect.andThen(invalidate(error)))
        )
      )
    })

  const start = Effect.suspend(() => (disposed ? Effect.void : watchdog.watch(invalidate)))

  return {
    checkNow,
    start,
    admissionError: () => invalidationError ?? (disposed ? new LiveUnauthorizedError('session_revoked') : undefined),
    invalidate,
    dispose
  }
}

function guardedLiveDelivery<Value>(
  run: RunEffect<LiveRequirements>,
  authorize: LiveAuthorization,
  workspaceId: string,
  input: LiveScopedInput,
  deliver: (value: Value) => void | Promise<void>,
  lifecycle: LiveSubscriptionLifecycle
) {
  const admitted = Effect.suspend(() => {
    const refused = lifecycle.admissionError()

    return refused === undefined ? Effect.void : Effect.fail(refused)
  })

  return (value: Value) =>
    run(
      admitted.pipe(
        Effect.andThen(authorize({ reuseRecentMembership: true })),
        Effect.andThen(requireLiveScope(input, workspaceId)),
        Effect.andThen(
          Effect.tryPromise({
            // The admission fence and the delivery call run in one synchronous turn. A watchdog that observes
            // revocation before admission sets invalidationError; an already admitted delivery may finish.
            try: () => {
              const refused = lifecycle.admissionError()

              if (refused !== undefined) throw refused

              return Promise.resolve(deliver(value))
            },
            catch: toApiError
          })
        ),
        Effect.tapError(error =>
          error instanceof ForbiddenError ? Effect.ignore(lifecycle.invalidate(error)) : Effect.void
        ),
        Effect.provideService(CurrentWork, 'live.deliver')
      )
    )
}

function objectValue<ValueType>(value: ValueType): object | undefined {
  return RuntimeType.isObject(value) && value !== null ? value : undefined
}

function property<ValueObject extends object>(value: ValueObject | undefined, key: string) {
  if (value === undefined || !(key in value)) return

  return Object.getOwnPropertyDescriptor(value, key)?.value
}

function stringProperty<ValueObject extends object>(value: ValueObject | undefined, key: string) {
  const candidate = property(value, key)

  return RuntimeType.isString(candidate) && candidate.length > 0 ? candidate : undefined
}

function dateProperty<ValueType>(value: ValueType) {
  let date: Date | undefined

  if (RuntimeType.isString(value)) date = toDate(value)
  else if (RuntimeType.isNumber<unknown>(value)) date = toDate(value)
  else if (
    RuntimeType.isObject(value) &&
    value !== null &&
    'getTime' in value &&
    RuntimeType.isFunction(value.getTime)
  ) {
    const timestamp = value.getTime()

    if (RuntimeType.isNumber(timestamp)) date = toDate(timestamp)
  }

  return date !== undefined && !Number.isNaN(date.getTime()) ? date : undefined
}

function validateAuthenticateInput(candidate: LiveAuthenticateInput): LiveAuthenticateInput {
  if (!LiveAuthenticateInputValidator(candidate)) throw new BadRequestError('Invalid live authentication input')

  return candidate
}

function validateSessionUpdateCreateInput(candidate: SessionUpdateCreate): SessionUpdateCreate {
  if (!SessionUpdateCreateInputValidator(candidate)) throw new BadRequestError('Invalid SessionUpdate create input')

  return candidate
}

function validateSessionEndInput(candidate: SessionEnd): SessionEnd {
  if (!SessionEndInputValidator(candidate)) throw new BadRequestError('Invalid Session end input')

  return candidate
}

function validateSessionId(sessionId: string) {
  if (!RuntimeType.isString(sessionId) || sessionId.length === 0) throw new BadRequestError('Session id is required')

  return sessionId
}

function bearerHeaders(token: string) {
  return new Headers({
    authorization: /^Bearer\s+\S+/i.test(token) ? token : `Bearer ${token}`
  })
}

function resolveBearerActor(token: string) {
  return Effect.gen(function* () {
    const { auth } = yield* BetterAuthService
    const headers = bearerHeaders(token)

    const agentSession = yield* Effect.tryPromise({
      try: () => auth.api.getAgentSession({ headers }),
      catch: () => new ForbiddenError('Live authentication failed')
    }).pipe(Effect.orElseSucceed(() => null))

    const agentActor = yield* agentSessionActor(agentSession, headers).pipe(
      Effect.mapError(() => new ForbiddenError('Live authentication failed'))
    )

    if (agentActor !== null) return agentActor

    const oauth2UserInfo = auth.api?.oauth2UserInfo

    if (oauth2UserInfo !== undefined) {
      const userInfo = yield* Effect.tryPromise({
        try: () => oauth2UserInfo({ headers }),
        catch: () => new ForbiddenError('Live authentication failed')
      }).pipe(Effect.orElseSucceed(() => null))

      const humanActor = oauthUserInfoToActorContext(userInfo)

      if (humanActor !== null) return humanActor
    }

    return yield* new ForbiddenError('Live authentication failed')
  })
}

function requestedWorkspaceId(actor: ActorContext, workspaceId: string | undefined) {
  const resolved = workspaceId ?? actor.activeWorkspaceId ?? actor.workspaceId

  if (resolved === undefined) throw new ForbiddenError('Live authentication requires a Workspace')

  return resolved
}

function requireTokenWorkspaceCompatibility(actor: ActorContext, workspaceId: string) {
  if (actor.workspaceId !== undefined && actor.workspaceId !== workspaceId)
    throw new ForbiddenError('Workspace membership required')

  if (actor.activeWorkspaceId !== undefined && actor.activeWorkspaceId !== workspaceId)
    throw new ForbiddenError('Workspace membership required')
}

function actorWithWorkspace(actor: ActorContext, workspaceId: string, snapshot: WorkspaceAccessSnapshot): ActorContext {
  const workspaceFields = { workspaceId, activeWorkspaceId: workspaceId }

  if (actor.actorType === 'agent') return { ...actor, ...workspaceFields }

  const workspaceRole = snapshot.workspaceRole ?? actor.workspaceRole

  return { ...actor, ...workspaceFields, ...(workspaceRole === undefined ? undefined : { workspaceRole }) }
}

function liveFailureReasonCode<ErrorType>(error: ErrorType) {
  const code =
    error !== null && RuntimeType.isObject(error) && 'code' in error && RuntimeType.isString(error.code)
      ? error.code.toLowerCase()
      : undefined

  if (
    code === 'cursor_expired' ||
    code === 'bad_request' ||
    code === 'forbidden' ||
    code === 'not_found' ||
    code === 'unauthorized'
  )
    return code

  return 'live_operation_failed'
}
