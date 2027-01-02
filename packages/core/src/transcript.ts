import * as Schema from 'effect/Schema'
import { Id, Timestamp } from './common'
import { NetworkHostRefusal, PrivateNetworkHost } from './network-host'
import { PolicyLevels } from './policy'
import type { JsonValue } from './runtime-type'
import * as RuntimeType from './runtime-type'
import { Numeric, isWholeNumber } from './schema'

const Text = Schema.String.check(Schema.isMaxLength(200_000))

/** One normalized moment of an agent session (ADR-0007): never terminal bytes or a Harness's own files. */
export const AgentEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('message'), role: Schema.Literals(['assistant', 'user']), text: Text }),
  Schema.Struct({
    kind: Schema.Literal('tool_call'),
    callId: Schema.String,
    name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    arguments: Schema.Json
  }),
  Schema.Struct({
    kind: Schema.Literal('tool_result'),
    callId: Schema.String,
    output: Text,
    isError: Schema.optionalKey(Schema.Boolean)
  }),
  Schema.Struct({
    kind: Schema.Literal('file'),
    path: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
    change: Schema.Literals(['read', 'changed'])
  }),
  Schema.Struct({ kind: Schema.Literal('question'), text: Text }),
  /** `callId` is the ask's tool call, whose result repeats the answer; `questionId` the Question it answers. */
  Schema.Struct({
    kind: Schema.Literal('answer'),
    callId: Schema.optionalKey(Schema.String),
    questionId: Schema.optionalKey(Schema.String),
    text: Text
  }),
  Schema.Struct({ kind: Schema.Literal('steer'), messageId: Id, text: Text }),
  /** The proxy outside the sandbox refused a request that carried `reference`, or a tunnel it could not see into. */
  Schema.Struct({
    kind: Schema.Literal('secret_refused'),
    reference: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300))),
    host: Schema.String.check(Schema.isMaxLength(300)),
    reason: Schema.String.check(Schema.isMaxLength(500))
  }),
  /** A command of the agent was ended because its Environment, which has `memoryMib`, ran out of memory. */
  Schema.Struct({
    kind: Schema.Literal('command_out_of_memory'),
    command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1_000)),
    memoryMib: Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))
  }),
  /** Egress refused connections to `host`; one entry stands for all of them. */
  Schema.Struct({
    kind: Schema.Literal('network_host_refused'),
    host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(300)),
    reason: NetworkHostRefusal
  }),
  /** Web search is blocked at `level`, and the Harness has none of its own to switch off. */
  Schema.Struct({
    kind: Schema.Literal('no_web_search'),
    harness: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
    level: Schema.Literals(PolicyLevels)
  }),
  /** `sandbox` has no Egress, so the agent reaches none of the repository's private `hosts`. */
  Schema.Struct({
    kind: Schema.Literal('private_hosts_ignored'),
    sandbox: Schema.Literals(['srt', 'docker']),
    hosts: Schema.Array(PrivateNetworkHost)
  }),
  /** `sandbox` opens no network, which the Agent asked for. A Run keeps the first of these alone. */
  Schema.Struct({ kind: Schema.Literal('open_network_ignored'), sandbox: Schema.Literal('vm') }),
  /** The Runner's subscription login was in what the Step left, and was taken out. A Run keeps the first of these alone. */
  Schema.Struct({ kind: Schema.Literal('login_removed') }),
  /** Providers whose login was left out in `vm` because they have no API key here. */
  Schema.Struct({
    kind: Schema.Literal('login_only_providers_ignored'),
    harness: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(80)),
    providers: Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)))
  }),
  /** A person opened a shell or attached to the agent's terminal in the Run's Environment. */
  Schema.Struct({
    kind: Schema.Literal('terminal_opened'),
    mode: Schema.Literals(['shell', 'attach']),
    runnerId: Id
  }),
  /** What the Harness said of the error that stopped it, from its session and its own log. */
  Schema.Struct({ kind: Schema.Literal('harness_error'), text: Text }),
  Schema.Struct({
    kind: Schema.Literal('lifecycle'),
    state: Schema.Literals(['started', 'resumed', 'parked', 'finished', 'failed', 'canceled'])
  })
])

export type AgentEvent = (typeof AgentEvent)['Type']

/** What stands where the text of a subscription login was. */
export const loginRemoved = '[login removed]'

/** What the owner of a login that was found does about it. */
export const revokeLoginAdvice =
  'Revoke that login where you signed in, such as in your Claude or ChatGPT account, then add a new one with `kitman runner login add`.'

export const loginRemovedLine = `The Runner’s subscription login was in what this Run left. Kitman kept its text out. ${revokeLoginAdvice}`

export const terminalOpenedLine = ({ mode }: { readonly mode: 'shell' | 'attach' }) =>
  mode === 'attach'
    ? 'A person attached to the agent’s terminal in the Environment'
    : 'A person opened a terminal in the Environment'

/** What replaces the words of an erased person's steers and answers. */
export const removedText = 'removed'

