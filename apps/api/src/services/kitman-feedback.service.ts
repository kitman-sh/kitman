import {
  agentMaySendBugIn,
  type ConfirmedFeedbackFilerValue,
  extractFeedbackPersonText,
  feedbackFingerprint,
  FeedbackForwarder,
  KITMAN_FEEDBACK_SOURCE_TYPE,
  openFeedbackConfirmQuestionIn,
  feedbackSenderKey,
  KitmanDb,
  readableKitmanFeedbackSql,
  reconcileCommittedFeedback,
  type FeedbackFixScope,
  settledFeedbackStatuses
} from '@kitman/application'
import { BugEvidenceRefused, type BugEvidence, type BugFailure } from '@kitman/core/bug-evidence'
import { hmacSha256, timingSafeEqualText, digestSha256 } from '@kitman/core/crypto'
import {
  AgentBugPayload,
  type FeedbackBlock,
  type FeedbackBugPrepare,
  type FeedbackConfirmQuestion,
  type FeedbackConfirmRequest,
  type PreparedBug,
  type FeedbackBlocker,
  type FeedbackBugSend,
  type FeedbackDraft,
  type FeedbackDraftEdit,
  type FeedbackDraftIdea,
  type FeedbackDraftList,
  type FeedbackDraftListQuery,
  type FeedbackPayload,
  type FeedbackPreview,
  type FeedbackPreviewRequest,
  type FeedbackReceipt,
  type FeedbackResolution,
  type FeedbackResolve,
  type FeedbackSend,
  type SentFeedback,
  type SentFeedbackList,
  type SentFeedbackListQuery,
  type TaskFeedbackRef,
  canonicalFailure,
  cataloguedPayload,
  feedbackStatus,
  FeedbackStatus,
  feedbackPayloadText,
  feedbackTaskTitle,
  FeedbackRefused,
  PersonFeedbackPayload,
  personFeedbackPayload,
  refuseCredentials
} from '@kitman/core/kitman-feedback'
import { decodeJsonStringOption } from '@kitman/core/json'
import {
  type FeedbackIntakeReceipt,
  type FeedbackIntakeStatus,
  validateFeedbackIntake
} from '@kitman/core/kitman-feedback-intake'
import { currentDate, wallClockMillis } from '@kitman/core/time'
import { createId, DefaultKitmanHosting, type KitmanHosting, type TaskStateCategory } from '@kitman/core'
import { deliveryOwnerOf } from '@kitman/application'
import {
  feedbackBlockers,
  feedbackDrafts,
  feedbackFingerprints,
  kitmanFeedback,
  runs,
  tasks as taskRows,
  taskThreadEntries,
  teamMembers,
  teams,
  workUnits
} from '@kitman/db'
import { versionContains } from '@kitman/core/release'
import { isUtcCursorInstant, utcCursorInstantOf } from '@kitman/db/cursor-instant'
import { enqueueEmbeddingSourceIn } from '@kitman/db/embeddings'
import { readableRun, readableTeam } from '@kitman/db/team-reader'
import { Notifications, TaskCommands, TaskProgress } from '@kitman/tasks/application'
import { TaskId, TeamId, UserId } from '@kitman/tasks/domain'
import { and, asc, desc, eq, gt, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, HttpError, NotFoundError, OperationalHttpError } from '../http-error'
import { AppConfig } from '../infra/config'
import { fixedWindowLimit } from '../infra/fixed-window-limit'
import { releasedKitmanVersion, runReadableBy, senderBugEvidence } from './bug-evidence'
import { sharedMembership } from './request-access-memo'
import { requireTeamContentAccessForActor, WorkspaceAccessService } from './workspace-access.service'

export type FeedbackSender =
  | { readonly type: 'person'; readonly id: string }
  | { readonly type: 'agent'; readonly id: string; readonly runId: string | undefined }

export type FiledFeedback = {
  readonly submissionId: string
  readonly payload: FeedbackPayload
  /** None for Feedback from the public intake, whose sender is only its reported senderKey. */
  readonly workspaceId: string | null
  readonly senderKey?: string
  readonly sender: FeedbackSender
  readonly id?: string
}

export type KitmanFeedbackDeps = {
  readonly requireWorkspaceMember: (actor: ActorContext, workspaceId: string) => Effect.Effect<unknown, Error>
  readonly hosting: KitmanHosting
  readonly kitmanVersion: string | undefined
  readonly tokenSecret: string
  readonly configured: boolean
  readonly evidence: (
    actor: ActorContext,
    input: { readonly workspaceId: string; readonly runIds: readonly string[] }
  ) => Effect.Effect<BugEvidence, Error>
  readonly agentMaySendBug: (workspaceId: string) => Effect.Effect<boolean, Error>
  /** A repeated submission returns the first. */
  readonly file: (feedback: FiledFeedback) => Effect.Effect<{ readonly id: string }, Error>
  /** The idea draft in this Workspace whose drafting Run the person may read; sent ones only when `sent` allows. */
  readonly readableDraft: (
    person: string,
    workspaceId: string,
    draftId: string,
    sent: boolean
  ) => Effect.Effect<ReadableDraft | undefined, Error>
  /** False when the draft is already sent, or claimed by a send in flight. */
  readonly claimDraft: (draft: ReadableDraft, feedbackId: string) => Effect.Effect<boolean, Error>
  readonly releaseDraft: (draft: ReadableDraft, feedbackId: string) => Effect.Effect<void, Error>
  readonly draftSent: (draft: ReadableDraft) => Effect.Effect<void, Error>
  readonly filedAs: (submissionId: string) => Effect.Effect<string | undefined, Error>
}

export type ReadableDraft = {
  readonly id: string
  readonly runId: string
  readonly sentFeedbackId: string | null
}

const tokenDomain = 'kitman-feedback-preview.v1'

const TokenBody = Schema.Struct({
  previewId: Schema.String,
  workspaceId: Schema.String,
  userId: Schema.String,
  payload: Schema.Unknown,
  draftId: Schema.optionalKey(Schema.String)
})

const sign = (secret: string, body: string) => hmacSha256(secret, `${tokenDomain}:${body}`, 'base64url')

const issueToken = (secret: string, body: typeof TokenBody.Type) => {
  const encoded = Buffer.from(JSON.stringify(body)).toString('base64url')

  return `${encoded}.${sign(secret, encoded)}`
}

const tokenBody = (token: string) =>
  Option.getOrUndefined(decodeJsonStringOption(Buffer.from(token.split('.')[0] ?? '', 'base64url').toString('utf8')))

/** Nothing for a token not issued to this person in this Workspace. */
const previewedPayload = (secret: string, token: string, workspaceId: string, userId: string) => {
  const [encoded, signature, ...extra] = token.split('.')

  if (!encoded || !signature || extra.length > 0 || !timingSafeEqualText(signature, sign(secret, encoded)))
    return undefined

  const body = tokenBody(token)

  if (!Schema.is(TokenBody)(body) || body.workspaceId !== workspaceId || body.userId !== userId) return undefined

  return Schema.is(PersonFeedbackPayload)(body.payload) ? { payload: body.payload, draftId: body.draftId } : undefined
}

