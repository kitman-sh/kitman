import {
  createId,
  defaultPushEvents,
  pushEventOf,
  questionChoices,
  renderNotification,
  type NotificationKind,
  type PushDevice,
  type PushDeviceChange,
  type PushDeviceInput,
  type PushEvent,
  type PushMessage
} from '@kitman/core'
import { digestSha256 } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate } from '@kitman/core/time'
import { notifications, pushOutbox, pushSubscriptions, questions } from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, max, sql } from 'drizzle-orm'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpBody from 'effect/http/HttpBody'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import { KitmanDb } from './db'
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

export const dispatchPushes = Effect.gen(function* () {
  const db = yield* KitmanDb
  const sender = yield* PushSender
  const now = yield* currentDate

  const [anyDue] = yield* db
    .select({ notificationId: pushOutbox.notificationId })
    .from(pushOutbox)
    .where(and(isNull(pushOutbox.sentAt), lte(pushOutbox.dueAt, now)))
    .limit(1)

  if (anyDue === undefined) return

  const toSend = yield* db.transaction(tx =>
    Effect.gen(function* () {
      const due = yield* tx
        .select({
          notificationId: pushOutbox.notificationId,
          recipientUserId: pushOutbox.recipientUserId,
          kind: pushOutbox.kind,
          subjectKind: pushOutbox.subjectKind,
          subjectId: pushOutbox.subjectId,
          createdAt: pushOutbox.createdAt,
          resolved: isNotNull(notifications.resolvedAt)
        })
        .from(pushOutbox)
        .innerJoin(notifications, eq(notifications.id, pushOutbox.notificationId))
        .where(and(isNull(pushOutbox.sentAt), lte(pushOutbox.dueAt, now)))
        .orderBy(asc(pushOutbox.dueAt))
        .limit(claimLimit)
        .for('update', { of: pushOutbox, skipLocked: true })

      // Resolved before their push went out: nothing to say, and no reason to hold the Run's next push.
      const resolved = due.filter(push => push.resolved).map(push => push.notificationId)

      if (resolved.length > 0) yield* tx.delete(pushOutbox).where(inArray(pushOutbox.notificationId, resolved))
      const pending = due.filter(push => !push.resolved)

      if (pending.length === 0) return []

      const sent = yield* tx
        .select({
          recipientUserId: pushOutbox.recipientUserId,
          kind: pushOutbox.kind,
          subjectKind: pushOutbox.subjectKind,
          subjectId: pushOutbox.subjectId,
          at: max(pushOutbox.sentAt)
        })
        .from(pushOutbox)
        .where(
          and(
            inArray(pushOutbox.recipientUserId, [...new Set(pending.map(push => push.recipientUserId))]),
            inArray(pushOutbox.subjectId, [...new Set(pending.map(push => push.subjectId))]),
            isNotNull(pushOutbox.sentAt)
          )
        )
        .groupBy(pushOutbox.recipientUserId, pushOutbox.kind, pushOutbox.subjectKind, pushOutbox.subjectId)

      const plan = planPushes({
        pending,
        lastSent: new Map(sent.flatMap(row => (row.at === null ? [] : [[pushGroupKey(row), row.at] as const]))),
        now
      })

      for (const { group, until } of plan.hold)
        yield* tx
          .update(pushOutbox)
          .set({ dueAt: until })
          .where(inArray(pushOutbox.notificationId, [...group.notificationIds]))

      const claimed = plan.send.flatMap(group => group.notificationIds)

      if (claimed.length > 0)
        yield* tx.update(pushOutbox).set({ sentAt: now }).where(inArray(pushOutbox.notificationId, claimed))

      return plan.send
    })
  )

  yield* Effect.forEach(
    toSend,
    group =>
      // One group's failure must not lose the others, which are already marked sent.
      pushGroup(group, now).pipe(
        Effect.catch(error => Effect.logWarning('push_group_failed', group.subjectId, error)),
        Effect.catchDefect(defect => Effect.logWarning('push_group_failed', group.subjectId, defect))
      ),
    { discard: true, concurrency: 4 }
  )

  function pushGroup(group: PushGroup, at: Date) {
    return Effect.gen(function* () {
      const event = pushEventOf(group.kind)

      if (event === undefined) return

      const devices = yield* db
        .select({
          id: pushSubscriptions.id,
          endpoint: pushSubscriptions.endpoint,
          p256dh: pushSubscriptions.p256dh,
          auth: pushSubscriptions.auth
        })
        .from(pushSubscriptions)
        .where(
          and(
            eq(pushSubscriptions.userId, group.recipientUserId),
            eq(pushSubscriptions.enabled, true),
            sql`${event} = ANY(${pushSubscriptions.events})`
          )
        )

      if (devices.length === 0) return

      const open = yield* db
        .select({
          kind: notifications.kind,
          subjectKind: notifications.subjectKind,
          subjectId: notifications.subjectId,
          cause: notifications.cause,
          payload: notifications.payloadJson
        })
        .from(notifications)
        .where(and(inArray(notifications.id, [...group.notificationIds]), isNull(notifications.resolvedAt)))
        .orderBy(asc(notifications.createdAt))

      const asked =
        group.kind === 'question_waiting' && open.length > 0
          ? yield* db
              .select()
              .from(questions)
              .where(and(eq(questions.runId, group.subjectId), eq(questions.status, 'open')))
              .orderBy(asc(questions.createdAt))
          : []

      const summary = pushMessageOf({ notifications: open, questions: asked.map(pushedQuestion) })

      if (summary === undefined) return
      const message: PushMessage = group.quiet ? { ...summary, quiet: true } : summary

      yield* Effect.forEach(
        devices,
        device =>
          Effect.flatMap(sender.send(device, message), result => {
            switch (result) {
              case 'gone':
                return Effect.asVoid(db.delete(pushSubscriptions).where(eq(pushSubscriptions.id, device.id)))
              case 'sent':
                return Effect.asVoid(
                  db.update(pushSubscriptions).set({ lastPushedAt: at }).where(eq(pushSubscriptions.id, device.id))
                )
              case 'failed':
                return Effect.void
            }
          }),
        { discard: true, concurrency: 4 }
      )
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
