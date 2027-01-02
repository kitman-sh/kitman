import { guard } from '@kitman/core/schema'
import { currentDate, earlierDate, toDate } from '@kitman/core/time'
import { emitChangeRequestMergedSignalsIn } from '@kitman/application'
import * as RuntimeType from '@kitman/core/runtime-type'
import { isUniqueConstraintError } from '../infra/db'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import {
  ChangeRequestProviderMetadata as ChangeRequestProviderMetadataSchema,
  canonicalSha256,
  ChangeRequestReviewProviderActionRef,
  createId,
  ForgeLabels,
  forgeReviewActionKinds,
  forgeReviewOutcome,
  getProcessTelemetry,
  LiveEventTypes,
  SafeProviderMetadataPattern,
  UnsafeProviderContentPattern,
  type ChangeRequestProvider,
  type ChangeRequestProviderMetadata,
  type ChangeRequestProviderWebhookReceipt,
  type ChangeRequestStatus,
  type LiveEvent,
  type LiveEventPayload,
  type ProviderChangeRequestWebhookEvent,
  type TriggerIngress,
  type ActorType,
  type Event
} from '@kitman/core'
import {
  announceDelivery,
  ChangeRequestTasks,
  enqueueChangeRequestDiffStatsIn,
  type EventAdmission,
  EventService,
  type ForgeDelivery,
  inheritApproval,
  inheritOnMerge,
  type InheritedApproval,
  mergedAfter,
  mergedDeliveryOf,
  observedChangeRequest,
  recordDeliveryEventsIn,
  recordedDeliveryEvents,
  ReleaseRecords,
  unannounced
} from '@kitman/application'
import { Notifications, TaskKeys, TaskProgress } from '@kitman/tasks/application'
import {
  changeRequestObservations,
  changeRequestReviews,
  changeRequests,
  integrations,
  liveEvents as liveEventsTable,
  repoBindings,
  taskLinks,
  tasks
} from '@kitman/db'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import { BadRequestError, ForbiddenError, NotFoundError, toApiError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { CredentialEncryptionService } from './credential-encryption.service'
import { announceInherited, forgeHistory, readMergeParents } from './approved-revisions'
import { askMerge, changeRequestForgeClient } from './change-request-forge-client'
import { ForgeConnectionService } from './forge-connection.service'
import type { EncryptedCredentialPayload } from './credential-encryption.service'
import { assertChangeRequestProviderPath } from './change-request-provider-url'
import { createDomainChangeModule } from './domain-change'
import { LiveEventService } from './live-event.service'
import {
  concerns,
  type DeliveryHeaders,
  forgeDeliveryEvents,
  ingestDelivery,
  type WebhookSecret
} from '../forge-gateway/webhooks'
import { forgeProvider } from '../forge-gateway/provider'
import { publishedRelease } from '../forge-gateway/release-webhooks'
import { gitlabChecking, mergeRevision as landedRevision, squashed } from '../forge-gateway/refresh'
import type { EventAction, ForgeEvent } from 'forges'

export type ChangeRequestProviderWebhookHeaders = DeliveryHeaders

export interface ChangeRequestProviderWebhookInput {
  readonly workspaceId: string
  /** Set when the delivery already names its connection, as a GitHub App installation does. */
  readonly connectionId?: string
  /** The secret of the GitLab webhook Kitman made, checked in place of the connection's own. */
  readonly bindingWebhookSecret?: string
  /** The RepoBinding whose own webhook received the delivery; it only counts for that repository. */
  readonly repoBindingId?: string
  readonly provider: ChangeRequestProvider
  readonly host?: string
  readonly headers: ChangeRequestProviderWebhookHeaders
  readonly bodyBytes: Uint8Array
  readonly bodyText: string
  readonly payload: unknown
}

interface ChangeRequestProviderServiceValue {
  readonly receiveWebhook: (
    input: ChangeRequestProviderWebhookInput
  ) => Effect.Effect<ChangeRequestProviderWebhookReceipt, Error>
}

export class ChangeRequestProviderService extends Context.Service<
  ChangeRequestProviderService,
  ChangeRequestProviderServiceValue
>()('ChangeRequestProviderService') {}

type ChangeRequestProviderDb = Pick<DbValue, 'select' | 'insert'>

type ChangeRequestRow = typeof changeRequests.$inferSelect

type IntegrationRow = typeof integrations.$inferSelect

interface NormalizedChangeRequestWebhook {
  readonly event: ProviderChangeRequestWebhookEvent
  readonly provider: ChangeRequestProvider
  readonly host: string
  readonly owner: string
  readonly repositoryName: string
  readonly providerRepositoryId: string
  readonly externalId: string
  readonly url: string
  readonly title?: string
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly status?: ChangeRequestStatus
  readonly draft?: boolean
  readonly providerMetadata: ChangeRequestProviderMetadata
  /** The commit a merge the delivery reports left on the target branch, where the delivery names it. */
  readonly mergeRevision?: string
  /** Why the forge took it out of its merge queue, when this delivery says it did. */
  readonly dequeued?: string
  /** When a merge the delivery reports happened, where the delivery says. */
  readonly mergedAt?: Date
  /** By when a merge the delivery reports had happened, where it dates only its report of it. */
  readonly mergedBefore?: Date
  /** Whether a check delivery reports a whole pipeline (a GitLab pipeline, a GitHub check suite) or one of its jobs. */
  readonly checkScope?: 'pipeline' | 'job'
  /** The account whose review the delivery reports, and the forge's id for that review when it names one. */
  readonly reviewer?: { readonly accountId: string; readonly bot: boolean; readonly reviewId?: string }
  readonly feedback: {
    readonly sourceSha?: string
    readonly bot: boolean
    readonly codeChanging: boolean
  }
}

type CompleteChangeRequestWebhook = NormalizedChangeRequestWebhook & {
  readonly title: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly status: ChangeRequestStatus
  readonly draft: boolean
}

const ProviderMetadataValidator = guard(ChangeRequestProviderMetadataSchema)

const SafeHeaderPattern = new RegExp(SafeProviderMetadataPattern)

const UnsafeProviderContent = new RegExp(UnsafeProviderContentPattern)

const ControlCharacterPattern = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(31)}${String.fromCharCode(127)}]`
)

const ShaPattern = /^[a-fA-F0-9]{7,64}$/

const providerWebhookTelemetry = getProcessTelemetry('kitman-api')

function objectValue<ValueType>(value: ValueType): RuntimeType.StructuredObject | undefined {
  // SAFETY: isObject plus the null check above establish a structured object.
  return RuntimeType.isObject(value) && value !== null ? (value as RuntimeType.StructuredObject) : undefined
}

function property<ValueObject extends object>(
  value: ValueObject | undefined,
  key: string
): RuntimeType.StructuredValue {
  if (!value || !(key in value)) return undefined

  return Object.getOwnPropertyDescriptor(value, key)?.value
}

function stringProperty<ValueObject extends object>(value: ValueObject | undefined, key: string) {
  const candidate = property(value, key)

  return RuntimeType.isString(candidate) && candidate.length > 0 ? candidate : undefined
}

function booleanProperty<ValueObject extends object>(value: ValueObject | undefined, key: string) {
  const candidate = property(value, key)

  return RuntimeType.isBoolean(candidate) ? candidate : undefined
}

function numberOrStringProperty<ValueObject extends object>(value: ValueObject | undefined, key: string) {
  const candidate = property(value, key)

  if (RuntimeType.isNumber(candidate) && Number.isInteger(candidate)) return String(candidate)

  return RuntimeType.isString(candidate) && candidate.length > 0 ? candidate : undefined
}

function safeHeaderValue(value: string | undefined, fallback: string) {
  if (value !== undefined && SafeHeaderPattern.test(value)) return value

  return fallback
}

function optionalSafeHeaderValue(value: string | undefined) {
  return value !== undefined && SafeHeaderPattern.test(value) ? value : undefined
}

function defaultProviderHost(provider: ChangeRequestProvider) {
  return provider === 'github' ? 'github.com' : 'gitlab.com'
}

function integrationHost(row: IntegrationRow) {
  return stringProperty(objectValue(row.settingsJson), 'host')
}

function providerHost(input: ChangeRequestProviderWebhookInput, integration: IntegrationRow) {
  const configuredHost = integrationHost(integration)

  if (
    input.host !== undefined &&
    configuredHost !== undefined &&
    input.host.toLowerCase() !== configuredHost.toLowerCase()
  ) {
    throw new BadRequestError('Provider webhook host must match integration host')
  }

  return input.host ?? configuredHost ?? defaultProviderHost(input.provider)
}

function repositoryParts(pathWithNamespace: string | undefined) {
  if (pathWithNamespace === undefined) return
  const parts = pathWithNamespace.split('/').filter(part => part.length > 0)

  if (parts.length < 2) return
  const repositoryName = parts[parts.length - 1]
  const ownerParts = parts.slice(0, -1)

  if (repositoryName === undefined || ownerParts.length === 0) return

  return { owner: ownerParts.join('/'), repositoryName }
}

function normalizeSha(value: string | undefined) {
  return value !== undefined && ShaPattern.test(value) ? value : undefined
}

function providerActorIsBot(root: RuntimeType.StructuredObject | undefined) {
  const attributes = objectValue(property(root, 'object_attributes'))

  const candidates = [
    objectValue(property(root, 'sender')),
    objectValue(property(root, 'user')),
    objectValue(property(attributes, 'author'))
  ]

  return candidates.some(candidate => candidate !== undefined && isBotAccount(candidate))
}

function isBotAccount(account: RuntimeType.StructuredObject) {
  if (booleanProperty(account, 'bot') === true) return true
  const type = stringProperty(account, 'type')
  const username = stringProperty(account, 'username') ?? stringProperty(account, 'login')

  return type?.toLowerCase() === 'bot' || username?.toLowerCase().endsWith('[bot]') === true
}

function reviewerOf(account: RuntimeType.StructuredObject | undefined, reviewId?: string) {
  const accountId = numberOrStringProperty(account, 'id')

  if (account === undefined || accountId === undefined) return

  return { accountId, bot: isBotAccount(account), ...(reviewId === undefined ? undefined : { reviewId }) }
}

function providerFeedback(
  root: RuntimeType.StructuredObject | undefined,
  sourceSha: string | undefined,
  codeChanging: boolean
): NormalizedChangeRequestWebhook['feedback'] {
  return {
    ...(sourceSha === undefined ? undefined : { sourceSha }),
    bot: providerActorIsBot(root),
    codeChanging
  }
}

function normalizeTimestamp(value: string | undefined) {
  if (value === undefined) return
  const date = toDate(value)

  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function labelTitles<ValueType>(value: ValueType, labelKey: 'name' | 'title') {
  if (!Array.isArray(value)) return
  const labels: string[] = []

  for (const item of value) {
    const title = stringProperty(objectValue(item), labelKey)

    if (title !== undefined) labels.push(title)

    if (labels.length === 100) break
  }

  return labels.length === 0 ? undefined : labels
}

function assertProviderMetadata(value: ChangeRequestProviderMetadata) {
  if (!ProviderMetadataValidator(value)) throw new BadRequestError('ChangeRequest provider metadata is not safe')
}

function assertSafeProviderText(field: string, value: string, maxLength: number) {
  if (
    value.length === 0 ||
    value.length > maxLength ||
    ControlCharacterPattern.test(value) ||
    UnsafeProviderContent.test(value)
  ) {
    throw new BadRequestError(`Provider ChangeRequest ${field} is not safe`)
  }
}

function assertProviderUrl(
  input: Pick<NormalizedChangeRequestWebhook, 'provider' | 'host' | 'owner' | 'repositoryName' | 'url' | 'externalId'>
) {
  let parsed: URL

  try {
    parsed = new URL(input.url)
  } catch {
    throw new BadRequestError('Provider ChangeRequest URL must be a valid HTTP(S) URL')
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    throw new BadRequestError('Provider ChangeRequest URL must be HTTP(S)')

  if (parsed.username.length > 0 || parsed.password.length > 0)
    throw new BadRequestError('Provider ChangeRequest URL must not contain credentials')

  if (parsed.host.toLowerCase() !== input.host.toLowerCase())
    throw new BadRequestError('Provider ChangeRequest URL host must match integration host')

  if (parsed.search.length > 0 || parsed.hash.length > 0 || UnsafeProviderContent.test(input.url)) {
    throw new BadRequestError('Provider ChangeRequest URL must not contain query, fragment, or unsafe content')
  }

  assertChangeRequestProviderPath({
    provider: input.provider,
    owner: input.owner,
    repositoryName: input.repositoryName,
    pathname: parsed.pathname,
    externalId: input.externalId,
    errorSubject: 'Provider ChangeRequest'
  })
}

function assertNormalizedProviderStrings(input: NormalizedChangeRequestWebhook) {
  assertSafeProviderText('owner', input.owner, 255)
  assertSafeProviderText('repositoryName', input.repositoryName, 255)
  assertSafeProviderText('externalId', input.externalId, 120)

  if (input.title !== undefined) assertSafeProviderText('title', input.title, 240)

  if (input.sourceBranch !== undefined) assertSafeProviderText('sourceBranch', input.sourceBranch, 255)

  if (input.targetBranch !== undefined) assertSafeProviderText('targetBranch', input.targetBranch, 255)
}

function githubCheckState<CheckObject extends object>(check: CheckObject | undefined) {
  return stringProperty(check, 'conclusion') ?? stringProperty(check, 'status')
}

function normalizeGithubCheckWebhook<PayloadType>(
  payload: PayloadType,
  host: string
): NormalizedChangeRequestWebhook | undefined {
  const root = objectValue(payload)
  const check = objectValue(property(root, 'check_run')) ?? objectValue(property(root, 'check_suite'))

  if (check === undefined) return undefined
  const pullRequests = property(check, 'pull_requests')

  if (!Array.isArray(pullRequests) || pullRequests.length !== 1) return undefined
  const pullRequest = objectValue(pullRequests[0])
  const repository = objectValue(property(root, 'repository'))
  const fullName = stringProperty(repository, 'full_name')
  const repositoryPartsValue = repositoryParts(fullName)
  const externalId = numberOrStringProperty(pullRequest, 'number')

  const providerRepositoryId =
    numberOrStringProperty(repository, 'id') ?? stringProperty(repository, 'node_id') ?? fullName

  const checkState = githubCheckState(check)
  const checkHeadCommitSha = normalizeSha(stringProperty(check, 'head_sha'))

  const checkObservedAt = normalizeTimestamp(
    stringProperty(check, 'completed_at') ?? stringProperty(check, 'updated_at') ?? stringProperty(check, 'started_at')
  )

  if (
    repositoryPartsValue === undefined ||
    externalId === undefined ||
    providerRepositoryId === undefined ||
    checkState === undefined
  ) {
    throw new BadRequestError('GitHub check webhook is missing required shallow fields')
  }

  const normalized = {
    event: 'change_request_checks_changed',
    checkScope: property(root, 'check_run') === undefined ? 'pipeline' : 'job',
    provider: 'github',
    host,
    owner: repositoryPartsValue.owner,
    repositoryName: repositoryPartsValue.repositoryName,
    providerRepositoryId,
    externalId,
    url: `https://${host}/${repositoryPartsValue.owner}/${repositoryPartsValue.repositoryName}/pull/${externalId}`,
    providerMetadata: {
      checkState,
      ...(checkHeadCommitSha === undefined ? undefined : { checkHeadCommitSha }),
      ...(checkObservedAt === undefined ? undefined : { checkObservedAt })
    },
    feedback: providerFeedback(root, checkHeadCommitSha, false)
  } satisfies NormalizedChangeRequestWebhook

  assertProviderMetadata(normalized.providerMetadata)
  assertNormalizedProviderStrings(normalized)
  assertProviderUrl(normalized)

  return normalized
}