/** An AgentEvent as the Runner numbers it, from 1, for its StepAttempt. */
export const TranscriptAppendEntry = Schema.Struct({
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  event: AgentEvent
})

export type TranscriptAppendEntry = (typeof TranscriptAppendEntry)['Type']

export const TranscriptEntry = Schema.Struct({
  stepAttemptId: Id,
  sequence: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  event: AgentEvent,
  createdAt: Timestamp
})

export type TranscriptEntry = (typeof TranscriptEntry)['Type']

/** A `before` past every sequence number, which reads the newest page. */
export const transcriptEnd = 2_147_483_647

/**
 * A page of one StepAttempt's Transcript, oldest first; `next` is the `after` that reads the following page, and
 * `previous` the `before` that reads the page before it.
 */
export const TranscriptPage = Schema.Struct({
  items: Schema.Array(TranscriptEntry),
  next: Schema.optionalKey(Schema.Int),
  previous: Schema.optionalKey(Schema.Int)
})

export type TranscriptPage = (typeof TranscriptPage)['Type']

/** How many days a Workspace keeps Transcripts; `null` keeps each as long as its Run. */
export const TranscriptRetention = Schema.Struct({
  days: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))
})

export type TranscriptRetention = (typeof TranscriptRetention)['Type']

export const MaxTranscriptSearchLimit = 50

export const TranscriptSearchQuery = Schema.Struct({
  q: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
  limit: Schema.optionalKey(
    Numeric.check(isWholeNumber, Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(MaxTranscriptSearchLimit))
  )
})

/** A Transcript that matches, opened at its first matching entry. */
export const TranscriptSearchHit = Schema.Struct({
  runId: Id,
  loop: Schema.String,
  task: Schema.optionalKey(Schema.Struct({ id: Id, key: Schema.String, title: Schema.String })),
  stepAttemptId: Id,
  /** The Run graph node the Run page opens the Step by. */
  node: Schema.optionalKey(Schema.String),
  step: Schema.String,
  attempt: Schema.Int,
  agent: Schema.optionalKey(Schema.String),
  ranAt: Timestamp,
  sequence: Schema.Int,
  matches: Schema.Int,
  excerpt: Schema.String
})

export type TranscriptSearchHit = (typeof TranscriptSearchHit)['Type']

/** Newest Transcripts first; `total` counts every matching Transcript the person may read. */
export const TranscriptSearchResult = Schema.Struct({
  items: Schema.Array(TranscriptSearchHit),
  total: Schema.Int
})

export type TranscriptSearchResult = (typeof TranscriptSearchResult)['Type']

/** Up to `width` characters of `text` around the first case-insensitive match of `query`, on one line. */
export const transcriptExcerpt = (text: string, query: string, width = 160) => {
  const line = text.replaceAll(/\s+/g, ' ').trim()
  const at = Math.max(0, line.toLowerCase().indexOf(query.toLowerCase()))
  const start = Math.max(0, Math.min(at - Math.floor((width - query.length) / 2), line.length - width))
  const end = Math.min(line.length, start + width)

  return `${start > 0 ? '…' : ''}${line.slice(start, end)}${end < line.length ? '…' : ''}`
}

/** A redaction keeps the JSON's shape. */
export type Redact = <T extends JsonValue>(json: T) => T

/** Applies `redact` to every string of JSON, keys included. */
export const redactStrings = (redact: (text: string) => string): Redact => {
  const walk = (value: JsonValue): JsonValue =>
    RuntimeType.isString(value)
      ? redact(value)
      : Array.isArray(value)
        ? value.map(walk)
        : RuntimeType.isJsonObject(value)
          ? Object.fromEntries(Object.entries(value).map(([key, field]) => [redact(key), walk(field)]))
          : value

  // SAFETY: `walk` maps strings to strings, arrays to arrays and objects to objects.
  return <T extends JsonValue>(json: T) => walk(json) as T
}

/** Replaces every exact occurrence of `values` in the strings of JSON, longest first so none is left in part. */
export const redactSecretValues = (values: readonly (readonly [name: string, value: string])[]): Redact => {
  const longestFirst = [...values].sort(([, left], [, right]) => right.length - left.length)

  return redactStrings(text =>
    longestFirst.reduce(
      (redacted, [name, value]) => (value === '' ? redacted : redacted.replaceAll(value, `[Secret ${name}]`)),
      text
    )
  )
}

/** As `redactSecretValues`, for text cut from the end of a longer one: it also drops the end of a value it starts with. */
export const redactCutSecretValues = (values: readonly (readonly [name: string, value: string])[]) => {
  const redact = redactSecretValues(values)

  const cutValueEnd = (text: string, value: string) => {
    for (let length = Math.min(value.length, text.length); length > 0; length--)
      if (text.startsWith(value.slice(-length))) return length

    return 0
  }

  return (text: string) => redact(text.slice(Math.max(0, ...values.map(([, value]) => cutValueEnd(text, value)))))
}
