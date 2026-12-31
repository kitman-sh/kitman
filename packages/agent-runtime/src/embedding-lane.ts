import type {
  EmbeddingClaimInput,
  EmbeddingClaimResult,
  EmbeddingClaimUnit,
  EmbeddingCompleteInput,
  EmbeddingCompleteResult,
  EmbeddingErrorReport,
  EmbeddingRefusedItem,
  EmbeddingResultItem,
  EmbeddingUsageReport,
  RunnerEmbedderReport
} from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Cause from 'effect/Cause'
import * as Clock from 'effect/Clock'
import * as Config from 'effect/Config'
import * as Data from 'effect/Data'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import type * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import type { EmbedderConfigEntry, EmbedderDetectionEntry } from './embedder-detection'
import { optionalEnv } from './env'
import { controlFailureKind, IdleRecheck, type ReplicaSignals } from './runner-replica'

export const RunnerEmbeddingConcurrencyEnv = 'KITMAN_RUNNER_EMBEDDING_CONCURRENCY'

export const DefaultEmbeddingConcurrency = 1

const maxReasonLength = 500

const defaultRequestTimeout = Duration.seconds(30)

const defaultRateLimitBackoffBaseMs = 5_000

const maxRateLimitBackoffMs = 300_000

const defaultErrorBackoffBaseMs = 1_000

const maxErrorBackoffMs = 30_000

const EmbeddingsResponsePayload = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      index: Schema.optionalKey(Schema.Int),
      embedding: Schema.Array(Schema.Finite)
    })
  ),
  usage: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        prompt_tokens: Schema.optionalKey(Schema.NullOr(Schema.Finite))
      })
    )
  )
})

const ErrorBodyPayload = Schema.Struct({
  error: Schema.optionalKey(
    Schema.Union([
      Schema.String,
      Schema.Struct({
        message: Schema.optionalKey(Schema.String),
        code: Schema.optionalKey(Schema.Union([Schema.String, Schema.Finite])),
        type: Schema.optionalKey(Schema.String)
      })
    ])
  ),
  message: Schema.optionalKey(Schema.String)
})

const decodeEmbeddingsResponse = Schema.decodeUnknownOption(EmbeddingsResponsePayload)

const decodeErrorBody = Schema.decodeUnknownOption(ErrorBodyPayload)

const tooLargePattern =
  /too large|too many (?:inputs|tokens|items)|maximum context length|context length|exceeds.*(?:max|limit|maximum)|payload.*limit|batch size|token limit|input.*length|max_tokens/i

/** Reads `KITMAN_RUNNER_EMBEDDING_CONCURRENCY` if set to a positive integer, else `DefaultEmbeddingConcurrency` (1). */
export const embeddingConcurrencyFromEnv = Config.String(RunnerEmbeddingConcurrencyEnv).pipe(
  Config.option,
  Effect.map(value => {
    if (Option.isNone(value)) return DefaultEmbeddingConcurrency
    const trimmed = value.value.trim()

    if (!/^\d+$/u.test(trimmed)) return DefaultEmbeddingConcurrency
    const parsed = Number(trimmed)

    return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : DefaultEmbeddingConcurrency
  })
)

/**
 * Parses an HTTP `Retry-After` header (delta-seconds or HTTP-date) into milliseconds from `nowMs`,
 * falling back to `fallbackMs` when absent or invalid.
 */
export const parseRetryAfterMs = (header: string | undefined, nowMs: number, fallbackMs: number): number => {
  if (header === undefined) return fallbackMs
  const trimmed = header.trim()

  if (trimmed.length === 0) return fallbackMs

  if (/^\d+(?:\.\d+)?$/u.test(trimmed)) {
    const seconds = Number(trimmed)

    if (Number.isFinite(seconds) && seconds >= 0) return Math.min(Math.ceil(seconds * 1_000), maxRateLimitBackoffMs)
  }

  const timestamp = Date.parse(trimmed)

  if (Number.isFinite(timestamp)) return Math.min(Math.max(0, timestamp - nowMs), maxRateLimitBackoffMs)

  return fallbackMs
}

