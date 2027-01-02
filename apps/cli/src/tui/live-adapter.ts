import type {
  LiveAckInput,
  LiveEvent,
  LiveScope,
  LiveSubscribeInput,
  Task,
  TaskDependencyTaskReference,
  TaskDependencyView
} from '@kitman/core'
import {
  applyLiveEvents,
  createLiveProjectionState,
  orderedLiveEvents,
  type LiveConnectionState,
  type LiveEventSink,
  type LiveProjectionState,
  type ManagedLiveSubscription
} from '@kitman/live'
import * as Effect from 'effect/Effect'
import * as Semaphore from 'effect/Semaphore'
import { CliError } from '../errors'

export type TuiLiveConnectionState = LiveConnectionState

export type TuiLiveClient = {
  readonly state: LiveConnectionState
  readonly connect: () => Promise<void>
  readonly subscribe: (input: LiveSubscribeInput, sink: LiveEventSink) => Promise<ManagedLiveSubscription>
  readonly ack: (input: LiveAckInput) => Promise<void>
  readonly disconnect: () => Promise<void>
}

export type TuiLiveSnapshot = {
  readonly state: TuiLiveConnectionState
  readonly projections: LiveProjectionState
  readonly subscriptionScopes: readonly LiveScope[]
}

export type TuiLiveConnectInput = {
  readonly workspaceId: string
  readonly teamId: string
  readonly onStateChange: (state: TuiLiveConnectionState) => void
  readonly onEvents: (events: readonly LiveEvent[], snapshot: TuiLiveSnapshot) => void
}

type TuiLiveSyncInput = {
  readonly workspaceId: string
  readonly teamId: string
  readonly selectedTask?: Pick<Task, 'id' | 'workspaceId' | 'teamId'> | undefined
  readonly dependencies?: readonly TaskDependencyView[] | undefined
  readonly contextPackIds?: readonly string[] | undefined
}

export type TuiLiveAdapter = {
  readonly state: () => TuiLiveConnectionState
  readonly snapshot: () => TuiLiveSnapshot
  readonly sync: (input: TuiLiveSyncInput) => Effect.Effect<void, CliError>
  readonly dispose: Effect.Effect<void, CliError>
}

type TuiLiveAdapterOptions = {
  readonly client: TuiLiveClient
  readonly onStateChange: (state: TuiLiveConnectionState) => void
  readonly onEvents: (events: readonly LiveEvent[], snapshot: TuiLiveSnapshot) => void
}

type SubscriptionRecord = {
  readonly key: string
  readonly scope: LiveScope
  subscription: ManagedLiveSubscription | undefined
  pendingAckEventIds: string[]
}

export function createTuiLiveAdapter(options: TuiLiveAdapterOptions): TuiLiveAdapter {
  return new DefaultTuiLiveAdapter(options)
}

export function buildTuiLiveScopes(input: TuiLiveSyncInput): readonly LiveScope[] {
  const scopes: LiveScope[] = []
  const keys = new Set<string>()
  addScope(scopes, keys, { kind: 'workspace', workspaceId: input.workspaceId })
  addScope(scopes, keys, { kind: 'team', workspaceId: input.workspaceId, teamId: input.teamId })

  if (input.selectedTask !== undefined) {
    addScope(scopes, keys, {
      kind: 'task',
      workspaceId: input.selectedTask.workspaceId,
      taskId: input.selectedTask.id
    })
  }

  for (const dependency of input.dependencies ?? []) {
    addDependencyTaskScope(scopes, keys, input.workspaceId, dependency.dependentTask)
    addDependencyTaskScope(scopes, keys, input.workspaceId, dependency.blockingTask)
  }

  for (const contextPackId of input.contextPackIds ?? []) {
    addScope(scopes, keys, {
      kind: 'context_pack',
      workspaceId: input.workspaceId,
      teamId: input.teamId,
      contextPackId
    })
  }

  return scopes
}

/** A live client call; a rejection becomes a CliError with the same message. */
function live<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({
    try: operation,
    catch: error => new CliError({ message: error instanceof Error ? error.message : String(error) })
  })
}

class DefaultTuiLiveAdapter implements TuiLiveAdapter {
  private stateValue: TuiLiveConnectionState = 'disconnected'
  private projections = createLiveProjectionState()
  private readonly subscriptions = new Map<string, SubscriptionRecord>()
  // Syncs run one at a time so subscription changes never interleave.
  private readonly syncPermit = Semaphore.makeUnsafe(1)
  private disposed = false

  constructor(private readonly options: TuiLiveAdapterOptions) {}

  state() {
    return this.stateValue
  }

  snapshot(): TuiLiveSnapshot {
    return {
      state: this.stateValue,
      projections: this.projections,
      subscriptionScopes: [...this.subscriptions.values()].map(record => record.scope)
    }
  }

  sync(input: TuiLiveSyncInput) {
    return this.syncPermit.withPermits(1)(this.syncNow(input))
  }

