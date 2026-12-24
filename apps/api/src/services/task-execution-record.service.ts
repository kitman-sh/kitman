import { guard } from '@kitman/core/schema'
import { decodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate } from '@kitman/core/time'
import * as RuntimeType from '@kitman/core/runtime-type'
import {
  safeFailureSummary,
  TaskExecutionRecordEntry,
  type TaskExecutionRecord,
  type TaskExecutionRecordQuery
} from '@kitman/core'
import {
  auditEvents,
  questions,
  runs,
  stepAttempts,
  workUnits,
  taskAssets,
  taskExecutionRecords,
  taskThreadEntries,
  workSessions
} from '@kitman/db'
import { RunOperations, stepAttemptSummaryColumns } from '@kitman/application'
import { and, desc, eq, lt, or } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { BadRequestError } from '../http-error'
import { Db } from '../infra/db'

const DefaultTaskExecutionRecordLimit = 20

const TaskExecutionRecordCursorPrefix = 'task-execution-record:v1.'

type TaskExecutionRecordCursor = {
  readonly taskId: string
  readonly occurredAt: Date
  readonly sequence: bigint
}

interface TaskExecutionRecordServiceValue {
  readonly list: (input: {
    readonly taskId: string
    readonly workspaceId: string
    readonly query: TaskExecutionRecordQuery
  }) => Effect.Effect<TaskExecutionRecord, Error>
  readonly rebuild: (input: { readonly taskId: string; readonly workspaceId: string }) => Effect.Effect<void, Error>
}

export class TaskExecutionRecordService extends Context.Service<
  TaskExecutionRecordService,
  TaskExecutionRecordServiceValue
>()('TaskExecutionRecordService') {}

export function encodeTaskExecutionRecordCursor(cursor: TaskExecutionRecordCursor) {
  return `${TaskExecutionRecordCursorPrefix}${Buffer.from(
    JSON.stringify([cursor.taskId, cursor.occurredAt.toISOString(), cursor.sequence.toString()]),
    'utf8'
  ).toString('base64url')}`
}

export function decodeTaskExecutionRecordCursor(value: string, expectedTaskId: string): TaskExecutionRecordCursor {
  if (!value.startsWith(TaskExecutionRecordCursorPrefix))
    throw new BadRequestError('Invalid Task execution record cursor')

  try {
    const encoded = value.slice(TaskExecutionRecordCursorPrefix.length)
    const decoded = Buffer.from(encoded, 'base64url').toString('utf8')

    if (Buffer.from(decoded, 'utf8').toString('base64url') !== encoded) throw new Error('non-canonical cursor')

    const payload: unknown = decodeJsonStringSync(decoded)

    if (
      !Array.isArray(payload) ||
      payload.length !== 3 ||
      !RuntimeType.isString(payload[0]) ||
      !RuntimeType.isString(payload[1]) ||
      !RuntimeType.isString(payload[2]) ||
      payload[0] !== expectedTaskId ||
      !/^[1-9]\d*$/.test(payload[2])
    ) {
      throw new Error('invalid cursor payload')
    }

    const occurredAt = toDate(payload[1])

    if (Number.isNaN(occurredAt.getTime()) || occurredAt.toISOString() !== payload[1])
      throw new Error('invalid cursor timestamp')

    return { taskId: payload[0], occurredAt, sequence: BigInt(payload[2]) }
  } catch {
    throw new BadRequestError('Invalid Task execution record cursor')
  }
}

function entryId(kind: TaskExecutionRecordEntry['kind'], id: string) {
  return `${kind}:${id}`
}

function afterCursor(
  occurredAt: typeof taskExecutionRecords.occurredAt,
  sequence: typeof taskExecutionRecords.sequence,
  cursor: TaskExecutionRecordCursor | undefined
) {
  if (cursor === undefined) return

  return or(lt(occurredAt, cursor.occurredAt), and(eq(occurredAt, cursor.occurredAt), lt(sequence, cursor.sequence)))
}

