import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import { RepoBindingProvider } from './repo-binding'

export const StepAttemptCompletionOutcomes = ['delivered', 'handed_off', 'no_changes', 'verification_failed'] as const

export const StepAttemptDeliveryStatuses = [
  'branch_pushed',
  'change_request_opened',
  'no_changes',
  'verification_failed',
  'failed',
  'push_disabled_retained'
] as const

const StepAttemptChangeRequestStatuses = ['draft', 'open', 'closed', 'merged'] as const

const StepAttemptVerificationStatuses = ['passed', 'failed', 'skipped'] as const

const AgentChangeDeliveryPolicyKind = Schema.Union([
  Schema.Literal('branch_only'),
  Schema.Literal('open_change_request')
])

export const AgentChangeDeliveryPolicy = Schema.Struct({
  mode: AgentChangeDeliveryPolicyKind,
  push: Schema.optionalKey(Schema.Boolean)
})

const StepAttemptCompletionOutcome = Schema.Literals(StepAttemptCompletionOutcomes)

const StepAttemptDeliveryStatus = Schema.Literals(StepAttemptDeliveryStatuses)

const StepAttemptChangeRequestStatus = Schema.Literals(StepAttemptChangeRequestStatuses)

const StepAttemptVerificationStatus = Schema.Literals(StepAttemptVerificationStatuses)

const StepAttemptVerificationResult = Schema.Struct({
  label: Schema.String.check(Schema.isMinLength(1)),
  exitCode: Schema.Finite,
  durationMs: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
  status: StepAttemptVerificationStatus,
  summary: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)))
})

const StepAttemptChangeRequestSnapshot = Schema.Struct({
  provider: RepoBindingProvider,
  url: Schema.String.check(Schema.isMinLength(1)),
  externalId: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  title: Schema.String.check(Schema.isMinLength(1)),
  sourceBranch: Schema.String.check(Schema.isMinLength(1)),
  targetBranch: Schema.String.check(Schema.isMinLength(1)),
  status: StepAttemptChangeRequestStatus,
  lastObservedAt: Schema.String.check(Schema.isMinLength(1))
})

const StepAttemptLocalRetrievalMetadata = Schema.Struct({
  worktreeRef: Schema.String.check(Schema.isMinLength(1)),
  localPathRedacted: Schema.Literal(true),
  retainedUntil: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1)))
})

export const StepAttemptDeliverySummary = Schema.Struct({
  status: StepAttemptDeliveryStatus,
  sourceBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  targetBranch: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  commitSha: Schema.optionalKey(
    Schema.String.check(
      Schema.isMinLength(7),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-fA-F0-9]{7,64}$', 'u'))
    )
  ),
  verificationResults: Schema.optionalKey(Schema.Array(StepAttemptVerificationResult)),
  changeRequest: Schema.optionalKey(StepAttemptChangeRequestSnapshot),
  localRetrieval: Schema.optionalKey(StepAttemptLocalRetrievalMetadata),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2000)))
})

type AgentChangeDeliveryPolicyKind = (typeof AgentChangeDeliveryPolicyKind)['Type']

export type AgentChangeDeliveryPolicy = (typeof AgentChangeDeliveryPolicy)['Type']

type StepAttemptCompletionOutcome = (typeof StepAttemptCompletionOutcome)['Type']

type StepAttemptDeliveryStatus = (typeof StepAttemptDeliveryStatus)['Type']

type StepAttemptChangeRequestStatus = (typeof StepAttemptChangeRequestStatus)['Type']

type StepAttemptVerificationStatus = (typeof StepAttemptVerificationStatus)['Type']

type StepAttemptVerificationResult = (typeof StepAttemptVerificationResult)['Type']

type StepAttemptChangeRequestSnapshot = (typeof StepAttemptChangeRequestSnapshot)['Type']

type StepAttemptLocalRetrievalMetadata = (typeof StepAttemptLocalRetrievalMetadata)['Type']

export type StepAttemptDeliverySummary = (typeof StepAttemptDeliverySummary)['Type']

export function findForbiddenStepAttemptDeliverySummaryPath<ValueType>(value: ValueType): string | undefined {
  return findForbiddenDeliveryValuePath(value, [])
}

function findForbiddenDeliveryValuePath<ValueType>(value: ValueType, path: readonly string[]): string | undefined {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findForbiddenDeliveryValuePath(item, [...path, String(index)])

      if (found !== undefined) return found
    }

    return undefined
  }

  if (!RuntimeType.isObject(value) || value === null) return forbiddenDeliveryStringPath(value, path)

  for (const key of Object.keys(value)) {
    const nextPath = [...path, key]

    if (isForbiddenDeliveryKey(key)) return nextPath.join('.')
    const found = findForbiddenDeliveryValuePath(Object.getOwnPropertyDescriptor(value, key)?.value, nextPath)

    if (found !== undefined) return found
  }

  return undefined
}

function forbiddenDeliveryStringPath<ValueType>(value: ValueType, path: readonly string[]) {
  if (!RuntimeType.isString(value)) return
  const key = path[path.length - 1] ?? ''

  if (isSecretValueKey(key) && isSecretLikeValue(value)) return path.join('.')

  if (/sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+/i.test(value)) return path.join('.')
}

function isForbiddenDeliveryKey(key: string) {
  return /^(rawStdout|rawStderr|stdout|stderr|rawLog|rawLogs|terminalLog|patch|patchBody|rawPatch|diff|rawDiff|sourceSnapshot|sourceArchive|fileContent|token|password|privateKey|secretValue|apiKey|authorization|cookie)$/i.test(
    key
  )
}

function isSecretValueKey(key: string) {
  return /^(value|secretValue)$/i.test(key)
}

function isSecretLikeValue(value: string) {
  return /secret|token|password|private|sk-[A-Za-z0-9_-]{8,}|ghp_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]+/i.test(value)
}
