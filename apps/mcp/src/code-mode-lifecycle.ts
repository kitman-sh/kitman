import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { CallToolResult } from '@modelcontextprotocol/server'
import { canonicalSha256 } from '@kitman/core'
import * as Clock from 'effect/Clock'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import * as DateTime from 'effect/DateTime'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Result from 'effect/Result'
import type { CodeModeOperationError } from './code-mode-host'

export const DefaultCodeModePauseTtlMs = 15 * 60_000

export const MaximumCodeModePauseTtlMs = 60 * 60_000

export const DefaultCodeModeSettledReplayTtlMs = 10 * 60_000

export const MaximumCodeModeSettledReplayTtlMs = 10 * 60_000

export type CodeModeExecutionOwner = {
  readonly sessionId: string
  /** Runtime/session identity used to protect MCP resume requests. */
  readonly actorDigest: string
  /** Stable human/agent authorization identity used by approval surfaces. */
  readonly approvalActorDigest?: string
  readonly delegatedToolIdentity?: string
}

export type CodeModeExecutionAction = 'accept' | 'reject' | 'decline' | 'cancel'

type CodeModeInteractionData = { readonly [field: string]: JsonValue }

export type CodeModeExecutionInteraction = {
  readonly kind: 'approval' | 'form' | 'url'
  readonly message: string
  readonly operationName?: string
  readonly args?: CodeModeInteractionData
  readonly details?: CodeModeInteractionData
  readonly requestedSchema?: CodeModeInteractionData
  readonly url?: string
  readonly approvalPolicy?: CodeModeInteractionData
}

export type CodeModeExecutionPause = {
  readonly executionId: string
  readonly status: 'waiting_for_interaction'
  readonly ttlMs: number
  readonly createdAt: string
  readonly expiresAt: string
  readonly interaction: CodeModeExecutionInteraction
}

/** Settles a pause the user did not accept. */
type CodeModeDecision<T> = (
  action: CodeModeExecutionAction,
  content: CodeModeInteractionData | undefined
) => Effect.Effect<T>

/** Resuming an accepted pause re-runs the paused code; it may need Crypto for fresh execution ids. */
type CodeModeContinuation<T> = () => Effect.Effect<T, CodeModeOperationError, SecureRandom.SecureRandom>

type CodeModeExecutionEntry<T> = {
  readonly executionId: string
  readonly owner: CodeModeExecutionOwner
  readonly ownerDigest: string
  readonly approvalActorDigest: string
  readonly actorDigest: string
  readonly interaction: CodeModeExecutionInteraction
  readonly createdAtMs: number
  readonly expiresAtMs: number
  status: 'paused' | 'resuming' | 'settled' | 'expired' | 'unknown'
  continuation?: CodeModeContinuation<T> | undefined
  onDecision?: CodeModeDecision<T> | undefined
  decisionDigest?: string | undefined
  inFlight?: Fiber.Fiber<T, CodeModeOperationError> | undefined
  settledResult?: T | undefined
  settledUntilMs?: number | undefined
  unknownReason?: string | undefined
}

export type CodeModeExecutionInspection = {
  readonly executionId: string
  readonly status: CodeModeExecutionEntry<CallToolResult>['status']
  readonly ownerDigest: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly settledUntil?: string
  readonly interaction?: CodeModeExecutionInteraction
  readonly reason?: string
}

export type CodeModeExecutionResumeResult<T> =
  | { readonly status: 'settled'; readonly executionId: string; readonly result: T; readonly replayed: boolean }
  | { readonly status: 'execution_not_found'; readonly executionId: string }
  | { readonly status: 'execution_forbidden'; readonly executionId: string }
  | { readonly status: 'execution_expired'; readonly executionId: string }
  | {
      readonly status: 'execution_unknown'
      readonly executionId: string
      readonly recovery: 'reconcile'
      readonly reason?: string
    }
  | { readonly status: 'idempotency_conflict'; readonly executionId: string }
  | { readonly status: 'invalid_action'; readonly executionId: string }

