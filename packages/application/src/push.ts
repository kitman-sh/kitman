import {
  createId,
  decisionPushMessage,
  defaultPushEvents,
  firstSentence,
  questionChoices,
  renderNotification,
  type DecisionRef,
  type NotificationKind,
  type PushDevice,
  type PushDeviceChange,
  type PushDeviceInput,
  type PushEvent,
  type PushMessage
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { redactCredentials } from '@kitman/core/redaction'
import { currentDate, toDate } from '@kitman/core/time'
import {
  decisionPushOutbox,
  members,
  type notifications,
  proposalRevisions,
  proposals,
  pushOutbox,
  pushSubscriptions,
  questions,
  runs,
  tasks,
  teamMembers,
  teams,
  visions
} from '@kitman/db'
import { readableRun, readableTeam, readableVision } from '@kitman/db/team-reader'
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, ne, or, sql } from 'drizzle-orm'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpBody from 'effect/http/HttpBody'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import { KitmanDb, type KitmanDbValue } from './db'
import { heldTasks } from './held-tasks'
import { decisionFromRow } from './program-run/decision-questions'
import { encryptPush, vapidAuthorization, type VapidKeys } from './web-push'

/** Several pushes about one Run within this long become one. */
export const pushBatchWindowMs = 60_000

/** One device to push to. */
export type PushTarget = {
  readonly id: string
  readonly endpoint: string
  readonly p256dh: string
  readonly auth: string
}

/** `gone`: the push service no longer knows the subscription, so the device is removed. */
export type PushResult = 'sent' | 'gone' | 'failed'

export class PushSender extends Context.Service<
  PushSender,
  { readonly send: (target: PushTarget, message: PushMessage) => Effect.Effect<PushResult> }
>()('PushSender') {}

export type PushConfig = { readonly keys: VapidKeys; readonly subject: string }

/** One slow push service must not hold up the pushes after it. */
const pushRequestTimeout = '10 seconds'

/** Sends straight to each browser's push service with Kitman's VAPID keys. */
export const webPushSender = (config: PushConfig, http: HttpClient.HttpClient) =>
  PushSender.of({
    send: (target, message) =>
      Effect.gen(function* () {
        const body = yield* encryptPush({
          plaintext: new TextEncoder().encode(encodeJsonStringSync(message)),
          p256dh: target.p256dh,
          auth: target.auth
        })

        const authorization = yield* vapidAuthorization({
          endpoint: target.endpoint,
          keys: config.keys,
          subject: config.subject,
          now: yield* currentDate
        })

        const response = yield* http
          .execute(
            HttpClientRequest.post(target.endpoint, {
              headers: {
                Authorization: authorization,
                'Content-Encoding': 'aes128gcm',
                TTL: String(24 * 60 * 60),
                Urgency: 'high'
              },
              body: HttpBody.uint8Array(body, 'application/octet-stream')
            })
          )
          .pipe(Effect.timeout(pushRequestTimeout))

        if (response.status === 404 || response.status === 410) return 'gone' as const

        if (response.status < 300) return 'sent' as const

        yield* Effect.logWarning('push_refused', response.status)

        return 'failed' as const
      }).pipe(
        Effect.catchTag('InvalidPushKeys', error =>
          // The browser's keys can never be encrypted to, so the device is removed.
          Effect.as(Effect.logWarning('push_keys_invalid', error.reason), 'gone' as const)
        ),
        Effect.catch(error => Effect.as(Effect.logWarning('push_send_failed', String(error)), 'failed' as const))
      )
  })

/** A Notification waiting to be pushed. */
export type PendingPush = {
  readonly notificationId: string
  readonly recipientUserId: string
  readonly kind: NotificationKind
  readonly subjectKind: string
  readonly subjectId: string
  readonly createdAt: Date
}

/** What one push is about: a recipient's Notifications of one kind about one subject. */
export type PushGroup = {
  readonly recipientUserId: string
  readonly kind: NotificationKind
  readonly subjectKind: string
  readonly subjectId: string
  readonly notificationIds: readonly string[]
  /** Every Notification came within the minute after the group's last push, so this push only updates that one. */
  readonly quiet: boolean
}

