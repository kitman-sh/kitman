import * as Data from 'effect/Data'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import { canonicalSha256 } from './loop-version'
import type { DeliveryAttempt, DeliveryPolicy, DeliveryPolicyOperation } from './delivery-policy'

export const GitLabProviderOperations = [
  'create_branch',
  'update_branch',
  'create_merge_request',
  'update_merge_request',
  'read_checks',
  'request_review',
  'record_review',
  'update_description',
  'reply_discussion',
  'set_draft_state',
  'publish_commit_status',
  'set_merge_request_state',
  'enqueue_merge_train',
  'delete_merged_branch',
  'merge_merge_request',
  'revert_merge_request',
  'reconcile',
  'conflict'
] as const

type GitLabProviderOperation = (typeof GitLabProviderOperations)[number]

type GitLabHostClass = 'gitlab_com' | 'gitlab_self_managed'

type GitLabObservationClassification = 'found_same' | 'not_found' | 'found_conflict'

const providerOperationByDeliveryOperation = {
  create_branch: 'create_branch',
  push_commit: 'update_branch',
  create_change_request: 'create_merge_request',
  update_target: 'update_merge_request',
  request_review: 'request_review',
  record_review: 'record_review',
  update_description: 'update_description',
  reply_review_thread: 'reply_discussion',
  set_draft_state: 'set_draft_state',
  publish_check: 'publish_commit_status',
  set_change_request_state: 'set_merge_request_state',
  enqueue_merge_queue: 'enqueue_merge_train',
  delete_merged_branch: 'delete_merged_branch',
  merge_intermediate: 'merge_merge_request',
  create_final_change_request: 'create_merge_request',
  merge_final: 'merge_merge_request',
  reconcile: 'reconcile',
  revert: 'revert_merge_request'
} satisfies Readonly<Partial<Record<DeliveryPolicyOperation, GitLabProviderOperation>>>

export function assertGitLabProviderOperation(
  deliveryOperation: DeliveryPolicyOperation,
  providerOperation: GitLabProviderOperation
): void {
  const expectedProviderOperation = Object.entries(providerOperationByDeliveryOperation).find(
    ([candidate]) => candidate === deliveryOperation
  )?.[1]

  if (expectedProviderOperation === undefined)
    throw new GitLabDeliveryError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      `GitLab does not certify provider operation for delivery operation ${deliveryOperation}`
    )

  if (expectedProviderOperation !== providerOperation)
    throw new GitLabDeliveryError(
      'PROVIDER_OPERATION_MISMATCH',
      `GitLab ${deliveryOperation} cannot execute provider operation ${providerOperation}`
    )
}

export function gitlabProviderOperationForDeliveryOperation(
  deliveryOperation: DeliveryPolicyOperation
): GitLabProviderOperation {
  const operation = Object.entries(providerOperationByDeliveryOperation).find(
    ([candidate]) => candidate === deliveryOperation
  )?.[1]

  if (operation === undefined)
    throw new GitLabDeliveryError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      `GitLab does not certify provider operation for delivery operation ${deliveryOperation}`
    )

  return operation
}

export interface DeclaredGitLabProject {
  readonly rowId: string
  readonly hostClass: GitLabHostClass
  readonly host: string
  readonly projectId: string
  readonly owner: string
  readonly repositoryName: string
  readonly adapterVersion: string
  readonly accountScopeDigest: string
  readonly apiBaseUrl: string
}

export interface GitLabDeliveryExpectation {
  readonly operation: GitLabProviderOperation
  readonly deliveryOperation: DeliveryPolicyOperation
  readonly projectId: string
  readonly host: string
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly sourceSha?: string
  readonly targetSha?: string
  readonly mergeRequestIid?: string
  readonly title?: string
  readonly effectMarker: string
}

export interface GitLabProviderObservation {
  readonly operation: GitLabProviderOperation
  readonly projectId: string
  readonly host: string
  readonly providerObjectId?: string
  readonly mergeRequestIid?: string
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly sourceSha?: string
  readonly targetSha?: string
  readonly effectMarker?: string
  readonly resultingSha?: string
}

type GitLabIdentityPin = 'sourceBranch' | 'targetBranch' | 'sourceSha' | 'targetSha' | 'mergeRequestIid'

const branchIdentityPins = ['sourceBranch', 'targetSha'] as const

const mergeRequestIdentityPins = ['sourceBranch', 'targetBranch', 'sourceSha', 'targetSha'] as const

const existingMergeRequestIdentityPins = [...mergeRequestIdentityPins, 'mergeRequestIid'] as const