function githubStatus<PayloadObject extends object, PullRequestObject extends object>(
  payload: PayloadObject | undefined,
  pullRequest: PullRequestObject | undefined
): ChangeRequestStatus {
  // A review's delivery leaves out `merged`.
  if (booleanProperty(pullRequest, 'merged') === true || stringProperty(pullRequest, 'merged_at') !== undefined)
    return 'merged'

  if (stringProperty(payload, 'action') === 'closed' || stringProperty(pullRequest, 'state') === 'closed')
    return 'closed'

  return 'open'
}

function githubEvent<PayloadObject extends object, PullRequestObject extends object>(
  payload: PayloadObject | undefined,
  pullRequest: PullRequestObject | undefined
): ProviderChangeRequestWebhookEvent {
  const action = stringProperty(payload, 'action')

  if (action === 'opened' || action === 'reopened') return 'change_request_opened'

  if (action === 'ready_for_review') return 'change_request_ready_for_review'

  if (action === 'closed' && booleanProperty(pullRequest, 'merged') === true) return 'change_request_merged'

  return 'change_request_updated'
}

function normalizeGithubWebhook<PayloadType>(
  payload: PayloadType,
  host: string
): NormalizedChangeRequestWebhook | undefined {
  const root = objectValue(payload)
  const pullRequest = objectValue(property(root, 'pull_request'))

  if (pullRequest === undefined) return normalizeGithubCheckWebhook(payload, host)
  const repository = objectValue(property(root, 'repository'))
  const repositoryPartsValue = repositoryParts(stringProperty(repository, 'full_name'))

  if (repositoryPartsValue === undefined) throw new BadRequestError('GitHub webhook repository.full_name is required')
  const externalId = numberOrStringProperty(root, 'number') ?? numberOrStringProperty(pullRequest, 'number')

  const providerRepositoryId =
    numberOrStringProperty(repository, 'id') ??
    stringProperty(repository, 'node_id') ??
    stringProperty(repository, 'full_name')

  const url = stringProperty(pullRequest, 'html_url')
  const title = stringProperty(pullRequest, 'title')
  const head = objectValue(property(pullRequest, 'head'))
  const base = objectValue(property(pullRequest, 'base'))
  const sourceBranch = stringProperty(head, 'ref')
  const targetBranch = stringProperty(base, 'ref')

  if (
    externalId === undefined ||
    providerRepositoryId === undefined ||
    url === undefined ||
    title === undefined ||
    sourceBranch === undefined ||
    targetBranch === undefined
  ) {
    throw new BadRequestError('GitHub pull_request webhook is missing required shallow fields')
  }

  const headCommitSha = normalizeSha(stringProperty(head, 'sha'))
  const baseCommitSha = normalizeSha(stringProperty(base, 'sha'))
  const labels = labelTitles(property(pullRequest, 'labels'), 'name')
  const mergeable = booleanProperty(pullRequest, 'mergeable')
  const mergeState = stringProperty(pullRequest, 'mergeable_state')

  const forked = forkOf(
    numberOrStringProperty(objectValue(property(head, 'repo')), 'id'),
    numberOrStringProperty(objectValue(property(base, 'repo')), 'id')
  )

  const review = objectValue(property(root, 'review'))
  const reviewState = stringProperty(review, 'state')

  // A review is of the commit it names, which the pull request may have moved past.
  const reviewHeadCommitSha =
    reviewState === undefined ? undefined : (normalizeSha(stringProperty(review, 'commit_id')) ?? headCommitSha)

  const snapshotObservedAt = normalizeTimestamp(stringProperty(pullRequest, 'updated_at'))
  const reviewObservedAt = normalizeTimestamp(stringProperty(review, 'submitted_at'))
  const reviewer = reviewerOf(objectValue(property(review, 'user')), numberOrStringProperty(review, 'id'))

  const providerMetadata = {
    ...(headCommitSha === undefined ? undefined : { headCommitSha }),
    ...(baseCommitSha === undefined ? undefined : { baseCommitSha }),
    ...(labels === undefined ? undefined : { labels }),
    ...(mergeable === undefined ? undefined : { mergeable }),
    ...(mergeState === undefined ? undefined : { mergeState }),
    ...(forked === undefined ? undefined : { forked }),
    ...(reviewState === undefined ? undefined : { reviewState }),
    ...(reviewHeadCommitSha === undefined ? undefined : { reviewHeadCommitSha }),
    ...(snapshotObservedAt === undefined ? undefined : { snapshotObservedAt }),
    ...(reviewObservedAt === undefined ? undefined : { reviewObservedAt })
  }

  assertProviderMetadata(providerMetadata)
  const status = githubStatus(root, pullRequest)
  // GitHub names a test merge commit for a pull request it has not merged.
  const mergeRevision = status === 'merged' ? normalizeSha(stringProperty(pullRequest, 'merge_commit_sha')) : undefined
  const mergedAt = status === 'merged' ? normalizeTimestamp(stringProperty(pullRequest, 'merged_at')) : undefined

  const normalized = {
    event: githubEvent(root, pullRequest),
    provider: 'github',
    host,
    owner: repositoryPartsValue.owner,
    repositoryName: repositoryPartsValue.repositoryName,
    providerRepositoryId,
    externalId,
    url,
    title,
    sourceBranch,
    targetBranch,
    status,
    draft: booleanProperty(pullRequest, 'draft') ?? false,
    providerMetadata,
    ...(mergeRevision === undefined ? undefined : { mergeRevision }),
    ...(mergedAt === undefined ? undefined : { mergedAt: toDate(mergedAt) }),
    ...(stringProperty(root, 'action') === 'dequeued'
      ? { dequeued: stringProperty(root, 'reason') ?? 'unknown' }
      : undefined),
    ...(reviewer === undefined ? undefined : { reviewer }),
    feedback: providerFeedback(
      root,
      reviewHeadCommitSha ?? headCommitSha,
      reviewState === 'changes_requested' || reviewState === 'commented'
    )
  } satisfies NormalizedChangeRequestWebhook

  assertNormalizedProviderStrings(normalized)
  assertProviderUrl(normalized)

  return normalized
}

function gitlabStatus<AttributesObject extends object>(attributes: AttributesObject | undefined): ChangeRequestStatus {
  const action = stringProperty(attributes, 'action')
  const state = stringProperty(attributes, 'state')

  if (action === 'merge' || state === 'merged') return 'merged'

  if (action === 'close' || state === 'closed') return 'closed'

  return 'open'
}

/** The commit a GitLab merge left on its target; for a hook that names no commit and not whether it squashed, GitLab is asked. */
function gitlabMergeRevision<AttributesObject extends object>(
  attributes: AttributesObject | undefined,
  headCommitSha: string | undefined
) {
  return landedRevision({
    mergeSha:
      normalizeSha(stringProperty(attributes, 'merge_commit_sha')) ??
      normalizeSha(stringProperty(attributes, 'squash_commit_sha')),
    squash: squashed(booleanProperty(attributes, 'squash'), booleanProperty(attributes, 'squash_on_merge')),
    head: headCommitSha
  })
}

function gitlabReadyForReview<PayloadObject extends object>(payload: PayloadObject | undefined) {
  const changes = objectValue(property(payload, 'changes'))
  const draft = objectValue(property(changes, 'draft'))

  return booleanProperty(draft, 'current') === false
}

function gitlabEvent<PayloadObject extends object, AttributesObject extends object>(
  payload: PayloadObject | undefined,
  attributes: AttributesObject | undefined
): ProviderChangeRequestWebhookEvent {
  const action = stringProperty(attributes, 'action')

  if (action === 'open' || action === 'reopen') return 'change_request_opened'

  if (action === 'merge') return 'change_request_merged'

  if (action === 'update' && gitlabReadyForReview(payload)) return 'change_request_ready_for_review'

  return 'change_request_updated'
}

function gitlabMergeable<AttributesObject extends object>(attributes: AttributesObject | undefined) {
  const mergeStatus = stringProperty(attributes, 'merge_status')

  // `can_be_merged` still holds for a branch behind its target in a semi-linear or fast-forward project.
  if (stringProperty(attributes, 'detailed_merge_status') === 'need_rebase') return false

  if (mergeStatus === 'can_be_merged') return true

  if (mergeStatus === 'cannot_be_merged') return false
}

/** GitLab's conflict bit, which it sets apart from its merge status, once it has worked it out. */
function gitlabConflicts<AttributesObject extends object>(
  attributes: AttributesObject | undefined,
  mergeState: string | undefined
) {
  return mergeState === undefined || gitlabChecking.has(mergeState)
    ? undefined
    : booleanProperty(attributes, 'has_conflicts')
}

/** Whether the ChangeRequest's branch is in another repository than its target, as a fork's is; undefined when either is unnamed. */
function forkOf(source: string | undefined, target: string | undefined) {
  return source === undefined || target === undefined ? undefined : source !== target
}

function gitlabReviewState<AttributesObject extends object>(attributes: AttributesObject | undefined) {
  const action = stringProperty(attributes, 'action')

  if (action === 'approved' || action === 'approval') return 'approved'

  if (action === 'unapproved' || action === 'unapproval') return 'unapproved'
}

