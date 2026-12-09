import { canonicalSha256, type Event } from '@kitman/core'
import type { JsonObject } from '@kitman/core/runtime-type'
import type { PmEventProducer } from './mission-event-names'

type PmEventOf = {
  readonly eventType: string
  readonly workspaceId: string
  readonly teamId?: string | undefined
  readonly producer: PmEventProducer
  readonly subject: { readonly kind: string; readonly id: string }
  readonly version: number
  readonly at: Date
  /** Unique per Event. */
  readonly id: string
  readonly scope: string
  /** Unique per occurrence within `scope`. */
  readonly occurrence: string
  readonly correlation: JsonObject
  readonly data: JsonObject
}

/** A Kitman-recorded Event about a Mission, Vision, Milestone or Release Run, which a PM's Loop reads. */
export const pmEvent = (of: PmEventOf): Event => {
  const time = of.at.toISOString()
  const { id, data, subject } = of
  const producer = { kind: of.producer, id: of.workspaceId }

  return {
    contractVersion: 'run.v1',
    id,
    workspaceId: of.workspaceId,
    ...(of.teamId === undefined ? undefined : { teamId: of.teamId }),
    sourceKind: 'domain',
    eventType: of.eventType,
    source: {
      kind: 'domain',
      producer,
      transactionId: id,
      eventId: id,
      aggregate: subject,
      aggregateVersion: of.version
    },
    auth: { mode: 'transactional_outbox', producer, transactionId: id },
    subject,
    correlation: of.correlation,
    occurredAt: time,
    receivedAt: time,
    ordering: {
      key: `${subject.kind}:${subject.id}`,
      guarantee: 'transaction',
      gapPolicy: 'process_arrival'
    },
    payload: {
      schema: {
        kind: 'typebox_ref',
        name: of.eventType,
        version: '1',
        sha256: canonicalSha256({ eventType: of.eventType, version: '1' })
      },
      data,
      digest: canonicalSha256(data)
    },
    deduplication: {
      scope: of.scope,
      keyDigest: canonicalSha256(of.occurrence),
      basis: 'transaction_event'
    },
    createdAt: time
  }
}

/** A Mission's correlation: the Mission, and its Vision when it serves one. */
export const missionCorrelation = (missionId: string, visionId: string | null | undefined): JsonObject => ({
  missionId,
  ...(visionId === undefined || visionId === null ? undefined : { visionId })
})
