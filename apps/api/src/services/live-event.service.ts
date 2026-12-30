import { guard } from '@kitman/core/schema'
import { encodeJsonStringSync } from '@kitman/core/json'
import * as Clock from 'effect/Clock'
import * as Match from 'effect/Match'
import { currentDate, parseDate, toDate, toIso } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  createId,
  findForbiddenLiveEventDataPath,
  LiveAckInput as LiveAckInputSchema,
  LiveCursorAckInput as LiveCursorAckInputSchema,
  LiveCursorReplayInput as LiveCursorReplayInputSchema,
  LiveCursorSubscribeInput as LiveCursorSubscribeInputSchema,
  LiveEvent as LiveEventSchema,
  LiveWebEvent as LiveWebEventSchema,
  LivePresencePublishInput as LivePresencePublishInputSchema,
  LivePresenceSubscribeInput as LivePresenceSubscribeInputSchema,
  LiveReplayInput as LiveReplayInputSchema,
  LiveSubscribeInput as LiveSubscribeInputSchema,
  getProcessTelemetry,
  type LiveAckInput,
  type LiveAckResult,
  type LiveCursor,
  type LiveFrame as LiveFrameValue,
  type LiveEvent,
  type LiveWebEvent,
  type LiveWebAckInput,
  type LiveWebAckResult as LiveWebAckResultValue,
  type LiveWebReplayInput as LiveWebReplayInputValue,
  type LiveWebReplayResult as LiveWebReplayResultValue,
  type LiveWebSubscribeInput as LiveWebSubscribeInputValue,
  type LivePresenceEntry,
  type LivePresenceMessage,
  type LivePresencePublishInput,
  type LivePresenceSubscribeInput,
  type LiveReplayInput,
  type LiveScope,
  type LiveSubscriptionRecoveryReason,
  type LiveSubscriptionStatus,
  type LiveSubscribeInput
} from '@kitman/core'
import {
  contextPacks,
  liveEvents,
  liveEventsCommitLock,
  stepAttempts,
  memories,
  teams,
  tasks,
  workSessions
} from '@kitman/db'
import { beforeCommit } from '@kitman/db/pg'
import { and, asc, desc, eq, gt, inArray, isNull, lte, or, type SQL, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import type * as Fiber from 'effect/Fiber'
import * as FiberSet from 'effect/FiberSet'
import * as Layer from 'effect/Layer'
import * as Schedule from 'effect/Schedule'
import * as Semaphore from 'effect/Semaphore'
import { teamReaderOf, type ActorContext } from '../auth/actor-context'
import { CurrentWork } from '../main-thread-watch'
import { isMemorySubjectScopeSql, memorySubjectReviewer, readableMemorySubject } from '@kitman/db/memory-reviewer'
import { BadRequestError, ForbiddenError, HttpError, InternalError, NotFoundError, toApiError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import {
  LiveEventFanoutService,
  type LiveEventFanoutLifecycleEvent,
  type LiveEventFanoutNotification,
  type LiveEventFanoutPresenceNotification
} from './live-event-fanout.service'
import { decisionAccess } from './decision-access'
import { createDbTaskAccessModule } from './task-access'
import {
  requireTeamContentAccessForActor,
  WorkspaceAccessService,
  type WorkspaceAccessSnapshot,
  teamContent
} from './workspace-access.service'

const LiveEventValidator = guard(LiveEventSchema)

const LiveWebEventValidator = guard(LiveWebEventSchema)

const LiveReplayInputValidator = guard(LiveReplayInputSchema)

const LiveCursorReplayInputValidator = guard(LiveCursorReplayInputSchema)

const LiveSubscribeInputValidator = guard(LiveSubscribeInputSchema)

const LiveCursorSubscribeInputValidator = guard(LiveCursorSubscribeInputSchema)

const LiveAckInputValidator = guard(LiveAckInputSchema)

const LiveCursorAckInputValidator = guard(LiveCursorAckInputSchema)

const LivePresencePublishInputValidator = guard(LivePresencePublishInputSchema)

const LivePresenceSubscribeInputValidator = guard(LivePresenceSubscribeInputSchema)

const MaxPublishedEventIds = 10_000

const MaxLiveEventInsertBatch = 1_000

const MaxPresenceMessages = 10_000

const MaxPresenceTtlMs = 120_000

const liveTelemetry = getProcessTelemetry('kitman-api')

type LiveEventServiceLimits = {
  readonly maxLegacyPending: number
  readonly maxWebPending: number
  readonly maxWebQueuedFrames: number
  readonly maxWebEmittedPairs: number
  readonly fanoutCatchupIntervalMs: number
  readonly maxLegacyInitialVisibleEvents: number
  readonly maxLegacyInitialScannedRows: number
  readonly maxLegacyInitialPages: number
}

const DefaultLiveEventServiceLimits: LiveEventServiceLimits = {
  maxLegacyPending: 500,
  maxWebPending: 500,
  maxWebQueuedFrames: 1_000,
  maxWebEmittedPairs: 1_000,
  // Keep periodic catchup infrequent while LISTEN is connected so idle websocket
  // clients do not drive unnecessary database polling.
  fanoutCatchupIntervalMs: 30_000,
  maxLegacyInitialVisibleEvents: 5_000,
  maxLegacyInitialScannedRows: 10_000,
  maxLegacyInitialPages: 10
}

let liveEventServiceLimits = DefaultLiveEventServiceLimits

type LiveEventServiceTestHooks = {
  readonly afterWebRegistrationBeforeReplay?: () => Promise<void> | void
  readonly beforeWebDrainRequest?: (eventId: string) => Promise<void> | void
  readonly beforeFanoutRead?: (eventId: string) => Promise<void> | void
  readonly beforeWebDrainReplay?: () => Promise<void> | void
  readonly beforeLegacyHeadCapture?: () => Promise<void> | void
  readonly beforeLegacyFromEventPositionLookup?: () => Promise<void> | void
}

let liveEventServiceTestHooks: LiveEventServiceTestHooks = {}

/** Test-only override for deterministic bounded-queue coverage. */
export function configureLiveEventServiceLimitsForTests(overrides: Partial<LiveEventServiceLimits>): () => void {
  const previous = liveEventServiceLimits
  liveEventServiceLimits = { ...previous, ...overrides }

  return () => {
    liveEventServiceLimits = previous
  }
}

/** Test-only hook captured when LiveEventServiceLive is constructed. */
export function configureLiveEventServiceTestHooksForTests(hooks: LiveEventServiceTestHooks): () => void {
  const previous = liveEventServiceTestHooks
  liveEventServiceTestHooks = hooks

  return () => {
    liveEventServiceTestHooks = previous
  }
}

export type LiveEventSink = {
  readonly deliver: (event: LiveEvent) => void | Promise<void>
}

export type LiveFrameSink = {
  readonly deliverFrame: (frame: LiveFrameValue) => void | Promise<void>
}

export type LiveFrameSubscriptionHandle = {
  readonly subscriptionId: string
  readonly frames: readonly LiveFrameValue[]
  readonly scannedThrough: LiveCursor
  readonly status: () => Effect.Effect<LiveSubscriptionStatus, never>
  readonly dispose: () => Effect.Effect<void, Error>
}

class LiveSnapshotRequiredError extends BadRequestError {
  override readonly code = 'LIVE_SNAPSHOT_REQUIRED' as const

  constructor() {
    super('Live subscription requires a fresh snapshot after bounded replay')
  }
}

class LiveCursorExpiredError extends BadRequestError {
  override readonly code = 'CURSOR_EXPIRED' as const

  constructor() {
    super('Live cursor has expired; request a fresh snapshot')
  }
}

export type LivePresenceSink = {
  readonly deliverPresence: (message: LivePresenceMessage) => void | Promise<void>
}

export type LiveSubscriptionHandle = {
  readonly subscriptionId: string
  readonly events: readonly LiveEvent[]
  readonly status: () => Effect.Effect<LiveSubscriptionStatus, never>
  readonly dispose: () => Effect.Effect<void, Error>
}

export type LivePresenceSubscriptionHandle = {
  readonly subscriptionId: string
  readonly entries: readonly LivePresenceEntry[]
  readonly dispose: () => Effect.Effect<void, Error>
}

export interface LiveEventServiceValue {
  readonly append: (event: LiveEvent) => Effect.Effect<LiveEvent, Error>
  readonly replay: (actor: ActorContext, input: LiveReplayInput) => Effect.Effect<readonly LiveEvent[], Error>
  readonly replayWeb?: (
    actor: ActorContext,
    input: LiveWebReplayInputValue
  ) => Effect.Effect<LiveWebReplayResultValue, Error>
  /** Validates an opaque cursor and its current authorization without exposing cursor internals. */
  readonly validateWebCursor?: (actor: ActorContext, input: LiveWebSubscribeInputValue) => Effect.Effect<void, Error>
  /** Authoritative current head, captured before a bounded read. */
  readonly currentWebHeadCursor?: Effect.Effect<LiveCursor, Error>
  readonly subscribe?: (
    actor: ActorContext,
    input: LiveSubscribeInput,
    sink: LiveEventSink
  ) => Effect.Effect<LiveSubscriptionHandle, Error>
  readonly subscribeWeb?: (
    actor: ActorContext,
    input: LiveWebSubscribeInputValue,
    sink: LiveFrameSink,
    owner?: string
  ) => Effect.Effect<LiveFrameSubscriptionHandle, Error>
  readonly ack?: (actor: ActorContext, input: LiveAckInput) => Effect.Effect<LiveAckResult, Error>
  readonly ackWeb?: (
    actor: ActorContext,
    input: LiveWebAckInput,
    owner?: string
  ) => Effect.Effect<LiveWebAckResultValue, Error>
  readonly publishPresence?: (
    actor: ActorContext,
    session: LivePresenceSession,
    input: LivePresencePublishInput
  ) => Effect.Effect<LivePresenceEntry, Error>
  readonly subscribePresence?: (
    actor: ActorContext,
    input: LivePresenceSubscribeInput,
    sink: LivePresenceSink
  ) => Effect.Effect<LivePresenceSubscriptionHandle, Error>
  readonly clearPresence?: (
    actor: ActorContext,
    workspaceId: string,
    session: LivePresenceSession,
    scope?: LiveScope
  ) => Effect.Effect<void, Error>
  readonly withTransaction: <A>(
    operation: (transaction: LiveEventTransaction) => Effect.Effect<A, Error>
  ) => Effect.Effect<A, Error>
}

export class LiveEventService extends Context.Service<LiveEventService, LiveEventServiceValue>()('LiveEventService') {}

type LiveEventRow = typeof liveEvents.$inferSelect

type DbTransactionCallback = Parameters<DbValue['transaction']>[0]

export type LiveEventTransactionDb = Parameters<DbTransactionCallback>[0]

export interface LiveEventTransaction {
  readonly db: LiveEventTransactionDb
  /** Queues the event; it is written when the operation succeeds, as the transaction's last write. */
  readonly append: (event: LiveEvent) => Effect.Effect<void, Error>
  readonly appendMany: (events: readonly LiveEvent[]) => Effect.Effect<void, Error>
}

type LivePresenceSession = {
  readonly clientKind: LivePresenceEntry['clientKind']
  readonly clientInstanceId?: string
}

function validateEvent(value: LiveEvent): LiveEvent {
  if (!LiveEventValidator(value)) throw new BadRequestError('Invalid live event envelope')

  const forbiddenPath = findForbiddenLiveEventDataPath(value.data, 'data', { allowCanonicalIds: true })

  if (forbiddenPath !== undefined)
    throw new BadRequestError(`Live event data contains forbidden secret-like field: ${forbiddenPath}`)

  if (Number.isNaN(parseDate(value.time)?.getTime() ?? Number.NaN)) throw new BadRequestError('Invalid live event time')

  return value
}

function validateReplayInput(value: LiveReplayInput): LiveReplayInput {
  if (!LiveReplayInputValidator(value)) throw new BadRequestError('Invalid live replay input')

  return value
}

function validateWebReplayInput(value: LiveWebReplayInputValue): LiveWebReplayInputValue {
  if (!LiveCursorReplayInputValidator(value)) throw new BadRequestError('Invalid web live replay input')

  return value
}

function validateSubscribeInput(value: LiveSubscribeInput): LiveSubscribeInput {
  if (!LiveSubscribeInputValidator(value)) throw new BadRequestError('Invalid live subscription input')

  return value
}

function validateWebSubscribeInput(value: LiveWebSubscribeInputValue): LiveWebSubscribeInputValue {
  if (!LiveCursorSubscribeInputValidator(value)) throw new BadRequestError('Invalid web live subscription input')

  return value
}

function validateAckInput(value: LiveAckInput): LiveAckInput {
  if (!LiveAckInputValidator(value)) throw new BadRequestError('Invalid live ack input')

  return value
}

function validateWebAckInput(value: LiveWebAckInput): LiveWebAckInput {
  if (!LiveCursorAckInputValidator(value)) throw new BadRequestError('Invalid web live ack input')

  return value
}

function validatePresencePublishInput(value: LivePresencePublishInput): LivePresencePublishInput {
  if (!LivePresencePublishInputValidator(value)) throw new BadRequestError('Invalid live presence publish input')
  const forbiddenPath = findForbiddenLiveEventDataPath(value.metadata ?? {}, 'metadata')

  if (forbiddenPath !== undefined)
    throw new BadRequestError(`Live presence metadata contains forbidden secret-like field: ${forbiddenPath}`)

  return value
}

function validatePresenceSubscribeInput(value: LivePresenceSubscribeInput): LivePresenceSubscribeInput {
  if (!LivePresenceSubscribeInputValidator(value)) throw new BadRequestError('Invalid live presence subscription input')

  return value
}

const LiveCursorVersion = 'v1.'

const LiveCursorRetentionMs = 7 * 24 * 60 * 60 * 1_000

const LiveDeliveryTimeoutMs = 5_000

const MaxWebReplayScan = 1_000

const MaxWebDrainScan = 200

const MaxPostgresBigint = 9_223_372_036_854_775_807n

type CommitPositionDatabase = Pick<DbValue, 'execute'>

function acquireLiveCommitLock(database: Partial<CommitPositionDatabase>) {
  const execute = RuntimeType.isFunction(database.execute) ? database.execute.bind(database) : undefined

  if (execute === undefined) return Effect.void

  // Bound idle transactions tightly so an abandoned transaction cannot hold the global commit lock
  // or commit a row after its cursor history has expired. One statement sets it and takes the lock.
  return Effect.asVoid(
    execute(
      sql`select set_config('idle_in_transaction_session_timeout', '60000', true), pg_advisory_xact_lock(hashtextextended(${liveEventsCommitLock}, 0))`
    )
  )
}

function cursorForPosition(position: bigint): LiveCursor {
  if (position < 0n || position > MaxPostgresBigint) throw new BadRequestError('Invalid live cursor')

  return `${LiveCursorVersion}${Buffer.from(position.toString(), 'utf8').toString('base64url')}`
}

function positionFromCursor(cursor: LiveCursor): bigint {
  if (!cursor.startsWith(LiveCursorVersion)) throw new BadRequestError('Invalid live cursor')

  const encoded = cursor.slice(LiveCursorVersion.length)

  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new BadRequestError('Invalid live cursor')

  let decoded: string

  try {
    decoded = Buffer.from(encoded, 'base64url').toString('utf8')
  } catch {
    throw new BadRequestError('Invalid live cursor')
  }

  if (Buffer.from(decoded, 'utf8').toString('base64url') !== encoded) throw new BadRequestError('Invalid live cursor')

  if (!/^(0|[1-9][0-9]*)$/.test(decoded)) throw new BadRequestError('Invalid live cursor')

  try {
    const position = BigInt(decoded)

    if (position < 0n || position > MaxPostgresBigint) throw new Error('out of range')

    return position
  } catch {
    throw new BadRequestError('Invalid live cursor')
  }
}

function compareLiveEventPositions(
  left: { readonly id: string; readonly cursor?: LiveCursor },
  right: { readonly id: string; readonly cursor?: LiveCursor }
) {
  if (left.cursor === undefined || right.cursor === undefined) return left.id.localeCompare(right.id)
  const leftPosition = positionFromCursor(left.cursor)
  const rightPosition = positionFromCursor(right.cursor)

  if (leftPosition < rightPosition) return -1

  if (leftPosition > rightPosition) return 1

  return 0
}

function actorTypeValue(value: string | null): LiveEvent['actortype'] | undefined {
  if (value === 'human' || value === 'delegated_agent' || value === 'agent') return value

  return undefined
}

function toLiveEvent(row: LiveEventRow): LiveEvent {
  const actortype = actorTypeValue(row.actorType)

  return {
    id: row.id,
    specversion: '1.0',
    type: row.type,
    source: row.source,
    ...(row.subject === null ? undefined : { subject: row.subject }),
    time: row.createdAt.toISOString(),
    datacontenttype: 'application/json',
    workspaceid: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamid: row.teamId }),
    ...(row.taskId === null ? undefined : { taskid: row.taskId }),
    ...(row.sessionId === null ? undefined : { sessionid: row.sessionId }),
    ...(row.stepAttemptId === null ? undefined : { loopstepattemptid: row.stepAttemptId }),
    ...(row.agentIdentityId === null ? undefined : { agentidentityid: row.agentIdentityId }),
    ...(row.memoryId === null ? undefined : { memoryid: row.memoryId }),
    ...(row.contextPackId === null ? undefined : { contextpackid: row.contextPackId }),
    ...(row.actorId === null ? undefined : { actorid: row.actorId }),
    ...(actortype === undefined ? undefined : { actortype }),
    ...(row.commitPosition <= 0n ? undefined : { cursor: cursorForPosition(row.commitPosition) }),
    ...(row.invalidationKeys === null ? undefined : { keys: row.invalidationKeys }),
    data: row.dataJson
  }
}