function gitlabChangeRequestIdentity<RootObject extends object, MergeRequestObject extends object>(
  root: RootObject | undefined,
  mergeRequest: MergeRequestObject | undefined,
  host: string,
  webhookKind: string
) {
  const project = objectValue(property(root, 'project'))
  const parts = repositoryParts(stringProperty(project, 'path_with_namespace'))
  const providerRepositoryId = numberOrStringProperty(project, 'id')
  const externalId = numberOrStringProperty(mergeRequest, 'iid')
  const url = stringProperty(mergeRequest, 'url') ?? stringProperty(mergeRequest, 'web_url')

  if (parts === undefined || providerRepositoryId === undefined || externalId === undefined || url === undefined)
    throw new BadRequestError(`GitLab ${webhookKind} webhook is missing required shallow fields`)

  const identity = {
    provider: 'gitlab' as const,
    host,
    owner: parts.owner,
    repositoryName: parts.repositoryName,
    providerRepositoryId,
    externalId,
    url
  }

  assertSafeProviderText('owner', identity.owner, 255)
  assertSafeProviderText('repositoryName', identity.repositoryName, 255)
  assertSafeProviderText('externalId', identity.externalId, 120)
  assertProviderUrl(identity)

  return identity
}

function normalizeGitlabWebhook<PayloadType>(
  payload: PayloadType,
  host: string
): NormalizedChangeRequestWebhook | undefined {
  const root = objectValue(payload)

  if (stringProperty(root, 'object_kind') !== 'merge_request' && stringProperty(root, 'event_type') !== 'merge_request')
    return undefined
  const attributes = objectValue(property(root, 'object_attributes'))
  const identity = gitlabChangeRequestIdentity(root, attributes, host, 'merge_request')
  const title = stringProperty(attributes, 'title')
  const sourceBranch = stringProperty(attributes, 'source_branch')
  const targetBranch = stringProperty(attributes, 'target_branch')

  if (title === undefined || sourceBranch === undefined || targetBranch === undefined) {
    throw new BadRequestError('GitLab merge_request webhook is missing required shallow fields')
  }

  const lastCommit = objectValue(property(attributes, 'last_commit'))
  const mergeState = stringProperty(attributes, 'detailed_merge_status') ?? stringProperty(attributes, 'merge_status')
  const snapshotObservedAt = normalizeTimestamp(stringProperty(attributes, 'updated_at'))
  const labels = labelTitles(property(root, 'labels'), 'title') ?? labelTitles(property(attributes, 'labels'), 'title')
  const headCommitSha = normalizeSha(stringProperty(lastCommit, 'id'))
  const mergeable = gitlabMergeable(attributes)
  const conflicts = gitlabConflicts(attributes, mergeState)

  const forked = forkOf(
    numberOrStringProperty(attributes, 'source_project_id'),
    numberOrStringProperty(attributes, 'target_project_id')
  )

  const reviewState = gitlabReviewState(attributes)
  const reviewObservedAt = reviewState === undefined ? undefined : snapshotObservedAt
  const reviewer = reviewState === undefined ? undefined : reviewerOf(objectValue(property(root, 'user')))

  const providerMetadata = {
    ...(headCommitSha === undefined ? undefined : { headCommitSha }),
    ...(labels === undefined ? undefined : { labels }),
    ...(mergeable === undefined ? undefined : { mergeable }),
    ...(mergeState === undefined ? undefined : { mergeState }),
    ...(conflicts === undefined ? undefined : { conflicts }),
    ...(forked === undefined ? undefined : { forked }),
    ...(reviewState === undefined ? undefined : { reviewState }),
    ...(reviewState === undefined || headCommitSha === undefined ? undefined : { reviewHeadCommitSha: headCommitSha }),
    ...(reviewObservedAt === undefined ? undefined : { reviewObservedAt }),
    ...(snapshotObservedAt === undefined ? undefined : { snapshotObservedAt })
  }

  assertProviderMetadata(providerMetadata)
  const status = gitlabStatus(attributes)
  const mergeRevision = status === 'merged' ? gitlabMergeRevision(attributes, headCommitSha) : undefined
  // GitLab's hook names no merge time; the one it sends on merging is last updated by the merge.
  const mergedBefore = stringProperty(attributes, 'action') === 'merge' ? snapshotObservedAt : undefined

  const normalized = {
    event: gitlabEvent(root, attributes),
    ...identity,
    title,
    sourceBranch,
    targetBranch,
    status,
    draft: booleanProperty(attributes, 'draft') ?? booleanProperty(attributes, 'work_in_progress') ?? false,
    providerMetadata,
    ...(mergeRevision === undefined ? undefined : { mergeRevision }),
    ...(mergedBefore === undefined ? undefined : { mergedBefore: toDate(mergedBefore) }),
    ...(reviewer === undefined ? undefined : { reviewer }),
    feedback: providerFeedback(root, headCommitSha, false)
  } satisfies NormalizedChangeRequestWebhook

  assertNormalizedProviderStrings(normalized)
  assertProviderUrl(normalized)

  return normalized
}

function normalizeGitlabPipelineWebhook<PayloadType>(
  payload: PayloadType,
  host: string
): NormalizedChangeRequestWebhook | undefined {
  const root = objectValue(payload)

  if (stringProperty(root, 'object_kind') !== 'pipeline') return undefined
  const mergeRequest = objectValue(property(root, 'merge_request'))
  const attributes = objectValue(property(root, 'object_attributes'))

  if (mergeRequest === undefined) return undefined
  const identity = gitlabChangeRequestIdentity(root, mergeRequest, host, 'pipeline')
  const checkState = stringProperty(attributes, 'status')

  if (checkState === undefined) throw new BadRequestError('GitLab pipeline webhook is missing required shallow fields')
  const checkHeadCommitSha = normalizeSha(stringProperty(attributes, 'sha'))

  const checkObservedAt = normalizeTimestamp(
    stringProperty(attributes, 'finished_at') ??
      stringProperty(attributes, 'updated_at') ??
      stringProperty(attributes, 'created_at')
  )

  const normalized = {
    event: 'change_request_checks_changed',
    checkScope: 'pipeline',
    ...identity,
    providerMetadata: {
      checkState,
      ...(checkHeadCommitSha === undefined ? undefined : { checkHeadCommitSha }),
      ...(checkObservedAt === undefined ? undefined : { checkObservedAt })
    },
    feedback: providerFeedback(root, checkHeadCommitSha, false)
  } satisfies NormalizedChangeRequestWebhook

  assertProviderMetadata(normalized.providerMetadata)
  assertNormalizedProviderStrings(normalized)
  assertProviderUrl(normalized)

  return normalized
}

function normalizeGitlabDiscussionWebhook<PayloadType>(
  payload: PayloadType,
  host: string
): NormalizedChangeRequestWebhook | undefined {
  const root = objectValue(payload)

  if (stringProperty(root, 'object_kind') !== 'note') return undefined
  const mergeRequest = objectValue(property(root, 'merge_request'))
  const attributes = objectValue(property(root, 'object_attributes'))

  if (mergeRequest === undefined || stringProperty(attributes, 'noteable_type') !== 'MergeRequest') return undefined
  const identity = gitlabChangeRequestIdentity(root, mergeRequest, host, 'discussion')
  const resolved = booleanProperty(attributes, 'resolved')

  const reviewState =
    booleanProperty(attributes, 'resolvable') === true
      ? resolved === true
        ? 'discussion_resolved'
        : 'discussion_open'
      : 'commented'

  const reviewHeadCommitSha = normalizeSha(stringProperty(objectValue(property(mergeRequest, 'last_commit')), 'id'))

  const reviewObservedAt = normalizeTimestamp(
    stringProperty(attributes, 'updated_at') ?? stringProperty(attributes, 'created_at')
  )

  const normalized = {
    event: 'change_request_updated',
    ...identity,
    providerMetadata: {
      reviewState,
      ...(reviewHeadCommitSha === undefined ? undefined : { reviewHeadCommitSha }),
      ...(reviewObservedAt === undefined ? undefined : { reviewObservedAt })
    },
    feedback: providerFeedback(root, reviewHeadCommitSha, true)
  } satisfies NormalizedChangeRequestWebhook

  assertProviderMetadata(normalized.providerMetadata)
  assertNormalizedProviderStrings(normalized)
  assertProviderUrl(normalized)

  return normalized
}

const forgeChangeRequestEvents: Partial<Record<EventAction, ProviderChangeRequestWebhookEvent>> = {
  opened: 'change_request_opened',
  reopened: 'change_request_updated',
  edited: 'change_request_updated',
  synchronised: 'change_request_updated',
  converted_to_draft: 'change_request_updated',
  closed: 'change_request_updated',
  ready_for_review: 'change_request_ready_for_review',
  merged: 'change_request_merged'
}

/** When the payload says the merge happened; the event's own time may be another's, such as its head commit's. */
export function forgeMergedAt<PayloadType>(payload: PayloadType, provider: ChangeRequestProvider) {
  const root = objectValue(payload)

  if (provider !== 'azure-devops')
    return normalizeTimestamp(stringProperty(objectValue(property(root, 'pull_request')), 'merged_at'))

  const pullRequest = objectValue(property(root, 'resource'))

  return stringProperty(pullRequest, 'status') === 'completed'
    ? normalizeTimestamp(stringProperty(pullRequest, 'closedDate'))
    : undefined
}

const giteeActionTimes: Partial<Record<EventAction, string>> = {
  opened: 'created_at',
  merged: 'merged_at',
  closed: 'closed_at'
}

/** When the ChangeRequest was as the event shows it; `forges` dates a Gitee event that does not say by its head commit. */
function forgeSnapshotObservedAt<PayloadType>(
  event: ForgeEvent,
  payload: PayloadType,
  provider: ChangeRequestProvider
) {
  if (event.undated === true) return undefined

  if (provider !== 'gitee') return event.occurredAt.toISOString()
  const pullRequest = objectValue(property(objectValue(payload), 'pull_request'))
  const actionTime = giteeActionTimes[event.action]

  return normalizeTimestamp(
    (actionTime === undefined ? undefined : stringProperty(pullRequest, actionTime)) ??
      stringProperty(pullRequest, 'updated_at')
  )
}

/**
 * The ChangeRequest a forge read only through `forges` reports opened, updated, merged or closed, from what the event
 * carries; checks, reviews and labels it does not carry stay unknown.
 */
function normalizeForgeEvents<PayloadType>(
  events: readonly ForgeEvent[],
  payload: PayloadType,
  provider: ChangeRequestProvider,
  host: string
): NormalizedChangeRequestWebhook | undefined {
  for (const event of events) {
    const thread = event.thread
    const action = forgeChangeRequestEvents[event.action]

    if (thread?.kind !== 'pull_request' || thread.number === undefined || action === undefined) continue
    const snapshot = event.threadSnapshot
    const branches = snapshot?.branches
    const headCommitSha = normalizeSha(branches?.head.sha)
    const snapshotObservedAt = forgeSnapshotObservedAt(event, payload, provider)
    const state = event.action === 'merged' ? 'merged' : snapshot?.state
    const mergeRevision = state === 'merged' ? normalizeSha(branches?.mergeCommitSha) : undefined

    const mergedAt = state === 'merged' ? forgeMergedAt(payload, provider) : undefined

    const normalized = {
      event: action,
      provider,
      host,
      owner: thread.repo.owner,
      repositoryName: thread.repo.name,
      providerRepositoryId: `${thread.repo.owner}/${thread.repo.name}`,
      externalId: thread.number,
      url: snapshot?.url ?? '',
      ...(snapshot?.title === undefined ? undefined : { title: snapshot.title }),
      ...(branches === undefined ? undefined : { sourceBranch: branches.head.ref, targetBranch: branches.base.ref }),
      ...(state === undefined
        ? undefined
        : { status: state === 'open' && snapshot?.isDraft === true ? 'draft' : state }),
      ...(snapshot?.isDraft === undefined ? undefined : { draft: snapshot.isDraft }),
      providerMetadata: {
        ...(headCommitSha === undefined ? undefined : { headCommitSha }),
        ...(snapshotObservedAt === undefined ? undefined : { snapshotObservedAt })
      },
      ...(mergeRevision === undefined ? undefined : { mergeRevision }),
      ...(mergedAt === undefined ? undefined : { mergedAt: toDate(mergedAt) }),
      feedback: {
        ...(headCommitSha === undefined ? undefined : { sourceSha: headCommitSha }),
        bot: event.actor?.isBotHint === true,
        codeChanging: event.action === 'synchronised'
      }
    } satisfies NormalizedChangeRequestWebhook

    assertProviderMetadata(normalized.providerMetadata)
    assertNormalizedProviderStrings(normalized)
    assertProviderUrl(normalized)

    return normalized
  }
}

type BranchPipelineDelivery = {
  readonly owner: string
  readonly name: string
  readonly branch: string
  readonly head: string
  readonly status: 'success' | 'failed' | 'canceled'
}

