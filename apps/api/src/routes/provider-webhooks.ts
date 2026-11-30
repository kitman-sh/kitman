import { rawQuery } from '../raw-query'
import * as Schema from 'effect/Schema'
import { standard, standardResponse } from '@kitman/core/schema'
import { createPublicRouteContextParser, routeContextCandidates } from './route-context'
import { ChangeRequestProvider, ChangeRequestProviderWebhookReceipt } from '@kitman/core'
import { decodeJsonStringOption } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Stream from 'effect/Stream'
import { Elysia } from 'elysia'
import { BadRequestError, NotFoundError } from '../http-error'
import type { RunEffect } from '../plugins/effect'
import { MonitoringConnections } from '@kitman/application'
import {
  ChangeRequestProviderService,
  type ChangeRequestProviderWebhookHeaders
} from '../services/change-request-provider.service'
import { GithubAppService } from '../services/github-app.service'
import { RepoBindingService } from '../services/repo-binding.service'

type ProviderWebhookRouteContext = {
  readonly run: RunEffect<ChangeRequestProviderService | GithubAppService | RepoBindingService | MonitoringConnections>
}

const parseProviderWebhookRouteContext = createPublicRouteContextParser<ProviderWebhookRouteContext>()

const MaxProviderWebhookBodyBytes = 1024 * 1024

function optionalHeader(headers: Headers, name: string) {
  const value = headers.get(name)

  return value === null || value.length === 0 ? undefined : value
}

/**
 * Reads the raw body a signature is checked against. Every route calling it sets `parse: 'none'`: on Bun, Elysia
 * otherwise parses a JSON body first and leaves this stream locked, failing every delivery.
 */
function readWebhookBody(request: Request) {
  return Effect.gen(function* () {
    const contentLength = request.headers.get('content-length')

    if (contentLength !== null) {
      const contentLengthBytes = Number(contentLength)

      if (!Number.isInteger(contentLengthBytes) || contentLengthBytes < 0)
        return yield* new BadRequestError('Provider webhook Content-Length is invalid')

      if (contentLengthBytes > MaxProviderWebhookBodyBytes)
        return yield* new BadRequestError('Provider webhook payload is too large')
    }

    const chunks: Uint8Array[] = []
    let bodyByteLength = 0
    const body = request.body

    // Failing the stream cancels the reader, so an oversized payload is not read to the end.
    if (body !== null)
      yield* Stream.fromReadableStream({
        evaluate: () => body,
        onError: () => new BadRequestError('Provider webhook payload could not be read')
      }).pipe(
        Stream.runForEach(chunk => {
          bodyByteLength += chunk.byteLength

          if (bodyByteLength > MaxProviderWebhookBodyBytes)
            return Effect.fail(new BadRequestError('Provider webhook payload is too large'))
          chunks.push(chunk)

          return Effect.void
        })
      )

    const bodyBytes = new Uint8Array(bodyByteLength)
    let offset = 0

    for (const chunk of chunks) {
      bodyBytes.set(chunk, offset)
      offset += chunk.byteLength
    }

    const bodyText = yield* Effect.try({
      try: () => new TextDecoder('utf-8', { fatal: true }).decode(bodyBytes),
      catch: () => new BadRequestError('Provider webhook payload must be UTF-8 JSON')
    })

    const payload = decodeJsonStringOption(bodyText)

    if (Option.isNone(payload)) return yield* new BadRequestError('Provider webhook payload must be valid JSON')

    return { bodyBytes, bodyText, payload: payload.value }
  })
}

