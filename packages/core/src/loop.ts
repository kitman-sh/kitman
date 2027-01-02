import { ReleaseScope, ResolvedReleaseTrigger } from './release-trigger'
import { EpicDelivery, ResolvedDeliveryTarget } from './delivery-target'
import { BaseBranchLayer } from './target-branch'
import { RunCheckStall } from './check-stall'
import { HarnessWayIn, RunnerExecutionBackend, RunSandbox } from './execution-backend'
import { InputSource } from './input-defaults'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import * as Struct from 'effect/Struct'
import * as RuntimeType from './runtime-type'
import { Id, Timestamp } from './common'
import { AgentSandboxNetwork } from './agent-sandbox-policy'
import { ContextPackRetrievalRefKind } from './context-pack'
import { NativeExtensionRef } from './extension'
import { AgentModelSelector, AgentReference, RunActorRef, RunResourceRef } from './run'
import { ProposalApprovalPolicy } from './proposal'
import { LoopReferenceSchema } from './loop-version'
import { AgentCapabilities, AgentEfforts, LoopLayers } from './loop-layers'
import { BlockedPolicies, PolicyValue } from './policy'
import { ShownRunEvent } from './run-event'
import { WaitingOn } from './waiting-on'
import { ClaimRanks } from './run-queue'
import { AttemptTokens, TokenTotal, TokenUsage } from './tokens'
import { durableSurfaceRefusal, redactCredentialText, scanDurableSurface } from './redaction'
import { storableText } from './json'
import { needsDecisionReason } from './needs-decision'
import { RunOutline } from './run-outline'
import { DisplayStep, RunStepsSource } from './display-step'
import { EnvironmentFailure, SkippedRerun } from './test-report'
import { AnswerSchemaJson } from './question-answer'
import { ConversationGrant } from './conversation'
import { DecisionBody, DraftedAnswer, DraftedOption, PmQuestionKinds } from './decision-question'
import { PmAnswerKind, PmLevel, Precedent, QuestionOverturns } from './decision'
import { RunProjectedStatus, RunsAhead, UnseenWork } from './projected-status'
import { RunDisplayStates, type RunDisplayState } from './run-display-state'
import { DeployFilesQuestion } from './deploy-review'
import { NetworkHostProposal, NetworkHostQuestion } from './network-host'

const LoopStatuses = ['draft', 'active', 'disabled', 'archived'] as const

export const LoopStepImplementationKinds = [
  'built_in_action',
  'agent',
  'wait_for_event',
  'human_approval',
  'runner_sandbox',
  'package_ref',
  'repeat_until',
  'call_loop'
] as const

export const RunStatuses = ['pending', 'running', 'blocked', 'completed', 'failed', 'canceled', 'expired'] as const

const RunStepStatuses = [
  'pending',
  'running',
  'waiting',
  'blocked',
  'completed',
  'failed',
  'skipped',
  'canceled'
] as const

export const StepAttemptStatuses = [
  'pending',
  'running',
  'waiting',
  'blocked',
  'completed',
  'failed',
  'canceled'
] as const

export const QuestionClosedReasons = ['run_ended', 'run_replaced', 'withdrawn'] as const

export const QuestionClosedReason = Schema.Literals(QuestionClosedReasons)

export const QuestionStatuses = [
  'open',
  'answered',
  'resume_requested',
  'resumed',
  'resume_failed',
  'expired',
  'no_longer_needed'
] as const

export const LoopGuardSources = [
  'trigger_event',
  'task',
  'team',
  'proposal',
  'decision',
  'step_attempt',
  'change_request',
  'context_feedback',
  'run',
  'team_policy'
] as const

export const LoopSourceModes = ['direct', 'git_backed'] as const

const LoopGuardOperators = ['equals', 'not_equals', 'in', 'not_in', 'exists', 'not_exists'] as const

const LoopCapabilityScopeKinds = [
  'workspace',
  'team',
  'task',
  'change_request',
  'step_attempt',
  'run',
  'repo_binding',
  'provider_host'
] as const

const LoopRetryBackoffKinds = ['none', 'fixed', 'exponential'] as const

const LoopRequiredRunStepStatuses = [
  'pending',
  'running',
  'waiting',
  'blocked',
  'completed',
  'failed',
  'canceled'
] as const

const LoopSafeRefKinds = [
  'task',
  'kit',
  'memory',
  'decision',
  'knowledge_record',
  'context_pack',
  'step_attempt',
  'change_request',
  'change_request_review',
  'provider_action',
  'thread_entry',
  'run',
  'artifact'
] as const

const LoopBaseCapabilityKinds = [
  'read_task',
  'read_repo_binding',
  'read_agent_environment',
  'read_kit',
  'update_task_status',
  'read_change_request',
  'read_change_request_review',
  'read_task_link',
  'refresh_change_request_metadata',
  'record_change_request_review',
  'record_session_update',
  'create_task_link',
  'create_task_dependency',
  'create_task_asset',
  'create_follow_up_task',
  'execute_agent',
  'read_step_attempt',
  'record_task_thread_entry',
  'write_provider_repository',
  'write_provider_change_request',
  'publish_provider_check',
  'write_provider_comment',
  'request_provider_changes',
  'approve_provider_change_request',
  'merge_provider_change_request',
  'wait_for_event',
  'request_human_approval',
  'execute_package_ref'
] as const

export const LoopCapabilityKinds = [
  ...LoopBaseCapabilityKinds,
  'read_context_feedback',
  'read_session_update',
  'read_repo_binding',
  'read_agent_environment',
  'read_kit',
  'read_memory',
  'read_decision',
  'create_task_dependency',
  'propose_memory',
  'propose_kit',
  'propose_decision',
  'propose_agent_environment_policy',
  'propose_team_context',
  'propose_context_relevance',
  'execute_runner_sandbox'
] as const

export const LoopStatus = Schema.Literals(LoopStatuses)

export const LoopTriggerEvent = Schema.String.check(
  Schema.isMinLength(3),
  Schema.isMaxLength(160),
  Schema.isPattern(new RegExp('^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)+$', 'u'))
)

export const LoopStepImplementationKind = Schema.Literals(LoopStepImplementationKinds)

export const RunStatus = Schema.Literals(RunStatuses)

const RunStepStatus = Schema.Literals(RunStepStatuses)

export const StepAttemptStatus = Schema.Literals(StepAttemptStatuses)

export const QuestionStatus = Schema.Literals(QuestionStatuses)

const LoopGuardSource = Schema.Literals(LoopGuardSources)

export const LoopSourceMode = Schema.Literals(LoopSourceModes)

export const LoopCapabilityKind = Schema.Literals(LoopCapabilityKinds)

const LoopGuardOperator = Schema.Literals(LoopGuardOperators)

const LoopCapabilityScopeKind = Schema.Literals(LoopCapabilityScopeKinds)

const LoopRetryBackoffKind = Schema.Literals(LoopRetryBackoffKinds)

const LoopRequiredRunStepStatus = Schema.Literals(LoopRequiredRunStepStatuses)

const LoopSafeRefKind = Schema.Literals(LoopSafeRefKinds)

const LoopSha256 = Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{64}$', 'u')))

const LoopGitCommitSha = Schema.String.check(Schema.isPattern(new RegExp('^[a-fA-F0-9]{40}$|^[a-fA-F0-9]{64}$', 'u')))

const LoopCredentialContentPattern =
  '(?:^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+|\\b[Bb][Ee][Aa][Rr][Ee][Rr]\\s+[A-Za-z0-9._~+/=-]+|eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+'

const LoopReferenceForbiddenContentPattern = `${LoopCredentialContentPattern}|[dD][iI][fF][fF]\\s+--git|[rR][aA][wW]\\s+(?:[tT][eE][rR][mM][iI][nN][aA][lL]\\s+)?[lL][oO][gG]s?|[tT][eE][rR][mM][iI][nN][aA][lL]\\s+[oO][uU][tT][pP][uU][tT]|[rR][aA][wW]\\s+[tT][rR][aA][nN][sS][cC][rR][iI][pP][tT]s?|[sS][oO][uU][rR][cC][eE]\\s+[cC][oO][dD][eE]|[fF][iI][lL][eE]\\s+[cC][oO][nN][tT][eE][nN][tT]`

const LoopReferenceAndUrlForbiddenContentPattern = `${LoopReferenceForbiddenContentPattern}|[A-Za-z][A-Za-z0-9+.-]*://\\S+`

const LoopSafeReferencePattern = `^(?!.*(?:${LoopReferenceAndUrlForbiddenContentPattern})).*$`

const LoopScopeValueForbiddenContentPattern = LoopReferenceAndUrlForbiddenContentPattern

const LoopSafeScopeValuePattern = `^(?!.*(?:${LoopScopeValueForbiddenContentPattern})).*$`

const LoopSafeInternalReferencePattern = `^(?!.*(?:${LoopScopeValueForbiddenContentPattern})).*$`

const LoopForbiddenDataflowKeys = [
  'raw_code',
  'source_code',
  'raw_source',
  'source_snapshot',
  'source_archive',
  'file_content',
  'raw_diff',
  'diff',
  'patch',
  'raw_patch',
  'raw_log',
  'raw_logs',
  'terminal_log',
  'raw_terminal_log',
  'stdout',
  'stderr',
  'raw_stdout',
  'raw_stderr',
  'transcript',
  'raw_transcript',
  'raw_provider_payload',
  'provider_payload',
  'provider_webhook_payload',
  'raw_webhook',
  'provider_comment_body',
  'comment_body',
  'raw_comment',
  'raw_comments',
  'token',
  'access_token',
  'refresh_token',
  'password',
  'private_key',
  'secret',
  'secret_value',
  'client_secret',
  'api_key',
  'credential',
  'credentials',
  'credential_value',
  'resolved_value',
  'authorization',
  'cookie',
  'durable_asset_url',
  'asset_url',
  'download_url',
  'upload_url',
  'presigned_url',
  'signed_url',
  'database_url',
  'connection_string',
  'postgres_url',
  'redis_url',
  'dsn'
]

const LoopForbiddenDataflowKeyPattern = LoopForbiddenDataflowKeys.map(loopForbiddenKeyPattern).join('|')

const LoopForbiddenDataflowKeyRegExp = new RegExp(LoopForbiddenDataflowKeyPattern)

const LoopForbiddenContentRegExp = new RegExp(LoopReferenceAndUrlForbiddenContentPattern)

const LoopSafeReferenceString = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(new RegExp(LoopSafeReferencePattern, 'u'))
)

const LoopSafeInternalReferenceString = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(new RegExp(LoopSafeInternalReferencePattern, 'u'))
)

/** The most a LoopSafeText, and so a Question's answer, holds. */
export const loopSafeTextMaxLength = 4000

/** Prose: any shape of text, with no credential in it, whether alone or as a URL's userinfo or query. */
export const LoopSafeText = Schema.String.check(
  Schema.isMaxLength(loopSafeTextMaxLength),
  Schema.isPattern(
    new RegExp(
      `^(?![\\s\\S]*(?:${LoopCredentialContentPattern}|[A-Za-z][A-Za-z0-9+.-]*://(?:[^\\s/?#]*@|[^\\s?#]*\\?)))[\\s\\S]*$`,
      'u'
    )
  )
)

/**
 * Why a Question's option, description or answer cannot be kept under the same rule as an Output, naming the offending
 * part and rule without echoing its value; undefined when clean.
 */
export const questionTextProblem = (value: string, path = 'answer'): string | undefined =>
  durableSurfaceRefusal(value, path, { maxTextLength: loopSafeTextMaxLength })

/**
 * Why a Question's options cannot be asked under the same rule as an Output, naming the offending option (and
 * description, if any) without echoing its value; undefined when clean.
 */
export const questionOptionsProblem = (
  options: readonly (string | { readonly value: string; readonly description?: string })[]
): string | undefined => {
  const findings = options.flatMap((option, index) => {
    if (RuntimeType.isString(option)) {
      const problem = questionTextProblem(option, `options[${index}]`)

      return problem === undefined ? [] : [problem]
    }

    const valueProblem = questionTextProblem(option.value, `options[${index}].value`)

    const descriptionProblem =
      option.description === undefined
        ? undefined
        : questionTextProblem(option.description, `options[${index}].description`)

    return [valueProblem, descriptionProblem].filter(problem => problem !== undefined)
  })

  return findings.length === 0 ? undefined : findings.slice(0, 5).join('; ')
}

/** Whether a Question's answer or default passes the same credential and URL rule as an Output. */
export const isQuestionSafeText = (value: string): boolean =>
  value.length <= loopSafeTextMaxLength &&
  scanDurableSurface(value, 'answer', { maxTextLength: loopSafeTextMaxLength }).clean

/** Prose for a Question's answer, held to the same rule as an Output and options. */
const QuestionAnswerText = Schema.String.check(
  Schema.isMaxLength(loopSafeTextMaxLength),
  Schema.makeFilter<string>(value => questionTextProblem(value, 'answer') ?? true, {
    toJsonSchema: () => ({})
  })
)