export function gitLabIdentityPinsForOperation(operation: GitLabProviderOperation): readonly GitLabIdentityPin[] {
  switch (operation) {
    case 'create_branch':
    case 'update_branch':
      return branchIdentityPins
    case 'create_merge_request':
      return mergeRequestIdentityPins
    case 'update_merge_request':
    case 'request_review':
    case 'record_review':
    case 'update_description':
    case 'reply_discussion':
    case 'set_draft_state':
    case 'set_merge_request_state':
    case 'enqueue_merge_train':
    case 'delete_merged_branch':
    case 'merge_merge_request':
    case 'revert_merge_request':
      return existingMergeRequestIdentityPins
    case 'reconcile':
      return mergeRequestIdentityPins
    case 'read_checks':
    case 'publish_commit_status':
      return ['sourceBranch', 'sourceSha']
    case 'conflict':
      return existingMergeRequestIdentityPins
  }
}

export function normalizeGitLabDeliveryExpectation(
  expectation: GitLabDeliveryExpectation,
  attempt: Pick<DeliveryAttempt, 'source' | 'target'>
): GitLabDeliveryExpectation {
  return {
    ...expectation,
    sourceBranch: expectation.sourceBranch ?? attempt.source.ref,
    targetBranch: expectation.targetBranch ?? attempt.target.ref,
    sourceSha: expectation.sourceSha ?? attempt.source.sha,
    targetSha: expectation.targetSha ?? attempt.target.sha
  }
}

function hasGitLabIdentityPins(
  value: GitLabDeliveryExpectation | GitLabProviderObservation,
  operation: GitLabProviderOperation
): boolean {
  return gitLabIdentityPinsForOperation(operation).every(pin => {
    const candidate = value[pin]

    return RuntimeType.isString(candidate) && candidate.length > 0
  })
}

export class GitLabDeliveryError extends Data.TaggedError('GitLabDeliveryError')<{
  readonly code: string
  readonly message: string
}> {
  constructor(code: string, message: string) {
    super({ code, message: `${code}: ${message}` })
  }
}

const shaPattern = /^[a-fA-F0-9]{7,64}$/

const hostPattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/

export function isDeclaredGitLabHost(input: Pick<DeclaredGitLabProject, 'hostClass' | 'host'>): boolean {
  const host = input.host.toLowerCase()

  if (!hostPattern.test(host)) return false

  return input.hostClass === 'gitlab_com' ? host === 'gitlab.com' : host !== 'gitlab.com'
}

export function assertDeclaredGitLabProject(project: DeclaredGitLabProject): void {
  if (!isDeclaredGitLabHost(project))
    throw new GitLabDeliveryError('UNDECLARED_GITLAB_HOST', 'The provider host is not covered by its certification row')

  if (!project.projectId.trim() || !project.rowId.trim() || !project.adapterVersion.trim())
    throw new GitLabDeliveryError('INVALID_GITLAB_PROJECT', 'A declared project requires stable identity fields')

  if (!shaPattern.test(project.accountScopeDigest))
    throw new GitLabDeliveryError('INVALID_ACCOUNT_SCOPE', 'The account scope must be a SHA-256 digest')
  let apiBase: URL

  try {
    apiBase = new URL(project.apiBaseUrl)
  } catch {
    throw new GitLabDeliveryError('INVALID_GITLAB_API_BASE', 'The GitLab API base URL is invalid')
  }

  if (
    apiBase.protocol !== 'https:' ||
    apiBase.username.length > 0 ||
    apiBase.password.length > 0 ||
    apiBase.search.length > 0 ||
    apiBase.hash.length > 0 ||
    apiBase.hostname.toLowerCase() !== project.host.toLowerCase() ||
    !apiBase.pathname.replace(/\/$/, '').endsWith('/api/v4')
  )
    throw new GitLabDeliveryError(
      'INVALID_GITLAB_API_BASE',
      'The GitLab API base must be HTTPS and match the declared host'
    )
}

export function assertSafeGitLabRef(ref: string): void {
  const parts = ref.split('/')

  if (
    !ref ||
    ref.length > 255 ||
    ref === '@' ||
    ref.startsWith('/') ||
    ref.endsWith('/') ||
    ref.endsWith('.') ||
    ref.includes('..') ||
    ref.includes('\\') ||
    ref.includes('@{') ||
    ref.includes(' ') ||
    ref.includes('~') ||
    ref.includes('^') ||
    ref.includes(':') ||
    ref.includes('?') ||
    ref.includes('*') ||
    ref.includes('[') ||
    Array.from(ref).some(character => (character.codePointAt(0) ?? 0) < 32 || character.codePointAt(0) === 127) ||
    parts.some(part => !part || part.startsWith('.') || part.endsWith('.lock'))
  )
    throw new GitLabDeliveryError('UNSAFE_BRANCH_NAME', 'The GitLab ref contains traversal or control characters')
}