type ResumeInput = {
  readonly executionId: string
  readonly action?: CodeModeExecutionAction
  readonly content?: CodeModeInteractionData
}

export type CodeModeExecutionStore<T> = {
  readonly pause: (input: {
    readonly owner: CodeModeExecutionOwner
    readonly interaction: CodeModeExecutionInteraction
    readonly continuation: CodeModeContinuation<T>
    readonly onDecision: CodeModeDecision<T>
  }) => Effect.Effect<CodeModeExecutionPause, never, SecureRandom.SecureRandom>
  readonly resume: (
    input: ResumeInput & { readonly owner: CodeModeExecutionOwner }
  ) => Effect.Effect<CodeModeExecutionResumeResult<T>, never, SecureRandom.SecureRandom>
  readonly resumeForActor: (
    input: ResumeInput & { readonly actorDigest: string }
  ) => Effect.Effect<CodeModeExecutionResumeResult<T>, never, SecureRandom.SecureRandom>
  readonly listForActor: (actorDigest: string) => Effect.Effect<readonly CodeModeExecutionInspection[]>
  readonly markUnknown: (input: {
    readonly owner: CodeModeExecutionOwner
    readonly executionId: string
    readonly reason: string
  }) => boolean
  readonly inspect: (executionId: string) => Effect.Effect<CodeModeExecutionInspection | undefined>
  readonly sweep: Effect.Effect<void>
}

export type CodeModeMcpExecutionStore = CodeModeExecutionStore<CallToolResult>

export type CreateCodeModeExecutionStoreOptions = {
  readonly pauseTtlMs?: number
  readonly settledReplayTtlMs?: number
  readonly idFactory?: () => string
  readonly maxEntries?: number
}