function sessionEntry(row: typeof workSessions.$inferSelect): TaskExecutionRecordEntry {
  return {
    id: entryId('session', row.id),
    taskId: row.taskId,
    occurredAt: row.updatedAt.toISOString(),
    links: { sessionId: row.id },
    kind: 'session',
    session: {
      id: row.id,
      // SAFETY: the column only stores values this service writes from the same domain union.
      actorType: row.actorType as never,
      actorId: row.actorId,
      ...(row.agentIdentityId === null ? undefined : { agentIdentityId: row.agentIdentityId }),
      // SAFETY: the column only stores values this service writes from the same domain union.
      status: row.status as never,
      startedAt: row.startedAt.toISOString(),
      ...(row.endedAt === null ? undefined : { endedAt: row.endedAt.toISOString() }),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString()
    }
  }
}

function runEntry(row: typeof runs.$inferSelect): TaskExecutionRecordEntry {
  if (row.taskId === null) throw new Error('Task execution records require a Task-scoped Run')

  return {
    id: entryId('run', row.id),
    taskId: row.taskId,
    occurredAt: row.updatedAt.toISOString(),
    links: {
      ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
      runId: row.id
    },
    kind: 'run',
    run: {
      id: row.id,
      ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
      loopId: row.loopId,
      resourceVersion: row.resourceVersion,
      status: row.status,
      ...(row.startedAt === null ? undefined : { startedAt: row.startedAt.toISOString() }),
      ...(row.completedAt === null ? undefined : { completedAt: row.completedAt.toISOString() }),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString()
    }
  }
}

function stepAttemptEntry(
  row: Omit<typeof stepAttempts.$inferSelect, 'briefJson' | 'launchJson' | 'captureJson' | 'submittedOutputJson'>
): TaskExecutionRecordEntry {
  if (row.taskId === null) throw new Error('Task execution records require a Task-scoped Step attempt')
  const execution = row.executionJson
  const output = row.outputJson

  return {
    id: entryId('step_attempt', row.id),
    taskId: row.taskId,
    occurredAt: row.updatedAt.toISOString(),
    links: {
      ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
      runId: row.runId,
      stepAttemptId: row.id
    },
    kind: 'step_attempt',
    stepAttempt: {
      id: row.id,
      ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
      runId: row.runId,
      stepKey: row.stepKey,
      sequence: row.sequence,
      attempt: row.attempt,
      ...(row.retryOfAttemptId === null ? undefined : { retryOfAttemptId: row.retryOfAttemptId }),
      status: row.status,
      inputManifest: row.inputManifestJson,
      execution: {
        ...(execution.agent === undefined ? undefined : { agent: execution.agent }),
        ...(execution.runner === undefined ? undefined : { runner: { id: execution.runner.id } }),
        ...(execution.harness === undefined ? undefined : { harness: execution.harness }),
        ...(execution.model === undefined ? undefined : { model: execution.model })
      },
      ...(output === null || output === undefined
        ? undefined
        : {
            output: {
              summary: output.summary,
              refs: output.refs,
              ...(output.metadata === undefined ? undefined : { metadata: output.metadata })
            }
          }),
      ...(row.failureSummary === null ? undefined : { failureSummary: safeFailureSummary(row.failureSummary) }),
      reviewEvidence: row.reviewEvidenceJson,
      ...(row.startedAt === null ? undefined : { startedAt: row.startedAt.toISOString() }),
      ...(row.completedAt === null ? undefined : { completedAt: row.completedAt.toISOString() }),
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString()
    }
  }
}

function questionEntry(row: typeof questions.$inferSelect, taskId: string): TaskExecutionRecordEntry {
  return {
    id: entryId('question', row.id),
    taskId,
    occurredAt: row.updatedAt.toISOString(),
    links: {
      runId: row.runId,
      questionId: row.id,
      ...(row.taskThreadEntryId === null ? undefined : { taskThreadEntryId: row.taskThreadEntryId })
    },
    kind: 'question',
    question: {
      id: row.id,
      runId: row.runId,
      stepKey: row.stepKey,
      status: row.status,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      ...(row.resolvedAt === null ? undefined : { resolvedAt: row.resolvedAt.toISOString() })
    }
  }
}