export const pushGroupKey = (push: Omit<PushGroup, 'notificationIds' | 'quiet'>) =>
  [push.recipientUserId, push.kind, push.subjectKind, push.subjectId].join('\u0000')

/**
 * Which pending Notifications to push now and which to hold: one push per recipient, kind and subject, and none
 * sooner than a minute after the last one, so the ones in between go out together when the minute is up.
 */
export const planPushes = (input: {
  readonly pending: readonly PendingPush[]
  /** When each group was last pushed, by `pushGroupKey`. */
  readonly lastSent: ReadonlyMap<string, Date>
  readonly now: Date
}) => {
  const windowAfter = (key: string) => {
    const last = input.lastSent.get(key)

    return last === undefined ? undefined : toDate(last.getTime() + pushBatchWindowMs)
  }

  const groups = new Map<string, PushGroup>()

  for (const push of input.pending) {
    const key = pushGroupKey(push)
    const group = groups.get(key)
    const until = windowAfter(key)

    groups.set(key, {
      recipientUserId: push.recipientUserId,
      kind: push.kind,
      subjectKind: push.subjectKind,
      subjectId: push.subjectId,
      notificationIds: [...(group?.notificationIds ?? []), push.notificationId],
      quiet: (group?.quiet ?? true) && until !== undefined && push.createdAt < until
    })
  }

  const send: PushGroup[] = []
  const hold: { readonly group: PushGroup; readonly until: Date }[] = []

  for (const [key, group] of groups) {
    const until = windowAfter(key)

    if (until !== undefined && until > input.now) hold.push({ group, until })
    else send.push(group)
  }

  return { send, hold }
}

const shortened = (value: string, length: number) =>
  value.length <= length ? value : `${value.slice(0, length - 1).trimEnd()}…`

/** What fits in one aes128gcm record within the 4096-byte body push services take. */
export const maxPushMessageBytes = 4096 - 86 - 16 - 1

export const pushMessageBytes = (message: PushMessage) => new TextEncoder().encode(encodeJsonStringSync(message)).length

const firstLine = (value: string) => value.trim().split('\n')[0]?.trim() ?? ''

type GroupNotification = {
  readonly kind: NotificationKind
  readonly subjectKind: string
  readonly subjectId: string
  readonly cause: string
  readonly payload: (typeof notifications.$inferSelect)['payloadJson']
}

type OpenQuestion = {
  readonly id: string
  readonly prompt: string
  /** The answer Accept recommendation gives, and the words it is read as. */
  readonly recommended?: { readonly answer: string; readonly label: string }
}

/** The answer a push offers for a Question: none when only a person may answer it. */
export const pushedQuestion = (row: typeof questions.$inferSelect): OpenQuestion => {
  const { id, prompt, defaultValue } = row
  const asked = { id, prompt }

  if (row.contract === 'legacy')
    return defaultValue === null ? asked : { ...asked, recommended: { answer: defaultValue, label: defaultValue } }

  const decision = row.humanOnly ? undefined : decisionFromRow(row)

  if (decision === undefined) return asked

  const { recommended, suggestion } = questionChoices({
    decision,
    ...(row.answerSchemaJson === null ? undefined : { answerSchema: row.answerSchemaJson })
  })

  if (recommended !== undefined) return { ...asked, recommended }

  return suggestion === undefined ? asked : { ...asked, recommended: { answer: suggestion, label: suggestion } }
}

/**
 * One push for the group: for Questions, the Run's oldest open one and a count. Undefined once all are resolved. The
 * recommended answer goes whole only in `accept`, and only when it fits in one push.
 */