export function createCodeModeExecutionStore<T = CallToolResult>(
  options: CreateCodeModeExecutionStoreOptions = {}
): CodeModeExecutionStore<T> {
  const pauseTtlMs = boundedTtl(options.pauseTtlMs ?? DefaultCodeModePauseTtlMs, 'pauseTtlMs')

  const settledReplayTtlMs = boundedTtl(
    options.settledReplayTtlMs ?? DefaultCodeModeSettledReplayTtlMs,
    'settledReplayTtlMs',
    MaximumCodeModeSettledReplayTtlMs
  )

  const nextId =
    options.idFactory === undefined
      ? Effect.flatMap(SecureRandom.SecureRandom, random => random.uuidV4())
      : Effect.sync(options.idFactory)

  const maxEntries = positiveInteger(options.maxEntries ?? 256, 'maxEntries')
  const entries = new Map<string, CodeModeExecutionEntry<T>>()

  const sweep = Effect.gen(function* () {
    const current = yield* Clock.currentTimeMillis

    for (const entry of entries.values()) {
      if (entry.status === 'paused' && current >= entry.expiresAtMs) {
        expire(entry)
        continue
      }

      if (entry.status === 'settled' && entry.settledUntilMs !== undefined && current >= entry.settledUntilMs) {
        entry.status = 'expired'
        entry.settledResult = undefined
        entry.continuation = undefined
        entry.onDecision = undefined
      }
    }

    if (entries.size <= maxEntries) return

    for (const [executionId, entry] of entries) {
      if (entries.size <= maxEntries) break

      if (entry.status === 'settled' || entry.status === 'expired' || entry.status === 'unknown')
        entries.delete(executionId)
    }

    while (entries.size > maxEntries) {
      const executionId = entries.keys().next().value

      if (!RuntimeType.isString(executionId)) break
      const entry = entries.get(executionId)

      if (entry !== undefined && (entry.status === 'paused' || entry.status === 'resuming'))
        markUnknownEntry(entry, 'store_capacity')
      entries.delete(executionId)
    }
  })

  const pause: CodeModeExecutionStore<T>['pause'] = input =>
    Effect.gen(function* () {
      yield* sweep
      const createdAtMs = yield* Clock.currentTimeMillis
      const executionId = yield* nextId

      if (executionId.length === 0) return yield* Effect.die(new TypeError('Code Mode execution id must be non-empty'))
      const expiresAtMs = createdAtMs + pauseTtlMs

      const entry: CodeModeExecutionEntry<T> = {
        executionId,
        owner: input.owner,
        ownerDigest: ownerDigest(input.owner),
        approvalActorDigest: input.owner.approvalActorDigest ?? input.owner.actorDigest,
        actorDigest: input.owner.actorDigest,
        interaction: safeInteraction(input.interaction),
        createdAtMs,
        expiresAtMs,
        status: 'paused',
        continuation: input.continuation,
        onDecision: input.onDecision
      }

      entries.set(executionId, entry)
      yield* sweep

      return pauseValue(entry, pauseTtlMs)
    })

  const unknownResult = (executionId: string, reason?: string): CodeModeExecutionResumeResult<T> => ({
    status: 'execution_unknown',
    executionId,
    recovery: 'reconcile',
    ...(reason === undefined ? undefined : { reason })
  })

  const awaitInFlight = Effect.fnUntraced(function* (
    entry: CodeModeExecutionEntry<T>,
    inFlight: Fiber.Fiber<T, CodeModeOperationError>,
    failureReason: string | undefined
  ) {
    const outcome = yield* Effect.result(Fiber.join(inFlight))

    if (Result.isFailure(outcome)) {
      if (failureReason !== undefined) markUnknownEntry(entry, failureReason)

      return unknownResult(entry.executionId, entry.unknownReason ?? failureReason ?? 'continuation_failed')
    }

    if (readEntryStatus(entry) === 'unknown') return unknownResult(entry.executionId, entry.unknownReason)

    if (readEntryStatus(entry) === 'settled')
      return { status: 'settled', executionId: entry.executionId, result: outcome.success, replayed: false } as const

    if (entry.status !== 'resuming' || entry.inFlight !== inFlight) return unknownResult(entry.executionId)

    if (failureReason !== undefined) yield* settle(entry, outcome.success)

    return { status: 'settled', executionId: entry.executionId, result: outcome.success, replayed: false } as const
  })

  const resume: CodeModeExecutionStore<T>['resume'] = input =>
    Effect.gen(function* () {
      yield* sweep
      const entry = entries.get(input.executionId)

      if (entry === undefined) return { status: 'execution_not_found', executionId: input.executionId } as const

      if (entry.ownerDigest !== ownerDigest(input.owner))
        return { status: 'execution_forbidden', executionId: input.executionId } as const

      if (entry.status === 'unknown') return unknownResult(input.executionId, entry.unknownReason)

      if (entry.status === 'expired') return { status: 'execution_expired', executionId: input.executionId } as const

      if (entry.status === 'settled') return yield* settledResume(entry, input)

      if (entry.status === 'resuming') {
        if (entry.decisionDigest !== resumeDigest(input.action, input.content))
          return { status: 'idempotency_conflict', executionId: input.executionId } as const
        const inFlight = entry.inFlight

        if (inFlight === undefined) return unknownResult(input.executionId)

        return yield* awaitInFlight(entry, inFlight, undefined)
      }

      const action = input.action

      if (action === undefined || !isExecutionAction(action))
        return { status: 'invalid_action', executionId: input.executionId } as const

      const continuation = entry.continuation
      const onDecision = entry.onDecision

      if (continuation === undefined || onDecision === undefined) {
        markUnknownEntry(entry, 'continuation_unavailable')

        return unknownResult(input.executionId, 'continuation_unavailable')
      }

      entry.status = 'resuming'
      entry.decisionDigest = resumeDigest(action, input.content)

      const inFlight = yield* Effect.forkDetach(
        action === 'accept' ? continuation() : onDecision(action, input.content)
      )

      entry.inFlight = inFlight

      return yield* awaitInFlight(entry, inFlight, action === 'accept' ? 'continuation_failed' : 'decision_failed')
    })

  const resumeForActor: CodeModeExecutionStore<T>['resumeForActor'] = input =>
    Effect.gen(function* () {
      yield* sweep
      const entry = entries.get(input.executionId)

      if (entry === undefined) return { status: 'execution_not_found', executionId: input.executionId } as const

      if (entry.approvalActorDigest !== input.actorDigest)
        return { status: 'execution_forbidden', executionId: input.executionId } as const

      return yield* resume({
        owner: entry.owner,
        executionId: input.executionId,
        ...(input.action === undefined ? undefined : { action: input.action }),
        ...(input.content === undefined ? undefined : { content: input.content })
      })
    })

  const listForActor = (actorDigest: string) =>
    sweep.pipe(
      Effect.map(() =>
        [...entries.values()].flatMap(entry =>
          entry.approvalActorDigest === actorDigest && entry.status === 'paused' ? [inspection(entry)] : []
        )
      )
    )

  const markUnknown = (input: {
    readonly owner: CodeModeExecutionOwner
    readonly executionId: string
    readonly reason: string
  }) => {
    const entry = entries.get(input.executionId)

    if (entry === undefined || entry.ownerDigest !== ownerDigest(input.owner)) return false

    if (entry.status === 'settled' || entry.status === 'expired' || entry.status === 'unknown') return false
    markUnknownEntry(entry, input.reason)

    return true
  }

  const inspect = (executionId: string) =>
    sweep.pipe(
      Effect.map(() => {
        const entry = entries.get(executionId)

        return entry === undefined ? undefined : inspection(entry)
      })
    )

  return { pause, resume, resumeForActor, listForActor, markUnknown, inspect, sweep }

  function inspection(entry: CodeModeExecutionEntry<T>): CodeModeExecutionInspection {
    return {
      executionId: entry.executionId,
      status: entry.status,
      ownerDigest: entry.ownerDigest,
      createdAt: isoString(entry.createdAtMs),
      expiresAt: isoString(entry.expiresAtMs),
      ...(entry.settledUntilMs === undefined ? undefined : { settledUntil: isoString(entry.settledUntilMs) }),
      ...(entry.status === 'paused' || entry.status === 'resuming' ? { interaction: entry.interaction } : undefined),
      ...(entry.unknownReason === undefined ? undefined : { reason: entry.unknownReason })
    }
  }

  function expire(entry: CodeModeExecutionEntry<T>) {
    entry.status = 'expired'
    entry.continuation = undefined
    entry.onDecision = undefined
  }

  function settle(entry: CodeModeExecutionEntry<T>, result: T) {
    return Clock.currentTimeMillis.pipe(
      Effect.map(now => {
        entry.status = 'settled'
        entry.settledResult = result
        entry.settledUntilMs = now + settledReplayTtlMs
        entry.continuation = undefined
        entry.onDecision = undefined
        entry.inFlight = undefined
      })
    )
  }

  function settledResume(
    entry: CodeModeExecutionEntry<T>,
    input: ResumeInput
  ): Effect.Effect<CodeModeExecutionResumeResult<T>> {
    return Clock.currentTimeMillis.pipe(
      Effect.map((now): CodeModeExecutionResumeResult<T> => {
        if (entry.settledResult === undefined || entry.settledUntilMs === undefined || now >= entry.settledUntilMs) {
          entry.status = 'expired'
          entry.settledResult = undefined

          return { status: 'execution_expired', executionId: input.executionId }
        }

        const digest = resumeDigest(input.action, input.content)
        const isImplicitReplay = input.action === undefined && input.content === undefined

        if (!isImplicitReplay && digest !== entry.decisionDigest)
          return { status: 'idempotency_conflict', executionId: input.executionId }

        return { status: 'settled', executionId: input.executionId, result: entry.settledResult, replayed: true }
      })
    )
  }
}