  get dispose() {
    return Effect.gen({ self: this }, function* () {
      this.disposed = true

      for (const record of this.subscriptions.values()) yield* this.close(record)

      this.subscriptions.clear()
      yield* live(() => this.options.client.disconnect())
      this.setState('disconnected')
    })
  }

  private syncNow(input: TuiLiveSyncInput) {
    return Effect.gen({ self: this }, function* () {
      if (this.disposed) return
      this.setState('connecting')
      yield* live(() => this.options.client.connect())

      if (this.disposed) return
      this.setState(this.options.client.state)

      const nextScopes = buildTuiLiveScopes(input)
      const nextKeys = new Set(nextScopes.map(liveScopeKey))

      for (const [key, record] of this.subscriptions) {
        if (nextKeys.has(key)) continue
        this.subscriptions.delete(key)
        yield* this.close(record)
      }

      for (const scope of nextScopes) {
        const key = liveScopeKey(scope)

        if (this.subscriptions.has(key)) continue

        if (this.disposed) return
        yield* this.subscribe(key, scope)
      }

      this.setState(this.options.client.state)
    })
  }

  private close(record: SubscriptionRecord) {
    const subscription = record.subscription

    return subscription === undefined ? Effect.void : live(() => subscription.close())
  }

  private subscribe(key: string, scope: LiveScope) {
    const record: SubscriptionRecord = { key, scope, subscription: undefined, pendingAckEventIds: [] }

    return Effect.gen({ self: this }, function* () {
      this.subscriptions.set(key, record)
      this.setState('replaying')

      // The live client calls the sink outside this fiber; deliveries run with this fiber's services.
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())

      record.subscription = yield* live(() =>
        this.options.client.subscribe(
          { scope },
          {
            deliver: event => runPromise(this.deliver(record, [event])),
            deliverBatch: events => runPromise(this.deliver(record, events)),
            ping: () => Promise.resolve()
          }
        )
      )

      yield* this.ackPending(record)
      this.setState(this.options.client.state)
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          this.subscriptions.delete(key)
          this.setState('degraded')
        })
      )
    )
  }

  private deliver(record: SubscriptionRecord, events: readonly LiveEvent[]) {
    return Effect.gen({ self: this }, function* () {
      const unseen = orderedLiveEvents(events).filter(event => this.projections.seenEventIds[event.id] !== true)
      this.projections = applyLiveEvents(this.projections, events)

      if (unseen.length > 0) this.options.onEvents(unseen, this.snapshot())
      yield* this.ack(
        record,
        events.map(event => event.id)
      )
    })
  }

  private ackPending(record: SubscriptionRecord) {
    const eventIds = record.pendingAckEventIds
    record.pendingAckEventIds = []

    return this.ack(record, eventIds)
  }

  /** Acks events once the subscription has an id; until then they wait in `pendingAckEventIds`. */
  private ack(record: SubscriptionRecord, eventIds: readonly string[]) {
    return Effect.gen({ self: this }, function* () {
      if (eventIds.length === 0) return
      const subscriptionId = record.subscription?.subscriptionId

      if (subscriptionId === undefined || subscriptionId.length === 0) {
        record.pendingAckEventIds.push(...eventIds)

        return
      }

      for (const eventId of eventIds) {
        yield* live(() => this.options.client.ack({ scope: record.scope, subscriptionId, eventId }))
      }
    })
  }

  private setState(state: TuiLiveConnectionState) {
    if (this.stateValue === state) return
    this.stateValue = state
    this.options.onStateChange(state)
  }
}

function addDependencyTaskScope(
  scopes: LiveScope[],
  keys: Set<string>,
  workspaceId: string,
  task: TaskDependencyTaskReference
) {
  if (task.redacted) return
  addScope(scopes, keys, { kind: 'task', workspaceId, taskId: task.taskId })
}

function addScope(scopes: LiveScope[], keys: Set<string>, scope: LiveScope) {
  const key = liveScopeKey(scope)

  if (keys.has(key)) return
  keys.add(key)
  scopes.push(scope)
}

function liveScopeKey(scope: LiveScope) {
  switch (scope.kind) {
    case 'workspace':
      return `workspace:${scope.workspaceId}`
    case 'team':
      return `team:${scope.workspaceId}:${scope.teamId}`
    case 'task':
      return `task:${scope.workspaceId}:${scope.taskId}`
    case 'session':
      return `session:${scope.workspaceId}:${scope.teamId}:${scope.taskId}:${scope.sessionId}`
    case 'step_attempt':
      return `step_attempt:${scope.workspaceId}:${scope.stepAttemptId}`
    case 'memory':
      return `memory:${scope.workspaceId}:${scope.teamId ?? ''}:${scope.taskId ?? ''}:${scope.memoryId}`
    case 'context_pack':
      return `context_pack:${scope.workspaceId}:${scope.teamId ?? ''}:${scope.taskId ?? ''}:${scope.contextPackId}`
    case 'user':
      return `user:${scope.workspaceId}:${scope.userId}`
    case 'decision':
      return `decision:${scope.workspaceId}:${scope.decision.ref}:${scope.decision.id}`
  }
}