function providerHeaders(request: Request): ChangeRequestProviderWebhookHeaders {
  const headers = request.headers
  const githubEvent = optionalHeader(headers, 'X-GitHub-Event')
  const gitlabEvent = optionalHeader(headers, 'X-Gitlab-Event')
  const githubDelivery = optionalHeader(headers, 'X-GitHub-Delivery')

  const gitlabDelivery =
    optionalHeader(headers, 'X-Gitlab-Webhook-UUID') ??
    optionalHeader(headers, 'X-Gitlab-Event-UUID') ??
    optionalHeader(headers, 'Idempotency-Key') ??
    optionalHeader(headers, 'webhook-id')

  const eventName = githubEvent ?? gitlabEvent
  const deliveryId = githubDelivery ?? gitlabDelivery
  const signatureSha256 = optionalHeader(headers, 'X-Hub-Signature-256')
  const gitlabSecretToken = optionalHeader(headers, 'X-Gitlab-Token')
  const gitlabWebhookId = optionalHeader(headers, 'webhook-id')
  const gitlabWebhookTimestamp = optionalHeader(headers, 'webhook-timestamp')
  const gitlabWebhookSignature = optionalHeader(headers, 'webhook-signature')

  return {
    ...(eventName === undefined ? undefined : { eventName }),
    ...(deliveryId === undefined ? undefined : { deliveryId }),
    ...(signatureSha256 === undefined ? undefined : { signatureSha256 }),
    ...(gitlabSecretToken === undefined ? undefined : { gitlabSecretToken }),
    ...(gitlabWebhookId === undefined ? undefined : { gitlabWebhookId }),
    ...(gitlabWebhookTimestamp === undefined ? undefined : { gitlabWebhookTimestamp }),
    ...(gitlabWebhookSignature === undefined ? undefined : { gitlabWebhookSignature })
  }
}

/** Headers of a forge Kitman reaches only through `forges`, which verifies against the forge's own headers. */
function forgeHeaders(request: Request): ChangeRequestProviderWebhookHeaders {
  const headers = request.headers

  const eventName =
    optionalHeader(headers, 'X-Forgejo-Event') ??
    optionalHeader(headers, 'X-Gitea-Event') ??
    optionalHeader(headers, 'X-Gitee-Event') ??
    optionalHeader(headers, 'X-Event-Key')

  const deliveryId =
    optionalHeader(headers, 'X-Forgejo-Delivery') ??
    optionalHeader(headers, 'X-Gitea-Delivery') ??
    optionalHeader(headers, 'X-Request-UUID')

  return {
    ...(eventName === undefined ? undefined : { eventName }),
    ...(deliveryId === undefined ? undefined : { deliveryId }),
    native: Object.fromEntries(headers)
  }
}

const bindingParams = standard(Schema.Struct({ repoBindingId: Schema.String.check(Schema.isMinLength(1)) }))

