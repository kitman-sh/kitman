import {
  FeedbackIntakeReceipt,
  FeedbackIntakeStatus,
  feedbackIntakeOf,
  type FeedbackIntake
} from '@kitman/core/kitman-feedback-intake'
import { AgentBugPayload, PersonFeedbackPayload } from '@kitman/core/kitman-feedback'
import { randomBase64Url } from '@kitman/core/crypto'
import { encodeJsonStringSync } from '@kitman/core/json'
import { currentDate, toDate } from '@kitman/core/time'
import { feedbackBlockers, feedbackDrafts, feedbackSenderKeys, kitmanFeedback } from '@kitman/db'
import { and, asc, eq, inArray, isNotNull, isNull, lte, notInArray, or, sql } from 'drizzle-orm'
import * as Cause from 'effect/Cause'
import * as Config from 'effect/Config'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as HttpBody from 'effect/http/HttpBody'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Schema from 'effect/Schema'
import { Notifications } from '@kitman/tasks/application'
import { KitmanDb } from './db'
import { openUndeliverableFeedbackQuestionsIn } from './undeliverable-feedback-questions'

/** Kitman's cloud API, where a control plane without Kitman's Workspace forwards its Feedback unless told otherwise. */
export const DefaultFeedbackIntakeUrl = 'https://api.kitman.sh'

const isHttpUrl = (value: string) => {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol)
  } catch {
    return false
  }
}

/** KITMAN_FEEDBACK_INTAKE_URL: the API the public intake is on; none turns forwarding off. */
export const feedbackIntakeUrlConfig = Config.String('KITMAN_FEEDBACK_INTAKE_URL').pipe(
  Config.withDefault(DefaultFeedbackIntakeUrl),
  Config.mapEffect(raw => {
    const value = raw.trim()

    if (value === 'none') return Effect.succeedNone

    return isHttpUrl(value)
      ? Effect.succeedSome(value.replace(/\/+$/, ''))
      : Effect.fail(
          new Config.ConfigError(
            new ConfigProvider.SourceError({
              message: 'KITMAN_FEEDBACK_INTAKE_URL must be an http or https URL, or none'
            })
          )
        )
  })
)

export type FeedbackIntakeAnswer = Data.TaggedEnum<{
  Accepted: { readonly receipt: FeedbackIntakeReceipt }
  /** The intake refused it for good; its sender sees the reason. */
  Rejected: { readonly reason: string }
  /** Worth sending again later. */
  Unavailable: { readonly reason: string }
}>

export const FeedbackIntakeAnswer = Data.taggedEnum<FeedbackIntakeAnswer>()

export interface FeedbackIntakeClientValue {
  readonly submit: (body: FeedbackIntake) => Effect.Effect<FeedbackIntakeAnswer>
  /** None when the intake could not answer. With `after`, the intake answers once the status version differs from it. */
  readonly status: (
    receiptId: string,
    statusToken: string,
    after?: string
  ) => Effect.Effect<Option.Option<FeedbackIntakeStatus>>
}

export class FeedbackIntakeClient extends Context.Service<FeedbackIntakeClient, FeedbackIntakeClientValue>()(
  'FeedbackIntakeClient'
) {}

const intakeRequestTimeout = Duration.seconds(30)

const ErrorBody = Schema.Struct({
  error: Schema.Struct({ code: Schema.optionalKey(Schema.String), message: Schema.String })
})

/** 503 codes that mean no intake accepts Feedback here, so sending it again will not help. */
const noIntakeErrorCodes = new Set(['feedback_not_configured', 'feedback_forwarding_off'])

const isRetryable = (status: number) => status === 408 || status === 429 || status >= 500

