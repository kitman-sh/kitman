import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import { ActorType, Id, Timestamp } from './common'
import { EvidenceRef, scanDurableSurface } from './redaction'

export const RunContractVersion = Schema.Literal('run.v1')

export type RunContractVersion = (typeof RunContractVersion)['Type']

const ImmutableExecutionClosureContractVersion = Schema.Literal('immutable-execution-closure.v1')

type ImmutableExecutionClosureContractVersion = (typeof ImmutableExecutionClosureContractVersion)['Type']

const Sha256 = Schema.String.check(Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u')))

const BoundedText = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4000))

const SafeKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(new RegExp('^[A-Za-z][A-Za-z0-9_-]*$', 'u'))
)

// Runtime validation of recursive SafeJson is completed by the application seam. The schema is
// deliberately closed at every named record so transport adapters cannot smuggle extra fields.
export type SafeJson = null | boolean | number | string | readonly SafeJson[] | { readonly [key: string]: SafeJson }

export const SafeJson: Schema.Codec<SafeJson> = Schema.Union([
  Schema.Null,
  Schema.Boolean,
  Schema.Finite.check(
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
    Schema.isGreaterThanOrEqualTo(Number.MIN_SAFE_INTEGER)
  ),
  BoundedText,
  Schema.Array(Schema.suspend(() => SafeJson)).check(Schema.isMaxLength(200)),
  Schema.Record(
    SafeKey,
    Schema.suspend(() => SafeJson)
  ).check(Schema.isMaxProperties(200))
]).annotate({ identifier: 'RunSafeJson' })

export const RunActorRef = Schema.Struct({
  actorType: Schema.Union([ActorType, Schema.Literal('runner')]),
  actorId: Id,
  delegatedByUserId: Schema.optionalKey(Id),
  agentIdentityId: Schema.optionalKey(Id),
  runnerId: Schema.optionalKey(Id)
})

export type RunActorRef = (typeof RunActorRef)['Type']

export const RunResourceRef = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  id: Id
})

export type RunResourceRef = (typeof RunResourceRef)['Type']

export const RunSchemaRef = Schema.Struct({
  kind: Schema.Literal('typebox_ref'),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  version: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(40)),
  sha256: Sha256
})

export type RunSchemaRef = (typeof RunSchemaRef)['Type']

export const AgentPinnedKitRef = Schema.Struct({
  kitId: Id,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  sha256: Sha256,
  precedence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  required: Schema.Boolean
})

export type AgentPinnedKitRef = (typeof AgentPinnedKitRef)['Type']

export const AgentSkillRef = Schema.Struct({
  sourceId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  version: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  sha256: Schema.optionalKey(Sha256),
  required: Schema.Boolean
})

export type AgentSkillRef = (typeof AgentSkillRef)['Type']

export const AgentReference = Schema.Union([
  Schema.Struct({ agentId: Id, alias: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)) }),
  Schema.Struct({ agentId: Id, version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)), digest: Sha256 })
])

export type AgentReference = (typeof AgentReference)['Type']

export const AgentToolGrant = Schema.Struct({
  ref: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  inputSchema: Schema.optionalKey(RunSchemaRef),
  scope: Schema.optionalKey(RunResourceRef),
  approval: Schema.Union([Schema.Literal('none'), Schema.Literal('human_each_call'), Schema.Literal('human_once')]),
  delegable: Schema.Boolean
})

export type AgentToolGrant = (typeof AgentToolGrant)['Type']

export const AgentHarnessSelector = Schema.Struct({
  mode: Schema.Union([Schema.Literal('direct_model'), Schema.Literal('harness_v1'), Schema.Literal('native')]),
  harness: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))),
  adapterRef: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))),
  requiredCapabilities: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))).check(
    Schema.isMaxLength(40)
  ),
  allowedFallbacks: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))).check(
    Schema.isMaxLength(20)
  )
})