/** Strips secrets, bearer tokens, URLs, and input text before any reason is reported or logged. */
export const sanitizeEmbeddingReason = (
  message: string,
  options: { readonly secret?: string; readonly texts?: readonly string[] } = {}
): string => {
  let safe = message

  if (options.secret !== undefined && options.secret.length > 0) safe = safe.replaceAll(options.secret, '[redacted]')

  if (options.texts !== undefined) {
    for (const text of options.texts) {
      if (text.length >= 6) safe = safe.replaceAll(text, '[text]')
    }
  }

  safe = safe
    .replaceAll(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replaceAll(/https?:\/\/\S+/gi, '[url]')
    .replaceAll(
      /(^|[\s"'(=:])(?:file:\/\/[^\s"')]+|~[\\/][^\s"')]*|[A-Za-z]:[\\/][^\s"')]*|\.\.?[\\/][^\s"')]*|\/[^\s"')]+)/gi,
      '$1[path]'
    )
    .trim()

  return (safe.length > 0 ? safe : 'Embedding request failed').slice(0, maxReasonLength)
}

const extractErrorMessage = (rawBody: string): string => {
  const trimmed = rawBody.trim()

  if (trimmed.length === 0) return ''

  const parsedJson = decodeJsonStringOption(trimmed)

  if (Option.isSome(parsedJson)) {
    const body = decodeErrorBody(parsedJson.value)

    if (Option.isSome(body)) {
      if (RuntimeType.isString(body.value.error) && body.value.error.trim().length > 0) return body.value.error

      if (RuntimeType.isJsonObject(body.value.error)) {
        if (body.value.error.message !== undefined && body.value.error.message.trim().length > 0)
          return body.value.error.message
      }

      if (body.value.message !== undefined && body.value.message.trim().length > 0) return body.value.message
    }
  }

  return trimmed
}

const isTooLargeResponse = (status: number, message: string): boolean => {
  if (status === 413) return true

  if (status === 400 || status === 422) return tooLargePattern.test(message)

  return false
}

export type EmbeddingBatchOutcome = Data.TaggedEnum<{
  Ok: {
    readonly vectors: readonly (readonly number[])[]
    /** Present only when the response included `usage.prompt_tokens` as a finite non-negative integer. */
    readonly promptTokens: number | undefined
  }
  TooLarge: {
    readonly reason: string
  }
  RateLimited: {
    readonly reason: string
    readonly retryAfterHeader: string | undefined
  }
  Unavailable: {
    readonly reason: string
  }
}>

const EmbeddingBatchOutcome = Data.taggedEnum<EmbeddingBatchOutcome>()

class EmbeddingRequestTimeout extends Data.TaggedError('EmbeddingRequestTimeout') {
  override get message() {
    return 'Embedding request timed out'
  }
}

export type OpenAiEmbeddingClient = {
  readonly entry: EmbedderConfigEntry
  readonly embed: (inputs: readonly string[]) => Effect.Effect<EmbeddingBatchOutcome>
}

export type CreateOpenAiEmbeddingClientOptions = {
  readonly httpClient: HttpClient.HttpClient
  readonly readEnv?: (name: string) => Effect.Effect<string | undefined>
  readonly timeout?: Duration.Input
}

const orderVectors = (
  data: readonly { readonly index?: number; readonly embedding: readonly number[] }[],
  expectedCount: number
): readonly (readonly number[])[] | undefined => {
  if (data.length !== expectedCount) return undefined

  const indexedCount = data.filter(item => item.index !== undefined).length

  if (indexedCount === 0) return data.map(item => item.embedding)

  if (indexedCount !== expectedCount) return undefined

  const ordered: (readonly number[] | undefined)[] = Array.from({ length: expectedCount })

  for (const item of data) {
    const index = item.index

    if (
      index === undefined ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= expectedCount ||
      ordered[index] !== undefined
    )
      return undefined
    ordered[index] = item.embedding
  }

  const result: (readonly number[])[] = []

  for (const vector of ordered) {
    if (vector === undefined) return undefined
    result.push(vector)
  }

  return result
}

const validateVectorDimensions = (
  vectors: readonly (readonly number[])[],
  expectedDimensions: number
): string | undefined => {
  for (const vector of vectors) {
    if (vector.length === 0) return 'Endpoint returned an empty embedding vector'

    if (!Number.isInteger(expectedDimensions) || expectedDimensions <= 0 || vector.length !== expectedDimensions) {
      return `Endpoint returned embedding vector with ${vector.length} dimensions, expected ${expectedDimensions}`
    }
  }

  return undefined
}