/** None for an event the browser contract does not know, such as one an older version of Kitman stored. */
function toLiveWebEvent(row: LiveEventRow): LiveWebEvent | undefined {
  const event = toLiveEvent(row)

  return LiveWebEventValidator(event) ? event : undefined
}

function combineConditions(first: SQL, ...rest: (SQL | undefined)[]) {
  return and(first, ...rest) ?? first
}

function replayAfterCondition(after: LiveEventRow | undefined) {
  if (after === undefined) return

  return or(
    gt(liveEvents.createdAt, after.createdAt),
    combineConditions(eq(liveEvents.createdAt, after.createdAt), gt(liveEvents.id, after.id))
  )
}

/** Events addressed to one person, or to one decision, are left out of every scope but that person's or decision's own. */
function scopeWhere(scope: LiveScope) {
  return combineConditions(
    scopeTargetWhere(scope),
    scope.kind === 'user' ? eq(liveEvents.recipientUserId, scope.userId) : isNull(liveEvents.recipientUserId),
    scope.kind === 'decision' ? eq(liveEvents.decisionId, scope.decision.id) : isNull(liveEvents.decisionId)
  )
}

function scopeTargetWhere(scope: LiveScope) {
  switch (scope.kind) {
    case 'workspace':
      return eq(liveEvents.workspaceId, scope.workspaceId)
    case 'team':
      return combineConditions(eq(liveEvents.workspaceId, scope.workspaceId), eq(liveEvents.teamId, scope.teamId))
    case 'task':
      return combineConditions(eq(liveEvents.workspaceId, scope.workspaceId), eq(liveEvents.taskId, scope.taskId))
    case 'session':
      return combineConditions(
        eq(liveEvents.workspaceId, scope.workspaceId),
        scope.teamId === undefined ? isNull(liveEvents.teamId) : eq(liveEvents.teamId, scope.teamId),
        eq(liveEvents.taskId, scope.taskId),
        eq(liveEvents.sessionId, scope.sessionId)
      )
    case 'step_attempt':
      return combineConditions(
        eq(liveEvents.workspaceId, scope.workspaceId),
        eq(liveEvents.stepAttemptId, scope.stepAttemptId)
      )
    case 'memory':
      return combineConditions(
        eq(liveEvents.workspaceId, scope.workspaceId),
        eq(liveEvents.memoryId, scope.memoryId),
        scope.teamId === undefined ? undefined : eq(liveEvents.teamId, scope.teamId),
        scope.taskId === undefined ? undefined : eq(liveEvents.taskId, scope.taskId)
      )
    case 'context_pack':
      return combineConditions(
        eq(liveEvents.workspaceId, scope.workspaceId),
        eq(liveEvents.contextPackId, scope.contextPackId),
        scope.teamId === undefined ? undefined : eq(liveEvents.teamId, scope.teamId),
        scope.taskId === undefined ? undefined : eq(liveEvents.taskId, scope.taskId)
      )

    case 'user':
      return eq(liveEvents.workspaceId, scope.workspaceId)
    case 'decision':
      return combineConditions(
        eq(liveEvents.workspaceId, scope.workspaceId),
        eq(liveEvents.decisionRef, scope.decision.ref)
      )
  }
}

/** Whether `scopeTargetWhere` can match the event; only the Workspace, Team and Task scopes are told apart. */
function mayBeInScope(scope: LiveScope, event: LiveEvent) {
  if (event.workspaceid !== scope.workspaceId) return false

  switch (scope.kind) {
    case 'team':
      return event.teamid === scope.teamId
    case 'task':
      return event.taskid === scope.taskId
    default:
      return true
  }
}

function scopeContains(container: LiveScope, candidate: LiveScope) {
  if (container.workspaceId !== candidate.workspaceId) return false

  switch (container.kind) {
    case 'workspace':
      return candidate.kind !== 'decision'
    case 'team':
      return 'teamId' in candidate && candidate.teamId === container.teamId
    case 'task':
      return candidate.kind === 'task' && candidate.taskId === container.taskId
    case 'session':
      return (
        candidate.kind === 'session' &&
        candidate.teamId === container.teamId &&
        candidate.taskId === container.taskId &&
        candidate.sessionId === container.sessionId
      )
    case 'step_attempt':
      return candidate.kind === 'step_attempt' && candidate.stepAttemptId === container.stepAttemptId
    case 'memory':
      return candidate.kind === 'memory' && candidate.memoryId === container.memoryId
    case 'context_pack':
      return candidate.kind === 'context_pack' && candidate.contextPackId === container.contextPackId
    case 'user':
      return candidate.kind === 'user' && candidate.userId === container.userId
    case 'decision':
      return (
        candidate.kind === 'decision' &&
        candidate.decision.ref === container.decision.ref &&
        candidate.decision.id === container.decision.id
      )
  }
}

function presenceKey(actor: ActorContext, session: LivePresenceSession, input: LivePresencePublishInput) {
  return [
    actor.actorType,
    actor.actorId,
    session.clientKind,
    session.clientInstanceId ?? 'client',
    input.scope.kind,
    scopeIdentity(input.scope),
    input.subjectId ?? 'subject'
  ].join(':')
}

function presenceEntryKey(entry: LivePresenceEntry) {
  return [
    entry.actorType,
    entry.actorId,
    entry.clientKind,
    entry.clientInstanceId ?? 'client',
    entry.scope.kind,
    scopeIdentity(entry.scope),
    entry.subjectId ?? 'subject'
  ].join(':')
}

function presenceEntryBelongsToSession(entry: LivePresenceEntry, actor: ActorContext, session: LivePresenceSession) {
  return (
    entry.actorType === actor.actorType &&
    entry.actorId === actor.actorId &&
    entry.clientKind === session.clientKind &&
    entry.clientInstanceId === session.clientInstanceId
  )
}

function scopeIdentity(scope: LiveScope) {
  switch (scope.kind) {
    case 'workspace':
      return scope.workspaceId
    case 'team':
      return `${scope.workspaceId}:${scope.teamId}`
    case 'task':
      return `${scope.workspaceId}:${scope.teamId ?? ''}:${scope.taskId}`
    case 'session':
      return `${scope.workspaceId}:${scope.teamId ?? ''}:${scope.taskId}:${scope.sessionId}`
    case 'step_attempt':
      return `${scope.workspaceId}:${scope.stepAttemptId}`
    case 'memory':
      return `${scope.workspaceId}:${scope.memoryId}:${scope.teamId ?? ''}:${scope.taskId ?? ''}`
    case 'context_pack':
      return `${scope.workspaceId}:${scope.contextPackId}:${scope.teamId ?? ''}:${scope.taskId ?? ''}`
    case 'user':
      return `${scope.workspaceId}:${scope.userId}`
    case 'decision':
      return `${scope.workspaceId}:${scope.decision.ref}:${scope.decision.id}`
  }
}

type LiveAppendDatabase = Pick<DbValue, 'insert' | 'select'> & Partial<Pick<DbValue, 'execute' | 'transaction'>>

function liveEventInsertValues(event: LiveEvent): typeof liveEvents.$inferInsert {
  return {
    id: event.id,
    workspaceId: event.workspaceid,
    ...(event.teamid === undefined ? undefined : { teamId: event.teamid }),
    ...(event.taskid === undefined ? undefined : { taskId: event.taskid }),
    ...(event.sessionid === undefined ? undefined : { sessionId: event.sessionid }),
    ...(event.loopstepattemptid === undefined ? undefined : { stepAttemptId: event.loopstepattemptid }),
    ...(event.agentidentityid === undefined ? undefined : { agentIdentityId: event.agentidentityid }),
    ...(event.memoryid === undefined ? undefined : { memoryId: event.memoryid }),
    ...(event.contextpackid === undefined ? undefined : { contextPackId: event.contextpackid }),
    type: event.type,
    source: event.source,
    ...(event.subject === undefined ? undefined : { subject: event.subject }),
    dataJson: event.data,
    ...(event.keys === undefined ? undefined : { invalidationKeys: [...event.keys] }),
    ...(event.actortype === undefined ? undefined : { actorType: event.actortype }),
    ...(event.actorid === undefined ? undefined : { actorId: event.actorid }),
    createdAt: toDate(event.time)
  }
}

function appendWithDb(database: LiveAppendDatabase, candidate: LiveEvent) {
  return Effect.gen(function* () {
    const event = yield* Effect.try({
      try: () => validateEvent(candidate),
      catch: toApiError
    })

    // The scope reads never locked the rows they check, so they run before the lock every append waits on.
    yield* validateStoredEventScope(database, event)

    // The transaction-scoped advisory lock is deliberately acquired before the sequence-backed
    // position is assigned. The transaction retains it until commit or rollback, so a later
    // transaction cannot reserve a position and commit ahead of this one.
    yield* acquireLiveCommitLock(database)

    const [inserted] = yield* database.insert(liveEvents).values(liveEventInsertValues(event)).returning()

    if (!inserted) return yield* new InternalError({ message: 'Live event insert did not return a row' })

    return toLiveEvent(inserted)
  })
}

