/// <reference types="bun-types" />
// Bun-only module (S3 client, fetch TLS options); the web app type-imports the API contract through it.
import { customCaReferencePattern, getProcessTelemetry } from '@kitman/core'
import { isString, toJsonValue } from '@kitman/core/runtime-type'
import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Stream from 'effect/Stream'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpBody from 'effect/http/HttpBody'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientError from 'effect/http/HttpClientError'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as HttpMethod from 'effect/http/HttpMethod'
import { BadRequestError, toApiError } from '../http-error'

export type ForgeTls = { readonly customCaRef?: string }

export class HostResolutionError extends Data.TaggedError('HostResolutionError')<{ readonly cause: unknown }> {}

export const HostResolver = Context.Reference<(host: string) => Effect.Effect<readonly string[], HostResolutionError>>(
  'kitman/api/HostResolver',
  {
    defaultValue: () => host =>
      Effect.tryPromise({
        try: () => lookup(host, { all: true, verbatim: true }).then(answers => answers.map(answer => answer.address)),
        catch: cause => new HostResolutionError({ cause })
      })
  }
)

export const privateHostsSetting = 'KITMAN_FORGE_PRIVATE_HOSTS'

const privateHosts = Config.String(privateHostsSetting).pipe(
  Config.withDefault(''),
  Config.map(hosts => new Set(hosts.split(',').map(host => host.trim().toLowerCase())))
)

const notPublic = new BlockList()

for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4]
] as const)
  notPublic.addSubnet(network, prefix, 'ipv4')

for (const [network, prefix] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20]
] as const)
  notPublic.addSubnet(network, prefix, 'ipv6')

/** IPv6 outside global unicast is never public; an IPv4-mapped address goes by its IPv4 ranges. */
const publicCandidates = new BlockList()

for (const [network, prefix] of [
  ['2000::', 3],
  ['::ffff:0:0', 96]
] as const)
  publicCandidates.addSubnet(network, prefix, 'ipv6')

export function isPublicAddress(address: string) {
  const family = isIP(address)

  if (family === 4) return !notPublic.check(address, 'ipv4')

  return family === 6 && publicCandidates.check(address, 'ipv6') && !notPublic.check(address, 'ipv6')
}

const refuse = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({ reason: new HttpClientError.InvalidUrlError({ request, description }) })

const transportFailure = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, description }) })

/** Refuses a request that is not `https`, or whose host has a non-public address and is not an allowed private host. */
function checkDestination(request: HttpClientRequest.HttpClientRequest) {
  return Effect.gen(function* () {
    const url = new URL(request.url)

    if (url.protocol !== 'https:') return yield* refuse(request, 'Provider calls use https')

    const host = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase()

    if ((yield* privateHosts.pipe(Effect.orDie)).has(host)) return

    const addresses =
      isIP(host) === 0
        ? yield* (yield* HostResolver)(host).pipe(
            Effect.mapError(() => transportFailure(request, `${host} did not resolve`))
          )
        : [host]

    const nonPublic = addresses.find(address => !isPublicAddress(address))

    if (nonPublic !== undefined || addresses.length === 0)
      return yield* refuse(
        request,
        `${host} resolves to a non-public address${nonPublic === undefined ? '' : ` (${nonPublic})`}; an operator allows it by naming the host in ${privateHostsSetting}`
      )
  })
}

/** How long a forge has to answer a request: Bun's fetch never gives up on a host that accepts and goes quiet. */
const forgeResponseTimeout = '30 seconds'

const responseBudgetBytes = 10 * 1024 * 1024

const responseBudget = '10 MiB'

type BodyRead = { size: number; readonly chunks: Uint8Array[] }

