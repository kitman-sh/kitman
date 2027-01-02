import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import type { DecisionRef } from './decision-ref'
import type { NotificationKind } from './notification'

/** What a device can be pushed about; a Question is on by default, the others are opt-in. */
export const PushEvents = ['question_asked', 'run_failed', 'run_done'] as const

export type PushEvent = (typeof PushEvents)[number]

export const defaultPushEvents: readonly PushEvent[] = ['question_asked']

const pushEventKinds = {
  question_asked: ['question_waiting'],
  run_failed: ['run_failed'],
  run_done: ['run_finished', 'review_ready']
} as const satisfies Record<PushEvent, readonly NotificationKind[]>

/** What a PM's Runs, and the Runs they start, never push: their Questions alone reach a device. */
const pmQuietKinds: readonly NotificationKind[] = ['run_failed', 'run_finished', 'review_ready', 'no_runner']

/** The push a Notification's kind makes, if any; `fromPm` when it is about a PM's Run or a Run one started. */
export const pushEventOf = (kind: NotificationKind, origin?: { readonly fromPm?: boolean }): PushEvent | undefined =>
  origin?.fromPm === true && pmQuietKinds.includes(kind)
    ? undefined
    : PushEvents.find(event => {
        const kinds: readonly NotificationKind[] = pushEventKinds[event]

        return kinds.includes(kind)
      })

/**
 * Kitman's worker posts to the endpoint, so only the push services browsers use are taken: an address the worker
 * could reach on its own network never is.
 */
const pushEndpointPattern = new RegExp(
  '^https://(?:fcm\\.googleapis\\.com|(?:[a-z0-9-]+\\.)+(?:push\\.services\\.mozilla\\.com|push\\.apple\\.com|notify\\.windows\\.com))(?::443)?/',
  'iu'
)

const Endpoint = Schema.String.check(Schema.isMaxLength(2048), Schema.isPattern(pushEndpointPattern))

/** Base64url as a browser's `PushSubscription.toJSON()` gives it: an uncompressed P-256 point and a 16-byte secret. */
const P256dh = Schema.String.check(Schema.isPattern(/^B[A-Za-z0-9_-]{86}=?$/u))

const Auth = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}(?:==)?$/u))

const Events = Schema.Array(Schema.Literals(PushEvents)).check(Schema.isMaxLength(PushEvents.length))

/** A browser's PushSubscription as `toJSON()` gives it, with what the person chose for that device. */
export const PushDeviceInput = Schema.Struct({
  endpoint: Endpoint,
  keys: Schema.Struct({ p256dh: P256dh, auth: Auth }),
  /** How the person tells their devices apart, such as the browser and platform. */
  label: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
  /** Whether this device receives decision pushes; defaults to `true`. */
  decisions: Schema.optionalKey(Schema.Boolean),
  events: Schema.optionalKey(Events)
})

export type PushDeviceInput = (typeof PushDeviceInput)['Type']

export const PushDeviceChange = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  decisions: Schema.optionalKey(Schema.Boolean),
  events: Schema.optionalKey(Events)
})

export type PushDeviceChange = (typeof PushDeviceChange)['Type']

/** One of a person's devices; its endpoint and keys stay on the server. */
export const PushDevice = Schema.Struct({
  id: Id,
  label: Schema.String,
  enabled: Schema.Boolean,
  decisions: Schema.Boolean,
  events: Events,
  /** Lets a browser find its own device among the person's. */
  endpointHash: Schema.String,
  createdAt: Timestamp,
  lastPushedAt: Schema.optionalKey(Timestamp)
})

export type PushDevice = (typeof PushDevice)['Type']

export const PushSettings = Schema.Struct({
  /** The VAPID public key a browser subscribes with; absent when this Kitman cannot send pushes. */
  publicKey: Schema.optionalKey(Schema.String),
  devices: Schema.Array(PushDevice)
})

export type PushSettings = (typeof PushSettings)['Type']

/** What a push carries to the service worker: a short summary and a link, never source, Outputs or secrets. */
export type PushMessage = {
  readonly title: string
  readonly body: string
  /** Same tag, same notification: a later push about the same item replaces the earlier one on the device. */
  readonly tag: string
  /** The page that tapping opens, relative to the web app. */
  readonly url: string
  /** Replaces the device's notification without alerting again: one within the minute already did. */
  readonly quiet?: true
  /** Offered as "Accept recommendation" where the platform shows notification actions. */
  readonly accept?: { readonly runId: string; readonly questionId: string; readonly value: string }
}

const shortenedText = (value: string, length: number) =>
  value.length <= length ? value : `${value.slice(0, length - 1).trimEnd()}…`

/** Formats how many open Tasks a decision holds. */
export const formatHeldTasks = (count: number): string => (count === 1 ? 'Holds 1 Task' : `Holds ${count} Tasks`)

/** The web app link for a decision waiting in Needs you. */
export const decisionPushUrl = (decisionId: string): string => `/inbox/${encodeURIComponent(decisionId)}`

/** Builds the Web Push message for a decision that entered a person's Needs you. */
export const decisionPushMessage = (input: {
  readonly ref: DecisionRef['ref']
  readonly id: string
  readonly title: string
  readonly heldCount: number
}): PushMessage => ({
  title: shortenedText(input.title, 120),
  body: formatHeldTasks(input.heldCount),
  tag: `decision:${input.ref}:${input.id}`,
  url: decisionPushUrl(input.id)
})
