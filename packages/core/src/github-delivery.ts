import * as Data from 'effect/Data'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import { canonicalSha256 } from './loop-version'
import type { DeliveryAttempt, DeliveryPolicy, DeliveryPolicyOperation } from './delivery-policy'

export const GitHubProviderOperations = [
  'create_branch',
  'update_branch',
  'create_pull_request',
  'update_pull_request',
  'read_checks',
  'request_review',
  'record_review',
  'update_description',
  'reply_review_thread',
  'set_draft_state',
  'publish_check_run',
  'set_pull_request_state',
  'enqueue_pull_request',
  'delete_merged_branch',
  'merge_pull_request',
  'reconcile',
  'conflict'
] as const

type GitHubProviderOperation = (typeof GitHubProviderOperations)[number]

type GitHubHostClass = 'github_com' | 'github_enterprise_server'

type GitHubObservationClassification = 'found_same' | 'not_found' | 'found_conflict'

const providerOperationByDeliveryOperation = {
  create_branch: 'create_branch',
  push_commit: 'update_branch',
  create_change_request: 'create_pull_request',
  update_target: 'update_pull_request',
  request_review: 'request_review',
  record_review: 'record_review',
  update_description: 'update_description',
  reply_review_thread: 'reply_review_thread',
  set_draft_state: 'set_draft_state',
  publish_check: 'publish_check_run',
  set_change_request_state: 'set_pull_request_state',
  enqueue_merge_queue: 'enqueue_pull_request',
  delete_merged_branch: 'delete_merged_branch',
  merge_intermediate: 'merge_pull_request',
  create_final_change_request: 'create_pull_request',
  merge_final: 'merge_pull_request',
  reconcile: 'reconcile'
} satisfies Readonly<Partial<Record<DeliveryPolicyOperation, GitHubProviderOperation>>>

export function assertGitHubProviderOperation(
  deliveryOperation: DeliveryPolicyOperation,
  providerOperation: GitHubProviderOperation
): void {
  const expectedProviderOperation = Object.entries(providerOperationByDeliveryOperation).find(
    ([operation]) => operation === deliveryOperation
  )?.[1]

  if (expectedProviderOperation === undefined)
    throw new GitHubDeliveryError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      `GitHub does not certify provider operation for delivery operation ${deliveryOperation}`
    )

  if (expectedProviderOperation !== providerOperation)
    throw new GitHubDeliveryError(
      'PROVIDER_OPERATION_MISMATCH',
      `GitHub ${deliveryOperation} cannot execute provider operation ${providerOperation}`
    )
}

export function githubProviderOperationForDeliveryOperation(
  deliveryOperation: DeliveryPolicyOperation
): GitHubProviderOperation {
  const operation = Object.entries(providerOperationByDeliveryOperation).find(
    ([candidate]) => candidate === deliveryOperation
  )?.[1]

  if (operation === undefined)
    throw new GitHubDeliveryError(
      'UNSUPPORTED_PROVIDER_OPERATION',
      `GitHub does not certify provider operation for delivery operation ${deliveryOperation}`
    )

  return operation
}

export interface DeclaredGitHubRepository {
  readonly rowId: string
  readonly hostClass: GitHubHostClass
  readonly host: string
  readonly repositoryId: string
  readonly owner: string
  readonly repositoryName: string
  readonly adapterVersion: string
  readonly apiVersion: string
  readonly accountScopeDigest: string
  readonly apiBaseUrl: string
}

export interface GitHubDeliveryExpectation {
  readonly operation: GitHubProviderOperation
  readonly deliveryOperation: DeliveryPolicyOperation
  readonly repositoryId: string
  readonly host: string
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly sourceSha?: string
  readonly targetSha?: string
  readonly pullRequestNumber?: string
  readonly title?: string
  readonly effectMarker: string
}

export interface GitHubProviderObservation {
  readonly operation: GitHubProviderOperation
  readonly repositoryId: string
  readonly host: string
  readonly providerObjectId?: string
  readonly pullRequestNumber?: string
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly sourceSha?: string
  readonly targetSha?: string
  readonly effectMarker?: string
  readonly resultingSha?: string
}

