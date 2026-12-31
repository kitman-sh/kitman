import {
  EmbedderProbeString,
  embedderSpaceKey,
  MaxEmbedderDimensions,
  type RunnerEmbedderReport,
  type RunnerEmbedderRoute
} from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Option from 'effect/Option'
import * as Schema from 'effect/Schema'
import { optionalEnv } from './env'

export const RunnerEmbeddersFileEnv = 'KITMAN_RUNNER_EMBEDDERS_FILE'

const defaultProbeTimeoutMs = 10_000

const maxReasonLength = 500

const ProbeRequestJson = Schema.fromJsonString(Schema.Struct({ model: Schema.String, input: Schema.String }))

const ProbeResponsePayload = Schema.Struct({
  data: Schema.Array(Schema.Struct({ embedding: Schema.Array(Schema.Finite) }))
})

export type EmbedderConfigEntry = {
  readonly label: string
  readonly endpoint: string
  readonly embeddingsUrl: string
  readonly route: RunnerEmbedderRoute
  readonly model: string
  readonly revision: string
  readonly maxInputs: number
  readonly apiKeyEnv?: string
}

export type EmbedderConfigParseResult = {
  readonly entries: readonly EmbedderConfigEntry[]
  readonly errors: readonly string[]
}

export type EmbedderDetectionEntry = {
  readonly entry: EmbedderConfigEntry
  readonly report: RunnerEmbedderReport
}

export type EmbedderDetectionResult = {
  readonly configured: boolean
  readonly reports: readonly RunnerEmbedderReport[]
  readonly errors: readonly string[]
}

export type EmbedderDetectionWithEntriesResult = EmbedderDetectionResult & {
  readonly entries: readonly EmbedderDetectionEntry[]
}

type ProbeEmbedderOptions = {
  readonly fetch?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>
  readonly timeoutMs?: number
  readonly readEnv?: (name: string) => Effect.Effect<string | undefined>
}

const isLoopbackHost = (host: string) =>
  host === 'localhost' ||
  host === '127.0.0.1' ||
  host === '::1' ||
  host.startsWith('127.') ||
  host.endsWith('.localhost')

const normalizeBareHost = (hostname: string) => hostname.replace(/^\[|\]$/g, '').toLowerCase()

