import * as Schema from 'effect/Schema'
import { Id } from './common'

/** The stable product name used by API, CLI, and web recovery surfaces. */
const FixFlowProductName = 'Fix Flow' as const

const FixFlowContractVersion = 'fix-flow.v1' as const

const FixFlowOutcomes = ['retry', 'repair_task', 'blocked', 'terminal_failure'] as const

export const FixFlowFailureCategories = [
  'harness_error',
  'sandbox_error',
  'verification_failed',
  'review_failed',
  'delivery_failed',
  'missing_context',
  'context_stale',
  'rate_limited',
  'canceled',
  'missing_skill',
  'stale_lease',
  'missing_secret',
  'materialization_failed',
  'runner_unavailable',
  'sandbox_unsupported',
  'readiness_blocked',
  'unknown'
] as const

export const FixFlowRecoveryActions = [
  'retry',
  'repair_readiness',
  'refresh_context',
  'sync_agent_environment',
  'escalate_sandbox',
  'pause',
  'resume',
  'cancel',
  'takeover',
  'rotate_secret_ref',
  'rerun_verification',
  'create_follow_up',
  'drain_replica',
  'discard_cache'
] as const

const FixFlowTargetKinds = ['loop_step', 'step_attempt', 'run', 'task', 'runner_replica'] as const

const FixFlowForbiddenContentPattern =
  '[A-Za-z][A-Za-z0-9+.-]*://\\S+|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|\\b[Bb][Ee][Aa][Rr][Ee][Rr]\\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+|[Rr]aw[_ ]?(?:[Ll]og|[Tt]erminal[_ ]?[Ll]og)|[Tt]erminal[_ ]?[Oo]utput|[Ss]tdout|[Ss]tderr|[Tt]ranscript|[Ss]ource[_ ]?[Cc]ode|[Ff]ile[_ ]?[Cc]ontent'

const FixFlowSafeText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4000),
  Schema.isPattern(new RegExp(`^(?!.*(?:${FixFlowForbiddenContentPattern})).*$`, 'u'))
)

const FixFlowSafeRefKind = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(80),
  Schema.isPattern(new RegExp('^[a-z][a-z0-9_-]*$', 'u'))
)

const FixFlowSafeMetadataKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(
    new RegExp(
      '^(?!.*(?:raw[_-]?log|terminal[_-]?output|stdout|stderr|transcript|source[_-]?code|file[_-]?content|secret|password|token|authorization|cookie|credential|url|uri|dsn|connection[_-]?string))[A-Za-z_][A-Za-z0-9_.-]*$',
      'u'
    )
  )
)

const FixFlowFailureOutcome = Schema.Literals(FixFlowOutcomes)

const FixFlowFailureCategory = Schema.Literals(FixFlowFailureCategories)

export const FixFlowRecoveryAction = Schema.Literals(FixFlowRecoveryActions)

const FixFlowTargetKind = Schema.Literals(FixFlowTargetKinds)

const FixFlowSafeRef = Schema.Struct({
  kind: FixFlowSafeRefKind,
  id: Schema.optionalKey(Id),
  title: Schema.optionalKey(FixFlowSafeText)
})

const FixFlowRepairTaskSeed = Schema.Struct({
  title: FixFlowSafeText,
  reason: FixFlowSafeText,
  blocksCurrentTask: Schema.Boolean,
  suggestedStatus: Schema.optionalKey(
    Schema.Union([Schema.Literal('ready'), Schema.Literal('blocked'), Schema.Literal('backlog')])
  )
})

type FixFlowSafeMetadataValue =
  | string
  | boolean
  | number
  | null
  | readonly FixFlowSafeMetadataValue[]
  | { readonly [key: string]: FixFlowSafeMetadataValue }

