import { guard } from '@kitman/core/schema'
import * as RuntimeType from '@kitman/core/runtime-type'
import { currentDate, earlierDate, toDate } from '@kitman/core/time'
import { emitChangeRequestMergedSignalsIn } from '@kitman/application'
import {
  ChangeRequestProviderMetadata as ChangeRequestProviderMetadataSchema,
  ChangeRequestReviewProviderActionRef as ChangeRequestReviewProviderActionRefSchema,
  ChangeRequestReviewSafeSummary as ChangeRequestReviewSafeSummarySchema,
  LiveEventTypes,
  createId,
  evaluateChangeRequestReadiness,
  scanDurableSurface,
  type RedactionClassifications,
  type ActorType,
  type ChangeRequest,
  type ChangeRequestFiles,
  type ChangeRequestProviderMetadata,
  type ChangeRequestReadiness,
  type ChangeRequestReview,
  type ChangeRequestReviewComment,
  type ChangeRequestReviewCommentDraft,
  type ChangeRequestReviewOutcome,
  type ChangeRequestReviewProviderActionRef,
  reviewCommentStatus,
  type ReviewNoteDelivery,
  type ChangeRequestStatus,
  type RepoBindingProvider
} from '@kitman/core'
import {
  agents,
  changeRequestObservations,
  changeRequestReviewComments,
  changeRequestReviews,
  changeRequests,
  changeRequestTasks,
  integrations,
  runMessageObservations,
  runMessages,
  runs,
  stepAttempts,
  teams,
  taskThreadEntries,
  tasks,
  workSessions
} from '@kitman/db'
import { and, asc, desc, eq, inArray, isNull, lt, lte, notInArray, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import {
  announceDelivery,
  ChangeRequestTasks,
  enqueueChangeRequestDiffStatsIn,
  EventService,
  ForgeProviderError,
  forgetWalked,
  inheritApproval,
  inheritOnMerge,
  latestReportedPipeline,
  mergedAfter,
  observedChangeRequest,
  repositoryProfileChecksAt,
  settleApprovalQuestionsIn,
  teamDelivery,
  unannounced
} from '@kitman/application'
import { Notifications, TaskProgress } from '@kitman/tasks/application'
import { TaskId } from '@kitman/tasks/domain'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ConflictError, InternalError, NotFoundError } from '../http-error'
import { Db, type DbValue } from '../infra/db'
import { assertChangeRequestProviderPath } from './change-request-provider-url'
import { filesAtHead } from '../forge-gateway/changed-files'
import { forgeLabel } from '../forge-gateway/errors'
import { refreshChangeRequest } from '../forge-gateway/refresh'
import { announceInherited, forgeHistory, readMergeParents } from './approved-revisions'
import { askMerge, changeRequestForgeClient } from './change-request-forge-client'
import type { ForgeClient } from '../forge-gateway/client'
import { forgeCapabilities, ForgeConnectionService, forgeConnectionSettings } from './forge-connection.service'
import { createDomainChangeModule } from './domain-change'
import { liveEvent, taskLiveEvent } from './live-event-builder'
import { LiveEventService } from './live-event.service'
import { resolveRepoBindingRow } from './repo-binding.service'
import { requireTeamContentAccessForActor, WorkspaceAccessService, teamContent } from './workspace-access.service'
import { threadActorFields } from './task-thread.service'

export interface ChangeRequestCreateInput {
  /** The Task the StepAttempt works on, which the ChangeRequest delivers. */
  readonly taskId: string
  readonly stepAttemptId: string
  readonly repoBindingId?: string
  readonly provider: RepoBindingProvider
  readonly host: string
  readonly owner: string
  readonly repositoryName: string
  readonly providerRepositoryId: string
  readonly url: string
  readonly externalId: string
  readonly title: string
  readonly sourceBranch: string
  readonly targetBranch: string
  readonly status: ChangeRequestStatus
  readonly draft?: boolean
  readonly providerMetadata?: ChangeRequestProviderMetadata
  readonly lastObservedAt?: string
}

export interface ChangeRequestUpdateInput {
  readonly url?: string
  readonly externalId?: string
  readonly title?: string
  readonly sourceBranch?: string
  readonly targetBranch?: string
  readonly status?: ChangeRequestStatus
  readonly draft?: boolean
  readonly providerMetadata?: ChangeRequestProviderMetadata
  readonly lastObservedAt?: string
}

interface ChangeRequestReviewCreateInput {
  readonly sessionId?: string
  readonly stepAttemptId?: string
  readonly outcome: ChangeRequestReviewOutcome
  readonly summary: string
  readonly providerActionRefs?: readonly ChangeRequestReviewProviderActionRef[]
  /** The head reviewed, which an approval must name; the ChangeRequest's head as Kitman last saw it when left out. */
  readonly headCommitSha?: string
  /** Comments a person anchored to the diff, recorded with the review; an id given is the one the note to its Run was checked with. */
  readonly comments?: readonly (ChangeRequestReviewCommentDraft & { readonly id?: string })[]
}

/** Where a request for changes sent its note: the steer on a Run, or why it reached none. */
export type ReviewDeliveryRecord =
  | { readonly runId: string; readonly messageIds: readonly string[] }
  | { readonly runId?: string; readonly error: string }

export interface ChangeRequestListOptions {
  readonly taskId?: string
  readonly runId?: string
  readonly status?: ChangeRequestStatus
  readonly limit?: number
}

interface ChangeRequestReviewListOptions {
  readonly limit?: number
}

interface ChangeRequestListValue {
  readonly items: ChangeRequest[]
}

interface ChangeRequestReviewListValue {
  readonly items: ChangeRequestReview[]
}

export interface ChangeRequestServiceValue {
  readonly list: (
    actor: ActorContext,
    teamId: string,
    options?: ChangeRequestListOptions
  ) => Effect.Effect<ChangeRequestListValue, Error>
  readonly get: (actor: ActorContext, changeRequestId: string) => Effect.Effect<ChangeRequest, Error>
  readonly getReadiness: (actor: ActorContext, changeRequestId: string) => Effect.Effect<ChangeRequestReadiness, Error>
  readonly refresh: (actor: ActorContext, changeRequestId: string) => Effect.Effect<ChangeRequest, Error>
  readonly reconcileDue: Effect.Effect<{ readonly refreshed: number; readonly failed: number }, Error>
  readonly create: (
    actor: ActorContext,
    teamId: string,
    input: ChangeRequestCreateInput
  ) => Effect.Effect<ChangeRequest, Error>
  readonly update: (
    actor: ActorContext,
    changeRequestId: string,
    input: ChangeRequestUpdateInput
  ) => Effect.Effect<ChangeRequest, Error>
  /** Links a Task the ChangeRequest delivers, lifting that Task's suppression. */
  readonly linkTask: (
    actor: ActorContext,
    changeRequestId: string,
    taskId: string
  ) => Effect.Effect<ChangeRequest, Error>
  /** Unlinks a Task, which no signal then links again until a person does. */
  readonly unlinkTask: (
    actor: ActorContext,
    changeRequestId: string,
    taskId: string
  ) => Effect.Effect<ChangeRequest, Error>
  /** What the ChangeRequest changes, read from its forge each time. */
  readonly files: (actor: ActorContext, changeRequestId: string) => Effect.Effect<ChangeRequestFiles, Error>
  readonly listReviews: (
    actor: ActorContext,
    changeRequestId: string,
    options?: ChangeRequestReviewListOptions
  ) => Effect.Effect<ChangeRequestReviewListValue, Error>
  readonly recordReview: (
    actor: ActorContext,
    changeRequestId: string,
    input: ChangeRequestReviewCreateInput
  ) => Effect.Effect<ChangeRequestReview, Error>
  /** The comments of its reviews, oldest first, each with where it stands. */
  readonly listReviewComments: (
    actor: ActorContext,
    changeRequestId: string,
    options?: { readonly reviewId?: string }
  ) => Effect.Effect<
    {
      readonly items: ChangeRequestReviewComment[]
      readonly notDelivered: readonly { readonly reviewId: string; readonly reason?: string }[]
    },
    Error
  >
  readonly resolveReviewComment: (
    actor: ActorContext,
    changeRequestId: string,
    commentId: string,
    resolved: boolean
  ) => Effect.Effect<ChangeRequestReviewComment, Error>
  readonly recordReviewDelivery: (
    actor: ActorContext,
    reviewId: string,
    delivery: ReviewDeliveryRecord
  ) => Effect.Effect<void, Error>
  /**
   * Takes a request for changes whose note reached no agent for sending again, so one request at a time sends it;
   * refused for any other review.
   */
  readonly claimReviewDelivery: (
    actor: ActorContext,
    changeRequestId: string,
    reviewId: string
  ) => Effect.Effect<ChangeRequestReview, Error>
  /** A review of the ChangeRequest, with where its note to a Run stands. */
  readonly reviewDelivery: (
    actor: ActorContext,
    changeRequestId: string,
    reviewId: string
  ) => Effect.Effect<{ readonly review: ChangeRequestReview; readonly delivery?: ReviewNoteDelivery }, Error>
}