export const pushMessageOf = (input: {
  readonly notifications: readonly GroupNotification[]
  readonly questions: readonly OpenQuestion[]
}): PushMessage | undefined => {
  const latest = input.notifications.at(-1)

  if (latest === undefined) return undefined
  const { payload } = latest
  const who = payload.taskKey ?? payload.loopTitle ?? 'A Run'
  const tag = `${latest.subjectKind}:${latest.subjectId}`

  if (latest.kind === 'question_waiting') {
    const [question] = input.questions

    if (question === undefined) return undefined
    const count = input.questions.length
    const recommended = question.recommended === undefined ? undefined : shortened(question.recommended.label, 120)

    const message: PushMessage = {
      title: shortened(count === 1 ? `${who} needs your answer` : `${who} has ${count} Questions for you`, 120),
      body: [shortened(firstLine(question.prompt), 160), recommended === undefined ? '' : `Recommended: ${recommended}`]
        .filter(line => line !== '')
        .join('\n'),
      tag,
      url: `/runs/${encodeURIComponent(latest.subjectId)}?question=${encodeURIComponent(question.id)}`
    }

    if (question.recommended === undefined) return message

    const withAccept = {
      ...message,
      accept: { runId: latest.subjectId, questionId: question.id, value: question.recommended.answer }
    }

    // Too long to accept from the notification; the answer page still can.
    return pushMessageBytes(withAccept) <= maxPushMessageBytes ? withAccept : message
  }

  // SAFETY: the outbox only holds Notifications about the subjects their kinds are about.
  const rendered = renderNotification({
    kind: latest.kind,
    subject: { kind: latest.subjectKind as 'run', id: latest.subjectId },
    payload
  })

  return {
    title: shortened(rendered.title, 120),
    body: shortened(rendered.body, 200),
    tag,
    url: rendered.link
  }
}

/** Pushes are best effort: a failed send is logged and not retried. */
export class PushDispatcher extends Context.Service<
  PushDispatcher,
  { readonly dispatch: Effect.Effect<void, Error> }
>()('PushDispatcher') {}

const claimLimit = 200

/** Sent rows are kept only as long as batching reads them. */
const sentRetentionMs = 24 * 60 * 60_000

/** Deletes sent push outbox rows older than `sentRetentionMs` (24h); returns how many were deleted. */
export const pruneSentPushes = Effect.gen(function* () {
  const db = yield* KitmanDb
  const now = yield* currentDate

  const deleted = yield* db
    .delete(pushOutbox)
    .where(and(isNotNull(pushOutbox.sentAt), lt(pushOutbox.sentAt, toDate(now.getTime() - sentRetentionMs))))
    .returning({ notificationId: pushOutbox.notificationId })

  return deleted.length
})

type DecisionPushClaim = {
  readonly deviceId: string
  readonly workspaceId: string
  readonly recipientUserId: string
  readonly decisionRef: DecisionRef['ref']
  readonly decisionId: string
}

const isAdminRole = (role: string | undefined) => role === 'owner' || role === 'admin'

const memberRoleIn = (db: KitmanDbValue, workspaceId: string, userId: string) =>
  db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.organizationId, workspaceId), eq(members.userId, userId)))
    .limit(1)
    .pipe(Effect.map(([row]) => row?.role))

const proposalTeamIdIn = (db: KitmanDbValue, proposal: typeof proposals.$inferSelect) =>
  proposal.teamId !== null
    ? Effect.succeed(proposal.teamId)
    : db
        .select({ teamId: sql<string | null>`${proposalRevisions.payloadJson} -> 'task' ->> 'teamId'` })
        .from(proposalRevisions)
        .where(eq(proposalRevisions.proposalId, proposal.id))
        .orderBy(desc(proposalRevisions.revisionNumber))
        .limit(1)
        .pipe(Effect.map(([row]) => row?.teamId ?? null))

const aloneInProposalTeamIn = (db: KitmanDbValue, workspaceId: string, teamId: string | null, userId: string) =>
  db
    .select({ userId: members.userId })
    .from(members)
    .where(
      and(
        eq(members.organizationId, workspaceId),
        ne(members.userId, userId),
        teamId === null
          ? undefined
          : sql`NOT EXISTS (SELECT 1 FROM ${teams} WHERE ${teams.id} = ${teamId} AND ${teams.visibility} = 'private' AND NOT EXISTS (SELECT 1 FROM ${teamMembers} WHERE ${teamMembers.teamId} = ${teams.id} AND ${teamMembers.userId} = ${members.userId}))`
      )
    )
    .limit(1)
    .pipe(Effect.map(others => others.length === 0))