/** One OpenAI-compatible client per configured embedder entry, calling `POST /v1/embeddings` via Effect `HttpClient`. */
export const createOpenAiEmbeddingClient = (
  entry: EmbedderConfigEntry,
  options: CreateOpenAiEmbeddingClientOptions
): OpenAiEmbeddingClient => {
  const readEnv = options.readEnv ?? optionalEnv
  const timeout = options.timeout ?? defaultRequestTimeout

  return {
    entry,
    embed: inputs =>
      Effect.gen(function* () {
        if (inputs.length === 0) return EmbeddingBatchOutcome.Ok({ vectors: [], promptTokens: 0 })

        let apiKey: string | undefined

        if (entry.apiKeyEnv !== undefined) {
          const envValue = yield* readEnv(entry.apiKeyEnv)

          if (envValue === undefined || envValue.trim().length === 0) {
            return EmbeddingBatchOutcome.Unavailable({
              reason: sanitizeEmbeddingReason(`Environment variable ${entry.apiKeyEnv} is not set`)
            })
          }

          apiKey = envValue
        }

        const baseRequest = HttpClientRequest.post(entry.embeddingsUrl).pipe(
          HttpClientRequest.setHeader('content-type', 'application/json'),
          HttpClientRequest.bodyJsonUnsafe({ model: entry.model, input: [...inputs] })
        )

        const request =
          apiKey === undefined
            ? baseRequest
            : HttpClientRequest.setHeader(baseRequest, 'authorization', `Bearer ${apiKey}`)

        const response = yield* options.httpClient.execute(request).pipe(
          Effect.timeoutOrElse({
            duration: timeout,
            orElse: () => Effect.fail(new EmbeddingRequestTimeout())
          }),
          Effect.map(value => ({ ok: true as const, value })),
          Effect.catch(error =>
            Effect.succeed({
              ok: false as const,
              reason: sanitizeEmbeddingReason(error instanceof Error ? error.message : String(error), {
                ...(apiKey === undefined ? undefined : { secret: apiKey }),
                texts: inputs
              })
            })
          )
        )

        if (!response.ok) return EmbeddingBatchOutcome.Unavailable({ reason: response.reason })

        const res = response.value

        if (res.status < 200 || res.status >= 300) {
          const rawBody = yield* res.text.pipe(Effect.orElseSucceed(() => ''))
          const extracted = extractErrorMessage(rawBody)

          const reason = sanitizeEmbeddingReason(
            extracted.length > 0 ? extracted : `Endpoint returned HTTP ${res.status}`,
            {
              ...(apiKey === undefined ? undefined : { secret: apiKey }),
              texts: inputs
            }
          )

          if (res.status === 429) {
            return EmbeddingBatchOutcome.RateLimited({
              reason,
              retryAfterHeader: res.headers['retry-after']
            })
          }

          if (res.status === 401 || res.status === 403) {
            return EmbeddingBatchOutcome.Unavailable({ reason })
          }

          if (isTooLargeResponse(res.status, extracted)) {
            return EmbeddingBatchOutcome.TooLarge({ reason })
          }

          return EmbeddingBatchOutcome.Unavailable({ reason })
        }

        const jsonResult = yield* res.json.pipe(
          Effect.map(value => ({ ok: true as const, value })),
          Effect.orElseSucceed(() => ({ ok: false as const }))
        )

        if (!jsonResult.ok) {
          return EmbeddingBatchOutcome.Unavailable({ reason: 'Endpoint returned invalid JSON' })
        }

        const parsed = decodeEmbeddingsResponse(jsonResult.value)

        if (Option.isNone(parsed)) {
          return EmbeddingBatchOutcome.Unavailable({ reason: 'Endpoint returned an invalid embeddings payload' })
        }

        const vectors = orderVectors(parsed.value.data, inputs.length)

        if (vectors === undefined) {
          return EmbeddingBatchOutcome.Unavailable({ reason: 'Endpoint returned invalid embedding indices or count' })
        }

        const rawPromptTokens = parsed.value.usage?.prompt_tokens

        const promptTokens =
          rawPromptTokens !== undefined &&
          rawPromptTokens !== null &&
          Number.isInteger(rawPromptTokens) &&
          rawPromptTokens >= 0
            ? rawPromptTokens
            : undefined

        return EmbeddingBatchOutcome.Ok({ vectors, promptTokens })
      })
  }
}

type SliceInputItem = {
  readonly sourceType: string
  readonly sourceId: string
  readonly sliceId: string
  readonly text: string
}

export type EmbeddingExecutionResult = {
  readonly complete: EmbeddingCompleteInput
  readonly retryAfterHeader?: string | undefined
}

