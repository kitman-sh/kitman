import {
  AgentEvent,
  answerWords,
  DraftedAnswer,
  reportedModelName,
  tokensSpent,
  type AttemptTokens,
  type HarnessUsageReading,
  type HarnessUsageWindow,
  type RefusedNetworkHost,
  type TranscriptAppendEntry,
  type Redact,
  type TokenUsage
} from '@kitman/core'
import { encodeUnknownJsonStringSync, storable } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toIso } from '@kitman/core/time'
import type { JsonObject, JsonValue } from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Result from 'effect/Result'
import * as Schema from 'effect/Schema'
import * as Semaphore from 'effect/Semaphore'
import { claudeActivity } from './claude-activity'
import { readSessionRange, sessionExtent, subagentFiles, type TranscriptSource } from './harness-sessions'
import {
  databaseStamp,
  decoded,
  decodedOption,
  linesPerTurn,
  lookAtOpencode,
  maxLineBytes,
  ownText,
  readOpencode,
  sliceBytes,
  type OpencodeFrame,
  type OpencodeLastError,
  type OpencodeSought,
  type OpencodeStore,
  type OpencodeV2Message,
  type OpencodeV2Part
} from './opencode-store'
import { controlFailureKind } from './runner-replica'
import type { TranscriptJournal } from './transcript-journal'

export type TranscriptSend = (entries: readonly TranscriptAppendEntry[]) => Effect.Effect<void, Error>

/** Kitman takes at most this many entries a call. */
const batchSize = 100

/** A real line gives a few; one built to give millions would hold them all in the Runner's memory. */
const maxEventsPerLine = 1024

/** Leaves room for the script's own call and result. */
const maxScriptCallEvents = maxEventsPerLine - 2

/** Kitman closes the socket every Step on the Runner shares at a 16 MiB frame; this leaves room for 3-byte characters. */
const maxBatchChars = 2 * 1024 * 1024

/** Reading stops at this much unsent, so a Kitman that refuses or is away cannot fill the Runner's memory. */
const maxUnsentChars = 16 * 1024 * 1024

/** Reader processes started for one state of a sandboxed database whose reads fail. */
const maxFailedLooks = 3

/** How long one entry may fail with a 500 Kitman gives no reason for, before the entries behind it go on without it. */
const maxFailingMillis = 30_000

/** The first wait between tries to send what an ended attempt left unsent. */
const firstResendMillis = 1_000

const longestResendMillis = 30_000

const maxTextChars = 200_000

const maxIdChars = 240

const maxToolNameChars = 240

/** Encoding deeper JSON can overflow the stack, in the code that writes to that shared socket. */
const maxArgumentDepth = 64

/** An agent can call `ask` without end; a real one has a few open. */
const maxOpenAsks = 1024

/** A part that has not settled is read again each second; a real session has a few. */
const maxOpenParts = 1024

const newline = 10

const bounded = (text: string) => text.slice(0, maxTextChars)

const leftOut = '[The rest is left out]'

const longestNumberChars = 24

/**
 * Up to `maxTextChars` of a call's arguments, in their shape: Kitman redacts Secrets string by string, and only a whole
 * string, so one too long is left out rather than cut. Numbers can grow four times over when encoded.
 */
const shownArguments = (args: JsonValue): JsonValue => {
  let room = maxTextChars

  const shown = (value: JsonValue, depth: number): JsonValue => {
    room -= 1

    if (RuntimeType.isString(value)) {
      const fits = value.length <= room
      const text = fits ? value : `[${value.length} characters left out]`
      room -= text.length

      return text
    }

    if (!Array.isArray(value) && !RuntimeType.isJsonObject(value)) {
      room -= longestNumberChars

      return value
    }

    if (depth === 0) return leftOut

    if (Array.isArray(value)) {
      const kept: JsonValue[] = []

      for (const child of value) {
        if (room <= 0) {
          kept.push(leftOut)
          break
        }

        kept.push(shown(child, depth - 1))
      }

      return kept
    }

    const kept: (readonly [string, JsonValue])[] = []

    for (const [key, field] of Object.entries(value)) {
      if (key.length >= room) {
        kept.push(['leftOut', leftOut])
        break
      }

      room -= key.length
      kept.push([key, shown(field, depth - 1)])
    }

    return Object.fromEntries(kept)
  }

  return shown(args, maxArgumentDepth)
}

const cutId = (id: string) => (id.length > maxIdChars ? ownText(id.slice(0, maxIdChars)) : id)

/** Keeps a set of call ids to the latest `maxOpenAsks`. */
const remembered = (ids: Set<string>, id: string) => {
  ids.add(id)
  const [oldest] = ids

  if (ids.size > maxOpenAsks && oldest !== undefined) ids.delete(oldest)
}

/** What the API answers about a batch's content. Any other refusal is about the call, and no entry is to blame for it. */
const contentRefusals: ReadonlySet<unknown> = new Set([400, 413, 422])

/** How the API turned a batch away: `failed` may pass, `refused` will not; undefined says nothing of the entries. */
const sendRefusal = (error: Error) => {
  const status = 'status' in error ? error.status : undefined

  return status === 500 ? 'failed' : contentRefusals.has(status) ? 'refused' : undefined
}

/** A reply's text is left out of the journal: an older API put the batch's content in it. */
const sendFailure = (error: Error) => ('code' in error && RuntimeType.isString(error.code) ? error.code : error.message)

const isKitmanAsk = (tool: string) => /kitman/.test(tool) && /(?:^|_|\.)ask$/.test(tool)

/** A call that can wait on a person: `ask`, or `submit_output` once a second refusal puts its Step on a Question. */
const waitsOnPerson = (tool: string) => /kitman/.test(tool) && /(?:^|_|\.)(?:ask|submit_output)$/.test(tool)

const opencodeScriptTool = 'execute'

const scriptCallStatuses: ReadonlySet<string> = new Set(['running', 'completed', 'error', 'interrupted'])

/** The files a tool call reads or changes, as the Harness names its file tools. */
const filesOf = (tool: string, args: JsonValue): AgentEvent[] => {
  const patch = RuntimeType.isJsonObject(args) ? args.patchText : args

  if (tool === 'apply_patch' && RuntimeType.isString(patch))
    return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].flatMap(([, path]) =>
      path === undefined ? [] : [{ kind: 'file', path: path.trim(), change: 'changed' } as const]
    )

  const path = RuntimeType.isJsonObject(args) ? (args.file_path ?? args.filePath ?? args.path) : undefined

  if (!RuntimeType.isString(path) || path.length === 0) return []

  if (tool === 'Read' || tool === 'read') return [{ kind: 'file', path, change: 'read' }]

  if (['Edit', 'MultiEdit', 'Write', 'edit', 'write'].includes(tool)) return [{ kind: 'file', path, change: 'changed' }]

  return []
}

const textOf = (content: JsonValue | undefined): string =>
  RuntimeType.isString(content)
    ? content
    : Array.isArray(content)
      ? content
          .flatMap(block => (RuntimeType.isJsonObject(block) && RuntimeType.isString(block.text) ? [block.text] : []))
          .join('\n')
      : ''

/** A Harness's usage limit stopped the agent: what it said, and when the limit resets if it said so. */
export type OutOfQuota = { readonly summary: string; readonly until?: string }

const resetTime = (seconds: number | undefined) =>
  seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? { until: toIso(seconds * 1000) } : undefined

/** Claude Code's error line when the account's usage limit refuses a request; older versions put the reset after a `|`. */
export const claudeOutOfQuota = (line: JsonValue | undefined): OutOfQuota | undefined => {
  if (!RuntimeType.isJsonObject(line) || line.type !== 'assistant' || line.isApiErrorMessage !== true) return undefined
  const text = RuntimeType.isJsonObject(line.message) ? textOf(line.message.content) : ''
  const legacy = /^(Claude AI usage limit reached)\|(\d+)/.exec(text)

  if (legacy !== null) return { summary: legacy[1] ?? text, ...resetTime(Number(legacy[2])) }

  if (line.apiError !== 'usage_limit_reached') return undefined
  const info = RuntimeType.isJsonObject(line.apiErrorParams) ? line.apiErrorParams.rate_limit_info : undefined
  const resetsAt = RuntimeType.isJsonObject(info) && RuntimeType.isNumber(info.resetsAt) ? info.resetsAt : undefined

  return { summary: bounded(text || 'Usage limit reached'), ...resetTime(resetsAt) }
}

/** Claude Code's error line when the API refuses its login, such as a token revoked by another session's refresh. */
export const claudeLoginLost = (line: JsonValue | undefined): string | undefined =>
  RuntimeType.isJsonObject(line) &&
  line.type === 'assistant' &&
  line.isApiErrorMessage === true &&
  line.error === 'authentication_failed'
    ? bounded((RuntimeType.isJsonObject(line.message) ? textOf(line.message.content) : '') || 'Authentication failed')
    : undefined

/** Why a provider would not serve the Harness, from the error the Harness recorded. */
export type ProviderRefusal = {
  readonly summary: string
  readonly kind: 'out_of_quota' | 'rate_limited' | 'login_refused'
  /** When the provider serves again, as it said. */
  readonly until?: string
  /** The Harness retries it by itself, so it stands only once the attempt ends on it. */
  readonly retried?: true
}