export const httpFeedbackIntakeClient = (baseUrl: string, http: HttpClient.HttpClient) =>
  FeedbackIntakeClient.of({
    submit: body =>
      Effect.gen(function* () {
        const response = yield* http
          .execute(
            HttpClientRequest.post(`${baseUrl}/v1/feedback/intake`, {
              body: HttpBody.text(encodeJsonStringSync(body), 'application/json')
            })
          )
          .pipe(Effect.timeout(intakeRequestTimeout))

        const json = yield* response.json.pipe(Effect.orElseSucceed(() => undefined))

        if (response.status < 300 && Schema.is(FeedbackIntakeReceipt)(json))
          return FeedbackIntakeAnswer.Accepted({
            receipt: { receiptId: json.receiptId, statusToken: json.statusToken }
          })

        const error = Schema.is(ErrorBody)(json) ? json.error : undefined
        const reason = error?.message ?? `The intake answered ${response.status}`
        const noIntake = response.status === 503 && error?.code !== undefined && noIntakeErrorCodes.has(error.code)

        return noIntake
          ? FeedbackIntakeAnswer.Rejected({ reason })
          : isRetryable(response.status) || response.status < 300
            ? FeedbackIntakeAnswer.Unavailable({ reason })
            : FeedbackIntakeAnswer.Rejected({ reason })
      }).pipe(
        Effect.orElseSucceed(() => FeedbackIntakeAnswer.Unavailable({ reason: 'The intake could not be reached' }))
      ),
    status: (receiptId, statusToken, after) =>
      Effect.gen(function* () {
        const response = yield* http
          .execute(
            HttpClientRequest.get(`${baseUrl}/v1/feedback/intake/${encodeURIComponent(receiptId)}`, {
              headers: { Authorization: `Bearer ${statusToken}` },
              ...(after === undefined ? undefined : { urlParams: { after } })
            })
          )
          .pipe(Effect.timeout(intakeRequestTimeout))

        const json = yield* response.json

        return response.status === 200 && Schema.is(FeedbackIntakeStatus)(json) ? Option.some(json) : Option.none()
      }).pipe(Effect.orElseSucceed(() => Option.none<FeedbackIntakeStatus>()))
  })

/** The key this control plane reports as a Workspace's sender: made once at random and kept. */
export const feedbackSenderKey = (workspaceId: string) =>
  KitmanDb.use(db =>
    Effect.gen(function* () {
      yield* db
        .insert(feedbackSenderKeys)
        .values({ workspaceId, senderKey: randomBase64Url(32) })
        .onConflictDoNothing()

      const [row] = yield* db
        .select({ senderKey: feedbackSenderKeys.senderKey })
        .from(feedbackSenderKeys)
        .where(eq(feedbackSenderKeys.workspaceId, workspaceId))

      if (row === undefined) return yield* Effect.die(new Error('The Feedback sender key was not kept'))

      return row.senderKey
    })
  )

const firstRetryMs = 30_000

const lastRetryMs = 60 * 60_000

/** The wait before the next attempt after `attempts` failed ones. */
export const forwardBackoffMs = (attempts: number) =>
  Math.min(firstRetryMs * 2 ** Math.max(attempts - 1, 0), lastRetryMs)

export const feedbackForwardBatch = 20

const isPayload = Schema.is(Schema.Union([PersonFeedbackPayload, AgentBugPayload]))

const feedbackForwardLeaseMs = 60_000