/** A Question's recommendation as its default, when it can be stored as one: held to the same rule as an Output. */
export const recommendedDefault = (recommended: string | undefined) =>
  recommended !== undefined && isQuestionSafeText(recommended) ? recommended : undefined

/** Whether an answer can be stored and shown as a Question's answer is. */
export const isLoopSafeText = Schema.is(LoopSafeText)

/** A model as a Harness's session or a Runner names it: a bare identifier with no credential in it, else none. */
export const reportedModelName = (named: string) =>
  /^[A-Za-z0-9][\w.:/@+[\]-]{0,199}$/u.test(named) &&
  Schema.is(LoopSafeText)(named) &&
  redactCredentialText(named) === named
    ? named
    : undefined

const withheldFailureSummary = 'Kitman withheld this failure summary because it held a credential'

/** Applied on reads too: summaries stored before writes went through it hold unchecked text. */
export const safeFailureSummary = (summary: string) => {
  const redacted = storableText(redactCredentialText(summary).slice(0, 4000))

  return Schema.is(LoopSafeText)(redacted) ? redacted : withheldFailureSummary
}

/** A NeedsDecision failure reason that survives `safeFailureSummary`, so the decision it names can still be read. */
export const storableNeedsDecision = (decision: string) => {
  const reason = needsDecisionReason(storableText(redactCredentialText(decision))).slice(0, 4000)

  return Schema.is(LoopSafeText)(reason)
    ? reason
    : needsDecisionReason('the decision its Question asked; Kitman withheld its text because it held a credential')
}

const unansweredQuestionLead = "Nobody answers in full auto, and the agent's Question has no answer to take"

/** Why an agent Step ended on a Question in full auto that has neither a default nor a recommendation to take. */
export const unansweredQuestionReason = (prompt: string) => {
  const reason = `${unansweredQuestionLead}: ${prompt}`.slice(0, 4000)

  return Schema.is(LoopSafeText)(reason) ? reason : `${unansweredQuestionLead}; its text is on the Run`
}

/** Whether a Step failed because its agent asked a Question in full auto that nothing could answer. */
export const isUnansweredQuestion = (reason: string) => reason.startsWith(unansweredQuestionLead)

/** Prose an agent wrote for a person. Nothing refuses it when it is written, so refusing it here would leave its Run unreadable. */
const QuestionText = Schema.String

const LoopSafeOutputDataString = Schema.String.check(
  Schema.isMaxLength(4000),
  Schema.isPattern(new RegExp(LoopSafeInternalReferencePattern, 'u'))
)

const LoopSafePackageName = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isPattern(new RegExp(LoopSafeReferencePattern, 'u'))
)

const LoopSafeScopeValue = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(new RegExp(LoopSafeScopeValuePattern, 'u'))
)

const LoopSafeKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(
    new RegExp(
      `^(?!.*(?:${LoopForbiddenDataflowKeyPattern}))(?!.*(?:${LoopReferenceForbiddenContentPattern}))[A-Za-z0-9][A-Za-z0-9_-]*$`,
      'u'
    )
  )
)

const LoopDataflowKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(
    new RegExp(
      `^(?!.*(?:${LoopForbiddenDataflowKeyPattern}))(?!.*(?:${LoopReferenceForbiddenContentPattern}))[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*$`,
      'u'
    )
  )
)

const LoopDataPathSegment = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(120),
  Schema.isPattern(
    new RegExp(
      `^(?!.*(?:${LoopForbiddenDataflowKeyPattern}))(?!.*(?:${LoopReferenceForbiddenContentPattern}))[A-Za-z_][A-Za-z0-9_-]*$`,
      'u'
    )
  )
)

const LoopGitRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(240),
  Schema.isPattern(
    new RegExp(
      `^(?!.*(?:${LoopReferenceForbiddenContentPattern}))(?!@$)(?!.*\\.\\.)(?!.*@\\{)(?!.*//)(?!.*[\\s~^:?*\\[\\\\])(?!.*(?:^|/)\\.)(?!.*(?:^|/)\\.\\.?(?:/|$))(?!.*\\.lock(?:/|$))(?!.*/$)(?!.*\\.$)[A-Za-z0-9][A-Za-z0-9._/-]*$`,
      'u'
    )
  )
)

const LoopBundleRef = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(500),
  Schema.isPattern(
    new RegExp(
      `^(?!.*(?:${LoopReferenceAndUrlForbiddenContentPattern}))(?!/)(?!.*:)(?!.*\\\\)(?!.*//)(?!.*(?:^|/)\\.\\.?($|/))(?!.*\\s).+$`,
      'u'
    )
  )
)

const LoopSourcePath = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(500),
  Schema.isPattern(
    new RegExp(
      `^(?!.*(?:${LoopReferenceForbiddenContentPattern}))(?!/)(?!.*:)(?!.*\\\\)(?!.*//)(?!.*(?:^|/)\\.\\.?($|/))(?!.*\\s).+$`,
      'u'
    )
  )
)

function loopForbiddenKeyPattern(key: string): string {
  const words = key.split(/[_-]+/).filter(Boolean)
  const separated = words.map(word => loopCaseInsensitiveWordPattern(word)).join('[_-]+')

  const camel = words
    .map((word, index) =>
      index === 0 ? loopCaseInsensitiveWordPattern(word) : loopCaseInsensitiveWordPattern(word, true)
    )
    .join('')

  return `(?:(?:^|[_-])${separated}(?=$|[_-])|(?:^|[_-]|(?<=[a-z0-9])(?=[A-Z]))${camel}(?=$|[_-]|[A-Z]))`
}

function loopCaseInsensitiveWordPattern(word: string, uppercaseFirst = false): string {
  return Array.from(word)
    .map((char, index) => {
      const lower = char.toLowerCase()
      const upper = char.toUpperCase()

      if (uppercaseFirst && index === 0) return `[${upper}${lower}]`

      if (lower !== upper) return `[${lower}${upper}]`

      return char.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
    })
    .join('')
}

export const LoopDataSchemaRef = Schema.Struct({
  kind: Schema.Literal('typebox_ref'),
  name: LoopSafeReferenceString,
  version: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(LoopSafeReferencePattern, 'u'))
    )
  ),
  sha256: Schema.optionalKey(LoopSha256)
})

export type LoopStepOutputDataValue =
  | string
  | number
  | boolean
  | null
  | readonly LoopStepOutputDataValue[]
  | { readonly [key: string]: LoopStepOutputDataValue }

export const LoopStepOutputDataValue: Schema.Codec<LoopStepOutputDataValue> = Schema.Union([
  LoopSafeOutputDataString,
  Schema.Finite,
  Schema.Boolean,
  Schema.Null,
  Schema.Array(Schema.suspend(() => LoopStepOutputDataValue)).check(Schema.isMaxLength(200)),
  Schema.Record(
    LoopDataPathSegment,
    Schema.suspend(() => LoopStepOutputDataValue)
  ).check(Schema.isMaxProperties(200))
]).annotate({ identifier: 'LoopStepOutputDataValue' })

export const LoopSafeMetadata = Schema.Record(LoopDataPathSegment, LoopStepOutputDataValue)

const LoopGuardValue = Schema.Union([LoopSafeOutputDataString, Schema.Finite, Schema.Boolean])

export const LoopSafeRef = Schema.Struct({
  kind: LoopSafeRefKind,
  id: Schema.optionalKey(LoopSafeInternalReferenceString),
  externalId: Schema.optionalKey(LoopSafeInternalReferenceString),
  provider: Schema.optionalKey(LoopSafeInternalReferenceString),
  title: Schema.optionalKey(LoopSafeInternalReferenceString)
})

const LoopGuard = Schema.Struct({
  key: LoopSafeKey,
  source: LoopGuardSource,
  path: Schema.Array(LoopDataPathSegment).check(Schema.isMinLength(1)),
  operator: LoopGuardOperator,
  value: Schema.optionalKey(LoopGuardValue),
  values: Schema.optionalKey(Schema.Array(LoopGuardValue).check(Schema.isMinLength(1)))
})

export const LoopCapabilityScope = Schema.Struct({
  kind: LoopCapabilityScopeKind,
  id: Schema.optionalKey(Id),
  idRef: Schema.optionalKey(LoopSafeReferenceString),
  value: Schema.optionalKey(LoopSafeScopeValue)
})

export const LoopCapabilityGrant = Schema.Struct({
  capability: LoopCapabilityKind,
  scope: Schema.optionalKey(LoopCapabilityScope),
  reason: Schema.optionalKey(LoopSafeText)
})

export const LoopRequiredContextSlice = Schema.Struct({
  kind: ContextPackRetrievalRefKind,
  id: Schema.optionalKey(Id),
  idRef: Schema.optionalKey(LoopSafeReferenceString),
  reason: LoopSafeText,
  required: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true)))
})

export const LoopRetryPolicy = Schema.Struct({
  maxAttempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(20)),
  backoff: LoopRetryBackoffKind,
  delaySeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(86400))
  )
})

export const LoopTimeoutPolicy = Schema.Struct({
  timeoutSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(604800))
})

const LoopDirectSource = Schema.Struct({
  mode: Schema.Literal('direct'),
  registeredFrom: Schema.optionalKey(
    Schema.Union([Schema.Literal('api'), Schema.Literal('cli'), Schema.Literal('mcp'), Schema.Literal('import')])
  ),
  bundleRef: Schema.optionalKey(LoopBundleRef),
  bundleSha256: Schema.optionalKey(LoopSha256),
  metadata: Schema.optionalKey(LoopSafeMetadata)
})

const LoopGitBackedSource = Schema.Struct({
  mode: Schema.Literal('git_backed'),
  repoBindingId: Id,
  gitRef: LoopGitRef,
  commitSha: LoopGitCommitSha,
  definitionPath: Schema.optionalKey(LoopSourcePath),
  packagePath: Schema.optionalKey(LoopSourcePath),
  metadata: Schema.optionalKey(LoopSafeMetadata)
})

export const LoopSource = Schema.Union([LoopDirectSource, LoopGitBackedSource])

export const LoopStepPackageMetadata = Schema.Struct({
  packageName: LoopSafePackageName,
  version: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(LoopSafeReferencePattern, 'u'))
    )
  ),
  entrypoint: LoopSafeReferenceString,
  source: LoopSource,
  runtime: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(120),
      Schema.isPattern(new RegExp(LoopSafeReferencePattern, 'u'))
    )
  ),
  integritySha256: Schema.optionalKey(LoopSha256),
  metadata: Schema.optionalKey(LoopSafeMetadata)
})

const LoopStepInputBindingFields = {
  key: LoopDataflowKey,
  required: Schema.optionalKey(Schema.Boolean)
}

export const LoopStepInputBinding = Schema.Union([
  Schema.Struct({
    ...LoopStepInputBindingFields,
    source: Schema.Literal('trigger_event'),
    path: Schema.Array(LoopDataPathSegment).check(Schema.isMinLength(1))
  }),
  Schema.Struct({
    ...LoopStepInputBindingFields,
    source: Schema.Literal('subject'),
    path: Schema.Array(LoopDataPathSegment).check(Schema.isMinLength(1))
  }),
  Schema.Struct({
    ...LoopStepInputBindingFields,
    source: Schema.Literal('context'),
    path: Schema.Array(LoopDataPathSegment).check(Schema.isMinLength(1))
  }),
  Schema.Struct({
    ...LoopStepInputBindingFields,
    source: Schema.Literal('step_output'),
    stepKey: LoopSafeKey,
    outputKey: LoopDataflowKey,
    path: Schema.optionalKey(Schema.Array(LoopDataPathSegment).check(Schema.isMinLength(1)))
  }),
  Schema.Struct({
    ...LoopStepInputBindingFields,
    source: Schema.Literal('run'),
    path: Schema.Array(LoopDataPathSegment).check(Schema.isMinLength(1))
  }),
  Schema.Struct({
    ...LoopStepInputBindingFields,
    source: Schema.Literal('literal'),
    value: LoopStepOutputDataValue
  })
])

export const LoopStepOutputRef = Schema.Struct({
  key: LoopDataflowKey,
  schemaRef: Schema.optionalKey(LoopDataSchemaRef),
  path: Schema.optionalKey(Schema.Array(LoopDataPathSegment).check(Schema.isMinLength(1))),
  required: Schema.optionalKey(Schema.Boolean)
})

const LoopBuiltInActionStepImplementation = Schema.Struct({
  kind: Schema.Literal('built_in_action'),
  action: LoopSafeReferenceString,
  input: Schema.optionalKey(LoopSafeMetadata)
})

export const LoopAgentRuntimeComponentSelector = Schema.Struct({
  implementation: LoopSafeReferenceString,
  kind: Schema.Union([Schema.Literal('preferred'), Schema.Literal('required')])
})