export type AgentHarnessSelector = (typeof AgentHarnessSelector)['Type']

export const AgentModelSelector = Schema.Struct({
  providerRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  modelRef: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  profile: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80))),
  reasoning: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(80)))
})

export type AgentModelSelector = (typeof AgentModelSelector)['Type']

export const AgentPolicy = Schema.Struct({
  requestedCapabilities: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))).check(
    Schema.isMaxLength(100)
  ),
  maxChildDepth: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(32)),
  allowSubdelegation: Schema.Boolean,
  maxWallSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(31536000))
  ),
  maxInputTokens: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100000000))
  ),
  maxOutputTokens: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100000000))
  ),
  hardLimit: Schema.Boolean
})

export type AgentPolicy = (typeof AgentPolicy)['Type']

export const AgentProvenance = Schema.Struct({
  source: Schema.Union([
    Schema.Literal('kitman'),
    Schema.Literal('workspace'),
    Schema.Literal('team'),
    Schema.Literal('git'),
    Schema.Literal('package'),
    Schema.Literal('import')
  ]),
  sourceRef: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(240))),
  sourceCommitSha: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  contentSha256: Sha256,
  reviewedBy: Schema.optionalKey(Schema.Array(RunActorRef).check(Schema.isMaxLength(20)))
})

export type AgentProvenance = (typeof AgentProvenance)['Type']

export const Agent = Schema.Struct({
  contractVersion: RunContractVersion,
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  slug: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(160),
    Schema.isPattern(new RegExp('^[a-z0-9]+(?:-[a-z0-9]+)*$', 'u'))
  ),
  currentVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  status: Schema.Union([
    Schema.Literal('draft'),
    Schema.Literal('published'),
    Schema.Literal('deprecated'),
    Schema.Literal('disabled'),
    Schema.Literal('archived')
  ]),
  createdBy: RunActorRef,
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export type Agent = (typeof Agent)['Type']

const RunMessageTypes = [
  'progress',
  'question',
  'answer',
  'context_request',
  'context_response',
  'finding',
  'partial_result',
  'handoff',
  'instruction',
  'notice'
] as const

const RunMessageType = Schema.Literals(RunMessageTypes)

type RunMessageType = (typeof RunMessageTypes)[number]

const MessageEvidenceRefs = Schema.Array(RunResourceRef).check(Schema.isMaxLength(100))

const MessageProgressPayload = Schema.Struct({
  type: Schema.Literal('progress'),
  summary: BoundedText,
  phase: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  percent: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100))),
  evidenceRefs: Schema.optionalKey(MessageEvidenceRefs)
})

const MessageQuestionPayload = Schema.Struct({
  type: Schema.Literal('question'),
  questionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  prompt: BoundedText,
  answerSchema: RunSchemaRef,
  urgency: Schema.Union([Schema.Literal('normal'), Schema.Literal('blocking')]),
  waitId: Id
})

const MessageAnswerPayload = Schema.Struct({
  type: Schema.Literal('answer'),
  questionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  answer: SafeJson,
  answerSchema: RunSchemaRef,
  waitId: Id
})

const MessageContextRequestPayload = Schema.Struct({
  type: Schema.Literal('context_request'),
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  refs: Schema.Array(RunResourceRef).check(Schema.isMaxLength(100)),
  reason: BoundedText
})

const MessageContextResponsePayload = Schema.Struct({
  type: Schema.Literal('context_response'),
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160)),
  refs: Schema.Array(RunResourceRef).check(Schema.isMaxLength(100)),
  summaries: Schema.Array(SafeJson).check(Schema.isMaxLength(100))
})

const MessageFindingPayload = Schema.Struct({
  type: Schema.Literal('finding'),
  severity: Schema.Union([
    Schema.Literal('info'),
    Schema.Literal('low'),
    Schema.Literal('medium'),
    Schema.Literal('high'),
    Schema.Literal('critical')
  ]),
  category: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  summary: BoundedText,
  evidenceRefs: MessageEvidenceRefs
})

