import { canonicalSha256, type Event } from '@kitman/core'

type TaskEventFields = {
  readonly id: string
  readonly workspaceId: string
  readonly teamId?: string
  readonly taskId: string
  readonly eventType: string
  readonly aggregateVersion: number
  readonly data: Event['payload']['data']
  readonly deduplicationScope: string
  readonly at: Date
  /** What else it correlates with, such as the Task's Mission and Vision. */
  readonly correlation?: { readonly missionId?: string; readonly visionId?: string }
}

/** The Kitman Event Task Management records about one Task. */
export const taskEvent = (fields: TaskEventFields): Event => {
  const { id, workspaceId, teamId, taskId, eventType, data } = fields
  const producer = { kind: 'task_management', id: workspaceId }
  const time = fields.at.toISOString()

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId,
    ...(teamId === undefined ? undefined : { teamId }),
    sourceKind: 'domain',
    eventType,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: { kind: 'task', id: taskId },
      aggregateVersion: fields.aggregateVersion
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject: { kind: 'task', id: taskId },
    correlation: { ...fields.correlation, taskId },
    occurredAt: time,
    receivedAt: time,
    ordering: { key: `task:${taskId}`, guarantee: 'transaction', gapPolicy: 'process_arrival' },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: eventType,
        version: '1',
        sha256: canonicalSha256({ eventType, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: { scope: fields.deduplicationScope, keyDigest: canonicalSha256(id), basis: 'transaction_event' },
    createdAt: time
  }
}