export const LoopAgentStepImplementation = Schema.Struct({
  kind: Schema.Literal('agent'),
  taskIdRef: LoopSafeReferenceString,
  agentId: Id,
  agentRef: Schema.optionalKey(AgentReference),
  /**
   * Concrete backend requirement (legacy form). Omitted in the portable
   * form: the runner resolves the backend from its advertised capabilities
   * instead of a Herdr-specific identity.
   */
  runtimeKind: Schema.optionalKey(LoopSafeReferenceString),
  /** Optional harness preference; 'preferred' may fall back, 'required' is a hard constraint. */
  harness: Schema.optionalKey(LoopAgentRuntimeComponentSelector),
  /** Optional sandbox preference; 'preferred' may fall back, 'required' is a hard constraint. */
  sandbox: Schema.optionalKey(LoopAgentRuntimeComponentSelector),
  /** Ordered model candidates replacing the Agent defaults for this Step. */
  models: Schema.optionalKey(Schema.Array(AgentModelSelector).check(Schema.isMinLength(1), Schema.isMaxLength(20))),
  /**
   * Namespaced, versioned native extension overlays. Optional overlays are
   * skipped when unsupported (the portable base runs unchanged); required
   * overlays block scheduling when unavailable.
   */
  extensions: Schema.optionalKey(Schema.Array(NativeExtensionRef).check(Schema.isMaxLength(20)))
})

const LoopWaitForEventStepImplementation = Schema.Struct({
  kind: Schema.Literal('wait_for_event'),
  event: LoopTriggerEvent,
  anyOf: Schema.optionalKey(Schema.Array(LoopTriggerEvent).check(Schema.isMinLength(1))),
  correlationPath: Schema.Array(LoopDataPathSegment).check(Schema.isMinLength(1)),
  authPolicy: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.Union([Schema.Literal('trusted_source'), Schema.Literal('actor')]),
      capability: Schema.optionalKey(LoopSafeReferenceString)
    })
  ),
  cancellation: Schema.optionalKey(Schema.Union([Schema.Literal('cancel'), Schema.Literal('timeout')])),
  releaseRunner: Schema.optionalKey(Schema.Boolean)
})

const LoopHumanApprovalStepImplementation = Schema.Struct({
  kind: Schema.Literal('human_approval'),
  prompt: LoopSafeText,
  approvalPolicy: ProposalApprovalPolicy
})

const LoopRunnerSandboxStepImplementation = Schema.Struct({
  kind: Schema.Literal('runner_sandbox'),
  runnerSelector: LoopSafeMetadata,
  entrypoint: LoopSafeReferenceString,
  package: Schema.optionalKey(LoopStepPackageMetadata)
})

const LoopPackageRefStepImplementation = Schema.Struct({
  kind: Schema.Literal('package_ref'),
  package: LoopStepPackageMetadata
})

/** A child call is always awaited; detached execution is not part of Loop composition. */
const LoopCallStepImplementation = Schema.Struct({
  kind: Schema.Literal('call_loop'),
  loop: LoopReferenceSchema,
  mode: Schema.Literal('awaited')
})

export const LoopConcreteActionImplementation = Schema.Union([
  LoopBuiltInActionStepImplementation,
  LoopAgentStepImplementation,
  LoopWaitForEventStepImplementation,
  LoopHumanApprovalStepImplementation,
  LoopRunnerSandboxStepImplementation,
  LoopPackageRefStepImplementation
])

export const LoopRepeatUntilSafetyPolicy = Schema.Struct({
  maxIterations: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)),
  timeoutSeconds: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(604800))
  )
})

/** A structured repetition body is deliberately a leaf implementation: nested loops stay out of the graph. */
const LoopRepeatUntilStepImplementation = Schema.Struct({
  kind: Schema.Literal('repeat_until'),
  body: LoopConcreteActionImplementation,
  convergenceOutput: LoopDataflowKey,
  safetyPolicy: LoopRepeatUntilSafetyPolicy
})

export const LoopStepImplementation = Schema.Union([
  LoopConcreteActionImplementation,
  LoopRepeatUntilStepImplementation,
  LoopCallStepImplementation
])

export const LoopStep = Schema.Struct({
  key: LoopSafeKey,
  title: LoopSafeReferenceString,
  required: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
  dependsOn: Schema.Array(LoopSafeKey),
  requiredContext: Schema.Array(LoopRequiredContextSlice),
  guards: Schema.Array(LoopGuard),
  implementation: LoopStepImplementation,
  inputSchemaRef: LoopDataSchemaRef,
  outputSchemaRef: LoopDataSchemaRef,
  inputBindings: Schema.Array(LoopStepInputBinding),
  outputRefs: Schema.Array(LoopStepOutputRef),
  allowedCapabilities: Schema.Array(LoopCapabilityGrant),
  retryPolicy: LoopRetryPolicy,
  timeoutPolicy: LoopTimeoutPolicy,
  metadata: LoopSafeMetadata
})

export const LoopStepOutput = Schema.Struct({
  stepKey: LoopSafeKey,
  outputSchemaRef: LoopDataSchemaRef,
  summary: LoopSafeText,
  data: Schema.Record(LoopDataflowKey, LoopStepOutputDataValue).check(Schema.isMinProperties(1)),
  metadata: Schema.optionalKey(LoopSafeMetadata),
  refs: Schema.Array(LoopSafeRef)
})

const RunStepStateFields = {
  stepKey: Schema.String.check(Schema.isMinLength(1)),
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  attempts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  stepAttemptId: Schema.optionalKey(Id),
  startedAt: Schema.optionalKey(Timestamp),
  endedAt: Schema.optionalKey(Timestamp),
  output: Schema.optionalKey(LoopStepOutput),
  failureSummary: Schema.optionalKey(LoopSafeText),
  updatedAt: Timestamp
}

export const RunStepState = Schema.Union([
  Schema.Struct({
    ...RunStepStateFields,
    required: Schema.Literal(true),
    status: LoopRequiredRunStepStatus
  }),
  Schema.Struct({
    ...RunStepStateFields,
    required: Schema.Literal(false),
    status: RunStepStatus
  })
])

export const RunState = Schema.Struct({
  stepStates: Schema.Array(RunStepState),
  summary: Schema.optionalKey(LoopSafeText),
  resultMetadata: LoopSafeMetadata
})

const RunTrigger = Schema.Struct({
  event: LoopSafeReferenceString,
  eventId: Id,
  subject: Schema.optionalKey(RunResourceRef),
  occurredAt: Timestamp,
  metadata: LoopSafeMetadata
})

/** Work of the Run that waits for a Runner slot: its place in its Team's claim order, and what is ahead. */
export const RunQueuePlace = Schema.Struct({
  kind: Schema.Literal('queue'),
  name: Schema.String.check(Schema.isMinLength(1)),
  workUnitId: Id,
  rank: Schema.Literals(ClaimRanks),
  position: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  reason: Schema.String,
  ahead: Schema.optionalKey(Schema.Array(RunsAhead)),
  unseenWork: Schema.optionalKey(UnseenWork),
  /** When waiting first takes it ahead of a Run that is ahead of it now, as its Team ages queued work. */
  movesUpAt: Schema.optionalKey(Schema.String),
  /** When aging gives it a slot: once it is overdue and every Run overdue before it has had one at the release rate. */
  slotByAgingAt: Schema.optionalKey(Schema.String),
  /** Why no online Runner that reaches it can run it, such as a Runner on a kitman from before its kind. */
  unrunnable: Schema.optionalKey(Schema.String),
  /** When the Step's quota wait ends: none of its Agent's choices can be launched until then, on any Runner or on those online. */
  quotaUntil: Schema.optionalKey(Timestamp),
  /** Why every Runner that could run it takes no work while it drains for an update, and the Runs it waits for. */
  updating: Schema.optionalKey(Schema.String),
  /** Why every Runner that could run it paused claiming because its disk is low. */
  diskLow: Schema.optionalKey(Schema.String),
  /** Why every Runner that could run it holds it back under host pressure, naming the pressure. */
  hostPressure: Schema.optionalKey(Schema.String),
  /** That Runners claimed the check several times in a row and gave it back unfinished each time. */
  givenBack: Schema.optionalKey(Schema.String)
})

export type RunQueuePlace = (typeof RunQueuePlace)['Type']

/** Why a program Run is waiting, derived from its open deferreds. */
export const RunWaiting = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('question'), name: Schema.String.check(Schema.isMinLength(1)), questionId: Id }),
  Schema.Struct({
    kind: Schema.Literal('clock'),
    name: Schema.String.check(Schema.isMinLength(1)),
    firesAt: Timestamp,
    /** The branch the Run starts from, or one beneath it, that lacks its base's recent work, which the Run waits for. */
    behind: Schema.optionalKey(
      Schema.Struct({
        branch: Schema.String,
        base: Schema.String,
        /** The Run that syncs it. */
        runId: Schema.optionalKey(Id),
        /** Why it is not synced yet. */
        reason: Schema.optionalKey(Schema.String)
      })
    )
  }),
  Schema.Struct({
    kind: Schema.Literal('event'),
    name: Schema.String.check(Schema.isMinLength(1)),
    event: Schema.String.check(Schema.isMinLength(1)),
    timesOutAt: Timestamp,
    /** The ChangeRequest, and its head, the wait is on. */
    changeRequestId: Schema.optionalKey(Id),
    head: Schema.optionalKey(Schema.String)
  }),
  Schema.Struct({ kind: Schema.Literal('step'), name: Schema.String.check(Schema.isMinLength(1)), stepAttemptId: Id }),
  Schema.Struct({ kind: Schema.Literal('child'), name: Schema.String.check(Schema.isMinLength(1)), runId: Id }),
  Schema.Struct({
    kind: Schema.Literal('verification'),
    name: Schema.String.check(Schema.isMinLength(1)),
    verificationId: Id
  }),
  /** A `converse` Step waiting for the person who started the Run; `attached` while a session holds a live lease. */
  Schema.Struct({
    kind: Schema.Literal('conversation'),
    name: Schema.String.check(Schema.isMinLength(1)),
    attached: Schema.Boolean
  }),
  /**
   * A resource the Run waits its turn for, and the Run holding it, no holder for a Run of a private Team; or the person
   * holding it by hand, since when and why.
   */
  Schema.Struct({
    kind: Schema.Literal('claim'),
    name: Schema.String.check(Schema.isMinLength(1)),
    resource: Schema.String.check(Schema.isMinLength(1)),
    holder: Schema.optionalKey(Schema.Struct({ runId: Id, loopId: Schema.String })),
    heldBy: Schema.optionalKey(
      Schema.Struct({
        actorId: Schema.String,
        name: Schema.optionalKey(Schema.String),
        since: Schema.String,
        reason: Schema.String
      })
    )
  }),
  RunQueuePlace
])

/** A check a Runner ran at a tree for one of the Run's `verify` Steps. Evidence, unlike an Output's claims. */
export const RunEvidence = Schema.Struct({
  id: Id,
  step: Schema.String,
  name: Schema.String,
  command: Schema.String,
  status: Schema.Literals(['passed', 'failed']),
  /** It also fails on the baseline, so the Run did not cause it. */
  preExisting: Schema.Boolean,
  revision: Schema.String,
  tree: Schema.String,
  durationMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  outputTail: Schema.String,
  /** The Run Files the check kept in this Run: its log and what it recorded. */
  fileIds: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The failed tests a failed check's reports and output name. */
  failedTests: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The check's tests that ran on the baseline and were skipped on this tree. */
  skippedSinceBaseline: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The check's tests new on this tree that were skipped, so they never ran. */
  newNotRun: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Its first run's failure that a run again on a fresh service showed was the environment's. */
  environmentFailure: Schema.optionalKey(EnvironmentFailure),
  /** What a rerun found for tests that skipped on this tree after running on the baseline. */
  skippedRerun: Schema.optionalKey(SkippedRerun),
  recordedAt: Timestamp
})

export type RunEvidence = (typeof RunEvidence)['Type']

const BundleDigest = Schema.String.check(
  Schema.isMinLength(64),
  Schema.isMaxLength(64),
  Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))
)

/** A document a Run stored in Kitman: a plan, findings, a conclusion or notes. */
export const RunArtifact = Schema.Struct({
  id: Id,
  runId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id),
  step: Schema.String,
  kind: Schema.String,
  title: Schema.String,
  text: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
  createdAt: Timestamp
})

export type RunArtifact = (typeof RunArtifact)['Type']

export const RunArtifactSearch = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(50)))
})

export type RunArtifactSearch = (typeof RunArtifactSearch)['Type']

export const RunArtifactSearchResult = Schema.Struct({ items: Schema.Array(RunArtifact) })

export type RunArtifactSearchResult = (typeof RunArtifactSearchResult)['Type']

export const RunClosureKinds = ['complete', 'abandoned'] as const