const sourceKey = (sourceType: string, sourceId: string) => `${sourceType}\0${sourceId}`

const computeUsage = (
  sawSuccess: boolean,
  sawMissingUsage: boolean,
  totalPromptTokens: number
): EmbeddingUsageReport | null => (sawSuccess && !sawMissingUsage ? { inputTokens: totalPromptTokens } : null)

/** Executes one claimed embedding Work Unit against its space's OpenAI-compatible client with batching and halving. */
export const executeEmbeddingUnit = (
  unit: EmbeddingClaimUnit,
  client: OpenAiEmbeddingClient
): Effect.Effect<EmbeddingExecutionResult> =>
  Effect.gen(function* () {
    const maxBatch = Math.max(1, client.entry.maxInputs)

    if (unit.purpose === 'query') {
      const query = unit.query

      if (query === undefined) {
        return {
          complete: {
            unitId: unit.id,
            fencingToken: unit.fencingToken,
            results: [],
            refused: [],
            usage: null,
            error: { code: 'unavailable', reason: 'Query embedding unit is missing query text' }
          }
        }
      }

      const outcome = yield* client.embed([query])

      return Match.value(outcome).pipe(
        Match.tags({
          Ok: ok => {
            const vector = ok.vectors[0]

            if (vector === undefined) {
              return {
                complete: {
                  unitId: unit.id,
                  fencingToken: unit.fencingToken,
                  results: [],
                  refused: [],
                  usage: null,
                  error: { code: 'unavailable' as const, reason: 'Endpoint returned no vector for query' }
                }
              }
            }

            const dimensionError = validateVectorDimensions([vector], unit.dimensions)

            if (dimensionError !== undefined) {
              return {
                complete: {
                  unitId: unit.id,
                  fencingToken: unit.fencingToken,
                  results: [],
                  refused: [],
                  usage: null,
                  error: { code: 'unavailable' as const, reason: sanitizeEmbeddingReason(dimensionError) }
                }
              }
            }

            return {
              complete: {
                unitId: unit.id,
                fencingToken: unit.fencingToken,
                results: [{ sourceType: 'query', sourceId: unit.id, sliceId: 'query', vector: [...vector] }],
                refused: [],
                usage: ok.promptTokens === undefined ? null : { inputTokens: ok.promptTokens }
              }
            }
          },
          RateLimited: limited => ({
            complete: {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results: [],
              refused: [],
              usage: null,
              error: { code: 'rate_limited' as const, reason: limited.reason }
            },
            retryAfterHeader: limited.retryAfterHeader
          }),
          TooLarge: tooLarge => ({
            complete: {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results: [],
              refused: [],
              usage: null,
              error: { code: 'too_large' as const, reason: tooLarge.reason }
            }
          }),
          Unavailable: unavailable => ({
            complete: {
              unitId: unit.id,
              fencingToken: unit.fencingToken,
              results: [],
              refused: [],
              usage: null,
              error: { code: 'unavailable' as const, reason: unavailable.reason }
            }
          })
        }),
        Match.exhaustive
      )
    }

    const items: SliceInputItem[] = []

    for (const source of unit.sources ?? []) {
      for (const slice of source.slices) {
        items.push({
          sourceType: source.sourceType,
          sourceId: source.sourceId,
          sliceId: slice.sliceId,
          text: slice.text
        })
      }
    }

    if (items.length === 0) {
      return {
        complete: {
          unitId: unit.id,
          fencingToken: unit.fencingToken,
          results: [],
          refused: [],
          usage: null
        }
      }
    }

    const results: EmbeddingResultItem[] = []
    const refusedBySource = new Map<string, EmbeddingRefusedItem>()
    let sawSuccess = false
    let sawMissingUsage = false
    let totalPromptTokens = 0

    type FatalError = {
      readonly error: EmbeddingErrorReport
      readonly retryAfterHeader?: string | undefined
    }

    const runBatch = (batch: readonly SliceInputItem[]): Effect.Effect<FatalError | undefined> =>
      Effect.gen(function* () {
        const outcome = yield* client.embed(batch.map(item => item.text))

        return yield* Match.value(outcome).pipe(
          Match.tags({
            Ok: ok =>
              Effect.sync(() => {
                const dimensionError = validateVectorDimensions(ok.vectors, unit.dimensions)

                if (dimensionError !== undefined) {
                  return {
                    error: { code: 'unavailable' as const, reason: sanitizeEmbeddingReason(dimensionError) }
                  }
                }

                sawSuccess = true

                if (ok.promptTokens === undefined) sawMissingUsage = true
                else totalPromptTokens += ok.promptTokens

                for (const [index, item] of batch.entries()) {
                  const vector = ok.vectors[index]

                  if (vector !== undefined) {
                    results.push({
                      sourceType: item.sourceType,
                      sourceId: item.sourceId,
                      sliceId: item.sliceId,
                      vector: [...vector]
                    })
                  }
                }

                return undefined
              }),
            TooLarge: tooLarge =>
              Effect.gen(function* () {
                if (batch.length === 1) {
                  const [item] = batch

                  if (item !== undefined) {
                    const key = sourceKey(item.sourceType, item.sourceId)

                    if (!refusedBySource.has(key)) {
                      refusedBySource.set(key, {
                        sourceType: item.sourceType,
                        sourceId: item.sourceId,
                        reason: tooLarge.reason
                      })
                    }
                  }

                  return undefined
                }

                const mid = Math.ceil(batch.length / 2)
                const leftError = yield* runBatch(batch.slice(0, mid))

                if (leftError !== undefined) return leftError

                return yield* runBatch(batch.slice(mid))
              }),
            RateLimited: limited =>
              Effect.succeed({
                error: { code: 'rate_limited' as const, reason: limited.reason },
                retryAfterHeader: limited.retryAfterHeader
              }),
            Unavailable: unavailable =>
              Effect.succeed({
                error: { code: 'unavailable' as const, reason: unavailable.reason }
              })
          }),
          Match.exhaustive
        )
      })

    for (let offset = 0; offset < items.length; offset += maxBatch) {
      const fatal = yield* runBatch(items.slice(offset, offset + maxBatch))

      if (fatal !== undefined) {
        return {
          complete: {
            unitId: unit.id,
            fencingToken: unit.fencingToken,
            results: [],
            refused: [],
            usage: null,
            error: fatal.error
          },
          ...(fatal.retryAfterHeader === undefined ? undefined : { retryAfterHeader: fatal.retryAfterHeader })
        }
      }
    }

    const filteredResults =
      refusedBySource.size === 0
        ? results
        : results.filter(item => !refusedBySource.has(sourceKey(item.sourceType, item.sourceId)))

    return {
      complete: {
        unitId: unit.id,
        fencingToken: unit.fencingToken,
        results: filteredResults,
        refused: [...refusedBySource.values()],
        usage: computeUsage(sawSuccess, sawMissingUsage, totalPromptTokens)
      }
    }
  })

