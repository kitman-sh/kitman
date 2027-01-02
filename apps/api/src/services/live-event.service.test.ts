import * as Clock from 'effect/Clock'
import { toDate, wallClockDate, wallClockMillis } from '@kitman/core/time'
import { TestFailure } from '@kitman/core/test-failure'
import * as Cause from 'effect/Cause'
import * as RuntimeType from '@kitman/core/runtime-type'
import { LiveEventTypes, type LiveEvent, type LiveFrame, type LivePresenceMessage } from '@kitman/core'
import { getProcessTelemetry } from '@kitman/core/observability'
import { contextPacks, liveEvents, stepAttempts, memories, teams, tasks, workSessions } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Deferred from 'effect/Deferred'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Scope from 'effect/Scope'
import { describe, expect, onTestFinished, vi, it } from '@effect/vitest'
import type { ActorContext } from '../auth/actor-context'
import { CurrentWork } from '../main-thread-watch'
import { BadRequestError, ForbiddenError, InternalError, NotFoundError, toApiError } from '../http-error'
import { Db } from '../infra/db'
import {
  LiveEventFanoutService,
  type LiveEventFanoutLifecycleEvent,
  type LiveEventFanoutNotification
} from './live-event-fanout.service'
import {
  configureLiveEventServiceLimitsForTests,
  configureLiveEventServiceTestHooksForTests,
  LiveEventService,
  LiveEventServiceLive
} from './live-event.service'
import { WorkspaceAccessService } from './workspace-access.service'
import { objectProperty, queryChunks, stringChunk, type SqlPartValue } from '../test/fake-sql'
import { taskRowFixture } from '../test/task-fixtures'

const actor: ActorContext = {
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  delegatedByUserId: 'user-1',
  toolName: 'OpenCode'
}

type TeamRow = { readonly id: string; readonly workspaceId: string; readonly name: string }

const teamRow = (overrides: Partial<TeamRow> = {}): TeamRow => ({
  id: 'team-1',
  workspaceId: 'ws_1',
  name: 'Team One',
  ...overrides
})

const taskRow = (overrides: Partial<typeof tasks.$inferSelect> = {}): typeof tasks.$inferSelect =>
  taskRowFixture({
    id: 'task-1',
    taskKey: 'KIT-1',
    workspaceId: 'ws_1',
    teamId: 'team-1',
    title: 'Wire live events',
    description: null,
    acceptanceCriteriaJson: [],
    createdAt: toDate(0),
    updatedAt: toDate(0),
    ...overrides
  })