export type RunClosureKind = (typeof RunClosureKinds)[number]

/** What a human decided about a top-level Run; the Run's status keeps what the engine did. */
export const RunClosure = Schema.Struct({
  kind: Schema.Literals(RunClosureKinds),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000))),
  closedByUserId: Id,
  closedAt: Timestamp
})

export type RunClosure = (typeof RunClosure)['Type']

export const RunCloseInput = Schema.Struct({
  kind: Schema.Literals(RunClosureKinds),
  reason: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000)))
})

export type RunCloseInput = (typeof RunCloseInput)['Type']

export const RunAlignmentVerdicts = ['aligned', 'not_aligned', 'unverified'] as const

/** Whether a completed Run did what its Intent asked, with why, judged against one Intent version. */
export const RunAlignment = Schema.Struct({
  verdict: Schema.Literals(RunAlignmentVerdicts),
  reasons: Schema.Array(Schema.String),
  intentVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  judgedAt: Timestamp
})

export type RunAlignment = (typeof RunAlignment)['Type']

/** Why a Run was launched: a short tag, such as `pm:retry`, `pm:narrowed`, `pm:takeover` or `pm:after-fix`. */
export const RunPurpose = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80))

export const Run = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id),
  sessionId: Schema.optionalKey(Id),
  /** The Loop's id in the Kit that declared it. */
  loopId: Id,
  /** The role its Loop declared when the Run was admitted, such as `release`. */
  role: Schema.optionalKey(Schema.String),
  /** The Kit version the Run was admitted with. */
  kitVersionId: Schema.optionalKey(Id),
  resourceVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  status: RunStatus,
  trigger: RunTrigger,
  state: RunState,
  /** A program Run's bundle digest, fixed at admission. */
  loopDigest: Schema.optionalKey(BundleDigest),
  /** The layer a program Run's Loop resolved from. */
  loopLayer: Schema.optionalKey(Schema.Literals(['team', 'workspace'])),
  /** The semver the program Run's Loop declared when it was admitted. */
  loopVersion: Schema.optionalKey(Schema.String),
  /** A Child Run's parent. */
  parentRunId: Schema.optionalKey(Id),
  /** The Run whose program started this top-level Run. */
  startedByRunId: Schema.optionalKey(Id),
  /** Why the Run was launched, such as `pm:retry`. */
  purpose: Schema.optionalKey(RunPurpose),
  /** Where a person had the Run's agents and checks run; absent when its Runner's settings decide. */
  sandbox: Schema.optionalKey(RunSandbox),
  /** Which attempt the Run is on: one more each time a failed or stopped Run is resumed. */
  attempt: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  /** The Run that retried it into its current attempt with `retryRun`, and why. */
  retriedBy: Schema.optionalKey(Schema.Struct({ runId: Id, reason: Schema.String })),
  /** The earlier Run whose branch and ChangeRequest this Run continues. */
  continuesRunId: Schema.optionalKey(Id),
  waiting: Schema.optionalKey(Schema.Array(RunWaiting)),
  output: Schema.optionalKey(Schema.Unknown),
  failureSummary: Schema.optionalKey(Schema.String),
  /** The latest Closure of a top-level Run. */
  closure: Schema.optionalKey(RunClosure),
  alignment: Schema.optionalKey(RunAlignment),
  /** While set, Runners are offered none of the Run's work; a live agent Session finishes its Step. */
  pausedAt: Schema.optionalKey(Timestamp),
  pausedBy: Schema.optionalKey(RunActorRef),
  startedAt: Schema.optionalKey(Timestamp),
  completedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

const StepAttemptInputKinds = ['kit', 'memory', 'decision', 'knowledge_record', 'context_pack'] as const

const StepAttemptInputScopeKinds = ['workspace', 'team', 'task', 'loop', 'agent'] as const

const StepAttemptInputKind = Schema.Literals(StepAttemptInputKinds)

const StepAttemptInputScopeKind = Schema.Literals(StepAttemptInputScopeKinds)

const StepAttemptInputScope = Schema.Struct({
  kind: StepAttemptInputScopeKind,
  id: Id
})

const StepAttemptInputAvailability = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('available'),
    inspectRef: LoopSafeRef
  }),
  Schema.Struct({
    kind: Schema.Union([Schema.Literal('redacted'), Schema.Literal('unavailable')]),
    reason: LoopSafeText
  })
])

const StepAttemptInputBase = {
  kind: StepAttemptInputKind,
  sourceId: Id,
  sourceScope: StepAttemptInputScope,
  inclusionReason: LoopSafeText,
  resolvedAt: Timestamp,
  appliedToStepKey: LoopSafeKey,
  availability: StepAttemptInputAvailability
}

const StepAttemptInput = Schema.Union([
  Schema.Struct({
    ...StepAttemptInputBase,
    sourceVersion: Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(240),
      Schema.isPattern(new RegExp(LoopSafeReferencePattern, 'u'))
    )
  }),
  Schema.Struct({
    ...StepAttemptInputBase,
    contentSha256: LoopSha256
  })
])

export const StepAttemptInputManifest = Schema.Struct({
  manifestVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  assembledAt: Timestamp,
  entries: Schema.Array(StepAttemptInput),
  budget: Schema.optionalKey(LoopSafeMetadata)
})

export const StepAttemptAgent = Schema.Struct({
  id: Id,
  version: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(1),
      Schema.isMaxLength(240),
      Schema.isPattern(new RegExp(LoopSafeReferencePattern, 'u'))
    )
  )
})

const StepAttemptRunner = Schema.Struct({
  id: Id,
  capabilitySnapshot: Schema.optionalKey(LoopSafeMetadata)
})

export const StepAttemptExecutionEnvironment = Schema.Struct({
  agent: Schema.optionalKey(StepAttemptAgent),
  runner: Schema.optionalKey(StepAttemptRunner),
  harness: Schema.optionalKey(LoopSafeReferenceString),
  model: Schema.optionalKey(LoopSafeReferenceString),
  metadata: LoopSafeMetadata
})

const StepAttemptLease = Schema.Struct({
  ownerId: Id,
  runnerReplicaId: Schema.optionalKey(Id),
  leaseId: Id,
  fencingToken: LoopSafeReferenceString,
  capacitySlot: Schema.optionalKey(LoopSafeReferenceString),
  expiresAt: Timestamp,
  lastHeartbeatAt: Schema.optionalKey(Timestamp)
})

const JsonDocumentObject = Schema.JsonObject

/** What an agent Step is told: its prompt, ContextPack and the Output it must submit, fixed at launch. */
export const StepBrief = Schema.Struct({
  stepAttemptId: Id,
  harness: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  /** The Agent's model; the Harness's default when absent. */
  model: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  prompt: Schema.String.check(Schema.isMinLength(1)),
  /** Briefs stored before the prompt carried the ContextPack alone have it here too; a new brief leaves it out. */
  contextPack: Schema.optionalKey(
    Schema.Struct({
      /** Absent when the pack was assembled for a program's agent Step rather than stored for a Task. */
      contextPackId: Schema.optionalKey(Id),
      mode: Schema.String.check(Schema.isMinLength(1)),
      contentMarkdown: Schema.String.check(Schema.isMinLength(1))
    })
  ),
  /** The JSON Schema the Output is validated against. */
  outputSchema: JsonDocumentObject,
  /** The Run's Kits in priority order, each by its setup archive's digest; the first to name an entry wins. */
  kits: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        name: Schema.String.check(Schema.isMinLength(1)),
        version: Schema.String.check(Schema.isMinLength(1)),
        setupDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u))
      })
    )
  ),
  /** The agent may use no tool but reading this brief and submitting its Output; it outranks `tools`. */
  toolless: Schema.optionalKey(Schema.Literal(true)),
  /** The Agent's tool capabilities beyond the base tools; none when absent. */
  tools: Schema.optionalKey(Schema.Array(Schema.Literals(AgentCapabilities))),
  /** The skills the Harness lists; the Kits' others are loaded by name. None when absent. */
  listedSkills: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMinLength(1))))
})

export type StepBrief = (typeof StepBrief)['Type']

export const StepOutputSubmission = Schema.Struct({ output: JsonDocumentObject })

export type StepOutputSubmission = (typeof StepOutputSubmission)['Type']

/** What an agent records at a milestone; a retry of its Step on another Runner starts from these. */
export const StepSessionUpdate = Schema.Struct({
  kind: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
  content: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000)),
  /** Kitman MCP took the Runner's subscription login out of what the agent sent, so its owner is told to revoke it. */
  loginFound: Schema.optionalKey(Schema.Literal(true))
})

export type StepSessionUpdate = (typeof StepSessionUpdate)['Type']

/** A SessionUpdate an agent Step recorded on one of its StepAttempts. */
export const StepAttemptSessionUpdate = Schema.Struct({
  id: Id,
  kind: Schema.String,
  content: Schema.String,
  createdAt: Timestamp
})

export type StepAttemptSessionUpdate = (typeof StepAttemptSessionUpdate)['Type']

export const StepAttemptSessionUpdateList = Schema.Struct({
  items: Schema.Array(StepAttemptSessionUpdate),
  next: Schema.optionalKey(Schema.String)
})

export type StepAttemptSessionUpdateList = (typeof StepAttemptSessionUpdateList)['Type']

/** Why a Runner holds a Harness: its provider would not serve it, or it failed to start. */
export const HarnessHoldReasons = ['out_of_quota', 'rate_limited', 'login_refused', 'failed_to_start'] as const

export type HarnessHoldReason = (typeof HarnessHoldReasons)[number]

/** Why a Step passes a choice over: a Harness hold, or its Harness stopped in its error state, which holds nothing. */
export const PassOverReasons = [...HarnessHoldReasons, 'harness_error'] as const

export type PassOverReason = (typeof PassOverReasons)[number]

export const SkippedChoiceReasons = ['not_on_runner', 'no_toolless_mode', ...PassOverReasons] as const

/** A choice the attempt passed over, and why; a choice that names no Harness needed the Runner's default. */
export const SkippedChoice = Schema.Struct({
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  reason: Schema.Literals(SkippedChoiceReasons),
  /** When the choice can be tried again. */
  until: Schema.optionalKey(Timestamp)
})

export type SkippedChoice = (typeof SkippedChoice)['Type']

/** What a Step ran on when that was a later choice than its Agent's first, and why the first was passed over. */
export const StepFallback = Schema.Struct({
  harness: Schema.String,
  /** Left out when neither the choice nor the Harness's session named it. */
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  firstChoice: SkippedChoice
})

export type StepFallback = (typeof StepFallback)['Type']

export const StepAttempt = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id),
  sessionId: Schema.optionalKey(Id),
  runId: Id,
  /** Absent for a program's agent Step. */
  stepSnapshotId: Schema.optionalKey(Id),
  /** A program's agent Step name, such as `fix:1` or `judge:2`. */
  stepKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  required: Schema.Boolean,
  attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  retryOfAttemptId: Schema.optionalKey(Id),
  status: StepAttemptStatus,
  inputManifest: StepAttemptInputManifest,
  execution: StepAttemptExecutionEnvironment,
  output: Schema.optionalKey(LoopStepOutput),
  brief: Schema.optionalKey(StepBrief),
  failureSummary: Schema.optionalKey(LoopSafeText),
  reviewEvidence: Schema.Array(LoopSafeRef),
  /** The choices of its Agent this attempt passed over to launch the one it did. */
  skippedChoices: Schema.optionalKey(Schema.Array(SkippedChoice)),
  lease: Schema.optionalKey(StepAttemptLease),
  claimIdempotencyKey: Schema.optionalKey(LoopSafeReferenceString),
  terminalIdempotencyKey: Schema.optionalKey(LoopSafeReferenceString),
  startedAt: Schema.optionalKey(Timestamp),
  completedAt: Schema.optionalKey(Timestamp),
  createdAt: Timestamp,
  updatedAt: Timestamp
})

export const StepAttemptList = Schema.Struct({ items: Schema.Array(StepAttempt) })

/**
 * Product evidence correlated to one durable Wait. The Wait remains the only
 * resume authority; this record never mirrors or advances durable wait state.
 */
export const QuestionResponderPolicy = Schema.Struct({
  /** Empty for a Run nobody requested, such as a scheduled one: its Workspace admins answer. */
  eligibleMemberIds: Schema.Array(Id).check(Schema.isMaxLength(100), Schema.isUnique()),
  allowWorkspaceAdmins: Schema.Boolean
}).check(
  Schema.makeFilter(
    policy => policy.eligibleMemberIds.length > 0 || policy.allowWorkspaceAdmins || 'someone who may answer'
  )
)

const EvidenceRef = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))

/** What a full-auto answer relied on: the approval of the change, and the head the answer acted on. */
export const QuestionEvidence = Schema.Struct({
  /** The approval the answer relied on: a Kitman review's id, or the forge approval's `approvalId`. */
  review: Schema.optionalKey(EvidenceRef),
  /** The commit the answer relied on, such as the head merged or the merge released; not always the one approved. */
  head: Schema.optionalKey(EvidenceRef)
})