const entryClientKey = (entry: EmbedderConfigEntry) =>
  JSON.stringify([entry.embeddingsUrl, entry.model, entry.revision, entry.maxInputs, entry.apiKeyEnv ?? ''])

/** Tracks per-space availability, 429 pauses, and OpenAI-compatible client instances for a Runner replica. */
export type EmbeddingLaneState = {
  /** Updates configured entries and reports from a fresh probe while preserving un-reported runtime unavailability. */
  readonly updateFromDetection: (entries: readonly EmbedderDetectionEntry[]) => readonly RunnerEmbedderReport[]
  /** Overlays any runtime unavailability marks onto `reports` without marking them reported. */
  readonly overlayReports: (reports: readonly RunnerEmbedderReport[]) => readonly RunnerEmbedderReport[]
  /** Confirms that the unavailable embedder entries in a succeeded heartbeat payload were delivered to Kitman. */
  readonly confirmReported: (reports: readonly RunnerEmbedderReport[]) => void
  /** Space keys that are currently available (not marked unavailable and not paused on 429). */
  readonly availableSpaceKeys: (nowMs: number) => readonly string[]
  /** Maximum `maxInputs` across the supplied space keys (clamped to >= 1). */
  readonly maxInputsFor: (spaceKeys: readonly string[]) => number
  /** Soonest ms until any paused space becomes eligible again, or undefined if none are paused. */
  readonly nextUnpauseDelayMs: (nowMs: number) => number | undefined
  readonly clientFor: (spaceKey: string) => OpenAiEmbeddingClient | undefined
  readonly markRateLimited: (spaceKey: string, retryAfterHeader: string | undefined, nowMs: number) => number
  readonly markSucceeded: (spaceKey: string) => void
  readonly markUnavailable: (spaceKey: string, reason: string) => void
  readonly unavailableReason: (spaceKey: string) => string | undefined
}