export const ProviderWebhookRoutes = new Elysia({ tags: ['Connections'] })
  .post(
    '/github-app/events',
    ({ request, ...context }) => {
      const { run: runCandidate } = routeContextCandidates(context)
      const { run } = parseProviderWebhookRouteContext(runCandidate)

      return run(
        Effect.gen(function* () {
          const { bodyBytes, bodyText, payload } = yield* readWebhookBody(request)

          return yield* (yield* GithubAppService).receive({
            headers: providerHeaders(request),
            bodyBytes,
            bodyText,
            payload
          })
        })
      )
    },
    { parse: 'none', response: { 200: standardResponse(ChangeRequestProviderWebhookReceipt) } }
  )
  .post(
    '/repo-bindings/:repoBindingId/gitlab-events',
    ({ params, request, ...context }) => {
      const { run: runCandidate } = routeContextCandidates(context)
      const { run } = parseProviderWebhookRouteContext(runCandidate)

      return run(
        Effect.gen(function* () {
          const webhook = yield* (yield* RepoBindingService).webhook(params.repoBindingId)

          if (webhook.provider !== 'gitlab') return yield* new NotFoundError('RepoBinding webhook not found')
          const { bodyBytes, bodyText, payload } = yield* readWebhookBody(request)

          return yield* (yield* ChangeRequestProviderService).receiveWebhook({
            workspaceId: webhook.workspaceId,
            connectionId: webhook.connectionId,
            bindingWebhookSecret: webhook.secret,
            repoBindingId: params.repoBindingId,
            provider: 'gitlab',
            host: webhook.host,
            headers: providerHeaders(request),
            bodyBytes,
            bodyText,
            payload
          })
        })
      )
    },
    { params: bindingParams, parse: 'none', response: { 200: standardResponse(ChangeRequestProviderWebhookReceipt) } }
  )
  .post(
    '/repo-bindings/:repoBindingId/forge-events',
    ({ params, request, ...context }) => {
      const { run: runCandidate } = routeContextCandidates(context)
      const { run } = parseProviderWebhookRouteContext(runCandidate)

      return run(
        Effect.gen(function* () {
          const webhook = yield* (yield* RepoBindingService).webhook(params.repoBindingId)
          const provider = webhook.provider

          if (provider === 'github' || provider === 'gitlab' || provider === 'generic_git')
            return yield* new NotFoundError('RepoBinding webhook not found')
          const { bodyBytes, bodyText, payload } = yield* readWebhookBody(request)

          return yield* (yield* ChangeRequestProviderService).receiveWebhook({
            workspaceId: webhook.workspaceId,
            connectionId: webhook.connectionId,
            bindingWebhookSecret: webhook.secret,
            repoBindingId: params.repoBindingId,
            provider,
            host: webhook.host,
            headers: forgeHeaders(request),
            bodyBytes,
            bodyText,
            payload
          })
        })
      )
    },
    { params: bindingParams, parse: 'none', response: { 200: standardResponse(ChangeRequestProviderWebhookReceipt) } }
  )
  .post(
    '/workspaces/:workspaceId/connections/:provider/events',
    ({ params, query, request, ...context }) => {
      const { run: runCandidate } = routeContextCandidates(context)
      const { run } = parseProviderWebhookRouteContext(runCandidate)

      return run(
        Effect.gen(function* () {
          const { bodyBytes, bodyText, payload } = yield* readWebhookBody(request)

          return yield* Effect.gen(function* () {
            const service = yield* ChangeRequestProviderService

            return yield* service.receiveWebhook({
              workspaceId: params.workspaceId,
              provider: params.provider,
              ...(query.host === undefined ? undefined : { host: query.host }),
              headers: providerHeaders(request),
              bodyBytes,
              bodyText,
              payload
            })
          })
        })
      )
    },
    {
      params: standard(
        Schema.Struct({ workspaceId: Schema.String.check(Schema.isMinLength(1)), provider: ChangeRequestProvider })
      ),
      transform: rawQuery,
      query: standard(Schema.Struct({ host: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))) })),
      parse: 'none',
      response: { 200: standardResponse(ChangeRequestProviderWebhookReceipt) }
    }
  )
  .post(
    '/workspaces/:workspaceId/connections/monitoring/:key/alerts',
    ({ params, request, ...context }) => {
      const { run: runCandidate } = routeContextCandidates(context)
      const { run } = parseProviderWebhookRouteContext(runCandidate)

      return run(
        Effect.gen(function* () {
          const { bodyBytes } = yield* readWebhookBody(request)

          const admitted = yield* (yield* MonitoringConnections).receive({
            workspaceId: params.workspaceId,
            key: params.key,
            signature: optionalHeader(request.headers, 'X-Kitman-Signature'),
            timestamp: optionalHeader(request.headers, 'X-Kitman-Timestamp'),
            body: bodyBytes
          })

          return {
            eventId: admitted.event.id,
            startedRunCount: admitted.starts.filter(start => 'runId' in start).length
          }
        })
      )
    },
    {
      params: standard(
        Schema.Struct({
          workspaceId: Schema.String.check(Schema.isMinLength(1)),
          key: Schema.String.check(Schema.isMinLength(1))
        })
      ),
      parse: 'none',
      response: { 200: standardResponse(Schema.Struct({ eventId: Schema.String, startedRunCount: Schema.Int })) }
    }
  )