const sessionRow = (overrides: Partial<typeof workSessions.$inferSelect> = {}): typeof workSessions.$inferSelect => ({
  id: 'session-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  actorType: 'agent',
  actorId: 'agent-identity-1',
  actorName: null,
  delegatedByUserId: null,
  agentName: 'Hermes',
  agentIdentityId: 'agent-identity-1',
  runtimeMetadataJson: {},
  modelMetadataJson: {},
  status: 'active',
  summary: null,
  startedAt: toDate(0),
  endedAt: null,
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

const stepAttemptRow = (
  overrides: Partial<typeof stepAttempts.$inferSelect> = {}
): typeof stepAttempts.$inferSelect => ({
  captureJson: null,
  id: 'step-attempt-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  sessionId: 'session-1',
  runId: 'run-1',
  stepKey: 'implementation',
  sequence: 1,
  required: true,
  attempt: 1,
  retryOfAttemptId: null,
  waitingFor: null,
  deferredName: null,
  checkout: null,
  repoBindingId: null,
  branch: null,
  baseRevision: null,
  revision: null,
  launchJson: null,
  choiceRecordJson: null,
  submittedOutputJson: null,
  status: 'running',
  // SAFETY: test double; only the members this test exercises are provided.
  inputManifestJson: {} as never,
  // SAFETY: test double; only the members this test exercises are provided.
  executionJson: {} as never,
  outputJson: null,
  briefJson: null,
  outputRejections: 0,
  failureSummary: null,
  reviewEvidenceJson: [],
  terminalIdempotencyKey: null,
  deadlineAt: null,
  tokensReported: null,
  inputTokens: null,
  outputTokens: null,
  cachedTokens: null,
  tokensLease: null,
  startedAt: null,
  completedAt: null,
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

const memoryRow = (overrides: Partial<typeof memories.$inferSelect> = {}): typeof memories.$inferSelect => ({
  id: 'memory-1',
  workspaceId: 'ws_1',
  scopeType: 'team',
  scopeId: 'team-1',
  kind: 'rule',
  content: 'Use the existing API boundary.',
  status: 'accepted',
  confidence: 'medium',
  sourceType: null,
  sourceId: null,
  createdByActorType: 'agent',
  createdByActorId: 'agent-identity-1',
  approvedByUserId: null,
  search: '',
  createdAt: toDate(0),
  updatedAt: toDate(0),
  ...overrides
})

const contextPackRow = (
  overrides: Partial<typeof contextPacks.$inferSelect> = {}
): typeof contextPacks.$inferSelect => ({
  id: 'context-pack-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  mode: 'implementation',
  contentMarkdown: '# Context',
  launchBriefJson: { mode: 'implementation', taskTitle: 'Task', teamName: 'Team', summary: 'Context.' },
  contextIndexJson: [],
  retrievalRefsJson: [],
  relevanceSummaryJson: { included: [], omitted: [], notes: [] },
  budgetJson: { maxMarkdownChars: 100000, markdownChars: 9, indexedItemCount: 0, retrievalRefCount: 0 },
  includedKitIdsJson: [],
  includedMemoryIdsJson: [],
  includedDecisionIdsJson: [],
  includedProposalIdsJson: [],
  includedSessionIdsJson: [],
  createdByActorType: 'agent',
  createdByActorId: 'agent-identity-1',
  createdAt: toDate(0),
  ...overrides
})

const liveEventRow = (overrides: Partial<typeof liveEvents.$inferSelect> = {}): typeof liveEvents.$inferSelect => ({
  id: 'evt-1',
  workspaceId: 'ws_1',
  teamId: 'team-1',
  taskId: 'task-1',
  sessionId: null,
  stepAttemptId: null,
  agentIdentityId: null,
  memoryId: null,
  decisionId: null,
  decisionRef: null,
  recipientUserId: null,
  contextPackId: null,
  type: LiveEventTypes.TaskUpdated,
  source: '/workspaces/ws_1/tasks/task-1',
  subject: null,
  dataJson: { changedFields: ['status'] },
  invalidationKeys: null,
  actorType: 'delegated_agent',
  actorId: 'agent-1',
  commitPosition: BigInt(1),
  committedAt: toDate('2026-05-30T12:00:00.000Z'),
  createdAt: toDate('2026-05-30T12:00:00.000Z'),
  ...overrides
})

const webWorkspaceEventRow = (
  position: bigint,
  overrides: Partial<typeof liveEvents.$inferSelect> = {}
): typeof liveEvents.$inferSelect =>
  liveEventRow({
    id: `web-evt-${position.toString()}`,
    teamId: null,
    taskId: null,
    type: LiveEventTypes.SelectorChanged,
    source: '/workspaces/ws_1',
    dataJson: {
      kind: 'selector',
      operation: 'changed',
      workspaceId: 'ws_1',
      selectorKind: 'workspace',
      authorized: true
    },
    commitPosition: position,
    committedAt: wallClockDate(),
    createdAt: wallClockDate(),
    ...overrides
  })

const unknownToBrowsers = (position: bigint) =>
  webWorkspaceEventRow(position, { id: `unknown-${position.toString()}`, type: 'dev.kitman.not_yet_known.v1' })

const liveEvent = (overrides: Partial<LiveEvent> = {}): LiveEvent => ({
  id: 'evt-1',
  specversion: '1.0',
  type: LiveEventTypes.TaskUpdated,
  source: '/workspaces/ws_1/tasks/task-1',
  subject: 'task-1',
  time: '2026-05-30T12:00:00.000Z',
  datacontenttype: 'application/json',
  workspaceid: 'ws_1',
  teamid: 'team-1',
  taskid: 'task-1',
  actorid: 'agent-1',
  actortype: 'delegated_agent',
  data: { changedFields: ['status'] },
  ...overrides
})

const workspaceLiveEvent = (id: string): LiveEvent => {
  const {
    teamid: _teamid,
    taskid: _taskid,
    subject: _subject,
    ...event
  } = liveEvent({
    id,
    type: LiveEventTypes.SelectorChanged,
    source: '/workspaces/ws_1',
    data: {
      kind: 'selector',
      operation: 'changed',
      workspaceId: 'ws_1',
      selectorKind: 'workspace',
      authorized: true
    }
  })

  return event
}

type FakeSelectRow =
  | typeof stepAttempts.$inferSelect
  | typeof contextPacks.$inferSelect
  | typeof liveEvents.$inferSelect
  | typeof memories.$inferSelect
  | TeamRow
  | typeof tasks.$inferSelect
  | typeof workSessions.$inferSelect

function containsQueryChunk<ValueType>(value: ValueType, target: string): boolean {
  if (stringChunk(value) === target) return true

  return (queryChunks(value) ?? []).some(chunk => containsQueryChunk(chunk, target))
}

function paramValue<ValueType>(value: ValueType): SqlPartValue {
  if (Array.isArray(value)) return value.map(paramValue)

  return objectProperty(value, 'value')
}

function conditionFromChunks(chunks: readonly unknown[]) {
  return { queryChunks: chunks }
}

function comparableValue<ColumnType>(row: FakeSelectRow, column: ColumnType) {
  if (column === stepAttempts.id) return objectProperty(row, 'id')

  if (column === stepAttempts.workspaceId) return objectProperty(row, 'workspaceId')

  if (column === stepAttempts.teamId) return objectProperty(row, 'teamId')

  if (column === stepAttempts.taskId) return objectProperty(row, 'taskId')

  if (column === stepAttempts.sessionId) return objectProperty(row, 'sessionId')

  if (column === contextPacks.id) return objectProperty(row, 'id')

  if (column === liveEvents.id) return objectProperty(row, 'id')

  if (column === liveEvents.workspaceId) return objectProperty(row, 'workspaceId')

  if (column === liveEvents.teamId) return objectProperty(row, 'teamId')

  if (column === liveEvents.taskId) return objectProperty(row, 'taskId')

  if (column === liveEvents.sessionId) return objectProperty(row, 'sessionId')

  if (column === liveEvents.stepAttemptId) return objectProperty(row, 'stepAttemptId')

  if (column === liveEvents.agentIdentityId) return objectProperty(row, 'agentIdentityId')

  if (column === liveEvents.memoryId) return objectProperty(row, 'memoryId')

  if (column === liveEvents.contextPackId) return objectProperty(row, 'contextPackId')

  if (column === liveEvents.decisionRef) return objectProperty(row, 'decisionRef')

  if (column === liveEvents.decisionId) return objectProperty(row, 'decisionId')

  if (column === liveEvents.recipientUserId) return objectProperty(row, 'recipientUserId')

  if (column === liveEvents.commitPosition) return objectProperty(row, 'commitPosition')

  if (column === liveEvents.createdAt) return objectProperty(row, 'createdAt')

  if (column === memories.id) return objectProperty(row, 'id')

  if (column === teams.id) return objectProperty(row, 'id')

  if (column === teams.organizationId) return objectProperty(row, 'workspaceId')

  if (column === tasks.id) return objectProperty(row, 'id')

  if (column === workSessions.id) return objectProperty(row, 'id')

  throw new Error('Unsupported fake DB predicate')
}

function valuesEqual<LeftType, RightType>(left: LeftType, right: RightType) {
  if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime()

  return Object.is(left, right)
}

function valueGreaterThan<LeftType, RightType>(left: LeftType, right: RightType) {
  if (left instanceof Date && right instanceof Date) return left.getTime() > right.getTime()

  if (RuntimeType.isString(left) && RuntimeType.isString(right)) return left.localeCompare(String(right)) > 0

  if (RuntimeType.isBigInt(left) && RuntimeType.isBigInt(right)) return left > right

  throw new Error('Unsupported fake DB greater-than predicate')
}

function evaluateComparison(row: FakeSelectRow, chunks: readonly unknown[]) {
  for (let index = 0; index < chunks.length; index += 1) {
    const operator = stringChunk(chunks[index])

    if (operator === ' = ' && index > 0)
      return valuesEqual(comparableValue(row, chunks[index - 1]), paramValue(chunks[index + 1]))

    if (operator === ' > ' && index > 0)
      return valueGreaterThan(comparableValue(row, chunks[index - 1]), paramValue(chunks[index + 1]))

    if (operator?.includes(' is null') && index > 0) return comparableValue(row, chunks[index - 1]) === null

    if (operator === ' in ') {
      const values = paramValue(chunks[index + 1])

      return (
        index > 0 &&
        Array.isArray(values) &&
        values.some(value => valuesEqual(comparableValue(row, chunks[index - 1]), value))
      )
    }
  }

  return undefined
}

function evaluateCondition<ConditionType>(row: FakeSelectRow, condition: ConditionType): boolean {
  const chunks = queryChunks(condition)

  if (!chunks) return true

  if (chunks.length === 1) return evaluateCondition(row, chunks[0])

  // Drizzle renders and/or as "((", left, ") and (", right, "))"; parentheses are only grouping.
  const keyword = <ChunkType>(chunk: ChunkType) => stringChunk(chunk)?.replace(/[()]/gu, '').trim()

  if (chunks.length >= 3 && keyword(chunks[0]) === '' && keyword(chunks.at(-1)) === '') {
    return evaluateCondition(row, conditionFromChunks(chunks.slice(1, -1)))
  }

  const orIndex = chunks.findIndex(chunk => keyword(chunk) === 'or')

  if (orIndex > 0) {
    return (
      evaluateCondition(row, conditionFromChunks(chunks.slice(0, orIndex))) ||
      evaluateCondition(row, conditionFromChunks(chunks.slice(orIndex + 1)))
    )
  }

  const andIndex = chunks.findIndex(chunk => keyword(chunk) === 'and')

  if (andIndex > 0) {
    return (
      evaluateCondition(row, conditionFromChunks(chunks.slice(0, andIndex))) &&
      evaluateCondition(row, conditionFromChunks(chunks.slice(andIndex + 1)))
    )
  }

  const comparison = evaluateComparison(row, chunks)

  if (comparison !== undefined) return comparison

  return true
}

function matchesWhere<ConditionType>(row: FakeSelectRow, condition: ConditionType) {
  if (condition === undefined) return true

  return evaluateCondition(row, condition)
}

function sortRows(rows: readonly FakeSelectRow[]) {
  return [...rows].sort((left, right) => {
    const leftCommitPosition = objectProperty(left, 'commitPosition')
    const rightCommitPosition = objectProperty(right, 'commitPosition')

    if (RuntimeType.isBigInt(leftCommitPosition) && RuntimeType.isBigInt(rightCommitPosition)) {
      if (leftCommitPosition !== rightCommitPosition) return leftCommitPosition < rightCommitPosition ? -1 : 1
    }

    const leftCreatedAt = objectProperty(left, 'createdAt')
    const rightCreatedAt = objectProperty(right, 'createdAt')

    if (leftCreatedAt instanceof Date && rightCreatedAt instanceof Date) {
      const timeDifference = leftCreatedAt.getTime() - rightCreatedAt.getTime()

      if (timeDifference !== 0) return timeDifference
    }

    const leftId = objectProperty(left, 'id')
    const rightId = objectProperty(right, 'id')

    if (RuntimeType.isString(leftId) && RuntimeType.isString(rightId)) return leftId.localeCompare(rightId)

    return 0
  })
}

type ReplayQueryGate = {
  enabled: boolean
  readonly enter: () => void
  readonly wait: Promise<void>
}

function queryRows<ConditionType>(rows: readonly FakeSelectRow[], condition: ConditionType) {
  const selectedRows = () => sortRows(rows.filter(row => matchesWhere(row, condition)))
  const effect = Effect.succeed(selectedRows())

  return Object.assign(effect, {
    limit: (limit: number) => Effect.succeed(selectedRows().slice(0, limit)),
    orderBy: (...ordering: readonly unknown[]) => {
      const descending = ordering.some(order =>
        (queryChunks(order) ?? []).some(chunk => stringChunk(chunk)?.includes(' desc') === true)
      )

      const ordered = selectedRows()

      if (descending) ordered.reverse()

      return { limit: (limit: number) => Effect.succeed(ordered.slice(0, limit)) }
    }
  })
}

function createDb(input: {
  readonly stepAttempts?: readonly (typeof stepAttempts.$inferSelect)[]
  readonly contextPacks?: readonly (typeof contextPacks.$inferSelect)[]
  readonly liveEvents?: readonly (typeof liveEvents.$inferSelect)[]
  readonly memories?: readonly (typeof memories.$inferSelect)[]
  readonly teams?: readonly TeamRow[]
  readonly tasks?: readonly (typeof tasks.$inferSelect)[]
  readonly sessions?: readonly (typeof workSessions.$inferSelect)[]
  readonly insertedLiveEvents?: (typeof liveEvents.$inferInsert)[]
  readonly liveEventInsertBatchSizes?: number[]
  readonly liveEventSelectCount?: { value: number }
  readonly totalSelectCount?: { value: number }
  readonly insertedTasks?: (typeof tasks.$inferInsert)[]
  readonly replayQueryGate?: ReplayQueryGate
}) {
  let nextInsertedCommitPosition =
    (input.liveEvents ?? []).reduce(
      (maximum, row) => (row.commitPosition > maximum ? row.commitPosition : maximum),
      0n
    ) + 1n

  const insertedCommitPositions = new Map<string, bigint>()

  const insertedLiveEventRow = (values: typeof liveEvents.$inferInsert): typeof liveEvents.$inferSelect => {
    const commitPosition = values.commitPosition ?? insertedCommitPositions.get(values.id) ?? nextInsertedCommitPosition

    if (!insertedCommitPositions.has(values.id)) {
      insertedCommitPositions.set(values.id, commitPosition)
      nextInsertedCommitPosition = commitPosition + 1n
    }

    return liveEventRow({
      id: values.id,
      workspaceId: values.workspaceId,
      teamId: values.teamId ?? null,
      taskId: values.taskId ?? null,
      sessionId: values.sessionId ?? null,
      stepAttemptId: values.stepAttemptId ?? null,
      agentIdentityId: values.agentIdentityId ?? null,
      memoryId: values.memoryId ?? null,
      contextPackId: values.contextPackId ?? null,
      type: values.type,
      source: values.source,
      subject: values.subject ?? null,
      dataJson: values.dataJson ?? {},
      actorType: values.actorType ?? null,
      actorId: values.actorId ?? null,
      commitPosition,
      committedAt: wallClockDate(),
      createdAt: values.createdAt ?? toDate(0)
    })
  }

  const rowsFor = <TableType>(table: TableType) => {
    if (table === stepAttempts) return [...(input.stepAttempts ?? [])]

    if (table === contextPacks) return [...(input.contextPacks ?? [])]

    if (table === liveEvents)
      return [...(input.liveEvents ?? []), ...(input.insertedLiveEvents ?? []).map(insertedLiveEventRow)]

    if (table === memories) return [...(input.memories ?? [])]

    if (table === teams) return [...(input.teams ?? [])]

    if (table === tasks) return [...(input.tasks ?? [])]

    if (table === workSessions) return [...(input.sessions ?? [])]

    return []
  }

  let replayQueryGateUsed = false

  const gatedQueryRows = <ConditionType>(
    rows: readonly FakeSelectRow[],
    condition: ConditionType,
    gate: ReplayQueryGate
  ) => {
    const base = queryRows(rows, condition)

    const waitForReplay = <A>(effect: Effect.Effect<A>) =>
      Effect.gen(function* () {
        yield* Effect.tryPromise({ try: () => gate.wait, catch: toApiError })

        return yield* effect
      })

    return Object.assign(waitForReplay(base), {
      limit: (limit: number) => waitForReplay(base.limit(limit)),
      orderBy: (...ordering: readonly unknown[]) => {
        const ordered = base.orderBy(...ordering)

        return { limit: (limit: number) => waitForReplay(ordered.limit(limit)) }
      }
    })
  }

  const select = () => ({
    from: <TableType>(table: TableType) => {
      if (input.totalSelectCount !== undefined) input.totalSelectCount.value += 1

      if (table === liveEvents && input.liveEventSelectCount !== undefined) input.liveEventSelectCount.value += 1

      return {
        where: <ConditionType>(condition: ConditionType) => {
          const isReplayScan = containsQueryChunk(condition, ' > ')
          const gate = input.replayQueryGate

          if (table === liveEvents && gate?.enabled && !replayQueryGateUsed && isReplayScan) {
            replayQueryGateUsed = true
            gate.enter()

            return gatedQueryRows(rowsFor(table), condition, gate)
          }

          return queryRows(rowsFor(table), condition)
        },
        orderBy: (...ordering: readonly unknown[]) => queryRows(rowsFor(table), undefined).orderBy(...ordering)
      }
    }
  })

  const insert = <TableType>(table: TableType) => {
    if (table === liveEvents) {
      return {
        values: (inputValues: typeof liveEvents.$inferInsert | readonly (typeof liveEvents.$inferInsert)[]) => ({
          returning: () => {
            const values = Array.isArray(inputValues) ? inputValues : [inputValues]
            input.liveEventInsertBatchSizes?.push(values.length)
            input.insertedLiveEvents?.push(...values)

            return Effect.succeed(values.map(insertedLiveEventRow))
          }
        })
      }
    }

    if (table === tasks) {
      return {
        values: (values: typeof tasks.$inferInsert) => ({
          returning: () => {
            input.insertedTasks?.push(values)

            return Effect.succeed([
              taskRow({
                id: values.id,
                workspaceId: values.workspaceId,
                teamId: values.teamId ?? null,
                title: values.title,
                description: values.description ?? null,
                acceptanceCriteriaJson: values.acceptanceCriteriaJson ?? [],
                createdAt: values.createdAt ?? toDate(0),
                updatedAt: values.updatedAt ?? toDate(0)
              })
            ])
          }
        })
      }
    }

    throw new Error('Unsupported fake DB insert')
  }

  const transactionDb = { select, insert }

  return {
    select,
    insert,
    transaction: (operation: (tx: typeof transactionDb) => Effect.Effect<unknown, Error>) => {
      const insertedLiveEventCount = input.insertedLiveEvents?.length ?? 0
      const insertedTaskCount = input.insertedTasks?.length ?? 0

      return operation(transactionDb).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            input.insertedLiveEvents?.splice(insertedLiveEventCount)
            input.insertedTasks?.splice(insertedTaskCount)
          })
        )
      )
    }
  }
}