/** The pipeline a delivery says ended on a branch, for no ChangeRequest; undefined for any other delivery. */
function branchPipelineOf<PayloadType>(
  provider: ChangeRequestProvider,
  payload: PayloadType
): BranchPipelineDelivery | undefined {
  const root = objectValue(payload)
  const suite = provider === 'github' ? objectValue(property(root, 'check_suite')) : undefined

  const pipeline =
    provider === 'gitlab' && stringProperty(root, 'object_kind') === 'pipeline'
      ? objectValue(property(root, 'object_attributes'))
      : undefined

  const pullRequests = property(suite, 'pull_requests')

  const ofChangeRequest =
    objectValue(property(root, 'merge_request')) !== undefined ||
    (Array.isArray(pullRequests) && pullRequests.length > 0)

  if (ofChangeRequest || booleanProperty(pipeline, 'tag') === true) return undefined

  const parts = repositoryParts(
    stringProperty(objectValue(property(root, 'repository')), 'full_name') ??
      stringProperty(objectValue(property(root, 'project')), 'path_with_namespace')
  )

  const branch = stringProperty(suite, 'head_branch') ?? stringProperty(pipeline, 'ref')
  const head = normalizeSha(stringProperty(suite, 'head_sha') ?? stringProperty(pipeline, 'sha'))
  const state = githubCheckState(suite) ?? stringProperty(pipeline, 'status')
  const status = state === undefined ? 'running' : pipelineStatus(state)

  if (parts === undefined || branch === undefined || head === undefined || status === 'running') return undefined

  return { owner: parts.owner, name: parts.repositoryName, branch, head, status }
}

function branchPipelineIngress(input: {
  readonly repository: { readonly id: string; readonly workspaceId: string; readonly teamId: string | null }
  readonly integration: IntegrationRow
  readonly provider: ChangeRequestProvider
  readonly host: string
  readonly delivery: BranchPipelineDelivery
  readonly deliveryId?: string
  readonly receivedAt: Date
  readonly bodyBytes: Uint8Array
}): TriggerIngress {
  const { repository, delivery } = input
  const bodyDigest = digestSha256(input.bodyBytes, 'hex')
  const at = input.receivedAt.toISOString()
  const key = `${repository.id}:${input.deliveryId ?? bodyDigest}`

  const data = {
    repository: repository.id,
    branch: delivery.branch,
    head: delivery.head,
    status: delivery.status,
    passed: delivery.status === 'success'
  }

  const signature = {
    scheme: 'provider_verified' as const,
    keyRef: `integration:${input.integration.id}:webhook`,
    verified: true as const,
    verifiedAt: at,
    bodyDigest,
    replayWindowSeconds: 300
  }

  return {
    event: {
      contractVersion: 'run.v1',
      id: `branch.pipeline:${canonicalSha256(key)}`,
      workspaceId: repository.workspaceId,
      ...(repository.teamId === null ? undefined : { teamId: repository.teamId }),
      sourceKind: 'webhook',
      eventType: 'branch.pipeline',
      source: {
        kind: 'webhook',
        integrationId: input.integration.id,
        provider: input.provider,
        host: input.host,
        ...(input.deliveryId === undefined ? undefined : { deliveryId: input.deliveryId }),
        normalizedEventName: 'branch.pipeline',
        bodyDigest,
        signature
      },
      auth: { mode: 'verified_signature', signature },
      correlation: {
        provider: input.provider,
        ...(input.deliveryId === undefined ? undefined : { deliveryId: input.deliveryId })
      },
      occurredAt: at,
      receivedAt: at,
      ordering: { key: `repository:${repository.id}`, guarantee: 'arrival', gapPolicy: 'process_arrival' },
      payload: {
        schema: {
          kind: 'typebox_ref',
          name: 'BranchPipeline',
          version: 'v1',
          sha256: canonicalSha256('BranchPipeline.v1')
        },
        data,
        digest: canonicalSha256(data)
      },
      deduplication: {
        scope: `repository:${repository.id}:branch_pipeline`,
        keyDigest: canonicalSha256({ key }),
        basis: input.deliveryId === undefined ? 'provider_body_digest' : 'provider_delivery'
      },
      createdAt: at
    },
    idempotencyKey: `provider-webhook:${input.integration.id}:${key}`
  }
}

function normalizeWebhook(input: ChangeRequestProviderWebhookInput, host: string) {
  if (input.provider === 'github') return normalizeGithubWebhook(input.payload, host)

  return (
    normalizeGitlabPipelineWebhook(input.payload, host) ??
    normalizeGitlabDiscussionWebhook(input.payload, host) ??
    normalizeGitlabWebhook(input.payload, host)
  )
}

function eventTypeFor(event: ProviderChangeRequestWebhookEvent) {
  switch (event) {
    case 'change_request_opened':
      return LiveEventTypes.ChangeRequestOpened
    case 'change_request_ready_for_review':
      return LiveEventTypes.ChangeRequestReadyForReview
    case 'change_request_checks_changed':
      return LiveEventTypes.ChangeRequestChecksChanged
    case 'change_request_merged':
      return LiveEventTypes.ChangeRequestMerged
    case 'change_request_updated':
      return LiveEventTypes.ChangeRequestUpdated
  }
}

const liveEventData = (changeRequest: ChangeRequestRow) =>
  ({
    kind: 'change_request',
    operation: 'updated',
    workspaceId: changeRequest.workspaceId,
    ...(changeRequest.teamId === null ? undefined : { teamId: changeRequest.teamId }),
    changeRequestId: changeRequest.id
  }) satisfies LiveEventPayload

function providerLiveEventId(
  changeRequest: ChangeRequestRow,
  input: CompleteChangeRequestWebhook,
  deliveryId: string | undefined
) {
  return deliveryId === undefined ? createId() : `provider-webhook:${input.provider}:${changeRequest.id}:${deliveryId}`
}

/**
 * The live events one delivery makes: one in each Task the ChangeRequest delivers, so each Task's page sees it, or one
 * in its Team when it delivers none. The first carries the delivery's id.
 */
function providerLiveEvents(
  changeRequest: ChangeRequestRow,
  taskIds: readonly string[],
  input: CompleteChangeRequestWebhook,
  time: Date,
  deliveryId: string | undefined
): readonly [LiveEvent, ...LiveEvent[]] {
  const id = providerLiveEventId(changeRequest, input, deliveryId)

  const event = (taskId: string | undefined, index: number): LiveEvent => ({
    id: index === 0 ? id : `${id}:${taskId}`,
    specversion: '1.0',
    type: eventTypeFor(input.event),
    source: `/workspaces/${changeRequest.workspaceId}${taskId === undefined ? '' : `/tasks/${taskId}`}/change-requests/${changeRequest.id}/provider-webhooks/${input.provider}`,
    subject: changeRequest.id,
    time: time.toISOString(),
    datacontenttype: 'application/json',
    workspaceid: changeRequest.workspaceId,
    ...(changeRequest.teamId === null ? undefined : { teamid: changeRequest.teamId }),
    ...(taskId === undefined ? undefined : { taskid: taskId }),
    data: liveEventData(changeRequest)
  })

  const [first, ...rest] = taskIds

  return [event(first, 0), ...rest.map((taskId, index) => event(taskId, index + 1))]
}

function providerWebhookIngress(input: {
  readonly changeRequest: ChangeRequestRow
  readonly integration: IntegrationRow
  readonly normalized: CompleteChangeRequestWebhook
  readonly deliveryId?: string
  readonly event: LiveEvent
  readonly receivedAt: Date
  readonly bodyBytes: Uint8Array
}): TriggerIngress {
  const bodyDigest = digestSha256(input.bodyBytes, 'hex')

  const payloadData = {
    changeRequestId: input.changeRequest.id,
    event: input.normalized.event,
    provider: input.normalized.provider,
    host: input.normalized.host,
    owner: input.normalized.owner,
    repositoryName: input.normalized.repositoryName,
    externalId: input.normalized.externalId,
    status: input.normalized.status,
    draft: input.normalized.draft,
    feedback: input.normalized.feedback
  }

  const payloadDigest = canonicalSha256(payloadData)
  const deliveryKey = input.deliveryId ?? bodyDigest

  return {
    event: {
      contractVersion: 'run.v1',
      id: input.event.id,
      workspaceId: input.changeRequest.workspaceId,
      ...(input.changeRequest.teamId === null ? undefined : { teamId: input.changeRequest.teamId }),
      sourceKind: 'webhook',
      eventType: input.normalized.event,
      source: {
        kind: 'webhook',
        integrationId: input.integration.id,
        provider: input.normalized.provider,
        host: input.normalized.host,
        ...(input.deliveryId === undefined ? undefined : { deliveryId: input.deliveryId }),
        normalizedEventName: input.normalized.event,
        bodyDigest,
        signature: {
          scheme: 'provider_verified',
          keyRef: `integration:${input.integration.id}:webhook`,
          verified: true,
          verifiedAt: input.receivedAt.toISOString(),
          bodyDigest,
          replayWindowSeconds: 300
        }
      },
      auth: {
        mode: 'verified_signature',
        signature: {
          scheme: 'provider_verified',
          keyRef: `integration:${input.integration.id}:webhook`,
          verified: true,
          verifiedAt: input.receivedAt.toISOString(),
          bodyDigest,
          replayWindowSeconds: 300
        }
      },
      subject: { kind: 'change_request', id: input.changeRequest.id },
      correlation: {
        changeRequestId: input.changeRequest.id,
        provider: input.normalized.provider,
        ...(input.deliveryId === undefined ? undefined : { deliveryId: input.deliveryId })
      },
      occurredAt: input.event.time,
      receivedAt: input.receivedAt.toISOString(),
      ordering: {
        key: `change_request:${input.changeRequest.id}`,
        guarantee: 'provider',
        ...(input.deliveryId === undefined ? undefined : { sourcePosition: input.deliveryId }),
        gapPolicy: 'process_arrival'
      },
      payload: {
        schema: {
          kind: 'typebox_ref',
          name: 'ChangeRequestProviderWebhook',
          version: 'v1',
          sha256: canonicalSha256('ChangeRequestProviderWebhook.v1')
        },
        data: payloadData,
        digest: payloadDigest
      },
      deduplication: {
        scope: `integration:${input.integration.id}:change_request:${input.changeRequest.id}`,
        keyDigest: canonicalSha256({ provider: input.normalized.provider, deliveryKey }),
        basis: input.deliveryId === undefined ? 'provider_body_digest' : 'provider_delivery'
      },
      createdAt: input.receivedAt.toISOString()
    },
    idempotencyKey: `provider-webhook:${input.integration.id}:${deliveryKey}`
  }
}

/** A forge's pipeline state, as `change_request.pipeline` reports it. */
function pipelineStatus(checkState: string): 'running' | 'success' | 'failed' | 'canceled' {
  if (checkState === 'success' || checkState === 'neutral' || checkState === 'skipped') return 'success'

  if (['failed', 'failure', 'timed_out', 'action_required', 'startup_failure'].includes(checkState)) return 'failed'

  if (['canceled', 'cancelled', 'stale'].includes(checkState)) return 'canceled'

  return 'running'
}

/**
 * The Events a Loop can wait on that one delivery implies: a head's finished pipeline, an approval, mergeability, a
 * review comment, and its closing or merge, which ends every wait on it. Each carries the ChangeRequest id and the
 * head revision it is about.
 */
export function changeRequestWatchEvents(
  changeRequest: Pick<
    ChangeRequestRow,
    'id' | 'providerMetadataJson' | 'repoBindingId' | 'sourceBranch' | 'targetBranch' | 'mergeRevision'
  >,
  normalized: Pick<
    NormalizedChangeRequestWebhook,
    'providerMetadata' | 'checkScope' | 'status' | 'mergeRevision' | 'dequeued'
  >,
  taskIds: readonly string[] = []
): readonly { readonly type: string; readonly data: Record<string, string | boolean | null> }[] {
  const metadata = normalized.providerMetadata

  const head =
    metadata.headCommitSha ?? metadata.reviewHeadCommitSha ?? changeRequest.providerMetadataJson.headCommitSha

  const about = { changeRequestId: changeRequest.id, head: head ?? null }
  const review = metadata.reviewState
  const watched: { readonly type: string; readonly data: Record<string, string | boolean | null> }[] = []

  const status = metadata.checkState === undefined ? undefined : pipelineStatus(metadata.checkState)

  // Only a finished pipeline: a wait on a head's pipeline resumes once it has a result.
  if (normalized.checkScope === 'pipeline' && status !== undefined && status !== 'running')
    watched.push({
      type: 'change_request.pipeline',
      data: {
        ...about,
        head: metadata.checkHeadCommitSha ?? about.head,
        status,
        passed: status === 'success',
        source: 'forge',
        // The Task a Loop it starts works for: the first the ChangeRequest delivers.
        linked: taskIds.length > 0,
        taskId: taskIds[0] ?? null
      }
    })

  if (review === 'approved' || review === 'unapproved' || review === 'changes_requested')
    watched.push({
      type: 'change_request.approval',
      // An approval is of the commit reviewed, never the head the ChangeRequest has moved to since.
      data: {
        ...about,
        head: metadata.reviewHeadCommitSha ?? about.head,
        approved: review === 'approved',
        state: review
      }
    })

  // One the queue merged leaves it too, which its closing says. Before mergeability, as a wait on both ends on the first.
  if (normalized.dequeued !== undefined && normalized.status === 'open')
    watched.push({ type: 'change_request.dequeued', data: { ...about, reason: normalized.dequeued } })

  if (metadata.mergeable !== undefined || metadata.mergeState !== undefined)
    watched.push({
      type: 'change_request.mergeable',
      data: { ...about, mergeable: metadata.mergeable ?? null, mergeState: metadata.mergeState ?? null }
    })

  if (review === 'commented' || review === 'discussion_open' || review === 'changes_requested')
    watched.push({ type: 'change_request.comment', data: { ...about, state: review } })

  if (normalized.status === 'merged' || normalized.status === 'closed')
    watched.push({
      type: 'change_request.closed',
      // Where it merged, so a wait for a target branch to move wakes only on a merge into that branch.
      data: {
        ...about,
        merged: normalized.status === 'merged',
        repository: changeRequest.repoBindingId,
        targetBranch: changeRequest.targetBranch,
        ...(normalized.status === 'merged'
          ? {
              sourceBranch: changeRequest.sourceBranch,
              revision: changeRequest.mergeRevision ?? normalized.mergeRevision ?? null
            }
          : undefined)
      }
    })

  return watched
}