export type QuestionEvidence = (typeof QuestionEvidence)['Type']

export const QuestionAnswer = Schema.Struct({
  value: QuestionText,
  /** Set when `value` is the id of an option the asker drafted in the conversation. */
  drafted: Schema.optionalKey(DraftedAnswer),
  /** Left out when the Run took the Question's default or full-auto answer, or its `unanswered` rule applied. */
  answeredByUserId: Schema.optionalKey(Id),
  /** The Run took the default: nobody was attending, or nobody answered before `defaultAt`. */
  byDefault: Schema.optionalKey(Schema.Boolean),
  /** Full auto took the Loop's `auto` answer at once, asking nobody. */
  byAuto: Schema.optionalKey(Schema.Boolean),
  /** Nobody answered before its time, so the decision's `unanswered` rule applied its option. */
  settledBy: Schema.optionalKey(Schema.Literal('unanswered')),
  /** The agent that gave it, such as `pm` for the Mission's PM. */
  answeredByAgent: Schema.optionalKey(Schema.String),
  /** What full auto relied on when it took the answer. */
  evidence: Schema.optionalKey(QuestionEvidence),
  /** The Kitman Feedback a person's `Send` to a `feedback_confirm` Question sent. */
  feedbackId: Schema.optionalKey(Id),
  answeredAt: Timestamp,
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

/** An Inbox answer held during the person's undo window before it settles. */
export const PendingQuestionAnswer = Schema.Struct({
  value: LoopSafeText,
  answeredByUserId: Id,
  answeredAt: Timestamp,
  settlesAt: Timestamp,
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export type PendingQuestionAnswer = (typeof PendingQuestionAnswer)['Type']

export const QuestionSplitEntry = Schema.Struct({
  title: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  promise: QuestionText,
  criteria: Schema.Array(QuestionText).check(Schema.isMinLength(1))
})

export const QuestionSplit = Schema.Struct({
  /** The Task whose acceptance criteria the entries were checked against. */
  taskId: Id,
  entries: Schema.Array(QuestionSplitEntry).check(Schema.isMinLength(1))
})

export { PmQuestionKinds, type PmQuestionKind } from './decision-question'

export {
  MissionPrecedentPart,
  MissionPrecedentParts,
  PmAnswerKind,
  PmAnswerKinds,
  PmLevel,
  PmLevels,
  Precedent,
  type MissionPrecedentPart as MissionPrecedentPartType
} from './decision'

/** What a PM's Question declares beside the Question itself. */
export const PmQuestion = Schema.Struct({
  kind: Schema.Literals(PmQuestionKinds),
  recommendation: QuestionText,
  reason: QuestionText,
  /** The PM's own Run that asked it. */
  askedByRunId: Schema.optionalKey(Id),
  /** The PM Run that handed a work Run's Question on to a person with this recommendation. */
  handedOnByRunId: Schema.optionalKey(Id),
  /** Its addressee's rating once answered: whether it was theirs to decide. */
  mine: Schema.optionalKey(Schema.Boolean)
})

/** The PM's own Run whose agent asked the Question from its Step. */
export const AskedByPm = Schema.Struct({
  runId: Id,
  /** The rating of the person who answered it: whether it was theirs to decide. */
  mine: Schema.optionalKey(Schema.Boolean)
})

/** The PM Run that answered a work Run's Question, why, its kind, and the precedent it cited. */
export const PmAnswer = Schema.Struct({
  answeredByRunId: Id,
  reason: QuestionText,
  kind: Schema.optionalKey(PmAnswerKind),
  precedent: Schema.optionalKey(Precedent)
})

/** Why the Mission's PM's turn ended unanswered, handing the Question to a person. */
export const PmTurnPassed = Schema.Struct({
  reason: QuestionText,
  /** When the turn lapsed past its limit unanswered, if it ended by lapsing. */
  lapsedAt: Schema.optionalKey(Timestamp)
})

/** Who holds a Question's PM turn while it is open, or `'ended'` once every PM turn on it ended. */
export const PmTurnState = Schema.Union([
  Schema.Struct({
    level: PmLevel,
    state: Schema.Literal('open')
  }),
  Schema.Literal('ended')
])

/** One PM's hand-on record on a Question, showing why it handed it on. */
export const PmHandedOn = Schema.Struct({
  level: PmLevel,
  kind: Schema.Literals(PmQuestionKinds),
  reason: QuestionText
})

export type PmQuestion = (typeof PmQuestion)['Type']

export type PmTurnPassed = (typeof PmTurnPassed)['Type']

export type PmTurnState = (typeof PmTurnState)['Type']

export type PmHandedOn = (typeof PmHandedOn)['Type']

export const Question = Schema.Struct({
  id: Id,
  workspaceId: Id,
  teamId: Schema.optionalKey(Id),
  taskId: Schema.optionalKey(Id),
  runId: Id,
  /** The Step that asked: a program's `ask` name or an agent's Step name, such as `next:1`. */
  stepKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  waitId: Id,
  taskThreadEntryId: Schema.optionalKey(Id),
  prompt: QuestionText,
  /** A program's closed options; an answer outside them is refused. */
  options: Schema.optionalKey(Schema.Array(QuestionText)),
  freeText: Schema.optionalKey(Schema.Boolean),
  /** The schema a structured answer is checked against. */
  answerSchema: Schema.optionalKey(AnswerSchemaJson),
  /** A short trade-off for an option, by option. */
  optionDescriptions: Schema.optionalKey(Schema.Record(Schema.String, QuestionText)),
  /** The answer the asker would pick: one of the options, or a suggested free-text answer. */
  recommended: Schema.optionalKey(QuestionText),
  /** Why the asker recommends it, or, for an `informationOnly` Question, why it cannot. */
  recommendationReason: Schema.optionalKey(QuestionText),
  /** It only asks for something the asker cannot guess, such as a secret's name, so it recommends nothing. */
  informationOnly: Schema.optionalKey(Schema.Boolean),
  /** The split of the Run's Task that answering `Split` approves, as Kitman checked it. */
  split: Schema.optionalKey(QuestionSplit),
  /** The deploy files answering `Approve` approves for their Deploy Target; `Refuse` ends the deploy. */
  deployFiles: Schema.optionalKey(DeployFilesQuestion),
  /** The host an agent asked to reach. The agent works on meanwhile, so the Run does not wait for the answer. */
  networkHost: Schema.optionalKey(NetworkHostQuestion),
  /** What proposes the host it asked for to the repository, once a person allowed it there. */
  networkHostProposal: Schema.optionalKey(NetworkHostProposal),
  /** Only a person may answer it: no agent, default or full-auto answer settles it. */
  humanOnly: Schema.optionalKey(Schema.Boolean),
  /** The operation Kitman refused its Step attempt, which made it human-only. */
  refusedOperation: Schema.optionalKey(Schema.String),
  /** What the Run takes when nobody answers: at once when it is unattended, else at `defaultAt`. */
  default: Schema.optionalKey(QuestionText),
  defaultAt: Schema.optionalKey(Timestamp),
  responderPolicy: QuestionResponderPolicy,
  /** A PM asked it, of this kind, recommending this for this reason. */
  pm: Schema.optionalKey(PmQuestion),
  /** A PM's agent asked it from a Step of the PM's own Run. */
  askedByPm: Schema.optionalKey(AskedByPm),
  /** `{ level, state: 'open' }` while a Mission or Vision PM has the turn on it, and nobody has been told; `'ended'` once ended. */
  pmTurn: Schema.optionalKey(PmTurnState),
  /** Hand-on records from each PM that handed the Question on, oldest first. */
  handedOn: Schema.optionalKey(Schema.Array(PmHandedOn)),
  pmAnswer: Schema.optionalKey(PmAnswer),
  /** Set when the PM's turn ended unanswered (passed, lapsed, or stopped), handing the Question to a person. */
  pmPassed: Schema.optionalKey(PmTurnPassed),
  /** The ChangeRequest answering `Approve` approves, or `Request changes` requests changes on, as the person who answers. */
  changeRequestId: Schema.optionalKey(Id),
  /** Set on an overturn Question: the PM Decision it reopens, and the PM's chosen option id (when offered). */
  overturns: Schema.optionalKey(QuestionOverturns),
  /**
   * Set for a Question asked in the decision schema, which then has none of `options`, `optionDescriptions`,
   * `freeText`, `recommended`, `default` and `defaultAt`; it is answered with an option id or an `answerSchema` answer.
   */
  decision: Schema.optionalKey(DecisionBody),
  /** The options drafted for a Question in the old contract, answered by id; a decision's are among its `options`. */
  draftedOptions: Schema.optionalKey(Schema.Array(DraftedOption)),
  /** Whether its asker can act on an option drafted in the conversation: an agent, or code that declares `drafts`. */
  acceptsDrafts: Schema.Boolean,
  askerWriting: Schema.Boolean,
  /** A `feedback_confirm` Question: answering `Send` sends this prepared bug, with exactly this payload, as the person who answers. */
  feedbackConfirm: Schema.optionalKey(Schema.Struct({ draftId: Id, payload: Schema.Json })),
  status: QuestionStatus,
  closedBecause: Schema.optionalKey(QuestionClosedReason),
  /** Shown only to the person whose undoable answer is held during their undo window. */
  pendingAnswer: Schema.optionalKey(PendingQuestionAnswer),
  answer: Schema.optionalKey(QuestionAnswer),
  resolutionOutcome: Schema.optionalKey(LoopSafeText),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  resolvedAt: Schema.optionalKey(Timestamp)
})

export const HeldTask = Schema.Struct({
  id: Id,
  key: Schema.String,
  /** Left out when the reader cannot see the Task's Mission. */
  missionId: Schema.optionalKey(Id)
})

const heldTaskFields = {
  /** The open Tasks that wait on the Question's answer, among those the reader can see. */
  heldTasks: Schema.Array(HeldTask),
  heldCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
}

/** What a Question holds, computed for its reader at each read and never stored. */
export const HeldTasks = Schema.Struct(heldTaskFields)

export type HeldTasks = (typeof HeldTasks)['Type']

export const ReadQuestion = Schema.Struct({
  ...Question.fields,
  /** Without `holds`: it may name Tasks the reader cannot see, which `heldTasks` leaves out. */
  decision: Schema.optionalKey(DecisionBody.mapFields(Struct.omit(['holds']))),
  ...heldTaskFields
})

export type ReadQuestion = (typeof ReadQuestion)['Type']

export const StepOutputSubmissionResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal('accepted') }),
  Schema.Struct({
    status: Schema.Literal('rejected'),
    message: Schema.String,
    submissionsLeft: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
  }),
  Schema.Struct({ status: Schema.Literal('failed'), message: Schema.String }),
  /** Refused after its repair: the Step waits on this Question, and its answer gives the agent another try. */
  Schema.Struct({ status: Schema.Literal('parked'), message: Schema.String, question: Question })
])

export type StepOutputSubmissionResult = (typeof StepOutputSubmissionResult)['Type']

export const QuestionAnswerCreate = Schema.Struct({
  value: QuestionAnswerText,
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
  /** Hold the answer for the person's undo window before settling it; only used from the Inbox. */
  undoable: Schema.optionalKey(Schema.Boolean)
})

export const QuestionList = Schema.Struct({ items: Schema.Array(ReadQuestion) })

/** An open Question of a Run below another, and that Run's name from the top, such as `build:x › review`. */
export const QuestionBelow = Schema.Struct({ name: Schema.String, question: ReadQuestion })

export type QuestionBelow = (typeof QuestionBelow)['Type']

export const RunLaunchContext = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  remoteUrl: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2_000))),
  repoBindingId: Schema.optionalKey(Id),
  branch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)))
})

