import { ApplicationError, ForgeProviderError, type ForgeDeliveryError } from '@kitman/application'
import type {
  DeliveryOperationRequest,
  DeliveryPolicy,
  GitHubDeliveryExpectation,
  GitHubProviderObservation,
  GitLabDeliveryExpectation,
  GitLabProviderObservation
} from '@kitman/core'
import * as Effect from 'effect/Effect'
import * as Predicate from 'effect/Predicate'
import type { ForgeProvider, ForgeVerb } from 'forges'
import { ForbiddenError, HttpError } from '../http-error'
import { approvalsSupported } from './client'
import { fullySupported, refusal } from './errors'
import { managedDescription, type ChangeRequestSnapshot, type DeliveryForge, type NewChangeRequest } from './forge'
import { isRawOperation, rawSupported, type RawOperation } from './raw'

type Expectation = GitHubDeliveryExpectation | GitLabDeliveryExpectation

type ObservationOf<E extends Expectation> = E extends GitHubDeliveryExpectation
  ? GitHubProviderObservation
  : GitLabProviderObservation

type Operation = DeliveryOperationRequest['operation']

/** What each delivery operation reaches on the forge, so an unsupported one is refused before anything is sent. */
type Need = ForgeVerb | RawOperation | ((provider: ForgeProvider) => boolean)

const operationNeeds: Record<Operation, readonly Need[]> = {
  create_branch: ['createBranch', 'branchHead'],
  push_commit: ['moveBranch', 'branchHead', 'commits.get'],
  create_change_request: ['threads.create', 'threads.get', 'changeRequestsFrom', 'branchHead'],
  create_final_change_request: ['threads.create', 'threads.get', 'changeRequestsFrom', 'branchHead'],
  update_target: ['retarget', 'threads.get', 'branchHead'],
  request_review: ['threads.requestReview', 'threads.get', 'branchHead'],
  record_review: ['users.me', 'approveAt', approvalsSupported, 'threads.get', 'branchHead'],
  update_description: ['threads.update', 'threads.get', 'branchHead'],
  reply_review_thread: ['threads.reviewThreads', 'threads.replyToReviewComment', 'threads.get', 'branchHead'],
  set_draft_state: ['setDraft', 'threads.get', 'branchHead'],
  publish_check: ['checks.report', 'checks.list'],
  set_change_request_state: ['threads.update', 'threads.get', 'branchHead'],
  enqueue_merge_queue: ['enqueueMerge', 'queueEntry', 'threads.get', 'branchHead'],
  delete_merged_branch: ['deleteBranch', 'threads.get', 'branchHead'],
  merge_intermediate: ['threads.merge', 'threads.get', 'branchHead', 'commits.get'],
  merge_final: ['threads.merge', 'threads.get', 'branchHead', 'commits.get']
}

/** The refusal for `operation` when `provider` cannot run every call it needs; a missing grant is refused the same way. */
export function deliveryRefusal(provider: ForgeProvider, operation: Operation): ForbiddenError | undefined {
  const supported = operationNeeds[operation].every(need =>
    Predicate.isFunction(need)
      ? need(provider)
      : isRawOperation(need)
        ? rawSupported(provider, need)
        : fullySupported(provider, need)
  )

  return supported ? undefined : refusal(provider.forge, operation)
}

function required<Value>(value: Value | undefined, label: string): Value {
  if (value === undefined) throw new ApplicationError('DELIVERY_IDENTITY_INCOMPLETE', `${label} is required`)

  return value
}

function changeRequestNumber(expectation: Expectation) {
  return 'repositoryId' in expectation ? expectation.pullRequestNumber : expectation.mergeRequestIid
}

function pinned(expectation: Expectation) {
  return {
    number: required(changeRequestNumber(expectation), 'ChangeRequest number'),
    sourceBranch: required(expectation.sourceBranch, 'Source branch'),
    targetBranch: required(expectation.targetBranch, 'Target branch'),
    sourceSha: required(expectation.sourceSha, 'Source SHA'),
    targetSha: required(expectation.targetSha, 'Target SHA'),
    effectMarker: expectation.effectMarker
  }
}

function newChangeRequest(
  request: Extract<DeliveryOperationRequest, { operation: 'create_change_request' | 'create_final_change_request' }>,
  expectation: Expectation
): NewChangeRequest {
  return {
    sourceBranch: required(expectation.sourceBranch, 'Source branch'),
    targetBranch: required(expectation.targetBranch, 'Target branch'),
    sourceSha: required(expectation.sourceSha, 'Source SHA'),
    targetSha: required(expectation.targetSha, 'Target SHA'),
    title: request.title,
    ...(request.operation === 'create_change_request' && request.managedContent !== undefined
      ? { body: managedDescription('', expectation.effectMarker, request.managedContent) }
      : undefined),
    ...(request.operation === 'create_change_request' && request.draft !== undefined
      ? { draft: request.draft }
      : undefined),
    effectMarker: expectation.effectMarker
  }
}