const SafeProviderActionRef = guard(ChangeRequestReviewProviderActionRef)

/** Whether a forge review state takes back a review: a GitHub dismissal or a GitLab unapproval. */
const withdrawsReview = (state: string | undefined) => state === 'dismissed' || state === 'unapproved'

/** The forge's ref for a person's review: the review's own id, else the reviewer's, as GitLab names no review. */
const forgeReviewRef = (normalized: Pick<NormalizedChangeRequestWebhook, 'provider' | 'host'>, reviewer: Reviewer) => ({
  provider: normalized.provider,
  host: normalized.host,
  externalId: reviewer.reviewId ?? `user:${reviewer.accountId}`
})

type Reviewer = NonNullable<NormalizedChangeRequestWebhook['reviewer']>

/**
 * The review with no Kitman reviewer that a delivery reports a person made on the forge. Undefined when the delivery
 * decides nothing, names no account, or was made by a bot or by the account Kitman acts as on that forge.
 */
function personForgeReview(
  changeRequest: Pick<ChangeRequestRow, 'id' | 'workspaceId' | 'teamId'>,
  normalized: Pick<NormalizedChangeRequestWebhook, 'provider' | 'host' | 'providerMetadata' | 'reviewer'>,
  kitmanAccountId: string | undefined,
  now: Date
): typeof changeRequestReviews.$inferInsert | undefined {
  const { reviewer, providerMetadata } = normalized
  const outcome = forgeReviewOutcome(providerMetadata.reviewState)

  if (outcome === undefined || reviewer === undefined || reviewer.bot || reviewer.accountId === kitmanAccountId) return

  const head = providerMetadata.reviewHeadCommitSha?.toLowerCase()
  const observedAt = providerMetadata.reviewObservedAt

  const ref = {
    kind: forgeReviewActionKinds[outcome],
    ...forgeReviewRef(normalized, reviewer),
    ...(observedAt === undefined ? undefined : { submittedAt: observedAt })
  }

  if (!SafeProviderActionRef(ref)) return

  const createdAt = observedAt === undefined ? now : toDate(observedAt)

  return {
    // Same id on redelivery.
    id: `forge-review:${canonicalSha256({ changeRequestId: changeRequest.id, ref, accountId: reviewer.accountId, outcome, head: head ?? null })}`,
    workspaceId: changeRequest.workspaceId,
    teamId: changeRequest.teamId,
    changeRequestId: changeRequest.id,
    reviewerActorType: null,
    reviewerActorId: null,
    outcome,
    headCommitSha: head ?? null,
    summary: `${outcome === 'approved' ? 'Approved' : 'Changes requested'} on ${ForgeLabels[normalized.provider]}`,
    providerActionRefsJson: [ref],
    createdAt,
    updatedAt: createdAt
  }
}

/** Records a person's forge review, or removes the one they withdrew; the ids of the reviews it changed. */
const recordPersonForgeReview = (
  db: Pick<DbValue, 'insert' | 'delete'>,
  changeRequest: ChangeRequestRow,
  normalized: NormalizedChangeRequestWebhook,
  kitmanAccountId: string | undefined,
  now: Date
) =>
  Effect.gen(function* () {
    const { reviewer } = normalized
    const review = personForgeReview(changeRequest, normalized, kitmanAccountId, now)

    const changed =
      review !== undefined
        ? yield* db
            .insert(changeRequestReviews)
            .values(review)
            .onConflictDoNothing()
            .returning({ id: changeRequestReviews.id })
        : reviewer !== undefined && withdrawsReview(normalized.providerMetadata.reviewState)
          ? yield* db
              .delete(changeRequestReviews)
              .where(
                and(
                  eq(changeRequestReviews.changeRequestId, changeRequest.id),
                  isNull(changeRequestReviews.reviewerActorType),
                  sql`${changeRequestReviews.providerActionRefsJson} @> ${encodeJsonStringSync([forgeReviewRef(normalized, reviewer)])}::jsonb`
                )
              )
              .returning({ id: changeRequestReviews.id })
          : []

    return changed.map(({ id }) => id)
  })

/** The live Event that a person's forge review of `changeRequest` was recorded or withdrawn. */
const forgeReviewLiveEvent = (
  changeRequest: ChangeRequestRow,
  reviewIds: readonly string[],
  time: Date
): LiveEvent => ({
  id: `forge-review-recorded:${canonicalSha256({ changeRequestId: changeRequest.id, reviewIds, time: time.toISOString() })}`,
  specversion: '1.0',
  type: LiveEventTypes.ChangeRequestReviewRecorded,
  source: `/workspaces/${changeRequest.workspaceId}/change-requests/${changeRequest.id}/reviews`,
  subject: changeRequest.id,
  time: time.toISOString(),
  datacontenttype: 'application/json',
  workspaceid: changeRequest.workspaceId,
  ...(changeRequest.teamId === null ? undefined : { teamid: changeRequest.teamId }),
  data: liveEventData(changeRequest)
})

/** `ingress` restated as one of the watch Events it implies, deduplicated apart from it and from each other. */
function watchIngress(
  ingress: TriggerIngress,
  watched: ReturnType<typeof changeRequestWatchEvents>[number]
): TriggerIngress {
  const id = `${ingress.event.id}:${watched.type}`
  const keyDigest = canonicalSha256({ key: ingress.event.deduplication.keyDigest, type: watched.type })

  // A forge approval names no review, so a Loop records this delivery's key; a redelivery must restate it unchanged.
  const data =
    watched.type === 'change_request.approval'
      ? { ...watched.data, approvalId: `${watched.type}:${keyDigest}` }
      : watched.data

  return {
    ...ingress,
    event: {
      ...ingress.event,
      id,
      eventType: watched.type,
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
        ...ingress.event.deduplication,
        keyDigest
      }
    },
    ...(ingress.idempotencyKey === undefined
      ? undefined
      : { idempotencyKey: `${ingress.idempotencyKey}:${watched.type}` })
  }
}

function credentialString<CredentialsType>(credentials: CredentialsType, key: string) {
  return stringProperty(objectValue(credentials), key)
}

/** The secret a delivery for this connection must verify against. */
function webhookSecret<CredentialsType>(provider: ChangeRequestProvider, credentials: CredentialsType): WebhookSecret {
  if (provider === 'github') {
    const secret =
      credentialString(credentials, 'webhookSecret') ?? credentialString(credentials, 'githubWebhookSecret')

    if (secret === undefined) throw new ForbiddenError('GitHub webhook secret is not configured')

    return { kind: 'shared', value: secret }
  }

  const signingToken =
    credentialString(credentials, 'webhookSigningToken') ?? credentialString(credentials, 'gitlabWebhookSigningToken')

  if (signingToken !== undefined) return { kind: 'gitlab_signing', value: signingToken }
  const secret = credentialString(credentials, 'webhookSecret') ?? credentialString(credentials, 'gitlabWebhookSecret')

  if (secret === undefined) throw new ForbiddenError('GitLab webhook secret is not configured')

  return { kind: 'shared', value: secret }
}

function encryptedCredentialPayload(value: IntegrationRow['encryptedCredentialsJson']): EncryptedCredentialPayload {
  if (value === null || value === undefined || value.version !== 1 || value.algorithm !== 'AES-256-GCM') {
    throw new BadRequestError('Provider integration credentials are invalid')
  }

  return {
    version: 1,
    algorithm: 'AES-256-GCM',
    iv: value.iv,
    ciphertext: value.ciphertext
  }
}

/**
 * Verifies the delivery and reads the ChangeRequest it concerns. GitHub's and GitLab's own payloads are cross-checked
 * against what `forges` reads; any other forge is read through `forges` alone, from the binding's own webhook.
 */
function readDelivery(input: ChangeRequestProviderWebhookInput, host: string, secret: WebhookSecret) {
  return Effect.gen(function* () {
    const forge = input.provider

    if (forge === 'github' || forge === 'gitlab')
      return {
        subjects: yield* ingestDelivery(forge, host, input.headers, input.bodyBytes, secret),
        normalized: normalizeWebhook(input, host)
      }

    if (input.bindingWebhookSecret === undefined)
      return yield* new ForbiddenError(`${ForgeLabels[forge]} deliveries arrive only on a RepoBinding's own webhook`)

    const provider = forgeProvider({ forge, host, token: '' }, () =>
      Promise.reject(new Error('Reading a delivery calls no forge'))
    )

    const events = yield* forgeDeliveryEvents(provider, input.headers.native ?? {}, input.bodyBytes, secret.value)

    return { subjects: undefined, normalized: normalizeForgeEvents(events, input.payload, forge, host) }
  })
}

function loadIntegration(db: ChangeRequestProviderDb, input: ChangeRequestProviderWebhookInput) {
  return Effect.gen(function* () {
    const rows = yield* db
      .select()
      .from(integrations)
      .where(
        and(
          eq(integrations.workspaceId, input.workspaceId),
          eq(integrations.provider, input.provider),
          eq(integrations.status, 'connected'),
          input.connectionId === undefined ? undefined : eq(integrations.id, input.connectionId)
        )
      )
      .limit(100)

    const matches = rows.filter(
      row =>
        row.workspaceId === input.workspaceId &&
        row.provider === input.provider &&
        row.status === 'connected' &&
        (input.host === undefined || integrationHost(row)?.toLowerCase() === input.host.toLowerCase())
    )

    if (matches.length > 1) return yield* new BadRequestError('Provider webhook connection is ambiguous for this host')
    const integration = matches[0]

    if (integration === undefined) return yield* new NotFoundError('Provider integration not found')

    if (integration.status !== 'connected') return yield* new BadRequestError('Provider integration is not connected')

    return integration
  })
}

function findMatchingChangeRequests(
  db: ChangeRequestProviderDb,
  workspaceId: string,
  input: NormalizedChangeRequestWebhook
) {
  return db
    .select()
    .from(changeRequests)
    .where(
      and(
        eq(changeRequests.workspaceId, workspaceId),
        eq(changeRequests.provider, input.provider),
        eq(changeRequests.host, input.host),
        eq(changeRequests.owner, input.owner),
        eq(changeRequests.repositoryName, input.repositoryName),
        eq(changeRequests.providerRepositoryId, input.providerRepositoryId),
        eq(changeRequests.externalId, input.externalId)
      )
    )
    .limit(2)
}

function findTaskLinkCandidates(
  db: ChangeRequestProviderDb,
  workspaceId: string,
  input: NormalizedChangeRequestWebhook
) {
  return db
    .select()
    .from(taskLinks)
    .where(
      and(
        eq(taskLinks.workspaceId, workspaceId),
        eq(taskLinks.kind, 'merge_request'),
        eq(taskLinks.provider, input.provider),
        eq(taskLinks.externalId, input.externalId),
        // The number repeats in each of the Workspace's repositories; only this one's links can be candidates.
        eq(taskLinks.url, input.url)
      )
    )
}

function findRepoBindingCandidates(
  db: ChangeRequestProviderDb,
  workspaceId: string,
  input: NormalizedChangeRequestWebhook
) {
  return db
    .select()
    .from(repoBindings)
    .where(
      and(
        eq(repoBindings.workspaceId, workspaceId),
        eq(repoBindings.provider, input.provider),
        eq(repoBindings.host, input.host),
        eq(repoBindings.owner, input.owner),
        eq(repoBindings.name, input.repositoryName),
        eq(repoBindings.status, 'active')
      )
    )
}