export const RunStart = Schema.Struct({
  workspaceId: Id,
  /** The Loop to start; the Task's Type's default Loop when left out. */
  loop: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  words: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_000))),
  /** The words name no Task: a key in them is text, and a Task is filed for them. */
  plainWords: Schema.optionalKey(Schema.Boolean),
  /** The Task the Run is for, by id or any key it has had. */
  task: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  /** The Team the Run, and a Task made from the words, go to; it wins over the repository's. */
  teamId: Schema.optionalKey(Id),
  /** The Mission a Run with no Task works for, as a Mission's PM does; its Vision comes with it. */
  missionId: Schema.optionalKey(Id),
  /** The Vision a Run with no Task and no Mission works for, as a Vision's PM does. */
  visionId: Schema.optionalKey(Id),
  /** Why the Run was launched, such as `pm:retry`; a resumed Run keeps it. */
  purpose: Schema.optionalKey(RunPurpose),
  /** The Task Type a Task made from the words gets; the first with the inferred Outcome when left out. */
  taskTypeId: Schema.optionalKey(Id),
  /** Loop Input fields that win over inferred ones. */
  input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  context: Schema.optionalKey(RunLaunchContext),
  /** Runs the Loop from the requester's dev version instead of resolving it. */
  devVersionId: Schema.optionalKey(Id),
  /** The Intent's launch constraints; `rule:protected_paths:<glob>[,<glob>…]` spells a rule. */
  constraints: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000))).check(Schema.isMaxLength(20))
  ),
  /**
   * Starts a new Build even when the Task has an unsettled Build, which a start returns otherwise, and on a new
   * branch even when the Task has an open ChangeRequest an earlier Run left, which this Run's own then replaces; without
   * it, the Run continues that ChangeRequest.
   */
  fresh: Schema.optionalKey(Schema.Boolean),
  /** Starts this one Run though the Task's blockers are open. A person or their delegated agent may ask. */
  overrideBlockers: Schema.optionalKey(Schema.Boolean),
  /**
   * Where this Run and its Child Runs run their agents and checks, whatever their Runner's settings say: `vm`, or
   * `current` for the Runner's other backend. Only a person may ask; without it, the Runner's settings decide.
   */
  sandbox: Schema.optionalKey(RunSandbox)
})

export type RunStart = (typeof RunStart)['Type']

/** Takes a Run's offered action; `overrideBlockers` as on `RunStart`. */
export const RunActionTake = Schema.Struct({
  overrideBlockers: Schema.optionalKey(Schema.Boolean),
  /** Starts an offered Build though the Task has an unsettled Build, which the offer returns otherwise. */
  fresh: Schema.optionalKey(Schema.Boolean)
})

export type RunActionTake = (typeof RunActionTake)['Type']

export const RunStarted = Schema.Struct({
  run: Run,
  /** The Task's unsettled Build, returned instead of starting a second; `fresh` starts one anyway. */
  reused: Schema.optionalKey(Schema.Boolean),
  task: Schema.optionalKey(Schema.Struct({ id: Id, taskKey: Schema.String })),
  inferred: Schema.Struct({
    repoBindingId: Schema.optionalKey(Id),
    branch: Schema.optionalKey(Schema.String),
    changeRequestId: Schema.optionalKey(Id),
    trackerKeys: Schema.Array(Schema.String),
    outcome: Schema.optionalKey(Schema.String)
  })
})

export type RunStarted = (typeof RunStarted)['Type']

/** A program's agent Step and its attempts; `output` is what the latest attempt submitted. */
export const RunStepSummary = Schema.Struct({
  name: Schema.String,
  status: StepAttemptStatus,
  startedAt: Timestamp,
  completedAt: Schema.optionalKey(Timestamp),
  output: Schema.optionalKey(Schema.Unknown),
  attempts: Schema.Array(
    Schema.Struct({
      id: Id,
      attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      status: StepAttemptStatus,
      failureSummary: Schema.optionalKey(Schema.String),
      /** What the attempt's agent submitted: its claims. */
      output: Schema.optionalKey(Schema.Unknown),
      revision: Schema.optionalKey(Schema.String),
      /** What it launched on, once it started; a Harness with no model ran its own default, which Kitman does not record. */
      harness: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String),
      /** What its Harness reported spending; missing when no Runner reported on it. */
      tokens: Schema.optionalKey(AttemptTokens)
    })
  ),
  /** What the Step's attempts reported spending, added up; missing when none reported any. */
  tokens: Schema.optionalKey(TokenUsage),
  /** Of the latest attempt a Runner launched; missing when that ran on its Agent's first choice. */
  fallback: Schema.optionalKey(StepFallback)
})

export const RunSteerDeliveries = ['queued', 'delivered', 'failed'] as const

/** A note a person sent a Run's agent: into its live Session, or with the Run's next agent Step. */
export const RunSteer = Schema.Struct({
  id: Id,
  text: LoopSafeText,
  delivery: Schema.Literals(RunSteerDeliveries),
  /** The agent Step it was sent to; none while it waits for the next one. */
  step: Schema.optionalKey(Schema.String),
  sender: Schema.optionalKey(RunActorRef),
  createdAt: Timestamp
})

export type RunSteer = (typeof RunSteer)['Type']

export const RunSteerInput = Schema.Struct({
  text: LoopSafeText,
  /** The Run's StepAttempt to steer; without one, the newest live agent Session. */
  stepAttemptId: Schema.optionalKey(Id),
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export type RunSteerInput = (typeof RunSteerInput)['Type']

/** A resume, with an optional note the retried Step's agent reads first. */
export const RunResumeInput = Schema.Struct({
  steer: Schema.optionalKey(
    Schema.Struct({
      text: LoopSafeText,
      idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
    })
  )
})

export type RunResumeInput = (typeof RunResumeInput)['Type']

/** Why a Run Kitman reported idle is driven again from its last checkpoint. */
export const RunRecoverInput = Schema.Struct({ reason: LoopSafeText })

export type RunRecoverInput = (typeof RunRecoverInput)['Type']

/** `not_idle`: something occupied the Run since it was reported idle, so nothing changed. */
export const RunRecovery = Schema.Struct({
  outcome: Schema.Literals(['recovered', 'not_idle']),
  run: Run
})

export type RunRecovery = (typeof RunRecovery)['Type']

/** A Run's open `converse` Step, as its starter launches a session from it; `attached` when a lease is live. */
export const RunConversation = Schema.Struct({
  runId: Schema.String,
  step: Schema.String,
  prompt: Schema.String,
  /** The Agent the session runs as, resolved with its skills, and the Loop's own name for it as `role`. */
  agent: JsonDocumentObject,
  /** The JSON Schema the Output must match. */
  output: JsonDocumentObject,
  /** The writes, besides its Output, a session may make: each operation about the one subject it names. */
  grants: Schema.optionalKey(Schema.Array(ConversationGrant)),
  /** What the Workspace, the Team, the Run or the Agent blocks for the session. */
  policies: Schema.optionalKey(BlockedPolicies),
  attached: Schema.Boolean
})

export type RunConversation = (typeof RunConversation)['Type']

export const RunConversationClaimInput = Schema.Struct({
  step: Schema.String,
  /** Fences out a live lease, as a later attach recovers a session that went away. */
  takeOver: Schema.optionalKey(Schema.Boolean)
})

export type RunConversationClaimInput = (typeof RunConversationClaimInput)['Type']

/** A conversation's lease: only its holder may renew it or complete the Step, until `expiresAt` or a takeover. */
export const RunConversationLease = Schema.Struct({
  lease: Schema.String,
  epoch: Schema.Int,
  expiresAt: Schema.String,
  /** A claim's converse credential: the session's own, as the starter, revoked with the lease. */
  credential: Schema.optionalKey(Schema.String)
})

export type RunConversationLease = (typeof RunConversationLease)['Type']

export const RunConversationLeaseInput = Schema.Struct({ lease: Schema.String })

export type RunConversationLeaseInput = (typeof RunConversationLeaseInput)['Type']

/** The Output the session submits, decoded against the Step's schema, or `ended`, which settles the Step as Ended. */
export const RunConversationCompleteInput = Schema.Union([
  Schema.Struct({ lease: Schema.String, output: JsonDocumentObject }),
  Schema.Struct({ lease: Schema.String, ended: Schema.Literal(true) })
])

export type RunConversationCompleteInput = (typeof RunConversationCompleteInput)['Type']

/** The Output a session submits with its converse credential, which names the lease. */
export const RunConversationOutputInput = Schema.Struct({ output: JsonDocumentObject })

export type RunConversationOutputInput = (typeof RunConversationOutputInput)['Type']

export const RunConversationEndInput = Schema.Struct({ step: Schema.String })

export type RunConversationEndInput = (typeof RunConversationEndInput)['Type']

export const RunConversationSettled = Schema.Struct({
  runId: Schema.String,
  step: Schema.String,
  output: Schema.optionalKey(JsonDocumentObject),
  ended: Schema.optionalKey(Schema.Literal(true))
})

export type RunConversationSettled = (typeof RunConversationSettled)['Type']

/** Where a steer went: into a live Session, or queued for the Run's next agent Step. */
export const RunSteerSent = Schema.Struct({
  steer: RunSteer,
  target: Schema.Literals(['session', 'next_step'] as const)
})

export type RunSteerSent = (typeof RunSteerSent)['Type']

export { RunDisplayStates, type RunDisplayState }

/** How every surface shows a Run (ADR-0072). */
export const RunDisplay = Schema.Struct({
  state: Schema.Literals(RunDisplayStates),
  /** A Step needed more than one attempt. */
  retried: Schema.Boolean,
  /** What now: the open Question, the failure, what went missing, or the Steps it is in. */
  summary: Schema.optionalKey(Schema.String),
  /** The open Question of a Run below it that waits on a person, when the Run has none of its own. */
  childQuestion: Schema.optionalKey(
    Schema.Struct({ runId: Id, name: Schema.String, questionId: Id, prompt: Schema.String })
  )
})

export type RunDisplay = (typeof RunDisplay)['Type']

export const RunGraphNodeKinds = ['agent', 'check', 'question', 'child', 'wait', 'activity'] as const

/** A Step the Run reached, of any kind (ADR-0072). */
export const RunGraphNode = Schema.Struct({
  /** The Step's name in the journal, such as `agent_work/fix:1`. */
  id: Id,
  name: Schema.String,
  kind: Schema.Literals(RunGraphNodeKinds),
  status: Schema.Literals(RunDisplayStates),
  startedAt: Timestamp,
  endedAt: Schema.optionalKey(Timestamp),
  /** How a defined Step's visit ended, such as `Kept`. */
  outcome: Schema.optionalKey(Schema.String),
  attempts: Schema.Array(
    Schema.Struct({
      id: Id,
      attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      status: Schema.Literals(RunDisplayStates),
      failureSummary: Schema.optionalKey(Schema.String)
    })
  ),
  agent: Schema.optionalKey(
    Schema.Struct({
      id: Id,
      harness: Schema.optionalKey(Schema.String),
      model: Schema.optionalKey(Schema.String),
      /** What its Harness ran in. */
      sandbox: Schema.optionalKey(RunnerExecutionBackend),
      /** What signed its Harness in to `vm`. */
      wayIn: Schema.optionalKey(HarnessWayIn),
      runner: Schema.optionalKey(Schema.Struct({ id: Id, name: Schema.String }))
    })
  ),
  /** What a verify Step's checks, a measure or a command ran in. */
  sandbox: Schema.optionalKey(RunnerExecutionBackend),
  /** As on `RunStepSummary`. */
  fallback: Schema.optionalKey(StepFallback),
  child: Schema.optionalKey(
    Schema.Struct({
      runId: Id,
      loopTitle: Schema.String,
      display: RunDisplay,
      task: Schema.optionalKey(Schema.Struct({ id: Id, key: Schema.String, title: Schema.String }))
    })
  )
})

export type RunGraphNode = (typeof RunGraphNode)['Type']

/** A ticket of a Plan Run that implements its plan, as one entry of its wave. */
export const RunGraphTicket = Schema.Struct({
  key: Schema.String,
  title: Schema.String,
  status: Schema.Literals(RunDisplayStates),
  /** How it ended so far; a failed ticket may still be retried. */
  outcome: Schema.optionalKey(Schema.Literals(['merged', 'failed', 'skipped'])),
  startedAt: Schema.optionalKey(Timestamp),
  endedAt: Schema.optionalKey(Timestamp),
  /** The nodes of its Steps, in the order they started. */
  steps: Schema.Array(Id)
})

export type RunGraphTicket = (typeof RunGraphTicket)['Type']

export const RunGraph = Schema.Struct({
  /** The Steps the Run reached together, left to right. */
  columns: Schema.Array(Schema.Array(RunGraphNode)),
  /** From a Child Run node to one it needs: a `blocks` Task Relation joins their Tasks. */
  needs: Schema.Array(Schema.Struct({ from: Id, to: Id })),
  /** A Plan Run's tickets in their waves, once it implements them. */
  waves: Schema.optionalKey(Schema.Array(Schema.Array(RunGraphTicket))),
  /** The Loop's outline with the journal laid over it; a Loop built before outlines has none (ADR-0102). */
  outline: Schema.optionalKey(RunOutline),
  /** The Run's Steps by display name, in outline order for phases and in journal order otherwise (ADR-0118). */
  steps: Schema.optionalKey(Schema.Array(DisplayStep)),
  stepsSource: Schema.optionalKey(RunStepsSource)
})

export type RunGraph = (typeof RunGraph)['Type']

/** An integration branch a Run made, and the base branch and head it made it from. */
export const RunIntegrationBranch = Schema.Struct({
  repoBindingId: Id,
  /** The repository's `owner/name` on its forge. */
  repository: Schema.String,
  branch: Schema.String,
  baseBranch: Schema.String,
  /** Absent when the Run kept a branch it made before Kitman recorded it. */
  baseRevision: Schema.optionalKey(Schema.String)
})

export type RunIntegrationBranch = (typeof RunIntegrationBranch)['Type']

/** What the Run page leads with. */
export const RunHeader = Schema.Struct({
  loopTitle: Schema.String,
  branch: Schema.optionalKey(Schema.String),
  /** The newest ChangeRequest from the Run's branch. */
  changeRequest: Schema.optionalKey(Schema.Struct({ id: Id, title: Schema.String, url: Schema.String })),
  startedBy: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal('person'),
        name: Schema.String,
        /** The person's own agent, when they turned on this PM through it. */
        through: Schema.optionalKey(Schema.String)
      }),
      Schema.Struct({ kind: Schema.Literal('event'), event: Schema.String })
    ])
  ),
  /** When Release runs for a Conductor or Release Run, and the layer that said so. */
  releaseWhen: Schema.optionalKey(ResolvedReleaseTrigger),
  /** The Milestone or Project whose completion started a Release Run, and the Tasks it ships. */
  releaseScope: Schema.optionalKey(ReleaseScope),
  /** Where a Build, Review, Conductor, Release or Land epic Run's delivery lands, and the layer that said so. */
  deliversTo: Schema.optionalKey(ResolvedDeliveryTarget),
  /** The epic the Run's Task delivers through under epic delivery. */
  epic: Schema.optionalKey(EpicDelivery),
  /** The branch a Run in a repository starts from and its ChangeRequest targets, and the layer it came from. */
  baseBranch: Schema.optionalKey(Schema.Struct({ branch: Schema.String, layer: BaseBranchLayer })),
  /** The integration branches the Run made for its Child Runs to merge into, as a Plan does, one per repository. */
  integrationBranches: Schema.optionalKey(Schema.Array(RunIntegrationBranch)),
  /** Each Input field of the Run, and the layer its value came from as Input Defaults resolved it. */
  inputSources: Schema.optionalKey(Schema.Array(InputSource)),
  /** What to know of how its work is isolated, as when a macOS project's runs in `srt` rather than a VM. */
  isolationNotice: Schema.optionalKey(Schema.String)
})

