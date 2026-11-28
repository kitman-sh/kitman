import { canonicalSha256, isIndependentReporter, noForgeChecks, type Event } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { changeRequests, events, runs } from '@kitman/db'
import { and, desc, eq, inArray, or, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import { tasksOf } from './change-request-tasks'
import type { Transaction } from './program-journal'
import { latestReportedPipeline } from './reported-pipeline'

export const changeRequestReadyEvent = 'change_request.ready'

/** The Events whose arrival can leave a ChangeRequest approved and passing at its head. */
const readiness = new Set(['change_request.approval', 'change_request.pipeline'])

const activeStatuses = ['pending', 'running', 'blocked'] as const

/** The watch Events of one type recorded for a ChangeRequest's head, newest first. */
const watchedAt = (tx: Transaction, eventType: string, workspaceId: string, changeRequestId: string, head: string) =>
  tx
    .select({ data: events.payloadJson })
    .from(events)
    .where(
      and(
        eq(events.workspaceId, workspaceId),
        eq(events.eventType, eventType),
        sql`${events.payloadJson}->>'changeRequestId' = ${changeRequestId}`,
        sql`lower(${events.payloadJson}->>'head') = ${head}`
      )
    )
    .orderBy(desc(events.receivedAt))
    .pipe(Effect.map(rows => rows.flatMap(row => (RuntimeType.isJsonObject(row.data) ? [row.data] : []))))

/**
 * Approved at `head` by the forge, as its latest approval Event there says, or by a Kitman approval; a comment is no
 * approval Event, so it withdraws neither. A forge reviewer's request for changes there holds off a Kitman approval.
 */
const approvedAt = (tx: Transaction, workspaceId: string, changeRequestId: string, head: string) =>
  Effect.map(watchedAt(tx, 'change_request.approval', workspaceId, changeRequestId, head), approvals => {
    const [forge] = approvals.filter(data => data.source !== 'kitman')

    if (forge?.approved === true) return true

    return (
      forge?.state !== 'changes_requested' && approvals.some(data => data.source === 'kitman' && data.approved === true)
    )
  })

/** The forge's latest pipeline at `head` passed, or it ran no checks there and an independent report says one did. */
const passedAt = (tx: Transaction, changeRequest: typeof changeRequests.$inferSelect, head: string) =>
  Effect.gen(function* () {
    const pipelines = yield* watchedAt(tx, 'change_request.pipeline', changeRequest.workspaceId, changeRequest.id, head)
    const [forge] = pipelines.filter(data => data.source === 'forge')

    if (forge !== undefined) return forge.passed === true

    const metadata = changeRequest.providerMetadataJson

    if (metadata.checkHeadCommitSha?.toLowerCase() !== head || metadata.checkState !== noForgeChecks) return false

    const reported = yield* latestReportedPipeline(tx, {
      workspaceId: changeRequest.workspaceId,
      changeRequestId: changeRequest.id,
      head
    })

    return reported?.status === 'success' && isIndependentReporter(reported.reportedBy, changeRequest)
  })

/** A Run still working the ChangeRequest: on its branch, or naming it in its Input, as Shepherd and Release do. */
const workedOn = (tx: Transaction, changeRequest: typeof changeRequests.$inferSelect) =>
  Effect.map(
    tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.workspaceId, changeRequest.workspaceId),
          inArray(runs.status, [...activeStatuses]),
          or(
            and(eq(runs.branch, changeRequest.sourceBranch), eq(runs.repoBindingId, changeRequest.repoBindingId)),
            sql`${runs.inputJson}->>'changeRequestId' = ${changeRequest.id}`
          )
        )
      )
      .limit(1),
    rows => rows.length > 0
  )

/**
 * The `change_request.ready` an open, non-draft ChangeRequest that delivers a Task makes when approved and passing at
 * its head; one per head and per whether a Run still works it, so a Loop it starts can leave that Run to land it.
 */