const asHttp = (error: Error): Error => {
  if (Schema.is(FeedbackRefused)(error)) {
    switch (error.reason) {
      case 'credential':
      case 'not_previewed':
        return new BadRequestError(error.message)
      case 'not_configured':
        return new OperationalHttpError(503, 'feedback_not_configured', error.message)
      case 'forwarding_off':
        return new OperationalHttpError(503, 'feedback_forwarding_off', error.message)
      case 'not_feedback_task':
      case 'draft_not_found':
      case 'bug_draft_not_found':
        return new NotFoundError(error.message)
      default:
        return new ForbiddenError(error.message)
    }
  }

  if (Schema.is(BugEvidenceRefused)(error)) return new BadRequestError(error.message)

  return error
}

/** Read unverified, only to word an agent's refusal. */
const kindNamed = (token: string) => {
  const body = tokenBody(token)

  return Schema.is(Schema.Struct({ payload: Schema.Struct({ kind: Schema.String }) }))(body)
    ? body.payload.kind
    : undefined
}

const refuse = (reason: FeedbackRefused['reason']) => Effect.fail(new FeedbackRefused({ reason }))

const isPerson = (actor: ActorContext): actor is Extract<ActorContext, { actorType: 'human' }> =>
  actor.actorType === 'human'

export const previewFeedback = (
  deps: KitmanFeedbackDeps,
  actor: ActorContext,
  workspaceId: string,
  input: FeedbackPreviewRequest
): Effect.Effect<FeedbackPreview, Error> =>
  Effect.gen(function* () {
    if (!isPerson(actor)) return yield* refuse(input.kind === 'idea' ? 'agent_idea' : 'agent_preview')

    yield* deps.requireWorkspaceMember(actor, workspaceId)

    if (!deps.configured) return yield* refuse('forwarding_off')

    yield* refuseCredentials(input.text)

    if (
      input.draftId !== undefined &&
      (input.kind !== 'idea' ||
        (yield* deps.readableDraft(actor.userId, workspaceId, input.draftId, false)) === undefined)
    )
      return yield* refuse('draft_not_found')

    const kitmanVersion = yield* releasedKitmanVersion(deps.kitmanVersion)

    const evidence =
      input.runIds === undefined || input.runIds.length === 0
        ? undefined
        : yield* deps.evidence(actor, { workspaceId, runIds: input.runIds })

    const payload = personFeedbackPayload({
      kind: input.kind,
      text: input.text,
      evidence,
      kitmanVersion,
      hosting: deps.hosting
    })

    return {
      payload,
      previewToken: issueToken(deps.tokenSecret, {
        previewId: createId(),
        workspaceId,
        userId: actor.userId,
        payload,
        ...(input.draftId === undefined ? undefined : { draftId: input.draftId })
      })
    }
  }).pipe(Effect.mapError(asHttp))

export const sendFeedback = (
  deps: KitmanFeedbackDeps,
  actor: ActorContext,
  workspaceId: string,
  input: FeedbackSend
): Effect.Effect<FeedbackReceipt, Error> =>
  Effect.gen(function* () {
    if (!isPerson(actor)) return yield* refuse(kindNamed(input.previewToken) === 'bug' ? 'agent_preview' : 'agent_idea')

    yield* deps.requireWorkspaceMember(actor, workspaceId)

    if (!deps.configured) return yield* refuse('forwarding_off')

    const previewed = previewedPayload(deps.tokenSecret, input.previewToken, workspaceId, actor.userId)

    if (previewed === undefined) return yield* refuse('not_previewed')

    const { payload, draftId } = previewed

    yield* refuseCredentials(payload.text)

    const feedback: FiledFeedback = {
      submissionId: digestSha256(input.previewToken, 'hex'),
      payload,
      workspaceId,
      sender: { type: 'person', id: actor.userId }
    }

    const receipt = (id: string) => ({ id, kind: payload.kind, status: 'received' as const })

    if (draftId === undefined) return receipt((yield* deps.file(feedback)).id)

    const draft = yield* deps.readableDraft(actor.userId, workspaceId, draftId, true)

    if (draft === undefined) return yield* refuse('draft_not_found')

    const feedbackId = createId()

    if (!(yield* deps.claimDraft(draft, feedbackId))) {
      const sentAs = yield* deps.filedAs(feedback.submissionId)

      // Only a retry of the preview it was sent from is answered; any other preview of it is refused.
      if (sentAs === undefined || sentAs !== draft.sentFeedbackId) return yield* refuse('draft_not_found')

      return receipt(sentAs)
    }

    const filed = yield* deps
      .file({ ...feedback, id: feedbackId })
      .pipe(Effect.tapError(() => deps.releaseDraft(draft, feedbackId)))

    yield* deps.draftSent(draft)

    return receipt(filed.id)
  }).pipe(Effect.mapError(asHttp))

export const sendFeedbackBug = (
  deps: KitmanFeedbackDeps,
  actor: ActorContext,
  workspaceId: string,
  input: FeedbackBugSend
): Effect.Effect<FeedbackReceipt, Error> =>
  Effect.gen(function* () {
    if (isPerson(actor)) return yield* refuse('person_bug')

    yield* deps.requireWorkspaceMember(actor, workspaceId)

    if (!deps.configured) return yield* refuse('forwarding_off')

    if (!(yield* deps.agentMaySendBug(workspaceId))) return yield* refuse('agent_bugs_off')

    const payload: AgentBugPayload = {
      kind: 'bug',
      evidence: yield* deps.evidence(actor, { workspaceId, runIds: input.runIds }),
      kitmanVersion: yield* releasedKitmanVersion(deps.kitmanVersion),
      hosting: deps.hosting
    }

    const filed = yield* deps.file({
      submissionId: createId(),
      payload,
      workspaceId,
      // An agent's credential names no Run of its own; it sends from the Run it reports.
      sender: { type: 'agent', id: actor.actorId, runId: input.runIds[0] }
    })

    return { id: filed.id, kind: 'bug' as const, status: 'received' as const }
  }).pipe(Effect.mapError(asHttp))

const defaultListLimit = 50

const ListCursorBody = Schema.Tuple([Schema.Literal(1), Schema.String, Schema.String, Schema.String])

const encodeListCursor = (workspaceId: string, row: { readonly cursorAt: string; readonly id: string }) =>
  Buffer.from(JSON.stringify([1, workspaceId, row.cursorAt, row.id])).toString('base64url')

const decodeListCursor = (cursor: string, workspaceId: string) => {
  const body = Option.getOrUndefined(decodeJsonStringOption(Buffer.from(cursor, 'base64url').toString('utf8')))

  return Schema.is(ListCursorBody)(body) && body[1] === workspaceId && isUtcCursorInstant(body[2]) && body[3].length > 0
    ? Effect.succeed({ createdAt: body[2], id: body[3] })
    : Effect.fail(new BadRequestError("The cursor does not continue this Workspace's Feedback list."))
}