type GitHubIdentityPin = 'sourceBranch' | 'targetBranch' | 'sourceSha' | 'targetSha' | 'pullRequestNumber'

const branchIdentityPins = ['sourceBranch', 'targetSha'] as const

const pullRequestIdentityPins = ['sourceBranch', 'targetBranch', 'sourceSha', 'targetSha'] as const

const existingPullRequestIdentityPins = [...pullRequestIdentityPins, 'pullRequestNumber'] as const

export function githubIdentityPinsForOperation(operation: GitHubProviderOperation): readonly GitHubIdentityPin[] {
  switch (operation) {
    case 'create_branch':
    case 'update_branch':
      return branchIdentityPins
    case 'create_pull_request':
      return pullRequestIdentityPins
    case 'update_pull_request':
    case 'request_review':
    case 'record_review':
    case 'update_description':
    case 'reply_review_thread':
    case 'set_draft_state':
    case 'set_pull_request_state':
    case 'enqueue_pull_request':
    case 'delete_merged_branch':
    case 'merge_pull_request':
      return existingPullRequestIdentityPins
    case 'publish_check_run':
      return ['sourceBranch', 'sourceSha']
    case 'reconcile':
      return pullRequestIdentityPins
    case 'read_checks':
      return ['sourceBranch', 'sourceSha']
    case 'conflict':
      return existingPullRequestIdentityPins
  }
}

export function normalizeGitHubDeliveryExpectation(
  expectation: GitHubDeliveryExpectation,
  attempt: Pick<DeliveryAttempt, 'source' | 'target'>
): GitHubDeliveryExpectation {
  return {
    ...expectation,
    sourceBranch: expectation.sourceBranch ?? attempt.source.ref,
    targetBranch: expectation.targetBranch ?? attempt.target.ref,
    sourceSha: expectation.sourceSha ?? attempt.source.sha,
    targetSha: expectation.targetSha ?? attempt.target.sha
  }
}

function hasGitHubIdentityPins(
  value: GitHubDeliveryExpectation | GitHubProviderObservation,
  operation: GitHubProviderOperation
): boolean {
  return githubIdentityPinsForOperation(operation).every(pin => {
    const candidate = value[pin]

    return RuntimeType.isString(candidate) && candidate.length > 0
  })
}

function isGitHubSha<ValueType>(value: ValueType): value is ValueType & string {
  return RuntimeType.isString(value) && shaPattern.test(value)
}

function hasValidGitHubShaPins(
  value: GitHubDeliveryExpectation | GitHubProviderObservation,
  operation: GitHubProviderOperation
): boolean {
  return githubIdentityPinsForOperation(operation)
    .filter(pin => pin.endsWith('Sha'))
    .every(pin => isGitHubSha(value[pin]))
}

function requiresResultingSha(operation: GitHubProviderOperation): boolean {
  return operation === 'update_branch' || operation === 'merge_pull_request'
}

export class GitHubDeliveryError extends Data.TaggedError('GitHubDeliveryError')<{
  readonly code: string
  readonly message: string
}> {
  constructor(code: string, message: string) {
    super({ code, message: `${code}: ${message}` })
  }
}

const shaPattern = /^(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})$/

const digestPattern = /^[a-f0-9]{64}$/

const hostPattern = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/

export function isDeclaredGitHubHost(input: Pick<DeclaredGitHubRepository, 'hostClass' | 'host'>): boolean {
  const host = input.host.toLowerCase()

  if (!hostPattern.test(host)) return false

  return input.hostClass === 'github_com' ? host === 'github.com' : host !== 'github.com'
}