function assertGitLabDeliveryPolicy(policy: DeliveryPolicy): void {
  if (policy.repositoryIdentity.provider !== 'gitlab')
    throw new GitLabDeliveryError('PROVIDER_MISMATCH', 'GitLab delivery requires a GitLab RepoBinding')

  if (policy.providerHostClass !== 'gitlab_com' && policy.providerHostClass !== 'gitlab_self_managed')
    throw new GitLabDeliveryError('HOST_CLASS_MISMATCH', 'GitLab delivery requires a declared GitLab host class')

  if (policy.topology === 'epic_integration' && policy.integrationBranch === undefined)
    throw new GitLabDeliveryError('INTEGRATION_BRANCH_REQUIRED', 'Epic delivery requires an integration branch')
}

export function assertGitLabDeliveryTarget(input: {
  readonly policy: DeliveryPolicy
  readonly operation: DeliveryPolicyOperation
  readonly targetBranch: string
}): void {
  assertGitLabDeliveryPolicy(input.policy)
  const finalOperation = input.operation === 'create_final_change_request' || input.operation === 'merge_final'
  const integrationBranch = input.policy.integrationBranch
  let expected = input.policy.defaultBranch.ref

  if (!finalOperation && input.policy.topology === 'epic_integration') {
    if (integrationBranch === undefined)
      throw new GitLabDeliveryError('INTEGRATION_BRANCH_REQUIRED', 'Epic delivery requires an integration branch')
    expected = integrationBranch.ref ?? integrationBranch.generatedRefTemplate
  }

  if (input.targetBranch !== expected)
    throw new GitLabDeliveryError(
      'TARGET_MISMATCH',
      `GitLab ${input.operation} must target the policy branch ${expected}`
    )
}

export function gitLabRequestMarker(input: { readonly effectKey: string; readonly policyDigest: string }): string {
  if (!input.effectKey || !input.policyDigest)
    throw new GitLabDeliveryError('MISSING_EFFECT_IDENTITY', 'Effect identity is required')

  return `kitman-ee-v1-${canonicalSha256({ contract: 'gitlab-delivery.v1', effectKey: input.effectKey, policyDigest: input.policyDigest })}`
}

export function classifyGitLabProviderObservation(
  expected: GitLabDeliveryExpectation,
  observed: GitLabProviderObservation | null
): GitLabObservationClassification {
  if (observed === null) return 'not_found'

  if (
    observed.operation !== expected.operation ||
    observed.projectId !== expected.projectId ||
    observed.host.toLowerCase() !== expected.host.toLowerCase() ||
    !hasGitLabIdentityPins(expected, expected.operation) ||
    !hasGitLabIdentityPins(observed, expected.operation)
  )
    return 'found_conflict'
  const markerRequired = expected.operation !== 'create_branch' && expected.operation !== 'update_branch'

  if (markerRequired && expected.effectMarker !== observed.effectMarker) return 'found_conflict'

  if (expected.operation === 'merge_merge_request' || expected.operation === 'revert_merge_request') {
    if (observed.resultingSha === undefined || !shaPattern.test(observed.resultingSha)) return 'found_conflict'
  }

  for (const pin of gitLabIdentityPinsForOperation(expected.operation)) {
    const expectedValue = expected[pin]
    const observedValue = observed[pin]

    if (
      expectedValue === undefined ||
      observedValue === undefined ||
      (pin.endsWith('Sha')
        ? expectedValue.toLowerCase() !== observedValue.toLowerCase()
        : expectedValue !== observedValue)
    )
      return 'found_conflict'
  }

  return 'found_same'
}

export function assertExactGitLabSha(expected: string, observed: string, kind: 'source' | 'target'): void {
  if (!shaPattern.test(expected) || !shaPattern.test(observed) || expected.toLowerCase() !== observed.toLowerCase())
    throw new GitLabDeliveryError(`${kind.toUpperCase()}_SHA_MISMATCH`, `GitLab ${kind} SHA is not the pinned commit`)
}

export type GitLabProviderEvidence = { readonly [key: string]: JsonValue }

export function safeGitLabProviderEvidence<Evidence extends GitLabProviderEvidence>(input: Evidence): Evidence {
  const forbidden = /^(raw|body|response|payload|diff|patch|stdout|stderr|token|secret|password|authorization|cookie)/i

  for (const [key, value] of Object.entries(input)) {
    if (forbidden.test(key))
      throw new GitLabDeliveryError('UNSAFE_PROVIDER_EVIDENCE', `Provider evidence field ${key} is not allowed`)

    if (RuntimeType.isString(value) && value.length > 2048)
      throw new GitLabDeliveryError('UNSAFE_PROVIDER_EVIDENCE', `Provider evidence field ${key} is too large`)
  }

  return input
}