export type MakeEmbeddingLaneStateOptions = {
  readonly httpClient: HttpClient.HttpClient
  readonly readEnv?: (name: string) => Effect.Effect<string | undefined>
  readonly timeout?: Duration.Input
  readonly rateLimitBackoffBaseMs?: number
}

export const makeEmbeddingLaneState = (options: MakeEmbeddingLaneStateOptions): EmbeddingLaneState => {
  const rateLimitBackoffBaseMs = options.rateLimitBackoffBaseMs ?? defaultRateLimitBackoffBaseMs

  const clientsByKey = new Map<string, OpenAiEmbeddingClient>()
  const clientBySpace = new Map<string, OpenAiEmbeddingClient>()
  const maxInputsBySpace = new Map<string, number>()
  const probedAvailableSpaces = new Set<string>()
  const pausedUntilBySpace = new Map<string, number>()
  const rateLimitAttemptsBySpace = new Map<string, number>()
  const unavailableBySpace = new Map<string, { readonly reason: string; reportedInHeartbeat: boolean }>()

  const getOrCreateClient = (entry: EmbedderConfigEntry): OpenAiEmbeddingClient => {
    const key = entryClientKey(entry)
    const existing = clientsByKey.get(key)

    if (existing !== undefined) return existing

    const created = createOpenAiEmbeddingClient(entry, options)
    clientsByKey.set(key, created)

    return created
  }

  const overlayReports = (reports: readonly RunnerEmbedderReport[]): readonly RunnerEmbedderReport[] =>
    reports.map(report => {
      const runtime = unavailableBySpace.get(report.spaceKey)

      if (runtime === undefined) return report

      if (!runtime.reportedInHeartbeat || report.status === 'unavailable') {
        return {
          ...report,
          status: 'unavailable',
          reason: runtime.reason
        }
      }

      // The previous heartbeat already reported this failure and a fresh probe succeeded.
      unavailableBySpace.delete(report.spaceKey)

      return report
    })

  const confirmReported = (reports: readonly RunnerEmbedderReport[]) => {
    for (const report of reports) {
      if (report.status !== 'unavailable') continue
      const runtime = unavailableBySpace.get(report.spaceKey)

      if (runtime !== undefined && runtime.reason === report.reason) runtime.reportedInHeartbeat = true
    }
  }

  return {
    updateFromDetection: entries => {
      const nextClients = new Map<string, OpenAiEmbeddingClient>()
      const nextMaxInputs = new Map<string, number>()
      const nextAvailable = new Set<string>()
      const activeKeys = new Set<string>()

      const overlaid = overlayReports(entries.map(item => item.report))

      for (const [index, item] of entries.entries()) {
        const report = overlaid[index]

        if (report === undefined) continue
        const key = entryClientKey(item.entry)
        activeKeys.add(key)

        const client = getOrCreateClient(item.entry)

        if (report.status === 'available') {
          nextClients.set(report.spaceKey, client)
          nextMaxInputs.set(report.spaceKey, item.entry.maxInputs)
          nextAvailable.add(report.spaceKey)
        } else if (!nextClients.has(report.spaceKey)) {
          nextClients.set(report.spaceKey, client)
          nextMaxInputs.set(report.spaceKey, item.entry.maxInputs)
        }
      }

      for (const key of clientsByKey.keys()) {
        if (!activeKeys.has(key)) clientsByKey.delete(key)
      }

      clientBySpace.clear()
      maxInputsBySpace.clear()
      probedAvailableSpaces.clear()

      for (const [spaceKey, client] of nextClients) clientBySpace.set(spaceKey, client)

      for (const [spaceKey, maxInputs] of nextMaxInputs) maxInputsBySpace.set(spaceKey, maxInputs)

      for (const spaceKey of nextAvailable) probedAvailableSpaces.add(spaceKey)

      return overlaid
    },
    overlayReports,
    confirmReported,
    availableSpaceKeys: nowMs => {
      const keys: string[] = []

      for (const spaceKey of probedAvailableSpaces) {
        if (unavailableBySpace.has(spaceKey)) continue
        const pausedUntil = pausedUntilBySpace.get(spaceKey)

        if (pausedUntil !== undefined && pausedUntil > nowMs) continue

        if (pausedUntil !== undefined && pausedUntil <= nowMs) pausedUntilBySpace.delete(spaceKey)
        keys.push(spaceKey)
      }

      return keys
    },
    maxInputsFor: spaceKeys => {
      let max = 1

      for (const spaceKey of spaceKeys) {
        const candidate = maxInputsBySpace.get(spaceKey) ?? 1

        if (candidate > max) max = candidate
      }

      return max
    },
    nextUnpauseDelayMs: nowMs => {
      let earliest: number | undefined

      for (const spaceKey of probedAvailableSpaces) {
        if (unavailableBySpace.has(spaceKey)) continue
        const pausedUntil = pausedUntilBySpace.get(spaceKey)

        if (pausedUntil === undefined || pausedUntil <= nowMs) continue
        const delay = pausedUntil - nowMs

        if (earliest === undefined || delay < earliest) earliest = delay
      }

      return earliest
    },
    clientFor: spaceKey => clientBySpace.get(spaceKey),
    markRateLimited: (spaceKey, retryAfterHeader, nowMs) => {
      const attempts = rateLimitAttemptsBySpace.get(spaceKey) ?? 0
      const fallbackMs = Math.min(rateLimitBackoffBaseMs * 2 ** attempts, maxRateLimitBackoffMs)
      const delayMs = parseRetryAfterMs(retryAfterHeader, nowMs, fallbackMs)
      rateLimitAttemptsBySpace.set(spaceKey, attempts + 1)
      pausedUntilBySpace.set(spaceKey, nowMs + delayMs)

      return delayMs
    },
    markSucceeded: spaceKey => {
      rateLimitAttemptsBySpace.delete(spaceKey)
    },
    markUnavailable: (spaceKey, reason) => {
      unavailableBySpace.set(spaceKey, {
        reason: sanitizeEmbeddingReason(reason),
        reportedInHeartbeat: false
      })
    },
    unavailableReason: spaceKey => unavailableBySpace.get(spaceKey)?.reason
  }
}

