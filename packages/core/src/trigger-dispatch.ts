import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { RunActorRef, RunResourceRef, RunSchemaRef, SafeJson } from './run'

const TriggerSourceKinds = ['manual', 'domain', 'webhook', 'schedule', 'message', 'result', 'parent', 'child'] as const

export type TriggerSourceKind = (typeof TriggerSourceKinds)[number]

export const TriggerSourceKind = Schema.Literals(TriggerSourceKinds)

const TriggerAuthEvidence = Schema.Union([
  Schema.Struct({ mode: Schema.Literal('actor'), actor: RunActorRef }),
  Schema.Struct({
    mode: Schema.Literal('transactional_outbox'),
    producer: RunResourceRef,
    transactionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
  }),
  Schema.Struct({
    mode: Schema.Literal('verified_signature'),
    signature: Schema.Struct({
      scheme: Schema.Union([Schema.Literal('hmac'), Schema.Literal('asymmetric'), Schema.Literal('provider_verified')]),
      keyRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
      verified: Schema.Literal(true),
      verifiedAt: Timestamp,
      bodyDigest: Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))),
      replayWindowSeconds: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(604800))
      )
    })
  }),
  Schema.Struct({
    mode: Schema.Literal('scheduler'),
    scheduleId: Id,
    scheduleVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
  }),
  Schema.Struct({ mode: Schema.Literal('canonical_run_transition'), subject: RunResourceRef, eventId: Id })
])

type TriggerAuthEvidence = (typeof TriggerAuthEvidence)['Type']

const runMessageRecipient = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  id: Id
})

export const TriggerSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('manual'),
    actor: RunActorRef,
    requestId: Id,
    requestIdempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
  }),
  Schema.Struct({
    kind: Schema.Literal('domain'),
    producer: RunResourceRef,
    transactionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    eventId: Id,
    aggregate: RunResourceRef,
    aggregateVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
    outboxSequence: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)))
  }),
  Schema.Struct({
    kind: Schema.Literal('webhook'),
    integrationId: Id,
    provider: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
    host: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
    deliveryId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
    normalizedEventName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
    bodyDigest: Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))),
    signature: Schema.Struct({
      scheme: Schema.Union([Schema.Literal('hmac'), Schema.Literal('asymmetric'), Schema.Literal('provider_verified')]),
      keyRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
      verified: Schema.Literal(true),
      verifiedAt: Timestamp,
      bodyDigest: Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))),
      replayWindowSeconds: Schema.optionalKey(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(604800))
      )
    })
  }),
  Schema.Struct({
    kind: Schema.Literal('schedule'),
    scheduleId: Id,
    scheduleVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    bindingId: Id,
    fireIndex: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    scheduledAt: Timestamp,
    timezone: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
    misfireDisposition: Schema.Union([
      Schema.Literal('on_time'),
      Schema.Literal('catch_up'),
      Schema.Literal('coalesced')
    ]),
    coalescedRange: Schema.optionalKey(
      Schema.Struct({
        firstScheduledAt: Timestamp,
        lastScheduledAt: Timestamp,
        count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200))
      })
    )
  }),
  Schema.Struct({
    kind: Schema.Literal('message'),
    messageId: Id,
    streamKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    recipient: runMessageRecipient
  }),
  Schema.Struct({
    kind: Schema.Literal('result'),
    resultId: Id,
    runId: Id,
    outcome: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))
  }),
  Schema.Struct({
    kind: Schema.Literal('parent'),
    runLinkId: Id,
    parentRunId: Id,
    childRunId: Id,
    relation: Schema.Union([Schema.Literal('awaited_child'), Schema.Literal('detached_child')]),
    childOutcome: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)))
  }),
  Schema.Struct({
    kind: Schema.Literal('child'),
    parentRunId: Id,
    rootRunId: Id,
    parentStepKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
    parentAttempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    loopVersionId: Id,
    requestId: Id
  })
])

export type TriggerSource = (typeof TriggerSource)['Type']

export const Event = Schema.Struct({
  contractVersion: Schema.Literal('run.v1'),
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  sourceKind: TriggerSourceKind,
  eventType: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  source: TriggerSource,
  auth: TriggerAuthEvidence,
  subject: Schema.optionalKey(RunResourceRef),
  correlation: Schema.Record(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)), SafeJson).check(
    Schema.isMaxProperties(20)
  ),
  occurredAt: Timestamp,
  receivedAt: Timestamp,
  ordering: Schema.Struct({
    key: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    guarantee: Schema.Union([
      Schema.Literal('transaction'),
      Schema.Literal('source'),
      Schema.Literal('provider'),
      Schema.Literal('arrival'),
      Schema.Literal('none')
    ]),
    sourcePosition: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
    predecessorPosition: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
    gapPolicy: Schema.Union([Schema.Literal('wait'), Schema.Literal('process_arrival'), Schema.Literal('block_manual')])
  }),
  payload: Schema.Struct({
    schema: RunSchemaRef,
    data: SafeJson,
    digest: Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u')))
  }),
  deduplication: Schema.Struct({
    scope: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    keyDigest: Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))),
    basis: Schema.Union([
      Schema.Literal('actor_idempotency'),
      Schema.Literal('transaction_event'),
      Schema.Literal('provider_delivery'),
      Schema.Literal('provider_body_digest'),
      Schema.Literal('schedule_fire'),
      Schema.Literal('message_id'),
      Schema.Literal('result_id'),
      Schema.Literal('run_link_id'),
      Schema.Literal('child_call')
    ])
  }),
  createdAt: Timestamp
})

export type Event = (typeof Event)['Type']

export const TriggerIngress = Schema.Struct({
  event: Event,
  idempotencyKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  requestId: Schema.optionalKey(Id),
  traceparent: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(55),
      Schema.isMaxLength(55),
      Schema.isPattern(new RegExp('^00-[a-f0-9]{32}-[a-f0-9]{16}-[a-f0-9]{2}$', 'u'))
    )
  )
})

export type TriggerIngress = (typeof TriggerIngress)['Type']