function threadEntry(row: typeof taskThreadEntries.$inferSelect): TaskExecutionRecordEntry {
  return {
    id: entryId('task_thread_entry', row.id),
    taskId: row.taskId,
    occurredAt: row.createdAt.toISOString(),
    links: {
      taskThreadEntryId: row.id,
      ...(row.sessionId === null ? undefined : { sessionId: row.sessionId })
    },
    kind: 'task_thread_entry',
    // SAFETY: the column only stores values this service writes from the same domain union.
    threadEntry: { id: row.id, kind: row.kind as never, createdAt: row.createdAt.toISOString() }
  }
}

function artefactEntry(row: typeof taskAssets.$inferSelect): TaskExecutionRecordEntry {
  return {
    id: entryId('artefact', row.id),
    taskId: row.taskId,
    occurredAt: row.updatedAt.toISOString(),
    links: {
      artefactId: row.id,
      ...(row.sessionId === null ? undefined : { sessionId: row.sessionId })
    },
    kind: 'artefact',
    artefact: {
      id: row.id,
      filename: row.filename,
      contentType: row.contentType,
      byteSize: row.byteSize,
      // SAFETY: the column only stores values this service writes from the same domain union.
      status: row.status as never,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString()
    }
  }
}

function taskActionEntry(row: typeof auditEvents.$inferSelect, taskId: string): TaskExecutionRecordEntry {
  return {
    id: entryId('task_action', row.id),
    taskId,
    occurredAt: row.createdAt.toISOString(),
    links: { taskActionId: row.id },
    kind: 'task_action',
    taskAction: { id: row.id, action: row.action, actorType: row.actorType, actorId: row.actorId }
  }
}

function ledgerRow(entry: TaskExecutionRecordEntry, workspaceId: string) {
  const sourceId = `${entry.id}:${entry.occurredAt}`

  const base = {
    id: `task-execution-record:${sourceId}`,
    workspaceId,
    taskId: entry.taskId,
    occurredAt: toDate(entry.occurredAt),
    kind: entry.kind,
    sourceKind: entry.kind,
    sourceId,
    summary: `Task execution ${entry.kind.replaceAll('_', ' ')}`,
    evidenceJson: { entry },
    redactionStatus: 'visible' as const
  }

  if (entry.kind === 'session') return { ...base, sessionId: entry.session.id }

  if (entry.kind === 'run') return { ...base, runId: entry.run.id }

  if (entry.kind === 'step_attempt')
    return {
      ...base,
      sessionId: entry.stepAttempt.sessionId,
      runId: entry.stepAttempt.runId,
      stepAttemptId: entry.stepAttempt.id
    }

  if (entry.kind === 'question') return { ...base, runId: entry.question.runId, questionId: entry.question.id }

  if (entry.kind === 'task_thread_entry') return { ...base, taskThreadEntryId: entry.threadEntry.id }

  if (entry.kind === 'artefact') return { ...base, taskAssetId: entry.artefact.id }

  return { ...base, auditEventId: entry.id.slice('task_action:'.length) }
}

function projectedLedgerEntry(row: typeof taskExecutionRecords.$inferSelect): TaskExecutionRecordEntry | undefined {
  if (row.redactionStatus !== 'visible' || !RuntimeType.isObject(row.evidenceJson) || row.evidenceJson === null)
    return undefined

  const entry = row.evidenceJson.entry

  if (!isTaskExecutionRecordEntry(entry)) return undefined

  if (entry.taskId !== row.taskId || entry.occurredAt !== row.occurredAt.toISOString() || entry.kind !== row.kind)
    return undefined

  return entry
}

function isTaskExecutionRecordEntry<ValueType>(value: ValueType): value is ValueType & TaskExecutionRecordEntry {
  return guard(TaskExecutionRecordEntry)(value)
}