const quotaError =
  /usage limit|quota|insufficient_quota|resource_exhausted|credit balance|billing|(daily|weekly|monthly) limit/i

const loginError =
  /\b401\b|unauthori[sz]ed|authentication|invalid.{0,20}(api[ _-]?key|token|credentials)|no api key|(token|credentials?) (has |have )?(expired|been revoked)|(api[ _-]?key|token|credentials?) (is |are )?not valid|log ?in again|re-?authenticate/i

const rateLimitError = /rate.?limit|too many requests|\b429\b/i

/** A limit that lifts within moments, such as a per-minute quota, which the Harness waits out and retries. */
const passingLimit = /per minute|retry in \d+(\.\d+)?\s*s/i

/** Claude Code's error line once the provider refused it, after Claude Code's own retries. */
export const claudeProviderRefusal = (line: JsonValue | undefined): ProviderRefusal | undefined => {
  const spent = claudeOutOfQuota(line)

  if (spent !== undefined) return { ...spent, kind: 'out_of_quota' }

  if (!RuntimeType.isJsonObject(line) || line.type !== 'assistant' || line.isApiErrorMessage !== true) return undefined
  const said = bounded(RuntimeType.isJsonObject(line.message) ? textOf(line.message.content) : '')

  // Claude Code retries a passing rate limit itself, so one it records has used up the account's limit.
  return line.error === 'rate_limit' || line.error === 'billing_error'
    ? { summary: said || 'Usage limit reached', kind: 'out_of_quota' }
    : undefined
}

const codexQuotaErrors: ReadonlySet<unknown> = new Set([
  'usage_limit_exceeded',
  'organization_usage_limit_exceeded',
  'organization_spend_limit_exceeded'
])

const codexRefreshTokenLost =
  /refresh_token_(?:reused|invalidated|expired)|refresh token (?:was already used|was revoked|has expired)|access token could not be refreshed because your refresh token/i

/** Codex's error line when its ChatGPT refresh token was reused, revoked or expired. */
export const codexLoginLost = (line: JsonValue | undefined): string | undefined => {
  const event = RuntimeType.isJsonObject(line) && line.type === 'event_msg' ? line.payload : undefined

  const error = !RuntimeType.isJsonObject(event)
    ? undefined
    : event.type === 'task_complete'
      ? event.error
      : event.type === 'error'
        ? event
        : undefined

  if (!RuntimeType.isJsonObject(error)) return undefined
  const message = RuntimeType.isString(error.message) ? error.message : ''
  const info = error.codex_error_info
  const infoText = RuntimeType.isString(info) ? info : info === undefined ? '' : encodeUnknownJsonStringSync(info)

  if (!codexRefreshTokenLost.test(message) && !codexRefreshTokenLost.test(infoText)) return undefined

  return bounded(message || infoText || 'ChatGPT refresh token was refused')
}

/** Codex's error line when its turn ended on the provider, after Codex's own retries. */
export const codexProviderRefusal = (line: JsonValue | undefined): ProviderRefusal | undefined => {
  const event = RuntimeType.isJsonObject(line) && line.type === 'event_msg' ? line.payload : undefined

  const error = !RuntimeType.isJsonObject(event)
    ? undefined
    : event.type === 'task_complete'
      ? event.error
      : event.type === 'error'
        ? event
        : undefined

  if (!RuntimeType.isJsonObject(error)) return undefined
  const info = error.codex_error_info
  const tag = RuntimeType.isString(info) ? info : RuntimeType.isJsonObject(info) ? Object.keys(info)[0] : undefined
  const detail = RuntimeType.isJsonObject(info) && tag !== undefined ? info[tag] : undefined
  const status = RuntimeType.isJsonObject(detail) ? detail.http_status_code : undefined
  const summary = bounded(RuntimeType.isString(error.message) ? error.message : (tag ?? ''))

  if (codexQuotaErrors.has(tag)) return { summary, kind: 'out_of_quota' }

  if (tag === 'unauthorized' || status === 401 || codexRefreshTokenLost.test(summary))
    return { summary, kind: 'login_refused' }

  return tag === 'rate_limit_exceeded' || status === 429 ? { summary, kind: 'rate_limited' } : undefined
}

/**
 * The rate limits in Codex's `token_count` line, if it shows a window. At the limit Codex follows the line showing 100%
 * with one of another `limit_id` whose windows are both null, so that one is no reading.
 */
export const codexRateLimits = (line: JsonValue | undefined): JsonObject | undefined => {
  const event = RuntimeType.isJsonObject(line) && line.type === 'event_msg' ? line.payload : undefined
  const limits = RuntimeType.isJsonObject(event) && event.type === 'token_count' ? event.rate_limits : undefined

  return RuntimeType.isJsonObject(limits) &&
    (RuntimeType.isJsonObject(limits.primary) || RuntimeType.isJsonObject(limits.secondary))
    ? limits
    : undefined
}

/** When the latest of Codex's full windows resets, from `codexRateLimits`. */
export const codexReset = (limits: JsonObject | undefined) => {
  const resets = [limits?.primary, limits?.secondary].flatMap(window =>
    RuntimeType.isJsonObject(window) &&
    RuntimeType.isNumber(window.used_percent) &&
    window.used_percent >= 100 &&
    RuntimeType.isNumber(window.resets_at)
      ? [window.resets_at]
      : []
  )

  return resetTime(resets.length === 0 ? undefined : Math.max(...resets))
}

const lineTimestampMs = (line: JsonValue | undefined): number | undefined => {
  if (!RuntimeType.isJsonObject(line) || !RuntimeType.isString(line.timestamp)) return undefined
  const parsed = Date.parse(line.timestamp)

  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}

const usageWindow = (
  usedPercent: JsonValue | undefined,
  windowMinutes: JsonValue | undefined,
  resetsAt: JsonValue | undefined
): HarnessUsageWindow | undefined => {
  if (!RuntimeType.isNumber(usedPercent) || !Number.isFinite(usedPercent) || usedPercent < 0) return undefined

  if (!RuntimeType.isNumber(windowMinutes) || !Number.isFinite(windowMinutes) || windowMinutes <= 0) return undefined
  const reset = RuntimeType.isNumber(resetsAt) ? resetTime(resetsAt) : undefined

  return {
    usedPercent: Math.min(usedPercent, 1000),
    windowMinutes: Math.round(windowMinutes),
    ...(reset === undefined ? undefined : { resetsAt: reset.until })
  }
}

/**
 * The usage reading from a Codex `rate_limits` object (from `codexRateLimits`).
 * Keeps only shares, window durations, and reset/read timestamps — never anything else.
 */
export const codexUsageReading = (
  limits: JsonObject | undefined,
  readAtMs: number
): HarnessUsageReading | undefined => {
  if (limits === undefined) return undefined

  const windows = [limits.primary, limits.secondary].flatMap(entry => {
    if (!RuntimeType.isJsonObject(entry)) return []
    const parsed = usageWindow(entry.used_percent, entry.window_minutes, entry.resets_at)

    return parsed === undefined ? [] : [parsed]
  })

  return windows.length === 0 ? undefined : { windows, readAt: toIso(readAtMs) }
}

/**
 * The usage reading from Claude Code's documented status line JSON input (`rate_limits.five_hour` and
 * `rate_limits.seven_day`). Keeps only shares, window durations, and reset/read timestamps — never anything else.
 */
export const claudeStatusLineUsage = (
  input: JsonValue | undefined,
  readAtMs: number
): HarnessUsageReading | undefined => {
  if (!RuntimeType.isJsonObject(input) || !RuntimeType.isJsonObject(input.rate_limits)) return undefined
  const limits = input.rate_limits

  const specs = [
    ['five_hour', 300],
    ['seven_day', 10_080]
  ] as const

  const windows = specs.flatMap(([key, windowMinutes]) => {
    const entry = limits[key]

    if (!RuntimeType.isJsonObject(entry)) return []
    const parsed = usageWindow(entry.used_percentage, windowMinutes, entry.resets_at)

    return parsed === undefined ? [] : [parsed]
  })

  return windows.length === 0 ? undefined : { windows, readAt: toIso(readAtMs) }
}

/** Reads Claude Code's status line JSON snapshot file into a `HarnessUsageReading`; `undefined` if absent or invalid. */
export const readClaudeStatusLineUsage = (
  filePath: string
): Effect.Effect<HarnessUsageReading | undefined, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const text = yield* fs.readFileString(filePath)
    const parsed = decoded(text)

    if (parsed === undefined) return undefined

    const mtime = yield* fs.stat(filePath).pipe(
      Effect.map(info => Option.getOrUndefined(info.mtime)?.getTime()),
      Effect.orElseSucceed(() => undefined)
    )

    const now = yield* Clock.currentTimeMillis
    const readAtMs = mtime !== undefined && Number.isFinite(mtime) && mtime > 0 ? mtime : now

    return claudeStatusLineUsage(parsed, readAtMs)
  }).pipe(Effect.orElseSucceed(() => undefined))