function isoString(epochMillis: number) {
  return DateTime.formatIso(DateTime.makeUnsafe(epochMillis))
}

function pauseValue<T>(entry: CodeModeExecutionEntry<T>, ttlMs: number): CodeModeExecutionPause {
  return {
    executionId: entry.executionId,
    status: 'waiting_for_interaction',
    ttlMs,
    createdAt: isoString(entry.createdAtMs),
    expiresAt: isoString(entry.expiresAtMs),
    interaction: entry.interaction
  }
}

function safeInteraction(interaction: CodeModeExecutionInteraction): CodeModeExecutionInteraction {
  return {
    kind: interaction.kind,
    message: interaction.message,
    ...(interaction.operationName === undefined ? undefined : { operationName: interaction.operationName }),
    ...(interaction.args === undefined ? undefined : { args: safeArgumentSummary(interaction.args) }),
    ...(interaction.details === undefined ? undefined : { details: cloneSafe(interaction.details) }),
    ...(interaction.requestedSchema === undefined
      ? undefined
      : { requestedSchema: cloneSafe(interaction.requestedSchema) }),
    ...(interaction.url === undefined ? undefined : { url: safeUrl(interaction.url) }),
    ...(interaction.approvalPolicy === undefined
      ? undefined
      : { approvalPolicy: cloneSafe(interaction.approvalPolicy) })
  }
}