interface KitmanFeedbackServiceValue {
  readonly preview: (
    actor: ActorContext,
    workspaceId: string,
    input: FeedbackPreviewRequest
  ) => Effect.Effect<FeedbackPreview, Error>
  readonly send: (
    actor: ActorContext,
    workspaceId: string,
    input: FeedbackSend
  ) => Effect.Effect<FeedbackReceipt, Error>
  readonly sendBug: (
    actor: ActorContext,
    workspaceId: string,
    input: FeedbackBugSend
  ) => Effect.Effect<FeedbackReceipt, Error>
  readonly list: (
    actor: ActorContext,
    workspaceId: string,
    query?: SentFeedbackListQuery
  ) => Effect.Effect<SentFeedbackList, Error>
  readonly get: (actor: ActorContext, workspaceId: string, feedbackId: string) => Effect.Effect<SentFeedback, Error>
  readonly draftIdea: (
    actor: ActorContext,
    workspaceId: string,
    input: FeedbackDraftIdea
  ) => Effect.Effect<FeedbackDraft, Error>
  readonly drafts: (
    actor: ActorContext,
    workspaceId: string,
    query?: FeedbackDraftListQuery
  ) => Effect.Effect<FeedbackDraftList, Error>
  readonly editDraft: (
    actor: ActorContext,
    workspaceId: string,
    draftId: string,
    input: FeedbackDraftEdit
  ) => Effect.Effect<FeedbackDraft, Error>
  readonly discardDraft: (actor: ActorContext, workspaceId: string, draftId: string) => Effect.Effect<void, Error>
  readonly prepareBug: (
    actor: ActorContext,
    workspaceId: string,
    input: FeedbackBugPrepare
  ) => Effect.Effect<PreparedBug, Error>
  readonly confirmQuestion: (
    actor: ActorContext,
    workspaceId: string,
    draftId: string,
    input: FeedbackConfirmRequest
  ) => Effect.Effect<FeedbackConfirmQuestion, Error>
  readonly confirmedFiler: ConfirmedFeedbackFilerValue
  readonly resolve: (
    actor: ActorContext,
    taskId: string,
    input: FeedbackResolve
  ) => Effect.Effect<FeedbackResolution, Error>
  /** Returns the person-text Feedback reference filed as `taskId`, for a triager or linked-Task reader only. */
  readonly taskFeedback: (actor: ActorContext, taskId: string) => Effect.Effect<TaskFeedbackRef | undefined, Error>
  /**
   * Links the Task as a blocker of its Mission on one of this Workspace's Feedback, or on an idea draft until it is sent;
   * anyone who may edit the Task. Records feedback.fixed at once when the fix already runs here.
   */
  readonly block: (
    actor: ActorContext,
    workspaceId: string,
    feedbackId: string,
    input: FeedbackBlock
  ) => Effect.Effect<FeedbackBlocker, Error>
  /** ADR-0111's public intake: unauthenticated, so it validates only what it can. `source` is the client's address. */
  readonly intake: (body: Schema.Json, source: string) => Effect.Effect<FeedbackIntakeReceipt, Error>
  /** With `after`, waits until the status version differs from it or the intake's request limit passes. */
  readonly intakeStatus: (
    receiptId: string,
    statusToken: string,
    after?: string,
    /** Ends the wait for a change once the client has gone. */
    signal?: AbortSignal
  ) => Effect.Effect<FeedbackIntakeStatus, Error>
}

export class KitmanFeedbackService extends Context.Service<KitmanFeedbackService, KitmanFeedbackServiceValue>()(
  'KitmanFeedbackService'
) {}

type Transaction = Parameters<Parameters<KitmanDb['Service']['transaction']>[0]>[0]

type Destination = NonNullable<AppConfig['Service']['feedback']>

type PublishedResolution = { readonly resolution: string | null; readonly fixReleaseTag: string | null }

const feedbackActor = { type: 'system', id: 'kitman_feedback' } as const

const FiledEvidence = Schema.Struct({
  evidence: Schema.Struct({ failures: Schema.Array(Schema.Struct({ runId: Schema.String })) })
})

const sendersReach = (verifiedWorkspaces: number, sendersReported: number) => {
  const reported = `Reported by ${sendersReported} ${sendersReported === 1 ? 'sender' : 'senders'}.`

  if (sendersReported === 0) return `Workspaces hit: ${verifiedWorkspaces}.`

  return verifiedWorkspaces === 0 ? reported : `Workspaces hit: ${verifiedWorkspaces}. ${reported}`
}

/**
 * A folded bug's evidence on its Task: only Runs not already there, and never its sender's text. Senders from the
 * public intake are counted as reported, never as verified Workspaces.
 */
const foldedBugNote = (
  payload: FeedbackPayload,
  failures: readonly BugFailure[],
  verifiedWorkspaces: number,
  sendersReported: number
) =>
  [
    `Another Kitman Feedback bug folded into this Task. ${sendersReach(verifiedWorkspaces, sendersReported)}`,
    ...(failures.length === 0
      ? []
      : [JSON.stringify({ kitmanVersion: payload.kitmanVersion, hosting: payload.hosting, failures }, null, 2)])
  ].join('\n\n')

const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)))

const isFeedbackStatus = Schema.is(FeedbackStatus)

/** How long reading Feedback waits for the intake before it answers with the statuses it already has. */
const intakeRefreshWaitMs = 5_000

/** How long a status request with `after` waits for a change before it answers anyway. */
export const intakeStatusWaitMs = 25_000

const intakeStatusPollMs = 500

const intakeRateWindowMs = 60 * 60_000