export function assertDeclaredGitHubRepository(repository: DeclaredGitHubRepository): void {
  if (!isDeclaredGitHubHost(repository))
    throw new GitHubDeliveryError('UNDECLARED_GITHUB_HOST', 'The provider host is not covered by its certification row')

  if (!repository.repositoryId.trim() || !repository.rowId.trim() || !repository.adapterVersion.trim())
    throw new GitHubDeliveryError('INVALID_GITHUB_REPOSITORY', 'A declared repository requires stable identity fields')

  if (!repository.apiVersion.trim())
    throw new GitHubDeliveryError('INVALID_GITHUB_API_VERSION', 'A declared repository requires an API version')

  if (!digestPattern.test(repository.accountScopeDigest))
    throw new GitHubDeliveryError('INVALID_ACCOUNT_SCOPE', 'The account scope must be a lowercase SHA-256 digest')
  let apiBase: URL

  try {
    apiBase = new URL(repository.apiBaseUrl)
  } catch {
    throw new GitHubDeliveryError('INVALID_GITHUB_API_BASE', 'The GitHub API base URL is invalid')
  }

  const expectedPath = repository.host.toLowerCase() === 'github.com' ? '' : '/api/v3'

  if (
    apiBase.protocol !== 'https:' ||
    apiBase.username.length > 0 ||
    apiBase.password.length > 0 ||
    apiBase.search.length > 0 ||
    apiBase.hash.length > 0 ||
    (repository.host.toLowerCase() === 'github.com'
      ? apiBase.hostname.toLowerCase() !== 'api.github.com'
      : apiBase.hostname.toLowerCase() !== repository.host.toLowerCase()) ||
    apiBase.pathname.replace(/\/$/, '') !== expectedPath
  )
    throw new GitHubDeliveryError(
      'INVALID_GITHUB_API_BASE',
      'The GitHub API base must be HTTPS and match the declared host'
    )
}

export function assertSafeGitHubRef(ref: string): void {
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
    throw new GitHubDeliveryError('UNSAFE_BRANCH_NAME', 'The GitHub ref contains traversal or control characters')
}

export function githubRepositoryPath(repository: Pick<DeclaredGitHubRepository, 'owner' | 'repositoryName'>): string {
  if (
    !repository.owner ||
    !repository.repositoryName ||
    repository.owner.includes('..') ||
    repository.repositoryName.includes('..') ||
    repository.owner.includes('/') ||
    repository.repositoryName.includes('/')
  )
    throw new GitHubDeliveryError('INVALID_REPOSITORY_PATH', 'GitHub owner and repository names are invalid')

  return `${repository.owner}/${repository.repositoryName}`
}

function assertGitHubDeliveryPolicy(policy: DeliveryPolicy): void {
  if (policy.repositoryIdentity.provider !== 'github')
    throw new GitHubDeliveryError('PROVIDER_MISMATCH', 'GitHub delivery requires a GitHub RepoBinding')

  if (policy.providerHostClass !== 'github_com' && policy.providerHostClass !== 'github_enterprise_server')
    throw new GitHubDeliveryError('HOST_CLASS_MISMATCH', 'GitHub delivery requires a declared GitHub host class')

  const policyHost = RuntimeType.isString(policy.repositoryIdentity.host)
    ? policy.repositoryIdentity.host.toLowerCase()
    : undefined

  if (
    policyHost !== undefined &&
    ((policy.providerHostClass === 'github_com' && policyHost !== 'github.com') ||
      (policy.providerHostClass === 'github_enterprise_server' && policyHost === 'github.com'))
  )
    throw new GitHubDeliveryError('HOST_CLASS_MISMATCH', 'GitHub policy host does not match its certification class')

  if (policy.topology === 'epic_integration' && policy.integrationBranch === undefined)
    throw new GitHubDeliveryError('INTEGRATION_BRANCH_REQUIRED', 'Epic delivery requires an integration branch')
}