export type EmbeddingLaneControl = {
  readonly claimEmbedding: (input: EmbeddingClaimInput) => Effect.Effect<EmbeddingClaimResult, Error>
  readonly completeEmbedding: (input: EmbeddingCompleteInput) => Effect.Effect<EmbeddingCompleteResult, Error>
}

export type SuperviseEmbeddingLaneOptions = {
  readonly runnerReplicaId: string
  readonly control: EmbeddingLaneControl
  readonly state: EmbeddingLaneState
  /** Runner-local concurrency for the embedding lane (default `1`). Never acquires a Run capacity slot. */
  readonly concurrency?: number
  readonly signals?: ReplicaSignals
  readonly idleRecheck?: Duration.Input
  /** Optional predicate to stop claiming new units while the Runner drains or is being removed. */
  readonly claiming?: () => boolean
  /** Optional hook notified when an entry is marked unavailable so the Runner can send a heartbeat sooner. */
  readonly onUnavailable?: () => Effect.Effect<void>
}

const isUnauthorizedFailure = (cause: Cause.Cause<unknown>): Error | undefined => {
  const failure = Option.getOrUndefined(Cause.findErrorOption(cause))

  return failure instanceof Error && controlFailureKind(failure) === 'unauthorized' ? failure : undefined
}

const errorBackoff = (failuresInARow: number) =>
  Duration.millis(Math.min(defaultErrorBackoffBaseMs * 2 ** failuresInARow, maxErrorBackoffMs))

/**
 * Runs the Runner's independent embedding lane beside its Run lanes until interrupted.
 * Never acquires a Run capacity slot and wakes on live RPC `WorkAvailable` signals.
 */