/** Builds the OpenAI-compatible `/v1/embeddings` URL and privacy-safe route from a base URL. */
export const parseEmbedderEndpoint = (
  rawEndpoint: string,
  entryName: string
): { readonly embeddingsUrl: string; readonly route: RunnerEmbedderRoute } | { readonly error: string } => {
  let url: URL

  try {
    url = new URL(rawEndpoint)
  } catch {
    return { error: `Embedder ${entryName}: invalid endpoint URL` }
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { error: `Embedder ${entryName}: endpoint must use http or https` }

  if (url.username !== '' || url.password !== '')
    return { error: `Embedder ${entryName}: endpoint must not contain credentials` }

  const host = normalizeBareHost(url.hostname)

  if (host.length === 0) return { error: `Embedder ${entryName}: endpoint is missing a host` }

  const trimmedPath = url.pathname.replace(/\/+$/, '')

  const embeddingsPath = trimmedPath.endsWith('/embeddings')
    ? trimmedPath
    : trimmedPath.endsWith('/v1')
      ? `${trimmedPath}/embeddings`
      : `${trimmedPath}/v1/embeddings`

  return {
    embeddingsUrl: `${url.origin}${embeddingsPath}`,
    route: {
      kind: isLoopbackHost(host) ? 'runner_host' : 'network',
      host: host.slice(0, 255)
    }
  }
}

const nonEmptyTrimmedString = (value: JsonValue | undefined): string | undefined => {
  if (!RuntimeType.isString(value)) return undefined
  const trimmed = value.trim()

  return trimmed.length > 0 ? trimmed : undefined
}

const positiveInteger = (value: JsonValue | undefined): number | undefined =>
  RuntimeType.isNumber(value) && Number.isInteger(value) && value >= 1 ? value : undefined

/** Validates each embedder entry independently so one invalid entry never drops the others. */
export const parseEmbeddersConfig = (raw: JsonValue): EmbedderConfigParseResult => {
  if (!Array.isArray(raw))
    return { entries: [], errors: ['Embedders file must contain a JSON array of embedder entries'] }

  const entries: EmbedderConfigEntry[] = []
  const errors: string[] = []

  for (const [index, candidate] of raw.entries()) {
    const fallbackName = `entry[${index}]`

    if (!RuntimeType.isJsonObject(candidate)) {
      errors.push(`Embedder ${fallbackName}: entry must be a JSON object`)
      continue
    }

    const label = nonEmptyTrimmedString(candidate.label)
    const entryName = label !== undefined ? `"${label}"` : fallbackName

    if (label === undefined) {
      errors.push(`Embedder ${fallbackName}: missing or invalid label`)
      continue
    }

    const endpoint = nonEmptyTrimmedString(candidate.endpoint)

    if (endpoint === undefined) {
      errors.push(`Embedder ${entryName}: missing or invalid endpoint`)
      continue
    }

    const parsedEndpoint = parseEmbedderEndpoint(endpoint, entryName)

    if ('error' in parsedEndpoint) {
      errors.push(parsedEndpoint.error)
      continue
    }

    const model = nonEmptyTrimmedString(candidate.model)

    if (model === undefined) {
      errors.push(`Embedder ${entryName}: missing or invalid model`)
      continue
    }

    const revision = nonEmptyTrimmedString(candidate.revision)

    if (revision === undefined) {
      errors.push(`Embedder ${entryName}: missing or invalid revision`)
      continue
    }

    const maxInputs = positiveInteger(candidate.maxInputs)

    if (maxInputs === undefined) {
      errors.push(`Embedder ${entryName}: missing or invalid maxInputs (must be a positive integer)`)
      continue
    }

    let apiKeyEnv: string | undefined

    if (candidate.apiKeyEnv !== undefined) {
      const parsedEnv = nonEmptyTrimmedString(candidate.apiKeyEnv)

      if (parsedEnv === undefined) {
        errors.push(`Embedder ${entryName}: invalid apiKeyEnv`)
        continue
      }

      apiKeyEnv = parsedEnv
    }

    entries.push({
      label,
      endpoint,
      embeddingsUrl: parsedEndpoint.embeddingsUrl,
      route: parsedEndpoint.route,
      model,
      revision,
      maxInputs,
      ...(apiKeyEnv === undefined ? undefined : { apiKeyEnv })
    })
  }

  return { entries, errors }
}

const sanitizeReason = (message: string, secret?: string): string => {
  const withoutSecret = secret && secret.length > 0 ? message.replaceAll(secret, '[redacted]') : message

  const safe = withoutSecret
    .replaceAll(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replaceAll(/https?:\/\/\S+/gi, '[url]')
    .replaceAll(
      /(^|[\s"'(=:])(?:file:\/\/[^\s"')]+|~[\\/][^\s"')]*|[A-Za-z]:[\\/][^\s"')]*|\.\.?[\\/][^\s"')]*|\/[^\s"')]+)/gi,
      '$1[path]'
    )
    .trim()

  return (safe.length > 0 ? safe : 'Probe failed').slice(0, maxReasonLength)
}

const unavailableReport = (
  entry: EmbedderConfigEntry,
  dimensions: number,
  reason: string,
  secret?: string
): RunnerEmbedderReport => ({
  spaceKey: embedderSpaceKey({ model: entry.model, revision: entry.revision, dimensions }),
  model: entry.model,
  revision: entry.revision,
  dimensions,
  maxInputs: entry.maxInputs,
  route: entry.route,
  status: 'unavailable',
  reason: sanitizeReason(reason, secret)
})

const decodeProbePayload = Schema.decodeUnknownOption(ProbeResponsePayload)