const FixFlowSafeMetadataValue: Schema.Codec<FixFlowSafeMetadataValue> = Schema.Union([
  Schema.String.check(
    Schema.isMaxLength(4000),
    Schema.isPattern(
      new RegExp(
        `^(?!.*(?:${FixFlowForbiddenContentPattern}|secret|password|token|authorization|cookie|credential)).*$`,
        'u'
      )
    )
  ),
  Schema.Boolean,
  Schema.Finite,
  Schema.Null,
  Schema.Array(Schema.suspend(() => FixFlowSafeMetadataValue)).check(Schema.isMaxLength(200)),
  Schema.Record(
    FixFlowSafeMetadataKey,
    Schema.suspend(() => FixFlowSafeMetadataValue)
  ).check(Schema.isMaxProperties(200))
]).annotate({ identifier: 'FixFlowSafeMetadataValue' })

const FixFlowSafeMetadata = Schema.Record(FixFlowSafeMetadataKey, FixFlowSafeMetadataValue).check(
  Schema.isMaxProperties(40)
)

export const FixFlowFailure = Schema.Struct({
  outcome: FixFlowFailureOutcome,
  category: FixFlowFailureCategory,
  summary: FixFlowSafeText,
  retryAfterSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(86400))
  ),
  repairTask: Schema.optionalKey(FixFlowRepairTaskSeed),
  evidenceRefs: Schema.optionalKey(Schema.Array(FixFlowSafeRef).check(Schema.isMaxLength(40))),
  metadata: Schema.optionalKey(FixFlowSafeMetadata)
})

const FixFlowTarget = Schema.Struct({
  kind: FixFlowTargetKind,
  id: Id
})

const FixFlowCanonicalIds = Schema.Struct({
  workUnitId: Schema.optionalKey(Id),
  stepAttemptId: Schema.optionalKey(Id),
  runId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id),
  runnerReplicaId: Schema.optionalKey(Id),
  stepKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)))
})

const FixFlowOperatorAction = Schema.Struct({
  kind: FixFlowRecoveryAction,
  label: FixFlowSafeText,
  reason: FixFlowSafeText,
  requiresApproval: Schema.Boolean
})

export const FixFlowRecoveryRequest = Schema.Struct({
  action: Schema.optionalKey(FixFlowRecoveryAction),
  stepKey: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  expectedResourceVersion: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export const FixFlowRecoveryPlan = Schema.Struct({
  contractVersion: Schema.Literal(FixFlowContractVersion),
  productName: Schema.Literal(FixFlowProductName),
  target: FixFlowTarget,
  canonicalIds: FixFlowCanonicalIds,
  failure: FixFlowFailure,
  recommendedAction: FixFlowOperatorAction,
  evidenceRefs: Schema.Array(FixFlowSafeRef).check(Schema.isMaxLength(40))
})

export const FixFlowRecoveryResult = Schema.Struct({
  contractVersion: Schema.Literal(FixFlowContractVersion),
  productName: Schema.Literal(FixFlowProductName),
  status: Schema.Union([Schema.Literal('applied'), Schema.Literal('queued'), Schema.Literal('already_applied')]),
  action: FixFlowOperatorAction,
  summary: FixFlowSafeText,
  changedRefs: Schema.Array(FixFlowSafeRef).check(Schema.isMaxLength(40)),
  evidenceRefs: Schema.Array(FixFlowSafeRef).check(Schema.isMaxLength(40)),
  plan: Schema.optionalKey(FixFlowRecoveryPlan)
})

type FixFlowFailureCategory = (typeof FixFlowFailureCategory)['Type']

export type FixFlowRecoveryAction = (typeof FixFlowRecoveryAction)['Type']

type FixFlowSafeRef = (typeof FixFlowSafeRef)['Type']

type FixFlowRepairTaskSeed = (typeof FixFlowRepairTaskSeed)['Type']

type FixFlowSafeMetadata = (typeof FixFlowSafeMetadata)['Type']

export type FixFlowFailure = (typeof FixFlowFailure)['Type']

type FixFlowTarget = (typeof FixFlowTarget)['Type']

type FixFlowCanonicalIds = (typeof FixFlowCanonicalIds)['Type']

type FixFlowOperatorAction = (typeof FixFlowOperatorAction)['Type']

export type FixFlowRecoveryPlan = (typeof FixFlowRecoveryPlan)['Type']

export type FixFlowRecoveryRequest = (typeof FixFlowRecoveryRequest)['Type']

export type FixFlowRecoveryResult = (typeof FixFlowRecoveryResult)['Type']