export const superviseEmbeddingLane = (options: SuperviseEmbeddingLaneOptions): Effect.Effect<never, Error> => {
  const workers = Math.max(1, Math.trunc(options.concurrency ?? DefaultEmbeddingConcurrency))
  const idleRecheck = Duration.fromInputUnsafe(options.idleRecheck ?? IdleRecheck)

  const waitForNextTurn = (seen: number, nowMs: number) =>
    Effect.gen(function* () {
      const unpauseDelay = options.state.nextUnpauseDelayMs(nowMs)

      const waitDuration =
        unpauseDelay === undefined ? idleRecheck : Duration.min(idleRecheck, Duration.millis(Math.max(1, unpauseDelay)))

      if (options.signals === undefined) {
        yield* Effect.sleep(waitDuration)

        return
      }

      yield* Effect.timeoutOption(options.signals.workSignalledAfter(seen), waitDuration)
    })

  const runWorker = (workerIndex: number): Effect.Effect<never, Error> =>
    Effect.gen(function* () {
      let failuresInARow = 0

      while (true) {
        if (options.claiming !== undefined && !options.claiming()) {
          yield* Effect.sleep(Duration.seconds(1))
          continue
        }

        const seen = options.signals === undefined ? 0 : yield* options.signals.generation
        const nowMs = yield* Clock.currentTimeMillis
        const spaceKeys = options.state.availableSpaceKeys(nowMs)

        if (spaceKeys.length === 0) {
          yield* waitForNextTurn(seen, nowMs)
          continue
        }

        const maxInputs = options.state.maxInputsFor(spaceKeys)

        const claimExit = yield* Effect.exit(
          options.control.claimEmbedding({
            runnerReplicaId: options.runnerReplicaId,
            spaceKeys: [...spaceKeys],
            maxInputs
          })
        )

        if (Exit.isFailure(claimExit)) {
          const unauthorized = isUnauthorizedFailure(claimExit.cause)

          if (unauthorized !== undefined) return yield* Effect.fail(unauthorized)

          const failure = Option.getOrUndefined(Cause.findErrorOption(claimExit.cause))

          yield* Effect.logWarning('runner_embedding_claim_failed', {
            workerIndex,
            reason: sanitizeEmbeddingReason(failure instanceof Error ? failure.message : 'Claim failed')
          })
          yield* Effect.sleep(errorBackoff(failuresInARow++))
          continue
        }

        const unit = claimExit.value.workUnit

        if (unit === undefined) {
          failuresInARow = 0
          const afterClaimMs = yield* Clock.currentTimeMillis
          yield* waitForNextTurn(seen, afterClaimMs)
          continue
        }

        const client = options.state.clientFor(unit.spaceKey)

        const execution: EmbeddingExecutionResult =
          client === undefined
            ? {
                complete: {
                  unitId: unit.id,
                  fencingToken: unit.fencingToken,
                  results: [],
                  refused: [],
                  usage: null,
                  error: { code: 'unavailable', reason: 'No configured embedder client for this space' }
                }
              }
            : yield* executeEmbeddingUnit(unit, client)

        const errorCode = execution.complete.error?.code

        if (errorCode === 'rate_limited') {
          const completedAtMs = yield* Clock.currentTimeMillis
          const delayMs = options.state.markRateLimited(unit.spaceKey, execution.retryAfterHeader, completedAtMs)

          yield* Effect.logWarning('runner_embedding_rate_limited', {
            unitId: unit.id,
            purpose: unit.purpose,
            spaceKey: unit.spaceKey,
            pauseMs: delayMs
          })
        } else if (errorCode === 'unavailable') {
          options.state.markUnavailable(unit.spaceKey, execution.complete.error?.reason ?? 'Embedder unavailable')

          yield* Effect.logWarning('runner_embedding_unavailable', {
            unitId: unit.id,
            purpose: unit.purpose,
            spaceKey: unit.spaceKey,
            reason: options.state.unavailableReason(unit.spaceKey) ?? 'Embedder unavailable'
          })

          if (options.onUnavailable !== undefined) yield* Effect.ignore(options.onUnavailable())
        } else if (errorCode === undefined) {
          options.state.markSucceeded(unit.spaceKey)
        }

        const completeExit = yield* Effect.exit(options.control.completeEmbedding(execution.complete))

        if (Exit.isFailure(completeExit)) {
          const unauthorized = isUnauthorizedFailure(completeExit.cause)

          if (unauthorized !== undefined) return yield* Effect.fail(unauthorized)

          const failure = Option.getOrUndefined(Cause.findErrorOption(completeExit.cause))

          yield* Effect.logWarning('runner_embedding_complete_failed', {
            unitId: unit.id,
            purpose: unit.purpose,
            spaceKey: unit.spaceKey,
            reason: sanitizeEmbeddingReason(failure instanceof Error ? failure.message : 'Complete failed')
          })
          yield* Effect.sleep(errorBackoff(failuresInARow++))
          continue
        }

        failuresInARow = 0

        yield* Effect.logInfo('runner_embedding_completed', {
          unitId: unit.id,
          purpose: unit.purpose,
          spaceKey: unit.spaceKey,
          status: errorCode ?? 'completed',
          resultCount: execution.complete.results.length,
          refusedCount: execution.complete.refused.length,
          settled: completeExit.value.settled
        })
      }
    })

  return Effect.forEach(
    Array.from({ length: workers }, (_, index) => index),
    workerIndex => runWorker(workerIndex),
    { concurrency: 'unbounded', discard: true }
  ).pipe(Effect.andThen(Effect.never))
}