/** Forwards each stored Feedback that is due, exactly as it was stored, until the intake accepts or rejects it. */
export const forwardPendingFeedback = Effect.gen(function* () {
  const db = yield* KitmanDb
  const intake = yield* FeedbackIntakeClient
  const now = yield* currentDate
  const leaseUntil = toDate(now.getTime() + feedbackForwardLeaseMs)

  const due = yield* db.transaction(tx =>
    Effect.gen(function* () {
      const claimed = yield* tx
        .select({
          id: kitmanFeedback.id,
          submissionId: kitmanFeedback.submissionId,
          payload: kitmanFeedback.payload,
          senderWorkspaceId: kitmanFeedback.senderWorkspaceId,
          senderType: kitmanFeedback.senderType,
          forwardAttempts: kitmanFeedback.forwardAttempts
        })
        .from(kitmanFeedback)
        .where(
          and(
            eq(kitmanFeedback.forwardState, 'pending'),
            or(isNull(kitmanFeedback.forwardAfter), lte(kitmanFeedback.forwardAfter, now))
          )
        )
        .orderBy(asc(kitmanFeedback.createdAt))
        .limit(feedbackForwardBatch)
        .for('update', { skipLocked: true })

      if (claimed.length > 0)
        yield* tx
          .update(kitmanFeedback)
          .set({ forwardAfter: leaseUntil })
          .where(
            inArray(
              kitmanFeedback.id,
              claimed.map(row => row.id)
            )
          )

      return claimed
    })
  )

  for (const row of due) {
    if (!isPayload(row.payload) || row.senderWorkspaceId === null) {
      yield* db
        .update(kitmanFeedback)
        .set({ forwardState: 'failed', forwardError: 'This Feedback could not be read to forward it' })
        .where(and(eq(kitmanFeedback.id, row.id), eq(kitmanFeedback.forwardState, 'pending')))
      continue
    }

    const payload = row.payload

    // One row that cannot be sent backs off instead of stopping the rows after it.
    const answer = yield* feedbackSenderKey(row.senderWorkspaceId).pipe(
      Effect.flatMap(senderKey =>
        intake.submit(feedbackIntakeOf({ submissionId: row.submissionId, senderKey }, payload, row.senderType))
      ),
      Effect.orElseSucceed(() =>
        FeedbackIntakeAnswer.Unavailable({ reason: 'This Feedback could not be prepared to forward' })
      )
    )

    const set = FeedbackIntakeAnswer.$match(answer, {
      Accepted: ({ receipt }) => ({
        forwardState: 'forwarded' as const,
        forwardError: null,
        intakeReceiptId: receipt.receiptId,
        intakeStatusToken: receipt.statusToken
      }),
      Rejected: ({ reason }) => ({ forwardState: 'failed' as const, forwardError: reason }),
      Unavailable: ({ reason }) => ({
        forwardAttempts: sql`${kitmanFeedback.forwardAttempts} + 1`,
        forwardAfter: toDate(now.getTime() + forwardBackoffMs(row.forwardAttempts + 1)),
        forwardError: reason
      })
    })

    if (Predicate.isTagged(answer, 'Rejected'))
      yield* db.transaction(tx =>
        Effect.gen(function* () {
          const updated = yield* tx
            .update(kitmanFeedback)
            .set(set)
            .where(and(eq(kitmanFeedback.id, row.id), eq(kitmanFeedback.forwardState, 'pending')))
            .returning({ id: kitmanFeedback.id })

          if (updated.length > 0) yield* openUndeliverableFeedbackQuestionsIn(tx, row.id, answer.reason)
        })
      )
    else
      yield* db
        .update(kitmanFeedback)
        .set(set)
        .where(and(eq(kitmanFeedback.id, row.id), eq(kitmanFeedback.forwardState, 'pending')))
  }

  return due.length
})

/** Statuses the intake no longer changes, so a forwarded Feedback in one is not read again. */
export const settledFeedbackStatuses = ['resolved', 'declined']

const refreshConcurrency = 4

