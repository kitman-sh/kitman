import { canonicalSha256, createId, type RunActorRef, type TriggerIngress } from '@kitman/core'
import * as RuntimeType from '@kitman/core/runtime-type'
import { events } from '@kitman/db'
import { and, desc, eq, sql } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { Transaction } from './program-journal'

/** A pipeline run elsewhere, as its result was posted to Kitman. */
export type ReportedPipeline = {
  readonly status: 'success' | 'failed' | 'canceled'
  readonly jobs: readonly {
    readonly name: string
    readonly status: 'success' | 'failed' | 'skipped'
    /** The redacted end of a failed job's output, as a forge serves a job log. */
    readonly logTail?: string
  }[]
}

const reportedStatuses = ['success', 'failed', 'canceled'] as const

const reportedJobStatuses = ['success', 'failed', 'skipped'] as const

const oneOf = <T extends string>(values: readonly T[], value: unknown): value is T =>
  RuntimeType.isString(value) && values.some(candidate => candidate === value)

const reportedPipelineScope = (changeRequestId: string) => `change_request:${changeRequestId}:reported_pipeline`

/** The latest pipeline result reported through the API for a ChangeRequest's head, if any. */
export const latestReportedPipeline = (
  db: Transaction,
  input: { readonly workspaceId: string; readonly changeRequestId: string; readonly head: string }
): Effect.Effect<(ReportedPipeline & { readonly reportedBy?: RunActorRef }) | undefined, Error> =>
  Effect.gen(function* () {
    const [row] = yield* db
      .select({ data: events.payloadJson, auth: events.authJson })
      .from(events)
      .where(
        and(
          eq(events.workspaceId, input.workspaceId),
          eq(events.dedupeScope, reportedPipelineScope(input.changeRequestId)),
          eq(events.eventType, 'change_request.pipeline'),
          sql`${events.payloadJson}->>'changeRequestId' = ${input.changeRequestId}`,
          sql`${events.payloadJson}->>'head' = ${input.head.toLowerCase()}`,
          sql`${events.payloadJson}->>'source' = 'reported'`
        )
      )
      .orderBy(desc(events.receivedAt))
      .limit(1)

    const data = RuntimeType.isJsonObject(row?.data) ? row.data : undefined

    if (data === undefined || !oneOf(reportedStatuses, data.status)) return undefined
    const jobs = Array.isArray(data.jobs) ? data.jobs : []

    const reportedBy = row?.auth.mode === 'actor' ? row.auth.actor : undefined

    return {
      status: data.status,
      ...(reportedBy === undefined ? undefined : { reportedBy }),
      jobs: jobs.flatMap(job =>
        RuntimeType.isJsonObject(job) && RuntimeType.isString(job.name) && oneOf(reportedJobStatuses, job.status)
          ? [
              {
                name: job.name,
                status: job.status,
                ...(RuntimeType.isString(job.logTail) ? { logTail: job.logTail } : undefined)
              }
            ]
          : []
      )
    }
  })

/**
 * A pipeline result for a ChangeRequest's head, posted by whoever ran the pipeline outside the forge, as the same
 * `change_request.pipeline` Event a forge webhook makes. `pipelineStatus` falls back to it where the forge ran none.
 */
export const reportedPipelineIngress = (input: {
  readonly workspaceId: string
  readonly teamId?: string
  readonly changeRequestId: string
  readonly head: string
  readonly result: ReportedPipeline
  readonly actor: RunActorRef
  readonly now: Date
}): TriggerIngress => {
  const requestId = createId()
  const at = input.now.toISOString()

  const data = {
    changeRequestId: input.changeRequestId,
    head: input.head,
    status: input.result.status,
    passed: input.result.status === 'success',
    source: 'reported',
    jobs: input.result.jobs.map(job => ({
      name: job.name,
      status: job.status,
      ...(job.logTail === undefined ? undefined : { logTail: job.logTail })
    }))
  }

  return {
    event: {
      contractVersion: 'run.v1',
      id: requestId,
      workspaceId: input.workspaceId,
      ...(input.teamId === undefined ? undefined : { teamId: input.teamId }),
      sourceKind: 'manual',
      eventType: 'change_request.pipeline',
      source: { kind: 'manual', actor: input.actor, requestId, requestIdempotencyKey: requestId },
      auth: { mode: 'actor', actor: input.actor },
      subject: { kind: 'change_request', id: input.changeRequestId },
      correlation: { changeRequestId: input.changeRequestId },
      occurredAt: at,
      receivedAt: at,
      ordering: { key: `change_request:${input.changeRequestId}`, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: {
          kind: 'typebox_ref',
          name: 'ChangeRequestWatch',
          version: 'v1',
          sha256: canonicalSha256('ChangeRequestWatch.v1')
        },
        data,
        digest: canonicalSha256(data)
      },
      deduplication: {
        scope: reportedPipelineScope(input.changeRequestId),
        keyDigest: canonicalSha256({ requestId }),
        basis: 'actor_idempotency'
      },
      createdAt: at
    }
  }
}