const readyOf = (tx: Transaction, changeRequest: typeof changeRequests.$inferSelect, at: string) =>
  Effect.gen(function* () {
    const head = changeRequest.providerMetadataJson.headCommitSha?.toLowerCase()

    if (head === undefined || changeRequest.status !== 'open' || changeRequest.draft) return undefined

    const [taskId] = yield* tasksOf(tx, changeRequest.id)

    if (taskId === undefined) return undefined

    if (!(yield* approvedAt(tx, changeRequest.workspaceId, changeRequest.id, head))) return undefined

    if (!(yield* passedAt(tx, changeRequest, head))) return undefined

    const ready = { changeRequestId: changeRequest.id, head, taskId, busy: yield* workedOn(tx, changeRequest) }
    const digest = canonicalSha256(ready)
    const id = `change-request-ready:${digest}`
    const producer = { kind: 'change_request', id: changeRequest.id }

    return {
      contractVersion: 'run.v1',
      id,
      workspaceId: changeRequest.workspaceId,
      ...(changeRequest.teamId === null ? undefined : { teamId: changeRequest.teamId }),
      sourceKind: 'domain',
      eventType: changeRequestReadyEvent,
      source: { kind: 'domain', producer, transactionId: id, eventId: id, aggregate: producer },
      auth: { mode: 'transactional_outbox', producer, transactionId: id },
      subject: { kind: 'change_request', id: changeRequest.id },
      correlation: { changeRequestId: changeRequest.id, taskId },
      occurredAt: at,
      receivedAt: at,
      ordering: { key: `change_request:${changeRequest.id}`, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: {
          kind: 'typebox_ref',
          name: 'ChangeRequestWatch',
          version: 'v1',
          sha256: canonicalSha256('ChangeRequestWatch.v1')
        },
        data: ready,
        digest
      },
      deduplication: {
        scope: `change_request:${changeRequest.id}:ready`,
        keyDigest: digest,
        basis: 'transaction_event'
      },
      createdAt: at
    } satisfies Event
  })

/** The `change_request.ready` that `event` implies, when it is an approval or pipeline Event of a ChangeRequest. */
export const changeRequestReadyIn = (tx: Transaction, event: Event) =>
  Effect.gen(function* () {
    const data = event.payload.data

    if (
      !readiness.has(event.eventType) ||
      !RuntimeType.isJsonObject(data) ||
      !RuntimeType.isString(data.changeRequestId)
    )
      return undefined

    const [changeRequest] = yield* tx
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.id, data.changeRequestId), eq(changeRequests.workspaceId, event.workspaceId)))
      // Serializes with a Run settling over it, so one of them sees both the Event and the Run settled.
      .for('update')

    return changeRequest === undefined ? undefined : yield* readyOf(tx, changeRequest, event.receivedAt)
  })

/**
 * The `change_request.ready` of each open ChangeRequest `run` worked that no other Run still works, now that it
 * settled: a ChangeRequest that became ready while it worked it was left to it. One the Run merged is recorded merged.
 */
export const changeRequestsReadyAfterIn = (
  tx: Transaction,
  run: Pick<typeof runs.$inferSelect, 'workspaceId' | 'branch' | 'repoBindingId' | 'inputJson'>,
  at: Date
) =>
  Effect.gen(function* () {
    const named = RuntimeType.isJsonObject(run.inputJson) ? run.inputJson.changeRequestId : undefined

    const onBranch =
      run.branch === null || run.repoBindingId === null
        ? undefined
        : and(eq(changeRequests.sourceBranch, run.branch), eq(changeRequests.repoBindingId, run.repoBindingId))

    const worked = or(RuntimeType.isString(named) ? eq(changeRequests.id, named) : undefined, onBranch)

    if (worked === undefined) return []

    const open = yield* tx
      .select()
      .from(changeRequests)
      .where(and(eq(changeRequests.workspaceId, run.workspaceId), eq(changeRequests.status, 'open'), worked))
      // Serializes Runs settling over one ChangeRequest, so the later one sees the earlier one settled.
      .for('update')

    const ready = yield* Effect.forEach(open, changeRequest => readyOf(tx, changeRequest, at.toISOString()))

    return ready.filter(event => event !== undefined).filter(event => !event.payload.data.busy)
  })