export const KitmanFeedbackServiceLive = Layer.effect(
  KitmanFeedbackService,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const db = yield* KitmanDb
    const access = yield* WorkspaceAccessService
    const tasks = yield* TaskCommands
    const notifications = yield* Notifications
    const progress = yield* TaskProgress
    const context = yield* Effect.context<KitmanDb | WorkspaceAccessService | AppConfig>()
    const forwarder = yield* FeedbackForwarder
    const hosting = config.hosting ?? DefaultKitmanHosting
    const destination = config.feedback
    const tokenSecret = Redacted.value(config.betterAuthSecret)

    const fileAs = (tx: Transaction, to: Destination, feedback: FiledFeedback, feedbackId: string, related?: string) =>
      Effect.gen(function* () {
        const task = yield* tasks.create({
          workspaceId: to.workspaceId,
          teamId: TeamId.make(to.teamId),
          title: feedbackTaskTitle(feedback.payload.kind),
          description: feedbackPayloadText(feedback.payload),
          ...(feedback.payload.kind === 'bug' ? { outcome: 'bug' as const } : undefined),
          origin: { kind: 'manual' },
          actor: feedbackActor,
          fromTriage: true
        })

        if (related !== undefined)
          yield* tasks.addRelation({
            workspaceId: to.workspaceId,
            taskId: task.id,
            kind: 'related',
            relatedTaskId: TaskId.make(related),
            actor: feedbackActor
          })

        yield* tx.update(kitmanFeedback).set({ taskId: task.id }).where(eq(kitmanFeedback.id, feedbackId))

        return task.id
      })

    const foldInto = (
      tx: Transaction,
      to: Destination,
      feedback: FiledFeedback,
      feedbackId: string,
      taskId: string,
      published: PublishedResolution | undefined
    ) =>
      Effect.gen(function* () {
        // Its sender sees the resolution already published for the Task.
        yield* tx
          .update(kitmanFeedback)
          .set({ taskId, resolution: published?.resolution ?? null, fixReleaseTag: published?.fixReleaseTag ?? null })
          .where(eq(kitmanFeedback.id, feedbackId))

        const folded = yield* tx
          .select({ id: kitmanFeedback.id, payload: kitmanFeedback.payload })
          .from(kitmanFeedback)
          .where(eq(kitmanFeedback.taskId, taskId))

        const [hit] = yield* tx
          .select({
            workspaces: sql<number>`count(distinct ${kitmanFeedback.senderWorkspaceId})::int`,
            senders: sql<number>`count(distinct ${kitmanFeedback.senderKey})::int`
          })
          .from(kitmanFeedback)
          .where(eq(kitmanFeedback.taskId, taskId))

        const verifiedWorkspaces = hit?.workspaces ?? 0
        const sendersReported = hit?.senders ?? 0
        // ADR-0111: an intake bug's Workspaces hit are its distinct reported senders.
        const workspacesHit = verifiedWorkspaces + sendersReported

        const reported = new Set(
          folded
            .filter(row => row.id !== feedbackId)
            .flatMap(row =>
              Schema.is(FiledEvidence)(row.payload) ? row.payload.evidence.failures.map(f => f.runId) : []
            )
        )

        const failures = feedback.payload.kind === 'bug' ? (feedback.payload.evidence?.failures ?? []) : []
        const newFailures = failures.filter(failure => !reported.has(failure.runId))

        yield* tx.insert(taskThreadEntries).values({
          id: createId(),
          workspaceId: to.workspaceId,
          taskId,
          kind: 'note',
          content: foldedBugNote(feedback.payload, newFailures, verifiedWorkspaces, sendersReported),
          metadataJson: { kitmanFeedbackId: feedbackId, workspacesHit, sendersReported },
          actorType: feedbackActor.type,
          actorId: feedbackActor.id
        })
      })

    /** Finds the fingerprint's current Bug Task or makes one, with its row locked so concurrent bugs make one Task. */
    const fileByFingerprint = (
      tx: Transaction,
      to: Destination,
      feedback: FiledFeedback,
      feedbackId: string,
      fingerprint: string
    ) =>
      Effect.gen(function* () {
        yield* tx.insert(feedbackFingerprints).values({ fingerprint }).onConflictDoNothing()

        const [row] = yield* tx
          .select({ currentTaskId: feedbackFingerprints.currentTaskId })
          .from(feedbackFingerprints)
          .where(eq(feedbackFingerprints.fingerprint, fingerprint))
          .for('update')

        const makeCurrent = (related?: string) =>
          fileAs(tx, to, feedback, feedbackId, related).pipe(
            Effect.tap(taskId =>
              tx
                .update(feedbackFingerprints)
                .set({ currentTaskId: taskId })
                .where(eq(feedbackFingerprints.fingerprint, fingerprint))
            )
          )

        const current = row?.currentTaskId ?? undefined

        if (current === undefined) return yield* makeCurrent()

        // Locked as resolve locks it, so a resolution published meanwhile reaches this bug too.
        const [task] = yield* tx
          .select({ stateCategory: taskRows.stateCategory })
          .from(taskRows)
          .where(and(eq(taskRows.id, current), eq(taskRows.workspaceId, to.workspaceId)))
          .for('no key update')

        // Its Task was deleted.
        if (task === undefined) return yield* makeCurrent()

        const [published] = yield* tx
          .select({ resolution: kitmanFeedback.resolution, fixReleaseTag: kitmanFeedback.fixReleaseTag })
          .from(kitmanFeedback)
          .where(and(eq(kitmanFeedback.taskId, current), isNotNull(kitmanFeedback.resolution)))
          .limit(1)

        const fixTag = task.stateCategory === 'completed' ? published?.fixReleaseTag : null

        // A recurrence on a version that has the fix is a new bug; an older version has not had the fix yet.
        if (fixTag != null && versionContains(feedback.payload.kitmanVersion, fixTag))
          return yield* makeCurrent(current)

        yield* foldInto(tx, to, feedback, feedbackId, current, published)

        return current
      })

    const feedbackRow = (feedback: FiledFeedback, id: string) => ({
      id,
      submissionId: feedback.submissionId,
      kind: feedback.payload.kind,
      // SAFETY: a payload is plain JSON by its schema.
      payload: feedback.payload as never,
      senderWorkspaceId: feedback.workspaceId,
      senderKey: feedback.senderKey ?? null,
      senderType: feedback.sender.type,
      senderId: feedback.sender.id,
      senderRunId: feedback.sender.type === 'agent' ? (feedback.sender.runId ?? null) : null,
      status: 'received' as const
    })

    const firstSubmission = (feedback: FiledFeedback, inserted: readonly { readonly id: string }[], id: string) =>
      inserted.length > 0
        ? Effect.succeed({ id })
        : db
            .select({ id: kitmanFeedback.id })
            .from(kitmanFeedback)
            .where(eq(kitmanFeedback.submissionId, feedback.submissionId))
            .pipe(Effect.map(([first]) => ({ id: first?.id ?? id })))

    /** Without Kitman's Workspace, Feedback is kept here and the worker forwards it to the public intake. */
    const storeToForward = (feedback: FiledFeedback, workspaceId: string) =>
      Effect.gen(function* () {
        yield* feedbackSenderKey(workspaceId).pipe(Effect.provideService(KitmanDb, db))

        const id = feedback.id ?? createId()

        const inserted = yield* db
          .insert(kitmanFeedback)
          .values({ ...feedbackRow(feedback, id), forwardState: 'pending' })
          .onConflictDoNothing()
          .returning({ id: kitmanFeedback.id })

        return yield* firstSubmission(feedback, inserted, id)
      })

    const existing = (submissionId: string) =>
      db
        .select({ id: kitmanFeedback.id })
        .from(kitmanFeedback)
        .where(eq(kitmanFeedback.submissionId, submissionId))
        .pipe(Effect.map(rows => rows[0]))

    const file = (feedback: FiledFeedback) =>
      Effect.gen(function* () {
        const to = destination

        // The filing path checks again before it writes, whatever reached it.
        if ('text' in feedback.payload) yield* refuseCredentials(feedback.payload.text)

        if (to === undefined) {
          if (config.feedbackIntakeUrl === undefined || feedback.workspaceId === null)
            return yield* refuse('forwarding_off')

          return yield* storeToForward(feedback, feedback.workspaceId)
        }

        const failure = canonicalFailure(feedback.payload)
        const fingerprint = failure === undefined ? undefined : feedbackFingerprint(failure)

        return yield* db.transaction(tx =>
          Effect.gen(function* () {
            const id = feedback.id ?? createId()

            const inserted = yield* tx
              .insert(kitmanFeedback)
              .values(feedbackRow(feedback, id))
              .onConflictDoNothing()
              .returning({ id: kitmanFeedback.id })

            if (inserted.length === 0) {
              const [first] = yield* tx
                .select({ id: kitmanFeedback.id })
                .from(kitmanFeedback)
                .where(eq(kitmanFeedback.submissionId, feedback.submissionId))

              return { id: first?.id ?? id }
            }

            if (fingerprint === undefined) yield* fileAs(tx, to, feedback, id)
            else yield* fileByFingerprint(tx, to, feedback, id, fingerprint)

            if (extractFeedbackPersonText(feedback.payload) !== undefined) {
              yield* enqueueEmbeddingSourceIn(tx, {
                workspaceId: to.workspaceId,
                sourceType: KITMAN_FEEDBACK_SOURCE_TYPE,
                sourceId: id,
                parentType: KITMAN_FEEDBACK_SOURCE_TYPE,
                parentId: id,
                ownerTeamId: to.teamId
              })
            }

            return { id }
          })
        )
      }).pipe(Effect.mapError(toError))

    const draftReadableBy = (person: string, workspaceId: string) =>
      and(
        eq(feedbackDrafts.workspaceId, workspaceId),
        eq(feedbackDrafts.kind, 'idea'),
        sql`EXISTS (SELECT 1 FROM ${runs} WHERE ${runs.id} = ${feedbackDrafts.runId} AND ${runs.workspaceId} = ${workspaceId} AND ${readableRun({ person })})`
      )

    const readableDraft = (person: string, workspaceId: string, draftId: string, sent: boolean) =>
      db
        .select({ id: feedbackDrafts.id, runId: feedbackDrafts.runId, sentFeedbackId: feedbackDrafts.sentFeedbackId })
        .from(feedbackDrafts)
        .where(
          and(
            eq(feedbackDrafts.id, draftId),
            draftReadableBy(person, workspaceId),
            sent ? undefined : isNull(feedbackDrafts.sentFeedbackId)
          )
        )
        .pipe(
          Effect.map(rows => rows[0]),
          Effect.mapError(toError)
        )

    const resolveDraftNotice = (draft: { readonly id: string; readonly runId: string }) =>
      notifications.resolve({ subject: { kind: 'run', id: draft.runId }, kinds: ['idea_drafted'], cause: draft.id })

    const claimDraft = (draft: ReadableDraft, feedbackId: string) =>
      db
        .update(feedbackDrafts)
        .set({ sentFeedbackId: feedbackId })
        .where(and(eq(feedbackDrafts.id, draft.id), isNull(feedbackDrafts.sentFeedbackId)))
        .returning({ id: feedbackDrafts.id })
        .pipe(
          Effect.map(rows => rows.length > 0),
          Effect.mapError(toError)
        )

    const releaseDraft = (draft: ReadableDraft, feedbackId: string) =>
      db
        .update(feedbackDrafts)
        .set({ sentFeedbackId: null })
        .where(and(eq(feedbackDrafts.id, draft.id), eq(feedbackDrafts.sentFeedbackId, feedbackId)))
        .pipe(Effect.asVoid, Effect.mapError(toError))

    const draftView = (row: {
      readonly id: string
      readonly text: string
      readonly runId: string
      readonly createdAt: Date
    }): FeedbackDraft => ({
      id: row.id,
      kind: 'idea',
      text: row.text,
      runId: row.runId,
      createdAt: row.createdAt.toISOString()
    })

    /** Drafts are read and forwarded only by a person, never by an agent. */
    const draftReader = (actor: ActorContext, workspaceId: string) =>
      Effect.gen(function* () {
        if (!isPerson(actor)) return yield* refuse('agent_draft')

        yield* access.requireWorkspaceMember(actor, workspaceId)

        return actor.userId
      })

    const draftIdea = (actor: ActorContext, workspaceId: string, input: FeedbackDraftIdea) =>
      Effect.gen(function* () {
        if (isPerson(actor)) return yield* refuse('person_draft')

        yield* access.requireWorkspaceMember(actor, workspaceId)
        yield* refuseCredentials(input.text)

        const [run] = yield* db
          .select()
          .from(runs)
          .where(and(eq(runs.id, input.runId), eq(runs.workspaceId, workspaceId)))

        const runNotFound = new NotFoundError('Run not found')

        if (run === undefined) return yield* runNotFound

        yield* requireTeamContentAccessForActor(access, actor, { workspaceId, teamId: run.teamId }).pipe(
          Effect.catchIf(
            error => error instanceof NotFoundError,
            () => Effect.fail(runNotFound)
          )
        )

        const [inserted] = yield* db
          .insert(feedbackDrafts)
          .values({ id: createId(), workspaceId, text: input.text, runId: run.id })
          .returning()

        if (inserted === undefined) return yield* Effect.die('An insert returned no row')

        const [task] =
          run.taskId === null
            ? []
            : yield* db
                .select({ taskKey: taskRows.taskKey, taskTitle: taskRows.title })
                .from(taskRows)
                .where(eq(taskRows.id, run.taskId))

        const owner = deliveryOwnerOf(run)

        yield* notifications.notify({
          workspaceId,
          kind: 'idea_drafted',
          subject: { kind: 'run', id: run.id },
          cause: inserted.id,
          payload: task === undefined ? {} : { taskKey: task.taskKey, taskTitle: task.taskTitle },
          ...(owner === undefined ? undefined : { deliveryOwner: UserId.make(owner) })
        })

        return draftView(inserted)
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    const drafts = (actor: ActorContext, workspaceId: string, query: FeedbackDraftListQuery = {}) =>
      Effect.gen(function* () {
        const person = yield* draftReader(actor, workspaceId)
        const limit = query.limit ?? defaultListLimit
        const after = query.cursor === undefined ? undefined : yield* decodeListCursor(query.cursor, workspaceId)

        const rows = yield* db
          .select({
            id: feedbackDrafts.id,
            text: feedbackDrafts.text,
            runId: feedbackDrafts.runId,
            createdAt: feedbackDrafts.createdAt,
            cursorAt: utcCursorInstantOf(feedbackDrafts.createdAt)
          })
          .from(feedbackDrafts)
          .where(
            and(
              draftReadableBy(person, workspaceId),
              isNull(feedbackDrafts.sentFeedbackId),
              after === undefined
                ? undefined
                : sql`(${feedbackDrafts.createdAt}, ${feedbackDrafts.id}) < (${after.createdAt}::timestamptz, ${after.id})`
            )
          )
          .orderBy(desc(feedbackDrafts.createdAt), desc(feedbackDrafts.id))
          .limit(limit + 1)

        const page = rows.slice(0, limit)
        const last = page.at(-1)

        return {
          items: page.map(draftView),
          ...(rows.length > limit && last !== undefined
            ? { nextCursor: encodeListCursor(workspaceId, last) }
            : undefined)
        }
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    const editDraft = (actor: ActorContext, workspaceId: string, draftId: string, input: FeedbackDraftEdit) =>
      Effect.gen(function* () {
        const person = yield* draftReader(actor, workspaceId)

        const [updated] = yield* db
          .update(feedbackDrafts)
          .set({ text: input.text })
          .where(
            and(
              eq(feedbackDrafts.id, draftId),
              draftReadableBy(person, workspaceId),
              isNull(feedbackDrafts.sentFeedbackId)
            )
          )
          .returning()

        if (updated === undefined) return yield* refuse('draft_not_found')

        return draftView(updated)
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    const discardDraft = (actor: ActorContext, workspaceId: string, draftId: string) =>
      Effect.gen(function* () {
        const person = yield* draftReader(actor, workspaceId)

        const [deleted] = yield* db
          .delete(feedbackDrafts)
          .where(
            and(
              eq(feedbackDrafts.id, draftId),
              draftReadableBy(person, workspaceId),
              isNull(feedbackDrafts.sentFeedbackId)
            )
          )
          .returning({ id: feedbackDrafts.id, runId: feedbackDrafts.runId })

        if (deleted === undefined) return yield* refuse('draft_not_found')

        yield* resolveDraftNotice(deleted)
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    /** The preparing Run, refused as missing to an actor who may not read it. */
    const agentRun = (actor: ActorContext, workspaceId: string, runId: string) =>
      Effect.gen(function* () {
        const [run] = yield* db
          .select()
          .from(runs)
          .where(and(eq(runs.id, runId), eq(runs.workspaceId, workspaceId)))

        const runNotFound = new NotFoundError('Run not found')

        if (run === undefined) return yield* runNotFound

        yield* requireTeamContentAccessForActor(access, actor, { workspaceId, teamId: run.teamId }).pipe(
          Effect.catchIf(
            error => error instanceof NotFoundError,
            () => Effect.fail(runNotFound)
          )
        )

        if (!(yield* runReadableBy(db, actor, run.id))) return yield* runNotFound

        if (!(yield* executes(actor, run.id))) return yield* refuse('not_preparing_run')

        return run
      })

    /** Whether the agent's Runner holds a live lease on one of the Run's Steps. */
    const executes = (actor: ActorContext, runId: string) =>
      Effect.gen(function* () {
        if (actor.actorType !== 'agent' || actor.runnerId === undefined) return false

        const [held] = yield* db
          .select({ id: workUnits.id })
          .from(workUnits)
          .where(
            and(
              eq(workUnits.runId, runId),
              eq(workUnits.status, 'active'),
              eq(workUnits.leaseOwnerId, actor.runnerId),
              gt(workUnits.leaseExpiresAt, yield* currentDate)
            )
          )
          .limit(1)

        return held !== undefined
      })

    const prepareBug = (actor: ActorContext, workspaceId: string, input: FeedbackBugPrepare) =>
      Effect.gen(function* () {
        if (isPerson(actor)) return yield* refuse('person_prepare')

        yield* access.requireWorkspaceMember(actor, workspaceId)

        const run = yield* agentRun(actor, workspaceId, input.runId)

        const payload: AgentBugPayload = {
          kind: 'bug',
          evidence: yield* deps.evidence(actor, { workspaceId, runIds: input.runIds }),
          kitmanVersion: yield* releasedKitmanVersion(deps.kitmanVersion),
          hosting
        }

        const [inserted] = yield* db
          .insert(feedbackDrafts)
          .values({ id: createId(), workspaceId, kind: 'bug', text: '', payload, runId: run.id })
          .returning()

        if (inserted === undefined) return yield* Effect.die('An insert returned no row')

        return {
          id: inserted.id,
          kind: 'bug' as const,
          payload,
          runId: inserted.runId,
          createdAt: inserted.createdAt.toISOString()
        }
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    const confirmQuestion = (
      actor: ActorContext,
      workspaceId: string,
      draftId: string,
      input: FeedbackConfirmRequest
    ) =>
      Effect.gen(function* () {
        if (isPerson(actor)) return yield* refuse('person_prepare')

        yield* access.requireWorkspaceMember(actor, workspaceId)

        const [draft] = yield* db
          .select()
          .from(feedbackDrafts)
          .where(
            and(
              eq(feedbackDrafts.id, draftId),
              eq(feedbackDrafts.workspaceId, workspaceId),
              eq(feedbackDrafts.kind, 'bug'),
              isNull(feedbackDrafts.sentFeedbackId)
            )
          )

        const payload = draft?.payload

        if (draft === undefined || !Schema.is(AgentBugPayload)(payload)) return yield* refuse('bug_draft_not_found')

        const run = yield* agentRun(actor, workspaceId, draft.runId).pipe(
          Effect.catchIf(
            error => error instanceof NotFoundError,
            () => refuse('bug_draft_not_found')
          )
        )

        const question = yield* db
          .transaction(tx => openFeedbackConfirmQuestionIn(tx, run.id, { id: draft.id, payload }, input.to))
          .pipe(Effect.provideService(Notifications, notifications), Effect.provideService(TaskProgress, progress))

        return { questionId: question.id, draftId: draft.id }
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    const confirmedFiler: ConfirmedFeedbackFilerValue = {
      configured: destination !== undefined || config.feedbackIntakeUrl !== undefined,
      hosting,
      kitmanVersion: config.build?.version,
      file: feedback =>
        file({
          id: feedback.id,
          submissionId: digestSha256(feedback.submissionId, 'hex'),
          payload: feedback.payload,
          workspaceId: feedback.workspaceId,
          sender: feedback.sender
        })
    }

    const deps: KitmanFeedbackDeps = {
      requireWorkspaceMember: access.requireWorkspaceMember,
      hosting,
      kitmanVersion: config.build?.version,
      tokenSecret,
      configured: destination !== undefined || config.feedbackIntakeUrl !== undefined,
      evidence: (actor, input) => senderBugEvidence(actor, input).pipe(Effect.provideContext(context)),
      agentMaySendBug: workspaceId => agentMaySendBugIn(db, workspaceId, hosting).pipe(Effect.mapError(toError)),
      file,
      readableDraft,
      claimDraft,
      releaseDraft,
      draftSent: draft => resolveDraftNotice(draft).pipe(Effect.mapError(toError)),
      filedAs: submissionId =>
        existing(submissionId).pipe(
          Effect.map(row => row?.id),
          Effect.mapError(toError)
        )
    }

    const ownSubmission = (actor: ActorContext) => {
      const person = (userId: string) =>
        and(eq(kitmanFeedback.senderType, 'person'), eq(kitmanFeedback.senderId, userId))

      const agent = (agentId: string) =>
        and(eq(kitmanFeedback.senderType, 'agent'), eq(kitmanFeedback.senderId, agentId))

      switch (actor.actorType) {
        case 'human':
          return person(actor.userId)
        case 'delegated_agent':
          return or(person(actor.delegatedByUserId), agent(actor.actorId))
        case 'agent':
          return agent(actor.actorId)
      }
    }

    const sentColumns = (actor: ActorContext) => ({
      id: kitmanFeedback.id,
      kind: kitmanFeedback.kind,
      ownPayload: sql`CASE WHEN ${ownSubmission(actor)} THEN ${kitmanFeedback.payload} END`.mapWith(
        kitmanFeedback.payload
      ),
      resolution: kitmanFeedback.resolution,
      fixReleaseTag: kitmanFeedback.fixReleaseTag,
      forwardState: kitmanFeedback.forwardState,
      forwardError: kitmanFeedback.forwardError,
      intakeStatus: kitmanFeedback.intakeStatus,
      createdAt: kitmanFeedback.createdAt,
      cursorAt: utcCursorInstantOf(kitmanFeedback.createdAt),
      stateCategory: taskRows.stateCategory
    })

    type SentRow = {
      readonly id: string
      readonly kind: 'bug' | 'idea'
      readonly ownPayload: unknown
      readonly resolution: string | null
      readonly fixReleaseTag: string | null
      readonly forwardState: 'pending' | 'forwarded' | 'failed' | null
      readonly forwardError: string | null
      readonly intakeStatus: string | null
      readonly createdAt: Date
      readonly stateCategory: TaskStateCategory | null
    }

    const statusOf = (row: SentRow): SentFeedback['status'] => {
      if (row.forwardState === 'failed') return 'failed'

      if (row.stateCategory !== null) return feedbackStatus(row.stateCategory, row.resolution !== null)

      return isFeedbackStatus(row.intakeStatus) ? row.intakeStatus : 'received'
    }

    /** A forwarded Feedback's status is the intake's, read again whenever its sender reads it until it settles. */
    const withIntakeStatus = <Row extends SentRow, E>(
      rows: readonly Row[],
      again: Effect.Effect<readonly Row[], E>,
      shown = rows.length
    ) => {
      const open = rows
        .slice(0, shown)
        .flatMap(row =>
          row.forwardState === 'forwarded' && !settledFeedbackStatuses.includes(row.intakeStatus ?? '') ? [row.id] : []
        )

      return open.length === 0
        ? Effect.succeed(rows)
        : Effect.andThen(
            Effect.ignore(
              forwarder
                .refresh(open)
                .pipe(Effect.timeout(intakeRefreshWaitMs), Effect.andThen(reconcileFixes({ feedbackIds: open })))
            ),
            again
          )
    }

    const sent = (row: SentRow): SentFeedback => ({
      id: row.id,
      kind: row.kind,
      // SAFETY: only a validated payload is ever filed.
      ...(row.ownPayload === null
        ? undefined
        : { payload: cataloguedPayload(row.ownPayload as NonNullable<SentFeedback['payload']>) }),
      status: statusOf(row),
      ...(row.forwardState === 'failed' && row.forwardError !== null ? { failureReason: row.forwardError } : undefined),
      ...(row.resolution === null ? undefined : { resolution: row.resolution }),
      ...(row.fixReleaseTag === null ? undefined : { fixReleaseTag: row.fixReleaseTag }),
      createdAt: row.createdAt.toISOString()
    })

    const sentQuery = (actor: ActorContext, where: SQL | undefined) =>
      db
        .select(sentColumns(actor))
        .from(kitmanFeedback)
        .leftJoin(taskRows, eq(taskRows.id, kitmanFeedback.taskId))
        .where(where)
        .orderBy(desc(kitmanFeedback.createdAt), desc(kitmanFeedback.id))

    const list = (actor: ActorContext, workspaceId: string, query: SentFeedbackListQuery = {}) =>
      Effect.gen(function* () {
        yield* access.requireWorkspaceMember(actor, workspaceId)

        const limit = query.limit ?? defaultListLimit
        const after = query.cursor === undefined ? undefined : yield* decodeListCursor(query.cursor, workspaceId)

        const read = sentQuery(
          actor,
          and(
            eq(kitmanFeedback.senderWorkspaceId, workspaceId),
            after === undefined
              ? undefined
              : sql`(${kitmanFeedback.createdAt}, ${kitmanFeedback.id}) < (${after.createdAt}::timestamptz, ${after.id})`
          )
        ).limit(limit + 1)

        const rows = yield* withIntakeStatus(yield* read, read, limit)

        const page = rows.slice(0, limit)
        const last = page.at(-1)

        return {
          items: page.map(sent),
          ...(rows.length > limit && last !== undefined
            ? { nextCursor: encodeListCursor(workspaceId, last) }
            : undefined)
        }
      }).pipe(Effect.mapError(toError))

    const get = (actor: ActorContext, workspaceId: string, feedbackId: string) =>
      Effect.gen(function* () {
        yield* access.requireWorkspaceMember(actor, workspaceId)

        const read = sentQuery(
          actor,
          and(eq(kitmanFeedback.senderWorkspaceId, workspaceId), eq(kitmanFeedback.id, feedbackId))
        )

        const [item] = yield* withIntakeStatus(yield* read, read)

        // Another Workspace's Feedback reads as missing, not forbidden.
        if (item === undefined) return yield* new NotFoundError('Feedback not found')

        return sent(item)
      }).pipe(Effect.mapError(toError))

    const triageTeamInDestination = (teamId: string, workspaceId: string) =>
      db
        .select({ id: teams.id })
        .from(teams)
        .where(and(eq(teams.id, teamId), eq(teams.organizationId, workspaceId)))
        .pipe(Effect.map(rows => rows.length > 0))

    const isTriager = (userId: string, teamId: string) =>
      db
        .select({ id: teamMembers.id })
        .from(teamMembers)
        .where(and(eq(teamMembers.teamId, teamId), eq(teamMembers.userId, userId)))
        .pipe(Effect.map(rows => rows.length > 0))

    const triagerIn = (person: string, teamId: string, workspaceId: string) =>
      sql`EXISTS (SELECT 1 FROM ${teamMembers} JOIN ${teams} ON ${teams.id} = ${teamMembers.teamId} WHERE ${teamMembers.teamId} = ${teamId} AND ${teams.organizationId} = ${workspaceId} AND ${teamMembers.userId} = ${person})`

    const linkedTaskReadable = (person: string, workspaceId: string) =>
      sql`EXISTS (SELECT 1 FROM ${taskRows} WHERE ${taskRows.id} = ${kitmanFeedback.taskId} AND ${taskRows.workspaceId} = ${workspaceId} AND ${readableTeam(taskRows.teamId, { person })})`

    const resolve = (actor: ActorContext, taskId: string, input: FeedbackResolve) =>
      Effect.gen(function* () {
        if (destination === undefined) return yield* refuse('not_configured')

        // A delegated tool publishes for its person; an agent acting alone never does.
        const person = isPerson(actor)
          ? actor.userId
          : actor.actorType === 'delegated_agent'
            ? actor.delegatedByUserId
            : undefined

        if (person === undefined) return yield* refuse('not_triager')

        // Authority is checked in the write itself, so a change after any read cannot slip past it.
        const updated = yield* db.transaction(tx =>
          Effect.gen(function* () {
            // Taken before folding a bug into the Task reads its resolution; see fileByFingerprint.
            yield* tx
              .select({ id: taskRows.id })
              .from(taskRows)
              .where(and(eq(taskRows.id, taskId), eq(taskRows.workspaceId, destination.workspaceId)))
              .for('no key update')

            return yield* tx
              .update(kitmanFeedback)
              .set({ resolution: input.resolution, fixReleaseTag: input.fixReleaseTag ?? null })
              .where(
                and(
                  eq(kitmanFeedback.taskId, taskId),
                  triagerIn(person, destination.teamId, destination.workspaceId),
                  linkedTaskReadable(person, destination.workspaceId)
                )
              )
              .returning({ id: kitmanFeedback.id })
          })
        )

        if (updated.length > 0) {
          yield* reconcileFixes({ feedbackIds: updated.map(row => row.id) })

          return { taskId, feedback: updated.length }
        }

        if (!(yield* triageTeamInDestination(destination.teamId, destination.workspaceId)))
          return yield* refuse('not_configured')

        if (!(yield* isTriager(person, destination.teamId))) return yield* refuse('not_triager')

        return yield* refuse('not_feedback_task')
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    const taskFeedback = (actor: ActorContext, taskId: string) =>
      Effect.gen(function* () {
        if (destination === undefined) return undefined

        const person = isPerson(actor)
          ? actor.userId
          : actor.actorType === 'delegated_agent'
            ? actor.delegatedByUserId
            : undefined

        if (person === undefined) return undefined

        const isMember = yield* sharedMembership(
          actor,
          destination.workspaceId,
          access.requireWorkspaceMember(actor, destination.workspaceId)
        ).pipe(
          Effect.as(true),
          Effect.catchIf(
            error => error instanceof ForbiddenError || error instanceof NotFoundError,
            () => Effect.succeed(false)
          )
        )

        if (!isMember) return undefined

        const [row] = yield* db
          .select({ id: kitmanFeedback.id, kind: kitmanFeedback.kind })
          .from(kitmanFeedback)
          .where(
            and(
              eq(kitmanFeedback.taskId, taskId),
              sql`jsonb_typeof(${kitmanFeedback.payload}->'text') = 'string'`,
              sql`btrim(${kitmanFeedback.payload}->>'text') <> ''`,
              readableKitmanFeedbackSql(destination, { person })
            )
          )
          .orderBy(asc(kitmanFeedback.createdAt), asc(kitmanFeedback.id))
          .limit(1)

        return row === undefined ? undefined : { id: row.id, kind: row.kind, teamId: destination.teamId }
      }).pipe(Effect.mapError(toError))

    const reconcileFixes = (scope: FeedbackFixScope) =>
      reconcileCommittedFeedback(config.build?.version, scope).pipe(
        Effect.provideService(KitmanDb, db),
        Effect.provideService(TaskProgress, progress),
        Effect.provideService(Notifications, notifications)
      )

    /**
     * This Workspace's Feedback, or an idea draft the actor may read, by id: a sent draft stands for the Feedback it was
     * sent as. Drafts are read only by a person.
     */
    const blockTarget = (actor: ActorContext, workspaceId: string, id: string) =>
      Effect.gen(function* () {
        const [feedback] = yield* db
          .select({ id: kitmanFeedback.id })
          .from(kitmanFeedback)
          .where(and(eq(kitmanFeedback.id, id), eq(kitmanFeedback.senderWorkspaceId, workspaceId)))

        if (feedback !== undefined) return { feedbackId: feedback.id, draftId: null }

        if (!isPerson(actor)) return undefined

        const draft = yield* readableDraft(actor.userId, workspaceId, id, true)

        if (draft === undefined) return undefined

        return draft.sentFeedbackId === null
          ? { feedbackId: null, draftId: draft.id }
          : { feedbackId: draft.sentFeedbackId, draftId: null }
      })

    const block = (actor: ActorContext, workspaceId: string, feedbackId: string, input: FeedbackBlock) =>
      Effect.gen(function* () {
        yield* access.requireWorkspaceMember(actor, workspaceId)

        const [task] = yield* db
          .select({ id: taskRows.id, teamId: taskRows.teamId, missionId: taskRows.missionId })
          .from(taskRows)
          .where(and(eq(taskRows.id, input.taskId), eq(taskRows.workspaceId, workspaceId)))

        if (task === undefined) return yield* new NotFoundError('Task not found')

        yield* requireTeamContentAccessForActor(access, actor, { workspaceId, teamId: task.teamId })

        if (task.missionId === null)
          return yield* new BadRequestError('The blocker Task is in no Mission, so it blocks none')

        const target = yield* blockTarget(actor, workspaceId, feedbackId)

        // Another Workspace's Feedback reads as missing, not forbidden.
        if (target === undefined) return yield* new NotFoundError('Feedback not found')

        const actorId = isPerson(actor) ? actor.userId : actor.actorId

        yield* db
          .insert(feedbackBlockers)
          .values({
            id: createId(),
            workspaceId,
            feedbackId: target.feedbackId,
            draftId: target.draftId,
            missionId: task.missionId,
            blockerTaskId: task.id,
            linkedBy: actorId
          })
          .onConflictDoNothing()

        const linked = () =>
          db
            .select()
            .from(feedbackBlockers)
            .where(
              and(
                eq(feedbackBlockers.blockerTaskId, task.id),
                target.feedbackId === null
                  ? eq(feedbackBlockers.draftId, target.draftId)
                  : eq(feedbackBlockers.feedbackId, target.feedbackId)
              )
            )
            .pipe(Effect.map(([row]) => row))

        const row = yield* linked()

        if (row === undefined) return yield* Effect.die(new Error('The Feedback blocker was not kept'))

        yield* reconcileFixes({ blockerIds: [row.id] })

        const fixed = (yield* linked())?.fixedAt != null

        return {
          id: row.id,
          ...(row.feedbackId === null ? undefined : { feedbackId: row.feedbackId }),
          ...(row.draftId === null ? undefined : { draftId: row.draftId }),
          missionId: row.missionId,
          blockerTaskId: row.blockerTaskId,
          fixed
        }
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    // ponytail: per API process and in memory, as the Pairing Code limit is.
    const intakeRequests = fixedWindowLimit(intakeRateWindowMs)

    const allowIntake = (source: string, now: number) =>
      config.feedbackIntakeRateLimit === undefined || intakeRequests(source, now, config.feedbackIntakeRateLimit)

    /** Derived, not stored, so a retried submission answers the same token. */
    const statusTokenOf = (receiptId: string) =>
      hmacSha256(tokenSecret, `kitman-feedback-intake-status.v1:${receiptId}`, 'base64url')

    const intake = (body: Schema.Json, source: string) =>
      Effect.gen(function* () {
        if (destination === undefined) return yield* refuse('not_configured')

        if (!allowIntake(source, wallClockMillis()))
          return yield* new HttpError(
            429,
            'rate_limited',
            'Too many Kitman Feedback requests from this address; try later'
          )

        const validated = validateFeedbackIntake(body)

        if (Result.isFailure(validated))
          return yield* new HttpError(422, 'invalid_feedback_intake', validated.failure.message)

        const { senderKey, submissionId, sender, payload } = validated.success

        const filed = yield* file({
          submissionId: digestSha256(`kitman-feedback-intake.v1:${senderKey}:${submissionId}`, 'hex'),
          payload,
          workspaceId: null,
          senderKey,
          sender:
            sender === 'person' ? { type: 'person', id: senderKey } : { type: 'agent', id: senderKey, runId: undefined }
        })

        return { receiptId: filed.id, statusToken: statusTokenOf(filed.id) }
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    const readIntakeStatus = (receiptId: string) =>
      db
        .select({
          resolution: kitmanFeedback.resolution,
          fixReleaseTag: kitmanFeedback.fixReleaseTag,
          stateCategory: taskRows.stateCategory
        })
        .from(kitmanFeedback)
        .leftJoin(taskRows, eq(taskRows.id, kitmanFeedback.taskId))
        .where(and(eq(kitmanFeedback.id, receiptId), isNotNull(kitmanFeedback.senderKey)))
        .pipe(
          Effect.map(([row]): FeedbackIntakeStatus | undefined => {
            if (row === undefined) return undefined

            const status =
              row.stateCategory === null ? 'received' : feedbackStatus(row.stateCategory, row.resolution !== null)

            return {
              status,
              ...(row.resolution === null ? undefined : { resolution: row.resolution }),
              ...(row.fixReleaseTag === null ? undefined : { fixReleaseTag: row.fixReleaseTag }),
              statusVersion: digestSha256(JSON.stringify([status, row.resolution, row.fixReleaseTag]), 'hex').slice(
                0,
                16
              )
            }
          })
        )

    const intakeStatus = (receiptId: string, statusToken: string, after?: string, signal?: AbortSignal) =>
      Effect.gen(function* () {
        if (!timingSafeEqualText(statusToken, statusTokenOf(receiptId)))
          return yield* new ForbiddenError("This status token is not this receipt's")

        const deadline = wallClockMillis() + intakeStatusWaitMs
        let view = yield* readIntakeStatus(receiptId)

        while (
          view !== undefined &&
          after !== undefined &&
          view.statusVersion === after &&
          wallClockMillis() < deadline &&
          signal?.aborted !== true
        ) {
          yield* Effect.sleep(intakeStatusPollMs)
          view = yield* readIntakeStatus(receiptId)
        }

        if (view === undefined) return yield* new NotFoundError('Receipt not found')

        return view
      }).pipe(Effect.mapError(toError))

    return KitmanFeedbackService.of({
      list,
      get,
      draftIdea,
      drafts,
      editDraft,
      discardDraft,
      prepareBug,
      confirmQuestion,
      confirmedFiler,
      resolve,
      taskFeedback,
      block,
      intake,
      intakeStatus,
      preview: (actor, workspaceId, input) => previewFeedback(deps, actor, workspaceId, input),
      send: (actor, workspaceId, input) => sendFeedback(deps, actor, workspaceId, input),
      sendBug: (actor, workspaceId, input) => sendFeedbackBug(deps, actor, workspaceId, input)
    })
  })
)