/** Reads from the intake the status of each forwarded Feedback not yet settled, of `ids` when given. */
export const refreshForwardedFeedback = (ids?: readonly string[]) =>
  Effect.gen(function* () {
    if (ids !== undefined && ids.length === 0) return 0

    const db = yield* KitmanDb
    const intake = yield* FeedbackIntakeClient

    const open = yield* db
      .select({
        id: kitmanFeedback.id,
        receiptId: kitmanFeedback.intakeReceiptId,
        statusToken: kitmanFeedback.intakeStatusToken
      })
      .from(kitmanFeedback)
      .where(
        and(
          eq(kitmanFeedback.forwardState, 'forwarded'),
          or(isNull(kitmanFeedback.intakeStatus), notInArray(kitmanFeedback.intakeStatus, settledFeedbackStatuses)),
          ids === undefined ? undefined : inArray(kitmanFeedback.id, [...ids])
        )
      )

    yield* Effect.forEach(
      open,
      row =>
        Effect.gen(function* () {
          if (row.receiptId === null || row.statusToken === null) return

          const answer = yield* intake.status(row.receiptId, row.statusToken)

          if (Option.isNone(answer)) return

          yield* db
            .update(kitmanFeedback)
            .set({
              intakeStatus: answer.value.status,
              intakeStatusVersion: answer.value.statusVersion,
              resolution: answer.value.resolution ?? null,
              fixReleaseTag: answer.value.fixReleaseTag ?? null
            })
            .where(
              and(
                eq(kitmanFeedback.id, row.id),
                or(
                  isNull(kitmanFeedback.intakeStatusVersion),
                  lte(kitmanFeedback.intakeStatusVersion, answer.value.statusVersion)
                )
              )
            )
        }),
      { concurrency: refreshConcurrency, discard: true }
    )

    return open.length
  })

const firstWatchRetryMs = 1_000

const lastWatchRetryMs = 5 * 60_000

/** The wait before asking the intake again after `failures` failed status requests in a row. */
export const watchBackoffMs = (failures: number) =>
  Math.min(firstWatchRetryMs * 2 ** Math.max(failures - 1, 0), lastWatchRetryMs)

/** How soon a receipt that gained a blocker starts being watched. */
export const receiptWatchDiscoveryMs = 5_000

/**
 * A forwarded Feedback an open blocker waits on, directly or through the idea draft it was sent as. Settled ones too: a
 * resolved Feedback's fix tag can still change.
 */
const watchedReceipt = and(
  eq(kitmanFeedback.forwardState, 'forwarded'),
  isNotNull(kitmanFeedback.intakeReceiptId),
  isNotNull(kitmanFeedback.intakeStatusToken),
  sql`EXISTS (SELECT 1 FROM ${feedbackBlockers} LEFT JOIN ${feedbackDrafts} ON ${feedbackDrafts.id} = ${feedbackBlockers.draftId} WHERE ${feedbackBlockers.fixedAt} IS NULL AND coalesce(${feedbackBlockers.feedbackId}, ${feedbackDrafts.sentFeedbackId}) = ${kitmanFeedback.id})`
)

const watchedReceipts = (id?: string) =>
  KitmanDb.use(db =>
    db
      .select({
        id: kitmanFeedback.id,
        receiptId: kitmanFeedback.intakeReceiptId,
        statusToken: kitmanFeedback.intakeStatusToken,
        statusVersion: kitmanFeedback.intakeStatusVersion
      })
      .from(kitmanFeedback)
      .where(and(watchedReceipt, id === undefined ? undefined : eq(kitmanFeedback.id, id)))
  )

/** Runs `effect` until it succeeds, waiting its backoff after each failure. */
const untilDone = <E>(effect: Effect.Effect<void, E>, failed: string) =>
  Effect.gen(function* () {
    let failures = 0

    while (true) {
      const done = yield* effect.pipe(
        Effect.as(true),
        Effect.catchCause(cause => Effect.as(Effect.logWarning(failed, Cause.pretty(cause)), false))
      )

      if (done) return

      failures++
      yield* Effect.sleep(watchBackoffMs(failures))
    }
  })

/**
 * Holds one status request open at a time for the receipt, each after the last status version seen, and calls
 * `changed` once the receipt's new status is stored; a failed request, or a failed `changed`, is retried with backoff.
 * Ends, calling `changed` once more for a status another reader stored, once no open blocker waits on the receipt.
 */