const resolveQuestionPush = (db: KitmanDbValue, claim: DecisionPushClaim) =>
  Effect.gen(function* () {
    const reader = { person: claim.recipientUserId }
    const role = yield* memberRoleIn(db, claim.workspaceId, claim.recipientUserId)

    if (role === undefined) return undefined
    const admin = isAdminRole(role)

    const [row] = yield* db
      .select({ question: questions, runTaskId: runs.taskId })
      .from(questions)
      .innerJoin(runs, eq(runs.id, questions.runId))
      .where(
        and(
          eq(questions.id, claim.decisionId),
          eq(questions.workspaceId, claim.workspaceId),
          eq(runs.workspaceId, claim.workspaceId),
          eq(questions.status, 'open'),
          or(isNotNull(questions.deferredName), isNotNull(questions.stepAttemptId), isNotNull(questions.overturnsJson)),
          or(isNull(questions.pmTurn), eq(questions.pmTurn, 'ended')),
          readableRun(reader),
          or(
            sql`${questions.responderPolicyJson}->'eligibleMemberIds' @> jsonb_build_array(${claim.recipientUserId}::text)`,
            admin ? sql`(${questions.responderPolicyJson}->>'allowWorkspaceAdmins')::boolean` : sql`false`
          )
        )
      )
      .limit(1)

    if (row === undefined) return undefined

    const taskId = row.question.taskId ?? row.runTaskId

    const [task] =
      taskId === null
        ? []
        : yield* db
            .select({ title: tasks.title })
            .from(tasks)
            .where(
              and(eq(tasks.id, taskId), eq(tasks.workspaceId, claim.workspaceId), readableTeam(tasks.teamId, reader))
            )
            .limit(1)

    const held = yield* heldTasks(db, [row.question.id], reader)
    const heldCount = held.get(row.question.id)?.heldCount ?? 0
    const title = task?.title ?? firstSentence(redactCredentials(row.question.prompt))

    return decisionPushMessage({
      ref: 'question',
      id: row.question.id,
      title,
      heldCount
    })
  })

const resolveProposalPush = (db: KitmanDbValue, claim: DecisionPushClaim) =>
  Effect.gen(function* () {
    const reader = { person: claim.recipientUserId }
    const role = yield* memberRoleIn(db, claim.workspaceId, claim.recipientUserId)

    if (role === undefined) return undefined
    const admin = isAdminRole(role)

    const [proposal] = yield* db
      .select()
      .from(proposals)
      .where(
        and(
          eq(proposals.id, claim.decisionId),
          eq(proposals.workspaceId, claim.workspaceId),
          inArray(proposals.status, ['proposed', 'in_review']),
          or(ne(proposals.targetType, 'mission'), readableVision(proposals.targetId, reader)),
          or(eq(proposals.targetType, 'mission'), isNull(proposals.teamId), readableTeam(proposals.teamId, reader))
        )
      )
      .limit(1)

    if (proposal === undefined) return undefined

    if (proposal.targetType === 'mission') {
      const [vision] =
        proposal.targetId === null
          ? []
          : yield* db
              .select({ ownerId: visions.ownerId })
              .from(visions)
              .where(and(eq(visions.id, proposal.targetId), eq(visions.workspaceId, claim.workspaceId)))
              .limit(1)

      if (!admin && vision?.ownerId !== claim.recipientUserId) return undefined
    } else if (proposal.approvalPolicyJson.mode === 'require_workspace_owner_or_admin') {
      if (!admin) return undefined
    } else {
      const authoredByRecipient =
        (proposal.proposedByActorType === 'human' && proposal.proposedByActorId === claim.recipientUserId) ||
        proposal.delegatedByUserId === claim.recipientUserId

      if (authoredByRecipient) {
        const soleCandidate =
          proposal.targetType === 'task' &&
          proposal.approvalPolicyJson.mode === 'require_other_team_member' &&
          proposal.proposedByActorType === 'delegated_agent' &&
          proposal.proposedByActorId.startsWith('run:') &&
          proposal.delegatedByUserId === claim.recipientUserId

        if (!soleCandidate) return undefined
        const teamId = yield* proposalTeamIdIn(db, proposal)

        if (!(yield* aloneInProposalTeamIn(db, proposal.workspaceId, teamId, claim.recipientUserId))) return undefined
      }
    }

    return decisionPushMessage({
      ref: 'proposal',
      id: proposal.id,
      title: redactCredentials(proposal.title),
      heldCount: 0
    })
  })

const resolveDecisionPush = (db: KitmanDbValue, claim: DecisionPushClaim) =>
  claim.decisionRef === 'question' ? resolveQuestionPush(db, claim) : resolveProposalPush(db, claim)