function createService(input: {
  readonly db: unknown
  readonly workspaceRole?: string
  readonly member?: boolean
  readonly memberChecks?: { value: number }
  readonly keepAlive?: Deferred.Deferred<void>
  readonly fanout?: {
    readonly notifications?: LiveEventFanoutNotification[]
    readonly handlers?: ((notification: LiveEventFanoutNotification) => Effect.Effect<void, Error>)[]
    readonly lifecycleHandlers?: ((event: LiveEventFanoutLifecycleEvent) => Effect.Effect<void, Error>)[]
    readonly presenceHandlers?: ((message: LivePresenceMessage) => Effect.Effect<void, Error>)[]
    readonly notifyFailures?: { remaining: number }
    readonly notifyBatchSizes?: number[]
  }
}) {
  const context = Context.empty().pipe(
    // SAFETY: test double; only the members this test exercises are provided.
    Context.add(Db, input.db as never),
    Context.add(
      WorkspaceAccessService,
      WorkspaceAccessService.of({
        requireWorkspaceMember: () =>
          Effect.suspend(() => {
            if (input.memberChecks !== undefined) input.memberChecks.value += 1

            return input.member === false
              ? Effect.fail(new ForbiddenError('Workspace membership required'))
              : Effect.succeed(input.workspaceRole === undefined ? {} : { workspaceRole: input.workspaceRole })
          })
      })
    ),
    Context.add(
      LiveEventFanoutService,
      input.fanout === undefined
        ? LiveEventFanoutService.of({
            notify: () => Effect.void,
            notifyMany: () => Effect.void,
            subscribe: () => Effect.succeed({ dispose: () => Effect.void }),
            subscribePresence: () => Effect.succeed({ dispose: () => Effect.void }),
            notifyPresence: () => Effect.void,
            subscribeLifecycle: () => Effect.succeed({ dispose: () => Effect.void }),
            status: Effect.succeed({
              listen: 'disconnected',
              read: 'ready',
              reconnectAttempt: 0,
              pendingDispatches: 0,
              inFlightHandlers: 0,
              droppedDispatches: 0,
              presence: 'ready'
            })
          })
        : LiveEventFanoutService.of({
            notify: event =>
              Effect.gen(function* () {
                if (input.fanout?.notifyFailures !== undefined && input.fanout.notifyFailures.remaining > 0) {
                  input.fanout.notifyFailures.remaining -= 1

                  return yield* new TestFailure({ message: 'notify failed' })
                }

                input.fanout?.notifications?.push({ eventId: event.id, workspaceId: event.workspaceid })
              }),
            notifyMany: events =>
              Effect.sync(() => {
                input.fanout?.notifyBatchSizes?.push(events.length)
                input.fanout?.notifications?.push(
                  ...events.map(event => ({ eventId: event.id, workspaceId: event.workspaceid }))
                )
              }),
            subscribe: handler =>
              Effect.sync(() => {
                input.fanout?.handlers?.push(handler)

                return { dispose: () => Effect.void }
              }),
            subscribeLifecycle: handler =>
              Effect.sync(() => {
                input.fanout?.lifecycleHandlers?.push(handler)

                return { dispose: () => Effect.void }
              }),
            subscribePresence: handler =>
              Effect.sync(() => {
                input.fanout?.presenceHandlers?.push(handler)

                return { dispose: () => Effect.void }
              }),
            notifyPresence: message =>
              Effect.forEach(input.fanout?.presenceHandlers ?? [], handler => handler(message), {
                concurrency: 1
              }).pipe(Effect.asVoid),
            status: Effect.succeed({
              listen: 'disconnected',
              read: 'ready',
              reconnectAttempt: 0,
              pendingDispatches: 0,
              inFlightHandlers: 0,
              droppedDispatches: 0,
              presence: 'ready'
            })
          })
    )
  )

  // The service owns background fibers, so its layer scope stays open for the test (or until keepAlive completes).
  const scope = Scope.makeUnsafe()
  const close = () => Effect.runPromise(Scope.close(scope, Exit.void))

  if (input.keepAlive === undefined) onTestFinished(close)
  else void Effect.runPromise(Deferred.await(input.keepAlive)).then(close)

  return Layer.buildWithScope(LiveEventServiceLive.pipe(Layer.provide(Layer.succeedContext(context))), scope).pipe(
    Effect.map(services => Context.get(services, LiveEventService))
  )
}

/** The failure or defect an effect ends with, for asserting on rejected operations. */
const failureOf = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.exit(effect).pipe(Effect.map(exit => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined)))