export const TaskExecutionRecordServiceLive = Layer.effect(
  TaskExecutionRecordService,
  Effect.gen(function* () {
    const db = yield* Db
    const runOperations = yield* RunOperations

    const rebuild = ({ taskId, workspaceId }: { readonly taskId: string; readonly workspaceId: string }) =>
      Effect.gen(function* () {
        const [stored, sessions, runRows, attempts, questionRows, threads, assets, taskActions] = yield* Effect.all(
          [
            db
              .select({ sourceKind: taskExecutionRecords.sourceKind, sourceId: taskExecutionRecords.sourceId })
              .from(taskExecutionRecords)
              .where(eq(taskExecutionRecords.taskId, taskId)),
            db.select().from(workSessions).where(eq(workSessions.taskId, taskId)),
            db.select().from(runs).where(eq(runs.taskId, taskId)),
            db
              .select(stepAttemptSummaryColumns)
              .from(stepAttempts)
              .leftJoin(workUnits, eq(workUnits.id, stepAttempts.id))
              .where(eq(stepAttempts.taskId, taskId)),
            db.select().from(questions).where(eq(questions.taskId, taskId)),
            db.select().from(taskThreadEntries).where(eq(taskThreadEntries.taskId, taskId)),
            db
              .select()
              .from(taskAssets)
              .where(and(eq(taskAssets.taskId, taskId), eq(taskAssets.status, 'available'))),
            db
              .select()
              .from(auditEvents)
              .where(
                and(
                  eq(auditEvents.workspaceId, workspaceId),
                  eq(auditEvents.entityType, 'task'),
                  eq(auditEvents.entityId, taskId)
                )
              )
          ],
          { concurrency: 'unbounded' }
        )

        const entries = [
          ...sessions.map(sessionEntry),
          ...runRows.map(runEntry),
          ...attempts.map(stepAttemptEntry),
          ...questionRows.map(row => questionEntry(row, taskId)),
          ...threads.map(threadEntry),
          ...assets.map(artefactEntry),
          ...taskActions.map(row => taskActionEntry(row, taskId))
        ]

        const recorded = new Set(stored.map(row => `${row.sourceKind}:${row.sourceId}`))

        const missing = entries.flatMap(entry => {
          const row = ledgerRow(entry, workspaceId)

          return recorded.has(`${row.sourceKind}:${row.sourceId}`) ? [] : [row]
        })

        if (missing.length === 0) return
        yield* db
          .insert(taskExecutionRecords)
          .values(missing)
          .onConflictDoNothing({
            target: [taskExecutionRecords.taskId, taskExecutionRecords.sourceKind, taskExecutionRecords.sourceId]
          })
      })

    return TaskExecutionRecordService.of({
      rebuild,
      list: ({ taskId, workspaceId, query }) =>
        Effect.gen(function* () {
          yield* rebuild({ taskId, workspaceId })
          const limit = query.limit ?? DefaultTaskExecutionRecordLimit
          const cursor = query.cursor === undefined ? undefined : decodeTaskExecutionRecordCursor(query.cursor, taskId)

          const rows = yield* db
            .select()
            .from(taskExecutionRecords)
            .where(
              and(
                eq(taskExecutionRecords.workspaceId, workspaceId),
                eq(taskExecutionRecords.taskId, taskId),
                afterCursor(taskExecutionRecords.occurredAt, taskExecutionRecords.sequence, cursor)
              )
            )
            .orderBy(desc(taskExecutionRecords.occurredAt), desc(taskExecutionRecords.sequence))
            .limit(limit + 1)

          const pageRows = rows.slice(0, limit)

          const entries = pageRows.flatMap(row => {
            const entry = projectedLedgerEntry(row)

            return entry === undefined ? [] : [entry]
          })

          const statuses = yield* runOperations.projectedStatuses(
            entries.flatMap(entry => (entry.kind === 'run' ? [entry.run.id] : []))
          )

          const items = entries.map(entry => {
            const projectedStatus = entry.kind === 'run' ? statuses.get(entry.run.id) : undefined

            return entry.kind === 'run' && projectedStatus !== undefined
              ? { ...entry, run: { ...entry.run, projectedStatus } }
              : entry
          })

          const hasNextPage = rows.length > limit
          const last = pageRows.at(-1)
          const redactedEntryCount = pageRows.length - items.length

          return {
            taskId,
            items,
            pageInfo: {
              limit,
              hasNextPage,
              ...(hasNextPage && last !== undefined
                ? {
                    nextCursor: encodeTaskExecutionRecordCursor({
                      taskId,
                      occurredAt: last.occurredAt,
                      sequence: last.sequence
                    })
                  }
                : undefined)
            },
            freshness: {
              generatedAt: (yield* currentDate).toISOString(),
              isComplete: !hasNextPage,
              redactedEntryCount
            }
          }
        })
    })
  })
)