type Observed = Partial<
  Pick<ChangeRequestSnapshot, 'number' | 'sourceBranch' | 'targetBranch' | 'sourceSha' | 'targetSha'>
> & { readonly providerObjectId?: string; readonly resultingSha?: string }

function observation<E extends Expectation>(expectation: E, observed: Observed = {}): ObservationOf<E> {
  const number = observed.number ?? changeRequestNumber(expectation)
  const sourceBranch = observed.sourceBranch ?? expectation.sourceBranch
  const targetBranch = observed.targetBranch ?? expectation.targetBranch
  const sourceSha = observed.sourceSha ?? expectation.sourceSha
  const targetSha = observed.targetSha ?? expectation.targetSha

  const repository =
    'repositoryId' in expectation
      ? {
          repositoryId: expectation.repositoryId,
          ...(number === undefined ? undefined : { pullRequestNumber: number })
        }
      : { projectId: expectation.projectId, ...(number === undefined ? undefined : { mergeRequestIid: number }) }

  // SAFETY: the repository fields above follow the expectation's own forge.
  return {
    operation: expectation.operation,
    host: expectation.host,
    ...repository,
    ...(observed.providerObjectId === undefined ? undefined : { providerObjectId: observed.providerObjectId }),
    ...(sourceBranch === undefined ? undefined : { sourceBranch }),
    ...(targetBranch === undefined ? undefined : { targetBranch }),
    ...(sourceSha === undefined ? undefined : { sourceSha }),
    ...(targetSha === undefined ? undefined : { targetSha }),
    effectMarker: expectation.effectMarker,
    ...(observed.resultingSha === undefined ? undefined : { resultingSha: observed.resultingSha })
  } as ObservationOf<E>
}

/** Refusals and request-guard rejections reach the ledger as provider errors it can settle. */
function deliveryErrors<A, E>(
  effect: Effect.Effect<A, E>
): Effect.Effect<A, Exclude<E, HttpError> | ForgeProviderError> {
  return Effect.mapError(effect, error => {
    if (error instanceof HttpError)
      return new ForgeProviderError(
        error instanceof ForbiddenError ? 'UNSUPPORTED_PROVIDER_CAPABILITY' : 'PROVIDER_REQUEST_REJECTED',
        error.message
      )

    // SAFETY: `error` is not an HttpError, so it is one of E's other members.
    return error as Exclude<E, HttpError>
  })
}

interface DeliveryInput<E extends Expectation> {
  readonly forge: DeliveryForge
  readonly request: DeliveryOperationRequest
  readonly expectation: E
}

export function executeDelivery<E extends Expectation>(
  input: DeliveryInput<E> & { readonly policy: Pick<DeliveryPolicy, 'verification'> }
): Effect.Effect<ObservationOf<E>, ForgeDeliveryError> {
  const { forge, request, expectation } = input

  return deliveryErrors(
    Effect.gen(function* () {
      switch (request.operation) {
        case 'create_branch': {
          const sha = yield* forge.createBranch(
            required(expectation.sourceBranch, 'Source branch'),
            required(expectation.targetSha, 'Target SHA')
          )

          return observation(expectation, { providerObjectId: sha })
        }

        case 'push_commit': {
          const sha = yield* forge.moveBranch(
            required(expectation.sourceBranch, 'Source branch'),
            required(expectation.targetSha, 'Previous branch SHA'),
            required(expectation.sourceSha, 'Source SHA')
          )

          return observation(expectation, { providerObjectId: sha, resultingSha: sha })
        }

        case 'create_change_request':
        case 'create_final_change_request': {
          const created = yield* forge.createChangeRequest(newChangeRequest(request, expectation))

          return observation(expectation, { ...created, providerObjectId: created.number })
        }

        case 'update_target': {
          const target = pinned(expectation)
          const current = yield* forge.readChangeRequest(target.number)

          if (current === null)
            return yield* new ApplicationError('CHANGE_REQUEST_NOT_FOUND', 'The ChangeRequest was not found')

          return observation(
            expectation,
            yield* forge.retarget({
              ...target,
              currentTargetBranch: current.targetBranch,
              currentTargetSha: current.targetSha
            })
          )
        }

        case 'request_review':
          return observation(expectation, yield* forge.requestReview({ ...pinned(expectation), ...request }))
        case 'record_review':
          return observation(expectation, {
            providerObjectId: yield* forge.recordReview(pinned(expectation))
          })
        case 'update_description':
          return observation(expectation, yield* forge.updateDescription({ ...pinned(expectation), ...request }))
        case 'reply_review_thread':
          return observation(expectation, {
            providerObjectId: yield* forge.replyToReviewThread({ ...pinned(expectation), ...request })
          })
        case 'set_draft_state':
          return observation(expectation, yield* forge.setDraft({ ...pinned(expectation), draft: request.draft }))
        case 'publish_check':
          return observation(expectation, {
            providerObjectId: yield* forge.publishCheck({
              sourceSha: required(expectation.sourceSha, 'Source SHA'),
              effectMarker: expectation.effectMarker,
              name: request.name,
              status: request.status,
              ...(request.conclusion === undefined ? undefined : { conclusion: request.conclusion }),
              title: request.title,
              summary: request.summary,
              requiredChecks: input.policy.verification.requiredChecks
            })
          })
        case 'set_change_request_state':
          return observation(expectation, yield* forge.setState({ ...pinned(expectation), state: request.state }))
        case 'enqueue_merge_queue':
          yield* forge.enqueue(pinned(expectation))

          return observation(expectation)
        case 'delete_merged_branch':
          yield* forge.deleteMergedBranch(pinned(expectation))

          return observation(expectation)
        case 'merge_intermediate':
        case 'merge_final':
          return observation(expectation, { resultingSha: yield* forge.merge(pinned(expectation)) })
      }
    })
  )
}