const opencodeQuotaErrors = /^provider\.(quota|free-limit|go-limit|budget-limit|model-budget-limit|chatgpt-limit)$/

/** What the Google AI Ultra plan will not serve however long one waits, which OpenCode types as spent quota. */
const googlePlanRefusal =
  /doesn't have an eligible Google AI Ultra plan|isn't available on the Google AI Ultra plan|Gemini API access isn't available in your region/

/** A sign-in OpenCode could not check, which it types as a refused one. */
const signInUnchecked = /(?:couldn't|could not) reach |sign-in failed: HTTP 5\d\d/i

/** The wait in `It resets in 3d 4h.`, `2h 5m.` or `45m.`, in milliseconds. */
const opencodeQuotaWait = (said: string) => {
  const span = /\bresets in (?:(\d+)d (\d+)h|(\d+)h (\d+)m|(\d+)m)\./.exec(said)

  if (span === null) return undefined
  const [days, dayHours, hours, hourMinutes, minutes] = span.slice(1).map(part => Number(part ?? 0))

  return (((days ?? 0) * 24 + (dayHours ?? 0) + (hours ?? 0)) * 60 + (hourMinutes ?? 0) + (minutes ?? 0)) * 60_000
}

const latestTimestamp = Date.parse('9999-12-31T23:59:59.999Z')

const resetAfter = (from: number | undefined, wait: JsonValue | undefined) =>
  from !== undefined && RuntimeType.isNumber(wait) && wait > 0 && from > 0 && from + wait <= latestTimestamp
    ? { until: toIso(from + wait) }
    : undefined

/**
 * The refusal in the error an OpenCode session ended on, after its own retries: 2.x names a type, and earlier
 * versions a name and its data. The wait it names counts from `completedAt`, when its message was completed.
 */
export const opencodeProviderRefusal = (
  error: JsonValue | undefined,
  completedAt?: number
): ProviderRefusal | undefined => {
  if (!RuntimeType.isJsonObject(error)) return undefined

  if (RuntimeType.isString(error.type)) {
    const said = RuntimeType.isString(error.message) ? error.message : error.type
    const summary = bounded(said)

    if (opencodeQuotaErrors.test(error.type))
      return googlePlanRefusal.test(said)
        ? { summary, kind: 'login_refused' }
        : { summary, kind: 'out_of_quota', ...resetAfter(completedAt, opencodeQuotaWait(said)) }

    if (error.type === 'provider.auth')
      return signInUnchecked.test(said) ? undefined : { summary, kind: 'login_refused' }

    return error.type === 'provider.rate-limit'
      ? { summary, kind: 'rate_limited', ...resetAfter(completedAt, error.retryAfterMs) }
      : undefined
  }

  const data = RuntimeType.isJsonObject(error.data) ? error.data : {}
  const said = RuntimeType.isString(data.message) ? data.message : RuntimeType.isString(error.name) ? error.name : ''
  const summary = bounded(said)

  if (error.name === 'ProviderAuthError') return { summary, kind: 'login_refused' }

  if (error.name !== 'APIError') return undefined

  if (quotaError.test(said) || (RuntimeType.isString(data.responseBody) && quotaError.test(data.responseBody)))
    return { summary, kind: 'out_of_quota' }

  if (data.statusCode === 401) return { summary, kind: 'login_refused' }

  return data.statusCode === 429 ? { summary, kind: 'rate_limited' } : undefined
}

/** Pi's reply that ended in a provider error; undefined for any other line, or an error the provider gave no such reason for. */
export const piProviderRefusal = (line: JsonValue | undefined): ProviderRefusal | undefined => {
  const message = RuntimeType.isJsonObject(line) && line.type === 'message' ? line.message : undefined

  if (!RuntimeType.isJsonObject(message) || message.role !== 'assistant' || message.stopReason !== 'error')
    return undefined
  const said = RuntimeType.isString(message.errorMessage) ? message.errorMessage : ''
  const summary = bounded(said)

  if (passingLimit.test(said)) return { summary, kind: 'rate_limited', retried: true }

  if (quotaError.test(said)) return { summary, kind: 'out_of_quota' }

  if (loginError.test(said)) return { summary, kind: 'login_refused' }

  return rateLimitError.test(said) ? { summary, kind: 'rate_limited', retried: true } : undefined
}

/** A wait such as `3600s` or `4h12m30s` in an Antigravity error, in milliseconds. */
const antigravityWait = (said: string) => {
  const delay = /quotaResetDelay\W{0,4}(\d+(?:\.\d+)?)s/i.exec(said)?.[1]

  if (delay !== undefined) return Number(delay) * 1000
  const span = /reset(?:s)?\s+(?:after|in)\s+((?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s)?)/i.exec(said)?.[1]

  if (span === undefined || span === '') return undefined
  const [, hours, minutes, seconds] = /^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/.exec(span) ?? []

  return (Number(hours ?? 0) * 3600 + Number(minutes ?? 0) * 60 + Number(seconds ?? 0)) * 1000
}

/** What Antigravity's error step said; its tool steps record their own errors in other types. */
const antigravityErrorSaid = (line: JsonValue | undefined) => {
  if (!RuntimeType.isJsonObject(line) || line.source === 'USER_EXPLICIT') return undefined

  if (line.type !== 'ERROR_MESSAGE' && (line.status !== 'ERROR' || line.type === 'GENERIC')) return undefined

  return (
    [line.error, line.content].find((said): said is string => RuntimeType.isString(said) && said.trim() !== '') ?? ''
  )
}

/** Antigravity's error step, whatever stopped it; undefined for any other line. */
export const antigravityError = (line: JsonValue | undefined) => {
  const said = antigravityErrorSaid(line)?.trim()

  return said === undefined || said === '' ? undefined : said
}

/** Whether Antigravity went on past its last error: its model answered again, or a new turn began. */
export const antigravityWentOn = (line: JsonValue | undefined) =>
  RuntimeType.isJsonObject(line) &&
  (line.source === 'USER_EXPLICIT' || (line.source === 'MODEL' && line.type === 'PLANNER_RESPONSE'))

/**
 * Antigravity's error step once Google would not serve it. The reset, when it names one, counts from when the step
 * was written.
 */
export const antigravityProviderRefusal = (line: JsonValue | undefined): ProviderRefusal | undefined => {
  const said = antigravityErrorSaid(line)

  if (!RuntimeType.isJsonObject(line) || said === undefined) return undefined
  const summary = bounded(said)

  if (quotaError.test(said)) {
    const wait = antigravityWait(said)
    const at = RuntimeType.isString(line.created_at) ? Date.parse(line.created_at) : Number.NaN

    return {
      summary,
      kind: 'out_of_quota',
      ...(wait === undefined || wait <= 0 || Number.isNaN(at) ? undefined : { until: toIso(at + wait) })
    }
  }

  if (loginError.test(said)) return { summary, kind: 'login_refused' }

  return rateLimitError.test(said) ? { summary, kind: 'rate_limited', retried: true } : undefined
}

/** Antigravity's own log once it has no login, such as `error getting token source: You are not logged into Antigravity.` */
const antigravityLoggedOut = /\bnot logged in(?:to)?\b/i

/**
 * The newest provider refusal in a Harness's own log; scans from newest to oldest so trailing noise or shutdown
 * errors do not hide an HTTP 429 or login refusal. A reset it names counts from `now`, since the log's timestamps
 * carry no year or zone.
 */
export const loggedProviderRefusal = (errors: readonly string[], now: number): ProviderRefusal | undefined => {
  for (const said of errors.toReversed()) {
    const summary = bounded(said)

    if (quotaError.test(said) && !passingLimit.test(said)) {
      const wait = antigravityWait(said)

      return {
        summary,
        kind: 'out_of_quota',
        ...(wait === undefined || wait <= 0 ? undefined : { until: toIso(now + wait) })
      }
    }

    if (antigravityLoggedOut.test(said) || loginError.test(said)) return { summary, kind: 'login_refused' }
  }

  return undefined
}

/** Whether `line` is a reply of Pi's, after which an earlier provider error no longer stands. */
const piReplied = (line: JsonValue | undefined) =>
  RuntimeType.isJsonObject(line) &&
  line.type === 'message' &&
  RuntimeType.isJsonObject(line.message) &&
  line.message.role === 'assistant'

const sessionRefusals = new Map([
  ['claude', claudeProviderRefusal],
  ['codex', codexProviderRefusal],
  ['pi', piProviderRefusal],
  ['antigravity', antigravityProviderRefusal]
])

const sessionErrors = new Map([['antigravity', { said: antigravityError, wentOn: antigravityWentOn }]])

const count = (value: JsonValue | undefined) => (RuntimeType.isNumber(value) && value > 0 ? Math.floor(value) : 0)

/**
 * Adds up the usage a Harness writes in its session lines. Claude Code writes a line per content block, each with its
 * message's usage; Codex writes each turn's token count, sometimes twice, beside its running total.
 */
const tokenCounter = (harness: string) => {
  const counted = { input: 0, output: 0, cached: 0 }
  let reported = false
  let message: { readonly id: string; usage: TokenUsage } | undefined
  let codexTotal: string | undefined
  let model: string | undefined

  // Claude Code names its own lines' model `<synthetic>`, which is no model identifier.
  const ran = (named: JsonValue | undefined) => {
    const identified = RuntimeType.isString(named) ? reportedModelName(named) : undefined

    if (identified !== undefined) model = identified
  }

  const add = (usage: TokenUsage) => {
    reported = true
    counted.input += usage.input
    counted.output += usage.output
    counted.cached += usage.cached
  }

  const claude = (line: JsonObject) => {
    const { message: said } = line

    if (!RuntimeType.isJsonObject(said) || !RuntimeType.isJsonObject(said.usage)) return
    const { usage } = said
    const id = RuntimeType.isString(said.id) ? said.id : undefined

    ran(said.model)

    const spent = {
      input: count(usage.input_tokens) + count(usage.cache_creation_input_tokens),
      output: count(usage.output_tokens),
      cached: count(usage.cache_read_input_tokens)
    }

    reported = true

    if (id !== undefined && message?.id === id) {
      message.usage = spent

      return
    }

    if (message !== undefined) add(message.usage)
    message = id === undefined ? undefined : { id, usage: spent }

    if (id === undefined) add(spent)
  }

  const codex = (line: JsonObject) => {
    if (line.type === 'turn_context' && RuntimeType.isJsonObject(line.payload)) ran(line.payload.model)
    const event = line.type === 'event_msg' ? line.payload : undefined
    const info = RuntimeType.isJsonObject(event) && event.type === 'token_count' ? event.info : undefined

    if (!RuntimeType.isJsonObject(info) || !RuntimeType.isJsonObject(info.last_token_usage)) return
    const total = encodeUnknownJsonStringSync(info.total_token_usage ?? null)

    if (total === codexTotal) return
    codexTotal = total
    const last = info.last_token_usage
    const cached = count(last.cached_input_tokens)

    add({ input: Math.max(0, count(last.input_tokens) - cached), output: count(last.output_tokens), cached })
  }

  const pi = (line: JsonObject) => {
    const said = line.type === 'message' ? line.message : undefined

    if (!RuntimeType.isJsonObject(said) || said.role !== 'assistant' || !RuntimeType.isJsonObject(said.usage)) return
    const { usage } = said

    ran(said.model)

    add({
      input: count(usage.input) + count(usage.cacheWrite),
      output: count(usage.output),
      cached: count(usage.cacheRead)
    })
  }

  // Each model call is a step of its own, with its fresh input apart from what the cache served.
  const antigravity = (line: JsonObject) => {
    if (line.source !== 'MODEL' || line.type !== 'PLANNER_RESPONSE') return
    ran(line.model)
    const fields = [line.input_tokens, line.output_tokens, line.cache_read_tokens]

    if (fields.some(RuntimeType.isNumber))
      add({ input: count(line.input_tokens), output: count(line.output_tokens), cached: count(line.cache_read_tokens) })
  }

  const readers = new Map([
    ['claude', claude],
    ['codex', codex],
    ['pi', pi],
    ['antigravity', antigravity]
  ])

  const read = readers.get(harness)

  return {
    saw: (line: JsonValue | undefined) => {
      if (read !== undefined && RuntimeType.isJsonObject(line)) read(line)
    },
    /** The model the session last named. */
    model: () => model,
    tokens: (): AttemptTokens => {
      if (!reported) return 'none'

      return message === undefined
        ? { ...counted }
        : {
            input: counted.input + message.usage.input,
            output: counted.output + message.usage.output,
            cached: counted.cached + message.usage.cached
          }
    }
  }
}

/** What the lines of a subagent's session file from byte `from` say its model spent; a line too long is passed over. */
const subagentTokens = (harness: string, file: { readonly path: string; readonly confinedTo?: string }, from: number) =>
  Effect.gen(function* () {
    const counter = tokenCounter(harness)
    let pending = new Uint8Array(0)
    let overlong = false

    for (let position = from; ;) {
      const bytes = yield* readSessionRange(file, position, sliceBytes)

      if (bytes.length === 0) return counter.tokens()
      position += bytes.length
      const joined = new Uint8Array(pending.length + bytes.length)
      joined.set(pending)
      joined.set(bytes, pending.length)
      let start = 0

      for (let end = joined.indexOf(newline); end >= 0; end = joined.indexOf(newline, start)) {
        const line = overlong ? '' : new TextDecoder().decode(joined.subarray(start, end))
        overlong = false
        start = end + 1

        if (line.includes('"usage"')) counter.saw(decoded(line))
      }

      pending = joined.subarray(start)

      if (pending.length > maxLineBytes) {
        overlong = true
        pending = new Uint8Array(0)
      }

      yield* Effect.yieldNow
    }
  })

const decodeDraftedAnswer = Schema.decodeUnknownOption(Schema.Struct({ drafted: DraftedAnswer }))

/** The words of an answer `ask` returned: as given, or those of the drafted option it picked. */
const answerText = (answer: JsonValue | undefined) =>
  RuntimeType.isString(answer)
    ? answer
    : Option.getOrUndefined(
        Option.map(decodeDraftedAnswer(answer), ({ drafted }) => answerWords({ value: drafted.optionId, drafted }))
      )

/**
 * Turns a Harness's session lines into AgentEvents. What a person typed is left out: the brief is in the StepAttempt,
 * and Kitman records each steer as it delivers it.
 */
const sessionNormalizer = (harness: string) => {
  const asks = new Set<string>()

  const callEvents = (callId: string, name: string, args: JsonValue): AgentEvent[] => {
    const question = isKitmanAsk(name) && RuntimeType.isJsonObject(args) ? args.prompt : undefined

    return [
      {
        kind: 'tool_call',
        callId,
        name: name.slice(0, maxToolNameChars) || 'unnamed',
        arguments: shownArguments(args)
      },
      ...(RuntimeType.isString(question) ? [{ kind: 'question', text: bounded(question) } as const] : [])
    ]
  }

  const called = (fullCallId: string, name: string, args: JsonValue): AgentEvent[] => {
    const callId = cutId(fullCallId)
    const events = callEvents(callId, name, args)

    if (events.some(event => event.kind === 'question')) remembered(asks, callId)

    return [...events, ...filesOf(name, args)]
  }

  const answerOf = (callId: string, output: string): AgentEvent => {
    const result = decoded(output)
    const text = RuntimeType.isJsonObject(result) ? answerText(result.answer) : undefined

    return RuntimeType.isJsonObject(result) && text !== undefined
      ? {
          kind: 'answer',
          callId,
          ...(RuntimeType.isString(result.questionId)
            ? { questionId: result.questionId.slice(0, maxIdChars) }
            : undefined),
          text: bounded(text)
        }
      : { kind: 'answer', callId, text: bounded(output) }
  }

  const answered = (fullCallId: string, output: string, isError: boolean): AgentEvent[] => {
    const callId = cutId(fullCallId)

    return [
      {
        kind: 'tool_result',
        callId,
        output: bounded(output),
        ...(isError ? { isError } : undefined)
      },
      ...(asks.has(callId) && !isError ? [answerOf(callId, output)] : [])
    ]
  }

  const claude = (line: JsonObject): AgentEvent[] => {
    const message = line.message

    // Its other lines repeat messages, such as what it sent the model.
    if (line.type !== 'assistant' && line.type !== 'user') return []

    if (!RuntimeType.isJsonObject(message) || !Array.isArray(message.content)) return []

    return message.content.flatMap((block): AgentEvent[] => {
      if (!RuntimeType.isJsonObject(block)) return []

      if (line.type === 'assistant' && block.type === 'text' && RuntimeType.isString(block.text))
        return [{ kind: 'message', role: 'assistant', text: bounded(block.text) }]

      if (block.type === 'tool_use' && RuntimeType.isString(block.id) && RuntimeType.isString(block.name))
        return called(block.id, block.name, block.input ?? null)

      if (block.type === 'tool_result' && RuntimeType.isString(block.tool_use_id))
        return answered(block.tool_use_id, textOf(block.content), block.is_error === true)

      return []
    })
  }

  const codex = (line: JsonObject): AgentEvent[] => {
    const item = line.payload

    if (line.type !== 'response_item' || !RuntimeType.isJsonObject(item)) return []
    const callId = RuntimeType.isString(item.call_id) ? item.call_id : undefined

    if (item.type === 'message' && item.role === 'assistant') {
      const text = textOf(item.content)

      return text.length === 0 ? [] : [{ kind: 'message', role: 'assistant', text: bounded(text) }]
    }

    if (callId === undefined) return []

    if (item.type === 'function_call' && RuntimeType.isString(item.name))
      return called(
        callId,
        item.name,
        RuntimeType.isString(item.arguments)
          ? Option.getOrElse(decodedOption(item.arguments), () => item.arguments ?? null)
          : (item.arguments ?? null)
      )

    if (item.type === 'custom_tool_call' && RuntimeType.isString(item.name))
      return called(callId, item.name, item.input ?? null)

    if (item.type === 'function_call_output' || item.type === 'custom_tool_call_output')
      return answered(callId, textOf(item.output), false)

    return []
  }

  const pi = (line: JsonObject): AgentEvent[] => {
    const message = line.message

    if (line.type !== 'message' || !RuntimeType.isJsonObject(message)) return []

    if (message.role === 'toolResult' && RuntimeType.isString(message.toolCallId))
      return answered(message.toolCallId, textOf(message.content), message.isError === true)

    if (message.role !== 'assistant' || !Array.isArray(message.content)) return []

    return message.content.flatMap((block): AgentEvent[] => {
      if (!RuntimeType.isJsonObject(block)) return []

      if (block.type === 'text' && RuntimeType.isString(block.text))
        return [{ kind: 'message', role: 'assistant', text: bounded(block.text) }]

      if (block.type === 'toolCall' && RuntimeType.isString(block.id) && RuntimeType.isString(block.name))
        return called(block.id, block.name, block.arguments ?? null)

      return []
    })
  }

  /**
   * The Kitman calls an ended script made, each with its end, because one without it reads as still running. OpenCode
   * lists `kitman_ask` as `kitman.ask`, and no call's own output.
   */
  const scriptCalls = (scriptCallId: string, metadata: JsonValue | undefined): AgentEvent[] => {
    const listed = RuntimeType.isJsonObject(metadata) ? metadata.toolCalls : undefined
    const events: AgentEvent[] = []

    for (const [index, call] of (Array.isArray(listed) ? listed : []).entries()) {
      if (!RuntimeType.isJsonObject(call)) continue
      const { tool, status, input } = call

      if (!RuntimeType.isString(tool) || !tool.startsWith('kitman.')) continue

      if (!RuntimeType.isString(status) || !scriptCallStatuses.has(status)) continue

      if (input !== undefined && !RuntimeType.isJsonObject(input)) continue
      const callId = cutId(`${index}.${scriptCallId}`)
      const completed = status === 'completed'

      const nested: AgentEvent[] = [
        ...callEvents(callId, tool.replace('.', '_'), input ?? null),
        {
          kind: 'tool_result',
          callId,
          output: completed ? '' : status,
          ...(completed ? undefined : { isError: true })
        }
      ]

      if (events.length + nested.length > maxScriptCallEvents) break
      events.push(...nested)
    }

    return events
  }

  const opencode = (line: JsonObject): AgentEvent[] => {
    const { part, stage } = line

    if (line.role !== 'assistant' || !RuntimeType.isJsonObject(part)) return []

    if (part.type === 'text' && RuntimeType.isString(part.text))
      return [{ kind: 'message', role: 'assistant', text: bounded(part.text) }]

    const { state } = part

    if (
      part.type !== 'tool' ||
      !RuntimeType.isString(part.callID) ||
      !RuntimeType.isString(part.tool) ||
      !RuntimeType.isJsonObject(state)
    )
      return []

    const output = RuntimeType.isString(state.output)
      ? state.output
      : RuntimeType.isString(state.error)
        ? state.error
        : ''

    return [
      ...(line.callRecorded === true ? [] : called(part.callID, part.tool, state.input ?? null)),
      ...(stage === 'settled' && part.tool === opencodeScriptTool ? scriptCalls(part.callID, state.metadata) : []),
      ...(stage === 'settled' ? answered(part.callID, output, state.status === 'error') : [])
    ]
  }

  /** Antigravity's calls carry no id: a call is its step and place, and the steps after it answer them in turn. */
  const antigravityCalls: string[] = []

  const antigravity = (line: JsonObject): AgentEvent[] => {
    if (line.source !== 'MODEL') return []

    if (line.type === 'PLANNER_RESPONSE') {
      const step = RuntimeType.isNumber(line.step_index) ? line.step_index : 0
      const said = RuntimeType.isString(line.content) && line.content.trim() !== '' ? line.content : undefined

      return [
        ...(said === undefined ? [] : [{ kind: 'message', role: 'assistant', text: bounded(said) } as const]),
        ...(Array.isArray(line.tool_calls) ? line.tool_calls : []).flatMap((call, index): AgentEvent[] => {
          if (!RuntimeType.isJsonObject(call) || !RuntimeType.isString(call.name)) return []
          const args = RuntimeType.isJsonObject(call.args) ? call.args : {}
          const callId = `${step}.${index}`

          if (antigravityCalls.length >= maxOpenParts) antigravityCalls.shift()
          antigravityCalls.push(callId)

          // An MCP tool is called through one tool of its own, by its server's and tool's names.
          return call.name === 'call_mcp_tool' &&
            RuntimeType.isString(args.ServerName) &&
            RuntimeType.isString(args.ToolName)
            ? called(callId, `mcp__${args.ServerName}__${args.ToolName}`, args.Arguments ?? {})
            : called(callId, call.name, args)
        })
      ]
    }

    const callId = line.type === 'GENERIC' ? antigravityCalls.shift() : undefined

    if (callId === undefined) return []

    const output = (RuntimeType.isString(line.content) ? line.content : '').replace(
      /^(?:(?:Created|Completed) At: .*\n)+/,
      ''
    )

    return answered(callId, output, line.status === 'ERROR')
  }

  const readers = new Map([
    ['claude', claude],
    ['codex', codex],
    ['pi', pi],
    ['opencode', opencode],
    ['antigravity', antigravity]
  ])

  return (value: JsonValue | undefined): AgentEvent[] =>
    RuntimeType.isJsonObject(value) ? (readers.get(harness)?.(value) ?? []) : []
}

const isAgentEvent = Schema.is(AgentEvent)

/** An entry can wait a long time to be sent, so it holds none of the line it came from: see `ownText`. */
const ownEvent = (event: AgentEvent) => [decoded(encodeUnknownJsonStringSync(event))].filter(isAgentEvent)

type OpencodeStage = 'open' | 'running' | 'settled'

const opencodeStage = (role: JsonValue | undefined, part: JsonValue | undefined): OpencodeStage => {
  if (role !== 'assistant' || !RuntimeType.isJsonObject(part)) return 'settled'

  if (part.type === 'text')
    return RuntimeType.isJsonObject(part.time) && part.time.end !== undefined ? 'settled' : 'open'

  if (part.type !== 'tool') return 'settled'

  const status = RuntimeType.isJsonObject(part.state) ? part.state.status : undefined

  if (status === 'completed' || status === 'error') return 'settled'

  // A pending call is still streaming its input.
  return status === 'running' ? 'running' : 'open'
}

/**
 * OpenCode 2.2's stage for a part. Its text is empty until it lands whole, and later parts can appear before it does,
 * so text settles when it lands, or with the message if it never does.
 */
const opencodeV2Stage = (part: JsonValue | undefined, closed: boolean): OpencodeStage => {
  if (!RuntimeType.isJsonObject(part)) return 'settled'

  if (part.type === 'text')
    return closed || (RuntimeType.isString(part.text) && part.text.length > 0) ? 'settled' : 'open'

  if (part.type !== 'tool') return 'settled'

  const status = RuntimeType.isJsonObject(part.state) ? part.state.status : undefined

  if (status === 'completed' || status === 'error') return 'settled'

  // A streaming call is still receiving its input.
  return status === 'running' ? 'running' : 'open'
}

/** A 2.2 part in the shape the `opencode` reader takes; undefined when it gives the Transcript nothing. */
const opencodeV2Part = (part: JsonValue | undefined): JsonValue | undefined => {
  if (!RuntimeType.isJsonObject(part)) return undefined

  if (part.type === 'text') return RuntimeType.isString(part.text) && part.text.length > 0 ? part : undefined

  const { state } = part

  if (part.type !== 'tool' || !RuntimeType.isJsonObject(state)) return undefined
  const error = RuntimeType.isJsonObject(state.error) ? state.error.message : undefined

  return {
    type: 'tool',
    callID: part.id ?? null,
    tool: part.name ?? null,
    state: {
      status: state.status ?? null,
      input: state.input ?? null,
      metadata: state.metadata ?? null,
      ...(RuntimeType.isString(error) ? { error } : { output: textOf(state.content) })
    }
  }
}

/** An OpenCode database the agent can write, which only a reader process opens. */
type SandboxedSource = Exclude<TranscriptSource, { readonly kind: 'file' }> & { readonly confinedTo: string }

const sandboxed = (source: TranscriptSource): source is SandboxedSource =>
  source.kind !== 'file' && source.confinedTo !== undefined

type SessionPlace = { readonly store: OpencodeStore; readonly sought: OpencodeSought }

/**
 * Relays one agent session as numbered Transcript entries. Each is sent until Kitman acknowledges it, so a failed
 * send leaves its entries for the next; Kitman ignores a sequence number it already holds.
 */
export const transcriptRelay = (input: {
  readonly harness: string
  readonly send: TranscriptSend
  /** Lines of the session file that are already in another attempt's Transcript. */
  readonly skipLines?: number
  /** The last entry the attempt already holds, from before it was parked. */
  readonly sequence?: number
  /** When the attempt started: what its session's subagents wrote before then is another attempt's. */
  readonly startedAt?: number
  /** Takes what may not leave this machine out of the session, before any of it is cut to length. */
  readonly redact?: Redact
  /**
   * What an earlier Runner process noted of this attempt's Transcript, in the place of `skipLines` and `startedAt`: the
   * session is read again from there, and each entry gets the number it had.
   */
  readonly continues?: TranscriptJournal
  /** Notes what another process needs to go on with this Transcript, before an entry it could not read anew is sent. */
  readonly noted?: (journal: TranscriptJournal) => Effect.Effect<void>
}) => {
  const normalize = sessionNormalizer(input.harness)
  const redact: Redact = input.redact ?? (json => json)
  const tokens = tokenCounter(input.harness)
  /** Where each subagent file this attempt found already written starts being its own. */
  let subagentsFrom: Map<string, number> | undefined
  const { continues } = input
  const startedAt = continues?.startedAt ?? input.startedAt
  const skipLines = continues?.skipLines ?? input.skipLines ?? 0
  let sequence = input.sequence ?? 0
  const from = continues?.from ?? sequence
  /** The entries since `from` that the session does not hold. */
  const own = (continues?.own ?? []).filter(entry => entry.sequence <= sequence)
  /** Those of them that Kitman lacks, which are sent again in their places. */
  let ownUnsent = (continues?.own ?? []).filter(entry => entry.sequence > sequence)
  /** How many of the next entries read from the session Kitman holds already. */
  let held = Math.max(0, sequence - from - own.length)
  const numbering = Semaphore.makeUnsafe(1)
  const inTurn = <A, E, R>(effect: Effect.Effect<A, E, R>) => numbering.withPermit(effect)
  let skip = skipLines
  let position = 0
  let want = sliceBytes
  /** Inside a line too long to read, whose end is still to come. */
  let passingOver = false
  let warnedOfLongLine = false
  let warnedOfOpenParts = false
  /** Lines read but not yet recorded; an attempt's last read picks up what an interrupt left here. */
  let queued: string[] = []
  /** OpenCode rewrites a part until it settles, so these are read again; the rest are behind `recordedTo`. */
  const stages = new Map<string, OpencodeStage>()
  let recordedTo = 0
  /** The `seq` every closed 2.2 message is at or behind; the stages of the one still open are in `openMessage`. */
  let closedTo = 0
  const openMessage = new Map<number, OpencodeStage>()
  let unacknowledged: { readonly entry: TranscriptAppendEntry; readonly chars: number }[] = []
  let unsentChars = 0
  let batchLimit = batchSize
  /** When the entry at the head of what is unsent first failed with a 500. */
  let failingSince: number | undefined
  /** When the session last gained an entry, and the `ask` calls still waiting on a person. */
  let progressAt: number | undefined
  /** How far the session had got when last looked at without being read. */
  let lastSeen: number | undefined
  const asking = new Set<string>()
  let calledTool = false
  /** When the last look that found no tool call began, or the attempt before any look. */
  let uncalledAt = startedAt
  const refusedHosts = new Set<string>()
  /** OpenCode's scripts still running, which may wait on a person inside; only Kitman knows whether one does. */
  const scripts = new Set<string>()
  const activity = input.harness === 'claude' ? claudeActivity() : undefined
  let subagentsSeen: number | undefined
  let loginLost: string | undefined
  let refusal: ProviderRefusal | undefined
  let harnessError: string | undefined
  let codexLimits: JsonObject | undefined
  let usageReading: HarnessUsageReading | undefined
  /** The sandboxed database as the last whole look at it found it, which an unchanged one adds nothing to. */
  let lookedAt: string | undefined
  let stampSeen: string | undefined
  let failedAt: string | undefined
  let failedLooks = 0
  let lookedAtExtent: number | undefined
  let found: { readonly kind: 'opencode' | 'opencode_v2'; readonly id: string } | undefined
  /** How far the OpenCode session had got when its last error was read. */
  let errorReadAt: number | undefined
  /** The model OpenCode's newest assistant message named; it keeps no usage per line for `tokenCounter`. */
  let opencodeModel: string | undefined

  const namedModel = (named: string | null) => {
    const identified = named === null ? undefined : reportedModelName(named)

    if (identified !== undefined) opencodeModel = identified
  }

  /** A later refusal replaces only a retried one; model output clears either (see drain). */
  const heard = (said: ProviderRefusal | undefined) => {
    if (refusal === undefined || refusal.retried === true) refusal = said
  }

  const heardOpencode = ({ error, completedAt }: OpencodeLastError) =>
    heard(opencodeProviderRefusal(error, completedAt ?? undefined))

  const backedUp = () => unsentChars >= maxUnsentChars

  /** A session that is not being read still shows it is working by growing. */
  const sawSession = (extent: number) =>
    Effect.gen(function* () {
      if (extent !== lastSeen) progressAt = yield* Clock.currentTimeMillis
      lastSeen = extent
    })

  /** The RPC client dies on an entry it cannot encode, so one bad line would end the attempt. */
  const sendable = (events: readonly AgentEvent[]) =>
    events.flatMap(event => [redact(storable(event))].filter(isAgentEvent)).flatMap(ownEvent)

  const push = (event: AgentEvent) => {
    const entry = { sequence: ++sequence, event }
    const chars = encodeUnknownJsonStringSync(entry).length
    unacknowledged.push({ entry, chars })
    unsentChars += chars

    return entry
  }

  const pushOwnUnsent = () => {
    for (let next = ownUnsent[0]; next?.sequence === sequence + 1; next = ownUnsent[0]) {
      ownUnsent = ownUnsent.slice(1)
      own.push(push(next.event))
    }
  }

  const sawEvents = (events: readonly AgentEvent[]) =>
    Effect.gen(function* () {
      if (events.length > 0) progressAt = yield* Clock.currentTimeMillis

      for (const event of events)
        if (event.kind === 'tool_call') {
          calledTool = true

          if (waitsOnPerson(event.name)) remembered(asking, event.callId)

          if (input.harness === 'opencode' && event.name === opencodeScriptTool) remembered(scripts, event.callId)
        } else if (event.kind === 'tool_result') {
          asking.delete(event.callId)
          scripts.delete(event.callId)
        }
    })

  /** Records what the session said. */
  const record = (events: readonly AgentEvent[]) =>
    Effect.gen(function* () {
      yield* sawEvents(events)

      for (const event of sendable(events)) {
        if (held > 0) {
          held -= 1
          continue
        }

        pushOwnUnsent()
        push(event)
      }

      if (held === 0) pushOwnUnsent()
    }).pipe(inTurn)

  /** Records what the session does not hold, noted first for the process that may go on with this Transcript. */
  const recordOwn = (events: readonly AgentEvent[]) =>
    Effect.gen(function* () {
      yield* sawEvents(events)
      // Those whose places the session no longer fills go first.
      const added = [...ownUnsent.map(({ event }) => event), ...sendable(events)]

      if (input.noted !== undefined)
        yield* input.noted({
          from,
          skipLines,
          startedAt: startedAt ?? 0,
          own: [...own, ...added.map((event, index) => ({ sequence: sequence + index + 1, event }))]
        })
      ownUnsent = []
      own.push(...added.map(push))
    }).pipe(Effect.uninterruptible, inTurn)

  const isRecorded = (event: AgentEvent) => {
    const recorded = [...own, ...ownUnsent].map(entry => encodeUnknownJsonStringSync(entry.event))

    return sendable([event]).every(sent => recorded.includes(encodeUnknownJsonStringSync(sent)))
  }

  /** Records each host the session's Environment was refused, the first time it is given. */
  const recordRefusedHosts = (refused: readonly RefusedNetworkHost[]) =>
    Effect.suspend(() =>
      recordOwn(
        refused.flatMap(({ host, reason }) => {
          if (refusedHosts.has(host)) return []
          refusedHosts.add(host)

          return [{ kind: 'network_host_refused' as const, host, reason }]
        })
      )
    )

  /** The next entries to send, always at least one. */
  const nextBatch = () => {
    const batch = unacknowledged.slice(0, batchLimit)
    let total = 0
    const over = batch.findIndex(({ chars }) => (total += chars) > maxBatchChars)

    return (over < 0 ? batch : batch.slice(0, Math.max(1, over))).map(({ entry }) => entry)
  }

  const passOver = (last: number) => {
    unacknowledged = unacknowledged.filter(({ entry }) => entry.sequence > last)
    unsentChars = unacknowledged.reduce((total, { chars }) => total + chars, 0)
    failingSince = undefined
  }

  const acknowledge = (last: number) => {
    passOver(last)
    batchLimit = batchSize
  }

  /** Whether the entry the API will not take is given up now, so the ones behind it can arrive. */
  const givesUp = (error: Error, lastChance: boolean) =>
    Effect.map(Clock.currentTimeMillis, now => {
      if (lastChance || sendRefusal(error) === 'refused') return true
      failingSince ??= now

      return now - failingSince >= maxFailingMillis
    })

  const flushing = (lastChance: boolean) =>
    Effect.gen(function* () {
      for (let batch = nextBatch(); batch.length > 0; batch = nextBatch()) {
        const last = batch.at(-1)?.sequence ?? 0
        const sent = yield* Effect.result(input.send(batch))

        if (Result.isSuccess(sent)) {
          acknowledge(last)
          continue
        }

        const error = sent.failure

        if (sendRefusal(error) === undefined) {
          failingSince = undefined
          yield* Effect.logWarning('runner_transcript_unsent', sendFailure(error))

          return error
        }

        // The API stores a batch whole or not at all, so halving it finds the entry at fault and sends the rest.
        if (batch.length > 1) {
          batchLimit = Math.ceil(batch.length / 2)
          continue
        }

        if (!(yield* givesUp(error, lastChance))) {
          yield* Effect.logWarning('runner_transcript_unsent', sendFailure(error))

          return error
        }

        yield* Effect.logWarning('runner_transcript_entry_given_up', `Entry ${last}: ${sendFailure(error)}`)
        // `batchLimit` stays down: a refusal of everything then costs one send an entry, not a halving of each.
        passOver(last)
      }

      return undefined
    })

  const flush = Effect.asVoid(flushing(false))

  const sendRest = Effect.gen(function* () {
    for (let wait = firstResendMillis; ; wait = Math.min(wait * 2, longestResendMillis)) {
      const stopped = yield* flushing(false)

      if (stopped === undefined || controlFailureKind(stopped) !== 'transient') return sequence
      yield* Effect.sleep(wait)
    }
  })

  const drain = Effect.gen(function* () {
    while (queued.length > 0) {
      yield* Effect.flatMap(Clock.currentTimeMillis, now =>
        record(
          queued.splice(0, linesPerTurn).flatMap(line => {
            const value = redact(decoded(line) ?? null)
            tokens.saw(value)
            activity?.saw(value, now)

            if (input.harness === 'claude') loginLost = claudeLoginLost(value) ?? loginLost

            if (input.harness === 'codex') {
              loginLost = codexLoginLost(value) ?? loginLost
              const limits = codexRateLimits(value)

              if (limits !== undefined) {
                codexLimits = limits
                usageReading = codexUsageReading(limits, lineTimestampMs(value) ?? now) ?? usageReading
              }
            }

            const said = sessionRefusals.get(input.harness)?.(value)

            const refused =
              said?.kind === 'out_of_quota' && said.until === undefined && input.harness === 'codex'
                ? { ...said, ...codexReset(codexLimits) }
                : said

            const events = normalize(value)

            // Model output after a refusal shows the Harness got past it; a refusal line can itself be output.
            if (refused !== undefined) heard(refused)
            else if (events.length > 0 || (input.harness === 'pi' && piReplied(value))) refusal = undefined
            const errors = sessionErrors.get(input.harness)
            const errored = errors?.said(value)

            if (errored !== undefined) harnessError = errored
            else if (errors?.wentOn(value) === true) harnessError = undefined

            return events.slice(0, maxEventsPerLine)
          })
        )
      ).pipe(Effect.uninterruptible)
      yield* Effect.yieldNow
    }
  })

  /** Queues the whole lines in the next slice of the file; false once it has nothing more to give yet. */
  const take = (source: Extract<TranscriptSource, { kind: 'file' }>) =>
    Effect.gen(function* () {
      const bytes = yield* readSessionRange(source, position, want)

      if (passingOver) {
        const end = bytes.indexOf(newline)

        // A line this long is still the agent working, though it gives the Transcript nothing.
        if (bytes.length > 0) {
          progressAt = yield* Clock.currentTimeMillis
          activity?.worked(progressAt)
        }

        position += end < 0 ? bytes.length : end + 1
        passingOver = end < 0

        if (end >= 0 && skip > 0) skip -= 1

        return bytes.length > 0
      }

      const end = bytes.lastIndexOf(newline)

      if (end >= 0) {
        const lines = new TextDecoder().decode(bytes.subarray(0, end)).split('\n')
        const more = bytes.length === want
        queued = lines.slice(skip)
        skip = Math.max(0, skip - lines.length)
        position += end + 1
        want = sliceBytes

        return more
      }

      if (bytes.length < want) return false

      if (want < maxLineBytes) want *= 2
      else {
        if (!warnedOfLongLine)
          yield* Effect.logWarning(
            'runner_transcript_line_passed_over',
            `A session line at byte ${position} is ${maxLineBytes} bytes or longer, so the Transcript leaves it out`
          )
        warnedOfLongLine = true
        position += bytes.length
        passingOver = true
        want = sliceBytes
      }

      return true
    })

  const sawPart = ({ id, role, part }: { id: string; role: JsonValue | undefined; part: JsonValue | undefined }) =>
    Effect.gen(function* () {
      if (part === null && !warnedOfLongLine) {
        yield* Effect.logWarning(
          'runner_transcript_line_passed_over',
          'A session part is too long to read, so the Transcript leaves it out'
        )
        warnedOfLongLine = true
      }

      const before = stages.get(id) ?? 'open'
      const stage = opencodeStage(role, part)

      if (stage !== before)
        yield* record(
          normalize({
            role: role ?? null,
            part: redact(part ?? null),
            stage,
            callRecorded: before === 'running'
          }).slice(0, maxEventsPerLine)
        )

      if (stage === 'settled') stages.delete(id)
      else stages.set(id, stage)

      const [oldest] = stages.keys()

      if (stages.size > maxOpenParts && oldest !== undefined) {
        stages.delete(oldest)

        if (!warnedOfOpenParts)
          yield* Effect.logWarning(
            'runner_transcript_part_given_up',
            `More than ${maxOpenParts} session parts are open, so the Transcript leaves out how the oldest ones end`
          )
        warnedOfOpenParts = true
      }
    })

  const readOpenParts = (source: OpencodeStore) =>
    Effect.gen(function* () {
      for (let ids: readonly string[] = [...stages.keys()]; ids.length > 0 && !backedUp();) {
        const { parts, rest } = yield* readOpencode(source, 'parts', { ids })
        ids = rest

        for (const part of parts) yield* Effect.uninterruptible(sawPart(part))
      }
    })

  /** Records the next parts past `recordedTo`; false once it has nothing more to give yet. */
  const takeParts = (source: OpencodeStore) =>
    Effect.gen(function* () {
      const parts = yield* readOpencode(source, 'partsPast', { position: recordedTo })

      for (const part of parts) {
        yield* sawPart(part).pipe(
          Effect.andThen(
            Effect.sync(() => {
              recordedTo = part.position
            })
          ),
          Effect.uninterruptible
        )
      }

      return parts.length > 0
    })

  const sawV2Part = ({ ordinal, part }: OpencodeV2Part, closed: boolean) =>
    Effect.gen(function* () {
      const before = openMessage.get(ordinal) ?? 'open'
      const stage = opencodeV2Stage(part, closed)

      if (before === 'settled' || stage === 'open' || stage === before) return

      openMessage.set(ordinal, stage)
      yield* record(
        normalize({
          role: 'assistant',
          part: redact(opencodeV2Part(part) ?? null),
          stage,
          callRecorded: before === 'running'
        }).slice(0, maxEventsPerLine)
      )
    })

  const sawMessage = ({ seq, closed, parts }: OpencodeV2Message) =>
    Effect.gen(function* () {
      if (parts === null && !warnedOfLongLine) {
        yield* Effect.logWarning(
          'runner_transcript_line_passed_over',
          'A session message is too long to read, so the Transcript leaves it out'
        )
        warnedOfLongLine = true
      }

      for (const part of parts ?? []) yield* sawV2Part(part, closed)

      if (!closed) return

      openMessage.clear()
      // A killed script never ends, and nothing of a closed message still runs.
      scripts.clear()
      closedTo = seq
    }).pipe(Effect.uninterruptible)

  /** Records what a line of a look's answer says; false once the Transcript can take no more for now. */
  const sawFrame = (frame: OpencodeFrame) =>
    Effect.gen(function* () {
      switch (frame.kind) {
        case 'found':
          found = frame.session ?? undefined

          return true
        case 'extent':
          lookedAtExtent = frame.extent
          yield* sawSession(frame.extent)

          return true
        case 'error':
          heardOpencode(frame)

          return true
        case 'model':
          namedModel(frame.model)
          errorReadAt = lookedAtExtent

          return true
        case 'unsaid':
          yield* Effect.logWarning('runner_transcript_unread', frame.reason)

          return true
        case 'messages':
          for (const message of frame.messages) yield* sawMessage(message)
          break
        case 'open':
          for (const part of frame.parts) yield* Effect.uninterruptible(sawPart(part))
          break
        case 'past':
          for (const part of frame.parts)
            yield* sawPart(part).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  recordedTo = part.position
                })
              ),
              Effect.uninterruptible
            )
      }

      yield* flush
      yield* Effect.yieldNow

      return !backedUp()
    })

  /** The sandboxed database with its session once a look found it, and until then how to find it. */
  const sessionIn = (source: SandboxedSource) => {
    const { database, confinedTo } = source

    if (source.kind !== 'opencode_database') {
      const { kind, sessionId } = source

      return {
        store: { database, confinedTo, ...(sessionId === undefined ? undefined : { sessionId }) },
        sought: { kind }
      } satisfies SessionPlace
    }

    return found === undefined
      ? ({
          store: { database, confinedTo },
          sought: { find: { worktree: source.worktree, startedAt: source.startedAt } }
        } satisfies SessionPlace)
      : ({ store: { database, confinedTo, sessionId: found.id }, sought: { kind: found.kind } } satisfies SessionPlace)
  }

  const lookAt = (source: SandboxedSource) =>
    Effect.gen(function* () {
      const { stamp, settled } = yield* databaseStamp(source.database)
      const changed = stamp !== stampSeen
      stampSeen = stamp

      if (backedUp()) yield* flush

      // Nothing is read while the Transcript can take no more, so a database that changes shows the session working.
      if (backedUp()) {
        if (changed) progressAt = yield* Clock.currentTimeMillis

        return
      }

      if (settled && stamp === lookedAt) return
      const { store, sought } = sessionIn(source)

      const whole = yield* lookAtOpencode(
        store,
        {
          ...sought,
          closedTo,
          saidAt: errorReadAt ?? null,
          open: [...stages.keys()],
          recordedTo
        },
        sawFrame
      ).pipe(
        // An interrupted look is read again; one that keeps failing waits for the database to change.
        Effect.tapError(() =>
          Effect.sync(() => {
            failedLooks = failedAt === stamp ? failedLooks + 1 : 1
            failedAt = stamp

            if (failedLooks >= maxFailedLooks) lookedAt = stamp
          })
        )
      )

      if (whole && settled) lookedAt = stamp
    })

  /** Records the messages past `closedTo`; false once none of them closed. */
  const takeMessages = (source: OpencodeStore) =>
    Effect.gen(function* () {
      const start = closedTo

      for (const message of yield* readOpencode(source, 'messagesPast', { seq: closedTo })) yield* sawMessage(message)

      return closedTo !== start
    })

  /** What the session and its subagents' sessions spent in this attempt; OpenCode 1.x is not read for it. */
  const opencodeTokens = (source: Exclude<TranscriptSource, { readonly kind: 'file' }>) =>
    Effect.gen(function* () {
      const since = startedAt ?? 0

      if (!sandboxed(source))
        return source.kind === 'opencode_v2' ? yield* readOpencode(source, 'tokens', { since }) : 'none'

      const { store, sought } = sessionIn(source)
      let spent: AttemptTokens = 'none'

      yield* lookAtOpencode(store, { ...sought, tokensSince: since }, frame =>
        Effect.sync(() => {
          if (frame.kind === 'tokens') spent = frame.tokens

          return true
        })
      )

      return spent
    }).pipe(
      Effect.catch(error =>
        Effect.as(Effect.logWarning('runner_opencode_tokens_unread', error.message), 'none' as const)
      )
    )

  const lookedForCalls = <E, R>(look: Effect.Effect<void, E, R>) =>
    Effect.gen(function* () {
      const began = yield* Clock.currentTimeMillis
      yield* look

      if (!calledTool) uncalledAt = began
    })

  return {
    /** Records what the attempt's Runner did or saw, which the session does not hold. */
    record: recordOwn,
    /** Records `event` unless the attempt did so before, also under another process of its Runner. */
    recordOnce: (event: AgentEvent) => Effect.suspend(() => (isRecorded(event) ? Effect.void : recordOwn([event]))),
    recordRefusedHosts,
    /** Whether the session gained nothing for `millis` while no `ask` waits on a person. */
    stalledFor: (millis: number) =>
      Effect.map(
        Clock.currentTimeMillis,
        now => asking.size === 0 && progressAt !== undefined && now - progressAt >= millis
      ),
    asking: Effect.sync(() => asking.size > 0),
    /** A time before the agent's first tool call in this attempt, by which its Harness had started; undefined without one. */
    beforeFirstCall: Effect.sync(() => (calledTool ? uncalledAt : undefined)),
    scriptRunning: Effect.sync(() => scripts.size > 0),
    /** Whether a Claude session has calls running that can only wait, and nothing at work in the background. */
    onlyWaits: Effect.sync(() => activity?.onlyWaits() === true && !backedUp()),
    /** Whether a Claude session showed nothing for `millis`, or longer beside work still running, but waiting and looking. */
    idleFor: (millis: number) => Effect.map(Clock.currentTimeMillis, now => activity?.idleFor(millis, now) === true),
    /** What the Harness said, once the session has shown the API refused its login. */
    loginLost: Effect.sync(() => loginLost),
    /** Why the provider would not serve the Harness, once the session has said so. */
    refusal: Effect.sync(() => refusal),
    /** What the session's last error step said, until the Harness went on past it. */
    harnessError: Effect.sync(() => harnessError),
    /** The model the session last named, when it is a bare model identifier. */
    ranModel: Effect.sync(() => opencodeModel ?? tokens.model()),
    /** The latest rate-limit usage reading observed in the session (Codex), if any. */
    usage: Effect.sync(() => usageReading),
    /**
     * What the session's lines read so far say the model spent, past those another attempt already relayed, with what
     * its subagents' files say they spent in this attempt. OpenCode's are read from its database when asked for.
     */
    tokens: (source: TranscriptSource | undefined) =>
      Effect.gen(function* () {
        if (source !== undefined && source.kind !== 'file') return yield* opencodeTokens(source)
        const own = tokens.tokens()

        if (source?.kind !== 'file' || source.subagents === undefined) return own
        const from = subagentsFrom ?? new Map<string, number>()
        const files = (yield* subagentFiles(source)).filter(file => file.path.endsWith('.jsonl'))

        const spent = yield* Effect.forEach(files, file =>
          subagentTokens(
            input.harness,
            { path: file.path, ...(source.confinedTo === undefined ? undefined : { confinedTo: source.confinedTo }) },
            from.get(file.path) ?? 0
          ).pipe(
            Effect.catch(error =>
              Effect.as(Effect.logWarning('runner_subagent_tokens_unread', error.message), 'none' as const)
            )
          )
        )

        return tokensSpent([own, ...spent]) ?? 'none'
      }),
    /**
     * Records what the session gained since the last read and sends what is unsent: a file's whole lines, or
     * OpenCode's parts as each runs or settles. 2.2 keeps parts in their messages, so its cursor is a message and an
     * ordinal in it. `undefined` is a session not there yet.
     */
    read: (source: TranscriptSource | undefined) =>
      Effect.gen(function* () {
        if (source === undefined) return

        if (sandboxed(source)) return yield* lookAt(source)

        if (source.kind === 'opencode_v2') {
          const extent = yield* readOpencode(source, 'extent', {})
          yield* sawSession(extent)

          while (!backedUp() && (yield* takeMessages(source))) {
            yield* flush
            yield* Effect.yieldNow
          }

          if (extent !== errorReadAt) {
            heardOpencode(yield* readOpencode(source, 'lastError', { v2: true }))
            namedModel(yield* readOpencode(source, 'lastModel', { v2: true }))
          }

          errorReadAt = extent

          return
        }

        if (source.kind === 'opencode') {
          if (backedUp())
            return yield* sawSession(yield* readOpencode(source, 'partsPastCount', { position: recordedTo }))

          yield* readOpenParts(source)

          while (!backedUp() && (yield* takeParts(source))) {
            yield* flush
            yield* Effect.yieldNow
          }

          heardOpencode(yield* readOpencode(source, 'lastError', { v2: false }))
          namedModel(yield* readOpencode(source, 'lastModel', { v2: false }))

          return
        }

        yield* drain

        if (source.subagents !== undefined && subagentsFrom === undefined) {
          const earlier = (yield* subagentFiles(source)).filter(
            file => startedAt !== undefined && file.modifiedAt !== undefined && file.modifiedAt < startedAt
          )

          subagentsFrom = new Map(earlier.map(file => [file.path, file.size]))
        }

        if (backedUp() || source.subagents !== undefined) {
          const { own, subagents } = yield* sessionExtent(source)
          yield* sawSession(own + subagents)

          if (backedUp() || subagents !== subagentsSeen) activity?.worked(yield* Clock.currentTimeMillis)
          subagentsSeen = subagents
        }

        while (!backedUp() && (yield* take(source))) {
          yield* drain
          yield* flush
        }

        yield* drain
      }).pipe(
        lookedForCalls,
        Effect.catch(error => Effect.logWarning('runner_transcript_unread', error.message)),
        Effect.andThen(flush)
      ),
    flush,
    /** For the end of an attempt, when nothing unsent has another try: an entry that fails gives way to the rest at once. */
    lastFlush: Effect.asVoid(flushing(true)),
    /**
     * Sends what the attempt's end left, for as long as Kitman is only away, and gives the last sequence number used.
     * Nothing may read or record while it runs.
     */
    sendRest
  }
}

/** How many whole lines a session file holds. */
export const sessionLines = (file: { readonly path: string; readonly confinedTo?: string }) =>
  Effect.gen(function* () {
    let lines = 0

    for (let position = 0; ;) {
      const bytes = yield* readSessionRange(file, position, sliceBytes)

      if (bytes.length === 0) return lines
      position += bytes.length

      for (const byte of bytes) if (byte === newline) lines += 1
    }
  })