export class ChangeRequestService extends Context.Service<ChangeRequestService, ChangeRequestServiceValue>()(
  'ChangeRequestService'
) {}

type ChangeRequestRow = typeof changeRequests.$inferSelect

type ChangeRequestReviewRow = typeof changeRequestReviews.$inferSelect

/** The database, or a transaction on it. */
type DbOrTx = DbValue | Parameters<Parameters<DbValue['transaction']>[0]>[0]

type TeamRow = { readonly id: string; readonly workspaceId: string; readonly name: string }

/** A head commit an approval can name, as the reviews route takes it. */
const fullCommitSha = /^[a-fA-F0-9]{40,64}$/

const ProviderMetadataValidator = guard(ChangeRequestProviderMetadataSchema)

const ReviewSummaryValidator = guard(ChangeRequestReviewSafeSummarySchema)

const ProviderActionRefValidator = guard(ChangeRequestReviewProviderActionRefSchema)

function actorType(value: string | null): ActorType | undefined {
  if (value === 'human' || value === 'delegated_agent' || value === 'agent') return value

  return undefined
}

function toChangeRequest(row: ChangeRequestRow, taskIds: readonly string[]): ChangeRequest {
  const providerMetadata = row.providerMetadataJson

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    taskIds: [...taskIds],
    ...(row.stepAttemptId === null ? undefined : { stepAttemptId: row.stepAttemptId }),
    repoBindingId: row.repoBindingId,
    provider: row.provider,
    host: row.host,
    owner: row.owner,
    repositoryName: row.repositoryName,
    providerRepositoryId: row.providerRepositoryId,
    url: row.url,
    externalId: row.externalId,
    title: row.title,
    sourceBranch: row.sourceBranch,
    targetBranch: row.targetBranch,
    status: row.status,
    draft: row.draft,
    ...(Object.keys(providerMetadata).length === 0 ? undefined : { providerMetadata }),
    ...(row.mergeRevision === null ? undefined : { mergeRevision: row.mergeRevision }),
    lastObservedAt: row.lastObservedAt.toISOString(),
    createdByActorType: row.createdByActorType,
    createdByActorId: row.createdByActorId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function toChangeRequestReview(row: ChangeRequestReviewRow): ChangeRequestReview {
  const reviewerActorType = actorType(row.reviewerActorType)

  return {
    id: row.id,
    workspaceId: row.workspaceId,
    ...(row.teamId === null ? undefined : { teamId: row.teamId }),
    changeRequestId: row.changeRequestId,
    ...(row.sessionId === null ? undefined : { sessionId: row.sessionId }),
    ...(row.stepAttemptId === null ? undefined : { stepAttemptId: row.stepAttemptId }),
    ...(reviewerActorType === undefined ? undefined : { reviewerActorType }),
    ...(row.reviewerActorId === null ? undefined : { reviewerActorId: row.reviewerActorId }),
    outcome: row.outcome,
    ...(row.headCommitSha === null ? undefined : { headCommitSha: row.headCommitSha }),
    summary: row.summary,
    providerActionRefs: row.providerActionRefsJson,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString()
  }
}

function observationValues(row: ChangeRequestRow, id: string) {
  return {
    id,
    workspaceId: row.workspaceId,
    teamId: row.teamId,
    changeRequestId: row.id,
    status: row.status,
    draft: row.draft,
    headSha: row.providerMetadataJson.headCommitSha ?? null,
    baseSha: row.providerMetadataJson.baseCommitSha ?? null,
    safeEvidenceJson: {
      status: row.status,
      draft: row.draft,
      sourceBranch: row.sourceBranch,
      targetBranch: row.targetBranch,
      providerMetadata: row.providerMetadataJson
    },
    observedAt: row.lastObservedAt,
    createdAt: row.updatedAt
  }
}

function listLimit(value: number | undefined) {
  if (value === undefined) return 50

  if (!Number.isInteger(value) || value < 1)
    throw new BadRequestError('ChangeRequest list limit must be a positive integer')

  return Math.min(value, 100)
}

function observedAt(value: string | undefined, now: Date) {
  if (value === undefined) return now
  const date = toDate(value)

  if (Number.isNaN(date.getTime())) throw new BadRequestError('ChangeRequest lastObservedAt must be a valid timestamp')

  return date
}

/** When the caller saw it unmerged; past now, its clock ran ahead and would hold `mergedAfter` past later Releases. */
const notMergedAt = (lastObservedAt: string | undefined, now: Date) => earlierDate(observedAt(lastObservedAt, now), now)

function assertProviderMetadata(value: ChangeRequestProviderMetadata | undefined) {
  if (value !== undefined && !ProviderMetadataValidator(value))
    throw new BadRequestError('ChangeRequest providerMetadata is not safe')
}

/** What a person may not write in a review; long text is feedback. */
const reviewTextRefusals: Partial<Record<(typeof RedactionClassifications)[number], string>> = {
  secret: 'secret',
  credential: 'credential',
  url: 'link with credentials or a query'
}

function assertReviewSummary(summary: string, reviewer: ActorType) {
  if (reviewer !== 'human') {
    if (!ReviewSummaryValidator(summary)) throw new BadRequestError('ChangeRequestReview summary is not safe')

    return
  }

  const refused = scanDurableSurface(summary, 'summary').findings.find(finding => finding.rule !== 'unbounded-text')

  if (refused !== undefined)
    throw new BadRequestError(
      `Remove the ${reviewTextRefusals[refused.classification] ?? 'unsafe content'} from your words and send them again`
    )
}

const unsettledRunStatuses = new Set(['pending', 'running', 'blocked'])

const sendingTimeoutMs = 60_000

/** How often the forge may answer naming no merge revision before reconciliation stops asking. */
const mergeRevisionLookupLimit = 3

/** How often asking the forge for a merge revision may fail before reconciliation stops asking. */
const mergeRevisionFailureLimit = 8

const reconciliationIntervalSeconds = 15 * 60

const ReconcileBackoffBaseMs = 2 * 60_000

const ReconcileBackoffMaxMs = 6 * 60 * 60 * 1_000

const MaxReconcileBackoffEntries = 5_000

/** Exponential backoff for repeated ChangeRequest reconciliation failures (2 m -> 4 m -> ... -> 6 h). */
export function reconcileBackoffDelayMs(failures: number) {
  return Math.min(ReconcileBackoffBaseMs * 2 ** Math.max(failures - 1, 0), ReconcileBackoffMaxMs)
}

const commitShaPattern = /^[a-fA-F0-9]{7,64}$/u

function assertReviewInput(input: ChangeRequestReviewCreateInput, reviewer: ActorType) {
  assertReviewSummary(input.summary, reviewer)

  for (const comment of input.comments ?? []) assertReviewSummary(comment.body, reviewer)

  for (const [index, ref] of (input.providerActionRefs ?? []).entries()) {
    if (!ProviderActionRefValidator(ref))
      throw new BadRequestError(`ChangeRequestReview providerActionRefs.${index} is not safe`)
  }
}

function assertProviderActionRefsMatchChangeRequest(
  input: ChangeRequestReviewCreateInput,
  changeRequest: ChangeRequestRow
) {
  for (const [index, ref] of (input.providerActionRefs ?? []).entries()) {
    if (ref.provider !== changeRequest.provider || ref.host.toLowerCase() !== changeRequest.host.toLowerCase()) {
      throw new BadRequestError(
        `ChangeRequestReview providerActionRefs.${index} provider must match ChangeRequest provider`
      )
    }

    if (ref.url === undefined) continue

    let url: URL

    try {
      url = new URL(ref.url)
    } catch {
      throw new BadRequestError(`ChangeRequestReview providerActionRefs.${index}.url must be a valid HTTP(S) URL`)
    }

    if (url.protocol !== 'https:' && url.protocol !== 'http:')
      throw new BadRequestError(`ChangeRequestReview providerActionRefs.${index}.url must be HTTP(S)`)

    if (url.username.length > 0 || url.password.length > 0)
      throw new BadRequestError(`ChangeRequestReview providerActionRefs.${index}.url must not contain credentials`)

    if (url.hostname.toLowerCase() !== changeRequest.host.toLowerCase()) {
      throw new BadRequestError(
        `ChangeRequestReview providerActionRefs.${index}.url host must match ChangeRequest provider host`
      )
    }
  }
}

function assertProviderUrl(input: {
  readonly provider: RepoBindingProvider
  readonly host: string
  readonly owner: string
  readonly repositoryName: string
  readonly url: string
  readonly externalId: string
}) {
  let url: URL

  try {
    url = new URL(input.url)
  } catch {
    throw new BadRequestError('ChangeRequest URL must be a valid HTTP(S) URL')
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new BadRequestError('ChangeRequest URL must be HTTP(S)')

  if (url.username.length > 0 || url.password.length > 0)
    throw new BadRequestError('ChangeRequest URL must not contain credentials')

  if (url.hostname.toLowerCase() !== input.host.toLowerCase())
    throw new BadRequestError('ChangeRequest URL host must match provider host')

  if (input.provider === 'generic_git') return

  assertChangeRequestProviderPath({
    provider: input.provider,
    owner: input.owner,
    repositoryName: input.repositoryName,
    pathname: url.pathname,
    externalId: input.externalId,
    errorSubject: 'ChangeRequest'
  })
}

function assertMatchesRepoBinding(
  input: Pick<ChangeRequestCreateInput, 'provider' | 'host' | 'owner' | 'repositoryName'>,
  repoBinding: { readonly provider: string; readonly host: string; readonly owner: string; readonly name: string }
) {
  if (
    repoBinding.provider !== input.provider ||
    repoBinding.host !== input.host ||
    repoBinding.owner !== input.owner ||
    repoBinding.name !== input.repositoryName
  ) {
    throw new BadRequestError('ChangeRequest provider identity must match RepoBinding')
  }
}

function assertChangeRequestUrl(
  input: Pick<ChangeRequestCreateInput, 'provider' | 'host' | 'owner' | 'repositoryName' | 'url' | 'externalId'>
) {
  assertProviderUrl(input)
}

export const ChangeRequestServiceLive = Layer.effect(
  ChangeRequestService,
  Effect.gen(function* () {
    const db = yield* Db
    const liveEvents = yield* LiveEventService
    const domainChanges = createDomainChangeModule(liveEvents)
    const workspaceAccess = yield* WorkspaceAccessService
    const notifications = yield* Notifications
    const progress = yield* TaskProgress
    const forgeConnections = yield* ForgeConnectionService
    const events = yield* Effect.serviceOption(EventService)

    const noticed = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(Notifications, notifications), Effect.provideService(TaskProgress, progress))

    /** Records an observation of the ChangeRequest and applies what changed since `before` to each Task it delivers. */
    const observe = (tx: DbOrTx, after: ChangeRequestRow, before: ChangeRequestRow | undefined, actor?: ActorContext) =>
      Effect.gen(function* () {
        const observationId = createId()
        const taskIds = yield* ChangeRequestTasks.tasksOf(tx, after.id)

        yield* tx.insert(changeRequestObservations).values(observationValues(after, observationId)).returning()
        yield* noticed(
          observedChangeRequest({
            tx,
            ...(before === undefined ? undefined : { before }),
            after,
            taskIds,
            observationId,
            ...(actor?.actorType === 'human' ? { byUserId: actor.actorId } : undefined)
          })
        )
        yield* noticed(announceDelivery(tx, before, after))

        if (after.status === 'merged' && before?.status !== 'merged')
          yield* emitChangeRequestMergedSignalsIn(tx, after, after.mergedAt ?? after.updatedAt, taskIds)
      })

    const loadTeam = (actor: ActorContext, teamId: string) =>
      Effect.gen(function* () {
        const [team] = yield* db
          .select({ id: teams.id, workspaceId: teams.organizationId, name: teams.name })
          .from(teams)
          .where(eq(teams.id, teamId))
          .limit(1)

        if (!team) return yield* new NotFoundError('Team not found')
        yield* requireTeamContentAccessForActor(workspaceAccess, actor, teamContent(team))

        return team
      })

    /** Each row as the API shows it, with the Tasks it delivers. */
    const shown = (rows: readonly ChangeRequestRow[]) =>
      Effect.map(
        ChangeRequestTasks.linkedTaskIds(
          db,
          rows.map(row => row.id)
        ),
        tasksOf => rows.map(row => toChangeRequest(row, tasksOf(row.id)))
      )

    const shownOne = (row: ChangeRequestRow) =>
      Effect.map(ChangeRequestTasks.tasksOf(db, row.id), taskIds => toChangeRequest(row, taskIds))

    /** Whether `actor` opened the ChangeRequest, themselves or through a tool of theirs. */
    const openedBy = (actor: ActorContext, changeRequest: ChangeRequestRow) =>
      Effect.gen(function* () {
        if (changeRequest.createdByActorId === actor.actorId) return true

        if (actor.actorType !== 'human' || changeRequest.createdByActorType !== 'delegated_agent') return false

        const [ownTool] = yield* db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.id, changeRequest.createdByActorId), eq(agents.userId, actor.userId)))
          .limit(1)

        return ownTool !== undefined
      })

    /**
     * An approval counts toward merging, so only a person approves here, naming the head they read. Kitman cannot tell
     * a delegated tool from a Step's Code Mode, which acts on one, so neither a tool nor an agent may approve.
     */
    const approvalRefusal = (actor: ActorContext, head: string | undefined, opened: boolean) => {
      if (actor.actorType !== 'human')
        return 'Only a person can approve a ChangeRequest; an agent or a tool acting for a person cannot, because it may be working in the Run that wrote it'

      if (head === undefined) return 'An approval names the head it reviewed in headCommitSha'

      if (opened) return 'You cannot approve a ChangeRequest you opened'

      return undefined
    }

    const assertApprover = (
      actor: ActorContext,
      input: ChangeRequestReviewCreateInput,
      changeRequest: ChangeRequestRow
    ) =>
      Effect.gen(function* () {
        const refusal = approvalRefusal(actor, input.headCommitSha, yield* openedBy(actor, changeRequest))

        if (refusal !== undefined) return yield* new BadRequestError(refusal)
      })

    /** Whether `actor` may approve the head Kitman last saw, which an approval names in full. */
    const approvalOf = (actor: ActorContext, changeRequest: ChangeRequestRow) =>
      Effect.gen(function* () {
        const head = changeRequest.providerMetadataJson.headCommitSha

        const opened = yield* openedBy(actor, changeRequest)

        const refusal =
          head === undefined || !fullCommitSha.test(head)
            ? 'Kitman has not seen the full head commit; refresh the ChangeRequest'
            : approvalRefusal(actor, head, opened)

        return {
          allowed: refusal === undefined,
          ...(refusal === undefined ? undefined : { reason: refusal }),
          ...(opened ? { opened: true as const } : undefined)
        }
      })

    /** Each review's note delivery: its steers' outcomes, and what the Run that read it pushed since. */
    const reviewDeliveries = (reviews: readonly ChangeRequestReviewRow[]) =>
      Effect.gen(function* () {
        const now = yield* currentDate
        const messageIds = [...new Set(reviews.flatMap(review => review.deliveryMessageIds ?? []))]

        const messages =
          messageIds.length === 0
            ? []
            : yield* db
                .select({ id: runMessages.id, recipient: runMessages.recipientJson })
                .from(runMessages)
                .where(inArray(runMessages.id, messageIds))

        const outcomes =
          messageIds.length === 0
            ? []
            : yield* db
                .select({
                  messageId: runMessageObservations.messageId,
                  kind: runMessageObservations.kind,
                  actor: runMessageObservations.actorJson
                })
                .from(runMessageObservations)
                .where(
                  and(
                    inArray(runMessageObservations.messageId, messageIds),
                    inArray(runMessageObservations.kind, ['delivered', 'failed'])
                  )
                )

        const outcomeOf = new Map(outcomes.map(outcome => [outcome.messageId, outcome]))
        const recipientOf = new Map(messages.map(message => [message.id, message.recipient]))

        const readBy = (messageId: string) => {
          const recipient = recipientOf.get(messageId)

          if (recipient?.kind === 'step_attempt') return recipient.id
          const observed = outcomeOf.get(messageId)

          if (observed === undefined) return undefined
          const actor = RuntimeType.toJsonValue(observed.actor)

          return RuntimeType.isJsonObject(actor) && RuntimeType.isString(actor.stepAttemptId)
            ? actor.stepAttemptId
            : undefined
        }

        const readers = [
          ...new Set(reviews.flatMap(review => review.deliveryMessageIds?.flatMap(id => readBy(id) ?? []) ?? []))
        ]

        const readerRows =
          readers.length === 0
            ? []
            : yield* db
                .select({ id: stepAttempts.id, runId: stepAttempts.runId, createdAt: stepAttempts.createdAt })
                .from(stepAttempts)
                .where(inArray(stepAttempts.id, readers))

        const pushes =
          readerRows.length === 0
            ? []
            : yield* db
                .select({
                  runId: stepAttempts.runId,
                  revision: stepAttempts.revision,
                  createdAt: stepAttempts.createdAt
                })
                .from(stepAttempts)
                .where(
                  and(
                    inArray(stepAttempts.runId, [...new Set(readerRows.map(row => row.runId))]),
                    sql`${stepAttempts.revision} IS NOT NULL`
                  )
                )
                .orderBy(asc(stepAttempts.createdAt), asc(stepAttempts.id))

        const runIds = [...new Set(reviews.flatMap(review => review.deliveryRunId ?? []))]

        const settled = new Set(
          runIds.length === 0
            ? []
            : (yield* db
                .select({ id: runs.id, status: runs.status })
                .from(runs)
                .where(inArray(runs.id, runIds))).flatMap(run => (unsettledRunStatuses.has(run.status) ? [] : [run.id]))
        )

        const pushedAfter = (readerId: string) => {
          const reader = readerRows.find(row => row.id === readerId)

          return reader === undefined
            ? []
            : pushes.flatMap(push =>
                push.runId === reader.runId &&
                push.createdAt >= reader.createdAt &&
                push.revision !== null &&
                commitShaPattern.test(push.revision)
                  ? [push.revision]
                  : []
              )
        }

        return (review: ChangeRequestReviewRow): ReviewNoteDelivery | undefined => {
          const runId = review.deliveryRunId === null ? undefined : { runId: review.deliveryRunId }

          if (review.deliveryError !== null) return { state: 'failed', ...runId, reason: review.deliveryError }

          const ids = review.deliveryMessageIds ?? []

          if (review.deliveryMessageIds !== null && ids.length === 0)
            return review.updatedAt.getTime() < now.getTime() - sendingTimeoutMs
              ? { state: 'failed', ...runId, reason: 'Kitman stopped before it sent the note' }
              : { state: 'queued', ...runId }

          if (ids.length === 0) return undefined

          if (ids.some(id => outcomeOf.get(id)?.kind === 'failed'))
            return { state: 'failed', ...runId, reason: 'The agent’s Session ended before it read the note' }

          if (ids.some(id => outcomeOf.get(id) === undefined))
            return review.deliveryRunId !== null && settled.has(review.deliveryRunId)
              ? { state: 'failed', ...runId, reason: 'The Run settled before an agent read the note' }
              : { state: 'queued', ...runId }

          const reader = readBy(ids[0] ?? '')

          return {
            state: 'delivered',
            ...runId,
            pushed: reader === undefined ? [] : pushedAfter(reader),
            ...(review.deliveryRunId !== null && settled.has(review.deliveryRunId) ? { settled: true } : undefined)
          }
        }
      })

    /** A ChangeRequest's review comments, each with where it stands. */
    const reviewComments = (changeRequestId: string, reviewId?: string) =>
      Effect.gen(function* () {
        const rows = yield* db
          .select({ comment: changeRequestReviewComments, review: changeRequestReviews })
          .from(changeRequestReviewComments)
          .innerJoin(changeRequestReviews, eq(changeRequestReviews.id, changeRequestReviewComments.reviewId))
          .where(
            and(
              eq(changeRequestReviewComments.changeRequestId, changeRequestId),
              reviewId === undefined ? undefined : eq(changeRequestReviewComments.reviewId, reviewId)
            )
          )
          .orderBy(asc(changeRequestReviews.createdAt), asc(changeRequestReviewComments.position))

        const deliveryOf = yield* reviewDeliveries([...new Map(rows.map(({ review }) => [review.id, review])).values()])

        return rows.map(({ comment, review }) => {
          const authorActorType = actorType(comment.authorActorType)
          const delivery = deliveryOf(review)
          const resolvedAt = comment.resolvedAt?.toISOString()

          return {
            id: comment.id,
            changeRequestId: comment.changeRequestId,
            reviewId: comment.reviewId,
            path: comment.path,
            side: comment.side,
            startLine: comment.startLine,
            endLine: comment.endLine,
            headCommitSha: comment.headCommitSha,
            ...(comment.linesDigest === null ? undefined : { linesDigest: comment.linesDigest }),
            body: comment.body,
            ...(authorActorType === undefined ? undefined : { authorActorType }),
            ...(comment.authorActorId === null ? undefined : { authorActorId: comment.authorActorId }),
            status: reviewCommentStatus({
              comment: {
                headCommitSha: comment.headCommitSha,
                ...(resolvedAt === undefined ? undefined : { resolvedAt })
              },
              ...(delivery === undefined ? undefined : { delivery })
            }),
            ...(resolvedAt === undefined ? undefined : { resolvedAt }),
            createdAt: comment.createdAt.toISOString()
          } satisfies ChangeRequestReviewComment
        })
      })

    const loadChangeRequest = (actor: ActorContext, changeRequestId: string) =>
      Effect.gen(function* () {
        const [changeRequest] = yield* db
          .select()
          .from(changeRequests)
          .where(eq(changeRequests.id, changeRequestId))
          .limit(1)

        if (!changeRequest) return yield* new NotFoundError('ChangeRequest not found')
        yield* requireTeamContentAccessForActor(workspaceAccess, actor, changeRequest)

        return { changeRequest }
      })

    const validateCreateRefs = (actor: ActorContext, team: TeamRow, input: ChangeRequestCreateInput) =>
      Effect.gen(function* () {
        const [task] = yield* db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, input.taskId), eq(tasks.teamId, team.id)))
          .limit(1)

        if (!task) return yield* new BadRequestError('ChangeRequest task must belong to Team')

        const [stepAttempt] = yield* db
          .select()
          .from(stepAttempts)
          .where(
            and(
              eq(stepAttempts.id, input.stepAttemptId),
              eq(stepAttempts.teamId, team.id),
              eq(stepAttempts.taskId, input.taskId)
            )
          )
          .limit(1)

        if (!stepAttempt)
          return yield* new BadRequestError('ChangeRequest StepAttempt must belong to the same Team and Task')

        const repoBinding = yield* resolveRepoBindingRow(
          db,
          { workspaceId: team.workspaceId, teamId: team.id },
          input.repoBindingId
        )

        assertMatchesRepoBinding(input, repoBinding)
        assertChangeRequestUrl(input)
        assertProviderMetadata(input.providerMetadata)

        return { task, stepAttempt, repoBinding, actor }
      })

    /** A Task in the ChangeRequest's Workspace that the actor may see. */
    const loadLinkableTask = (actor: ActorContext, workspaceId: string, taskId: string) =>
      Effect.gen(function* () {
        const [task] = yield* db
          .select()
          .from(tasks)
          .where(and(eq(tasks.id, taskId), eq(tasks.workspaceId, workspaceId)))
          .limit(1)

        if (!task) return yield* new NotFoundError('Task not found')
        yield* requireTeamContentAccessForActor(workspaceAccess, actor, task)

        return task
      })

    /** A forge client for the ChangeRequest's repository, through its Workspace's connection. */
    const providerClient = (changeRequest: ChangeRequestRow) =>
      Effect.gen(function* () {
        if (changeRequest.provider === 'generic_git')
          return yield* new BadRequestError('Provider refresh is unavailable for generic Git repositories')
        const provider = changeRequest.provider === 'github' ? 'github' : 'gitlab'

        const connectionRows = yield* db
          .select()
          .from(integrations)
          .where(
            and(
              eq(integrations.workspaceId, changeRequest.workspaceId),
              eq(integrations.provider, provider),
              eq(integrations.status, 'connected')
            )
          )
          .limit(100)

        const connection = connectionRows.find(row => forgeConnectionSettings(row).host === changeRequest.host)
        const encrypted = connection?.encryptedCredentialsJson

        if (!connection || !encrypted || encrypted.version !== 1 || encrypted.algorithm !== 'AES-256-GCM')
          return yield* new BadRequestError(
            `${provider === 'github' ? 'GitHub' : 'GitLab'} refresh credentials are unavailable`
          )

        const providerName = provider === 'github' ? 'GitHub' : 'GitLab'
        const client = yield* changeRequestForgeClient(forgeConnections, connection, provider, changeRequest)

        return { client, providerName }
      })

    /** With `byPerson`, as a person's refresh, also reads for approved revisions; the reconciliation sweep does not. */
    const refreshProviderSnapshot = (changeRequest: ChangeRequestRow, byPerson = false) =>
      Effect.gen(function* () {
        const { client, providerName } = yield* providerClient(changeRequest)

        const snapshot = yield* refreshChangeRequest(client, changeRequest.externalId).pipe(
          Effect.mapError(error =>
            error instanceof ForgeProviderError
              ? new BadRequestError(`${providerName} refresh failed: ${error.message}`)
              : error
          ),
          Effect.timeoutOrElse({
            duration: '10 seconds',
            orElse: () => Effect.fail(new BadRequestError(`${providerName} refresh timed out after 10 seconds`))
          })
        )

        const terminalConflict =
          (changeRequest.status === 'merged' && snapshot.status !== 'merged') ||
          (changeRequest.status === 'closed' && snapshot.status === 'open')

        const now = toDate(snapshot.observedAt)
        const status = terminalConflict ? changeRequest.status : snapshot.status

        const mergeRevision =
          changeRequest.mergeRevision ?? (status === 'merged' ? (snapshot.mergeRevision ?? null) : null)

        const merged =
          !byPerson || mergeRevision === null || changeRequest.mergedOnto !== null
            ? undefined
            : yield* readMergeParents(client, mergeRevision, snapshot.providerMetadata.headCommitSha)

        const providerMetadata = {
          ...snapshot.providerMetadata,
          reconciliationState: terminalConflict ? ('required' as const) : ('current' as const)
        }

        const refreshed = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [updated] = yield* tx
              .update(changeRequests)
              .set({
                title: snapshot.title,
                sourceBranch: snapshot.sourceBranch,
                targetBranch: snapshot.targetBranch,
                status,
                draft: snapshot.draft,
                providerMetadataJson: providerMetadata,
                // A merge leaves one revision: the first known stands.
                mergeRevision,
                ...(snapshot.mergedAt === undefined ? undefined : { mergedAt: snapshot.mergedAt }),
                mergedAfter: mergedAfter(changeRequest, status, now),
                ...merged,
                lastObservedAt: now,
                updatedAt: now
              })
              .where(
                and(eq(changeRequests.id, changeRequest.id), eq(changeRequests.updatedAt, changeRequest.updatedAt))
              )
              .returning()

            if (!updated) return yield* new ConflictError('ChangeRequest changed during provider refresh')
            yield* observe(tx, updated, changeRequest)

            const previousHead = changeRequest.providerMetadataJson.headCommitSha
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

            return updated
          })
        )

        if (changeRequest.mergeRevision === null) yield* forgetWalked(db, refreshed)

        if (byPerson) yield* inheritOnRefresh(refreshed, changeRequest, client)

        return refreshed
      })

    /**
     * When a refresh found an open ChangeRequest at a head Kitman has not looked at for an approved revision, or its
     * approval there with no Event yet, or found it merged, records the approvals Kitman inherits from approved
     * revisions and admits them as `change_request.approval` Events. A forge that cannot say leaves it to a Review.
     */
    const inheritOnRefresh = (after: ChangeRequestRow, before: ChangeRequestRow, client: ForgeClient) =>
      Effect.gen(function* () {
        if (Option.isNone(events)) return
        const history = forgeHistory(Effect.succeed(client))
        const head = after.providerMetadataJson.headCommitSha
        const scope = { workspaceId: after.workspaceId, changeRequestId: after.id }

        if (
          after.status === 'open' &&
          head !== undefined &&
          (head.toLowerCase() !== after.walkedHead || (yield* unannounced(db, { ...scope, head })))
        ) {
          const inherited = yield* inheritApproval(db, { ...scope, head }, history)

          if (inherited?.head === true) yield* announceInherited(events.value, [inherited])
        }

        if (after.status === 'merged' && before.status !== 'merged')
          yield* announceInherited(events.value, yield* inheritOnMerge(db, scope, history))
      }).pipe(Effect.timeout('5 seconds'), Effect.ignore)

    /**
     * Asks the forge what a merged ChangeRequest merged as, from the ChangeRequest alone, as its target may be gone.
     * Writes only the lookup's own columns, keeping `updatedAt`, so a long-merged ChangeRequest does not list as just
     * updated. An answer naming no revision counts toward `mergeRevisionLookupLimit`; a failed ask counts toward
     * `mergeRevisionFailureLimit` and doubles the wait before the next, so an outage does not use the answers up.
     */
    const lookUpMergeRevision = (changeRequest: ChangeRequestRow) =>
      Effect.gen(function* () {
        const askedAt = yield* currentDate
        const unchanged = { updatedAt: sql`${changeRequests.updatedAt}` }

        yield* db
          .update(changeRequests)
          .set({ mergeRevisionAskedAt: askedAt, ...unchanged })
          .where(eq(changeRequests.id, changeRequest.id))

        const { mergeRevision, mergedAt, providerName } = yield* providerClient(changeRequest).pipe(
          Effect.flatMap(({ client, providerName }) =>
            Effect.map(askMerge(client, changeRequest.externalId, providerName), merge => ({ ...merge, providerName }))
          ),
          Effect.tapError(() =>
            db
              .update(changeRequests)
              .set({ mergeRevisionFailures: sql`${changeRequests.mergeRevisionFailures} + 1`, ...unchanged })
              .where(eq(changeRequests.id, changeRequest.id))
          )
        )

        const mergedWhen = mergedAt === undefined ? undefined : { mergedAt }

        if (mergeRevision === undefined) {
          yield* db
            .update(changeRequests)
            .set({
              mergeRevisionLookups: sql`${changeRequests.mergeRevisionLookups} + 1`,
              ...mergedWhen,
              ...unchanged
            })
            .where(eq(changeRequests.id, changeRequest.id))

          return yield* new BadRequestError(
            `${providerName} names no revision ChangeRequest ${changeRequest.id} merged as`
          )
        }

        const recorded = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const [updated] = yield* tx
              .update(changeRequests)
              .set({ mergeRevision, ...mergedWhen, ...unchanged })
              .where(and(eq(changeRequests.id, changeRequest.id), isNull(changeRequests.mergeRevision)))
              .returning()

            if (updated !== undefined) yield* noticed(announceDelivery(tx, changeRequest, updated))

            return updated
          })
        )

        if (recorded !== undefined) yield* forgetWalked(db, recorded)
      })

    const reconcileBackoff = new Map<string, { readonly failures: number; readonly nextAttemptAt: number }>()

    const recordReconcileFailure = (changeRequestId: string, nowMillis: number) => {
      const failures = (reconcileBackoff.get(changeRequestId)?.failures ?? 0) + 1
      const nextAttemptAt = nowMillis + reconcileBackoffDelayMs(failures)

      if (!reconcileBackoff.has(changeRequestId) && reconcileBackoff.size >= MaxReconcileBackoffEntries) {
        for (const [id, entry] of reconcileBackoff) if (entry.nextAttemptAt <= nowMillis) reconcileBackoff.delete(id)

        for (const id of reconcileBackoff.keys()) {
          if (reconcileBackoff.size < MaxReconcileBackoffEntries) break
          reconcileBackoff.delete(id)
        }
      }

      reconcileBackoff.set(changeRequestId, { failures, nextAttemptAt })

      return { failures, nextAttemptAt }
    }

    return ChangeRequestService.of({
      list: (actor, teamId, options = {}) =>
        Effect.gen(function* () {
          yield* loadTeam(actor, teamId)
          const limit = listLimit(options.limit)

          const where = and(
            eq(changeRequests.teamId, teamId),
            ...(options.status === undefined ? [] : [eq(changeRequests.status, options.status)]),
            ...(options.taskId === undefined
              ? []
              : [
                  inArray(
                    changeRequests.id,
                    db
                      .select({ id: changeRequestTasks.changeRequestId })
                      .from(changeRequestTasks)
                      .where(and(eq(changeRequestTasks.taskId, options.taskId), ChangeRequestTasks.linked))
                  )
                ]),
            ...(options.runId === undefined
              ? []
              : [
                  inArray(
                    changeRequests.stepAttemptId,
                    db.select({ id: stepAttempts.id }).from(stepAttempts).where(eq(stepAttempts.runId, options.runId))
                  )
                ])
          )

          const rows = yield* db
            .select()
            .from(changeRequests)
            .where(where)
            .orderBy(desc(changeRequests.updatedAt), desc(changeRequests.id))
            .limit(limit)

          return { items: yield* shown(rows) }
        }),
      get: (actor, changeRequestId) =>
        Effect.gen(function* () {
          const { changeRequest } = yield* loadChangeRequest(actor, changeRequestId)

          return yield* shownOne(changeRequest)
        }),
      files: (actor, changeRequestId) =>
        Effect.gen(function* () {
          const { changeRequest } = yield* loadChangeRequest(actor, changeRequestId)
          const forge = forgeLabel(changeRequest.provider)
          const onForge = { forge, url: changeRequest.url }

          return yield* providerClient(changeRequest).pipe(
            Effect.flatMap(({ client }) =>
              filesAtHead({
                head: client.changeRequest(changeRequest.externalId).pipe(
                  Effect.map(read => read?.sourceSha),
                  Effect.orElseSucceed(() => undefined)
                ),
                files: client.files(changeRequest.externalId)
              })
            ),
            Effect.timeout('10 seconds'),
            Effect.map(listed => ({ ...onForge, ...listed })),
            Effect.catch(error => Effect.as(Effect.logWarning('change_request_files_unread', error.message), onForge))
          )
        }),
      getReadiness: (actor, changeRequestId) =>
        Effect.gen(function* () {
          const { changeRequest } = yield* loadChangeRequest(actor, changeRequestId)
          const taskIds = yield* ChangeRequestTasks.tasksOf(db, changeRequest.id)

          // Every Task it delivers holds it to its acceptance criteria; with none, none apply.
          const delivered =
            taskIds.length === 0
              ? []
              : yield* db
                  .select({ acceptanceCriteriaJson: tasks.acceptanceCriteriaJson })
                  .from(tasks)
                  .where(inArray(tasks.id, taskIds))

          const targetHead = changeRequest.providerMetadataJson.baseCommitSha

          // Only the profile at the target branch's current head names its checks; any other leaves them unknown.
          const profileChecks =
            targetHead === undefined
              ? undefined
              : yield* repositoryProfileChecksAt(db, {
                  repoBindingId: changeRequest.repoBindingId,
                  branch: changeRequest.targetBranch,
                  revision: targetHead
                })

          const reviewRows = yield* db
            .select()
            .from(changeRequestReviews)
            .where(eq(changeRequestReviews.changeRequestId, changeRequest.id))

          const connectionRows = yield* db
            .select()
            .from(integrations)
            .where(
              and(
                eq(integrations.workspaceId, changeRequest.workspaceId),
                eq(integrations.provider, changeRequest.provider),
                eq(integrations.status, 'connected')
              )
            )
            .limit(100)

          const connection = connectionRows.find(
            row => forgeConnectionSettings(row).host.toLowerCase() === changeRequest.host.toLowerCase()
          )

          // SAFETY: this jsonb column is only written from a validated value of this shape.
          const capabilities = connection === undefined ? [] : forgeCapabilities(forgeConnectionSettings(connection))
          const head = changeRequest.providerMetadataJson.headCommitSha

          const reported =
            head === undefined
              ? undefined
              : yield* latestReportedPipeline(db, {
                  workspaceId: changeRequest.workspaceId,
                  changeRequestId: changeRequest.id,
                  head
                })

          const delivery =
            changeRequest.teamId === null
              ? undefined
              : yield* teamDelivery(db, { teamId: changeRequest.teamId, workspaceId: changeRequest.workspaceId })

          const readiness = evaluateChangeRequestReadiness({
            changeRequest: toChangeRequest(changeRequest, taskIds),
            ...(delivery === undefined ? undefined : { delivery }),
            taskAcceptanceCriteria: delivered.map(task => task.acceptanceCriteriaJson),
            verificationCommands: (profileChecks ?? []).map(check => check.command),
            reviews: reviewRows.map(review => ({
              outcome: review.outcome,
              ...(review.reviewerActorType === null ? undefined : { reviewerActorType: review.reviewerActorType }),
              ...(review.reviewerActorId === null ? undefined : { reviewerActorId: review.reviewerActorId }),
              ...(review.headCommitSha === null ? undefined : { headCommitSha: review.headCommitSha })
            })),
            connection: {
              connected: connection !== undefined,
              credentialConfigured: connection?.encryptedCredentialsJson != null,
              capabilities
            },
            ...(head === undefined || reported === undefined
              ? undefined
              : {
                  reportedPipeline: {
                    head,
                    status: reported.status,
                    ...(reported.reportedBy === undefined ? undefined : { reportedBy: reported.reportedBy })
                  }
                }),
            now: yield* currentDate
          })

          return { ...readiness, approval: yield* approvalOf(actor, changeRequest) }
        }),
      refresh: (actor, changeRequestId) =>
        Effect.gen(function* () {
          const { changeRequest } = yield* loadChangeRequest(actor, changeRequestId)
          const updated = yield* refreshProviderSnapshot(changeRequest, true)
          reconcileBackoff.delete(changeRequestId)

          return yield* shownOne(updated)
        }),
      reconcileDue: Effect.gen(function* () {
        const now = yield* currentDate
        const nowMillis = now.getTime()
        const cutoff = toDate(nowMillis - reconciliationIntervalSeconds * 1_000)
        const reconciliationRequired = sql`${changeRequests.providerMetadataJson}->>'reconciliationState' = 'required'`

        const backedOffIds: string[] = []

        for (const [id, entry] of reconcileBackoff) {
          if (entry.nextAttemptAt > nowMillis) backedOffIds.push(id)
        }

        const candidates = yield* db
          .select()
          .from(changeRequests)
          .where(
            and(
              inArray(changeRequests.provider, ['github', 'gitlab']),
              or(eq(changeRequests.status, 'open'), reconciliationRequired),
              or(lte(changeRequests.lastObservedAt, cutoff), reconciliationRequired),
              backedOffIds.length === 0 ? undefined : notInArray(changeRequests.id, backedOffIds)
            )
          )
          .orderBy(asc(changeRequests.lastObservedAt), asc(changeRequests.id))
          .limit(100)

        // A merged ChangeRequest still lacking its revision, as one that merged before Kitman kept them, in a batch of its
        // own so it never holds off an open one; the longest unasked go first, so one the forge cannot answer gives way.
        const unrevised = yield* db
          .select()
          .from(changeRequests)
          .where(
            and(
              inArray(changeRequests.provider, ['github', 'gitlab']),
              sql`${changeRequests.status} = 'merged'`,
              isNull(changeRequests.mergeRevision),
              lt(changeRequests.mergeRevisionLookups, mergeRevisionLookupLimit),
              lt(changeRequests.mergeRevisionFailures, mergeRevisionFailureLimit),
              lte(changeRequests.lastObservedAt, cutoff),
              or(
                isNull(changeRequests.mergeRevisionAskedAt),
                sql`${changeRequests.mergeRevisionAskedAt} + make_interval(secs => ${reconciliationIntervalSeconds} * power(2, ${changeRequests.mergeRevisionFailures})) <= ${now.toISOString()}::timestamp`
              )
            )
          )
          .orderBy(
            sql`${changeRequests.mergeRevisionAskedAt} asc nulls first`,
            asc(changeRequests.lastObservedAt),
            asc(changeRequests.id)
          )
          .limit(25)

        const candidateIds = new Set(candidates.map(candidate => candidate.id))

        const reconcileOne = <A, E>(
          changeRequest: ChangeRequestRow,
          effect: Effect.Effect<A, E>,
          trackBackoff: boolean
        ) =>
          effect.pipe(
            Effect.matchEffect({
              onSuccess: () =>
                Effect.sync(() => {
                  if (trackBackoff) reconcileBackoff.delete(changeRequest.id)

                  return true
                }),
              onFailure: error => {
                const backoff = trackBackoff ? recordReconcileFailure(changeRequest.id, nowMillis) : undefined

                return Effect.logWarning('change_request.reconciliation_item_failed').pipe(
                  Effect.annotateLogs({
                    changeRequestId: changeRequest.id,
                    provider: changeRequest.provider,
                    ...(backoff === undefined
                      ? undefined
                      : { failures: backoff.failures, nextAttemptAt: toDate(backoff.nextAttemptAt).toISOString() }),
                    error: error instanceof Error ? error.message : String(error)
                  }),
                  Effect.as(false)
                )
              }
            })
          )

        const results = yield* Effect.forEach(
          [
            ...candidates.map(candidate => reconcileOne(candidate, refreshProviderSnapshot(candidate), true)),
            ...unrevised
              .filter(row => !candidateIds.has(row.id))
              .map(row => reconcileOne(row, lookUpMergeRevision(row), false))
          ],
          effect => effect,
          { concurrency: 4 }
        )

        return { refreshed: results.filter(Boolean).length, failed: results.filter(result => !result).length }
      }),
      create: (actor, teamId, input) =>
        Effect.gen(function* () {
          const team = yield* loadTeam(actor, teamId)
          const refs = yield* validateCreateRefs(actor, team, input)
          const now = yield* currentDate

          const [existing] = yield* db
            .select()
            .from(changeRequests)
            .where(
              and(
                eq(changeRequests.workspaceId, team.workspaceId),
                eq(changeRequests.provider, input.provider),
                eq(changeRequests.host, input.host),
                eq(changeRequests.owner, input.owner),
                eq(changeRequests.repositoryName, input.repositoryName),
                eq(changeRequests.externalId, input.externalId)
              )
            )
            .limit(1)

          // The StepAttempt's Task is one it delivers; a Task unlinked by a person stays unlinked.
          const linkInputTask = (tx: DbOrTx, changeRequestId: string) =>
            noticed(
              ChangeRequestTasks.linkBySignal(tx, {
                changeRequestId,
                teamId: team.id,
                taskId: input.taskId,
                workspaceId: team.workspaceId,
                actor: { type: actor.actorType, id: actor.actorId }
              })
            )

          if (existing !== undefined) {
            if (existing.teamId !== team.id) return yield* new ConflictError('ChangeRequest belongs to another Team')

            const updated = yield* db.transaction(tx =>
              Effect.gen(function* () {
                const [updated] = yield* tx
                  .update(changeRequests)
                  .set({
                    stepAttemptId: input.stepAttemptId,
                    repoBindingId: refs.repoBinding.id,
                    url: input.url,
                    title: input.title,
                    sourceBranch: input.sourceBranch,
                    targetBranch: input.targetBranch,
                    status: input.status,
                    mergedAfter: mergedAfter(existing, input.status, notMergedAt(input.lastObservedAt, now)),
                    draft: input.draft ?? false,
                    providerMetadataJson: input.providerMetadata ?? {},
                    lastObservedAt: observedAt(input.lastObservedAt, now),
                    updatedAt: now
                  })
                  .where(eq(changeRequests.id, existing.id))
                  .returning()

                if (!updated) return yield* Effect.die(new Error('ChangeRequest update did not return a row'))
                yield* linkInputTask(tx, updated.id)
                yield* observe(tx, updated, existing, actor)

                return updated
              })
            )

            return yield* shownOne(updated)
          }

          const inserted = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [inserted] = yield* tx
                .insert(changeRequests)
                .values({
                  id: createId(),
                  workspaceId: team.workspaceId,
                  teamId: team.id,
                  stepAttemptId: input.stepAttemptId,
                  repoBindingId: refs.repoBinding.id,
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
                  mergedAfter: mergedAfter(undefined, input.status, notMergedAt(input.lastObservedAt, now)),
                  draft: input.draft ?? false,
                  providerMetadataJson: input.providerMetadata ?? {},
                  lastObservedAt: observedAt(input.lastObservedAt, now),
                  createdByActorType: actor.actorType,
                  createdByActorId: actor.actorId,
                  createdAt: now,
                  updatedAt: now
                })
                .returning()

              if (!inserted) return yield* Effect.die(new Error('ChangeRequest insert did not return a row'))
              yield* linkInputTask(tx, inserted.id)
              yield* observe(tx, inserted, undefined, actor)

              return inserted
            })
          )

          // A persisted ChangeRequest is canonical even when a waiting run cannot be notified.

          return yield* shownOne(inserted)
        }),
      update: (actor, changeRequestId, input) =>
        Effect.gen(function* () {
          const { changeRequest } = yield* loadChangeRequest(actor, changeRequestId)
          assertProviderMetadata(input.providerMetadata)
          const url = input.url ?? changeRequest.url
          const externalId = input.externalId ?? changeRequest.externalId

          if (input.url !== undefined || input.externalId !== undefined) {
            assertChangeRequestUrl({
              provider: changeRequest.provider,
              host: changeRequest.host,
              owner: changeRequest.owner,
              repositoryName: changeRequest.repositoryName,
              url,
              externalId
            })
          }

          const now = yield* currentDate

          const updated = yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [updated] = yield* tx
                .update(changeRequests)
                .set({
                  ...(input.url === undefined ? undefined : { url: input.url }),
                  ...(input.externalId === undefined ? undefined : { externalId: input.externalId }),
                  ...(input.title === undefined ? undefined : { title: input.title }),
                  ...(input.sourceBranch === undefined ? undefined : { sourceBranch: input.sourceBranch }),
                  ...(input.targetBranch === undefined ? undefined : { targetBranch: input.targetBranch }),
                  ...(input.status === undefined
                    ? undefined
                    : {
                        status: input.status,
                        mergedAfter: mergedAfter(changeRequest, input.status, notMergedAt(input.lastObservedAt, now))
                      }),
                  ...(input.draft === undefined ? undefined : { draft: input.draft }),
                  ...(input.providerMetadata === undefined
                    ? undefined
                    : { providerMetadataJson: input.providerMetadata }),
                  ...(input.lastObservedAt === undefined
                    ? undefined
                    : { lastObservedAt: observedAt(input.lastObservedAt, now) }),
                  updatedAt: now
                })
                .where(eq(changeRequests.id, changeRequestId))
                .returning()

              if (!updated) return yield* Effect.die(new Error('ChangeRequest update did not return a row'))
              yield* observe(tx, updated, changeRequest, actor)

              return updated
            })
          )

          return yield* shownOne(updated)
        }),
      linkTask: (actor, changeRequestId, taskId) =>
        Effect.gen(function* () {
          const { changeRequest } = yield* loadChangeRequest(actor, changeRequestId)
          const task = yield* loadLinkableTask(actor, changeRequest.workspaceId, taskId)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const linked = yield* noticed(
                ChangeRequestTasks.linkByHand(tx, {
                  changeRequestId: changeRequest.id,
                  teamId: changeRequest.teamId,
                  taskId: task.id,
                  workspaceId: changeRequest.workspaceId,
                  actor: { type: actor.actorType, id: actor.actorId }
                })
              )

              if (!linked) return

              yield* tx.insert(taskThreadEntries).values({
                id: createId(),
                workspaceId: changeRequest.workspaceId,
                taskId: task.id,
                kind: 'change_request_linked',
                content: changeRequest.title,
                metadataJson: { changeRequestId: changeRequest.id },
                ...threadActorFields(actor)
              })
            })
          )

          return yield* shownOne(changeRequest)
        }),
      unlinkTask: (actor, changeRequestId, taskId) =>
        Effect.gen(function* () {
          const { changeRequest } = yield* loadChangeRequest(actor, changeRequestId)
          const task = yield* loadLinkableTask(actor, changeRequest.workspaceId, taskId)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              if (!(yield* noticed(ChangeRequestTasks.unlink(tx, changeRequest.id, task.id)))) return

              yield* tx.insert(taskThreadEntries).values({
                id: createId(),
                workspaceId: changeRequest.workspaceId,
                taskId: task.id,
                kind: 'change_request_unlinked',
                content: changeRequest.title,
                metadataJson: { changeRequestId: changeRequest.id },
                ...threadActorFields(actor)
              })
            })
          )

          return yield* shownOne(changeRequest)
        }),
      listReviews: (actor, changeRequestId, options = {}) =>
        Effect.gen(function* () {
          yield* loadChangeRequest(actor, changeRequestId)

          const rows = yield* db
            .select()
            .from(changeRequestReviews)
            .where(eq(changeRequestReviews.changeRequestId, changeRequestId))
            .orderBy(desc(changeRequestReviews.createdAt), desc(changeRequestReviews.id))
            .limit(listLimit(options.limit))

          return { items: rows.map(toChangeRequestReview) }
        }),
      recordReview: (actor, changeRequestId, input) =>
        Effect.gen(function* () {
          assertReviewInput(input, actor.actorType)
          const { changeRequest } = yield* loadChangeRequest(actor, changeRequestId)
          assertProviderActionRefsMatchChangeRequest(input, changeRequest)

          if (input.outcome === 'approved') yield* assertApprover(actor, input, changeRequest)

          const taskIds = yield* ChangeRequestTasks.tasksOf(db, changeRequest.id)

          const [session] =
            input.sessionId === undefined
              ? []
              : yield* db
                  .select({ taskId: workSessions.taskId })
                  .from(workSessions)
                  .where(
                    and(eq(workSessions.id, input.sessionId), eq(workSessions.workspaceId, changeRequest.workspaceId))
                  )
                  .limit(1)

          if (input.sessionId !== undefined && session === undefined)
            return yield* new BadRequestError('ChangeRequestReview Session must belong to the same Workspace')

          if (input.stepAttemptId !== undefined) {
            const [stepAttempt] = yield* db
              .select({ id: stepAttempts.id })
              .from(stepAttempts)
              .where(
                and(eq(stepAttempts.id, input.stepAttemptId), eq(stepAttempts.workspaceId, changeRequest.workspaceId))
              )
              .limit(1)

            if (!stepAttempt)
              return yield* new BadRequestError('ChangeRequestReview StepAttempt must belong to the same Workspace')
          }

          const review = yield* domainChanges.commit<typeof changeRequestReviews.$inferSelect>({
            actor,
            mutate: ({ db: tx }) =>
              Effect.gen(function* () {
                const now = yield* currentDate
                const refs = [...(input.providerActionRefs ?? [])]

                const [review] = yield* tx
                  .insert(changeRequestReviews)
                  .values({
                    id: createId(),
                    workspaceId: changeRequest.workspaceId,
                    teamId: changeRequest.teamId,
                    changeRequestId: changeRequest.id,
                    sessionId: input.sessionId ?? null,
                    stepAttemptId: input.stepAttemptId ?? null,
                    reviewerActorType: actor.actorType,
                    reviewerActorId: actor.actorId,
                    outcome: input.outcome,
                    headCommitSha:
                      (input.headCommitSha ?? changeRequest.providerMetadataJson.headCommitSha)?.toLowerCase() ?? null,
                    summary: input.summary,
                    providerActionRefsJson: refs,
                    createdAt: now,
                    updatedAt: now
                  })
                  .returning()

                if (!review) return yield* Effect.die(new Error('ChangeRequestReview insert did not return a row'))

                const comments = input.comments ?? []

                if (comments.length > 0)
                  yield* tx.insert(changeRequestReviewComments).values(
                    comments.map((comment, position) => ({
                      id: comment.id ?? createId(),
                      workspaceId: changeRequest.workspaceId,
                      changeRequestId: changeRequest.id,
                      reviewId: review.id,
                      position,
                      path: comment.path,
                      side: comment.side,
                      startLine: Math.min(comment.startLine, comment.endLine),
                      endLine: Math.max(comment.startLine, comment.endLine),
                      headCommitSha: comment.headCommitSha.toLowerCase(),
                      linesDigest: comment.linesDigest ?? null,
                      body: comment.body,
                      authorActorType: actor.actorType,
                      authorActorId: actor.actorId,
                      createdAt: now,
                      updatedAt: now
                    }))
                  )

                // Only a person's review settles a human-only Question.
                if (
                  actor.actorType === 'human' &&
                  (review.outcome === 'approved' || review.outcome === 'changes_requested')
                )
                  yield* settleApprovalQuestionsIn(tx, {
                    changeRequestId: changeRequest.id,
                    outcome: review.outcome,
                    cause: review.id,
                    byUserId: actor.actorId
                  }).pipe(Effect.provideService(Notifications, notifications))

                const details = {
                  changeRequestId: changeRequest.id,
                  changeRequestReviewId: review.id,
                  outcome: review.outcome,
                  providerActionCount: refs.length
                }

                // Each Task it delivers sees the review in its thread and, when it decides something, is told.
                for (const taskId of taskIds) {
                  if (review.outcome === 'approved' || review.outcome === 'changes_requested')
                    yield* notifications.aboutTask({
                      taskId: TaskId.make(taskId),
                      kind: 'change_request_update',
                      cause: `review:${review.id}`,
                      payload: { cause: review.outcome },
                      ...(actor.actorType === 'human' ? { actor: { type: 'human', id: actor.actorId } } : undefined)
                    })
                }

                if (taskIds.length > 0)
                  yield* tx.insert(taskThreadEntries).values(
                    taskIds.map(taskId => ({
                      id: createId(),
                      workspaceId: changeRequest.workspaceId,
                      taskId,
                      // A Session joins only the thread of its own Task.
                      sessionId: session?.taskId === taskId ? (input.sessionId ?? null) : null,
                      kind: 'change_request_review' as const,
                      content: input.summary,
                      metadataJson: details,
                      ...threadActorFields(actor)
                    }))
                  )

                const recorded = {
                  type: LiveEventTypes.ChangeRequestReviewRecorded,
                  actor,
                  workspaceId: changeRequest.workspaceId,
                  subject: review.id,
                  time: review.createdAt,
                  data: details
                }

                return {
                  result: review,
                  events:
                    taskIds.length === 0
                      ? [
                          liveEvent({
                            ...recorded,
                            ...(changeRequest.teamId === null ? undefined : { teamId: changeRequest.teamId }),
                            source: `/workspaces/${changeRequest.workspaceId}/change-requests/${changeRequest.id}/reviews/${review.id}`
                          })
                        ]
                      : taskIds.map(taskId =>
                          taskLiveEvent({
                            ...recorded,
                            teamId: changeRequest.teamId,
                            taskId,
                            source: `/workspaces/${changeRequest.workspaceId}/tasks/${taskId}/change-requests/${changeRequest.id}/reviews/${review.id}`
                          })
                        )
                }
              })
          })

          if (review === undefined)
            return yield* new InternalError({ message: 'ChangeRequestReview mutation did not return a row' })

          return toChangeRequestReview(review)
        }),
      listReviewComments: (actor, changeRequestId, options = {}) =>
        Effect.gen(function* () {
          yield* loadChangeRequest(actor, changeRequestId)

          const requests = yield* db
            .select()
            .from(changeRequestReviews)
            .where(
              and(
                eq(changeRequestReviews.changeRequestId, changeRequestId),
                eq(changeRequestReviews.outcome, 'changes_requested'),
                options.reviewId === undefined ? undefined : eq(changeRequestReviews.id, options.reviewId)
              )
            )
            .orderBy(asc(changeRequestReviews.createdAt))

          const deliveryOf = yield* reviewDeliveries(requests)

          const notDelivered = requests.flatMap(review => {
            const delivery = deliveryOf(review)

            return delivery?.state === 'failed'
              ? [{ reviewId: review.id, ...(delivery.reason === undefined ? undefined : { reason: delivery.reason }) }]
              : []
          })

          return { items: yield* reviewComments(changeRequestId, options.reviewId), notDelivered }
        }),
      resolveReviewComment: (actor, changeRequestId, commentId, resolved) =>
        Effect.gen(function* () {
          yield* loadChangeRequest(actor, changeRequestId)
          const now = yield* currentDate

          const [updated] = yield* db
            .update(changeRequestReviewComments)
            .set({
              resolvedAt: resolved ? now : null,
              resolvedByActorId: resolved ? actor.actorId : null,
              updatedAt: now
            })
            .where(
              and(
                eq(changeRequestReviewComments.id, commentId),
                eq(changeRequestReviewComments.changeRequestId, changeRequestId)
              )
            )
            .returning({ reviewId: changeRequestReviewComments.reviewId })

          if (updated === undefined) return yield* new NotFoundError('Review comment not found')

          const shown = (yield* reviewComments(changeRequestId, updated.reviewId)).find(item => item.id === commentId)

          if (shown === undefined) return yield* new NotFoundError('Review comment not found')

          return shown
        }),
      claimReviewDelivery: (actor, changeRequestId, reviewId) =>
        Effect.gen(function* () {
          yield* loadChangeRequest(actor, changeRequestId)
          const now = yield* currentDate

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [review] = yield* tx
                .select()
                .from(changeRequestReviews)
                .where(
                  and(eq(changeRequestReviews.id, reviewId), eq(changeRequestReviews.changeRequestId, changeRequestId))
                )
                .for('update')
                .limit(1)

              if (review === undefined) return yield* new NotFoundError('ChangeRequestReview not found')

              if (review.outcome !== 'changes_requested')
                return yield* new ConflictError('Only a request for changes is sent to a Run')
              const delivery = (yield* reviewDeliveries([review]))(review)

              if (delivery !== undefined && delivery.state !== 'failed')
                return yield* new ConflictError(
                  delivery.state === 'queued'
                    ? 'The note is already queued for an agent'
                    : 'An agent already read the note'
                )

              // An empty list of steers marks the note as being sent until the sender records where it went.
              const [claimed] = yield* tx
                .update(changeRequestReviews)
                .set({ deliveryRunId: null, deliveryMessageIds: [], deliveryError: null, updatedAt: now })
                .where(eq(changeRequestReviews.id, reviewId))
                .returning()

              if (claimed === undefined) return yield* new NotFoundError('ChangeRequestReview not found')

              return toChangeRequestReview(claimed)
            })
          )
        }),
      reviewDelivery: (actor, changeRequestId, reviewId) =>
        Effect.gen(function* () {
          yield* loadChangeRequest(actor, changeRequestId)

          const [review] = yield* db
            .select()
            .from(changeRequestReviews)
            .where(
              and(eq(changeRequestReviews.id, reviewId), eq(changeRequestReviews.changeRequestId, changeRequestId))
            )
            .limit(1)

          if (review === undefined) return yield* new NotFoundError('ChangeRequestReview not found')
          const delivery = (yield* reviewDeliveries([review]))(review)

          return { review: toChangeRequestReview(review), ...(delivery === undefined ? undefined : { delivery }) }
        }),
      recordReviewDelivery: (actor, reviewId, delivery) =>
        Effect.gen(function* () {
          const [review] = yield* db
            .select({ changeRequestId: changeRequestReviews.changeRequestId })
            .from(changeRequestReviews)
            .where(eq(changeRequestReviews.id, reviewId))
            .limit(1)

          if (review === undefined) return yield* new NotFoundError('ChangeRequestReview not found')
          yield* loadChangeRequest(actor, review.changeRequestId)

          yield* db
            .update(changeRequestReviews)
            .set({
              deliveryRunId: delivery.runId ?? null,
              deliveryMessageIds: 'messageIds' in delivery ? delivery.messageIds : null,
              deliveryError: 'error' in delivery ? delivery.error.slice(0, 1000) : null,
              updatedAt: yield* currentDate
            })
            .where(eq(changeRequestReviews.id, reviewId))
        })
    })
  })
)