export function lookupDelivery<E extends Expectation>(
  input: DeliveryInput<E>
): Effect.Effect<ObservationOf<E> | null, ForgeDeliveryError> {
  const { forge, request, expectation } = input

  return deliveryErrors(
    Effect.gen(function* () {
      switch (request.operation) {
        case 'create_change_request':
        case 'create_final_change_request': {
          const found = yield* forge.findChangeRequest(newChangeRequest(request, expectation))

          return found === null ? null : observation(expectation, { ...found, providerObjectId: found.number })
        }

        case 'publish_check': {
          const id = yield* forge.findCheck({
            sourceSha: required(expectation.sourceSha, 'Source SHA'),
            effectMarker: expectation.effectMarker
          })

          return id === null ? null : observation(expectation, { providerObjectId: id })
        }

        case 'reply_review_thread': {
          const id = yield* forge.findReviewReply({ ...pinned(expectation), ...request })

          return id === null ? null : observation(expectation, { providerObjectId: id })
        }

        case 'request_review':
          return (yield* forge.hasRequestedReviewers({ ...pinned(expectation), ...request }))
            ? observation(expectation)
            : null
        case 'record_review': {
          const principal = yield* forge.findRecordedReview(pinned(expectation))

          return principal === null ? null : observation(expectation, { providerObjectId: principal })
        }

        case 'enqueue_merge_queue':
          return (yield* forge.isQueued(pinned(expectation))) ? observation(expectation) : null
        case 'merge_intermediate':
        case 'merge_final': {
          const merge = yield* forge.findMerge(pinned(expectation))

          return merge === null
            ? null
            : observation(expectation, { ...merge.changeRequest, resultingSha: merge.resultingSha })
        }

        case 'create_branch':
        case 'push_commit': {
          const sha = yield* forge.readBranch(required(expectation.sourceBranch, 'Source branch'))

          if (sha === null) return null

          if (request.operation === 'push_commit')
            return observation(expectation, { providerObjectId: sha, resultingSha: sha })

          // A branch Kitman created at another commit is reported where it is, for the ledger to refuse.
          return sha.toLowerCase() === required(expectation.targetSha, 'Branch SHA').toLowerCase()
            ? observation(expectation, { providerObjectId: sha })
            : observation({ ...expectation, targetSha: sha }, { providerObjectId: sha })
        }

        case 'delete_merged_branch':
        case 'set_change_request_state':
        case 'set_draft_state':
        case 'update_description':
        case 'update_target': {
          const target = pinned(expectation)
          const current = yield* forge.readChangeRequest(target.number)

          if (current === null) return null

          if (request.operation === 'delete_merged_branch')
            return (yield* forge.readBranch(target.sourceBranch)) === null ? observation(expectation, current) : null

          if (request.operation === 'set_change_request_state')
            return current.state === (request.state === 'open' ? 'opened' : 'closed')
              ? observation(expectation, current)
              : null

          if (request.operation === 'set_draft_state') {
            const state = yield* forge.readDeliveryState(target)

            return state.draft === request.draft ? observation(expectation, state) : null
          }

          if (request.operation === 'update_description')
            return (yield* forge.hasManagedDescription({ ...target, ...request }))
              ? observation(expectation, current)
              : null

          return observation(expectation, current)
        }
      }
    })
  )
}