export type RunHeader = (typeof RunHeader)['Type']

/** What a deploy command printed when it failed, redacted of Secrets and credentials. */
export const RunDeployFailure = Schema.Struct({
  id: Id,
  step: Schema.String,
  status: Schema.Literals(['failed', 'rolled_back', 'rollback_failed', 'export_failed']),
  exitCode: Schema.optionalKey(Schema.Int),
  outputTail: Schema.String,
  logFileId: Schema.optionalKey(Schema.String),
  recordedAt: Timestamp
})

export type RunDeployFailure = (typeof RunDeployFailure)['Type']

export const RunShow = Schema.Struct({
  run: Run,
  header: RunHeader,
  display: RunDisplay,
  projectedStatus: RunProjectedStatus,
  graph: RunGraph,
  steps: Schema.Array(RunStepSummary),
  questions: Schema.Array(ReadQuestion),
  /** Open Questions of unsettled Runs below it the reader may read, oldest first; answer each at its own Run. */
  questionsBelow: Schema.optionalKey(Schema.Array(QuestionBelow)),
  /**
   * The places in the queue of the Child Runs it waits on that wait for nothing but a Runner slot, each named from the
   * Child Run down, such as `review › pin`.
   */
  queuedBelow: Schema.optionalKey(Schema.Array(RunQueuePlace)),
  /** The Child Runs at any depth reached only through Runs the reader may read, which `tokensWithChildRuns` counts. */
  runsBelow: Schema.optionalKey(Schema.Array(Schema.Struct({ runId: Id, parentRunId: Id }))),
  children: Schema.Array(
    Schema.Struct({
      runId: Id,
      name: Schema.String,
      status: RunStatus,
      createdAt: Timestamp,
      /** What this Child Run and the Runs below it report left open. */
      unsettled: Schema.optional(Schema.Array(Schema.String))
    })
  ),
  /** The program's own Activities, from the journal. */
  activities: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      attempt: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      status: Schema.Literals(['succeeded', 'failed']),
      recordedAt: Timestamp
    })
  ),
  artifacts: Schema.Array(RunArtifact),
  /** The `review-findings` artifacts of every Run in this Run's lineage. */
  findings: Schema.Array(RunArtifact),
  events: Schema.Array(ShownRunEvent),
  /** What Runners proved for the Run's `verify` Steps; Step Outputs stay claims. */
  evidence: Schema.Array(RunEvidence),
  /** The checks of the Run's `verify` Steps a Runner ended as stalled, oldest first; missing when none stalled. */
  stalledChecks: Schema.optionalKey(Schema.Array(RunCheckStall)),
  /** The redacted output tails of deploy commands that failed, oldest first; missing when none failed. */
  failedDeploys: Schema.optionalKey(Schema.Array(RunDeployFailure)),
  steers: Schema.Array(RunSteer),
  waiting: Schema.Array(RunWaiting),
  /** Every Closure, newest first; the first is the Run's. */
  closures: Schema.Array(RunClosure),
  /** What the Run's own agent Steps reported spending, added up; missing when none reported any. */
  tokens: Schema.optionalKey(TokenUsage),
  /** The same with the agent Steps of the Runs in `runsBelow`, in decimal digits. */
  tokensWithChildRuns: Schema.optionalKey(TokenTotal)
})

export type RunShow = (typeof RunShow)['Type']

export const RunStartPreview = Schema.Struct({
  loop: Schema.Struct({ id: Schema.String, title: Schema.String, outcome: Schema.optionalKey(Schema.String) }),
  /** The Loop Input's JSON Schema. */
  inputSchema: Schema.Record(Schema.String, Schema.Unknown),
  input: Schema.Record(Schema.String, Schema.Unknown),
  missing: Schema.Array(Schema.String),
  /** What a person has to choose for a missing field, naming the choices. */
  message: Schema.optionalKey(Schema.String),
  /** The open blockers that refuse this start unless it overrides them. */
  waitingOn: Schema.optionalKey(WaitingOn),
  /** The RepoBinding the Run would work in, when every eligible Runner online probed it and did not reach it. */
  unreachable: Schema.optionalKey(Schema.Struct({ repoBindingId: Id, message: Schema.String })),
  teamId: Schema.optionalKey(Id),
  inferred: Schema.Struct({
    repoBindingId: Schema.optionalKey(Id),
    branch: Schema.optionalKey(Schema.String),
    changeRequestId: Schema.optionalKey(Id),
    trackerKeys: Schema.Array(Schema.String),
    outcome: Schema.optionalKey(Schema.String)
  })
})

export type RunStartPreview = (typeof RunStartPreview)['Type']

/** A Loop as Runs resolve it: the layer it comes from and the digest a new Run pins. */
/** A Loop's semver, which its author bumps: major for changed input, output or behaviour people rely on. */
export const LoopVersion = Schema.String.check(
  Schema.isPattern(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
)

export const LoopDescription = Schema.String.check(Schema.isPattern(/^[^\r\n]{1,160}$/))

export const ProgramLoop = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The semver the Loop declares, shown under its title. */
  version: Schema.optionalKey(LoopVersion),
  description: Schema.optionalKey(LoopDescription),
  layer: Schema.Literals(['team', 'workspace']),
  digest: Schema.String,
  outcome: Schema.optionalKey(Schema.String),
  offers: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      loop: Schema.String,
      /** The Output field holding the offered Loop's Input; the offer shows only when the Output has it. */
      from: Schema.optionalKey(Schema.String)
    })
  ),
  publishedAt: Timestamp,
  /** The Kit that declares it. */
  kit: Schema.String,
  /** The Agent each of its roles uses, by role. */
  agents: Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
})

export type ProgramLoop = (typeof ProgramLoop)['Type']

/** What an Event did to one program Loop: the Run it started, or why it started none. */
export const AutomaticStart = Schema.Struct({
  eventId: Schema.String,
  eventType: Schema.String,
  teamId: Schema.Union([Schema.String, Schema.Null]),
  loop: Schema.String,
  runId: Schema.optionalKey(Schema.String),
  rejection: Schema.optionalKey(Schema.String),
  at: Schema.String
})

export type AutomaticStart = (typeof AutomaticStart)['Type']

export const AutomaticStartList = Schema.Struct({ items: Schema.Array(AutomaticStart) })

export type AutomaticStartList = (typeof AutomaticStartList)['Type']

/** A Harness an Agent launches on when the ones before it are not offered. */
export const AgentFallback = Schema.Struct({
  harness: Schema.String,
  /** Left out, the Step runs on the Harness's own model, whatever the Agent names. */
  model: Schema.optionalKey(Schema.String),
  /** Left out, the Step runs at the Agent's effort. */
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts))
})

export type AgentFallback = (typeof AgentFallback)['Type']

/** Owner of an Agent Rule or Model Profile: the Workspace, or one of its Teams. */
const ProgramAgentOwner = Schema.Struct({
  workspaceId: Id,
  teamId: Schema.optionalKey(Id)
})

const ProgramAgentRuleField = Schema.Literals(['candidates', 'effort', 'skills', 'instructions'])

/** A rule applied to a resolved Agent shown by `kitman agent list`. */
export const ProgramAgentRule = Schema.Struct({
  ruleId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  owner: ProgramAgentOwner,
  fields: Schema.Array(ProgramAgentRuleField)
})

export type ProgramAgentRule = (typeof ProgramAgentRule)['Type']

/** A Model Profile expanded for a resolved Agent shown by `kitman agent list`. */
export const ProgramAgentProfile = Schema.Struct({
  name: Schema.String,
  profileId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  owner: ProgramAgentOwner
})

export type ProgramAgentProfile = (typeof ProgramAgentProfile)['Type']

/** A rule scoped to a Loop or role that also matches an Agent (shown by `kitman agent list` without `--loop`). */
export const ProgramAgentScopedRule = Schema.Struct({
  ruleId: Schema.String,
  revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  owner: ProgramAgentOwner,
  loop: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  fields: Schema.Array(ProgramAgentRuleField)
})

export type ProgramAgentScopedRule = (typeof ProgramAgentScopedRule)['Type']

/** An Agent as it resolves where it was asked about, merged with what it extends. */
export const ProgramAgent = Schema.Struct({
  id: Schema.String,
  /** Role in the Loop when listed with `--loop`. */
  role: Schema.optionalKey(Schema.String),
  /** Loop requested when listed with `--loop`. */
  loop: Schema.optionalKey(Schema.String),
  layer: Schema.Literals(['team', 'workspace']),
  /** The Kit that declares it. */
  kit: Schema.String,
  extends: Schema.optionalKey(Schema.String),
  instructions: Schema.optionalKey(Schema.String),
  harness: Schema.optionalKey(Schema.String),
  model: Schema.optionalKey(Schema.String),
  effort: Schema.optionalKey(Schema.Literals(AgentEfforts)),
  fallbacks: Schema.optionalKey(Schema.Array(AgentFallback)),
  /** Tool capabilities beyond the base tools. */
  tools: Schema.optionalKey(Schema.Array(Schema.Literals(AgentCapabilities))),
  /** The skills its Steps list. */
  skills: Schema.optionalKey(Schema.Array(Schema.String)),
  network: Schema.optionalKey(AgentSandboxNetwork),
  /** Steps run only on Runners that run agents in docker. */
  sandbox: Schema.optionalKey(Schema.Literal('docker')),
  /** Its Steps have no web search. */
  webSearch: Schema.optionalKey(PolicyValue),
  /** Runs its Steps with no tools other than Kitman's, no write access to the package cache, and Kitman + provider hosts only. */
  toolless: Schema.optionalKey(Schema.Boolean),
  /** The layer each resolved field came from. */
  fieldLayers: Schema.optionalKey(
    Schema.Struct({
      instructions: Schema.optionalKey(Schema.Literals(LoopLayers)),
      harness: Schema.optionalKey(Schema.Literals(LoopLayers)),
      model: Schema.optionalKey(Schema.Literals(LoopLayers)),
      effort: Schema.optionalKey(Schema.Literals(LoopLayers)),
      fallbacks: Schema.optionalKey(Schema.Literals(LoopLayers)),
      tools: Schema.optionalKey(Schema.Literals(LoopLayers)),
      skills: Schema.optionalKey(Schema.Literals(LoopLayers)),
      network: Schema.optionalKey(Schema.Literals(LoopLayers)),
      sandbox: Schema.optionalKey(Schema.Literals(LoopLayers)),
      webSearch: Schema.optionalKey(Schema.Literals(LoopLayers)),
      toolless: Schema.optionalKey(Schema.Literals(LoopLayers))
    })
  ),
  /** Agent Rules that matched and applied to this resolved Agent. */
  rules: Schema.optionalKey(Schema.Array(ProgramAgentRule)),
  /** Model Profiles expanded for this resolved Agent by matching Agent Rules. */
  profiles: Schema.optionalKey(Schema.Array(ProgramAgentProfile)),
  /** Loop- or role-scoped rules matching this Agent (shown when listing without `--loop`). */
  scopedRules: Schema.optionalKey(Schema.Array(ProgramAgentScopedRule))
})