function taskLinkActorType(value: string) {
  if (value === 'human' || value === 'delegated_agent' || value === 'agent') return value
}

/** The Tasks a branch or title names by any key they have had, in any case. */
function resolveBranchTasks(taskKeys: TaskKeys['Service'], workspaceId: string, names: readonly string[]) {
  const candidates = new Set(names.flatMap(name => name.toUpperCase().match(/[A-Z][A-Z0-9]*-[0-9]+/gu) ?? []))

  return Effect.forEach(candidates, key =>
    taskKeys.resolve(workspaceId, key).pipe(
      Effect.map(({ taskId }): string | undefined => taskId),
      Effect.catchTag('TaskNotFound', () => Effect.void)
    )
  ).pipe(Effect.map(found => [...new Set(found.filter(taskId => taskId !== undefined))]))
}

/** A delivery whose title, branches, status and draft flag are all known. */
function completed(input: NormalizedChangeRequestWebhook): CompleteChangeRequestWebhook | undefined {
  if (
    input.title === undefined ||
    input.sourceBranch === undefined ||
    input.targetBranch === undefined ||
    input.status === undefined ||
    input.draft === undefined
  )
    return undefined

  return {
    ...input,
    title: input.title,
    sourceBranch: input.sourceBranch,
    targetBranch: input.targetBranch,
    status: input.status,
    draft: input.draft
  }
}

/** A Task a delivery's signals name, with the RepoBinding its Team uses and who linked it. */
type SignalledTask = {
  readonly taskId: string
  readonly teamId: string | null
  readonly binding: typeof repoBindings.$inferSelect
  readonly actor: { readonly type: ActorType; readonly id: string }
}

/**
 * The Tasks a delivery's signals name: TaskLinks to this ChangeRequest and Task keys in its branch name or title. Each
 * comes with the RepoBinding its Team uses for the repository; a Task whose Team has none is not named.
 */
function signalledTasks(
  db: ChangeRequestProviderDb,
  taskKeys: TaskKeys['Service'],
  workspaceId: string,
  input: CompleteChangeRequestWebhook
) {
  return Effect.gen(function* () {
    const [links, bindings, branchTaskIds] = yield* Effect.all(
      [
        findTaskLinkCandidates(db, workspaceId, input),
        findRepoBindingCandidates(db, workspaceId, input),
        resolveBranchTasks(taskKeys, workspaceId, [input.sourceBranch, input.title])
      ],
      { concurrency: 'unbounded' }
    )

    const taskIds = [...new Set([...links.map(link => link.taskId), ...branchTaskIds])]

    const taskRows =
      taskIds.length === 0
        ? []
        : yield* db.select({ id: tasks.id, teamId: tasks.teamId }).from(tasks).where(inArray(tasks.id, taskIds))

    const teamOf = new Map(taskRows.map(row => [row.id, row.teamId]))

    // A repository any Team may use; one bound twice resolves to the binding the Task's Team owns.
    const bindingFor = (taskId: string) =>
      bindings.find(binding => binding.teamId === teamOf.get(taskId)) ??
      (bindings.length === 1 ? bindings[0] : undefined)

    return taskIds.flatMap((taskId): SignalledTask[] => {
      const binding = bindingFor(taskId)
      const link = links.find(candidate => candidate.taskId === taskId)
      // A ChangeRequest a person opened on a branch or with a title naming a Task's key delivers that Task.
      const type = link === undefined ? ('human' as const) : taskLinkActorType(link.createdByActorType)

      if (binding === undefined || !teamOf.has(taskId) || type === undefined) return []

      return [
        {
          taskId,
          teamId: teamOf.get(taskId) ?? binding.teamId,
          binding,
          actor: { type, id: link?.createdByActorId ?? `provider:${input.provider}` }
        }
      ]
    })
  })
}

/** Records a ChangeRequest Kitman does not know yet when a signal names a Task it delivers; its Team is the first's. */
function attachKnownChangeRequest(
  db: ChangeRequestProviderDb,
  workspaceId: string,
  input: CompleteChangeRequestWebhook,
  signalled: readonly SignalledTask[],
  observedAt: Date
) {
  return Effect.gen(function* () {
    const [first] = signalled

    if (first === undefined) return undefined

    const [inserted] = yield* db
      .insert(changeRequests)
      .values({
        id: createId(),
        workspaceId,
        teamId: first.teamId,
        repoBindingId: first.binding.id,
        provider: input.provider,
        host: input.host,
        owner: input.owner,
        repositoryName: input.repositoryName,
        providerRepositoryId: input.providerRepositoryId,
        url: input.url,
        externalId: input.externalId,
        title: input.title,
        sourceBranch: input.sourceBranch,
        targetBranch: input.targetBranch,
        status: input.status,
        mergedAfter: reportedMergedAfter(undefined, input, observedAt),
        draft: input.draft,
        providerMetadataJson: input.providerMetadata,
        mergeRevision: input.status === 'merged' ? (input.mergeRevision ?? null) : null,
        ...mergeTime(input),
        lastObservedAt: observedAt,
        createdByActorType: first.actor.type,
        createdByActorId: first.actor.id,
        createdAt: observedAt,
        updatedAt: observedAt
      })
      .onConflictDoNothing()
      .returning()

    return inserted
  })
}

/** When the delivery shows it merged, for the column that keeps the earliest. */
function mergeTime(input: Pick<NormalizedChangeRequestWebhook, 'mergedAt' | 'mergedBefore'>) {
  const mergedAt = input.mergedAt ?? input.mergedBefore

  return mergedAt === undefined ? undefined : { mergedAt }
}

/** `mergedAfter` as the delivery leaves it; one that says nothing of the status, such as a check's, leaves it as it was. */
function reportedMergedAfter(
  before: ChangeRequestRow | undefined,
  input: NormalizedChangeRequestWebhook,
  receivedAt: Date
) {
  if (input.status === undefined) return before?.mergedAfter ?? null

  const reportedAt = (time: string | undefined) =>
    time === undefined ? receivedAt : earlierDate(toDate(time), receivedAt)

  const known = mergedAfter(before, input.status, reportedAt(input.providerMetadata.snapshotObservedAt))

  return known === null && input.mergedAt !== undefined ? earlierDate(input.mergedAt, receivedAt) : known
}

function completeWebhookSnapshot(
  changeRequest: ChangeRequestRow,
  input: NormalizedChangeRequestWebhook
): CompleteChangeRequestWebhook {
  const currentMetadata = changeRequest.providerMetadataJson
  const snapshotIsStale = observedBefore(input.providerMetadata.snapshotObservedAt, currentMetadata.snapshotObservedAt)
  const reviewIsStale = observedBefore(input.providerMetadata.reviewObservedAt, currentMetadata.reviewObservedAt)
  const checkIsStale = observedBefore(input.providerMetadata.checkObservedAt, currentMetadata.checkObservedAt)
  const snapshotMetadata = snapshotIsStale ? currentMetadata : input.providerMetadata
  const reviewMetadata = reviewIsStale ? currentMetadata : input.providerMetadata
  const checkMetadata = checkIsStale ? currentMetadata : input.providerMetadata

  const terminalConflict =
    !snapshotIsStale &&
    ((changeRequest.status === 'merged' && input.status !== undefined && input.status !== 'merged') ||
      (changeRequest.status === 'closed' && input.status === 'open'))

  const providerMetadata: ChangeRequestProviderMetadata = {
    ...currentMetadata,
    ...input.providerMetadata,
    ...(snapshotMetadata.headCommitSha === undefined ? undefined : { headCommitSha: snapshotMetadata.headCommitSha }),
    ...(snapshotMetadata.baseCommitSha === undefined ? undefined : { baseCommitSha: snapshotMetadata.baseCommitSha }),
    ...(snapshotMetadata.labels === undefined ? undefined : { labels: snapshotMetadata.labels }),
    ...(snapshotMetadata.mergeable === undefined ? undefined : { mergeable: snapshotMetadata.mergeable }),
    ...(snapshotMetadata.mergeState === undefined ? undefined : { mergeState: snapshotMetadata.mergeState }),
    ...(snapshotMetadata.snapshotObservedAt === undefined
      ? undefined
      : { snapshotObservedAt: snapshotMetadata.snapshotObservedAt }),
    ...(reviewMetadata.reviewState === undefined ? undefined : { reviewState: reviewMetadata.reviewState }),
    ...(reviewMetadata.reviewHeadCommitSha === undefined
      ? undefined
      : { reviewHeadCommitSha: reviewMetadata.reviewHeadCommitSha }),
    ...(reviewMetadata.reviewObservedAt === undefined
      ? undefined
      : { reviewObservedAt: reviewMetadata.reviewObservedAt }),
    ...(checkMetadata.checkState === undefined ? undefined : { checkState: checkMetadata.checkState }),
    ...(checkMetadata.checkHeadCommitSha === undefined
      ? undefined
      : { checkHeadCommitSha: checkMetadata.checkHeadCommitSha }),
    ...(checkMetadata.checkObservedAt === undefined ? undefined : { checkObservedAt: checkMetadata.checkObservedAt }),
    reconciliationState: terminalConflict ? 'required' : 'current'
  }

  assertProviderMetadata(providerMetadata)
  const status = monotonicStatus(changeRequest.status, snapshotIsStale ? undefined : input.status)
  // A merge leaves one revision: the first known stands.
  const mergeRevision = changeRequest.mergeRevision ?? (status === 'merged' ? input.mergeRevision : undefined)

  return {
    ...input,
    title: snapshotIsStale ? changeRequest.title : (input.title ?? changeRequest.title),
    sourceBranch: snapshotIsStale ? changeRequest.sourceBranch : (input.sourceBranch ?? changeRequest.sourceBranch),
    targetBranch: snapshotIsStale ? changeRequest.targetBranch : (input.targetBranch ?? changeRequest.targetBranch),
    status,
    draft: snapshotIsStale ? changeRequest.draft : (input.draft ?? changeRequest.draft),
    providerMetadata,
    ...(mergeRevision === undefined ? undefined : { mergeRevision })
  }
}

function observedBefore(incoming: string | undefined, current: string | undefined) {
  return incoming !== undefined && current !== undefined && Date.parse(incoming) < Date.parse(current)
}

function monotonicStatus(current: ChangeRequestStatus, incoming: ChangeRequestStatus | undefined) {
  if (incoming === undefined) return current

  if (current === 'merged') return current

  if (current === 'closed' && incoming === 'open') return current

  return incoming
}

function entirelyStale(changeRequest: ChangeRequestRow, input: NormalizedChangeRequestWebhook) {
  const facets = [
    [input.providerMetadata.snapshotObservedAt, changeRequest.providerMetadataJson.snapshotObservedAt],
    [input.providerMetadata.reviewObservedAt, changeRequest.providerMetadataJson.reviewObservedAt],
    [input.providerMetadata.checkObservedAt, changeRequest.providerMetadataJson.checkObservedAt]
  ].filter(([incoming]) => incoming !== undefined)

  return facets.length > 0 && facets.every(([incoming, current]) => observedBefore(incoming, current))
}

function staleObservationValues(
  changeRequest: ChangeRequestRow,
  input: NormalizedChangeRequestWebhook,
  id: string,
  receivedAt: Date
): typeof changeRequestObservations.$inferInsert {
  const observedTimestamps = [
    input.providerMetadata.snapshotObservedAt,
    input.providerMetadata.reviewObservedAt,
    input.providerMetadata.checkObservedAt
  ].filter((value): value is string => value !== undefined)

  const observedAt = observedTimestamps.reduce(
    (latest, value) => (Date.parse(value) > latest.getTime() ? toDate(value) : latest),
    toDate(0)
  )

  return {
    id,
    workspaceId: changeRequest.workspaceId,
    teamId: changeRequest.teamId,
    changeRequestId: changeRequest.id,
    status: input.status ?? changeRequest.status,
    draft: input.draft ?? changeRequest.draft,
    headSha: input.providerMetadata.headCommitSha ?? null,
    baseSha: input.providerMetadata.baseCommitSha ?? null,
    providerObjectDigest: canonicalSha256({
      provider: input.provider,
      host: input.host,
      owner: input.owner,
      repositoryName: input.repositoryName,
      externalId: input.externalId,
      ...(input.status === undefined ? undefined : { status: input.status }),
      ...(input.draft === undefined ? undefined : { draft: input.draft }),
      providerMetadata: input.providerMetadata
    }),
    safeEvidenceJson: { event: input.event, late: true, providerMetadata: input.providerMetadata },
    observedAt: observedAt.getTime() === 0 ? receivedAt : observedAt,
    createdAt: receivedAt
  }
}

