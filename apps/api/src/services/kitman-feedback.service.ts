import { KitmanDb } from '@kitman/application'
import { BugEvidenceRefused, type BugEvidence, type BugFailure } from '@kitman/core/bug-evidence'
import { hmacSha256, timingSafeEqualText, digestSha256 } from '@kitman/core/crypto'
import {
  type AgentBugPayload,
  type FeedbackBugSend,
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
  canonicalFailure,
  feedbackStatus,
  feedbackPayloadText,
  feedbackTaskTitle,
  FeedbackRefused,
  PersonFeedbackPayload,
  personFeedbackPayload,
  refuseCredentials
} from '@kitman/core/kitman-feedback'
import { decodeJsonStringOption } from '@kitman/core/json'
import {
  agentMaySendBug,
  createId,
  DefaultKitmanHosting,
  type KitmanHosting,
  type TaskStateCategory
} from '@kitman/core'
import {
  feedbackFingerprints,
  kitmanFeedback,
  tasks as taskRows,
  taskThreadEntries,
  teamMembers,
  teams,
  workspaceFeedbackSettings
} from '@kitman/db'
import { versionContains } from '@kitman/core/release'
import { isUtcCursorInstant, utcCursorInstantOf } from '@kitman/db/cursor-instant'
import { readableTeam } from '@kitman/db/team-reader'
import { TaskCommands } from '@kitman/tasks/application'
import { TaskId, TeamId } from '@kitman/tasks/domain'
import { and, desc, eq, isNotNull, or, sql, type SQL } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { BadRequestError, ForbiddenError, NotFoundError, OperationalHttpError } from '../http-error'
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
      case 'not_feedback_task':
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
  readonly resolve: (
    actor: ActorContext,
    taskId: string,
    input: FeedbackResolve
  ) => Effect.Effect<FeedbackResolution, Error>
}

export class KitmanFeedbackService extends Context.Service<KitmanFeedbackService, KitmanFeedbackServiceValue>()(
  'KitmanFeedbackService'
) {}

type Transaction = Parameters<Parameters<KitmanDb['Service']['transaction']>[0]>[0]

type Destination = NonNullable<AppConfig['Service']['feedback']>

type PublishedResolution = { readonly resolution: string | null; readonly fixReleaseTag: string | null }

const feedbackActor = { type: 'system', id: 'kitman_feedback' } as const

/** Taken without the Kitman version, so one failure folds across versions. */
const fingerprintOf = (failure: NonNullable<ReturnType<typeof canonicalFailure>>) =>
  digestSha256(`kitman-feedback-fingerprint.v1:${failure.errorClass}:${failure.stepKind}:${failure.harnessKind}`, 'hex')

const FiledEvidence = Schema.Struct({
  evidence: Schema.Struct({ failures: Schema.Array(Schema.Struct({ runId: Schema.String })) })
})

/** A folded bug's evidence on its Task: only Runs not already there, and never its sender's text. */
const foldedBugNote = (payload: FeedbackPayload, failures: readonly BugFailure[], workspacesHit: number) =>
  [
    `Another Kitman Feedback bug folded into this Task. Workspaces hit: ${workspacesHit}.`,
    ...(failures.length === 0
      ? []
      : [JSON.stringify({ kitmanVersion: payload.kitmanVersion, hosting: payload.hosting, failures }, null, 2)])
  ].join('\n\n')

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
          .select({ workspaces: sql<number>`count(distinct ${kitmanFeedback.senderWorkspaceId})::int` })
          .from(kitmanFeedback)
          .where(eq(kitmanFeedback.taskId, taskId))

        const workspacesHit = hit?.workspaces ?? 1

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
          content: foldedBugNote(feedback.payload, newFailures, workspacesHit),
          metadataJson: { kitmanFeedbackId: feedbackId, workspacesHit },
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

    const file = (feedback: FiledFeedback) =>
      Effect.gen(function* () {
        const to = destination

        if (to === undefined) return yield* refuse('not_configured')

        // The filing path checks again before it writes, whatever reached it.
        if ('text' in feedback.payload) yield* refuseCredentials(feedback.payload.text)

        const failure = canonicalFailure(feedback.payload)
        const fingerprint = failure === undefined ? undefined : fingerprintOf(failure)

        return yield* db.transaction(tx =>
          Effect.gen(function* () {
            const id = createId()

            const inserted = yield* tx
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
              const [first] = yield* tx
                .select({ id: kitmanFeedback.id })
                .from(kitmanFeedback)
                .where(eq(kitmanFeedback.submissionId, feedback.submissionId))

              return { id: first?.id ?? id }
            }

            if (fingerprint === undefined) yield* fileAs(tx, to, feedback, id)
            else yield* fileByFingerprint(tx, to, feedback, id, fingerprint)

            return { id }
          })
        )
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
      readonly createdAt: Date
      readonly stateCategory: TaskStateCategory | null
    }

    const sent = (row: SentRow): SentFeedback => ({
      id: row.id,
      kind: row.kind,
      // SAFETY: only a validated payload is ever filed.
      ...(row.ownPayload === null ? undefined : { payload: row.ownPayload as NonNullable<SentFeedback['payload']> }),
      status: row.stateCategory === null ? 'received' : feedbackStatus(row.stateCategory, row.resolution !== null),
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

        const rows = yield* sentQuery(
          actor,
          and(
            eq(kitmanFeedback.senderWorkspaceId, workspaceId),
            after === undefined
              ? undefined
              : sql`(${kitmanFeedback.createdAt}, ${kitmanFeedback.id}) < (${after.createdAt}::timestamptz, ${after.id})`
          )
        ).limit(limit + 1)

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

        const [item] = yield* sentQuery(
          actor,
          and(eq(kitmanFeedback.senderWorkspaceId, workspaceId), eq(kitmanFeedback.id, feedbackId))
        )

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

        if (updated.length > 0) return { taskId, feedback: updated.length }

        if (!(yield* triageTeamInDestination(destination.teamId, destination.workspaceId)))
          return yield* refuse('not_configured')

        if (!(yield* isTriager(person, destination.teamId))) return yield* refuse('not_triager')

        return yield* refuse('not_feedback_task')
      }).pipe(Effect.mapError(error => asHttp(toError(error))))

    return KitmanFeedbackService.of({
      list,
      get,
      resolve,
      preview: (actor, workspaceId, input) => previewFeedback(deps, actor, workspaceId, input),
      send: (actor, workspaceId, input) => sendFeedback(deps, actor, workspaceId, input),
      sendBug: (actor, workspaceId, input) => sendFeedbackBug(deps, actor, workspaceId, input)
    })
  })
)
