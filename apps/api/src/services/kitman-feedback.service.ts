import { KitmanDb } from '@kitman/application'
import { BugEvidenceRefused, type BugEvidence } from '@kitman/core/bug-evidence'
import { hmacSha256, timingSafeEqualText, digestSha256 } from '@kitman/core/crypto'
import {
  type AgentBugPayload,
  type FeedbackBugSend,
  type FeedbackPayload,
  type FeedbackPreview,
  type FeedbackPreviewRequest,
  type FeedbackReceipt,
  type FeedbackSend,
  feedbackPayloadText,
  feedbackTaskTitle,
  FeedbackRefused,
  PersonFeedbackPayload,
  personFeedbackPayload,
  refuseCredentials
} from '@kitman/core/kitman-feedback'
import { decodeJsonStringOption } from '@kitman/core/json'
import { agentMaySendBug, createId, DefaultKitmanHosting, type KitmanHosting } from '@kitman/core'
import { kitmanFeedback, workspaceFeedbackSettings } from '@kitman/db'
import { TaskCommands } from '@kitman/tasks/application'
import { TeamId } from '@kitman/tasks/domain'
import { eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, OperationalHttpError } from '../http-error'
import { AppConfig } from '../infra/config'
import { releasedKitmanVersion, senderBugEvidence } from './bug-evidence'
import { WorkspaceAccessService } from './workspace-access.service'

export type FeedbackSender =
  | { readonly type: 'person'; readonly id: string }
  | { readonly type: 'agent'; readonly id: string; readonly runId: string | undefined }

export type FiledFeedback = {
  readonly submissionId: string
  readonly payload: FeedbackPayload
  readonly workspaceId: string
  readonly sender: FeedbackSender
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
}

const tokenDomain = 'kitman-feedback-preview.v1'

const TokenBody = Schema.Struct({
  previewId: Schema.String,
  workspaceId: Schema.String,
  userId: Schema.String,
  payload: Schema.Unknown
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

  return Schema.is(PersonFeedbackPayload)(body.payload) ? body.payload : undefined
}

const asHttp = (error: Error): Error => {
  if (Schema.is(FeedbackRefused)(error)) {
    switch (error.reason) {
      case 'credential':
      case 'not_previewed':
        return new BadRequestError(error.message)
      case 'not_configured':
        return new OperationalHttpError(503, 'feedback_not_configured', error.message)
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

    if (!deps.configured) return yield* refuse('not_configured')

    yield* refuseCredentials(input.text)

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
      previewToken: issueToken(deps.tokenSecret, { previewId: createId(), workspaceId, userId: actor.userId, payload })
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

    if (!deps.configured) return yield* refuse('not_configured')

    const payload = previewedPayload(deps.tokenSecret, input.previewToken, workspaceId, actor.userId)

    if (payload === undefined) return yield* refuse('not_previewed')

    yield* refuseCredentials(payload.text)

    const filed = yield* deps.file({
      submissionId: digestSha256(input.previewToken, 'hex'),
      payload,
      workspaceId,
      sender: { type: 'person', id: actor.userId }
    })

    return { id: filed.id, kind: payload.kind, status: 'received' as const }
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

    if (!deps.configured) return yield* refuse('not_configured')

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
}

export class KitmanFeedbackService extends Context.Service<KitmanFeedbackService, KitmanFeedbackServiceValue>()(
  'KitmanFeedbackService'
) {}

const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)))

export const KitmanFeedbackServiceLive = Layer.effect(
  KitmanFeedbackService,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const db = yield* KitmanDb
    const access = yield* WorkspaceAccessService
    const tasks = yield* TaskCommands
    const context = yield* Effect.context<KitmanDb | WorkspaceAccessService | AppConfig>()
    const hosting = config.hosting ?? DefaultKitmanHosting
    const destination = config.feedback

    const existing = (submissionId: string) =>
      db
        .select({ id: kitmanFeedback.id })
        .from(kitmanFeedback)
        .where(eq(kitmanFeedback.submissionId, submissionId))
        .pipe(Effect.map(rows => rows[0]))

    const file = (feedback: FiledFeedback) =>
      Effect.gen(function* () {
        if (destination === undefined) return yield* refuse('not_configured')

        // The filing path checks again before it writes, whatever reached it.
        if ('text' in feedback.payload) yield* refuseCredentials(feedback.payload.text)

        const id = createId()

        const inserted = yield* db
          .insert(kitmanFeedback)
          .values({
            id,
            submissionId: feedback.submissionId,
            kind: feedback.payload.kind,
            // SAFETY: a payload is plain JSON by its schema.
            payload: feedback.payload as never,
            senderWorkspaceId: feedback.workspaceId,
            senderType: feedback.sender.type,
            senderId: feedback.sender.id,
            senderRunId: feedback.sender.type === 'agent' ? (feedback.sender.runId ?? null) : null,
            status: 'received'
          })
          .onConflictDoNothing()
          .returning({ id: kitmanFeedback.id })

        if (inserted.length === 0) {
          const first = yield* existing(feedback.submissionId)

          return { id: first?.id ?? id }
        }

        const task = yield* tasks
          .create({
            workspaceId: destination.workspaceId,
            teamId: TeamId.make(destination.teamId),
            title: feedbackTaskTitle(feedback.payload.kind),
            description: feedbackPayloadText(feedback.payload),
            ...(feedback.payload.kind === 'bug' ? { outcome: 'bug' as const } : undefined),
            origin: { kind: 'manual' },
            actor: { type: 'system', id: 'kitman_feedback' },
            fromTriage: true
          })
          .pipe(Effect.tapError(() => db.delete(kitmanFeedback).where(eq(kitmanFeedback.id, id)).pipe(Effect.ignore)))

        yield* db.update(kitmanFeedback).set({ taskId: task.id }).where(eq(kitmanFeedback.id, id))

        return { id }
      }).pipe(Effect.mapError(toError))

    const deps: KitmanFeedbackDeps = {
      requireWorkspaceMember: access.requireWorkspaceMember,
      hosting,
      kitmanVersion: config.build?.version,
      tokenSecret: Redacted.value(config.betterAuthSecret),
      configured: destination !== undefined,
      evidence: (actor, input) => senderBugEvidence(actor, input).pipe(Effect.provideContext(context)),
      agentMaySendBug: workspaceId =>
        db
          .select({ agentFeedbackBugs: workspaceFeedbackSettings.agentFeedbackBugs })
          .from(workspaceFeedbackSettings)
          .where(eq(workspaceFeedbackSettings.workspaceId, workspaceId))
          .pipe(
            Effect.map(rows =>
              agentMaySendBug({ hosting, ...(rows[0] ? { agentFeedbackBugs: rows[0].agentFeedbackBugs } : undefined) })
            ),
            Effect.mapError(toError)
          ),
      file
    }

    return KitmanFeedbackService.of({
      preview: (actor, workspaceId, input) => previewFeedback(deps, actor, workspaceId, input),
      send: (actor, workspaceId, input) => sendFeedback(deps, actor, workspaceId, input),
      sendBug: (actor, workspaceId, input) => sendFeedbackBug(deps, actor, workspaceId, input)
    })
  })
)