function insertValidatedEventsWithDb(database: LiveAppendDatabase, events: readonly LiveEvent[]) {
  return Effect.gen(function* () {
    yield* acquireLiveCommitLock(database)

    const inserted: LiveEventRow[] = []

    for (let offset = 0; offset < events.length; offset += MaxLiveEventInsertBatch) {
      const chunk = events.slice(offset, offset + MaxLiveEventInsertBatch)
      const insertedChunk = yield* database.insert(liveEvents).values(chunk.map(liveEventInsertValues)).returning()

      if (insertedChunk.length !== chunk.length)
        return yield* new InternalError({ message: 'Live event batch insert did not return every row' })
      inserted.push(...insertedChunk)
    }

    const insertedById = new Map(inserted.map(row => [row.id, row]))

    return events.map(event => {
      const row = insertedById.get(event.id)

      if (row === undefined) throw new InternalError({ message: 'Live event batch insert result is incomplete' })

      return toLiveEvent(row)
    })
  })
}

function validateManyForAppend(database: LiveAppendDatabase, candidates: readonly LiveEvent[]) {
  if (candidates.length === 0) return Effect.succeed<LiveEvent[]>([])

  return Effect.gen(function* () {
    const events = yield* Effect.forEach(candidates, candidate =>
      Effect.try({
        try: () => validateEvent(candidate),
        catch: toApiError
      })
    )

    yield* validateStoredEventScopes(database, events)

    return events
  })
}

function validateStoredEventScope(database: Pick<DbValue, 'select'>, event: LiveEvent) {
  return validateStoredEventScopes(database, [event])
}

/** Every append runs this, so it reads only the scope columns it compares. */
function validateStoredEventScopes(database: Pick<DbValue, 'select'>, events: readonly LiveEvent[]) {
  return Effect.gen(function* () {
    const teamIds = [...new Set(events.flatMap(event => (event.teamid === undefined ? [] : [event.teamid])))]

    const teamRows =
      teamIds.length === 0
        ? []
        : yield* database
            .select({ id: teams.id, workspaceId: teams.organizationId })
            .from(teams)
            .where(inArray(teams.id, teamIds))

    const teamById = new Map(teamRows.map(team => [team.id, team]))
    const taskIds = [...new Set(events.flatMap(event => (event.taskid === undefined ? [] : [event.taskid])))]

    const taskRows =
      taskIds.length === 0
        ? []
        : yield* database
            .select({ id: tasks.id, workspaceId: tasks.workspaceId })
            .from(tasks)
            .where(inArray(tasks.id, taskIds))

    const taskById = new Map(taskRows.map(task => [task.id, task]))
    const sessionIds = [...new Set(events.flatMap(event => (event.sessionid === undefined ? [] : [event.sessionid])))]

    const sessionRows =
      sessionIds.length === 0
        ? []
        : yield* database
            .select({
              id: workSessions.id,
              workspaceId: workSessions.workspaceId,
              teamId: workSessions.teamId,
              taskId: workSessions.taskId
            })
            .from(workSessions)
            .where(inArray(workSessions.id, sessionIds))

    const sessionById = new Map(sessionRows.map(session => [session.id, session]))

    const attemptIds = [
      ...new Set(events.flatMap(event => (event.loopstepattemptid === undefined ? [] : [event.loopstepattemptid])))
    ]

    const attemptRows =
      attemptIds.length === 0
        ? []
        : yield* database
            .select({
              id: stepAttempts.id,
              workspaceId: stepAttempts.workspaceId,
              teamId: stepAttempts.teamId,
              taskId: stepAttempts.taskId,
              sessionId: stepAttempts.sessionId
            })
            .from(stepAttempts)
            .where(inArray(stepAttempts.id, attemptIds))

    const attemptById = new Map(attemptRows.map(attempt => [attempt.id, attempt]))
    const memoryIds = [...new Set(events.flatMap(event => (event.memoryid === undefined ? [] : [event.memoryid])))]

    const memoryRows =
      memoryIds.length === 0
        ? []
        : yield* database
            .select({
              id: memories.id,
              workspaceId: memories.workspaceId,
              scopeType: memories.scopeType,
              scopeId: memories.scopeId
            })
            .from(memories)
            .where(inArray(memories.id, memoryIds))

    const memoryById = new Map(memoryRows.map(memory => [memory.id, memory]))

    const contextPackIds = [
      ...new Set(events.flatMap(event => (event.contextpackid === undefined ? [] : [event.contextpackid])))
    ]

    const contextPackRows =
      contextPackIds.length === 0
        ? []
        : yield* database
            .select({
              id: contextPacks.id,
              workspaceId: contextPacks.workspaceId,
              teamId: contextPacks.teamId,
              taskId: contextPacks.taskId
            })
            .from(contextPacks)
            .where(inArray(contextPacks.id, contextPackIds))

    const contextPackById = new Map(contextPackRows.map(contextPack => [contextPack.id, contextPack]))

    for (const event of events) {
      if (event.teamid !== undefined) {
        const team = teamById.get(event.teamid)

        if (!team || team.workspaceId !== event.workspaceid)
          return yield* new BadRequestError('Live event team scope is invalid')
      }

      if (event.taskid !== undefined) {
        const task = taskById.get(event.taskid)

        // A Run's Team can differ from its Task's.
        if (!task || task.workspaceId !== event.workspaceid)
          return yield* new BadRequestError('Live event task scope is invalid')
      }

      if (event.sessionid !== undefined) {
        if (event.taskid === undefined) return yield* new BadRequestError('Live event session scope requires taskid')
        const session = sessionById.get(event.sessionid)

        if (
          !session ||
          session.workspaceId !== event.workspaceid ||
          (session.teamId ?? undefined) !== event.teamid ||
          session.taskId !== event.taskid
        )
          return yield* new BadRequestError('Live event session scope is invalid')
      }

      if (event.loopstepattemptid !== undefined) {
        const attempt = attemptById.get(event.loopstepattemptid)

        if (!attempt || attempt.workspaceId !== event.workspaceid)
          return yield* new BadRequestError('Live event StepAttempt scope is invalid')

        if (event.teamid !== (attempt.teamId ?? undefined))
          return yield* new BadRequestError('Live event StepAttempt team scope is invalid')

        if (event.taskid !== attempt.taskId)
          return yield* new BadRequestError('Live event StepAttempt task scope is invalid')

        if (event.sessionid !== undefined && attempt.sessionId !== event.sessionid)
          return yield* new BadRequestError('Live event StepAttempt session scope is invalid')
      }

      if (event.memoryid !== undefined) {
        const memory = memoryById.get(event.memoryid)

        if (!memory || memory.workspaceId !== event.workspaceid)
          return yield* new BadRequestError('Live event Memory scope is invalid')

        if (memory.scopeType === 'team' && event.teamid !== memory.scopeId)
          return yield* new BadRequestError('Live event Memory team scope is invalid')

        if (memory.scopeType === 'task' && event.taskid !== memory.scopeId)
          return yield* new BadRequestError('Live event Memory task scope is invalid')
      }

      if (event.contextpackid !== undefined) {
        const contextPack = contextPackById.get(event.contextpackid)

        if (!contextPack || contextPack.workspaceId !== event.workspaceid)
          return yield* new BadRequestError('Live event ContextPack scope is invalid')

        if (event.teamid !== (contextPack.teamId ?? undefined))
          return yield* new BadRequestError('Live event ContextPack team scope is invalid')

        if (event.taskid !== contextPack.taskId)
          return yield* new BadRequestError('Live event ContextPack task scope is invalid')
      }
    }
  })
}

const webDelivery = 'delivering live events to a browser'

const eventCatchup = 'catching up on live events'

type LiveEventServiceConstruction = {
  readonly service: LiveEventServiceValue
  readonly fanoutSubscriptions: readonly { readonly dispose: () => Effect.Effect<void, Error> }[]
  readonly cleanup: () => Effect.Effect<void, never>
}

const withLiveEventFanoutLifetime = <E, R>(construction: Effect.Effect<LiveEventServiceConstruction, E, R>) =>
  Effect.map(
    Effect.acquireRelease(construction, resource =>
      Effect.gen(function* () {
        yield* resource.cleanup()
        yield* Effect.forEach(
          resource.fanoutSubscriptions,
          subscription =>
            subscription.dispose().pipe(
              Effect.catch(() =>
                Effect.sync(() => {
                  liveTelemetry.log('live.fanout.subscription_dispose_failed', { outcome: 'error' })
                })
              )
            ),
          { concurrency: 'unbounded' }
        )
      })
    ),
    resource => resource.service
  )