function safeArgumentSummary(args: CodeModeInteractionData) {
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [
      key,
      sensitiveArgumentKey(key) ? '<redacted>' : safeArgumentValue(value)
    ])
  )
}

function safeArgumentValue<ValueType>(value: ValueType): JsonValue {
  if (RuntimeType.isString(value)) return value.length > 120 ? `${value.slice(0, 119)}…` : value

  if (RuntimeType.isNumber(value)) return Number(value)

  if (RuntimeType.isBoolean(value)) return Boolean(value)

  if (value === null) return null

  if (Array.isArray(value)) return `[${value.length} items]`

  if (RuntimeType.isObject(value) && value !== null) return `{${Object.keys(value).slice(0, 5).join(', ')}}`

  return RuntimeType.kindOf(value)
}

function sensitiveArgumentKey(key: string) {
  return /(?:password|token|secret|private[_-]?key|api[_-]?key|authorization|cookie|credential|url|uri)/iu.test(key)
}

function safeUrl(value: string) {
  try {
    const url = new URL(value)

    return `${url.origin}${url.pathname}`
  } catch {
    return value.slice(0, 120)
  }
}

function cloneSafe<T>(value: T): T {
  try {
    return structuredClone(value)
  } catch {
    return value
  }
}

function ownerDigest(owner: CodeModeExecutionOwner) {
  return canonicalSha256({
    sessionId: owner.sessionId,
    actorDigest: owner.actorDigest,
    ...(owner.approvalActorDigest === undefined ? undefined : { approvalActorDigest: owner.approvalActorDigest }),
    ...(owner.delegatedToolIdentity === undefined ? undefined : { delegatedToolIdentity: owner.delegatedToolIdentity })
  })
}

function resumeDigest(action: CodeModeExecutionAction | undefined, content: CodeModeInteractionData | undefined) {
  return canonicalSha256({
    action: action === 'decline' ? 'reject' : (action ?? null),
    content: content ?? null
  })
}

function readEntryStatus<T>(entry: CodeModeExecutionEntry<T>): CodeModeExecutionEntry<T>['status'] {
  return entry.status
}

function markUnknownEntry<T>(entry: CodeModeExecutionEntry<T>, reason: string) {
  entry.status = 'unknown'
  entry.unknownReason = safeReason(reason)
  entry.continuation = undefined
  entry.onDecision = undefined
  entry.inFlight = undefined
}

function safeReason(reason: string) {
  return (
    reason
      .replace(/[\p{C}\s]+/gu, ' ')
      .trim()
      .slice(0, 120) || 'unknown'
  )
}

function isExecutionAction(value: string): value is CodeModeExecutionAction {
  return value === 'accept' || value === 'reject' || value === 'decline' || value === 'cancel'
}

function boundedTtl(value: number, label: string, maximum = MaximumCodeModePauseTtlMs) {
  if (!Number.isFinite(value) || value <= 0 || value > maximum)
    throw new Error(`${label} must be between 1 and ${maximum} milliseconds.`)

  return Math.floor(value)
}

function positiveInteger(value: number, label: string) {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${label} must be a positive integer.`)

  return value
}