const MessagePartialResultPayload = Schema.Struct({
  type: Schema.Literal('partial_result'),
  outputSchema: RunSchemaRef,
  data: SafeJson,
  complete: Schema.Literal(false)
})

const MessageHandoffPayload = Schema.Struct({
  type: Schema.Literal('handoff'),
  summary: BoundedText,
  nextAction: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  evidenceRefs: Schema.optionalKey(MessageEvidenceRefs)
})

const MessageInstructionPayload = Schema.Struct({
  type: Schema.Literal('instruction'),
  instruction: BoundedText,
  authority: Schema.Union([Schema.Literal('normal'), Schema.Literal('operator')])
})

const MessageNoticePayload = Schema.Struct({
  type: Schema.Literal('notice'),
  code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  summary: BoundedText
})

export const RunMessagePayload = Schema.Union([
  MessageProgressPayload,
  MessageQuestionPayload,
  MessageAnswerPayload,
  MessageContextRequestPayload,
  MessageContextResponsePayload,
  MessageFindingPayload,
  MessagePartialResultPayload,
  MessageHandoffPayload,
  MessageInstructionPayload,
  MessageNoticePayload
])

export type RunMessagePayload = (typeof RunMessagePayload)['Type']

export const RunMessage = Schema.Struct({
  contractVersion: RunContractVersion,
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  rootRunId: Id,
  sender: Schema.Union([
    Schema.Struct({ kind: Schema.Union([Schema.Literal('run'), Schema.Literal('step_attempt')]), id: Id }),
    RunActorRef
  ]),
  recipient: Schema.Struct({ kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)), id: Id }),
  type: RunMessageType,
  streamKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  correlationId: Schema.optionalKey(Id),
  causationId: Schema.optionalKey(Id),
  replyToMessageId: Schema.optionalKey(Id),
  payloadSchema: Schema.optionalKey(RunSchemaRef),
  payload: RunMessagePayload,
  delivery: Schema.Union([
    Schema.Literal('created'),
    Schema.Literal('queued'),
    Schema.Literal('delivered'),
    Schema.Literal('acknowledged'),
    Schema.Literal('expired'),
    Schema.Literal('failed')
  ]),
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  expiresAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  acknowledgedAt: Schema.optionalKey(Timestamp)
})

export type RunMessage = (typeof RunMessage)['Type']

export const RunResult = Schema.Struct({
  contractVersion: RunContractVersion,
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  runId: Id,
  rootRunId: Id,
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  outcome: Schema.Union([
    Schema.Literal('succeeded'),
    Schema.Literal('failed'),
    Schema.Literal('canceled'),
    Schema.Literal('blocked'),
    Schema.Literal('expired')
  ]),
  output: Schema.optionalKey(Schema.Struct({ schema: RunSchemaRef, data: SafeJson, digest: Sha256 })),
  failure: Schema.optionalKey(
    Schema.Struct({
      code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
      category: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
      summary: BoundedText,
      retryable: Schema.Boolean,
      details: Schema.optionalKey(SafeJson)
    })
  ),
  evidenceRefs: Schema.Array(Schema.Union([RunResourceRef, EvidenceRef])).check(Schema.isMaxLength(100)),
  childSummary: Schema.Struct({
    awaited: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    detached: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    succeeded: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    failed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    canceled: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
  }),
  usage: Schema.optionalKey(Schema.Record(SafeKey, SafeJson).check(Schema.isMaxProperties(20))),
  producedBy: Schema.Struct({
    workUnitId: Schema.optionalKey(Id),
    leaseId: Schema.optionalKey(Id),
    fencingTokenDigest: Schema.optionalKey(Sha256)
  }),
  createdAt: Timestamp,
  finalizedAt: Timestamp
})

export type RunResult = (typeof RunResult)['Type']