const followReceipt = <E>(feedbackId: string, changed: (feedbackId: string) => Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    const db = yield* KitmanDb
    const intake = yield* FeedbackIntakeClient
    const reconcile = untilDone(changed(feedbackId), 'feedback_fix_reconcile_failed')
    let failures = 0

    while (true) {
      const [row] = yield* watchedReceipts(feedbackId)

      if (row === undefined || row.receiptId === null || row.statusToken === null) return yield* reconcile

      const answer = yield* intake.status(row.receiptId, row.statusToken, row.statusVersion ?? undefined)

      if (Option.isNone(answer)) {
        failures++
        yield* Effect.sleep(watchBackoffMs(failures))
        continue
      }

      failures = 0

      if (answer.value.statusVersion === row.statusVersion) continue

      yield* db
        .update(kitmanFeedback)
        .set({
          intakeStatus: answer.value.status,
          intakeStatusVersion: answer.value.statusVersion,
          resolution: answer.value.resolution ?? null,
          fixReleaseTag: answer.value.fixReleaseTag ?? null
        })
        .where(eq(kitmanFeedback.id, feedbackId))

      yield* reconcile
    }
  })

/** Watches every receipt an open blocker waits on, each by `followReceipt`, picking up newly blocked ones as they come. */
export const watchFeedbackReceipts = <E>(changed: (feedbackId: string) => Effect.Effect<void, E>) =>
  Effect.gen(function* () {
    const watching = new Set<string>()

    const discover = Effect.gen(function* () {
      for (const row of yield* watchedReceipts()) {
        if (watching.has(row.id)) continue

        watching.add(row.id)

        yield* Effect.forkChild(
          followReceipt(row.id, changed).pipe(
            Effect.catchCause(cause => Effect.logWarning('feedback_receipt_watch_failed', Cause.pretty(cause))),
            Effect.ensuring(Effect.sync(() => watching.delete(row.id)))
          )
        )
      }
    }).pipe(Effect.catchCause(cause => Effect.logWarning('feedback_receipt_discovery_failed', Cause.pretty(cause))))

    while (true) {
      yield* discover
      yield* Effect.sleep(receiptWatchDiscoveryMs)
    }
  })

export interface FeedbackForwarderValue {
  readonly forward: Effect.Effect<number, Error>
  readonly refresh: (ids?: readonly string[]) => Effect.Effect<number, Error>
  /** Runs until interrupted; `changed` gets each watched Feedback whose status changed, again until it succeeds. */
  readonly watch: <E>(changed: (feedbackId: string) => Effect.Effect<void, E>) => Effect.Effect<void, Error>
}

export class FeedbackForwarder extends Context.Service<FeedbackForwarder, FeedbackForwarderValue>()(
  'FeedbackForwarder'
) {}

const toError = (cause: unknown) => (cause instanceof Error ? cause : new Error(String(cause)))

export const FeedbackForwarderLive = Layer.effect(
  FeedbackForwarder,
  Effect.gen(function* () {
    const services = yield* Effect.context<KitmanDb | FeedbackIntakeClient>()
    const notifications = yield* Effect.serviceOption(Notifications)

    const forwardServices = Option.isSome(notifications)
      ? Context.add(services, Notifications, notifications.value)
      : services

    return FeedbackForwarder.of({
      forward: forwardPendingFeedback.pipe(Effect.mapError(toError), Effect.provideContext(forwardServices)),
      refresh: ids => refreshForwardedFeedback(ids).pipe(Effect.mapError(toError), Effect.provideContext(services)),
      watch: changed => watchFeedbackReceipts(changed).pipe(Effect.mapError(toError), Effect.provideContext(services))
    })
  })
)

/** Forwards to KITMAN_FEEDBACK_INTAKE_URL, or does nothing when it is none. */
export const FeedbackForwarderFromConfig = Layer.unwrap(
  Effect.map(feedbackIntakeUrlConfig, url =>
    Option.match(url, {
      onNone: () =>
        Layer.succeed(FeedbackForwarder)({
          forward: Effect.succeed(0),
          refresh: () => Effect.succeed(0),
          watch: () => Effect.never
        }),
      onSome: baseUrl =>
        FeedbackForwarderLive.pipe(
          Layer.provide(
            Layer.effect(FeedbackIntakeClient)(
              HttpClient.HttpClient.use(http => Effect.succeed(httpFeedbackIntakeClient(baseUrl, http)))
            )
          )
        )
    })
  )
)