/** The response with its body read whole, failing once the body passes the budget. */
function withinBudget(response: HttpClientResponse.HttpClientResponse) {
  return Effect.gen(function* () {
    const request = response.request
    const declared = Number(response.headers['content-length'])

    if (declared > responseBudgetBytes)
      return yield* transportFailure(request, `The provider response declares more than ${responseBudget}`)

    const chunks = yield* Stream.runFoldEffect(
      Stream.catchIf(
        response.stream,
        error => Predicate.isTagged(error.reason, 'EmptyBodyError'),
        () => Stream.empty
      ),
      (): BodyRead => ({ size: 0, chunks: [] }),
      (read, chunk) => {
        read.size += chunk.byteLength
        read.chunks.push(chunk)

        return read.size > responseBudgetBytes
          ? Effect.fail(transportFailure(request, `The provider response is larger than ${responseBudget}`))
          : Effect.succeed(read)
      }
    )

    const body = new Uint8Array(chunks.size)
    let offset = 0

    for (const chunk of chunks.chunks) {
      body.set(chunk, offset)
      offset += chunk.byteLength
    }

    return HttpClientResponse.fromWeb(
      request,
      new Response(response.status === 204 || response.status === 304 ? null : body, {
        status: response.status,
        headers: response.headers
      })
    )
  })
}

const maxRedirects = 5

/**
 * The client for every control-plane provider call: `https` with verified TLS to public addresses only, each of at
 * most 5 redirects checked again, a body read whole within 10 MiB, and the request failed when the provider has not
 * answered in 30 seconds, body included.
 */
function guarded(client: HttpClient.HttpClient) {
  const sent = HttpClient.transform(client, (response, request) =>
    Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), outer => {
      // SAFETY: under Bun, the fetch options in context are Bun's.
      const init = Option.getOrUndefined(outer) as BunFetchRequestInit | undefined

      const verified: BunFetchRequestInit = {
        ...init,
        redirect: 'manual',
        tls: { ...init?.tls, rejectUnauthorized: true }
      }

      return Effect.andThen(
        checkDestination(request),
        Effect.provideService(response, FetchHttpClient.RequestInit, verified)
      )
    })
  )

  return HttpClient.transform(HttpClient.followRedirects(sent, maxRedirects), (response, request) =>
    Effect.timeoutOrElse(
      Effect.flatMap(response, answered =>
        answered.status >= 300 && answered.status < 400 && answered.headers.location !== undefined
          ? Effect.fail(transportFailure(request, `The provider redirected more than ${maxRedirects} times`))
          : withinBudget(answered)
      ),
      {
        duration: forgeResponseTimeout,
        orElse: () => Effect.fail(transportFailure(request, `The forge did not answer in ${forgeResponseTimeout}`))
      }
    )
  )
}

/** Request options that trust the custom CA PEM held in the environment variable the settings name. */
function customCaRequestInit(tls: ForgeTls | undefined) {
  return Effect.gen(function* () {
    const reference = tls?.customCaRef

    if (reference === undefined) return undefined

    if (!customCaReferencePattern.test(reference))
      return yield* new BadRequestError('A custom CA reference names an environment variable starting KITMAN_FORGE_CA_')

    const ca = yield* Config.NonEmptyString(reference).pipe(
      Effect.mapError(() => new BadRequestError(`Custom CA reference ${reference} is unavailable`))
    )

    const verifiedTls: BunFetchRequestInit = { tls: { ca, rejectUnauthorized: true } }

    return verifiedTls
  })
}

/** Provider calls inside `effect` use the connection's TLS policy. */
export function withForgeTls(tls: ForgeTls | undefined) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.gen(function* () {
      const init = yield* customCaRequestInit(tls)

      if (init === undefined) return yield* effect

      return yield* effect.pipe(Effect.provideService(FetchHttpClient.RequestInit, init))
    })
}

/** `client` sending fetch requests with `init` merged over the fetch options already in context, such as TLS. */
export function withFetchRequestInit(client: HttpClient.HttpClient, init: RequestInit): HttpClient.HttpClient {
  return HttpClient.transform(client, effect =>
    Effect.flatMap(Effect.serviceOption(FetchHttpClient.RequestInit), outer =>
      Effect.provideService(effect, FetchHttpClient.RequestInit, { ...Option.getOrUndefined(outer), ...init })
    )
  )
}

const guardedClient = Effect.gen(function* () {
  return guarded(yield* HttpClient.HttpClient)
}).pipe(Effect.provide(FetchHttpClient.layer))

/** The guarded client with the connection's TLS policy, for the delivery adapters. */
export function forgeHttpClient(tls: ForgeTls | undefined) {
  return Effect.gen(function* () {
    const client = yield* guardedClient
    const init = yield* customCaRequestInit(tls)

    return init === undefined ? client : withFetchRequestInit(client, init)
  })
}