export const RunEvent = Schema.Struct({
  contractVersion: RunContractVersion,
  id: Id,
  eventVersion: Schema.Literal(1),
  streamId: Id,
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  subject: RunResourceRef,
  rootRunId: Id,
  type: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)),
  actor: Schema.optionalKey(RunActorRef),
  correlationId: Schema.optionalKey(Id),
  causationId: Schema.optionalKey(Id),
  occurredAt: Timestamp,
  data: Schema.Struct({ type: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100)), value: SafeJson })
})

export type RunEvent = (typeof RunEvent)['Type']

const WaitKinds = [
  'timer',
  'message',
  'child_run',
  'external_event',
  'human_approval',
  'provider_check',
  'provider_quota',
  'resource'
] as const

const WaitKind = Schema.Literals(WaitKinds)

type WaitKind = (typeof WaitKinds)[number]

export const Wait = Schema.Struct({
  contractVersion: RunContractVersion,
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  runId: Id,
  rootRunId: Id,
  stepKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(160))),
  kind: WaitKind,
  state: Schema.Union([
    Schema.Literal('open'),
    Schema.Literal('resolved'),
    Schema.Literal('expired'),
    Schema.Literal('canceled')
  ]),
  correlation: Schema.Record(SafeKey, SafeJson).check(Schema.isMaxProperties(20)),
  expectedSchema: Schema.optionalKey(RunSchemaRef),
  timeout: Schema.Struct({
    dueAt: Schema.optionalKey(Timestamp),
    onTimeout: Schema.Union([
      Schema.Literal('fail'),
      Schema.Literal('block'),
      Schema.Literal('cancel'),
      Schema.Literal('default'),
      Schema.Literal('escalate')
    ]),
    defaultValue: Schema.optionalKey(SafeJson)
  }),
  responderScope: Schema.optionalKey(RunResourceRef),
  resolution: Schema.optionalKey(
    Schema.Struct({
      kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
      data: Schema.optionalKey(SafeJson),
      digest: Sha256,
      actor: Schema.optionalKey(RunActorRef)
    })
  ),
  createdAt: Timestamp,
  resolvedAt: Schema.optionalKey(Timestamp)
})

export type Wait = (typeof Wait)['Type']

const ControlCommandKinds = [
  'pause',
  'resume',
  'extend_budget',
  'cancel',
  'retry',
  'rerun_latest',
  'takeover',
  'release_takeover',
  'answer_wait',
  'approve_wait',
  'reject_wait',
  'refresh_context',
  'repair_readiness',
  'sync_agent_environment',
  'escalate_sandbox',
  'rotate_secret_ref',
  'rerun_verification',
  'create_follow_up',
  'drain_replica',
  'discard_cache',
  'request_status',
  'request_handoff'
] as const

const ControlCommandKind = Schema.Literals(ControlCommandKinds)

type ControlCommandKind = (typeof ControlCommandKinds)[number]

export const ControlCommand = Schema.Struct({
  contractVersion: RunContractVersion,
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  target: RunResourceRef,
  kind: ControlCommandKind,
  payload: Schema.Struct({ kind: ControlCommandKind, data: SafeJson }),
  requestedBy: RunActorRef,
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  expectedResourceVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  status: Schema.Union([
    Schema.Literal('accepted'),
    Schema.Literal('queued'),
    Schema.Literal('applied'),
    Schema.Literal('rejected'),
    Schema.Literal('expired'),
    Schema.Literal('superseded')
  ]),
  rejection: Schema.optionalKey(
    Schema.Struct({ code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)), summary: BoundedText })
  ),
  createdAt: Timestamp,
  appliedAt: Schema.optionalKey(Timestamp)
})

export type ControlCommand = (typeof ControlCommand)['Type']

export const ControlCommandList = Schema.Struct({ items: Schema.Array(ControlCommand).check(Schema.isMaxLength(50)) })

export type ControlCommandList = (typeof ControlCommandList)['Type']