export function assertGitHubDeliveryTarget(input: {
  readonly policy: DeliveryPolicy
  readonly operation: DeliveryPolicyOperation
  readonly targetBranch: string
}): void {
  assertGitHubDeliveryPolicy(input.policy)
  const finalOperation = input.operation === 'create_final_change_request' || input.operation === 'merge_final'
  let expected = input.policy.defaultBranch.ref

  if (!finalOperation && input.policy.topology === 'epic_integration') {
    const integrationBranch = input.policy.integrationBranch

    if (integrationBranch === undefined)
      throw new GitHubDeliveryError('INTEGRATION_BRANCH_REQUIRED', 'Epic delivery requires an integration branch')
    expected = integrationBranch.ref ?? integrationBranch.generatedRefTemplate
  }

  if (input.targetBranch !== expected)
    throw new GitHubDeliveryError(
      'TARGET_MISMATCH',
      `GitHub ${input.operation} must target the policy branch ${expected}`
    )
}

export function githubRequestMarker(input: { readonly effectKey: string; readonly policyDigest: string }): string {
  if (!input.effectKey || !input.policyDigest)
    throw new GitHubDeliveryError('MISSING_EFFECT_IDENTITY', 'Effect identity is required')

  return `kitman-ee-v1-${canonicalSha256({ contract: 'github-delivery.v1', effectKey: input.effectKey, policyDigest: input.policyDigest })}`
}

export function classifyGitHubProviderObservation(
  expected: GitHubDeliveryExpectation,
  observed: GitHubProviderObservation | null
): GitHubObservationClassification {
  if (observed === null) return 'not_found'

  if (
    observed.operation !== expected.operation ||
    observed.repositoryId !== expected.repositoryId ||
    observed.host.toLowerCase() !== expected.host.toLowerCase() ||
    !hasGitHubIdentityPins(expected, expected.operation) ||
    !hasGitHubIdentityPins(observed, expected.operation) ||
    !hasValidGitHubShaPins(expected, expected.operation) ||
    !hasValidGitHubShaPins(observed, expected.operation)
  )
    return 'found_conflict'
  const markerRequired = expected.operation !== 'create_branch' && expected.operation !== 'update_branch'

  if (markerRequired && (!expected.effectMarker || expected.effectMarker !== observed.effectMarker))
    return 'found_conflict'

  if (requiresResultingSha(expected.operation) && !isGitHubSha(observed.resultingSha)) return 'found_conflict'
  const resultingSha = observed.resultingSha

  if (
    expected.operation === 'update_branch' &&
    (!isGitHubSha(expected.sourceSha) ||
      resultingSha === undefined ||
      expected.sourceSha.toLowerCase() !== resultingSha.toLowerCase())
  )
    return 'found_conflict'

  for (const pin of githubIdentityPinsForOperation(expected.operation)) {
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

export function assertExactGitHubSha(expected: string, observed: string, kind: 'source' | 'target'): void {
  if (!shaPattern.test(expected) || !shaPattern.test(observed) || expected.toLowerCase() !== observed.toLowerCase())
    throw new GitHubDeliveryError(`${kind.toUpperCase()}_SHA_MISMATCH`, `GitHub ${kind} SHA is not the pinned commit`)
}

export type GitHubProviderEvidence = { readonly [key: string]: JsonValue }

export function safeGitHubProviderEvidence<Evidence extends GitHubProviderEvidence>(input: Evidence): Evidence {
  const forbidden = /^(raw|body|response|payload|diff|patch|stdout|stderr|token|secret|password|authorization|cookie)/i

  const allowed = new Set([
    'operation',
    'repositoryId',
    'host',
    'providerObjectId',
    'pullRequestNumber',
    'sourceBranch',
    'targetBranch',
    'sourceSha',
    'targetSha',
    'effectMarker',
    'resultingSha'
  ])

  for (const [key, value] of Object.entries(input)) {
    if (forbidden.test(key) || !allowed.has(key))
      throw new GitHubDeliveryError('UNSAFE_PROVIDER_EVIDENCE', `Provider evidence field ${key} is not allowed`)

    if (RuntimeType.isString(value) && value.length > 2048)
      throw new GitHubDeliveryError('UNSAFE_PROVIDER_EVIDENCE', `Provider evidence field ${key} is too large`)

    if (RuntimeType.isObject(value) && value !== null)
      throw new GitHubDeliveryError('UNSAFE_PROVIDER_EVIDENCE', `Provider evidence field ${key} is not scalar`)
  }

  return input
}