const deleteClaimedPush = (db: KitmanDbValue, claim: DecisionPushClaim) =>
  Effect.asVoid(
    db
      .delete(decisionPushOutbox)
      .where(
        and(
          eq(decisionPushOutbox.deviceId, claim.deviceId),
          eq(decisionPushOutbox.decisionRef, claim.decisionRef),
          eq(decisionPushOutbox.decisionId, claim.decisionId)
        )
      )
  )

export const dispatchPushes = Effect.gen(function* () {
  const db = yield* KitmanDb
  const sender = yield* PushSender
  const now = yield* currentDate

  const [anyDue] = yield* db
    .select({ deviceId: decisionPushOutbox.deviceId })
    .from(decisionPushOutbox)
    .where(and(isNull(decisionPushOutbox.sentAt), lte(decisionPushOutbox.dueAt, now)))
    .limit(1)

  if (anyDue === undefined) return

  const claimed = yield* db.transaction(tx =>
    Effect.gen(function* () {
      const due = yield* tx
        .select({
          deviceId: decisionPushOutbox.deviceId,
          workspaceId: decisionPushOutbox.workspaceId,
          recipientUserId: decisionPushOutbox.recipientUserId,
          decisionRef: decisionPushOutbox.decisionRef,
          decisionId: decisionPushOutbox.decisionId
        })
        .from(decisionPushOutbox)
        .where(and(isNull(decisionPushOutbox.sentAt), lte(decisionPushOutbox.dueAt, now)))
        .orderBy(asc(decisionPushOutbox.dueAt))
        .limit(claimLimit)
        .for('update', { skipLocked: true })

      for (const row of due)
        yield* tx
          .update(decisionPushOutbox)
          .set({ sentAt: now })
          .where(
            and(
              eq(decisionPushOutbox.deviceId, row.deviceId),
              eq(decisionPushOutbox.decisionRef, row.decisionRef),
              eq(decisionPushOutbox.decisionId, row.decisionId)
            )
          )

      return due
    })
  )

  yield* Effect.forEach(
    claimed,
    claim =>
      pushDecision(claim, now).pipe(
        Effect.catch(error => Effect.logWarning('decision_push_failed', claim.decisionId, error)),
        Effect.catchDefect(defect => Effect.logWarning('decision_push_failed', claim.decisionId, defect))
      ),
    { discard: true, concurrency: 4 }
  )

  function pushDecision(claim: DecisionPushClaim, at: Date) {
    return Effect.gen(function* () {
      const [device] = yield* db
        .select({
          id: pushSubscriptions.id,
          userId: pushSubscriptions.userId,
          endpoint: pushSubscriptions.endpoint,
          p256dh: pushSubscriptions.p256dh,
          auth: pushSubscriptions.auth,
          enabled: pushSubscriptions.enabled,
          decisions: pushSubscriptions.decisions
        })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.id, claim.deviceId))
        .limit(1)

      if (device === undefined || device.userId !== claim.recipientUserId || !device.enabled || !device.decisions) {
        yield* deleteClaimedPush(db, claim)

        return
      }

      const message = yield* resolveDecisionPush(db, claim)

      if (message === undefined) {
        yield* deleteClaimedPush(db, claim)

        return
      }

      const result = yield* sender.send(device, message)

      switch (result) {
        case 'gone':
          yield* db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.id))
          break
        case 'sent':
          yield* db.update(pushSubscriptions).set({ lastPushedAt: at }).where(eq(pushSubscriptions.id, device.id))
          break
        case 'failed':
          break
      }
    })
  }
})

export const PushDispatcherLive = Layer.effect(
  PushDispatcher,
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const sender = yield* PushSender

    return {
      dispatch: dispatchPushes.pipe(Effect.provideService(KitmanDb, db), Effect.provideService(PushSender, sender))
    }
  })
)