export const RunCommandCenterSnapshot = Schema.Struct({
  source: Schema.Literal('http_snapshot'),
  collection: Schema.Literal('run_command_center'),
  scope: Schema.Struct({
    kind: Schema.Literal('run'),
    workspaceId: Id,
    teamId: Schema.optionalKey(Id),
    runId: Id
  }),
  capturedAt: Timestamp,
  consistency: Schema.Literal('lower_bound'),
  lowerBound: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  isComplete: Schema.Literal(true)
})

export type RunCommandCenterSnapshot = (typeof RunCommandCenterSnapshot)['Type']

type HumanApprovalActor = Extract<RunActorRef, { actorType: 'human' }>

export function isHumanApprovalActor(actor: RunActorRef): actor is HumanApprovalActor {
  return actor.actorType === 'human'
}

export function assertHumanOnlyWaitApproval(wait: Pick<Wait, 'kind'>, actor: RunActorRef): void {
  if (wait.kind === 'human_approval' && !isHumanApprovalActor(actor)) {
    throw new Error('HUMAN_APPROVAL_REQUIRED')
  }
}

const forbiddenKey =
  /secret|password|cookie|authorization|private[_-]?key|api[_-]?key|(?:^|[_-])token(?:$|[_-])|(?:api|access|refresh|bearer)token/i

function findForbiddenRunDataPath<ValueType>(value: ValueType, path = 'value'): string | undefined {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findForbiddenRunDataPath(item, `${path}[${index}]`)

      if (found) return found
    }

    return undefined
  }

  if (value === null || !RuntimeType.isObject(value)) return undefined

  for (const [key, child] of Object.entries(value)) {
    if (forbiddenKey.test(key)) return `${path}.${key}`
    const found = findForbiddenRunDataPath(child, `${path}.${key}`)

    if (found) return found
  }

  return undefined
}

export function assertBoundedRunData<ValueType>(value: ValueType): void {
  const durableFinding = scanDurableSurface(value).findings[0]

  if (durableFinding) throw new Error(`SAFE_DATA_REJECTED:${durableFinding.path}`)
  const forbiddenPath = findForbiddenRunDataPath(value)

  if (forbiddenPath) throw new Error(`SAFE_DATA_REJECTED:${forbiddenPath}`)

  const visit = <CurrentType>(current: CurrentType, depth: number): void => {
    if (depth > 8) throw new Error('SAFE_DATA_REJECTED:maximum depth exceeded')

    if (RuntimeType.isString(current) && current.length > 4000) throw new Error('SAFE_DATA_REJECTED:string too long')

    if (RuntimeType.isNumber(current) && !Number.isFinite(current))
      throw new Error('SAFE_DATA_REJECTED:non-finite number')

    if (Array.isArray(current)) {
      if (current.length > 200) throw new Error('SAFE_DATA_REJECTED:array too large')
      current.forEach(item => visit(item, depth + 1))
    } else if (current !== null && RuntimeType.isObject(current)) {
      const entries = Object.entries(current)

      if (entries.length > 200) throw new Error('SAFE_DATA_REJECTED:object too large')
      entries.forEach(([key, child]) => {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype')
          throw new Error('SAFE_DATA_REJECTED:unsafe key')
        visit(child, depth + 1)
      })
    }
  }

  visit(value, 0)
}

/** Outcome of cancelling a Run's open wait through the public API. */
export type RunWaitCancellationResult =
  | {
      readonly status: 'completed'
      readonly runId: string
      readonly waitId: string
      readonly outcome: 'cancelled' | 'timeout'
    }
  | {
      readonly status: 'duplicate'
      readonly runId: string
      readonly waitId: string
      readonly outcome: 'cancelled' | 'timeout'
    }
  | {
      readonly status: 'ignored'
      readonly runId: string
      readonly reason: 'no_open_wait' | 'cancellation_not_configured' | 'wait_closed'
    }