export const LiveEventServiceLive = Layer.effect(
  LiveEventService,
  // oxfmt-ignore
  withLiveEventFanoutLifetime(
    Effect.gen(function* () {
    const db = yield* Db
    const limits = liveEventServiceLimits
    const testHooks = liveEventServiceTestHooks
    const workspaceAccess = yield* WorkspaceAccessService
    const fanout = yield* LiveEventFanoutService
    const runFork = yield* FiberSet.makeRuntime<never, void, never>()

    const runBackground = (work: string, job: Effect.Effect<void>) =>
      runFork(Effect.provideService(job, CurrentWork, work))

    /** Starts `job` in the background and returns the Deferred that settles when it finishes. */
    const startCoalescedJob = (
      work: string,
      register: (done: Deferred.Deferred<void, Error>) => void,
      unregister: () => void,
      job: Effect.Effect<void, Error>
    ) => {
      const done = Deferred.makeUnsafe<void, Error>()
      register(done)
      runBackground(
        work,
        job.pipe(
          Effect.onExit(exit => Effect.andThen(Effect.sync(unregister), Deferred.done(done, exit))),
          Effect.ignore
        )
      )

      return done
    }

    const requireWorkspaceAccess = (actor: ActorContext, workspaceId: string) =>
      workspaceAccess.requireWorkspaceMember(actor, workspaceId)

    const requireTeamAccess = (actor: ActorContext, workspaceId: string, teamId: string) =>
      Effect.gen(function* () {
        const [team] = yield* db.select({ id: teams.id, workspaceId: teams.organizationId, name: teams.name }).from(teams).where(eq(teams.id, teamId)).limit(1)

        if (!team || team.workspaceId !== workspaceId)
          return yield* new NotFoundError('Team not found')

        yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))

        return team
      })

    const taskAccess = createDbTaskAccessModule(db, workspaceAccess)
    const requireDecisionAccess = yield* decisionAccess(db, workspaceAccess)

    /** Of the Memory ids, those about a Vision or Mission the actor sees: accepted while they see the subject, otherwise as its reviewer. */
    const visibleSubjectMemory = (actor: ActorContext, memoryIds: readonly string[]) =>
      memoryIds.length === 0
        ? Effect.succeed(new Set<string>())
        : db
            .select({ id: memories.id })
            .from(memories)
            .where(
              and(
                inArray(memories.id, [...memoryIds]),
                isMemorySubjectScopeSql(memories.scopeType),
                readableMemorySubject(memories.scopeType, memories.scopeId, memories.workspaceId, teamReaderOf(actor)),
                or(
                  eq(memories.status, 'accepted'),
                  actor.actorType === 'human'
                    ? memorySubjectReviewer(memories.scopeType, memories.scopeId, memories.workspaceId, actor.userId)
                    : sql`false`
                )
              )
            )
            .pipe(Effect.map(rows => new Set(rows.map(row => row.id))))

    const aboutSubject = (memory: { readonly scopeType: string }) =>
      memory.scopeType === 'vision' || memory.scopeType === 'mission'

    const cachedWorkspaceAccess = (actor: ActorContext) => {
      const snapshots = new Map<string, WorkspaceAccessSnapshot>()

      return (workspaceId: string) =>
        Effect.suspend(() => {
          const existing = snapshots.get(workspaceId)

          if (existing !== undefined) return Effect.succeed(existing)

          return requireWorkspaceAccess(actor, workspaceId).pipe(
            Effect.tap(snapshot => Effect.sync(() => void snapshots.set(workspaceId, snapshot)))
          )
        })
    }

    const canViewEvent = (
      actor: ActorContext,
      row: LiveEventRow,
      resolveAccess: (workspaceId: string) => Effect.Effect<WorkspaceAccessSnapshot, Error> = workspaceId =>
        requireWorkspaceAccess(actor, workspaceId)
    ) =>
      Effect.gen(function* () {
        // A decision's scope already checked who may see it, by more than its Team.
        if (row.decisionId !== null) return true

        if (row.teamId !== null && (yield* resolveAccess(row.workspaceId)).hiddenTeamIds?.has(row.teamId))
          return false

        if (row.memoryId === null) return true
        const [memory] = yield* db.select().from(memories).where(eq(memories.id, row.memoryId)).limit(1)

        if (!memory || memory.workspaceId !== row.workspaceId) return false

        if (aboutSubject(memory)) return (yield* visibleSubjectMemory(actor, [memory.id])).has(memory.id)

        if (memory.status === 'accepted') return true

        const snapshot = yield* resolveAccess(row.workspaceId)

        return snapshot.workspaceRole === 'owner' || snapshot.workspaceRole === 'admin'
      }).pipe(Effect.orElseSucceed(() => false))

    const replayAccessCondition = (actor: ActorContext, scope: LiveScope) =>
      Effect.gen(function* () {
        switch (scope.kind) {
          case 'workspace':
            yield* requireWorkspaceAccess(actor, scope.workspaceId)

            return
          case 'team':
            yield* requireTeamAccess(actor, scope.workspaceId, scope.teamId)

            return
          case 'task':
            yield* taskAccess.require(actor, scope.taskId, { workspaceId: scope.workspaceId })

            return
          case 'session': {
            const [session] = yield* db.select().from(workSessions).where(eq(workSessions.id, scope.sessionId)).limit(1)

            if (
              !session ||
              session.workspaceId !== scope.workspaceId ||
              (session.teamId ?? undefined) !== scope.teamId ||
              session.taskId !== scope.taskId
            ) {
              return yield* new NotFoundError('Session not found')
            }

            yield* taskAccess.require(actor, session.taskId, {
              workspaceId: scope.workspaceId,
              ...(session.teamId === null ? undefined : { teamId: session.teamId })
            })

            return
          }

          case 'step_attempt': {
            const [attempt] = yield* db
              .select()
              .from(stepAttempts)
              .where(eq(stepAttempts.id, scope.stepAttemptId))
              .limit(1)

            if (!attempt || attempt.workspaceId !== scope.workspaceId)
              return yield* new NotFoundError('StepAttempt not found')

            if (attempt.teamId === null) yield* workspaceAccess.requireWorkspaceMember(actor, attempt.workspaceId)
            else yield* requireTeamAccess(actor, attempt.workspaceId, attempt.teamId)

            return
          }

          case 'memory':
            if (scope.taskId !== undefined) {
              yield* taskAccess.require(actor, scope.taskId, {
                workspaceId: scope.workspaceId,
                ...(scope.teamId === undefined ? undefined : { teamId: scope.teamId })
              })

              return
            }

            if (scope.teamId !== undefined) {
              yield* requireTeamAccess(actor, scope.workspaceId, scope.teamId)

              return
            }

            yield* requireWorkspaceAccess(actor, scope.workspaceId)

            return
          case 'context_pack':
            if (scope.taskId !== undefined) {
              yield* taskAccess.require(actor, scope.taskId, {
                workspaceId: scope.workspaceId,
                ...(scope.teamId === undefined ? undefined : { teamId: scope.teamId })
              })

              return
            }

            if (scope.teamId !== undefined) {
              yield* requireTeamAccess(actor, scope.workspaceId, scope.teamId)

              return
            }

            yield* requireWorkspaceAccess(actor, scope.workspaceId)

            return
          case 'user': {
            const userId = Match.value(actor).pipe(
              Match.when({ actorType: 'human' }, human => human.userId),
              Match.when({ actorType: 'delegated_agent' }, delegated => delegated.delegatedByUserId),
              Match.orElse(() => undefined)
            )

            if (userId !== scope.userId) return yield* new ForbiddenError('Only its owner may follow a user scope')
            yield* requireWorkspaceAccess(actor, scope.workspaceId)

            return
          }

          case 'decision':
            yield* requireDecisionAccess(actor, scope.workspaceId, scope.decision)

            return
        }
      })

    const afterEvent = (actor: ActorContext, input: LiveReplayInput, scopeCondition: SQL) =>
      Effect.gen(function* () {
        if (input.afterEventId === undefined) return

        const [event] = yield* db
          .select()
          .from(liveEvents)
          .where(combineConditions(eq(liveEvents.id, input.afterEventId), scopeCondition))
          .limit(1)

        if (!event) return yield* new BadRequestError('Invalid live event cursor')

        if (!(yield* canViewEvent(actor, event)))
          return yield* new BadRequestError('Invalid live event cursor')

        return event
      })

    type SubscriptionRecord = {
      readonly subscriptionId: string
      readonly actor: ActorContext
      readonly scope: LiveScope
      readonly sink: LiveEventSink
      readonly pending: Map<string, LiveEvent>
      readonly deliveredEventIds: Set<string>
      lastScannedCommitPosition: bigint
      replaying: boolean
      setupFailure?: Error
      lastAckedEventId?: string
      readonly subscriptionStatus: { state: 'active' | 'recovery_required'; reason?: LiveSubscriptionRecoveryReason }
    }

    type EmittedFramePair = {
      readonly cursor: LiveCursor
      readonly frameSequence: number
      readonly kind: LiveFrameValue['kind']
      readonly eventId?: string
      readonly committedAtMillis?: number | undefined
    }

    /** When each web event read from its row committed, for the ack's projection lag without reading the row again. */
    const webEventCommittedAt = new WeakMap<LiveWebEvent, number>()

    type WebSubscriptionRecord = {
      readonly subscriptionId: string
      readonly owner?: string
      readonly actor: ActorContext
      readonly scope: LiveScope
      readonly sink: LiveFrameSink
      readonly pendingEventIds: Set<string>
      readonly emittedPairs: Map<string, EmittedFramePair>
      readonly acknowledgedEventIds: Set<string>
      readonly emittedEventIds: Set<string>
      /** Serializes frame delivery so frames reach the sink in enqueue order. */
      readonly deliveryLock: Semaphore.Semaphore
      readonly drainState: {
        requested: boolean
        requestedFromAcknowledged: boolean
        running?: Deferred.Deferred<void, Error>
        terminal: boolean
      }
      readonly subscriptionStatus: { state: 'active' | 'recovery_required'; reason?: LiveSubscriptionRecoveryReason }
      state: 'replaying' | 'awaiting_replay_ack' | 'live' | 'disposed'
      disposed: boolean
      lastScannedCursor: LiveCursor
      queuedFrames: number
      nextSequence: number
      lastAckedCursor?: LiveCursor
      lastAckedFrameSequence?: number
      lastScheduledWatermarkCursor?: LiveCursor
    }

    type PresenceSubscriptionRecord = {
      readonly subscriptionId: string
      readonly actor: ActorContext
      readonly scope: LiveScope
      readonly sink: LivePresenceSink
    }

    const subscribers = new Map<string, SubscriptionRecord>()
    const webSubscribers = new Map<string, WebSubscriptionRecord>()
    const presenceSubscribers = new Map<string, PresenceSubscriptionRecord>()
    const presenceEntries = new Map<string, LivePresenceEntry>()
    const presenceExpiryTimers = new Map<string, Fiber.Fiber<void>>()
    const localPresenceKeys = new Set<string>()
    const seenPresenceMessages = new Set<string>()
    const publishedEventIds = new Set<string>()

    const replay = (actor: ActorContext, candidate: LiveReplayInput) =>
      Effect.gen(function* () {
        const input = yield* Effect.try({
          try: () => validateReplayInput(candidate),
          catch: toApiError
        })

        const accessCondition = yield* replayAccessCondition(actor, input.scope)
        const scopeCondition = combineConditions(scopeWhere(input.scope), accessCondition)

        const after = yield* afterEvent(actor, input, scopeCondition)

        const rows = yield* db
          .select()
          .from(liveEvents)
          .where(combineConditions(scopeCondition, replayAfterCondition(after)))
          .orderBy(asc(liveEvents.createdAt), asc(liveEvents.id))
          .limit(Math.min(Math.max(input.limit ?? 100, 1), 1000))

        const visibleRows: LiveEventRow[] = []
        const pageAccess = cachedWorkspaceAccess(actor)

        for (const row of rows) {
          if (yield* canViewEvent(actor, row, pageAccess)) visibleRows.push(row)
        }

        liveTelemetry.log('live.replay.completed', {
          projection: 'live_events',
          outcome: 'ok'
        })

        return visibleRows.map(toLiveEvent)
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            liveTelemetry.counter('live_replay_bad_total', {
              reason_code: 'live_replay_failed'
            })
            liveTelemetry.log('live.replay.failed', { outcome: 'error' })
          })
        )
      )

    const latestCommitPosition = () =>
      Effect.gen(function* () {
        const [latest] = yield* db
          .select({ commitPosition: liveEvents.commitPosition })
          .from(liveEvents)
          .orderBy(desc(liveEvents.commitPosition))
          .limit(1)

        return latest === undefined || latest.commitPosition < 0n ? 0n : latest.commitPosition
      })

    const validateReplayCursor = (position: bigint, latest: bigint, enforceRetention: boolean) =>
      Effect.gen(function* () {
        // The head names the newest stored row, so a cursor at it needs no lookup.
        if (position === 0n || position === latest) return

        if (position > latest) return yield* new BadRequestError('Invalid live cursor')

        const [cursorRow] = yield* db
          .select({
            commitPosition: liveEvents.commitPosition,
            committedAt: liveEvents.committedAt
          })
          .from(liveEvents)
          .where(eq(liveEvents.commitPosition, position))
          .limit(1)

        if (cursorRow === undefined) {
          const [oldest] = yield* db
            .select({ commitPosition: liveEvents.commitPosition })
            .from(liveEvents)
            .orderBy(asc(liveEvents.commitPosition))
            .limit(1)

          if (oldest !== undefined && position < oldest.commitPosition)
            return yield* new LiveCursorExpiredError()

          return yield* new BadRequestError('Invalid live cursor')
        }

        // The current head is always a lossless resume point, even when an idle
        // workspace has not committed an event inside the retention window.
        if (
          enforceRetention &&
          position < latest &&
          (yield* Clock.currentTimeMillis) - cursorRow.committedAt.getTime() > LiveCursorRetentionMs
        )
          return yield* new LiveCursorExpiredError()
      })

    /** The page of the log after a cursor: the rows of it this actor may see, and how far it reaches. */
    const scanLog = (
      actor: ActorContext,
      candidate: LiveWebReplayInputValue,
      replayHead?: bigint,
      enforceCursorRetention = true
    ) =>
      Effect.gen(function* () {
        const input = yield* Effect.try({
          try: () => validateWebReplayInput(candidate),
          catch: toApiError
        })

        // Fence the scan at both ends. The second access snapshot is also used by
        // the scoped batch query so a role/team change during the page scan fails
        // closed without issuing one authorization query per stored row.
        yield* replayAccessCondition(actor, input.scope)
        const afterPosition = input.afterCursor === undefined ? 0n : positionFromCursor(input.afterCursor)
        const latest = replayHead ?? (yield* latestCommitPosition())
        yield* validateReplayCursor(afterPosition, latest, enforceCursorRetention)

        const scanLimit = Math.min(Math.max(input.limit ?? 100, 1), MaxWebReplayScan)

        // The page spans every Workspace; only its ids and positions are read, and the scoped query fetches the rows.
        const rows = yield* db
          .select({ id: liveEvents.id, commitPosition: liveEvents.commitPosition })
          .from(liveEvents)
          .where(
            and(gt(liveEvents.commitPosition, afterPosition), lte(liveEvents.commitPosition, latest)) ??
              gt(liveEvents.commitPosition, afterPosition)
          )
          .orderBy(asc(liveEvents.commitPosition))
          .limit(scanLimit + 1)

        const pageRows = rows.slice(0, scanLimit)
        const visibleRows: LiveEventRow[] = []

        // An empty page delivers nothing, so the opening check fences it alone: an idle subscription's catchup
        // checks access once, not three times.
        if (pageRows.length > 0) {
          const currentAccessCondition = yield* replayAccessCondition(actor, input.scope)

          const scopedRows = yield* db
            .select()
            .from(liveEvents)
            .where(
              combineConditions(
                inArray(
                  liveEvents.id,
                  pageRows.map(row => row.id)
                ),
                combineConditions(scopeWhere(input.scope), currentAccessCondition)
              )
            )

          const scopedRowsById = new Map(scopedRows.map(row => [row.id, row]))
          const pageAccess = cachedWorkspaceAccess(actor)

          for (const row of pageRows) {
            const scopedRow = scopedRowsById.get(row.id)

            if (scopedRow !== undefined && (yield* canViewEvent(actor, scopedRow, pageAccess)))
              visibleRows.push(scopedRow)
          }

          yield* replayAccessCondition(actor, input.scope)
        }

        const scannedThrough = pageRows[pageRows.length - 1]?.commitPosition ?? latest

        liveTelemetry.log('live.replay.completed', {
          projection: 'live_events',
          outcome: 'ok'
        })

        return {
          rows: visibleRows,
          scannedThrough: cursorForPosition(scannedThrough),
          hasMore: rows.length > scanLimit
        }
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            liveTelemetry.counter('live_replay_bad_total', {
              reason_code: 'live_replay_failed'
            })
            liveTelemetry.log('live.replay.failed', { outcome: 'error' })
          })
        )
      )

    const replayWeb = (...input: Parameters<typeof scanLog>) =>
      Effect.map(scanLog(...input), ({ rows, ...page }): LiveWebReplayResultValue => {
        const events: LiveWebEvent[] = []

        for (const row of rows) {
          const event = toLiveWebEvent(row)

          if (event === undefined) {
            liveTelemetry.counter('live_replay_legacy_rows_skipped_total', {
              reason_code: 'stored_event_not_web_compatible'
            })
            liveTelemetry.log('live.replay.event.invalid', {
              outcome: 'invalid_contract',
              event_id: row.id,
              event_type: row.type
            })
            continue
          }

          webEventCommittedAt.set(event, row.committedAt.getTime())
          events.push(event)
        }

        return { ...page, events, ...(events.length < rows.length ? { readAgain: true } : undefined) }
      })

    const replayLegacyCommitPrefix = (
      actor: ActorContext,
      scope: LiveScope,
      afterPosition: bigint,
      head: bigint,
      accumulated: readonly LiveEvent[] = [],
      scannedRows = 0,
      pages = 0
    ): Effect.Effect<readonly LiveEvent[], Error> => {
      if (afterPosition >= head) return Effect.succeed(accumulated)

      if (pages >= limits.maxLegacyInitialPages || scannedRows >= limits.maxLegacyInitialScannedRows)
        return Effect.fail(new LiveSnapshotRequiredError())

      return Effect.gen(function* () {
        const accessCondition = yield* replayAccessCondition(actor, scope)

        const rows = yield* db
          .select()
          .from(liveEvents)
          .where(
            combineConditions(
              scopeWhere(scope),
              gt(liveEvents.commitPosition, afterPosition),
              lte(liveEvents.commitPosition, head)
            )
          )
          .orderBy(asc(liveEvents.commitPosition))
          .limit(MaxWebReplayScan)

        const nextScannedRows = scannedRows + rows.length

        if (nextScannedRows > limits.maxLegacyInitialScannedRows)
          return yield* new LiveSnapshotRequiredError()

        const authorizedRows =
          rows.length === 0
            ? []
            : yield* db
                .select()
                .from(liveEvents)
                .where(
                  combineConditions(inArray(liveEvents.id, rows.map(row => row.id)), scopeWhere(scope), accessCondition)
                )

        const authorizedById = new Map(authorizedRows.map(row => [row.id, row]))
        const visible: LiveEvent[] = []
        const pageAccess = cachedWorkspaceAccess(actor)

        for (const row of rows) {
          const authorizedRow = authorizedById.get(row.id)

          if (authorizedRow !== undefined && (yield* canViewEvent(actor, authorizedRow, pageAccess)))
            visible.push(toLiveEvent(authorizedRow))
        }

        if (accumulated.length + visible.length > limits.maxLegacyInitialVisibleEvents)
          return yield* new LiveSnapshotRequiredError()
        const scannedThrough = rows.at(-1)?.commitPosition ?? head

        if (scannedThrough <= afterPosition) return yield* new InternalError({ message: 'Live replay cursor did not advance' })
        const next = [...accumulated, ...visible]

        return scannedThrough >= head
          ? next
          : yield* replayLegacyCommitPrefix(actor, scope, scannedThrough, head, next, nextScannedRows, pages + 1)
      })
    }

    const visiblePublishedEvents = (actor: ActorContext, scope: LiveScope, events: readonly LiveEvent[]) =>
      Effect.gen(function* () {
        if (events.length === 0) return []
        const accessCondition = yield* replayAccessCondition(actor, scope)

        const rows = yield* db
          .select()
          .from(liveEvents)
          .where(
            combineConditions(
              inArray(
                liveEvents.id,
                events.map(event => event.id)
              ),
              scopeWhere(scope),
              accessCondition
            )
          )

        const rowsById = new Map(rows.map(row => [row.id, row]))
        const memoryIds = [...new Set(rows.flatMap(row => (row.memoryId === null ? [] : [row.memoryId])))]

        const memoryRows =
          memoryIds.length === 0 ? [] : yield* db.select().from(memories).where(inArray(memories.id, memoryIds))

        const memoryById = new Map(memoryRows.map(memory => [memory.id, memory]))
        const hasUnacceptedMemory = memoryRows.some(memory => memory.status !== 'accepted' && !aboutSubject(memory))

        const subjectMemory = yield* visibleSubjectMemory(
          actor,
          memoryRows.filter(aboutSubject).map(memory => memory.id)
        )

        const canViewUnacceptedMemory = hasUnacceptedMemory
          ? yield* requireWorkspaceAccess(actor, scope.workspaceId).pipe(
              Effect.map(snapshot => snapshot.workspaceRole === 'owner' || snapshot.workspaceRole === 'admin'),
              Effect.orElseSucceed(() => false)
            )
          : false

        const visible: LiveEvent[] = []

        for (const event of events) {
          const row = rowsById.get(event.id)

          if (row === undefined) continue

          if (row.memoryId !== null) {
            const memory = memoryById.get(row.memoryId)

            if (memory === undefined || memory.workspaceId !== row.workspaceId) continue

            if (aboutSubject(memory)) {
              if (!subjectMemory.has(memory.id)) continue
            } else if (memory.status !== 'accepted' && !canViewUnacceptedMemory) continue
          }

          visible.push(event)
        }

        return visible
      })

    const assertEventVisible = (actor: ActorContext, scope: LiveScope, eventId: string) =>
      Effect.gen(function* () {
        const accessCondition = yield* replayAccessCondition(actor, scope)
        const scopeCondition = combineConditions(scopeWhere(scope), accessCondition)
        yield* afterEvent(actor, { scope, afterEventId: eventId, limit: 1 }, scopeCondition)
      })

    const deliverToSink = (sink: LiveEventSink, event: LiveEvent) =>
      Effect.tryPromise({ try: () => Promise.resolve(sink.deliver(event)), catch: toApiError })

    const rememberLegacyDelivered = (record: SubscriptionRecord, eventId: string) => {
      record.deliveredEventIds.add(eventId)

      while (record.deliveredEventIds.size > MaxPublishedEventIds) {
        const oldest = record.deliveredEventIds.values().next().value

        if (oldest === undefined) break
        record.deliveredEventIds.delete(oldest)
      }
    }

    const nextWebSequence = (record: WebSubscriptionRecord) => {
      record.nextSequence += 1

      return record.nextSequence
    }

    const frameCursor = (frame: LiveFrameValue): LiveCursor =>
      frame.kind === 'replay_event' || frame.kind === 'live_event' ? frame.event.cursor : frame.scannedThrough

    const emittedPairKey = (cursor: LiveCursor, frameSequence: number) => `${frameSequence}:${cursor}`

    const rememberEmittedPair = (record: WebSubscriptionRecord, frame: LiveFrameValue) => {
      const pair = {
        cursor: frameCursor(frame),
        frameSequence: frame.sequence,
        kind: frame.kind,
        ...(frame.kind === 'replay_event' || frame.kind === 'live_event'
          ? { eventId: frame.event.id, committedAtMillis: webEventCommittedAt.get(frame.event) }
          : undefined)
      }

      record.emittedPairs.set(emittedPairKey(pair.cursor, pair.frameSequence), pair)

      if (pair.eventId !== undefined) {
        record.emittedEventIds.add(pair.eventId)

        while (record.emittedEventIds.size > limits.maxWebEmittedPairs) {
          const oldestEventId = record.emittedEventIds.values().next().value

          if (oldestEventId === undefined) break
          record.emittedEventIds.delete(oldestEventId)
        }
      }

      while (record.emittedPairs.size > limits.maxWebEmittedPairs) {
        const oldest = record.emittedPairs.keys().next().value

        if (oldest === undefined) break
        record.emittedPairs.delete(oldest)
      }
    }

    const liveFramesForEvent = (record: WebSubscriptionRecord, event: LiveWebEvent, readAgain: true | undefined) => {
      const eventFrame = {
        kind: 'live_event',
        subscriptionId: record.subscriptionId,
        sequence: nextWebSequence(record),
        event
      } satisfies LiveFrameValue

      return [eventFrame, liveWatermarkFrame(record, event.cursor, readAgain)] as const
    }

    const liveWatermarkFrame = (record: WebSubscriptionRecord, scannedThrough: LiveCursor, readAgain?: true) =>
      ({
        kind: 'live_watermark',
        subscriptionId: record.subscriptionId,
        sequence: nextWebSequence(record),
        scannedThrough,
        ...(readAgain === undefined ? undefined : { readAgain })
      }) satisfies LiveFrameValue

    const isTerminalRecoveryError = <ErrorType>(error: ErrorType) =>
      error instanceof ForbiddenError ||
      error instanceof BadRequestError ||
      error instanceof LiveCursorExpiredError ||
      error instanceof NotFoundError ||
      (error instanceof HttpError && error.status === 404)

    const recordRecoveryFailure = <ErrorType>(kind: 'web' | 'legacy', error: ErrorType) =>
      Effect.sync(() => {
        liveTelemetry.counter('live_fanout_recovery_failed_total', { kind, transient: isTerminalRecoveryError(error) ? 'false' : 'true' })
        liveTelemetry.log('live.fanout.recovery_failed', { kind, outcome: isTerminalRecoveryError(error) ? 'terminal' : 'transient' })
      })

    const recoveryReasonForError = <ErrorType>(error: ErrorType): LiveSubscriptionRecoveryReason => {
      if (error instanceof ForbiddenError) return 'authorization_changed'

      if (error instanceof Error && error.message.includes('queue overflow')) return 'queue_overflow'

      if (error instanceof Error && error.message.includes('disposed')) return 'server_error'

      return 'delivery_failed'
    }

    const markWebSubscriptionDisposed = (record: WebSubscriptionRecord, reason: LiveSubscriptionRecoveryReason) => {
      record.disposed = true
      record.state = 'disposed'
      record.drainState.terminal = true
      record.drainState.requested = false
      record.drainState.requestedFromAcknowledged = false
      record.subscriptionStatus.state = 'recovery_required'
      record.subscriptionStatus.reason = reason
      webSubscribers.delete(record.subscriptionId)
    }

    /** Waits, bounded by the delivery timeout, for the running drain and any in-progress delivery. */
    const awaitWebSubscriptionSettled = (record: WebSubscriptionRecord) =>
      Effect.all(
        [
          record.drainState.running === undefined ? Effect.void : Effect.ignore(Deferred.await(record.drainState.running)),
          record.deliveryLock.withPermit(Effect.void)
        ],
        { discard: true }
      ).pipe(Effect.timeoutOption(LiveDeliveryTimeoutMs), Effect.asVoid)

    const disposeWebSubscription = (
      subscriptionId: string,
      reason: LiveSubscriptionRecoveryReason = 'server_error',
      awaitSettled = true
    ) =>
      Effect.gen(function* () {
        const record = yield* Effect.sync(() => webSubscribers.get(subscriptionId))

        if (record === undefined) return
        yield* Effect.sync(() => markWebSubscriptionDisposed(record, reason))

        if (awaitSettled) yield* awaitWebSubscriptionSettled(record)
      })

    const deliverFrameWithTimeout = (record: WebSubscriptionRecord, frame: LiveFrameValue) =>
      Effect.tryPromise({
        try: () => Promise.resolve().then(() => record.sink.deliverFrame(frame)),
        catch: toApiError
      }).pipe(
        Effect.timeoutOrElse({
          duration: LiveDeliveryTimeoutMs,
          orElse: () => Effect.fail(new InternalError({ message: 'Live subscription delivery timed out' }))
        })
      )

    const deliverWebFrames = (record: WebSubscriptionRecord, frames: readonly LiveFrameValue[]) =>
      Effect.gen(function* () {
        for (const frame of frames) {
          if (record.disposed) return

          // Checked right before the event goes out; a watermark carries no event to check.
          if (frame.kind === 'live_event') yield* assertEventVisible(record.actor, record.scope, frame.event.id)

          if (record.disposed) return
          // The browser acknowledges from inside deliverFrame. Publish the exact
          // cursor/sequence fence before invoking the callback so that a legitimate
          // in-callback acknowledgement cannot race the server's emitted-pair ledger.
          rememberEmittedPair(record, frame)
          yield* deliverFrameWithTimeout(record, frame)

          if (record.disposed) return
        }
      })

    const enqueueWebFrames = (record: WebSubscriptionRecord, frames: readonly LiveFrameValue[]) => {
      if (record.disposed || webSubscribers.get(record.subscriptionId) !== record)
        return Effect.fail(new BadRequestError('Live subscription is disposed'))

      if (record.queuedFrames + frames.length > limits.maxWebQueuedFrames)
        return disposeWebSubscription(record.subscriptionId, 'queue_overflow', false).pipe(
          Effect.flatMap(() => Effect.fail(new BadRequestError('Live subscription queue overflow')))
        )

      record.queuedFrames += frames.length
      const scheduledWatermark = frames.findLast(frame => frame.kind === 'live_watermark')

      if (scheduledWatermark?.kind === 'live_watermark')
        record.lastScheduledWatermarkCursor = scheduledWatermark.scannedThrough

      return record.deliveryLock
        .withPermit(Effect.suspend(() => (record.disposed ? Effect.void : deliverWebFrames(record, frames))))
        .pipe(
          Effect.ensuring(Effect.sync(() => (record.queuedFrames -= frames.length))),
          Effect.tapError(error => disposeWebSubscription(record.subscriptionId, recoveryReasonForError(error), false))
        )
    }

    /** Acknowledges every event emitted up to `frameSequence`; answers when the newest one it newly covers committed. */
    const acknowledgeEmittedEvents = (record: WebSubscriptionRecord, frameSequence: number) => {
      let newestCommittedAt: number | undefined

      for (const pair of record.emittedPairs.values()) {
        if (pair.frameSequence > frameSequence || pair.eventId === undefined) continue

        if (!record.acknowledgedEventIds.has(pair.eventId) && pair.committedAtMillis !== undefined)
          newestCommittedAt = Math.max(newestCommittedAt ?? 0, pair.committedAtMillis)
        record.acknowledgedEventIds.add(pair.eventId)
      }

      // Only events past the drain cursor are filtered, so the newest ids are the ones worth keeping.
      for (const eventId of record.acknowledgedEventIds) {
        if (record.acknowledgedEventIds.size <= limits.maxWebEmittedPairs) break
        record.acknowledgedEventIds.delete(eventId)
      }

      return newestCommittedAt
    }

    const drainWebSubscription = (record: WebSubscriptionRecord, fromAcknowledged: boolean) =>
      Effect.gen(function* () {
        let cursor = fromAcknowledged ? (record.lastAckedCursor ?? record.lastScannedCursor) : record.lastScannedCursor

        while (!record.disposed && record.state === 'live') {
          const cursorBefore = cursor
          const beforeWebDrainReplay = testHooks.beforeWebDrainReplay

          if (beforeWebDrainReplay !== undefined)
            yield* Effect.tryPromise({
              try: () => Promise.resolve(beforeWebDrainReplay()),
              catch: toApiError
            })

          const page = yield* replayWeb(
            record.actor,
            {
              scope: record.scope,
              afterCursor: cursor,
              limit: MaxWebDrainScan
            },
            undefined,
            false
          )

          const events = page.events.filter(
            event =>
              !record.acknowledgedEventIds.has(event.id) &&
              (fromAcknowledged || !record.emittedEventIds.has(event.id))
          )

          // The page's first watermark says so, or a client could resume past a refused event it never heard of.
          let { readAgain } = page

          for (const event of events) {
            yield* enqueueWebFrames(record, liveFramesForEvent(record, event, readAgain))
            readAgain = undefined
          }

          if (
            events.at(-1)?.cursor !== page.scannedThrough &&
            record.lastScheduledWatermarkCursor !== page.scannedThrough
          )
            yield* enqueueWebFrames(record, [liveWatermarkFrame(record, page.scannedThrough, readAgain)])

          if (record.disposed) return
          record.lastScannedCursor = page.scannedThrough
          cursor = page.scannedThrough

          if (!page.hasMore) return

          if (cursor === cursorBefore) return yield* new InternalError({ message: 'Live replay cursor did not advance' })
        }
      })

    const requestWebDrain = (
      record: WebSubscriptionRecord,
      fromAcknowledged = false,
      disposeOnError = true
    ) => {
      if (record.disposed) return Effect.fail(new BadRequestError('Live subscription is disposed'))
      record.drainState.requested = true
      record.drainState.requestedFromAcknowledged ||= fromAcknowledged

      // One drain runs per subscription; requests made while it runs fold into another pass.
      const running = record.drainState.running ?? startCoalescedJob(
        webDelivery,
        done => (record.drainState.running = done),
        () => delete record.drainState.running,
        Effect.gen(function* () {
          while (!record.drainState.terminal) {
            record.drainState.requested = false
            const recoverFromAcknowledged = record.drainState.requestedFromAcknowledged
            record.drainState.requestedFromAcknowledged = false
            yield* drainWebSubscription(record, recoverFromAcknowledged)

            if (!record.drainState.requested) return
          }
        })
      )

      return Deferred.await(running).pipe(
        Effect.tapError(error =>
          disposeOnError
            ? disposeWebSubscription(record.subscriptionId, recoveryReasonForError(error))
            : Effect.fail(error)
        )
      )
    }

    const deliverPresenceToSink = (sink: LivePresenceSink, message: LivePresenceMessage) =>
      Effect.tryPromise({ try: () => Promise.resolve(sink.deliverPresence(message)), catch: toApiError })

    /**
     * What a drain does for a subscription whose acknowledged cursor is already at the head: confirm the
     * head watermark if needed without issuing a redundant access query (the session watchdog handles periodic reauth).
     */
    const confirmWebSubscriptionAtHead = (record: WebSubscriptionRecord, head: LiveCursor) =>
      Effect.gen(function* () {
        if (!record.disposed && record.lastScheduledWatermarkCursor !== head)
          yield* enqueueWebFrames(record, [liveWatermarkFrame(record, head)])
      })

    /** `headPosition` is the pass's one head read; without it every subscription drains with its own. */
    const recoverActiveWebSubscriptions = (headPosition: bigint | undefined) =>
      Effect.gen(function* () {
        const head = headPosition === undefined ? undefined : cursorForPosition(headPosition)

        yield* Effect.forEach(
          [...webSubscribers.values()],
          subscription => {
            const atHead =
              head !== undefined &&
              subscription.drainState.running === undefined &&
              subscription.lastScannedCursor === head &&
              (subscription.lastAckedCursor ?? head) === head

            if (subscription.state !== 'live') return Effect.void

            return (
              atHead
                ? confirmWebSubscriptionAtHead(subscription, subscription.lastScannedCursor)
                : requestWebDrain(subscription, true, false)
            ).pipe(
              Effect.catch(error =>
                isTerminalRecoveryError(error)
                  ? disposeWebSubscription(subscription.subscriptionId, recoveryReasonForError(error))
                  : recordRecoveryFailure('web', error)
              )
            )
          },
          { concurrency: 1 }
        )
      })

    const recoverLegacySubscriptions = (head: bigint | undefined) =>
      Effect.forEach(
        [...subscribers.values()],
        subscription => {
          if (subscription.replaying) return Effect.void

          const recover = (cursor: bigint): Effect.Effect<void, Error> =>
            scanLog(
              subscription.actor,
              {
                scope: subscription.scope,
                afterCursor: cursorForPosition(cursor),
                limit: MaxWebReplayScan
              },
              undefined,
              false
            ).pipe(
              Effect.flatMap(page =>
                Effect.gen(function* () {
                  for (const row of page.rows) {
                    if (subscription.deliveredEventIds.has(row.id)) continue
                    yield* deliverToSink(subscription.sink, toLiveEvent(row))
                    rememberLegacyDelivered(subscription, row.id)
                  }

                  subscription.lastScannedCommitPosition = positionFromCursor(page.scannedThrough)

                  if (page.hasMore && subscription.lastScannedCommitPosition > cursor)
                    yield* recover(subscription.lastScannedCommitPosition)
                })
              )
            )

          // A subscription at the head has nothing to scan; periodic auth rechecks belong to the session watchdog.
          return (
            subscription.lastScannedCommitPosition === head ? Effect.void : recover(subscription.lastScannedCommitPosition)
          ).pipe(
            Effect.catch(error =>
              Effect.gen(function* () {
                if (isTerminalRecoveryError(error)) {
                  subscribers.delete(subscription.subscriptionId)
                  subscription.setupFailure = error
                  subscription.subscriptionStatus.state = 'recovery_required'
                  subscription.subscriptionStatus.reason = recoveryReasonForError(error)
                }

                yield* recordRecoveryFailure('legacy', error)
              })
            )
          )
        },
        { concurrency: 1 }
      ).pipe(Effect.asVoid)

    const hasCatchupWork = () =>
      [...subscribers.values()].some(
        subscription => !subscription.replaying && subscription.subscriptionStatus.state === 'active'
      ) ||
      [...webSubscribers.values()].some(
        subscription =>
          subscription.state === 'live' && subscription.subscriptionStatus.state === 'active'
      )

    interface LiveCatchupState {
      requested: boolean
      running?: Deferred.Deferred<void, Error>
      stopped: boolean
    }

    const catchupState: LiveCatchupState = {
      requested: false,
      stopped: false
    }

    const requestCatchup = () => {
      if (catchupState.stopped) return Effect.void
      catchupState.requested = true

      const running =
        catchupState.running ??
        startCoalescedJob(
          eventCatchup,
          done => (catchupState.running = done),
          () => delete catchupState.running,
          Effect.gen(function* () {
            while (!catchupState.stopped) {
              catchupState.requested = false

              // One head read serves the pass, so an idle subscription costs its access check, not three queries.
              const head = yield* latestCommitPosition().pipe(
                Effect.catch(error => recordRecoveryFailure('web', error).pipe(Effect.as(undefined)))
              )

              yield* recoverActiveWebSubscriptions(head)
              yield* recoverLegacySubscriptions(head)

              if (!catchupState.requested) return
            }
          })
        )

      return Effect.ignore(Deferred.await(running))
    }

    const markEventPublished = (event: LiveEvent) => {
      if (publishedEventIds.has(event.id)) return false
      publishedEventIds.add(event.id)

      if (publishedEventIds.size > MaxPublishedEventIds) {
        const oldestEventId = publishedEventIds.values().next().value

        if (oldestEventId !== undefined) publishedEventIds.delete(oldestEventId)
      }

      return true
    }

    const publishLegacyEvents = (events: readonly LiveEvent[]) =>
      Effect.forEach(
        [...subscribers.values()],
        subscription =>
          Effect.gen(function* () {
            const visibleEvents = yield* visiblePublishedEvents(
              subscription.actor,
              subscription.scope,
              events.filter(event => mayBeInScope(subscription.scope, event))
            )

            for (const event of visibleEvents) {
              if (subscription.replaying) {
                if (subscription.pending.size >= limits.maxLegacyPending) {
                  subscription.setupFailure = new BadRequestError('Live subscription queue overflow')
                  subscribers.delete(subscription.subscriptionId)

                  return yield* Effect.fail(subscription.setupFailure)
                }

                subscription.pending.set(event.id, event)
                continue
              }

              yield* deliverToSink(subscription.sink, event)
              rememberLegacyDelivered(subscription, event.id)
            }
          }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                liveTelemetry.counter('live_replay_bad_total', {
                  reason_code: 'live_replay_failed'
                })
                liveTelemetry.log('live.delivery.failed', {
                  outcome: 'error'
                })
              })
            ),
            Effect.catch(() => Effect.undefined)
          ),
        { concurrency: 1 }
      )

    const publishWebEvents = (events: readonly LiveEvent[]) =>
      Effect.forEach(
        [...webSubscribers.values()],
        subscription =>
          Effect.gen(function* () {
            // Events the scope cannot see would only move its watermark, which the periodic catch-up also does.
            const relevant = events.filter(event => mayBeInScope(subscription.scope, event))

            if (subscription.disposed || relevant.length === 0) return

            if (subscription.state !== 'live') {
              for (const event of relevant) {
                if (subscription.pendingEventIds.has(event.id)) continue

                if (subscription.pendingEventIds.size >= limits.maxWebPending)
                  return yield* disposeWebSubscription(subscription.subscriptionId, 'queue_overflow').pipe(
                    Effect.flatMap(() => Effect.fail(new BadRequestError('Live subscription queue overflow')))
                  )
                subscription.pendingEventIds.add(event.id)
              }

              return
            }

            const beforeWebDrainRequest = testHooks.beforeWebDrainRequest
            const firstEvent = relevant[0]

            if (beforeWebDrainRequest !== undefined && firstEvent !== undefined)
              yield* Effect.tryPromise({
                try: () => Promise.resolve(beforeWebDrainRequest(firstEvent.id)),
                catch: toApiError
              })
            // The drain reads the committed rows in cursor order, so the writer starts it and does not wait. A drain
            // already running takes the request into another pass, and the fiber that started it reports its failure.
            const starts = subscription.drainState.running === undefined
            const drained = requestWebDrain(subscription)

            if (starts) runBackground(webDelivery, drained.pipe(Effect.tapError(recordWebDeliveryFailure), Effect.ignore))
          }).pipe(
            Effect.tapError(error =>
              disposeWebSubscription(subscription.subscriptionId, recoveryReasonForError(error))
            ),
            Effect.tapError(recordWebDeliveryFailure),
            Effect.catch(() => Effect.undefined)
          ),
        { concurrency: 1 }
      )

    const recordWebDeliveryFailure = () =>
      Effect.sync(() => {
        liveTelemetry.counter('live_replay_bad_total', {
          reason_code: 'live_replay_failed'
        })
        liveTelemetry.log('live.delivery.failed', {
          outcome: 'error'
        })
      })

    const publishBatch = (events: readonly LiveEvent[]) =>
      Effect.gen(function* () {
        const firstDeliveryEvents = events.filter(markEventPublished)
        yield* publishLegacyEvents(firstDeliveryEvents)
        yield* publishWebEvents(events)
      })

    const publish = (event: LiveEvent) => publishBatch([event])

    const publishById = (eventId: string, attempt = 0): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        const beforeFanoutRead = testHooks.beforeFanoutRead

        if (beforeFanoutRead !== undefined)
          yield* Effect.tryPromise({
            try: () => Promise.resolve(beforeFanoutRead(eventId)),
            catch: toApiError
          })
        const [row] = yield* db.select().from(liveEvents).where(eq(liveEvents.id, eventId)).limit(1)

        if (row === undefined) {
          if (attempt >= 3) return
          yield* Effect.sleep(`${10 * 2 ** attempt} millis`)

          return yield* publishById(eventId, attempt + 1)
        }

        yield* publish(toLiveEvent(row))
      })

    /**
     * Whether a subscription here watches the Workspace. Subscriptions register before they replay, so an event
     * committed before one registers reaches it through that replay; the others need no read here.
     */
    const watched = (workspaceId: string) =>
      [...subscribers.values(), ...webSubscribers.values()].some(
        subscription => subscription.scope.workspaceId === workspaceId
      )

    const fanoutSubscription = yield* fanout.subscribe((notification: LiveEventFanoutNotification) =>
      publishedEventIds.has(notification.eventId) || !watched(notification.workspaceId)
        ? Effect.void
        : publishById(notification.eventId)
    )

    /** Fanout notifications retry with backoff unless the fanout has been disposed. */
    const withNotifyRetry = (notification: Effect.Effect<void, Error>) =>
      notification.pipe(
        Effect.retry({
          times: 3,
          schedule: Schedule.exponential('25 millis'),
          while: error => !error.message.includes('disposed')
        })
      )

    const notifyWithRecovery = (event: LiveEvent) => withNotifyRetry(fanout.notify(event))

    const notifyManyWithRecovery = (events: readonly LiveEvent[]) => withNotifyRetry(fanout.notifyMany(events))

    // A fixed-cadence heartbeat: each tick starts (or folds into) a catch-up pass without waiting for it.
    yield* Effect.forkScoped(
      Effect.schedule(
        Effect.sync(() => {
          if (hasCatchupWork()) runBackground(eventCatchup, requestCatchup())
        }),
        Schedule.fixed(Math.max(limits.fanoutCatchupIntervalMs, 1))
      )
    )

    // The insert returned the committed, cursor-bearing row, so the writer publishes it without reading it back.
    const publishPersisted = (event: LiveEvent): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        yield* publish(event)
        yield* notifyWithRecovery(event).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              liveTelemetry.counter('live_fanout_notify_failed_total', { channel: 'event' })
              liveTelemetry.log('live.fanout.notify_failed', { outcome: 'error' })
            })
          ),
          Effect.ignore
        )
      })

    const publishPersistedBatch = (events: readonly LiveEvent[]): Effect.Effect<void, Error> =>
      Effect.gen(function* () {
        // The owning transaction has committed and appendMany already returned canonical
        // cursor-bearing rows, so multi-event changes can publish without rereading each row.
        yield* publishBatch(events)
        yield* notifyManyWithRecovery(events).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              liveTelemetry.counter('live_fanout_notify_failed_total', { channel: 'event' })
              liveTelemetry.log('live.fanout.notify_failed', { outcome: 'error' })
            })
          ),
          Effect.ignore
        )
      })

    const clearPresenceExpiryTimer = (key: string) => {
      presenceExpiryTimers.get(key)?.interruptUnsafe()
      presenceExpiryTimers.delete(key)
    }

    const cleanupPresence = () =>
      Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis
        const removed: LivePresenceEntry[] = []

        for (const [key, entry] of presenceEntries) {
          if ((parseDate(entry.expiresAt)?.getTime() ?? Number.NaN) <= now) {
            clearPresenceExpiryTimer(key)
            localPresenceKeys.delete(key)
            presenceEntries.delete(key)
            removed.push(entry)
          }
        }

        return removed
      }).pipe(
        Effect.flatMap(removed =>
          Effect.forEach(removed, entry => broadcastPresenceRemoval(entry), { concurrency: 1 })
        )
      )

    const canSeePresence = (actor: ActorContext, subscriberScope: LiveScope, entry: LivePresenceEntry) =>
      Effect.gen(function* () {
        if (!scopeContains(subscriberScope, entry.scope)) return false
        yield* replayAccessCondition(actor, entry.scope)

        return true
      }).pipe(Effect.orElseSucceed(() => false))

    const publishPresenceMessage = (message: LivePresenceMessage) =>
      Effect.forEach(
        [...presenceSubscribers.values()],
        subscription =>
          Effect.gen(function* () {
            if (yield* canSeePresence(subscription.actor, subscription.scope, message.entry)) {
              yield* deliverPresenceToSink(subscription.sink, message)
            }
          }).pipe(Effect.catch(() => Effect.undefined)),
        { concurrency: 1, discard: true }
      )

    const applyPresenceMessage = (message: LivePresenceMessage) =>
      Effect.gen(function* () {
        const messageKey = `${message.type}:${message.entry.id}:${message.entry.updatedAt}`

        if (seenPresenceMessages.has(messageKey)) return
        seenPresenceMessages.add(messageKey)

        while (seenPresenceMessages.size > MaxPresenceMessages) {
          const oldest = seenPresenceMessages.values().next().value

          if (oldest === undefined) break
          seenPresenceMessages.delete(oldest)
        }

        if (message.type === 'upsert') {
          const expiresAt = parseDate(message.entry.expiresAt)?.getTime() ?? Number.NaN
          const now = yield* Clock.currentTimeMillis

          if (!Number.isFinite(expiresAt) || expiresAt <= now || expiresAt > now + MaxPresenceTtlMs) return
          const key = presenceEntryKey(message.entry)
          const current = presenceEntries.get(key)

          if (current !== undefined && current.updatedAt > message.entry.updatedAt) return
          presenceEntries.set(key, message.entry)
          yield* schedulePresenceExpiry(key, message.entry)
        } else {
          let removed = false

          for (const [key, entry] of presenceEntries) {
            if (localPresenceKeys.has(key)) continue

            if (entry.id !== message.entry.id || entry.updatedAt > message.entry.updatedAt) continue
            clearPresenceExpiryTimer(key)
            presenceEntries.delete(key)
            removed = true
          }

          if (!removed) return
        }

        yield* publishPresenceMessage(message)
      })

    const notifyPresenceSafely = (message: LivePresenceMessage) =>
      fanout.notifyPresence(message).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            liveTelemetry.counter('live_presence_fanout_notify_failed_total', { channel: 'presence' })
            liveTelemetry.log('live.presence.fanout.notify_failed', { outcome: 'error' })
          })
        ),
        Effect.ignore
      )

    const broadcastPresenceMessage = (message: LivePresenceMessage) =>
      Effect.gen(function* () {
        yield* applyPresenceMessage(message)
        yield* notifyPresenceSafely(message)
      })

    const broadcastPresenceRemoval = (entry: LivePresenceEntry) =>
      Effect.gen(function* () {
        yield* publishPresenceMessage({ type: 'remove', entry })
        yield* notifyPresenceSafely({ type: 'remove', entry })
      })

    const degradePresence = () =>
      Effect.gen(function* () {
        const removed = yield* Effect.sync(() => {
          const entries: LivePresenceEntry[] = []

          for (const [key, entry] of presenceEntries) {
            if (localPresenceKeys.has(key)) continue
            clearPresenceExpiryTimer(key)
            presenceEntries.delete(key)
            entries.push(entry)
          }

          return entries
        })

        yield* Effect.forEach(removed, entry => publishPresenceMessage({ type: 'remove', entry }), { concurrency: 1 })
        liveTelemetry.counter('live_presence_degraded_total', { reason: 'fanout_dispatch_dropped' })
        liveTelemetry.log('live.presence.degraded', { outcome: 'error' })
      })

    const reAdvertiseLocalPresence = () =>
      Effect.forEach(
        [...localPresenceKeys].flatMap(key => {
          const entry = presenceEntries.get(key)

          return entry === undefined ? [] : [entry]
        }),
        entry => notifyPresenceSafely({ type: 'upsert', entry }),
        { concurrency: 1 }
      ).pipe(Effect.asVoid)

    const fanoutLifecycleSubscription = yield* fanout.subscribeLifecycle((event: LiveEventFanoutLifecycleEvent) => {
      switch (event.kind) {
        case 'listen_disconnected':
        case 'listen_reconnecting':
          return degradePresence()
        case 'listen_reconnected':
          return requestCatchup().pipe(Effect.flatMap(() => reAdvertiseLocalPresence()))
        case 'read_catchup':
          return requestCatchup()
        case 'dispatch_dropped':
          return event.channel === 'presence' ? degradePresence() : requestCatchup()
        case 'read_delayed':
        case 'notify_failed':
          return Effect.void
      }
    })

    const fanoutPresenceSubscription = yield* fanout.subscribePresence(
      (message: LiveEventFanoutPresenceNotification) => applyPresenceMessage(message)
    )

    const schedulePresenceExpiry = (key: string, entry: LivePresenceEntry) => Effect.gen(function* () {
      clearPresenceExpiryTimer(key)
      const delayMs = Math.max((parseDate(entry.expiresAt)?.getTime() ?? Number.NaN) - (yield* Clock.currentTimeMillis), 0)

      const timer = runBackground(
        'expiring live presence',
        Effect.sleep(delayMs).pipe(
          Effect.andThen(
            Effect.suspend(() => {
              const current = presenceEntries.get(key)

              if (current?.id !== entry.id || current.expiresAt !== entry.expiresAt) return Effect.void
              localPresenceKeys.delete(key)
              presenceEntries.delete(key)
              presenceExpiryTimers.delete(key)

              return broadcastPresenceRemoval(current)
            })
          ),
          Effect.ignore
        )
      )

      presenceExpiryTimers.set(key, timer)
    })

    const append = (candidate: LiveEvent) =>
      db.transaction(tx => appendWithDb(tx, candidate)).pipe(Effect.tap(event => publishPersisted(event)))

    const subscribe = (actor: ActorContext, candidate: LiveSubscribeInput, sink: LiveEventSink) => {
      let registeredRecord: SubscriptionRecord | undefined

      return Effect.gen(function* () {
        if (!RuntimeType.isFunction(sink?.deliver))
          return yield* new BadRequestError('Invalid live subscription sink')

        const input = yield* Effect.try({
          try: () => validateSubscribeInput(candidate),
          catch: toApiError
        })

        const subscriptionId = createId()

        const record: SubscriptionRecord = {
          subscriptionId,
          actor,
          scope: input.scope,
          sink,
          pending: new Map(),
          deliveredEventIds: new Set(),
          lastScannedCommitPosition: 0n,
          subscriptionStatus: { state: 'active' },
          replaying: true
        }

        registeredRecord = record

        // Registration precedes replay. Events committed while the replay query is in flight
        // are buffered here and merged with the replay result before the handle is returned.
        yield* Effect.sync(() => {
          subscribers.set(subscriptionId, record)
        })
        // The legacy replay is ordered by createdAt/id, not commit position. Capture the
        // durable head after registration so recovery can scan every commit after this fence.
        const beforeLegacyHeadCapture = testHooks.beforeLegacyHeadCapture

        if (beforeLegacyHeadCapture !== undefined)
          yield* Effect.tryPromise({
            try: () => Promise.resolve(beforeLegacyHeadCapture()),
            catch: toApiError
          })
        const registrationCommitPosition = yield* latestCommitPosition()
        record.lastScannedCommitPosition = registrationCommitPosition

        const events = yield* replay(actor, {
          scope: input.scope,
          ...(input.fromEventId === undefined ? undefined : { afterEventId: input.fromEventId }),
          ...(input.limit === undefined ? undefined : { limit: input.limit })
        }).pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              subscribers.delete(subscriptionId)
            })
          )
        )

        if (record.setupFailure !== undefined) return yield* Effect.fail(record.setupFailure)
        let afterPosition = 0n

        if (input.fromEventId !== undefined) {
          const beforeLegacyFromEventPositionLookup = testHooks.beforeLegacyFromEventPositionLookup

          if (beforeLegacyFromEventPositionLookup !== undefined)
            yield* Effect.tryPromise({
              try: () => Promise.resolve(beforeLegacyFromEventPositionLookup()),
              catch: toApiError
            })

          const [afterRow] = yield* db
            .select({ commitPosition: liveEvents.commitPosition })
            .from(liveEvents)
            .where(eq(liveEvents.id, input.fromEventId))
            .limit(1)

          afterPosition = afterRow?.commitPosition ?? 0n
        }

        const commitPrefix = yield* replayLegacyCommitPrefix(
          actor,
          input.scope,
          afterPosition < 0n ? 0n : afterPosition,
          registrationCommitPosition
        ).pipe(Effect.tapError(() => Effect.sync(() => subscribers.delete(subscriptionId))))

        const mergedById = new Map<string, LiveEvent>()

        for (const event of [...events, ...commitPrefix, ...record.pending.values()]) mergedById.set(event.id, event)

        if (mergedById.size > limits.maxLegacyInitialVisibleEvents) {
          subscribers.delete(subscriptionId)

          return yield* new LiveSnapshotRequiredError()
        }

        const mergedEvents = [...mergedById.values()].sort(compareLiveEventPositions)
        yield* Effect.sync(() => {
          for (const event of mergedEvents) rememberLegacyDelivered(record, event.id)
          record.replaying = false
          record.pending.clear()
        })

        return {
          subscriptionId,
          events: mergedEvents,
          status: () =>
            Effect.sync(() =>
              record.subscriptionStatus.state === 'active'
                ? { state: 'active' as const }
                : {
                    state: 'recovery_required' as const,
                    reason: record.subscriptionStatus.reason ?? 'server_error'
                  }
            ),
          dispose: () =>
            Effect.sync(() => {
              subscribers.delete(subscriptionId)
            })
        }
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (registeredRecord !== undefined) {
              subscribers.delete(registeredRecord.subscriptionId)
              registeredRecord.pending.clear()
              registeredRecord.replaying = false
            }
          })
        )
      )
    }

    const subscribeWeb = (
      actor: ActorContext,
      candidate: LiveWebSubscribeInputValue,
      sink: LiveFrameSink,
      owner?: string
    ) => {
      let registeredSubscriptionId: string | undefined

      const setup = Effect.gen(function* () {
        if (!RuntimeType.isFunction(sink?.deliverFrame))
          return yield* new BadRequestError('Invalid web live subscription sink')

        const input = yield* Effect.try({
          try: () => validateWebSubscribeInput(candidate),
          catch: toApiError
        })

        const subscriptionId = createId()
        registeredSubscriptionId = subscriptionId

        const record: WebSubscriptionRecord = {
          subscriptionId,
          ...(owner === undefined ? undefined : { owner }),
          actor,
          scope: input.scope,
          sink,
          pendingEventIds: new Set(),
          emittedPairs: new Map(),
          acknowledgedEventIds: new Set(),
          emittedEventIds: new Set(),
          deliveryLock: Semaphore.makeUnsafe(1),
          drainState: { requested: false, requestedFromAcknowledged: false, terminal: false },
          subscriptionStatus: { state: 'active' },
          state: 'replaying',
          disposed: false,
          lastScannedCursor: cursorForPosition(0n),
          queuedFrames: 0,
          nextSequence: 0
        }

        // Registration precedes replay. The awaiting_replay_ack state is a second handoff
        // fence: live frames cannot call the sink until the RPC result has been acknowledged.
        yield* Effect.sync(() => {
          webSubscribers.set(subscriptionId, record)
        })

        const replayHead = yield* latestCommitPosition()
        const afterWebRegistrationBeforeReplay = testHooks.afterWebRegistrationBeforeReplay

        if (afterWebRegistrationBeforeReplay !== undefined)
          yield* Effect.tryPromise({
            try: () => Promise.resolve(afterWebRegistrationBeforeReplay()),
            catch: toApiError
          })

        const replayPage = yield* replayWeb(
          actor,
          {
            scope: input.scope,
            // A new browser stream fences at the registration head. Historical
            // replay remains explicit through replayWeb or an origin cursor.
            afterCursor: input.afterCursor ?? cursorForPosition(replayHead),
            ...(input.limit === undefined ? undefined : { limit: input.limit })
          },
          replayHead
        )

        const frames: LiveFrameValue[] = []

        for (const event of replayPage.events) {
          const frame = {
            kind: 'replay_event',
            subscriptionId,
            sequence: nextWebSequence(record),
            event
          } satisfies LiveFrameValue

          frames.push(frame)
          rememberEmittedPair(record, frame)
        }

        const replayComplete = {
          kind: 'replay_complete',
          subscriptionId,
          sequence: nextWebSequence(record),
          scannedThrough: replayPage.scannedThrough,
          ...(replayPage.readAgain === undefined ? undefined : { readAgain: replayPage.readAgain })
        } satisfies LiveFrameValue

        frames.push(replayComplete)
        rememberEmittedPair(record, replayComplete)

        // Do not include buffered live frames in the RPC result. They are emitted only after
        // the client acks the exact replay_complete pair, which makes result/callback ordering
        // independent of transport scheduling.
        yield* Effect.sync(() => {
          record.lastScannedCursor = replayPage.scannedThrough
          // replay_complete already tells the client its scanned-through cursor; a watermark at the same
          // cursor after the handoff would be redundant.
          record.lastScheduledWatermarkCursor = replayPage.scannedThrough
          record.state = 'awaiting_replay_ack'
        })

        return {
          subscriptionId,
          frames,
          scannedThrough: replayPage.scannedThrough,
          status: () =>
            Effect.sync(() =>
              record.subscriptionStatus.state === 'active'
                ? { state: 'active' as const }
                : {
                    state: 'recovery_required' as const,
                    reason: record.subscriptionStatus.reason ?? 'server_error'
                  }
            ),
          dispose: () => disposeWebSubscription(subscriptionId)
        }
      })

      return setup.pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (registeredSubscriptionId !== undefined) webSubscribers.delete(registeredSubscriptionId)
          })
        )
      )
    }

    const ack = (actor: ActorContext, candidate: LiveAckInput) =>
      Effect.gen(function* () {
        const input = yield* Effect.try({
          try: () => validateAckInput(candidate),
          catch: toApiError
        })

        const subscription = input.subscriptionId === undefined ? undefined : subscribers.get(input.subscriptionId)

        if (input.subscriptionId !== undefined && subscription === undefined)
          return yield* new BadRequestError('Unknown live subscription')

        if (subscription !== undefined && encodeJsonStringSync(subscription.scope) !== encodeJsonStringSync(input.scope))
          return yield* new BadRequestError('Live ack scope does not match subscription')

        yield* assertEventVisible(actor, input.scope, input.eventId)
        yield* Effect.sync(() => {
          if (subscription !== undefined) subscription.lastAckedEventId = input.eventId
        })

        return {
          eventId: input.eventId,
          ...(input.subscriptionId === undefined ? undefined : { subscriptionId: input.subscriptionId }),
          acknowledged: true as const,
          acknowledgedAt: (yield* currentDate).toISOString()
        }
      })

    const ackWeb = (actor: ActorContext, candidate: LiveWebAckInput, owner?: string) =>
      Effect.gen(function* () {
        const input = yield* Effect.try({
          try: () => validateWebAckInput(candidate),
          catch: toApiError
        })

        const subscription = webSubscribers.get(input.subscriptionId)

        if (subscription === undefined) return yield* new BadRequestError('Unknown live subscription')

        if (subscription.owner !== owner)
          return yield* new BadRequestError('Live subscription owner does not match')

        if (subscription.actor.actorType !== actor.actorType || subscription.actor.actorId !== actor.actorId)
          return yield* new BadRequestError('Live subscription actor does not match')

        if (encodeJsonStringSync(subscription.scope) !== encodeJsonStringSync(input.scope))
          return yield* new BadRequestError('Live ack scope does not match subscription')

        const pair = subscription.emittedPairs.get(emittedPairKey(input.cursor, input.frameSequence))

        if (pair === undefined)
          return yield* new BadRequestError('Live ack does not match an emitted frame')

        if (
          subscription.lastAckedFrameSequence !== undefined &&
          input.frameSequence < subscription.lastAckedFrameSequence
        )
          return yield* new BadRequestError('Live ack regresses the delivered stream')

        // The client acknowledges an event with the watermark after it, so the lag is the newest event that ack covers.
        const committedAt = acknowledgeEmittedEvents(subscription, input.frameSequence)

        if (committedAt !== undefined)
          liveTelemetry.gauge(
            'projection_lag_seconds',
            Math.max(0, ((yield* Clock.currentTimeMillis) - committedAt) / 1_000),
            { projection: 'live_web_ack' }
          )

        if (subscription.state === 'awaiting_replay_ack') {
          // The replay_complete pair is the only pair that opens the live handoff. A replay
          // event pair may be acknowledged independently but cannot release queued frames.
          if (pair.kind !== 'replay_complete')
            return yield* new BadRequestError('Live subscription requires replay_complete acknowledgement')

          subscription.state = 'live'
          subscription.pendingEventIds.clear()
          // The replay-complete acknowledgement must return before post-boundary callbacks begin.
          // Otherwise the RPC waits for the entire durable backlog while the browser is still
          // buffering pre-ready frames, creating a handshake deadlock/backpressure loop.
          runBackground(webDelivery, Effect.sleep(0).pipe(Effect.andThen(requestWebDrain(subscription)), Effect.ignore))
        }

        subscription.lastAckedCursor = input.cursor
        subscription.lastAckedFrameSequence = input.frameSequence

        return {
          subscriptionId: input.subscriptionId,
          cursor: input.cursor,
          frameSequence: input.frameSequence,
          acknowledged: true as const,
          acknowledgedAt: (yield* currentDate).toISOString()
        }
      })

    const publishPresence = (
      actor: ActorContext,
      session: LivePresenceSession,
      candidate: LivePresencePublishInput
    ) =>
      Effect.gen(function* () {
        const input = yield* Effect.try({
          try: () => validatePresencePublishInput(candidate),
          catch: toApiError
        })

        yield* replayAccessCondition(actor, input.scope)
        yield* cleanupPresence()
        const now = yield* currentDate
        const key = presenceKey(actor, session, input)
        const previous = presenceEntries.get(key)

        const entry: LivePresenceEntry = {
          id: previous?.id ?? createId(),
          workspaceId: input.scope.workspaceId,
          scope: input.scope,
          state: input.state,
          ...(input.subjectId === undefined ? undefined : { subjectId: input.subjectId }),
          metadata: input.metadata ?? {},
          actorId: actor.actorId,
          actorType: actor.actorType,
          clientKind: session.clientKind,
          ...(session.clientInstanceId === undefined ? undefined : { clientInstanceId: session.clientInstanceId }),
          updatedAt: now.toISOString(),
          expiresAt: toIso(now.getTime() + (input.ttlSeconds ?? 30) * 1000)
        }

        localPresenceKeys.add(key)
        presenceEntries.set(key, entry)
        yield* schedulePresenceExpiry(key, entry)
        yield* broadcastPresenceMessage({ type: 'upsert', entry })

        return entry
      })

    const subscribePresence = (
      actor: ActorContext,
      candidate: LivePresenceSubscribeInput,
      sink: LivePresenceSink
    ) =>
      Effect.gen(function* () {
        if (!RuntimeType.isFunction(sink?.deliverPresence))
          return yield* new BadRequestError('Invalid live presence sink')

        const input = yield* Effect.try({
          try: () => validatePresenceSubscribeInput(candidate),
          catch: toApiError
        })

        yield* replayAccessCondition(actor, input.scope)
        yield* cleanupPresence()
        const visibleEntries: LivePresenceEntry[] = []

        for (const entry of presenceEntries.values()) {
          if (yield* canSeePresence(actor, input.scope, entry)) visibleEntries.push(entry)
        }

        const subscriptionId = createId()

        yield* Effect.sync(() => {
          presenceSubscribers.set(subscriptionId, {
            subscriptionId,
            actor,
            scope: input.scope,
            sink
          })
        })

        return {
          subscriptionId,
          entries: visibleEntries,
          dispose: () =>
            Effect.sync(() => {
              presenceSubscribers.delete(subscriptionId)
            })
        }
      })

    const clearPresence = (
      actor: ActorContext,
      workspaceId: string,
      session: LivePresenceSession,
      scope?: LiveScope
    ) =>
      Effect.gen(function* () {
        if (actor.workspaceId !== undefined && actor.workspaceId !== workspaceId)
          return yield* new ForbiddenError('Presence workspace does not match the authenticated actor')

        if (scope !== undefined) {
          if (scope.workspaceId !== workspaceId)
            return yield* new ForbiddenError('Presence scope does not match the authenticated workspace')
          yield* replayAccessCondition(actor, scope)
        }

        const removed = yield* Effect.sync(() => {
          const entries: LivePresenceEntry[] = []

          for (const [key, entry] of presenceEntries) {
            if (entry.workspaceId !== workspaceId) continue

            if (scope !== undefined && encodeJsonStringSync(entry.scope) !== encodeJsonStringSync(scope)) continue

            if (presenceEntryBelongsToSession(entry, actor, session)) {
              clearPresenceExpiryTimer(key)
              localPresenceKeys.delete(key)
              presenceEntries.delete(key)
              entries.push(entry)
            }
          }

          return entries
        })

        yield* Effect.forEach(
          removed,
          entry => broadcastPresenceRemoval(entry),
          { concurrency: 1 }
        )
      })

    const service = LiveEventService.of({
      append,
      replay,
      replayWeb,
      validateWebCursor: (actor: ActorContext, input: LiveWebSubscribeInputValue) =>
        Effect.gen(function* () {
          const validatedInput = validateWebSubscribeInput(input)
          yield* scanLog(actor, { ...validatedInput, limit: 1 })
        }).pipe(Effect.asVoid),
      currentWebHeadCursor: latestCommitPosition().pipe(Effect.map(cursorForPosition)),
      subscribe,
      subscribeWeb,
      ack,
      ackWeb,
      publishPresence,
      subscribePresence,
      clearPresence,
      withTransaction: operation =>
        Effect.gen(function* () {
          let pendingEvents: readonly LiveEvent[] = []

          // The events go in last: writing one takes the cursor commit lock, held from then until commit.
          // A rerun transaction starts with an empty queue.
          const result = yield* db.transaction(tx =>
            Effect.suspend(() => {
              const candidates: LiveEvent[] = []

              return operation({
                db: tx,
                append: candidate =>
                  Effect.sync(() => {
                    candidates.push(candidate)
                  }),
                appendMany: queued =>
                  Effect.sync(() => {
                    candidates.push(...queued)
                  })
              }).pipe(
                Effect.tap(() =>
                  candidates.length === 0
                    ? Effect.void
                    : validateManyForAppend(tx, candidates).pipe(
                        Effect.flatMap(validated =>
                          beforeCommit(
                            insertValidatedEventsWithDb(tx, validated).pipe(
                              Effect.tap(events =>
                                Effect.sync(() => {
                                  pendingEvents = events
                                })
                              ),
                              Effect.asVoid,
                              Effect.orDie
                            )
                          )
                        )
                      )
                )
              )
            })
          )

          const onlyEvent = pendingEvents.length === 1 ? pendingEvents[0] : undefined

          if (onlyEvent === undefined) yield* publishPersistedBatch(pendingEvents)
          else yield* publishPersisted(onlyEvent)

          return result
        })
    })

    return {
      service,
      fanoutSubscriptions: [fanoutSubscription, fanoutLifecycleSubscription, fanoutPresenceSubscription],
      cleanup: () =>
        Effect.sync(() => {
          catchupState.stopped = true

          for (const timer of presenceExpiryTimers.values()) timer.interruptUnsafe()
          presenceExpiryTimers.clear()
          presenceSubscribers.clear()
          subscribers.clear()
          webSubscribers.clear()
        })
    }
  })
  )
)