/** How many Runs these admissions started. */
const startedIn = (admissions: readonly EventAdmission[]) =>
  admissions.reduce((sum, admission) => sum + admission.starts.filter(start => 'runId' in start).length, 0)

function findExistingLiveEvent(db: Pick<DbValue, 'select'>, eventId: string) {
  return db.select().from(liveEventsTable).where(eq(liveEventsTable.id, eventId)).limit(1)
}

export const ChangeRequestProviderServiceLive = Layer.effect(
  ChangeRequestProviderService,
  Effect.gen(function* () {
    const db = yield* Db
    const taskKeys = yield* TaskKeys
    const notifications = yield* Notifications
    const progress = yield* TaskProgress

    const noticed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Notifications, notifications), Effect.provideService(TaskProgress, progress))

    const credentialEncryption = yield* CredentialEncryptionService
    const liveEvents = yield* LiveEventService
    const domainChanges = createDomainChangeModule(liveEvents)
    const events = yield* EventService
    const forgeConnections = yield* ForgeConnectionService
    const releaseRecords = yield* ReleaseRecords

    /**
     * Bounds a merged webhook's forge reads, the merge revision's, its parents' and the approvals they carry, to 4 s
     * together, well inside GitLab's 10 s webhook timeout.
     */
    const mergeBudget = Effect.map(
      Clock.currentTimeMillis,
      started =>
        <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.flatMap(Clock.currentTimeMillis, now =>
            effect.pipe(Effect.timeout(Math.max(0, started + 4_000 - now)))
          )
    )

    /**
     * A merge whose hook names no commit, as a GitLab fast-forward's does, takes its revision from the forge, so
     * `change_request.closed` carries it; a forge that does not answer leaves it to reconciliation. A merge
     * Kitman first sees in a hook naming no time, as a GitLab one long after the merge, takes its time the same way.
     */
    const withMerge = (
      changeRequest: ChangeRequestRow,
      normalized: NormalizedChangeRequestWebhook,
      integration: IntegrationRow,
      attached: boolean
    ) => {
      const forge = changeRequest.provider
      const lacksRevision = normalized.mergeRevision === undefined && changeRequest.mergeRevision === null
      const lacksTime = mergeTime(normalized) === undefined && (attached || changeRequest.status !== 'merged')

      if (normalized.status !== 'merged' || !(lacksRevision || lacksTime) || (forge !== 'github' && forge !== 'gitlab'))
        return Effect.succeed(normalized)

      return changeRequestForgeClient(forgeConnections, integration, forge, changeRequest).pipe(
        Effect.flatMap(client => askMerge(client, changeRequest.externalId, forge === 'github' ? 'GitHub' : 'GitLab')),
        Effect.map(merge => ({ ...merge, ...normalized })),
        // Well inside GitLab's 10 s webhook timeout, which disables a hook that keeps timing out.
        Effect.timeout('3 seconds'),
        Effect.orElseSucceed(() => normalized)
      )
    }

    const forgeClient = (changeRequest: ChangeRequestRow, integration: IntegrationRow) => {
      const forge = changeRequest.provider

      return forge === 'github' || forge === 'gitlab'
        ? Effect.asSome(changeRequestForgeClient(forgeConnections, integration, forge, changeRequest))
        : Effect.succeedNone
    }

    /** The parents of the revision a merge left, where it is newly known. */
    const mergeParentsOf = (
      changeRequest: ChangeRequestRow,
      reported: NormalizedChangeRequestWebhook,
      integration: IntegrationRow
    ) => {
      const revision = changeRequest.mergeRevision ?? reported.mergeRevision

      if (reported.status !== 'merged' || revision === undefined || changeRequest.mergedOnto !== null)
        return Effect.undefined

      return forgeClient(changeRequest, integration).pipe(
        Effect.flatMap(client =>
          Option.isSome(client)
            ? readMergeParents(
                client.value,
                revision,
                reported.providerMetadata.headCommitSha ?? changeRequest.providerMetadataJson.headCommitSha
              )
            : Effect.undefined
        )
      )
    }

    /** The repository's commits through the forge, connecting on the first read. */
    const historyOf = (changeRequest: ChangeRequestRow, integration: IntegrationRow) =>
      Effect.map(
        Effect.cached(Effect.flatMap(forgeClient(changeRequest, integration), Effect.fromOption)),
        forgeHistory
      )

    const announce = (inherited: readonly InheritedApproval[]) => announceInherited(events, inherited)

    /**
     * For a merge into a Milestone's or a Project's target branch, whether the forge has a ChangeRequest open from it
     * into the branch it delivers into, in the repository itself and not from a fork; undefined when it is no such
     * branch or the forge did not say.
     */
    const forgeDeliveryOf = (
      changeRequest: ChangeRequestRow,
      snapshot: Pick<NormalizedChangeRequestWebhook, 'status' | 'targetBranch'>,
      taskIds: readonly string[],
      integration: IntegrationRow
    ) =>
      Effect.gen(function* () {
        if (snapshot.status !== 'merged') return undefined

        const delivery = yield* mergedDeliveryOf(
          db,
          { ...changeRequest, status: 'merged', targetBranch: snapshot.targetBranch ?? changeRequest.targetBranch },
          taskIds
        )

        if (delivery === undefined) return undefined
        const client = yield* forgeClient(changeRequest, integration)

        if (Option.isNone(client)) return undefined

        const listed = yield* client.value.changeRequestsFrom(delivery.branch, delivery.base)

        const open = listed.some(
          record =>
            record.state === 'opened' &&
            record.sourceBranch === delivery.branch &&
            record.targetBranch === delivery.base &&
            (record.sourceRepositoryId === undefined || record.sourceRepositoryId === client.value.repo.externalId)
        )

        return { branch: delivery.branch, base: delivery.base, open } satisfies ForgeDelivery
      })

    /** Takes in the delivery Events a delivery recorded, as a trusted source. */
    const admitDelivered = (changeRequest: ChangeRequestRow, recorded: readonly Event[]) =>
      Effect.forEach(recorded, event =>
        events.ingest({
          ingress: { event },
          authorization: {
            workspaceId: changeRequest.workspaceId,
            ...(changeRequest.teamId === null ? undefined : { teamId: changeRequest.teamId }),
            trustedSource: true,
            canWrite: true
          }
        })
      )

    /**
     * When Kitman has not looked at an open ChangeRequest's head for an approved revision, or its approval there has no
     * Event yet, and the head is one, records Kitman's approval of it and admits that as the `change_request.approval`
     * Event. A forge that does not answer in time leaves it to a Review.
     */
    const inheritOnHead = (
      changeRequest: ChangeRequestRow,
      snapshot: NormalizedChangeRequestWebhook,
      integration: IntegrationRow,
      opened: boolean
    ) =>
      Effect.gen(function* () {
        const head = snapshot.providerMetadata.headCommitSha

        if (snapshot.status !== 'open' || head === undefined) return

        const scope = { workspaceId: changeRequest.workspaceId, changeRequestId: changeRequest.id, head }

        if (!opened && head.toLowerCase() === changeRequest.walkedHead && !(yield* unannounced(db, scope))) return

        const inherited = yield* inheritApproval(db, scope, yield* historyOf(changeRequest, integration))

        if (inherited?.head === true) yield* announce([inherited])
      }).pipe(Effect.timeout('5 seconds'), Effect.ignore)

    /**
     * Once a ChangeRequest merged, records Kitman's approval of each open ChangeRequest whose head is its merge
     * revision, should the forge's Event of that head have been handled before this one.
     */
    const inheritOnMerged = (changeRequest: ChangeRequestRow, integration: IntegrationRow) =>
      Effect.gen(function* () {
        yield* announce(
          yield* inheritOnMerge(
            db,
            { workspaceId: changeRequest.workspaceId, changeRequestId: changeRequest.id },
            yield* historyOf(changeRequest, integration)
          )
        )
      })

    return ChangeRequestProviderService.of({
      receiveWebhook: input =>
        Effect.gen(function* () {
          const activityStartedAt = providerWebhookTelemetry.now()
          const eventName = safeHeaderValue(input.headers.eventName, input.provider)
          const deliveryId = optionalSafeHeaderValue(input.headers.deliveryId)
          const integration = yield* loadIntegration(db, input)
          const host = providerHost(input, integration)

          if (integration.encryptedCredentialsJson === null || integration.encryptedCredentialsJson === undefined)
            return yield* new ForbiddenError('Provider webhook credentials are not configured')

          const credentials = yield* credentialEncryption.decryptJson(
            encryptedCredentialPayload(integration.encryptedCredentialsJson)
          )

          const secret: WebhookSecret =
            input.bindingWebhookSecret === undefined
              ? yield* Effect.try({ try: () => webhookSecret(input.provider, credentials), catch: toApiError })
              : { kind: 'shared', value: input.bindingWebhookSecret }

          const read = yield* readDelivery(input, host, secret)

          /** A binding's own webhook speaks for its repository alone; a connection's speaks for all it reaches. */
          const isReceivingRepository = (owner: string, name: string) =>
            Effect.gen(function* () {
              if (input.repoBindingId === undefined) return true

              const [binding] = yield* db
                .select({ owner: repoBindings.owner, name: repoBindings.name })
                .from(repoBindings)
                .where(eq(repoBindings.id, input.repoBindingId))

              return (
                binding?.owner.toLowerCase() === owner.toLowerCase() &&
                binding.name.toLowerCase() === name.toLowerCase()
              )
            })

          const published =
            input.provider === 'github' || input.provider === 'gitlab'
              ? publishedRelease(input.provider, eventName, input.payload)
              : undefined

          if (published !== undefined) {
            const { owner, name, ...facts } = published

            if (!(yield* isReceivingRepository(owner, name)))
              return yield* new BadRequestError('Provider webhook names a different repository than its delivery')

            // A release Kitman's own Run published is recorded once, by whichever of the Run and this delivery is first.
            yield* releaseRecords
              .recordPublished(
                { workspaceId: input.workspaceId, provider: input.provider, host, owner, name },
                { ...facts, publishedAt: facts.publishedAt ?? (yield* currentDate) }
              )
              .pipe(Effect.mapError(toApiError))

            return {
              provider: input.provider,
              eventName,
              ...(deliveryId === undefined ? undefined : { deliveryId }),
              changeRequestCount: 0,
              admittedLoopDispatchCount: 0
            }
          }

          const { normalized } = read

          if (
            read.subjects !== undefined &&
            normalized !== undefined &&
            !concerns(read.subjects, {
              owner: normalized.owner,
              name: normalized.repositoryName,
              number: normalized.externalId
            })
          )
            return yield* new BadRequestError(
              'Provider webhook names a different repository or ChangeRequest than its delivery'
            )

          if (normalized === undefined) {
            const delivery = branchPipelineOf(input.provider, input.payload)

            const repositories =
              delivery === undefined
                ? []
                : yield* db
                    .select({ id: repoBindings.id, workspaceId: repoBindings.workspaceId, teamId: repoBindings.teamId })
                    .from(repoBindings)
                    .where(
                      and(
                        eq(repoBindings.workspaceId, input.workspaceId),
                        eq(repoBindings.provider, input.provider),
                        eq(repoBindings.status, 'active'),
                        eq(repoBindings.host, host),
                        sql`lower(${repoBindings.owner}) = ${delivery.owner.toLowerCase()}`,
                        sql`lower(${repoBindings.name}) = ${delivery.name.toLowerCase()}`,
                        input.repoBindingId === undefined ? undefined : eq(repoBindings.id, input.repoBindingId)
                      )
                    )

            const admitted = yield* Effect.forEach(repositories, repository =>
              Effect.gen(function* () {
                if (delivery === undefined) return []

                return [
                  yield* events.ingest({
                    ingress: branchPipelineIngress({
                      repository,
                      integration,
                      provider: input.provider,
                      host,
                      delivery,
                      ...(deliveryId === undefined ? undefined : { deliveryId }),
                      receivedAt: yield* currentDate,
                      bodyBytes: input.bodyBytes
                    }),
                    authorization: {
                      workspaceId: repository.workspaceId,
                      ...(repository.teamId === null ? undefined : { teamId: repository.teamId }),
                      trustedSource: true,
                      canWrite: true
                    }
                  })
                ]
              })
            )

            providerWebhookTelemetry.histogram(
              'change_request_activity_latency_seconds',
              Math.max(0, (providerWebhookTelemetry.now() - activityStartedAt) / 1_000),
              { provider: input.provider, outcome: repositories.length === 0 ? 'ignored' : 'recorded' }
            )

            return {
              provider: input.provider,
              eventName,
              ...(deliveryId === undefined ? undefined : { deliveryId }),
              changeRequestCount: 0,
              admittedLoopDispatchCount: startedIn(admitted.flat())
            }
          }

          // Accepted and left alone, not refused: a forge stops a webhook that keeps failing, and after a rename the
          // repository goes by another name than its binding.
          if (!(yield* isReceivingRepository(normalized.owner, normalized.repositoryName)))
            return {
              provider: input.provider,
              eventName,
              ...(deliveryId === undefined ? undefined : { deliveryId }),
              changeRequestCount: 0,
              admittedLoopDispatchCount: 0
            }

          const complete = completed(normalized)
          const settings = objectValue(integration.settingsJson)

          // A GitHub App's account is the one it is installed on, maybe a person; its own reviews are a bot's.
          const kitmanAccountId =
            stringProperty(settings, 'authKind') === 'github_app'
              ? undefined
              : stringProperty(settings, 'externalAccountId')

          const signalled =
            complete === undefined ? [] : yield* signalledTasks(db, taskKeys, input.workspaceId, complete)

          let matches = yield* findMatchingChangeRequests(db, input.workspaceId, normalized)
          let attached: ChangeRequestRow | undefined

          if (matches.length === 0 && complete !== undefined) {
            attached = yield* attachKnownChangeRequest(db, input.workspaceId, complete, signalled, yield* currentDate)
            matches = yield* findMatchingChangeRequests(db, input.workspaceId, normalized)
          }

          const admitWatched = (
            changeRequest: ChangeRequestRow,
            ingress: TriggerIngress,
            watched: ReturnType<typeof changeRequestWatchEvents>
          ) =>
            Effect.forEach(watched, event =>
              events.ingest({
                ingress: watchIngress(ingress, event),
                authorization: {
                  workspaceId: changeRequest.workspaceId,
                  ...(changeRequest.teamId === null ? undefined : { teamId: changeRequest.teamId }),
                  trustedSource: true,
                  canWrite: true
                }
              })
            )

          /**
           * Admits what a stale delivery says of the merge queue. A removal is something that happened, not a state a
           * later read of Kitman's shows, and `updated_at`, which dates the delivery, may be from before it.
           */
          const admitStaleRemoval = (changeRequest: ChangeRequestRow) =>
            Effect.gen(function* () {
              const removals = changeRequestWatchEvents(changeRequest, normalized).filter(
                watched => watched.type === 'change_request.dequeued'
              )

              if (removals.length === 0) return []

              const now = yield* currentDate
              const snapshot = completeWebhookSnapshot(changeRequest, normalized)
              const taskIds = yield* ChangeRequestTasks.tasksOf(db, changeRequest.id)
              const [event] = providerLiveEvents(changeRequest, taskIds, snapshot, now, deliveryId)

              const ingress = providerWebhookIngress({
                changeRequest,
                integration,
                normalized: snapshot,
                ...(deliveryId === undefined ? undefined : { deliveryId }),
                event,
                receivedAt: now,
                bodyBytes: input.bodyBytes
              })

              return yield* admitWatched(changeRequest, ingress, removals)
            })

          const startedCounts = yield* Effect.forEach(
            matches,
            changeRequest =>
              Effect.gen(function* () {
                const now = yield* currentDate

                // A person's review stands however stale the rest of the delivery is.
                yield* domainChanges.commitOptional({
                  mutate: ({ db: tx }) =>
                    Effect.map(
                      recordPersonForgeReview(tx, changeRequest, normalized, kitmanAccountId, now),
                      reviewIds =>
                        reviewIds.length === 0
                          ? undefined
                          : { result: reviewIds, events: [forgeReviewLiveEvent(changeRequest, reviewIds, now)] }
                    )
                })

                if (entirelyStale(changeRequest, normalized)) {
                  const observationId = `${providerLiveEventId(changeRequest, completeWebhookSnapshot(changeRequest, normalized), deliveryId)}:observation`
                  yield* db
                    .insert(changeRequestObservations)
                    .values(staleObservationValues(changeRequest, normalized, observationId, now))
                    .onConflictDoNothing()

                  const merged = mergeTime(normalized)

                  if (merged !== undefined)
                    yield* db
                      .update(changeRequests)
                      .set({ ...merged, updatedAt: sql`${changeRequests.updatedAt}` })
                      .where(and(eq(changeRequests.id, changeRequest.id), eq(changeRequests.status, 'merged')))

                  return startedIn(yield* admitStaleRemoval(changeRequest))
                }

                const bounded = yield* mergeBudget

                const reported = yield* withMerge(
                  changeRequest,
                  normalized,
                  integration,
                  attached?.id === changeRequest.id
                )

                const snapshot = completeWebhookSnapshot(changeRequest, reported)

                const merged = yield* bounded(mergeParentsOf(changeRequest, reported, integration)).pipe(
                  Effect.orElseSucceed(() => undefined)
                )

                const linkedBefore = yield* ChangeRequestTasks.tasksOf(db, changeRequest.id)

                const forgeDelivery = yield* bounded(
                  forgeDeliveryOf(
                    changeRequest,
                    snapshot,
                    [...new Set([...linkedBefore, ...signalled.map(task => task.taskId)])],
                    integration
                  )
                ).pipe(Effect.orElseSucceed(() => undefined))

                const committed = yield* domainChanges
                  .commitOptional<{
                    readonly event: LiveEvent
                    readonly taskIds: readonly string[]
                    readonly mergeRevision: string | null
                    readonly updated: ChangeRequestRow
                    readonly delivered: readonly Event[]
                  }>({
                    mutate: ({ db: tx }) =>
                      Effect.gen(function* () {
                        const eventId = providerLiveEventId(changeRequest, snapshot, deliveryId)

                        if (deliveryId !== undefined) {
                          const [existing] = yield* findExistingLiveEvent(tx, eventId)

                          if (existing !== undefined) return
                        }

                        const [updated] = yield* tx
                          .update(changeRequests)
                          .set({
                            url: snapshot.url,
                            title: snapshot.title,
                            sourceBranch: snapshot.sourceBranch,
                            targetBranch: snapshot.targetBranch,
                            status: snapshot.status,
                            draft: snapshot.draft,
                            providerMetadataJson: snapshot.providerMetadata,
                            // A merge leaves one revision: the first known stands, even one written since the read.
                            mergeRevision: sql<
                              string | null
                            >`coalesce(${changeRequests.mergeRevision}, ${snapshot.mergeRevision ?? null})`,
                            ...mergeTime(snapshot),
                            mergedAfter: reportedMergedAfter(changeRequest, normalized, now),
                            ...(merged === undefined
                              ? undefined
                              : {
                                  mergedOnto: sql<string>`coalesce(${changeRequests.mergedOnto}, ${merged.mergedOnto})`,
                                  mergedHead: sql<string>`coalesce(${changeRequests.mergedHead}, ${merged.mergedHead})`
                                }),
                            lastObservedAt: now,
                            updatedAt: now
                          })
                          .where(eq(changeRequests.id, changeRequest.id))
                          .returning()

                        if (!updated)
                          return yield* Effect.die(new Error('ChangeRequest provider refresh did not return a row'))

                        const previousHead =
                          attached?.id === changeRequest.id
                            ? undefined
                            : changeRequest.providerMetadataJson.headCommitSha

                        const nextHead = updated.providerMetadataJson.headCommitSha

                        if (
                          changeRequest.providerMetadataJson.forked !== true &&
                          updated.providerMetadataJson.forked !== true &&
                          nextHead !== undefined &&
                          nextHead.toLowerCase() !== previousHead?.toLowerCase()
                        )
                          yield* enqueueChangeRequestDiffStatsIn(tx, {
                            workspaceId: updated.workspaceId,
                            repoBindingId: updated.repoBindingId,
                            sourceBranch: updated.sourceBranch,
                            changeRequestId: updated.id,
                            headSha: nextHead
                          })

                        yield* tx
                          .insert(changeRequestObservations)
                          .values({
                            id: `${eventId}:observation`,
                            workspaceId: updated.workspaceId,
                            teamId: updated.teamId,
                            changeRequestId: updated.id,
                            status: snapshot.status,
                            draft: snapshot.draft,
                            headSha: snapshot.providerMetadata.headCommitSha ?? null,
                            baseSha: snapshot.providerMetadata.baseCommitSha ?? null,
                            providerObjectDigest: canonicalSha256({
                              provider: normalized.provider,
                              host: normalized.host,
                              owner: normalized.owner,
                              repositoryName: normalized.repositoryName,
                              externalId: normalized.externalId,
                              status: snapshot.status,
                              draft: snapshot.draft,
                              providerMetadata: snapshot.providerMetadata
                            }),
                            safeEvidenceJson: {
                              event: snapshot.event,
                              status: snapshot.status,
                              draft: snapshot.draft,
                              sourceBranch: snapshot.sourceBranch,
                              targetBranch: snapshot.targetBranch,
                              providerMetadata: snapshot.providerMetadata
                            },
                            observedAt: now,
                            createdAt: now
                          })
                          .onConflictDoNothing()

                        // Every Task a signal names is one it delivers, unless a person unlinked that Task.
                        for (const task of signalled)
                          yield* noticed(
                            ChangeRequestTasks.linkBySignal(tx, {
                              changeRequestId: updated.id,
                              teamId: updated.teamId,
                              taskId: task.taskId,
                              workspaceId: updated.workspaceId,
                              actor: task.actor
                            })
                          )

                        const taskIds = yield* ChangeRequestTasks.tasksOf(tx, updated.id)

                        yield* noticed(
                          observedChangeRequest({
                            tx,
                            ...(changeRequest.id === attached?.id ? undefined : { before: changeRequest }),
                            after: updated,
                            taskIds,
                            observationId: `${eventId}:observation`
                          })
                        )
                        yield* noticed(
                          announceDelivery(tx, changeRequest.id === attached?.id ? undefined : changeRequest, updated)
                        )

                        if (updated.status === 'merged')
                          yield* emitChangeRequestMergedSignalsIn(tx, updated, updated.mergedAt ?? now, taskIds)

                        // Recorded with the delivery, so a redelivery after a failure takes them in again.
                        const delivered = yield* recordDeliveryEventsIn(tx, {
                          changeRequest: updated,
                          reported: reported.providerMetadata,
                          taskIds,
                          forge: forgeDelivery,
                          at: now.toISOString()
                        })

                        const events = providerLiveEvents(updated, taskIds, snapshot, now, deliveryId)

                        return {
                          result: {
                            event: events[0],
                            taskIds,
                            mergeRevision: updated.mergeRevision,
                            updated,
                            delivered
                          },
                          events: [...events]
                        }
                      })
                  })
                  .pipe(
                    Effect.catch(error =>
                      isUniqueConstraintError(error) ? Effect.undefined : Effect.fail(toApiError(error))
                    )
                  )

                if (committed === undefined) {
                  if (deliveryId === undefined) return 0

                  const recorded = yield* recordedDeliveryEvents(
                    db,
                    changeRequest,
                    reported.providerMetadata.headCommitSha
                  )

                  return startedIn(yield* admitDelivered(changeRequest, recorded))
                }

                const { event, taskIds, mergeRevision, updated, delivered } = committed

                const ingress = providerWebhookIngress({
                  changeRequest,
                  integration,
                  normalized: snapshot,
                  ...(deliveryId === undefined ? undefined : { deliveryId }),
                  event,
                  receivedAt: now,
                  bodyBytes: input.bodyBytes
                })

                const admission = yield* events.ingest({
                  ingress,
                  authorization: {
                    workspaceId: changeRequest.workspaceId,
                    ...(changeRequest.teamId === null ? undefined : { teamId: changeRequest.teamId }),
                    trustedSource: true,
                    canWrite: true
                  }
                })

                const watches = yield* admitWatched(
                  changeRequest,
                  ingress,
                  changeRequestWatchEvents({ ...changeRequest, mergeRevision }, reported, taskIds)
                )

                const deliveries = yield* admitDelivered(updated, delivered)

                yield* inheritOnHead(
                  changeRequest,
                  snapshot,
                  integration,
                  changeRequest.id === attached?.id || normalized.event === 'change_request_opened'
                )

                if (snapshot.status === 'merged')
                  yield* bounded(inheritOnMerged(changeRequest, integration)).pipe(Effect.ignore)

                return startedIn([admission, ...watches, ...deliveries])
              }),
            { concurrency: 1 }
          )

          providerWebhookTelemetry.histogram(
            'change_request_activity_latency_seconds',
            Math.max(0, (providerWebhookTelemetry.now() - activityStartedAt) / 1_000),
            {
              provider: input.provider,
              outcome: matches.length === 0 ? 'ignored' : 'recorded'
            }
          )

          return {
            provider: input.provider,
            eventName,
            ...(deliveryId === undefined ? undefined : { deliveryId }),
            normalizedEvent: normalized.event,
            changeRequestCount: matches.length,
            admittedLoopDispatchCount: startedCounts.reduce((sum, count) => sum + count, 0)
          }
        })
    })
  })
)