export type ProgramAgent = (typeof ProgramAgent)['Type']

export const ProgramAgentList = Schema.Struct({ items: Schema.Array(ProgramAgent) })

export type ProgramAgentList = (typeof ProgramAgentList)['Type']

/** Provenance for one resolved field on an Agent: a Kit layer, an Agent Rule, or a Model Profile expanded by a rule. */
export const AgentFieldSource = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('layer'),
    layer: Schema.Literals(LoopLayers)
  }),
  Schema.Struct({
    kind: Schema.Literal('agent_rule'),
    ruleId: Schema.String,
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    owner: ProgramAgentOwner
  }),
  Schema.Struct({
    kind: Schema.Literal('profile'),
    name: Schema.String,
    profileId: Schema.String,
    revision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    owner: ProgramAgentOwner,
    ruleId: Schema.String,
    ruleRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    ruleOwner: ProgramAgentOwner
  })
])

export type AgentFieldSource = (typeof AgentFieldSource)['Type']

/** Per-field provenance for a resolved Agent, naming the layer, Agent Rule, or Model Profile that set each field. */
export const ResolvedProgramAgentSources = Schema.Struct({
  instructions: Schema.optionalKey(AgentFieldSource),
  harness: Schema.optionalKey(AgentFieldSource),
  model: Schema.optionalKey(AgentFieldSource),
  effort: Schema.optionalKey(AgentFieldSource),
  fallbacks: Schema.optionalKey(AgentFieldSource),
  tools: Schema.optionalKey(AgentFieldSource),
  skills: Schema.optionalKey(AgentFieldSource),
  network: Schema.optionalKey(AgentFieldSource),
  sandbox: Schema.optionalKey(AgentFieldSource),
  webSearch: Schema.optionalKey(AgentFieldSource),
  toolless: Schema.optionalKey(AgentFieldSource)
})

export type ResolvedProgramAgentSources = (typeof ResolvedProgramAgentSources)['Type']

/** One Agent as it resolves for an Owner (and optional Loop), with explicit provenance for every resolved field. */
export const ResolvedProgramAgent = Schema.Struct({
  ...ProgramAgent.fields,
  sources: ResolvedProgramAgentSources
})

export type ResolvedProgramAgent = (typeof ResolvedProgramAgent)['Type']

/** A top-level Run as a list read with `graph: false` shows it: no mini graph or Step states. */
export const GraphlessRunListItem = Schema.Struct({
  run: Run,
  loop: Schema.Struct({ id: Schema.String, title: Schema.String }),
  task: Schema.optionalKey(Schema.Struct({ id: Id, key: Schema.String, title: Schema.String })),
  display: RunDisplay,
  projectedStatus: RunProjectedStatus
})

export type GraphlessRunListItem = (typeof GraphlessRunListItem)['Type']

/** A top-level Run as a list row shows it (ADR-0072). */
export const RunListItem = Schema.Struct({
  ...GraphlessRunListItem.fields,
  /** The worst node status of each Run graph column. */
  miniGraph: Schema.Array(Schema.Literals(RunDisplayStates)),
  /** The status of each Step the Run reached, in graph order. */
  steps: Schema.Array(Schema.Literals(RunDisplayStates)),
  /** The Step an unsettled Run is in, as its graph's `steps` title it. */
  stepTitle: Schema.optionalKey(Schema.String)
})

export type RunListItem = (typeof RunListItem)['Type']

export const RunList = Schema.Struct({
  items: Schema.Array(RunListItem),
  /** The cursor for the next page, while more Runs remain. */
  next: Schema.optionalKey(Schema.String)
})

export type RunList = (typeof RunList)['Type']

export const GraphlessRunList = Schema.Struct({
  items: Schema.Array(GraphlessRunListItem),
  /** The cursor for the next page, while more Runs remain. */
  next: Schema.optionalKey(Schema.String)
})

export type GraphlessRunList = (typeof GraphlessRunList)['Type']

/** The newest top-level Run of each named Loop that has one. */
export const LatestLoopRuns = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      loopId: Schema.String,
      runId: Id,
      createdAt: Timestamp,
      startedAt: Schema.optionalKey(Timestamp)
    })
  )
})

export type LatestLoopRuns = (typeof LatestLoopRuns)['Type']

export const RunWaitUntils = ['attention', 'finished'] as const

export type RunWaitUntil = (typeof RunWaitUntils)[number]

export const RunWaitReasons = ['question', 'completed', 'failed', 'stopped', 'timeout'] as const

/** A Run as a read returns it; a write answers the Run alone. */
export const ProjectedRun = Schema.Struct({ ...Run.fields, projectedStatus: RunProjectedStatus })

export const RunWaitResult = Schema.Struct({
  reason: Schema.Literals(RunWaitReasons),
  run: ProjectedRun,
  questions: Schema.Array(ReadQuestion)
})

export type RunWaitResult = (typeof RunWaitResult)['Type']

export const RunAnswer = Schema.Struct({
  value: QuestionAnswerText,
  /** The Question's Step name; needed only while several are open. */
  question: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  idempotencyKey: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240))
})

export type RunAnswer = (typeof RunAnswer)['Type']

/** Whether an answered PM interruption was its rater's to decide. */
export const QuestionRating = Schema.Struct({ mine: Schema.Boolean })

export type QuestionRating = (typeof QuestionRating)['Type']

export const RunActionKinds = ['offer', 'stop', 'pause', 'resume'] as const

export const RunActionSummary = Schema.Struct({
  id: Schema.String.check(Schema.isMinLength(1)),
  title: Schema.String,
  kind: Schema.Literals(RunActionKinds),
  loop: Schema.optionalKey(Schema.String)
})

export type RunActionSummary = (typeof RunActionSummary)['Type']

export const RunActionList = Schema.Struct({ items: Schema.Array(RunActionSummary) })

export type RunActionList = (typeof RunActionList)['Type']

/** A Run's Child Run with its status; `step` names the parent's Step that started it. */
export const RunChild = Schema.Struct({
  runId: Id,
  loop: Schema.String,
  step: Schema.optionalKey(Schema.String),
  status: RunStatus,
  paused: Schema.Boolean,
  /** Where a person or a Loop had its agents and checks run; absent when its Runner's settings decide. */
  sandbox: Schema.optionalKey(RunSandbox)
})

export const RunChildList = Schema.Struct({ items: Schema.Array(RunChild) })

export type RunChildList = (typeof RunChildList)['Type']

export const RunActionTaken = Schema.Struct({
  action: Schema.String,
  run: Run,
  /** The Task's unsettled Build, returned instead of starting a second; `fresh` starts one anyway. */
  reused: Schema.optionalKey(Schema.Boolean)
})

export type RunActionTaken = (typeof RunActionTaken)['Type']

export type LoopStatus = (typeof LoopStatus)['Type']

export type LoopTriggerEvent = (typeof LoopTriggerEvent)['Type']

export type LoopStepImplementationKind = (typeof LoopStepImplementationKind)['Type']

export type RunStatus = (typeof RunStatus)['Type']

type RunStepStatus = (typeof RunStepStatus)['Type']

export type StepAttemptStatus = (typeof StepAttemptStatus)['Type']

export type QuestionStatus = (typeof QuestionStatus)['Type']

export type QuestionClosedReason = (typeof QuestionClosedReason)['Type']

type LoopGuardSource = (typeof LoopGuardSource)['Type']

export type LoopSourceMode = (typeof LoopSourceMode)['Type']

export type LoopCapabilityKind = (typeof LoopCapabilityKind)['Type']

type LoopGuardValue = (typeof LoopGuardValue)['Type']

type LoopGuard = (typeof LoopGuard)['Type']

export type LoopCapabilityScope = (typeof LoopCapabilityScope)['Type']

export type LoopCapabilityGrant = (typeof LoopCapabilityGrant)['Type']

export type LoopRequiredContextSlice = (typeof LoopRequiredContextSlice)['Type']

export type LoopRetryPolicy = (typeof LoopRetryPolicy)['Type']

export type LoopTimeoutPolicy = (typeof LoopTimeoutPolicy)['Type']

export type LoopDataSchemaRef = (typeof LoopDataSchemaRef)['Type']

export type LoopSafeMetadata = (typeof LoopSafeMetadata)['Type']

export type LoopSafeRef = (typeof LoopSafeRef)['Type']

type LoopDirectSource = (typeof LoopDirectSource)['Type']

type LoopGitBackedSource = (typeof LoopGitBackedSource)['Type']

export type LoopSource = (typeof LoopSource)['Type']

export type LoopStepPackageMetadata = (typeof LoopStepPackageMetadata)['Type']

export type LoopRepeatUntilSafetyPolicy = (typeof LoopRepeatUntilSafetyPolicy)['Type']

export type LoopStepInputBinding = (typeof LoopStepInputBinding)['Type']

export type LoopStepOutputRef = (typeof LoopStepOutputRef)['Type']

type LoopBuiltInActionStepImplementation = (typeof LoopBuiltInActionStepImplementation)['Type']

export type LoopAgentRuntimeComponentSelector = (typeof LoopAgentRuntimeComponentSelector)['Type']

export type LoopAgentStepImplementation = (typeof LoopAgentStepImplementation)['Type']

type LoopWaitForEventStepImplementation = (typeof LoopWaitForEventStepImplementation)['Type']

type LoopHumanApprovalStepImplementation = (typeof LoopHumanApprovalStepImplementation)['Type']

type LoopRunnerSandboxStepImplementation = (typeof LoopRunnerSandboxStepImplementation)['Type']

type LoopPackageRefStepImplementation = (typeof LoopPackageRefStepImplementation)['Type']

type LoopCallStepImplementation = (typeof LoopCallStepImplementation)['Type']

export type LoopConcreteActionImplementation = (typeof LoopConcreteActionImplementation)['Type']

export type LoopStepImplementation = (typeof LoopStepImplementation)['Type']

export type LoopStep = (typeof LoopStep)['Type']

export type LoopStepOutput = (typeof LoopStepOutput)['Type']

export type RunStepState = (typeof RunStepState)['Type']

export type RunState = (typeof RunState)['Type']

type RunTrigger = (typeof RunTrigger)['Type']

export type Run = (typeof Run)['Type']

export type ProjectedRun = (typeof ProjectedRun)['Type']

export type RunWaiting = (typeof RunWaiting)['Type']

type StepAttemptInputKind = (typeof StepAttemptInputKind)['Type']

type StepAttemptInputScopeKind = (typeof StepAttemptInputScopeKind)['Type']

type StepAttemptInputScope = (typeof StepAttemptInputScope)['Type']

type StepAttemptInputAvailability = (typeof StepAttemptInputAvailability)['Type']

type StepAttemptInput = (typeof StepAttemptInput)['Type']

export type StepAttemptInputManifest = (typeof StepAttemptInputManifest)['Type']

export type StepAttemptAgent = (typeof StepAttemptAgent)['Type']

type StepAttemptRunner = (typeof StepAttemptRunner)['Type']

export type StepAttemptExecutionEnvironment = (typeof StepAttemptExecutionEnvironment)['Type']

type StepAttemptLease = (typeof StepAttemptLease)['Type']

export type StepAttempt = (typeof StepAttempt)['Type']

export type StepAttemptList = (typeof StepAttemptList)['Type']

export type QuestionResponderPolicy = (typeof QuestionResponderPolicy)['Type']

export type QuestionAnswer = (typeof QuestionAnswer)['Type']

export type Question = (typeof Question)['Type']

export type QuestionSplit = (typeof QuestionSplit)['Type']

export type QuestionAnswerCreate = (typeof QuestionAnswerCreate)['Type']

export type QuestionList = (typeof QuestionList)['Type']

export function findForbiddenLoopPayloadPath<ValueType>(value: ValueType, path = 'loop'): string | undefined {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findForbiddenLoopPayloadPath(item, `${path}.${index}`)

      if (found !== undefined) return found
    }

    return undefined
  }

  if (!RuntimeType.isObject(value) || value === null) return forbiddenLoopStringPath(value, path)

  for (const key of Object.keys(value)) {
    const nextPath = `${path}.${key}`

    if (isForbiddenLoopKey(key)) return nextPath
    const found = findForbiddenLoopPayloadPath(Object.getOwnPropertyDescriptor(value, key)?.value, nextPath)

    if (found !== undefined) return found
  }

  return undefined
}

function forbiddenLoopStringPath<ValueType>(value: ValueType, path: string) {
  if (!RuntimeType.isString(value)) return

  if (LoopForbiddenContentRegExp.test(value)) return path
}

function isForbiddenLoopKey(key: string) {
  return LoopForbiddenDataflowKeyRegExp.test(key) || LoopForbiddenContentRegExp.test(key)
}