const bodyless = new Set([204, 205, 304])

/** A body takes its type from the caller's header: Effect drops `content-type` for a body that declares none. */
export function forgeRequest(method: HttpMethod.HttpMethod, url: string, init: RequestInit | undefined) {
  const headers = new Headers(init?.headers)
  const body = init?.body

  return HttpClientRequest.make(method)(url, {
    headers: Object.fromEntries(headers),
    ...(isString(body) || body instanceof URLSearchParams || body instanceof Uint8Array
      ? { body: HttpBody.raw(body, { contentType: headers.get('content-type') ?? undefined }) }
      : undefined)
  })
}

/**
 * The `fetch` a forges provider sends with: the guarded client under the connection's TLS policy, each call
 * counted and timed as a provider request of `forge`.
 */
export function forgeFetch(forge: string, tls: ForgeTls | undefined) {
  return Effect.gen(function* () {
    const client = yield* forgeHttpClient(tls)
    const context = yield* Effect.context<never>()
    const telemetry = getProcessTelemetry('kitman-provider')

    return (url: string, init?: RequestInit) => {
      const startedAt = telemetry.now()
      const labels = { provider_path: forge, operation: 'provider_request' }
      const span = telemetry.startSpan('provider.http', { attributes: { ...labels, transport: 'provider' } })
      const method = init?.method?.toUpperCase() ?? 'GET'

      if (!HttpMethod.isHttpMethod(method)) return Promise.reject(new TypeError(`Unknown HTTP method ${method}`))

      const request = forgeRequest(method, url, init)

      return Effect.runPromiseWith(context)(
        Effect.gen(function* () {
          const response = yield* client.execute(request).pipe(Effect.mapError(providerFailure))

          return new Response(
            bodyless.has(response.status) ? null : yield* response.arrayBuffer.pipe(Effect.mapError(toApiError)),
            { status: response.status, headers: response.headers }
          )
        }).pipe(
          Effect.onExit(exit =>
            Effect.sync(() => {
              const outcome = Exit.isSuccess(exit) && exit.value.ok ? 'ok' : 'error'
              span.end(outcome)
              telemetry.counter('provider_delivery_total', { ...labels, outcome })
              telemetry.histogram('provider_delivery_duration_seconds', (telemetry.now() - startedAt) / 1_000, {
                ...labels,
                outcome
              })
            })
          )
        ),
        init?.signal === undefined || init.signal === null ? undefined : { signal: init.signal }
      )
    }
  })
}

/** A refused destination is the caller's to fix, so it fails as a bad request naming why. */
const providerFailure = (error: HttpClientError.HttpClientError) =>
  Predicate.isTagged(error.reason, 'InvalidUrlError')
    ? new BadRequestError(error.reason.description ?? error.message)
    : toApiError(error)

/** Sends a provider API request and returns its JSON body; a non-2xx status fails with `failure(status)`. */
export function forgeJson<E extends Error = never>(
  request: HttpClientRequest.HttpClientRequest,
  failure: (status: number) => string | NoInfer<E>
) {
  return Effect.gen(function* () {
    const response = yield* (yield* guardedClient).execute(request).pipe(Effect.mapError(providerFailure))

    if (response.status < 200 || response.status >= 300) {
      const failed = failure(response.status)

      return yield* Effect.fail(isString(failed) ? new BadRequestError(failed) : failed)
    }

    if (response.status === 204) return null

    const body = yield* response.json.pipe(Effect.mapError(() => new BadRequestError('Provider response is not JSON')))

    return yield* Effect.try({ try: () => toJsonValue(body), catch: toApiError })
  })
}

/** A fetch for jose's `customFetch` that sends through the guarded client. */
export function guardedFetch(context: Context.Context<never>) {
  return (url: string, options: { readonly headers: Headers; readonly signal: AbortSignal }) =>
    Effect.runPromiseWith(context)(
      Effect.gen(function* () {
        const response = yield* (yield* guardedClient)
          .execute(HttpClientRequest.get(url, { headers: Object.fromEntries(options.headers) }))
          .pipe(Effect.mapError(providerFailure))

        return new Response(yield* response.arrayBuffer.pipe(Effect.mapError(toApiError)), {
          status: response.status,
          headers: response.headers
        })
      }),
      { signal: options.signal }
    )
}