/** Sends one fixed probe string to each entry to learn `dimensions` without ever leaving credentials in reports. */
export const probeEmbedder = (
  entry: EmbedderConfigEntry,
  options: ProbeEmbedderOptions = {}
): Effect.Effect<RunnerEmbedderReport> =>
  Effect.gen(function* () {
    const readEnv = options.readEnv ?? optionalEnv
    const fetchFn = options.fetch ?? globalThis.fetch
    const timeoutMs = options.timeoutMs ?? defaultProbeTimeoutMs

    let apiKey: string | undefined

    if (entry.apiKeyEnv !== undefined) {
      apiKey = yield* readEnv(entry.apiKeyEnv)

      if (apiKey === undefined || apiKey.trim().length === 0)
        return unavailableReport(entry, 0, `Environment variable ${entry.apiKeyEnv} is not set`)
    }

    const headers =
      apiKey === undefined
        ? { 'content-type': 'application/json' }
        : { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` }

    const requestBody = yield* Schema.encodeEffect(ProbeRequestJson)({
      model: entry.model,
      input: EmbedderProbeString
    }).pipe(Effect.orDie)

    const response = yield* Effect.tryPromise({
      try: () =>
        fetchFn(entry.embeddingsUrl, {
          method: 'POST',
          headers,
          body: requestBody,
          signal: AbortSignal.timeout(timeoutMs)
        }),
      catch: error => (error instanceof Error ? error.message : String(error))
    }).pipe(
      Effect.map(value => ({ ok: true as const, value })),
      Effect.catch(message =>
        Effect.succeed({
          ok: false as const,
          report: unavailableReport(entry, 0, message, apiKey)
        })
      )
    )

    if (!response.ok) return response.report

    if (!response.value.ok)
      return unavailableReport(entry, 0, `Endpoint returned HTTP ${response.value.status}`, apiKey)

    const body = yield* Effect.tryPromise({
      try: () => response.value.json(),
      catch: () => 'Endpoint returned invalid JSON'
    }).pipe(
      Effect.map(value => ({ ok: true as const, value })),
      Effect.orElseSucceed(() => ({
        ok: false as const,
        report: unavailableReport(entry, 0, 'Endpoint returned invalid JSON', apiKey)
      }))
    )

    if (!body.ok) return body.report

    const parsed = Option.getOrUndefined(decodeProbePayload(body.value))
    const dimensions = parsed?.data[0]?.embedding.length

    if (dimensions === undefined || dimensions === 0)
      return unavailableReport(entry, 0, 'Endpoint response did not include an embedding vector', apiKey)

    if (dimensions > MaxEmbedderDimensions)
      return unavailableReport(
        entry,
        dimensions,
        `Dimensions ${dimensions} exceed the HNSW halfvec limit of ${MaxEmbedderDimensions}`,
        apiKey
      )

    return {
      spaceKey: embedderSpaceKey({ model: entry.model, revision: entry.revision, dimensions }),
      model: entry.model,
      revision: entry.revision,
      dimensions,
      maxInputs: entry.maxInputs,
      route: entry.route,
      status: 'available'
    } satisfies RunnerEmbedderReport
  })

/** Loads `KITMAN_RUNNER_EMBEDDERS_FILE` (or `options.file`), validates entries individually, and probes each valid entry, returning both entries and reports. */
export const detectEmbeddersWithEntries = (
  options: ProbeEmbedderOptions & { readonly file?: string } = {}
): Effect.Effect<EmbedderDetectionWithEntriesResult, never, FileSystem.FileSystem> =>
  Effect.gen(function* () {
    const readEnv = options.readEnv ?? optionalEnv
    const file = options.file ?? (yield* readEnv(RunnerEmbeddersFileEnv))

    if (file === undefined || file.trim().length === 0)
      return { configured: false, entries: [], reports: [], errors: [] } satisfies EmbedderDetectionWithEntriesResult

    const fs = yield* FileSystem.FileSystem

    const text = yield* fs.readFileString(file).pipe(
      Effect.map(value => ({ ok: true as const, value })),
      Effect.orElseSucceed(() => ({ ok: false as const, error: 'Could not read embedders file' }))
    )

    if (!text.ok)
      return {
        configured: true,
        entries: [],
        reports: [],
        errors: [text.error]
      } satisfies EmbedderDetectionWithEntriesResult

    const parsed = Option.getOrUndefined(decodeJsonStringOption(text.value))

    if (parsed === undefined)
      return {
        configured: true,
        entries: [],
        reports: [],
        errors: ['Embedders file does not contain valid JSON']
      } satisfies EmbedderDetectionWithEntriesResult

    const { entries, errors } = parseEmbeddersConfig(parsed)
    const detected: EmbedderDetectionEntry[] = []

    for (const entry of entries) detected.push({ entry, report: yield* probeEmbedder(entry, options) })

    return {
      configured: true,
      entries: detected,
      reports: detected.map(item => item.report),
      errors
    } satisfies EmbedderDetectionWithEntriesResult
  })

/** Loads `KITMAN_RUNNER_EMBEDDERS_FILE` (or `options.file`), validates entries individually, and probes each valid entry. */
export const detectEmbedders = (
  options: ProbeEmbedderOptions & { readonly file?: string } = {}
): Effect.Effect<EmbedderDetectionResult, never, FileSystem.FileSystem> =>
  detectEmbeddersWithEntries(options).pipe(
    Effect.map(({ configured, reports, errors }) => ({ configured, reports, errors }))
  )