/** Kitman's VAPID keys and contact, from the environment; none when this Kitman sends no pushes. */
export const pushConfig = Effect.gen(function* () {
  const publicKey = yield* Config.option(Config.String('KITMAN_PUSH_VAPID_PUBLIC_KEY'))
  const privateKey = yield* Config.option(Config.Redacted('KITMAN_PUSH_VAPID_PRIVATE_KEY'))
  const subject = yield* Config.String('KITMAN_PUSH_SUBJECT').pipe(Config.withDefault('mailto:push@kitman.invalid'))

  if (Option.isNone(publicKey) || Option.isNone(privateKey)) return Option.none<PushConfig>()

  return Option.some<PushConfig>({
    keys: { publicKey: publicKey.value.trim(), privateKey: Redacted.value(privateKey.value).trim() },
    subject: subject.trim()
  })
})

/** Dispatches with Kitman's VAPID keys, or does nothing without them. */
export const PushDispatcherFromConfig = Layer.unwrap(
  Effect.map(pushConfig, config =>
    Option.match(config, {
      onNone: () => Layer.succeed(PushDispatcher)({ dispatch: Effect.void }),
      onSome: keys =>
        PushDispatcherLive.pipe(
          Layer.provide(
            Layer.effect(PushSender)(HttpClient.HttpClient.use(http => Effect.succeed(webPushSender(keys, http))))
          )
        )
    })
  )
)

const endpointHash = (endpoint: string) => digestSha256(endpoint, 'hex')

type DeviceRow = typeof pushSubscriptions.$inferSelect

const deviceOf = (row: DeviceRow): PushDevice => ({
  id: row.id,
  label: row.label,
  enabled: row.enabled,
  decisions: row.decisions,
  events: row.events,
  endpointHash: endpointHash(row.endpoint),
  createdAt: row.createdAt.toISOString(),
  ...(row.lastPushedAt === null ? undefined : { lastPushedAt: row.lastPushedAt.toISOString() })
})

const uniqueEvents = (events: readonly PushEvent[]) => [...new Set(events)]

/** A person's devices: the browsers they turned push notifications on in. */
export const pushDevices = {
  list: (userId: string) =>
    KitmanDb.use(db =>
      db
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, userId))
        .orderBy(asc(pushSubscriptions.createdAt))
    ).pipe(Effect.map(rows => rows.map(deviceOf))),

  /** Turns push on in a browser, or takes over a subscription it held for someone else before. */
  register: (userId: string, input: PushDeviceInput) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb
      const now = yield* currentDate
      const events = input.events === undefined ? undefined : uniqueEvents(input.events)

      const [row] = yield* db
        .insert(pushSubscriptions)
        .values({
          id: createId(),
          userId,
          endpoint: input.endpoint,
          p256dh: input.keys.p256dh,
          auth: input.keys.auth,
          label: input.label ?? 'A browser',
          decisions: input.decisions ?? true,
          events: events ?? [...defaultPushEvents],
          createdAt: now,
          updatedAt: now
        })
        .onConflictDoUpdate({
          target: pushSubscriptions.endpoint,
          set: {
            userId,
            p256dh: input.keys.p256dh,
            auth: input.keys.auth,
            enabled: true,
            ...(input.label === undefined ? undefined : { label: input.label }),
            ...(input.decisions === undefined ? undefined : { decisions: input.decisions }),
            ...(events === undefined ? undefined : { events }),
            updatedAt: now
          }
        })
        .returning()

      // SAFETY: an insert or update returning one row returns it.
      return deviceOf(row as DeviceRow)
    }),

  /** Undefined when the person has no such device. */
  change: (userId: string, id: string, change: PushDeviceChange) =>
    Effect.gen(function* () {
      const db = yield* KitmanDb

      const [row] = yield* db
        .update(pushSubscriptions)
        .set({
          ...(change.enabled === undefined ? undefined : { enabled: change.enabled }),
          ...(change.decisions === undefined ? undefined : { decisions: change.decisions }),
          ...(change.events === undefined ? undefined : { events: uniqueEvents(change.events) }),
          updatedAt: yield* currentDate
        })
        .where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.userId, userId)))
        .returning()

      return row === undefined ? undefined : deviceOf(row)
    }),

  remove: (userId: string, id: string) =>
    KitmanDb.use(db =>
      db
        .delete(pushSubscriptions)
        .where(and(eq(pushSubscriptions.id, id), eq(pushSubscriptions.userId, userId)))
        .returning({ id: pushSubscriptions.id })
    ).pipe(Effect.map(rows => rows.length > 0))
}