describe('LiveEventServiceLive', () => {
  it.live('cleans up a registered legacy subscriber when commit-head capture fails', () =>
    Effect.gen(function* () {
      const lifecycleHandlers: ((event: LiveEventFanoutLifecycleEvent) => Effect.Effect<void, Error>)[] = []
      let delivered = 0

      const restoreHook = configureLiveEventServiceTestHooksForTests({
        beforeLegacyHeadCapture: () => {
          throw new TestFailure({ message: 'head query failed' })
        }
      })

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: createDb({ insertedLiveEvents: [] }),
          fanout: { lifecycleHandlers }
        })

        expect(
          yield* failureOf(
            service.subscribe?.(
              actor,
              { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
              { deliver: () => void delivered++ }
            ) ?? Effect.fail(new TestFailure({ message: 'subscribe unavailable' }))
          )
        ).toMatchObject({ message: expect.stringContaining('head query failed') })
        yield* service.append(workspaceLiveEvent('after-head-failure'))
        yield* lifecycleHandlers[0]?.({ kind: 'read_catchup' }) ?? Effect.void
        expect(delivered).toBe(0)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreHook()
          })
        )
      )
    })
  )

  it.live('cleans up a registered legacy subscriber when fromEventId position lookup fails', () =>
    Effect.gen(function* () {
      const lifecycleHandlers: ((event: LiveEventFanoutLifecycleEvent) => Effect.Effect<void, Error>)[] = []
      let delivered = 0

      const restoreHook = configureLiveEventServiceTestHooksForTests({
        beforeLegacyFromEventPositionLookup: () => {
          throw new TestFailure({ message: 'fromEventId position query failed' })
        }
      })

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: createDb({ liveEvents: [webWorkspaceEventRow(1n, { id: 'legacy-cursor' })] }),
          workspaceRole: 'owner',
          fanout: { lifecycleHandlers }
        })

        expect(
          yield* failureOf(
            service.subscribe?.(
              actor,
              { scope: { kind: 'workspace', workspaceId: 'ws_1' }, fromEventId: 'legacy-cursor' },
              { deliver: () => void delivered++ }
            ) ?? Effect.fail(new TestFailure({ message: 'subscribe unavailable' }))
          )
        ).toMatchObject({ message: expect.stringContaining('fromEventId position query failed') })
        yield* service.append(workspaceLiveEvent('after-position-failure'))
        yield* lifecycleHandlers[0]?.({ kind: 'read_catchup' }) ?? Effect.void
        expect(delivered).toBe(0)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreHook()
          })
        )
      )
    })
  )

  it.effect('validates and appends durable CloudEvents-shaped live events', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      const notifications: LiveEventFanoutNotification[] = []

      const service = yield* createService({
        db: createDb({ teams: [teamRow()], tasks: [taskRow()], insertedLiveEvents }),
        fanout: { notifications }
      })

      const appended = yield* service.append(liveEvent())

      expect(appended).toMatchObject(liveEvent())
      expect(insertedLiveEvents).toHaveLength(1)
      expect(insertedLiveEvents[0]).toMatchObject({
        id: 'evt-1',
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1',
        type: LiveEventTypes.TaskUpdated,
        source: '/workspaces/ws_1/tasks/task-1',
        subject: 'task-1',
        dataJson: { changedFields: ['status'] },
        actorType: 'delegated_agent',
        actorId: 'agent-1',
        createdAt: toDate('2026-05-30T12:00:00.000Z')
      })
      expect(notifications).toEqual([{ eventId: 'evt-1', workspaceId: 'ws_1' }])
    })
  )

  it.live('retries a committed notify failure without rolling back the event', () =>
    Effect.gen(function* () {
      const notifications: LiveEventFanoutNotification[] = []

      const service = yield* createService({
        db: createDb({ insertedLiveEvents: [], teams: [teamRow()], tasks: [taskRow()] }),
        fanout: { notifications, notifyFailures: { remaining: 1 } }
      })

      expect(yield* service.append(liveEvent())).toMatchObject({ id: 'evt-1' })
      expect(notifications).toEqual([{ eventId: 'evt-1', workspaceId: 'ws_1' }])
    })
  )

  it.live('heartbeat recovers a committed row after a dropped notify and transient read failure', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      const restoreLimits = configureLiveEventServiceLimitsForTests({ fanoutCatchupIntervalMs: 10 })
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      let readFailuresRemaining = 0
      let drainAttempts = 0

      const restoreHook = configureLiveEventServiceTestHooksForTests({
        beforeWebDrainReplay: () => {
          drainAttempts += 1

          if (readFailuresRemaining > 0) {
            readFailuresRemaining -= 1
            throw new TestFailure({ message: 'temporary database read failure' })
          }
        }
      })

      const scopeRelease = Deferred.makeUnsafe<void>()

      yield* Effect.gen(function* () {
        const observed: LiveFrame[] = []

        const service = yield* createService({
          db: createDb({ liveEvents: [webWorkspaceEventRow(1n)], insertedLiveEvents }),
          workspaceRole: 'owner',
          keepAlive: scopeRelease
        })

        const subscription = yield* requireSubscribeWeb(service)(
          actor,
          { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
          { deliverFrame: frame => void observed.push(frame) }
        )

        const replayComplete = subscription.frames.at(-1)

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })

        if (service.ackWeb === undefined) return yield* new TestFailure({ message: 'Expected web ack support' })
        yield* service.ackWeb(actor, {
          scope: { kind: 'workspace', workspaceId: 'ws_1' },
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        })
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0))

        readFailuresRemaining = 1
        drainAttempts = 0
        insertedLiveEvents.push({
          id: 'heartbeat-event',
          workspaceId: 'ws_1',
          teamId: null,
          taskId: null,
          type: LiveEventTypes.SelectorChanged,
          source: '/workspaces/ws_1',
          dataJson: {
            kind: 'selector',
            operation: 'changed',
            workspaceId: 'ws_1',
            selectorKind: 'workspace',
            authorized: true
          },
          commitPosition: 2n
        })

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10))
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0))
        expect(observed.some(frame => frame.kind === 'live_event' && frame.event.id === 'heartbeat-event')).toBe(false)

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(10))
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0))
        expect(observed.some(frame => frame.kind === 'live_event' && frame.event.id === 'heartbeat-event')).toBe(true)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(scopeRelease, Exit.void)
            restoreHook()
            restoreLimits()
            vi.useRealTimers()
          })
        )
      )
    })
  )

  it.live('keeps passive web catchup polls off the 1-second hot path', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      let totalSelectCalls = 0
      const memberChecks = { value: 0 }

      const baseDb = createDb({
        liveEvents: [webWorkspaceEventRow(1n), webWorkspaceEventRow(2n)],
        teams: [teamRow()]
      })

      const db = {
        ...baseDb,
        select: (...args: Parameters<typeof baseDb.select>) => {
          totalSelectCalls += 1

          return baseDb.select(...args)
        }
      }

      const scopeRelease = Deferred.makeUnsafe<void>()

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db,
          workspaceRole: 'owner',
          memberChecks,
          keepAlive: scopeRelease
        })

        const subscription = yield* requireSubscribeWeb(service)(
          actor,
          { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
          { deliverFrame: () => undefined }
        )

        const replayComplete = subscription.frames.at(-1)

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })

        if (service.ackWeb === undefined) return yield* new TestFailure({ message: 'Expected web ack support' })

        yield* service.ackWeb(actor, {
          scope: { kind: 'workspace', workspaceId: 'ws_1' },
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        })

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0))
        const baselineSelectCalls = totalSelectCalls
        const baselineMemberChecks = memberChecks.value
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(29_000))
        expect(totalSelectCalls).toBe(baselineSelectCalls)
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(2_000))
        // The pass reads the head once; a subscription already at it needs no scan, no cursor lookup, and no redundant access check.
        expect(totalSelectCalls).toBe(baselineSelectCalls + 1)
        expect(memberChecks.value).toBe(baselineMemberChecks)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(scopeRelease, Exit.void)
            vi.useRealTimers()
          })
        )
      )
    })
  )

  it.live('terminates a live subscription when catchup encounters a deleted scoped resource', () =>
    Effect.gen(function* () {
      const lifecycleHandlers: ((event: LiveEventFanoutLifecycleEvent) => Effect.Effect<void, Error>)[] = []
      let failRecovery = false

      const restoreHook = configureLiveEventServiceTestHooksForTests({
        beforeWebDrainReplay: () => {
          if (failRecovery) throw new NotFoundError('scoped resource deleted')
        }
      })

      const scopeRelease = Deferred.makeUnsafe<void>()

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: createDb({ liveEvents: [webWorkspaceEventRow(1n)] }),
          workspaceRole: 'owner',
          keepAlive: scopeRelease,
          fanout: { lifecycleHandlers }
        })

        const subscription = yield* requireSubscribeWeb(service)(
          actor,
          { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
          { deliverFrame: () => undefined }
        )

        const replayComplete = subscription.frames.at(-1)

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay complete' })
        yield* (
          service.ackWeb?.(actor, {
            scope: { kind: 'workspace', workspaceId: 'ws_1' },
            subscriptionId: subscription.subscriptionId,
            cursor: replayComplete.scannedThrough,
            frameSequence: replayComplete.sequence
          }) ?? Effect.fail(new TestFailure({ message: 'ack unavailable' }))
        )
        failRecovery = true
        const lifecycle = lifecycleHandlers[0]

        if (lifecycle === undefined) return yield* new TestFailure({ message: 'Expected lifecycle handler' })
        yield* lifecycle({ kind: 'read_catchup' })
        expect(
          yield* subscription.status?.() ?? Effect.fail(new TestFailure({ message: 'status unavailable' }))
        ).toMatchObject({
          state: 'recovery_required'
        })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(scopeRelease, Exit.void)
            restoreHook()
          })
        )
      )
    })
  )

  it.effect('does not redeliver an event after its live watermark has been acknowledged', () =>
    Effect.gen(function* () {
      const handlers: ((notification: LiveEventFanoutNotification) => Effect.Effect<void, Error>)[] = []
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({ insertedLiveEvents }),
        workspaceRole: 'owner',
        fanout: { handlers }
      })

      const frames: LiveFrame[] = []

      const subscription = yield* requireSubscribeWeb(service)(
        actor,
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        {
          deliverFrame: frame => {
            frames.push(frame)
          }
        },
        'duplicate-ack-session'
      )

      const replayComplete = subscription.frames.at(-1)

      if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
        throw new InternalError({ message: 'Expected replay_complete frame' })
      yield* (
        service.ackWeb?.(
          actor,
          {
            scope: { kind: 'workspace', workspaceId: 'ws_1' },
            subscriptionId: subscription.subscriptionId,
            cursor: replayComplete.scannedThrough,
            frameSequence: replayComplete.sequence
          },
          'duplicate-ack-session'
        ) ?? Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
      )

      const appended = yield* service.append(workspaceLiveEvent('duplicate-after-ack'))

      if (appended.cursor === undefined) throw new InternalError({ message: 'Expected appended event cursor' })
      const appendedCursor = appended.cursor
      yield* waitForTest(() => frames.some(frame => frame.kind === 'live_event' && frame.event.id === appended.id))

      const watermark = frames.findLast(
        frame => frame.kind === 'live_watermark' && frame.scannedThrough === appended.cursor
      )

      if (watermark === undefined || watermark.kind !== 'live_watermark')
        throw new InternalError({ message: 'Expected live watermark frame' })
      yield* (
        service.ackWeb?.(
          actor,
          {
            scope: { kind: 'workspace', workspaceId: 'ws_1' },
            subscriptionId: subscription.subscriptionId,
            cursor: watermark.scannedThrough,
            frameSequence: watermark.sequence
          },
          'duplicate-ack-session'
        ) ?? Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
      )

      const notification = handlers[0]

      if (notification === undefined) throw new InternalError({ message: 'Expected fanout handler' })
      yield* notification({ eventId: appended.id, workspaceId: 'ws_1', cursor: appendedCursor })
      yield* notification({ eventId: appended.id, workspaceId: 'ws_1', cursor: appendedCursor })
      yield* waitForTest(
        () => frames.filter(frame => frame.kind === 'live_event' && frame.event.id === appended.id).length >= 1
      )

      expect(frames.filter(frame => frame.kind === 'live_event' && frame.event.id === appended.id)).toHaveLength(1)
    })
  )

  it.live('recovers durable legacy subscribers after a dropped event dispatch', () =>
    Effect.gen(function* () {
      const rows = [webWorkspaceEventRow(1n, { id: 'legacy-baseline' })]
      const lifecycleHandlers: ((event: LiveEventFanoutLifecycleEvent) => Effect.Effect<void, Error>)[] = []
      const delivered: string[] = []
      const scopeRelease = Deferred.makeUnsafe<void>()

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: createDb({ liveEvents: rows }),
          workspaceRole: 'owner',
          keepAlive: scopeRelease,
          fanout: { lifecycleHandlers }
        })

        yield* (
          service.subscribe?.(
            actor,
            { scope: { kind: 'workspace', workspaceId: 'ws_1' }, fromEventId: 'legacy-baseline' },
            { deliver: event => void delivered.push(event.id) }
          ) ?? Effect.fail(new TestFailure({ message: 'subscribe unavailable' }))
        )
        rows.push(
          webWorkspaceEventRow(2n, { id: 'legacy-recovered', createdAt: toDate('2026-05-29T12:00:00.000Z') }),
          unknownToBrowsers(3n),
          webWorkspaceEventRow(4n, { id: 'legacy-recovered-later', createdAt: toDate('2026-05-28T12:00:00.000Z') })
        )
        const lifecycle = lifecycleHandlers[0]

        if (lifecycle === undefined) return yield* new TestFailure({ message: 'Expected lifecycle handler' })
        yield* lifecycle({ kind: 'dispatch_dropped', channel: 'event', eventId: 'legacy-recovered' })
        expect(delivered).toEqual(['legacy-recovered', 'unknown-3', 'legacy-recovered-later'])
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(scopeRelease, Exit.void)
          })
        )
      )
    })
  )

  it.effect(
    'continues legacy initial replay by commit position past the createdAt limit',
    () =>
      Effect.gen(function* () {
        const rows = Array.from({ length: 1_005 }, (_, index) =>
          webWorkspaceEventRow(BigInt(index + 1), {
            id: `legacy-limited-${index}`,
            createdAt: toDate(Date.UTC(2026, 5, 1, 0, 0, 1_005 - index))
          })
        )

        const service = yield* createService({
          db: createDb({ liveEvents: rows }),
          workspaceRole: 'owner'
        })

        const subscription = yield* (
          service.subscribe?.(
            actor,
            { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
            { deliver: () => undefined }
          ) ?? Effect.fail(new TestFailure({ message: 'subscribe unavailable' }))
        )

        expect(subscription.events).toHaveLength(1_005)
        expect(new Set(subscription.events.map(event => event.id)).size).toBe(1_005)
      }),
    20_000
  )

  it.live('fails bounded legacy setup explicitly and removes the subscription on visible overflow', () =>
    Effect.gen(function* () {
      const restoreLimits = configureLiveEventServiceLimitsForTests({ maxLegacyInitialVisibleEvents: 2 })
      let delivered = 0

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: createDb({
            liveEvents: [webWorkspaceEventRow(1n), webWorkspaceEventRow(2n), webWorkspaceEventRow(3n)]
          }),
          workspaceRole: 'owner'
        })

        expect(
          yield* failureOf(
            service.subscribe?.(
              actor,
              { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
              { deliver: () => void delivered++ }
            ) ?? Effect.fail(new TestFailure({ message: 'subscribe unavailable' }))
          )
        ).toMatchObject({ code: 'LIVE_SNAPSHOT_REQUIRED' })
        expect(delivered).toBe(0)
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreLimits()
          })
        )
      )
    })
  )

  it.live('fails bounded legacy setup after scanning authorization-hidden rows', () =>
    Effect.gen(function* () {
      const restoreLimits = configureLiveEventServiceLimitsForTests({
        maxLegacyInitialScannedRows: 2,
        maxLegacyInitialPages: 1
      })

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: createDb({
            liveEvents: [
              webWorkspaceEventRow(1n, { teamId: 'hidden-team' }),
              webWorkspaceEventRow(2n, { teamId: 'hidden-team' }),
              webWorkspaceEventRow(3n, { teamId: 'hidden-team' })
            ]
          }),
          workspaceRole: 'member'
        })

        expect(
          yield* failureOf(
            service.subscribe?.(
              actor,
              { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
              { deliver: () => undefined }
            ) ?? Effect.fail(new TestFailure({ message: 'subscribe unavailable' }))
          )
        ).toMatchObject({ code: 'LIVE_SNAPSHOT_REQUIRED' })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreLimits()
          })
        )
      )
    })
  )

  it.effect('loads and publishes events received from PostgreSQL fanout notifications', () =>
    Effect.gen(function* () {
      const handlers: ((notification: LiveEventFanoutNotification) => Effect.Effect<void, Error>)[] = []
      const delivered: LiveEvent[] = []

      const service = yield* createService({
        db: createDb({ liveEvents: [liveEventRow()], teams: [teamRow()], tasks: [taskRow()] }),
        workspaceRole: 'owner',
        fanout: { handlers }
      })

      const subscribe = service.subscribe

      if (subscribe === undefined) throw new InternalError({ message: 'subscribe unavailable' })
      yield* subscribe(
        actor,
        { scope: { kind: 'team', workspaceId: 'ws_1', teamId: 'team-1' } },
        {
          deliver: event => {
            delivered.push(event)
          }
        }
      )

      const handler = handlers[0]

      if (handler === undefined) throw new InternalError({ message: 'fanout handler unavailable' })
      yield* handler({ eventId: 'evt-1', workspaceId: 'ws_1' })
      yield* handler({ eventId: 'evt-1', workspaceId: 'ws_1' })

      expect(delivered.map(event => event.id)).toEqual(['evt-1'])
    })
  )

  it.effect('rejects malformed or secret-like live events before persistence', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({ insertedLiveEvents })
      })

      // SAFETY: the unsupported specversion is deliberate; append must reject it at runtime.
      const malformed = { ...liveEvent(), specversion: '0.3' } as never

      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(service.append(malformed))))).toBeInstanceOf(
        BadRequestError
      )
      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.append(liveEvent({ data: { accessToken: 'hidden' } })))))
      ).toBeInstanceOf(BadRequestError)
      expect(insertedLiveEvents).toHaveLength(0)
    })
  )

  it.effect('rejects live events with inconsistent persisted scope IDs', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow({ id: 'task-1', workspaceId: 'ws_other' })],
          insertedLiveEvents
        })
      })

      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(service.append(liveEvent()))))).toBeInstanceOf(
        BadRequestError
      )
      expect(insertedLiveEvents).toHaveLength(0)
    })
  )

  it.effect('rejects live events with mismatched StepAttempt Session scope', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()],
          sessions: [sessionRow()],
          stepAttempts: [stepAttemptRow({ sessionId: 'session-other' })],
          insertedLiveEvents
        })
      })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(service.append(liveEvent({ sessionid: 'session-1', loopstepattemptid: 'step-attempt-1' })))
          )
        )
      ).toBeInstanceOf(BadRequestError)
      expect(insertedLiveEvents).toHaveLength(0)
    })
  )

  it.effect('rejects live events with mismatched Memory team scope', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()],
          memories: [memoryRow({ scopeId: 'team-other' })],
          insertedLiveEvents
        })
      })

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.append(liveEvent({ memoryid: 'memory-1' })))))
      ).toBeInstanceOf(BadRequestError)
      expect(insertedLiveEvents).toHaveLength(0)
    })
  )

  it.effect('rejects ContextPack live events missing the persisted task scope', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({
          contextPacks: [contextPackRow()],
          insertedLiveEvents
        })
      })

      const { teamid: _teamid, taskid: _taskid, ...event } = liveEvent({ contextpackid: 'context-pack-1' })

      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(service.append(event))))).toBeInstanceOf(BadRequestError)
      expect(insertedLiveEvents).toHaveLength(0)
    })
  )

  it.effect('replays scoped events after a cursor with a bounded ascending result set', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()],
          liveEvents: [
            liveEventRow({ id: 'evt-1', createdAt: toDate('2026-05-30T12:00:00.000Z') }),
            liveEventRow({ id: 'evt-2', createdAt: toDate('2026-05-30T12:01:00.000Z') }),
            liveEventRow({ id: 'evt-3', createdAt: toDate('2026-05-30T12:02:00.000Z') }),
            liveEventRow({ id: 'evt-other', taskId: 'task-2', createdAt: toDate('2026-05-30T12:03:00.000Z') })
          ]
        })
      })

      const events = yield* service.replay(actor, {
        scope: {
          kind: 'task',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1'
        },
        afterEventId: 'evt-1',
        limit: 1
      })

      expect(events.map(event => event.id)).toEqual(['evt-2'])
    })
  )

  it.effect('replays every workspace and Team event to a Workspace member', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          teams: [teamRow(), teamRow({ id: 'team-other' })],
          liveEvents: [
            liveEventRow({
              id: 'evt-workspace',
              teamId: null,
              taskId: null,
              createdAt: toDate('2026-05-30T12:00:00.000Z')
            }),
            liveEventRow({ id: 'evt-team-accessible', createdAt: toDate('2026-05-30T12:01:00.000Z') }),
            liveEventRow({
              id: 'evt-team-other',
              teamId: 'team-other',
              taskId: 'task-other',
              createdAt: toDate('2026-05-30T12:02:00.000Z')
            })
          ]
        })
      })

      const events = yield* service.replay(actor, {
        scope: {
          kind: 'workspace',
          workspaceId: 'ws_1'
        }
      })

      expect(events.map(event => event.id)).toEqual(['evt-workspace', 'evt-team-accessible', 'evt-team-other'])
    })
  )

  it.effect('filters replay by StepAttempt scope using the attempt team access rules', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          stepAttempts: [stepAttemptRow()],
          teams: [teamRow()],
          liveEvents: [
            liveEventRow({ id: 'evt-run-1', stepAttemptId: 'step-attempt-1', taskId: null }),
            liveEventRow({ id: 'evt-run-2', stepAttemptId: 'run-2', taskId: null })
          ]
        })
      })

      const events = yield* service.replay(actor, {
        scope: {
          kind: 'step_attempt',
          workspaceId: 'ws_1',
          stepAttemptId: 'step-attempt-1'
        }
      })

      expect(events.map(event => event.id)).toEqual(['evt-run-1'])
    })
  )

  it.effect('filters replay by Session scope using the Session task access rules', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()],
          sessions: [sessionRow()],
          liveEvents: [
            liveEventRow({ id: 'evt-session-1', sessionId: 'session-1' }),
            liveEventRow({ id: 'evt-session-2', sessionId: 'session-2' })
          ]
        })
      })

      const events = yield* service.replay(actor, {
        scope: {
          kind: 'session',
          workspaceId: 'ws_1',
          teamId: 'team-1',
          taskId: 'task-1',
          sessionId: 'session-1'
        }
      })

      expect(events.map(event => event.id)).toEqual(['evt-session-1'])
    })
  )

  it.effect('replays opaque cursor pages by global position and continues with the server watermark', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          liveEvents: [webWorkspaceEventRow(1n), webWorkspaceEventRow(2n), webWorkspaceEventRow(3n)]
        }),
        workspaceRole: 'owner'
      })

      const replayWeb = requireReplayWeb(service)
      const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }

      const firstPage = yield* replayWeb(actor, { scope, limit: 2 })
      expect(firstPage.events.map(event => event.id)).toEqual(['web-evt-1', 'web-evt-2'])
      expect(firstPage.hasMore).toBe(true)
      expect(firstPage.scannedThrough).toEqual(expect.any(String))

      const secondPage = yield* replayWeb(actor, { scope, afterCursor: firstPage.scannedThrough, limit: 2 })

      expect(secondPage.events.map(event => event.id)).toEqual(['web-evt-3'])
      expect(secondPage.hasMore).toBe(false)
    })
  )

  it.effect('passes over an event browsers do not know, logs its type and asks them to read again', () =>
    Effect.gen(function* () {
      const logged = vi.spyOn(getProcessTelemetry('kitman-api'), 'log')
      onTestFinished(() => logged.mockRestore())

      const service = yield* createService({
        db: createDb({ liveEvents: [webWorkspaceEventRow(1n), unknownToBrowsers(2n), webWorkspaceEventRow(3n)] }),
        workspaceRole: 'owner'
      })

      const replayWeb = requireReplayWeb(service)
      const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
      const page = yield* replayWeb(actor, { scope })

      expect(page.events.map(event => event.id)).toEqual(['web-evt-1', 'web-evt-3'])
      expect(page.readAgain).toBe(true)
      expect(logged).toHaveBeenCalledWith('live.replay.event.invalid', {
        outcome: 'invalid_contract',
        event_id: 'unknown-2',
        event_type: 'dev.kitman.not_yet_known.v1'
      })
      expect(yield* replayWeb(actor, { scope, afterCursor: page.scannedThrough })).not.toHaveProperty('readAgain')
    })
  )

  it.effect('keeps a subscription going past an event browsers do not know', () =>
    Effect.gen(function* () {
      const rows = [unknownToBrowsers(1n)]

      const service = yield* createService({
        db: createDb({ liveEvents: rows, insertedLiveEvents: [] }),
        workspaceRole: 'owner'
      })

      const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
      const frames: LiveFrame[] = []

      const subscription = yield* requireSubscribeWeb(service)(
        actor,
        { scope, afterCursor: 'v1.MA' },
        { deliverFrame: frame => void frames.push(frame) }
      )

      const [replayComplete] = subscription.frames

      if (replayComplete?.kind !== 'replay_complete' || service.ackWeb === undefined)
        return yield* new TestFailure({ message: 'Expected an acknowledgeable replay_complete frame' })
      expect(replayComplete.readAgain).toBe(true)

      // One page holds all four, the unknown one in third place.
      rows.push(webWorkspaceEventRow(10n), unknownToBrowsers(11n), webWorkspaceEventRow(12n))
      yield* service.append(workspaceLiveEvent('appended'))
      yield* service.ackWeb(actor, {
        scope,
        subscriptionId: subscription.subscriptionId,
        cursor: replayComplete.scannedThrough,
        frameSequence: replayComplete.sequence
      })
      yield* waitForTest(() => frames.length === 6)

      expect(
        frames.map(frame => ('event' in frame ? frame.event.id : frame.readAgain === true ? 'read again' : frame.kind))
      ).toEqual(['appended', 'read again', 'web-evt-10', 'live_watermark', 'web-evt-12', 'live_watermark'])
      expect(yield* subscription.status()).toEqual({ state: 'active' })
    })
  )

  it.effect('continues an explicit origin subscription across retained-page boundaries containing old rows', () =>
    Effect.gen(function* () {
      const oldCommittedAt = toDate(wallClockMillis() - 8 * 24 * 60 * 60 * 1_000)

      const service = yield* createService({
        db: createDb({
          liveEvents: Array.from({ length: 101 }, (_, index) =>
            webWorkspaceEventRow(BigInt(index + 1), { committedAt: oldCommittedAt })
          )
        }),
        workspaceRole: 'owner'
      })

      const delivered: LiveFrame[] = []

      const subscription = yield* requireSubscribeWeb(service)(
        actor,
        { scope: { kind: 'workspace', workspaceId: 'ws_1' }, afterCursor: 'v1.MA' },
        {
          deliverFrame: frame => {
            delivered.push(frame)
          }
        }
      )

      const replayComplete = subscription.frames.at(-1)

      if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
        throw new InternalError({ message: 'Expected replay_complete frame' })

      yield* (
        service.ackWeb?.(actor, {
          scope: { kind: 'workspace', workspaceId: 'ws_1' },
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        }) ?? Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
      )

      yield* waitForTest(() => delivered.some(frame => frame.kind === 'live_event' && frame.event.id === 'web-evt-101'))
      expect(yield* subscription.status?.() ?? Effect.fail(new TestFailure({ message: 'status unavailable' }))).toEqual(
        {
          state: 'active'
        }
      )
    })
  )

  it.effect('rejects non-canonical and out-of-range cursors before replay', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({ liveEvents: [webWorkspaceEventRow(1n)] }),
        workspaceRole: 'owner'
      })

      const replayWeb = requireReplayWeb(service)
      const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
      const cursors = ['v1.MDE', 'v1.MA==', `v1.${Buffer.from('9223372036854775808', 'utf8').toString('base64url')}`]

      for (const afterCursor of cursors) {
        expect(
          Cause.squash(yield* Effect.flip(Effect.sandbox(replayWeb(actor, { scope, afterCursor }))))
        ).toBeInstanceOf(BadRequestError)
      }
    })
  )

  it.effect('fences a new subscription at the current head instead of replaying retained history', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({
          liveEvents: [webWorkspaceEventRow(1n), webWorkspaceEventRow(2n)],
          insertedLiveEvents
        }),
        workspaceRole: 'owner'
      })

      const delivered: LiveFrame[] = []
      const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }

      const subscription = yield* requireSubscribeWeb(service)(
        actor,
        { scope },
        { deliverFrame: frame => void delivered.push(frame) }
      )

      expect(subscription.frames.map(frame => frame.kind)).toEqual(['replay_complete'])
      const replayComplete = subscription.frames[0]

      if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
        throw new InternalError({ message: 'Expected replay_complete frame' })
      yield* (
        service.ackWeb?.(actor, {
          scope,
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        }) ?? Effect.fail(new TestFailure({ message: 'web ack is unavailable' }))
      )
      const appended = yield* service.append(workspaceLiveEvent('after-current-head'))

      yield* waitForTest(() => delivered.some(frame => frame.kind === 'live_event'))
      expect(delivered.flatMap(frame => (frame.kind === 'live_event' ? [frame.event.id] : []))).toEqual([appended.id])
    })
  )

  it.effect('returns scannedThrough when authorization hides every event in the page', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          memories: [memoryRow({ status: 'proposed' })],
          liveEvents: [webWorkspaceEventRow(1n, { id: 'proposed-memory-event', memoryId: 'memory-1' })]
        }),
        workspaceRole: 'member'
      })

      const page = yield* requireReplayWeb(service)(actor, { scope: { kind: 'workspace', workspaceId: 'ws_1' } })

      expect(page.events).toEqual([])
      expect(page.scannedThrough).toEqual(expect.any(String))
      expect(page.hasMore).toBe(false)
    })
  )

  it.effect('acks the exact hidden replay watermark only for its subscription owner', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          teams: [teamRow({ id: 'private-team' })],
          liveEvents: [webWorkspaceEventRow(1n, { id: 'hidden-event', teamId: 'private-team' })]
        }),
        workspaceRole: 'member'
      })

      if (service.subscribeWeb === undefined || service.ackWeb === undefined)
        throw new InternalError({ message: 'Expected framed subscription support' })

      const subscription = yield* service.subscribeWeb(
        actor,
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        { deliverFrame: () => undefined },
        'session-a'
      )

      const replayComplete = subscription.frames[0]

      if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
        throw new InternalError({ message: 'Expected hidden replay watermark' })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.ackWeb(
                actor,
                {
                  scope: { kind: 'workspace', workspaceId: 'ws_1' },
                  subscriptionId: subscription.subscriptionId,
                  cursor: replayComplete.scannedThrough,
                  frameSequence: replayComplete.sequence
                },
                'session-b'
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('owner does not match') })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.ackWeb(
                actor,
                {
                  scope: { kind: 'workspace', workspaceId: 'ws_1' },
                  subscriptionId: subscription.subscriptionId,
                  cursor: 'v1.MA',
                  frameSequence: replayComplete.sequence
                },
                'session-a'
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('does not match an emitted frame') })
      expect(
        yield* service.ackWeb(
          actor,
          {
            scope: { kind: 'workspace', workspaceId: 'ws_1' },
            subscriptionId: subscription.subscriptionId,
            cursor: replayComplete.scannedThrough,
            frameSequence: replayComplete.sequence
          },
          'session-a'
        )
      ).toMatchObject({ acknowledged: true })
    })
  )

  it.effect('rejects a cursor older than the seven-day retention window', () =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis

      const service = yield* createService({
        db: createDb({
          liveEvents: [
            webWorkspaceEventRow(1n, {
              committedAt: toDate(now - 8 * 24 * 60 * 60 * 1_000)
            }),
            webWorkspaceEventRow(2n)
          ]
        }),
        workspaceRole: 'owner'
      })

      const replayWeb = requireReplayWeb(service)
      const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
      const oldCursor = yield* replayWeb(actor, { scope, limit: 1 })

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(replayWeb(actor, { scope, afterCursor: oldCursor.scannedThrough })))
        )
      ).toMatchObject({ code: 'CURSOR_EXPIRED' })
    })
  )

  it.effect('accepts the current head cursor even when the workspace has been idle past retention', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          liveEvents: [
            webWorkspaceEventRow(1n, {
              committedAt: toDate(wallClockMillis() - 8 * 24 * 60 * 60 * 1_000)
            })
          ]
        }),
        workspaceRole: 'owner'
      })

      const replayWeb = requireReplayWeb(service)
      const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
      const head = yield* replayWeb(actor, { scope, limit: 1 })

      expect(yield* replayWeb(actor, { scope, afterCursor: head.scannedThrough })).toMatchObject({
        events: [],
        scannedThrough: head.scannedThrough,
        hasMore: false
      })
    })
  )

  it.live('rejects legacy subscription setup when its pending queue overflows', () =>
    Effect.gen(function* () {
      const restoreLimits = configureLiveEventServiceLimitsForTests({ maxLegacyPending: 1 })

      yield* Effect.gen(function* () {
        const entered = promiseGate()
        const release = promiseGate()

        const replayQueryGate = {
          enabled: true,
          enter: entered.resolve,
          wait: release.promise
        }

        const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

        const service = yield* createService({
          db: createDb({
            liveEvents: [webWorkspaceEventRow(1n, { id: 'legacy-baseline' })],
            replayQueryGate,
            insertedLiveEvents
          }),
          workspaceRole: 'owner'
        })

        const subscribe = requireSubscribe(service)

        const subscriptionFiber = yield* Effect.forkChild(
          subscribe(
            actor,
            { scope: { kind: 'workspace', workspaceId: 'ws_1' }, fromEventId: 'legacy-baseline' },
            { deliver: () => undefined }
          ),
          { startImmediately: true }
        )

        yield* Effect.promise(() => entered.promise)
        yield* service.append(workspaceLiveEvent('legacy-overflow-a'))
        yield* service.append(workspaceLiveEvent('legacy-overflow-b'))
        release.resolve()
        expect(yield* failureOf(Fiber.join(subscriptionFiber))).toMatchObject({
          message: expect.stringContaining('Live subscription queue overflow')
        })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreLimits()
          })
        )
      )
    })
  )

  it.live('drains a live subscription only for events in its Workspace', () =>
    Effect.gen(function* () {
      const drained: string[] = []

      const restoreHook = configureLiveEventServiceTestHooksForTests({
        beforeWebDrainRequest: eventId => {
          drained.push(eventId)
        }
      })

      yield* Effect.gen(function* () {
        const service = yield* createService({ db: createDb({ insertedLiveEvents: [] }), workspaceRole: 'owner' })
        const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
        const subscription = yield* requireSubscribeWeb(service)(actor, { scope }, { deliverFrame: () => {} })
        const replayComplete = subscription.frames.at(-1)

        if (replayComplete?.kind !== 'replay_complete' || service.ackWeb === undefined)
          return yield* new TestFailure({ message: 'Expected an acknowledgeable replay_complete frame' })
        yield* service.ackWeb(actor, {
          scope,
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        })

        const elsewhere = workspaceLiveEvent('elsewhere')
        yield* service.append({
          ...elsewhere,
          source: '/workspaces/ws_2',
          workspaceid: 'ws_2',
          data: {
            kind: 'selector',
            operation: 'changed',
            workspaceId: 'ws_2',
            selectorKind: 'workspace',
            authorized: true
          }
        })
        yield* service.append(workspaceLiveEvent('own'))

        expect(drained).toEqual(['own'])
      }).pipe(Effect.ensuring(Effect.sync(restoreHook)))
    })
  )

  it.live('names the delivery of events, and catching up on them, as the work it does', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()

      const scopeRelease = Deferred.makeUnsafe<void>()
      const baseDb = createDb({ insertedLiveEvents: [] })
      const works: (string | undefined)[] = []

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: {
            ...baseDb,
            select: (...args: Parameters<typeof baseDb.select>) => {
              works.push(Fiber.getCurrent()?.getRef(CurrentWork))

              return baseDb.select(...args)
            }
          },
          workspaceRole: 'owner',
          keepAlive: scopeRelease
        })

        const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
        const subscription = yield* requireSubscribeWeb(service)(actor, { scope }, { deliverFrame: () => undefined })
        const replayComplete = subscription.frames.at(-1)

        if (replayComplete?.kind !== 'replay_complete' || service.ackWeb === undefined)
          return yield* new TestFailure({ message: 'Expected an acknowledgeable replay_complete frame' })

        yield* service.ackWeb(actor, {
          scope,
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        })
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(0))
        expect(works).toContain('delivering live events to a browser')

        works.length = 0
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(31_000))
        expect(new Set(works)).toEqual(new Set(['catching up on live events']))
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            Deferred.doneUnsafe(scopeRelease, Exit.void)
            vi.useRealTimers()
          })
        )
      )
    })
  )

  it.live('serializes concurrent live publishes in commit order with watermark pairs', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      const beforeEnqueueA = promiseGate()
      const releaseBeforeEnqueueA = promiseGate()
      const firstStarted = promiseGate()
      const releaseFirst = promiseGate()

      const restoreHook = configureLiveEventServiceTestHooksForTests({
        beforeWebDrainRequest: eventId => {
          if (eventId !== 'publish-a') return

          beforeEnqueueA.resolve()

          return releaseBeforeEnqueueA.promise
        }
      })

      yield* Effect.gen(function* () {
        const observed: LiveFrame[] = []

        const service = yield* createService({
          db: createDb({ insertedLiveEvents }),
          workspaceRole: 'owner'
        })

        const subscribeWeb = requireSubscribeWeb(service)

        const subscription = yield* subscribeWeb(
          actor,
          { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
          {
            deliverFrame: frame => {
              if (frame.kind !== 'live_event' || frame.event.id !== 'publish-a') {
                observed.push(frame)

                return
              }

              firstStarted.resolve()

              return releaseFirst.promise.then(() => {
                observed.push(frame)
              })
            }
          }
        )

        const replayComplete = subscription.frames.at(-1)

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })

        if (service.ackWeb === undefined) return yield* new TestFailure({ message: 'Expected web ack support' })
        yield* service.ackWeb(actor, {
          scope: { kind: 'workspace', workspaceId: 'ws_1' },
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        })

        const first = yield* Effect.forkChild(service.append(workspaceLiveEvent('publish-a')), {
          startImmediately: true
        })

        yield* Effect.promise(() => beforeEnqueueA.promise)

        const second = yield* Effect.forkChild(service.append(workspaceLiveEvent('publish-b')), {
          startImmediately: true
        })

        yield* Effect.promise(() => firstStarted.promise)
        expect(observed).toEqual([])

        releaseBeforeEnqueueA.resolve()
        releaseFirst.resolve()
        const [firstEvent, secondEvent] = yield* Effect.all([Fiber.join(first), Fiber.join(second)])
        yield* waitForTest(() => observed.length === 4)
        expect(observed.map(frame => frame.kind)).toEqual([
          'live_event',
          'live_watermark',
          'live_event',
          'live_watermark'
        ])
        expect(observed[0]).toMatchObject({ kind: 'live_event', event: { id: firstEvent.id } })
        expect(observed[1]).toMatchObject({ kind: 'live_watermark', scannedThrough: firstEvent.cursor })
        expect(observed[2]).toMatchObject({ kind: 'live_event', event: { id: secondEvent.id } })
        expect(observed[3]).toMatchObject({ kind: 'live_watermark', scannedThrough: secondEvent.cursor })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreHook()
            releaseBeforeEnqueueA.resolve()
            releaseFirst.resolve()
          })
        )
      )
    })
  )

  it.effect('accepts acknowledgement from inside a live frame callback', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      const acknowledged: LiveFrame[] = []

      const service = yield* createService({
        db: createDb({ insertedLiveEvents }),
        workspaceRole: 'owner'
      })

      const ackWeb = service.ackWeb

      if (ackWeb === undefined) throw new InternalError({ message: 'Expected web ack support' })
      const subscribeWeb = requireSubscribeWeb(service)
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>())

      const subscription = yield* subscribeWeb(
        actor,
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        {
          deliverFrame: frame =>
            runPromise(
              ackWeb(
                actor,
                {
                  scope: { kind: 'workspace', workspaceId: 'ws_1' },
                  subscriptionId: frame.subscriptionId,
                  cursor:
                    frame.kind === 'live_event' || frame.kind === 'replay_event'
                      ? frame.event.cursor
                      : frame.scannedThrough,
                  frameSequence: frame.sequence
                },
                'callback-ack-session'
              )
            ).then(() => {
              acknowledged.push(frame)
            })
        },
        'callback-ack-session'
      )

      const replayComplete = subscription.frames.at(-1)

      if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
        throw new InternalError({ message: 'Expected replay_complete frame' })
      yield* ackWeb(
        actor,
        {
          scope: { kind: 'workspace', workspaceId: 'ws_1' },
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        },
        'callback-ack-session'
      )

      const event = yield* service.append(workspaceLiveEvent('callback-ack'))

      yield* waitForTest(() => acknowledged.length === 2)
      expect(acknowledged.map(frame => frame.kind)).toEqual(['live_event', 'live_watermark'])
      expect(acknowledged[0]).toMatchObject({ kind: 'live_event', event: { cursor: event.cursor } })
      expect(acknowledged[1]).toMatchObject({ kind: 'live_watermark', scannedThrough: event.cursor })
    })
  )

  it.effect('disposes on sink rejection and rejects acknowledgements after disposal', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      let callbackCount = 0

      const service = yield* createService({
        db: createDb({ insertedLiveEvents }),
        workspaceRole: 'owner'
      })

      const subscribeWeb = requireSubscribeWeb(service)

      const subscription = yield* subscribeWeb(
        actor,
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        {
          deliverFrame: frame => {
            callbackCount += 1

            if (frame.kind === 'live_event') return Promise.reject(new InternalError({ message: 'sink rejected' }))
          }
        },
        'sink-session'
      )

      const replayComplete = subscription.frames.at(-1)

      if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
        throw new InternalError({ message: 'Expected replay_complete frame' })

      if (service.ackWeb === undefined) throw new InternalError({ message: 'Expected web ack support' })
      yield* service.ackWeb(
        actor,
        {
          scope: { kind: 'workspace', workspaceId: 'ws_1' },
          subscriptionId: subscription.subscriptionId,
          cursor: replayComplete.scannedThrough,
          frameSequence: replayComplete.sequence
        },
        'sink-session'
      )

      const failed = yield* service.append(workspaceLiveEvent('sink-fails'))
      yield* service.append(workspaceLiveEvent('after-dispose'))

      while ((yield* subscription.status()).state !== 'recovery_required') yield* Effect.yieldNow

      expect(callbackCount).toBe(1)
      expect(yield* subscription.status()).toEqual({
        state: 'recovery_required',
        reason: 'delivery_failed'
      })

      if (failed.cursor === undefined)
        throw new InternalError({ message: 'Failed event is missing its persisted cursor' })
      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.ackWeb(
                actor,
                {
                  scope: { kind: 'workspace', workspaceId: 'ws_1' },
                  subscriptionId: subscription.subscriptionId,
                  cursor: failed.cursor,
                  frameSequence: replayComplete.sequence + 1
                },
                'sink-session'
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('Unknown live subscription') })
    })
  )

  it.live('coalesces hundreds of triggers behind one timed-out callback', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()

      yield* Effect.gen(function* () {
        const started = promiseGate()
        let callbackCount = 0
        const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

        const service = yield* createService({
          db: createDb({ insertedLiveEvents }),
          workspaceRole: 'owner'
        })

        const subscribeWeb = requireSubscribeWeb(service)

        const subscription = yield* subscribeWeb(
          actor,
          { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
          {
            deliverFrame: frame => {
              callbackCount += 1

              if (frame.kind === 'live_event') {
                started.resolve()

                return neverSettles()
              }
            }
          },
          'coalesced-session'
        )

        const replayComplete = subscription.frames.at(-1)

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })

        if (service.ackWeb === undefined) return yield* new TestFailure({ message: 'Expected web ack support' })
        yield* service.ackWeb(
          actor,
          {
            scope: { kind: 'workspace', workspaceId: 'ws_1' },
            subscriptionId: subscription.subscriptionId,
            cursor: replayComplete.scannedThrough,
            frameSequence: replayComplete.sequence
          },
          'coalesced-session'
        )

        const publishes = yield* Effect.forEach(
          Array.from({ length: 100 }, (_, index) => index),
          index =>
            Effect.forkChild(service.append(workspaceLiveEvent(`coalesced-${index}`)), { startImmediately: true })
        )

        yield* Effect.promise(() => started.promise)
        expect(callbackCount).toBe(1)
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000))
        yield* Fiber.joinAll(publishes)
        expect(callbackCount).toBe(1)
        expect(yield* subscription.status()).toEqual({
          state: 'recovery_required',
          reason: 'delivery_failed'
        })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            vi.useRealTimers()
          })
        )
      )
    })
  )

  it.live('dispose bounds a blocked callback and prevents callbacks after terminal recovery', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()

      yield* Effect.gen(function* () {
        const started = promiseGate()
        let callbackCount = 0
        const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

        const service = yield* createService({
          db: createDb({ insertedLiveEvents }),
          workspaceRole: 'owner'
        })

        const subscribeWeb = requireSubscribeWeb(service)

        const subscription = yield* subscribeWeb(
          actor,
          { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
          {
            deliverFrame: frame => {
              callbackCount += 1

              if (frame.kind === 'live_event') {
                started.resolve()

                return neverSettles()
              }
            }
          },
          'dispose-session'
        )

        const replayComplete = subscription.frames.at(-1)

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })

        if (service.ackWeb === undefined) return yield* new TestFailure({ message: 'Expected web ack support' })
        yield* service.ackWeb(
          actor,
          {
            scope: { kind: 'workspace', workspaceId: 'ws_1' },
            subscriptionId: subscription.subscriptionId,
            cursor: replayComplete.scannedThrough,
            frameSequence: replayComplete.sequence
          },
          'dispose-session'
        )

        const publish = yield* Effect.forkChild(service.append(workspaceLiveEvent('dispose-blocked')), {
          startImmediately: true
        })

        yield* Effect.promise(() => started.promise)
        const dispose = yield* Effect.forkChild(subscription.dispose(), { startImmediately: true })
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(5_000))
        yield* Fiber.join(dispose)
        yield* Fiber.join(publish)
        yield* service.append(workspaceLiveEvent('after-dispose'))
        expect(callbackCount).toBe(1)
        expect(yield* subscription.status()).toEqual({
          state: 'recovery_required',
          reason: 'server_error'
        })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            vi.useRealTimers()
          })
        )
      )
    })
  )

  it.live('disposes on pending queue overflow before replay_complete acknowledgement', () =>
    Effect.gen(function* () {
      const restoreLimits = configureLiveEventServiceLimitsForTests({ maxWebPending: 2 })

      yield* Effect.gen(function* () {
        const entered = promiseGate()
        const release = promiseGate()

        const replayQueryGate = {
          enabled: true,
          enter: entered.resolve,
          wait: release.promise
        }

        const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

        const service = yield* createService({
          db: createDb({ replayQueryGate, insertedLiveEvents }),
          workspaceRole: 'owner'
        })

        const subscribeWeb = requireSubscribeWeb(service)

        const subscriptionFiber = yield* Effect.forkChild(
          subscribeWeb(
            actor,
            { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
            { deliverFrame: () => undefined },
            'overflow-session'
          ),
          { startImmediately: true }
        )

        yield* Effect.promise(() => entered.promise)
        yield* service.append(workspaceLiveEvent('overflow-a'))
        yield* service.append(workspaceLiveEvent('overflow-b'))
        yield* service.append(workspaceLiveEvent('overflow-c'))
        release.resolve()
        const subscription = yield* Fiber.join(subscriptionFiber)
        expect(yield* subscription.status()).toEqual({
          state: 'recovery_required',
          reason: 'queue_overflow'
        })
        const replayComplete = subscription.frames.at(-1)

        if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
          return yield* new TestFailure({ message: 'Expected replay_complete frame' })

        const ackWeb = service.ackWeb

        if (ackWeb === undefined) return yield* new TestFailure({ message: 'Expected web ack support' })
        expect(
          yield* failureOf(
            ackWeb(
              actor,
              {
                scope: { kind: 'workspace', workspaceId: 'ws_1' },
                subscriptionId: subscription.subscriptionId,
                cursor: replayComplete.scannedThrough,
                frameSequence: replayComplete.sequence
              },
              'overflow-session'
            )
          )
        ).toMatchObject({ message: expect.stringContaining('Unknown live subscription') })
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            restoreLimits()
          })
        )
      )
    })
  )

  it.effect('registers before the replay query and delivers the injected boundary once after acknowledgement', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      const entered = promiseGate()
      const release = promiseGate()

      const replayQueryGate = {
        enabled: false,
        enter: entered.resolve,
        wait: release.promise
      }

      const service = yield* createService({
        db: createDb({ liveEvents: [webWorkspaceEventRow(1n)], insertedLiveEvents, replayQueryGate }),
        workspaceRole: 'owner'
      })

      const replayWeb = requireReplayWeb(service)
      const subscribeWeb = requireSubscribeWeb(service)
      const scope = { kind: 'workspace' as const, workspaceId: 'ws_1' }
      const snapshot = yield* replayWeb(actor, { scope })
      replayQueryGate.enabled = true

      const delivered: LiveFrame[] = []

      const subscriptionFiber = yield* Effect.forkChild(
        subscribeWeb(
          actor,
          { scope, afterCursor: snapshot.scannedThrough },
          {
            deliverFrame: frame => {
              delivered.push(frame)
            }
          }
        ),
        { startImmediately: true }
      )

      yield* Effect.promise(() => entered.promise)

      const boundaryEvent = workspaceLiveEvent('boundary-event')
      const committedBoundary = yield* service.append(boundaryEvent)
      expect(delivered).toEqual([])

      release.resolve()
      const subscription = yield* Fiber.join(subscriptionFiber)
      expect(subscription.frames.map(frame => frame.kind)).toEqual(['replay_complete'])
      const replayComplete = subscription.frames[0]

      if (replayComplete === undefined || replayComplete.kind !== 'replay_complete')
        throw new InternalError({ message: 'Expected replay_complete frame' })

      if (service.ackWeb === undefined) throw new InternalError({ message: 'Expected web ack support' })
      yield* service.ackWeb(actor, {
        scope,
        subscriptionId: subscription.subscriptionId,
        cursor: replayComplete.scannedThrough,
        frameSequence: replayComplete.sequence
      })
      yield* Effect.yieldNow

      expect(delivered.map(frame => frame.kind)).toEqual(['live_event', 'live_watermark'])
      expect(delivered.flatMap(frame => (frame.kind === 'live_event' ? [frame.event.id] : []))).toEqual([
        boundaryEvent.id
      ])
      expect(delivered[1]).toMatchObject({ kind: 'live_watermark', scannedThrough: committedBoundary.cursor })
    })
  )

  it.effect('subscribes, fanouts appended events, and stops delivery after disposal', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()],
          liveEvents: [liveEventRow({ id: 'evt-1', createdAt: toDate('2026-05-30T12:00:00.000Z') })],
          insertedLiveEvents
        })
      })

      const delivered: LiveEvent[] = []
      const subscribe = requireSubscribe(service)

      const subscription = yield* subscribe(
        actor,
        {
          scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
          fromEventId: 'evt-1'
        },
        {
          deliver: event => {
            delivered.push(event)
          }
        }
      )

      expect(subscription.events).toEqual([])
      yield* service.append(liveEvent({ id: 'evt-2', time: '2026-05-30T12:01:00.000Z' }))
      yield* subscription.dispose()
      yield* service.append(liveEvent({ id: 'evt-3', time: '2026-05-30T12:02:00.000Z' }))

      expect(delivered.map(event => event.id)).toEqual(['evt-2'])
    })
  )

  it.effect('publishes a transaction event once when its owning transaction commits', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      const service = yield* createService({ db: createDb({ insertedLiveEvents }) })
      const delivered: LiveEvent[] = []
      const subscribe = requireSubscribe(service)
      yield* subscribe(
        actor,
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        { deliver: event => void delivered.push(event) }
      )
      yield* service.withTransaction(({ append }) => append(workspaceLiveEvent('evt-registered')).pipe(Effect.asVoid))
      expect(insertedLiveEvents).toHaveLength(1)
      expect(delivered.map(event => event.id)).toEqual(['evt-registered'])
    })
  )

  it.effect('publishes an API-sized transaction batch with constant visibility and fanout work', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      const liveEventInsertBatchSizes: number[] = []
      const liveEventSelectCount = { value: 0 }
      const totalSelectCount = { value: 0 }
      const notifications: LiveEventFanoutNotification[] = []
      const notifyBatchSizes: number[] = []

      const service = yield* createService({
        db: createDb({
          memories: [memoryRow({ scopeType: 'workspace', scopeId: 'ws_1' })],
          insertedLiveEvents,
          liveEventInsertBatchSizes,
          liveEventSelectCount,
          totalSelectCount
        }),
        fanout: { notifications, notifyBatchSizes }
      })

      const delivered: LiveEvent[] = []
      const subscribe = requireSubscribe(service)
      yield* subscribe(
        actor,
        { scope: { kind: 'workspace', workspaceId: 'ws_1' } },
        { deliver: event => void delivered.push(event) }
      )
      const selectCountBeforePublish = liveEventSelectCount.value
      const totalSelectCountBeforePublish = totalSelectCount.value

      const events = Array.from({ length: 500 }, (_, index) => ({
        ...workspaceLiveEvent(`evt-batch-${index + 1}`),
        memoryid: 'memory-1'
      }))

      yield* service.withTransaction(transaction => {
        return transaction.appendMany(events).pipe(Effect.asVoid)
      })

      expect(liveEventInsertBatchSizes).toEqual([500])
      expect(insertedLiveEvents).toHaveLength(500)
      expect(delivered.map(event => event.id)).toEqual(events.map(event => event.id))
      expect(liveEventSelectCount.value - selectCountBeforePublish).toBe(1)
      expect(totalSelectCount.value - totalSelectCountBeforePublish).toBe(3)
      expect(notifyBatchSizes).toEqual([500])
      expect(notifications.map(notification => notification.eventId)).toEqual(events.map(event => event.id))
    })
  )

  it.effect('fanouts transactional events only after the transaction succeeds', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()],
          insertedLiveEvents
        })
      })

      const delivered: LiveEvent[] = []
      const subscribe = requireSubscribe(service)
      yield* subscribe(
        actor,
        {
          scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
        },
        {
          deliver: event => {
            delivered.push(event)
          }
        }
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.withTransaction(({ append }) =>
                Effect.gen(function* () {
                  yield* append(liveEvent({ id: 'evt-rolled-back', time: '2026-05-30T12:01:00.000Z' }))

                  return yield* new TestFailure({ message: 'rollback' })
                })
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('rollback') })
      expect(delivered).toEqual([])

      yield* service.withTransaction(({ append }) =>
        append(
          liveEvent({
            id: 'evt-committed',
            time: '2026-05-30T12:02:00.000Z'
          })
        )
      )

      expect(delivered.map(event => event.id)).toEqual(['evt-committed'])
    })
  )

  it.effect('publishes and subscribes to ephemeral presence without persisting live events', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()],
          insertedLiveEvents
        })
      })

      const publishPresence = requirePublishPresence(service)
      const subscribePresence = requireSubscribePresence(service)
      const delivered: string[] = []

      const subscription = yield* subscribePresence(
        actor,
        {
          scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
        },
        {
          deliverPresence: message => {
            delivered.push(`${message.type}:${message.entry.state}`)
          }
        }
      )

      const entry = yield* publishPresence(
        actor,
        { clientKind: 'web', clientInstanceId: 'web-client-1' },
        {
          scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
          state: 'editing',
          subjectId: 'task-1',
          metadata: { field: 'status' }
        }
      )

      expect(entry).toMatchObject({ state: 'editing', actorId: 'agent-1', clientKind: 'web' })
      expect(subscription.entries).toEqual([])
      expect(delivered).toEqual(['upsert:editing'])
      expect(insertedLiveEvents).toHaveLength(0)
    })
  )

  it.effect('ignores a delayed presence remove older than the current upsert', () =>
    Effect.gen(function* () {
      const presenceHandlers: ((message: LivePresenceMessage) => Effect.Effect<void, Error>)[] = []

      const service = yield* createService({
        db: createDb({ teams: [teamRow()], tasks: [taskRow()] }),
        workspaceRole: 'owner',
        fanout: { presenceHandlers }
      })

      const publishPresence = requirePublishPresence(service)
      const subscribePresence = requireSubscribePresence(service)
      const session = { clientKind: 'web' as const, clientInstanceId: 'presence-order-client' }

      const entry = yield* publishPresence(actor, session, {
        scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
        state: 'editing',
        metadata: { field: 'status' }
      })

      const newer = { ...entry, state: 'online' as const, updatedAt: toDate(wallClockMillis() + 1_000).toISOString() }
      const handler = presenceHandlers[0]

      if (handler === undefined) throw new InternalError({ message: 'Expected presence handler' })
      yield* handler({ type: 'upsert', entry: newer })
      const delivered: LivePresenceMessage[] = []

      const current = yield* subscribePresence(
        actor,
        { scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' } },
        { deliverPresence: message => void delivered.push(message) }
      )

      yield* handler({ type: 'remove', entry })
      expect(current.entries).toEqual([newer])
      expect(delivered).toEqual([])
    })
  )

  it.effect('updates one browser presence entry when the state changes', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()]
        })
      })

      const publishPresence = requirePublishPresence(service)
      const subscribePresence = requireSubscribePresence(service)
      const session = { clientKind: 'web' as const, clientInstanceId: 'web-client-1' }

      const first = yield* publishPresence(actor, session, {
        scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
        state: 'viewing_task',
        subjectId: 'task-1'
      })

      const second = yield* publishPresence(actor, session, {
        scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
        state: 'editing',
        subjectId: 'task-1',
        metadata: { field: 'status' }
      })

      const subscription = yield* subscribePresence(
        actor,
        {
          scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
        },
        { deliverPresence: () => undefined }
      )

      expect(second.id).toBe(first.id)
      expect(subscription.entries).toHaveLength(1)
      expect(subscription.entries[0]).toMatchObject({
        id: first.id,
        state: 'editing',
        metadata: { field: 'status' }
      })
    })
  )

  it.live('expires presence on heartbeat timeout and broadcasts removal', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      vi.setSystemTime(toDate('2026-05-31T12:00:00.000Z'))

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()]
          })
        })

        const publishPresence = requirePublishPresence(service)
        const subscribePresence = requireSubscribePresence(service)
        const delivered: string[] = []

        yield* subscribePresence(
          actor,
          {
            scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
          },
          {
            deliverPresence: message => {
              delivered.push(`${message.type}:${message.entry.id}`)
            }
          }
        )

        const entry = yield* publishPresence(
          actor,
          { clientKind: 'web', clientInstanceId: 'web-client-1' },
          {
            scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
            state: 'viewing_task',
            ttlSeconds: 5
          }
        )

        vi.setSystemTime(toDate('2026-05-31T12:00:06.000Z'))

        const next = yield* subscribePresence(
          actor,
          {
            scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
          },
          { deliverPresence: () => undefined }
        )

        expect(next.entries).toEqual([])
        expect(delivered).toEqual([`upsert:${entry.id}`, `remove:${entry.id}`])
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            vi.useRealTimers()
          })
        )
      )
    })
  )

  it.live('broadcasts presence removal when TTL elapses without later traffic', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()
      vi.setSystemTime(toDate('2026-05-31T12:00:00.000Z'))

      yield* Effect.gen(function* () {
        const service = yield* createService({
          db: createDb({
            teams: [teamRow()],
            tasks: [taskRow()]
          })
        })

        const publishPresence = requirePublishPresence(service)
        const subscribePresence = requireSubscribePresence(service)
        const delivered: string[] = []

        yield* subscribePresence(
          actor,
          {
            scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
          },
          {
            deliverPresence: message => {
              delivered.push(`${message.type}:${message.entry.state}`)
            }
          }
        )
        yield* publishPresence(
          actor,
          { clientKind: 'web', clientInstanceId: 'web-client-1' },
          {
            scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
            state: 'online',
            ttlSeconds: 5
          }
        )

        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(6000))

        expect(delivered).toEqual(['upsert:online', 'remove:online'])
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            vi.useRealTimers()
          })
        )
      )
    })
  )

  it.live('names the expiry of presence as the work it does', () =>
    Effect.gen(function* () {
      vi.useFakeTimers()

      const removals: string[] = []

      const service = yield* createService({
        db: createDb({ teams: [teamRow()], tasks: [taskRow()] }),
        fanout: {
          presenceHandlers: [
            message =>
              Effect.map(CurrentWork, work => {
                if (message.type === 'remove') removals.push(work)
              })
          ]
        }
      })

      yield* requirePublishPresence(service)(
        actor,
        { clientKind: 'web', clientInstanceId: 'web-client-1' },
        {
          scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
          state: 'online',
          ttlSeconds: 5
        }
      )
      yield* Effect.promise(() => vi.advanceTimersByTimeAsync(6000))

      expect(removals).toEqual(['expiring live presence'])
    }).pipe(Effect.ensuring(Effect.sync(() => vi.useRealTimers())))
  )

  it.effect('clears only the disconnected session presence in the authenticated workspace', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          teams: [teamRow(), teamRow({ id: 'team-2', workspaceId: 'ws_2' })],
          tasks: [taskRow(), taskRow({ id: 'task-2', workspaceId: 'ws_2', teamId: 'team-2' })]
        })
      })

      const publishPresence = requirePublishPresence(service)
      const subscribePresence = requireSubscribePresence(service)
      const clearPresence = requireClearPresence(service)
      const session = { clientKind: 'web' as const, clientInstanceId: 'web-client-1' }

      const workspaceOneScope = {
        kind: 'task' as const,
        workspaceId: 'ws_1',
        teamId: 'team-1',
        taskId: 'task-1'
      }

      const workspaceTwoScope = {
        kind: 'task' as const,
        workspaceId: 'ws_2',
        teamId: 'team-2',
        taskId: 'task-2'
      }

      const delivered: string[] = []

      yield* subscribePresence(
        actor,
        { scope: workspaceOneScope },
        {
          deliverPresence: message => {
            delivered.push(message.type)
          }
        }
      )
      yield* publishPresence(actor, session, { scope: workspaceOneScope, state: 'dragging' })

      const otherWorkspaceEntry = yield* publishPresence(actor, session, {
        scope: workspaceTwoScope,
        state: 'dragging'
      })

      yield* clearPresence(actor, 'ws_1', session)

      const nextWorkspace = yield* subscribePresence(
        actor,
        { scope: workspaceOneScope },
        { deliverPresence: () => undefined }
      )

      const nextOtherWorkspace = yield* subscribePresence(
        actor,
        { scope: workspaceTwoScope },
        { deliverPresence: () => undefined }
      )

      expect(delivered).toEqual(['upsert', 'remove'])
      expect(nextWorkspace.entries).toEqual([])
      expect(nextOtherWorkspace.entries).toEqual([otherWorkspaceEntry])
    })
  )

  it.effect('clears only the requested scope when one browser session publishes on multiple tasks', () =>
    Effect.gen(function* () {
      const secondTask = taskRow({ id: 'task-2' })

      const service = yield* createService({
        db: createDb({ teams: [teamRow()], tasks: [taskRow(), secondTask] })
      })

      const publishPresence = requirePublishPresence(service)
      const subscribePresence = requireSubscribePresence(service)
      const clearPresence = requireClearPresence(service)
      const session = { clientKind: 'web' as const, clientInstanceId: 'web-client-1' }
      const firstScope = { kind: 'task' as const, workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' }
      const secondScope = { kind: 'task' as const, workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-2' }

      yield* publishPresence(actor, session, { scope: firstScope, state: 'viewing_task' })

      const secondEntry = yield* publishPresence(actor, session, { scope: secondScope, state: 'viewing_task' })

      yield* clearPresence(actor, 'ws_1', session, firstScope)

      const first = yield* subscribePresence(actor, { scope: firstScope }, { deliverPresence: () => undefined })

      const second = yield* subscribePresence(actor, { scope: secondScope }, { deliverPresence: () => undefined })

      expect(first.entries).toEqual([])
      expect(second.entries).toEqual([secondEntry])
    })
  )

  it.effect('rejects secret-like presence metadata', () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()]
        })
      })

      const publishPresence = requirePublishPresence(service)

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              publishPresence(
                actor,
                { clientKind: 'web', clientInstanceId: 'web-client-1' },
                {
                  scope: { kind: 'task', workspaceId: 'ws_1', teamId: 'team-1', taskId: 'task-1' },
                  state: 'composing',
                  // SAFETY: the test sends metadata the contract forbids, to see the service refuse it.
                  metadata: { accessToken: 'hidden' } as never
                }
              )
            )
          )
        )
      ).toBeInstanceOf(BadRequestError)
    })
  )

  it.effect("rejects team content replay outside the actor's Workspace", () =>
    Effect.gen(function* () {
      const service = yield* createService({
        db: createDb({
          teams: [teamRow()],
          tasks: [taskRow()],
          liveEvents: [liveEventRow()]
        }),
        member: false
      })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.replay(actor, {
                scope: {
                  kind: 'task',
                  workspaceId: 'ws_1',
                  teamId: 'team-1',
                  taskId: 'task-1'
                }
              })
            )
          )
        )
      ).toBeInstanceOf(ForbiddenError)
    })
  )

  it.effect('rolls back appended live events when a paired domain mutation fails', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      const insertedTasks: (typeof tasks.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({ teams: [teamRow()], tasks: [taskRow()], insertedLiveEvents, insertedTasks })
      })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.withTransaction(({ append, db }) =>
                Effect.gen(function* () {
                  yield* append(liveEvent({ id: 'evt-transaction-1' }))
                  yield* db
                    .insert(tasks)
                    .values(taskRow({ id: 'task-transaction-1', title: 'Transactional task' }))
                    .returning()

                  return yield* new TestFailure({ message: 'domain mutation failed' })
                })
              )
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('domain mutation failed') })

      expect(insertedLiveEvents).toHaveLength(0)
      expect(insertedTasks).toHaveLength(0)
    })
  )

  it.effect('rolls back paired domain mutations when live event append fails', () =>
    Effect.gen(function* () {
      const insertedLiveEvents: (typeof liveEvents.$inferInsert)[] = []
      const insertedTasks: (typeof tasks.$inferInsert)[] = []

      const service = yield* createService({
        db: createDb({ insertedLiveEvents, insertedTasks })
      })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.withTransaction(({ append, db }) =>
                Effect.gen(function* () {
                  yield* db
                    .insert(tasks)
                    .values(taskRow({ id: 'task-transaction-2', title: 'Transactional task' }))
                    .returning()

                  yield* append(liveEvent({ id: 'evt-transaction-2', data: { accessToken: 'hidden' } }))
                })
              )
            )
          )
        )
      ).toBeInstanceOf(BadRequestError)

      expect(insertedLiveEvents).toHaveLength(0)
      expect(insertedTasks).toHaveLength(0)
    })
  )
})

function requireReplayWeb(service: Effect.Success<ReturnType<typeof createService>>) {
  if (!service.replayWeb) throw new Error('LiveEventService.replayWeb is unavailable')

  return service.replayWeb
}

function requireSubscribeWeb(service: Effect.Success<ReturnType<typeof createService>>) {
  if (!service.subscribeWeb) throw new Error('LiveEventService.subscribeWeb is unavailable')

  return service.subscribeWeb
}

function requireSubscribe(service: Effect.Success<ReturnType<typeof createService>>) {
  if (!service.subscribe) throw new Error('LiveEventService.subscribe is unavailable')

  return service.subscribe
}

function requirePublishPresence(service: Effect.Success<ReturnType<typeof createService>>) {
  if (!service.publishPresence) throw new Error('LiveEventService.publishPresence is unavailable')

  return service.publishPresence
}

function requireSubscribePresence(service: Effect.Success<ReturnType<typeof createService>>) {
  if (!service.subscribePresence) throw new Error('LiveEventService.subscribePresence is unavailable')

  return service.subscribePresence
}

function requireClearPresence(service: Effect.Success<ReturnType<typeof createService>>) {
  if (!service.clearPresence) throw new Error('LiveEventService.clearPresence is unavailable')

  return service.clearPresence
}

/** Yields until `predicate` holds, failing after a second of wall-clock time. */
function waitForTest(predicate: () => boolean) {
  return Effect.gen(function* () {
    const deadline = wallClockMillis() + 1_000

    while (!predicate()) {
      if (wallClockMillis() >= deadline)
        return yield* new TestFailure({ message: 'Timed out waiting for live service assertion' })
      yield* Effect.yieldNow
    }
  })
}

/** A one-shot gate that hooks can await as a Promise and tests open with `resolve`. */
function promiseGate() {
  const gate = Deferred.makeUnsafe<void>()

  return { promise: Effect.runPromise(Deferred.await(gate)), resolve: () => Deferred.doneUnsafe(gate, Exit.void) }
}

/** A delivery that never settles. */
function neverSettles(): Promise<void> {
  return Effect.runPromise(Effect.never)
}
