import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import {
  embedderSpaceKey,
  type EmbeddingClaimInput,
  type EmbeddingClaimUnit,
  type EmbeddingCompleteInput,
  type RunnerEmbedderReport
} from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Clock from 'effect/Clock'
import * as Data from 'effect/Data'
import * as TestClock from 'effect/testing/TestClock'
import * as Deferred from 'effect/Deferred'
import * as Duration from 'effect/Duration'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as Layer from 'effect/Layer'
import * as Logger from 'effect/Logger'
import * as Match from 'effect/Match'
import * as Option from 'effect/Option'
import * as Queue from 'effect/Queue'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientError from 'effect/http/HttpClientError'
import type * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { WorkAvailable } from '@kitman/live/rpc/runner'
import type { EmbedderConfigEntry } from './embedder-detection'
import {
  createOpenAiEmbeddingClient,
  DefaultEmbeddingConcurrency,
  embeddingConcurrencyFromEnv,
  executeEmbeddingUnit,
  makeEmbeddingLaneState,
  parseRetryAfterMs,
  superviseEmbeddingLane
} from './embedding-lane'
import { makeReplicaSignals, superviseReplica, type RunnerReplicaControl } from './runner-replica'
import * as ConfigProvider from 'effect/ConfigProvider'

const makeEntry = (overrides: Partial<EmbedderConfigEntry> = {}): EmbedderConfigEntry => {
  const endpoint = overrides.endpoint ?? 'http://127.0.0.1:11434'
  const embeddingsUrl = overrides.embeddingsUrl ?? `${endpoint}/v1/embeddings`

  return {
    label: overrides.label ?? 'test-embedder',
    endpoint,
    embeddingsUrl,
    route: overrides.route ?? { kind: 'runner_host', host: '127.0.0.1' },
    model: overrides.model ?? 'nomic-embed-text',
    revision: overrides.revision ?? 'v1',
    maxInputs: overrides.maxInputs ?? 4,
    ...(overrides.apiKeyEnv === undefined ? undefined : { apiKeyEnv: overrides.apiKeyEnv })
  }
}

const makeReport = (
  entry: EmbedderConfigEntry,
  dimensions = 3,
  status: 'available' | 'unavailable' = 'available'
): RunnerEmbedderReport => ({
  spaceKey: embedderSpaceKey({ model: entry.model, revision: entry.revision, dimensions }),
  model: entry.model,
  revision: entry.revision,
  dimensions,
  maxInputs: entry.maxInputs,
  route: entry.route,
  status,
  ...(status === 'unavailable' ? { reason: 'Initial failure' } : undefined)
})

const makeIndexUnit = (overrides: Partial<EmbeddingClaimUnit> & { readonly spaceKey: string }): EmbeddingClaimUnit => ({
  id: overrides.id ?? 'unit-1',
  workspaceId: overrides.workspaceId ?? 'ws-1',
  teamId: overrides.teamId ?? null,
  embedderId: overrides.embedderId ?? 'emb-1',
  spaceKey: overrides.spaceKey,
  dimensions: overrides.dimensions ?? 3,
  purpose: 'index',
  fencingToken: overrides.fencingToken ?? 'fence-1',
  leaseId: overrides.leaseId ?? 'lease-1',
  leaseExpiresAt: overrides.leaseExpiresAt ?? '2026-12-31T18:00:00.000Z',
  sources: overrides.sources ?? [
    {
      sourceType: 'task',
      sourceId: 'src-1',
      generation: '1',
      slices: [
        { sliceKind: 'body', sliceId: 'slice-1', contentHash: 'h1', text: 'first slice text' },
        { sliceKind: 'body', sliceId: 'slice-2', contentHash: 'h2', text: 'second slice text' }
      ]
    }
  ]
})

const makeQueryUnit = (spaceKey: string, query: string, id = 'query-1'): EmbeddingClaimUnit => ({
  id,
  workspaceId: 'ws-1',
  teamId: null,
  embedderId: 'emb-1',
  spaceKey,
  dimensions: 3,
  purpose: 'query',
  fencingToken: 'fence-q',
  leaseId: 'lease-q',
  leaseExpiresAt: '2026-12-31T18:00:00.000Z',
  query
})

const StubEmbeddingsRequest = Schema.Struct({
  model: Schema.String,
  input: Schema.Array(Schema.String)
})

const decodeStubRequest = Schema.decodeUnknownOption(StubEmbeddingsRequest)

class MockTransportError extends Data.TaggedError('MockTransportError')<{ readonly message: string }> {}

const startLocalEmbeddingsServer = (
  handler: (
    body: { readonly model: string; readonly input: readonly string[] },
    req: Request
  ) => Response | Promise<Response>
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          return req.text().then(text => {
            const parsed = decodeStubRequest(decodeJsonStringSync(text))

            if (Option.isNone(parsed)) return new Response('Invalid request', { status: 400 })

            return handler(parsed.value, req)
          })
        }
      })

      return { server, url: `http://127.0.0.1:${server.port}` }
    }),
    ({ server }) => Effect.sync(() => void server.stop(true))
  )

const readRequestBodyText = (request: HttpClientRequest.HttpClientRequest): string =>
  Match.value(request.body).pipe(
    Match.tags({
      Uint8Array: part => new TextDecoder().decode(part.body),
      Raw: part => (RuntimeType.isString(part.body) ? part.body : '')
    }),
    Match.orElse(() => '')
  )

const mockHttpClient = (
  handler: (
    request: HttpClientRequest.HttpClientRequest,
    body: { readonly model: string; readonly input: readonly string[] }
  ) => Effect.Effect<Response, MockTransportError>
) =>
  HttpClient.make((request, _url, _signal) =>
    Effect.gen(function* () {
      const rawBody = readRequestBodyText(request)
      const parsedOption = decodeStubRequest(decodeJsonStringSync(rawBody))

      if (Option.isNone(parsedOption)) {
        return yield* new MockTransportError({ message: 'Invalid stub request body' })
      }

      const response = yield* handler(request, parsedOption.value)

      return HttpClientResponse.fromWeb(request, response)
    }).pipe(
      Effect.mapError(
        cause =>
          new HttpClientError.HttpClientError({
            reason: new HttpClientError.TransportError({
              request,
              cause,
              description: cause.message
            })
          })
      )
    )
  )

const collectLogs = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const entries: string[] = []

    const logger = Logger.make(options => {
      const parts = Array.isArray(options.message) ? options.message : [options.message]
      entries.push(
        parts
          .map(part => (RuntimeType.isString(part) ? part : encodeJsonStringSync(RuntimeType.toJsonValue(part))))
          .join(' ')
      )
    })

    const value = yield* effect.pipe(Effect.provide(Logger.layer([logger])))

    return { value, logs: entries.join('\n') }
  })

describe('embeddingConcurrencyFromEnv', () => {
  it.effect('defaults to 1 and validates positive integers', () =>
    Effect.gen(function* () {
      expect(DefaultEmbeddingConcurrency).toBe(1)

      const read = (env: Record<string, string>) =>
        embeddingConcurrencyFromEnv.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env))))

      expect(yield* read({})).toBe(1)
      expect(yield* read({ KITMAN_RUNNER_EMBEDDING_CONCURRENCY: '3' })).toBe(3)
      expect(yield* read({ KITMAN_RUNNER_EMBEDDING_CONCURRENCY: '0' })).toBe(1)
      expect(yield* read({ KITMAN_RUNNER_EMBEDDING_CONCURRENCY: '-2' })).toBe(1)
      expect(yield* read({ KITMAN_RUNNER_EMBEDDING_CONCURRENCY: 'abc' })).toBe(1)
    })
  )
})

describe('parseRetryAfterMs', () => {
  it('parses delta-seconds, HTTP dates, and falls back when absent or invalid', () => {
    const now = Date.UTC(2026, 11, 31, 16, 0, 0)
    expect(parseRetryAfterMs('7', now, 5_000)).toBe(7_000)
    expect(parseRetryAfterMs('0.5', now, 5_000)).toBe(500)
    expect(parseRetryAfterMs('Thu, 31 Dec 2026 16:00:12 GMT', now, 5_000)).toBe(12_000)
    expect(parseRetryAfterMs('Thu, 31 Dec 2026 15:59:59 GMT', now, 5_000)).toBe(0)
    expect(parseRetryAfterMs(undefined, now, 5_000)).toBe(5_000)
    expect(parseRetryAfterMs('not-a-delay', now, 5_000)).toBe(5_000)
    // Clamps oversized delta-seconds and far-future HTTP dates to maxRateLimitBackoffMs (300_000 ms).
    expect(parseRetryAfterMs('999999', now, 5_000)).toBe(300_000)
    expect(parseRetryAfterMs('Fri, 31 Dec 2027 16:00:00 GMT', now, 5_000)).toBe(300_000)
  })
})

describe('OpenAI-compatible embedding client', () => {
  it.live(
    'calls POST /v1/embeddings with Bearer token when apiKeyEnv is set, omits it when unset, and respects maxInputs',
    () =>
      Effect.gen(function* () {
        const calls: { readonly path: string; readonly auth: string | null; readonly inputs: readonly string[] }[] = []
        const secretKey = 'sk-embedding-secret-xyz'

        const server = yield* startLocalEmbeddingsServer((body, req) => {
          calls.push({
            path: new URL(req.url).pathname,
            auth: req.headers.get('authorization'),
            inputs: body.input
          })

          return Response.json({
            data: body.input.map((_, index) => ({ index, embedding: [index + 0.1, 0.2, 0.3] })),
            usage: { prompt_tokens: body.input.length * 10 }
          })
        })

        const httpClient = yield* HttpClient.HttpClient
        const entryWithKey = makeEntry({ endpoint: server.url, maxInputs: 2, apiKeyEnv: 'EMBED_KEY' })
        const reportWithKey = makeReport(entryWithKey)

        const clientWithKey = createOpenAiEmbeddingClient(entryWithKey, {
          httpClient,
          readEnv: name => Effect.succeed(name === 'EMBED_KEY' ? secretKey : undefined)
        })

        const unit = makeIndexUnit({
          spaceKey: reportWithKey.spaceKey,
          sources: [
            {
              sourceType: 'task',
              sourceId: 'src-1',
              generation: '1',
              slices: [
                { sliceKind: 'body', sliceId: 's1', contentHash: 'h1', text: 'one' },
                { sliceKind: 'body', sliceId: 's2', contentHash: 'h2', text: 'two' },
                { sliceKind: 'body', sliceId: 's3', contentHash: 'h3', text: 'three' },
                { sliceKind: 'body', sliceId: 's4', contentHash: 'h4', text: 'four' },
                { sliceKind: 'body', sliceId: 's5', contentHash: 'h5', text: 'five' }
              ]
            }
          ]
        })

        const resWithKey = yield* executeEmbeddingUnit(unit, clientWithKey)
        expect(calls).toHaveLength(3)
        expect(calls.map(c => c.inputs.length)).toEqual([2, 2, 1])
        expect(calls.every(c => c.path === '/v1/embeddings')).toBe(true)
        expect(calls.every(c => c.auth === `Bearer ${secretKey}`)).toBe(true)
        expect(resWithKey.complete.usage).toEqual({ inputTokens: 50 })
        expect(resWithKey.complete.results).toHaveLength(5)
        expect(resWithKey.complete.refused).toEqual([])

        calls.length = 0
        const entryWithoutKey = makeEntry({ endpoint: server.url, maxInputs: 3 })

        const clientWithoutKey = createOpenAiEmbeddingClient(entryWithoutKey, {
          httpClient,
          readEnv: () => Effect.undefined
        })

        const resWithoutKey = yield* executeEmbeddingUnit(
          makeQueryUnit(reportWithKey.spaceKey, 'find me'),
          clientWithoutKey
        )

        expect(calls).toHaveLength(1)
        expect(calls[0]?.auth).toBeNull()
        expect(resWithoutKey.complete.usage).toEqual({ inputTokens: 10 })
        expect(resWithoutKey.complete.error).toBeUndefined()
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(BunServices.layer, FetchHttpClient.layer)))
  )

  it.effect(
    'halves batch on too-large responses down to 1 input and places single refused input in refused with reason',
    () =>
      Effect.gen(function* () {
        const batchSizes: number[] = []
        const poisonedText = 'POISON_HUGE_TEXT_MUST_NOT_LEAK'

        const entry = makeEntry({ maxInputs: 4 })
        const report = makeReport(entry)

        const httpClient = mockHttpClient((_req, body) =>
          Effect.sync(() => {
            batchSizes.push(body.input.length)

            if (body.input.includes(poisonedText)) {
              return Response.json(
                { error: { message: `Input too large: ${poisonedText} exceeds context length` } },
                { status: 413 }
              )
            }

            return Response.json({
              data: body.input.map((_, index) => ({ index, embedding: [0.1, 0.2, 0.3] }))
            })
          })
        )

        const client = createOpenAiEmbeddingClient(entry, { httpClient })

        const unit = makeIndexUnit({
          spaceKey: report.spaceKey,
          sources: [
            {
              sourceType: 'task',
              sourceId: 'src-ok-1',
              generation: '1',
              slices: [{ sliceKind: 'body', sliceId: 's1', contentHash: 'h1', text: 'ok-1' }]
            },
            {
              sourceType: 'task',
              sourceId: 'src-poison',
              generation: '1',
              slices: [{ sliceKind: 'body', sliceId: 's2', contentHash: 'h2', text: poisonedText }]
            },
            {
              sourceType: 'task',
              sourceId: 'src-ok-2',
              generation: '1',
              slices: [{ sliceKind: 'body', sliceId: 's3', contentHash: 'h3', text: 'ok-2' }]
            },
            {
              sourceType: 'task',
              sourceId: 'src-ok-3',
              generation: '1',
              slices: [{ sliceKind: 'body', sliceId: 's4', contentHash: 'h4', text: 'ok-3' }]
            }
          ]
        })

        const result = yield* executeEmbeddingUnit(unit, client)
        expect(batchSizes).toEqual([4, 2, 1, 1, 2])
        expect(result.complete.error).toBeUndefined()
        expect(result.complete.results.map(item => item.sourceId)).toEqual(['src-ok-1', 'src-ok-2', 'src-ok-3'])
        expect(result.complete.refused).toHaveLength(1)
        expect(result.complete.refused[0]?.sourceId).toBe('src-poison')
        expect(result.complete.refused[0]?.reason).toContain('too large')
        expect(result.complete.refused[0]?.reason).not.toContain(poisonedText)
        // No `usage.prompt_tokens` in response => `usage: null`.
        expect(result.complete.usage).toBeNull()
      })
  )

  it.effect('reports usage: { inputTokens } when prompt_tokens is present and null when absent', () =>
    Effect.gen(function* () {
      const entry = makeEntry({ maxInputs: 4 })
      const report = makeReport(entry)
      let includeUsage = true

      const httpClient = mockHttpClient((_req, body) =>
        Effect.sync(() => {
          const payload = includeUsage
            ? { data: body.input.map((_, index) => ({ index, embedding: [1, 2, 3] })), usage: { prompt_tokens: 42 } }
            : { data: body.input.map((_, index) => ({ index, embedding: [1, 2, 3] })) }

          return Response.json(payload)
        })
      )

      const client = createOpenAiEmbeddingClient(entry, { httpClient })

      const withUsage = yield* executeEmbeddingUnit(makeQueryUnit(report.spaceKey, 'q1'), client)
      expect(withUsage.complete.usage).toEqual({ inputTokens: 42 })

      includeUsage = false
      const withoutUsage = yield* executeEmbeddingUnit(makeQueryUnit(report.spaceKey, 'q2'), client)
      expect(withoutUsage.complete.usage).toBeNull()
    })
  )

  it.effect('fails closed with unavailable on vector dimension mismatch or empty vector', () =>
    Effect.gen(function* () {
      const entry = makeEntry({ maxInputs: 4 })
      const report = makeReport(entry, 3)

      const mismatchClient = createOpenAiEmbeddingClient(entry, {
        httpClient: mockHttpClient((_req, body) =>
          Effect.succeed(
            Response.json({
              data: body.input.map((_, index) => ({ index, embedding: [0.1, 0.2] }))
            })
          )
        )
      })

      const queryMismatch = yield* executeEmbeddingUnit(makeQueryUnit(report.spaceKey, 'q'), mismatchClient)
      expect(queryMismatch.complete.results).toEqual([])
      expect(queryMismatch.complete.error?.code).toBe('unavailable')
      expect(queryMismatch.complete.error?.reason).toContain('2 dimensions')
      expect(queryMismatch.complete.error?.reason).toContain('expected 3')

      const indexMismatch = yield* executeEmbeddingUnit(makeIndexUnit({ spaceKey: report.spaceKey }), mismatchClient)
      expect(indexMismatch.complete.results).toEqual([])
      expect(indexMismatch.complete.refused).toEqual([])
      expect(indexMismatch.complete.usage).toBeNull()
      expect(indexMismatch.complete.error?.code).toBe('unavailable')
      expect(indexMismatch.complete.error?.reason).toContain('2 dimensions')

      const emptyClient = createOpenAiEmbeddingClient(entry, {
        httpClient: mockHttpClient((_req, body) =>
          Effect.succeed(
            Response.json({
              data: body.input.map((_, index) => ({ index, embedding: [] }))
            })
          )
        )
      })

      const emptyResult = yield* executeEmbeddingUnit(makeQueryUnit(report.spaceKey, 'q'), emptyClient)
      expect(emptyResult.complete.results).toEqual([])
      expect(emptyResult.complete.error?.code).toBe('unavailable')
      expect(emptyResult.complete.error?.reason).toContain('empty')
    })
  )

  it.effect('rejects partial-index responses where only some items specify index', () =>
    Effect.gen(function* () {
      const entry = makeEntry({ maxInputs: 4 })
      const report = makeReport(entry, 3)

      const partialClient = createOpenAiEmbeddingClient(entry, {
        httpClient: mockHttpClient(() =>
          Effect.succeed(
            Response.json({
              data: [{ index: 0, embedding: [0.1, 0.2, 0.3] }, { embedding: [0.4, 0.5, 0.6] }]
            })
          )
        )
      })

      const result = yield* executeEmbeddingUnit(makeIndexUnit({ spaceKey: report.spaceKey }), partialClient)
      expect(result.complete.results).toEqual([])
      expect(result.complete.error?.code).toBe('unavailable')
      expect(result.complete.error?.reason).toContain('indices')
    })
  )

  it.effect('redacts secrets and input text crossing index 1,000 before truncating', () =>
    Effect.gen(function* () {
      const secretKey = 'sk-crossing-boundary-secret-value-123456'
      const inputText = 'SENSITIVE_INPUT_CROSSING_1000_BOUNDARY'
      const entry = makeEntry({ maxInputs: 2, apiKeyEnv: 'BOUNDARY_KEY' })
      const report = makeReport(entry, 3)

      // Long URL pushes the secret and input text across index 1,000, while collapsing to `[url]` brings them into view.
      const paddingUrl = `https://example.com/${'a'.repeat(968)}`
      expect(paddingUrl.length).toBe(988)
      const bodyWithSecret = `${paddingUrl} ${secretKey} ${inputText}`
      expect(bodyWithSecret.indexOf(secretKey)).toBeLessThan(1_000)
      expect(bodyWithSecret.indexOf(secretKey) + secretKey.length).toBeGreaterThan(1_000)

      const client = createOpenAiEmbeddingClient(entry, {
        readEnv: name => Effect.succeed(name === 'BOUNDARY_KEY' ? secretKey : undefined),
        httpClient: mockHttpClient(() => Effect.succeed(new Response(bodyWithSecret, { status: 500 })))
      })

      const result = yield* executeEmbeddingUnit(makeQueryUnit(report.spaceKey, inputText), client)
      expect(result.complete.error?.code).toBe('unavailable')
      expect(result.complete.error?.reason).toContain('[url]')
      expect(result.complete.error?.reason).toContain('[redacted]')
      expect(result.complete.error?.reason).toContain('[text]')
      expect(result.complete.error?.reason).not.toContain('sk-crossing')
      expect(result.complete.error?.reason).not.toContain('SENSITIVE_INPUT')
    })
  )
})

describe('superviseEmbeddingLane', () => {
  it.effect(
    'runs embedding work independently while all Run slots are busy and wakes on live RPC WorkAvailable signal',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const runSlotStarted = yield* Deferred.make<void>()
          const releaseRunSlot = yield* Deferred.make<void>()
          const embeddingClaimed = yield* Queue.unbounded<EmbeddingClaimInput>()
          const embeddingCompleted = yield* Deferred.make<EmbeddingCompleteInput>()
          const signals = yield* makeReplicaSignals

          const entry = makeEntry({ model: 'fast-embed', revision: 'r1', maxInputs: 4 })
          const report = makeReport(entry, 3, 'available')
          const unavailableEntry = makeEntry({ model: 'dead-embed', revision: 'r1', maxInputs: 4 })
          const unavailableReport = makeReport(unavailableEntry, 3, 'unavailable')

          const httpClient = mockHttpClient((_req, body) =>
            Effect.sync(() =>
              Response.json({
                data: body.input.map((_, index) => ({ index, embedding: [0.5, 0.5, 0.5] })),
                usage: { prompt_tokens: 7 }
              })
            )
          )

          const state = makeEmbeddingLaneState({ httpClient })
          state.updateFromDetection([
            { entry, report },
            { entry: unavailableEntry, report: unavailableReport }
          ])

          const runClaimed = yield* Ref.make(false)

          const replicaControl = (): RunnerReplicaControl => ({
            claim: () =>
              Effect.gen(function* () {
                const already = yield* Ref.getAndSet(runClaimed, true)

                if (already) return {}

                return {
                  // SAFETY: minimal WorkUnit stub used only to occupy the sole Run slot while the embedding lane runs.
                  workUnit: {
                    id: 'run-wu-1',
                    runId: 'run-1',
                    workspaceId: 'ws-1',
                    teamId: 'team-1',
                    kind: 'orchestration',
                    status: 'active',
                    resourceClass: 'io',
                    createdAt: '2026-12-31T16:00:00.000Z',
                    updatedAt: '2026-12-31T16:00:00.000Z',
                    lease: {
                      leaseOwnerId: 'runner-1',
                      runnerReplicaId: 'rep-1',
                      leaseId: 'lease-run-1',
                      attempt: 1,
                      fencingToken: '1',
                      capacitySlot: 'io-1',
                      lastHeartbeatAt: '2026-12-31T16:00:00.000Z',
                      leaseExpiresAt: '2026-12-31T16:05:00.000Z'
                    },
                    bundleDigest: 'digest',
                    payload: {}
                  } as never
                }
              }),
            heartbeatReplica: () => Effect.void,
            heartbeatWork: () => Effect.succeed({ settled: false }),
            complete: () => Effect.void,
            release: () => Effect.void,
            releaseUnstarted: () => Effect.void
          })

          yield* Effect.forkScoped(
            superviseReplica({
              slots: ['io-1'],
              control: replicaControl,
              signals,
              executor: {
                execute: () =>
                  Effect.andThen(
                    Deferred.succeed(runSlotStarted, undefined),
                    Effect.andThen(
                      Deferred.await(releaseRunSlot),
                      Effect.succeed({ status: 'completed' as const, output: {} })
                    )
                  )
              }
            })
          )

          // Fill the sole Run slot completely.
          yield* Deferred.await(runSlotStarted)

          let queryQueued = false

          yield* Effect.forkScoped(
            superviseEmbeddingLane({
              runnerReplicaId: 'rep-1',
              state,
              signals,
              idleRecheck: Duration.minutes(10),
              control: {
                claimEmbedding: input =>
                  Effect.gen(function* () {
                    yield* Queue.offer(embeddingClaimed, input)

                    if (!queryQueued) return {}
                    queryQueued = false

                    return { workUnit: makeQueryUnit(report.spaceKey, 'secret query text that must not be logged') }
                  }),
                completeEmbedding: input =>
                  Effect.andThen(
                    Deferred.succeed(embeddingCompleted, input),
                    Effect.succeed({ settled: true, status: 'completed' as const })
                  )
              }
            })
          )

          // First idle claim happens with only available space keys.
          const firstClaim = yield* Queue.take(embeddingClaimed)
          expect(firstClaim.spaceKeys).toEqual([report.spaceKey])
          expect(firstClaim.spaceKeys).not.toContain(unavailableReport.spaceKey)

          // Push live RPC wake signal when a query embedding appears; lane wakes immediately even while Run slot is still blocked.
          queryQueued = true
          yield* signals.push(WorkAvailable.make({}))

          const secondClaim = yield* Queue.take(embeddingClaimed)
          expect(secondClaim.spaceKeys).toEqual([report.spaceKey])

          const completed = yield* Deferred.await(embeddingCompleted)
          expect(completed.unitId).toBe('query-1')
          expect(completed.usage).toEqual({ inputTokens: 7 })
          expect(completed.error).toBeUndefined()

          yield* Deferred.succeed(releaseRunSlot, undefined)
        })
      )
  )

  it.effect('runs multiple embedding units concurrently when embeddingConcurrency > 1', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const entry = makeEntry({ maxInputs: 4 })
        const report = makeReport(entry)
        const firstInFlight = yield* Deferred.make<void>()
        const releaseFirst = yield* Deferred.make<void>()
        const secondStartedWhileFirstBlocked = yield* Deferred.make<void>()
        let callCount = 0

        const httpClient = mockHttpClient((_req, body) =>
          Effect.gen(function* () {
            callCount += 1
            const current = callCount

            if (current === 1) {
              yield* Deferred.succeed(firstInFlight, undefined)
              yield* Deferred.await(releaseFirst)
            } else {
              yield* Deferred.succeed(secondStartedWhileFirstBlocked, undefined)
              yield* Deferred.succeed(releaseFirst, undefined)
            }

            return Response.json({
              data: body.input.map((_, index) => ({ index, embedding: [1, 2, 3] })),
              usage: { prompt_tokens: 1 }
            })
          })
        )

        const state = makeEmbeddingLaneState({ httpClient })
        state.updateFromDetection([{ entry, report }])

        const completions = yield* Queue.unbounded<EmbeddingCompleteInput>()
        let nextId = 0

        yield* Effect.forkScoped(
          superviseEmbeddingLane({
            runnerReplicaId: 'rep-1',
            state,
            concurrency: 2,
            idleRecheck: Duration.seconds(60),
            control: {
              claimEmbedding: () =>
                Effect.sync(() => {
                  if (nextId >= 2) return {}
                  nextId += 1

                  return { workUnit: makeQueryUnit(report.spaceKey, `q-${nextId}`, `q-${nextId}`) }
                }),
              completeEmbedding: input =>
                Effect.andThen(
                  Queue.offer(completions, input),
                  Effect.succeed({ settled: true, status: 'completed' as const })
                )
            }
          })
        )

        yield* Deferred.await(firstInFlight)
        yield* Deferred.await(secondStartedWhileFirstBlocked)
        const c1 = yield* Queue.take(completions)
        const c2 = yield* Queue.take(completions)
        expect([c1.unitId, c2.unitId].toSorted()).toEqual(['q-1', 'q-2'])
      })
    )
  )

  it.effect(
    'on HTTP 429, completes rate_limited, stops claiming that space until Retry-After (or backoff), and resumes afterwards',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const entry = makeEntry({ maxInputs: 2 })
          const report = makeReport(entry)
          let calls = 0

          const httpClient = mockHttpClient(() =>
            Effect.sync(() => {
              calls += 1

              if (calls === 1) {
                return new Response(encodeJsonStringSync({ error: { message: 'rate limit hit' } }), {
                  status: 429,
                  headers: { 'retry-after': '10' }
                })
              }

              if (calls === 2) {
                return new Response(encodeJsonStringSync({ error: { message: 'rate limit without header' } }), {
                  status: 429
                })
              }

              return Response.json({
                data: [{ index: 0, embedding: [1, 2, 3] }],
                usage: { prompt_tokens: 3 }
              })
            })
          )

          const state = makeEmbeddingLaneState({ httpClient, rateLimitBackoffBaseMs: 5_000 })
          state.updateFromDetection([{ entry, report }])

          const completions = yield* Queue.unbounded<EmbeddingCompleteInput>()
          const claimTimes = yield* Ref.make<number[]>([])
          let nextUnitIndex = 0

          const lane = yield* Effect.forkScoped(
            superviseEmbeddingLane({
              runnerReplicaId: 'rep-1',
              state,
              idleRecheck: Duration.seconds(60),
              control: {
                claimEmbedding: () =>
                  Effect.gen(function* () {
                    const now = yield* Clock.currentTimeMillis
                    yield* Ref.update(claimTimes, list => [...list, now])

                    if (nextUnitIndex >= 3) return {}
                    nextUnitIndex += 1

                    return { workUnit: makeQueryUnit(report.spaceKey, `q-${nextUnitIndex}`, `q-${nextUnitIndex}`) }
                  }),
                completeEmbedding: input =>
                  Effect.andThen(
                    Queue.offer(completions, input),
                    Effect.succeed({ settled: true, status: 'failed' as const })
                  )
              }
            })
          )

          // First unit gets 429 with Retry-After: 10s
          const first = yield* Queue.take(completions)
          expect(first.error?.code).toBe('rate_limited')
          expect(first.error?.reason).toContain('rate limit hit')

          // Advance 9s — still paused, must NOT claim yet.
          yield* Effect.yieldNow
          yield* TestClock.adjust('9 seconds')
          expect(yield* Ref.get(claimTimes)).toHaveLength(1)

          // Advance 1s more (total 10s) — pause expires, claims second unit which gets 429 without Retry-After (uses 10s exponential backoff since attempts=1).
          yield* TestClock.adjust('1 second')
          const second = yield* Queue.take(completions)
          expect(second.error?.code).toBe('rate_limited')

          // Advance 9s — still backed off (5s * 2^1 = 10s).
          yield* Effect.yieldNow
          yield* TestClock.adjust('9 seconds')
          expect(yield* Ref.get(claimTimes)).toHaveLength(2)

          // Advance 1s more — claims third unit and succeeds!
          yield* TestClock.adjust('1 second')
          const third = yield* Queue.take(completions)
          expect(third.error).toBeUndefined()
          expect(third.usage).toEqual({ inputTokens: 3 })

          yield* Fiber.interrupt(lane)
        })
      )
  )

  it.effect(
    'on 401/403 or unreachable endpoint, completes unavailable, marks entry unavailable in next heartbeat with reason, and never logs keys or input text',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const secretKey = 'sk-ultra-secret-token-401'
          const inputText = 'TOP_SECRET_DOCUMENT_CONTENT_ABC123'
          const entry401 = makeEntry({ model: 'auth-fail', revision: 'r1', apiKeyEnv: 'AUTH_FAIL_KEY' })
          const report401 = makeReport(entry401)
          const entryDown = makeEntry({ model: 'down-host', revision: 'r1' })
          const reportDown = makeReport(entryDown)

          const httpClient = mockHttpClient(req => {
            if (req.url.includes('auth-fail') || req.headers.authorization === `Bearer ${secretKey}`) {
              return Effect.succeed(
                new Response(
                  encodeJsonStringSync({ error: { message: `Unauthorized key ${secretKey} for ${inputText}` } }),
                  {
                    status: 401
                  }
                )
              )
            }

            return Effect.fail(
              new MockTransportError({
                message: `ECONNREFUSED talking to ${entryDown.embeddingsUrl} with ${inputText}`
              })
            )
          })

          const state = makeEmbeddingLaneState({
            httpClient,
            readEnv: name => Effect.succeed(name === 'AUTH_FAIL_KEY' ? secretKey : undefined)
          })

          const initialReports = state.updateFromDetection([
            { entry: entry401, report: report401 },
            { entry: entryDown, report: reportDown }
          ])

          const completions = yield* Queue.unbounded<EmbeddingCompleteInput>()

          const queue: EmbeddingClaimUnit[] = [
            makeIndexUnit({
              id: 'u-401',
              spaceKey: report401.spaceKey,
              sources: [
                {
                  sourceType: 'task',
                  sourceId: 's-1',
                  generation: '1',
                  slices: [{ sliceKind: 'body', sliceId: 'sl-1', contentHash: 'h1', text: inputText }]
                }
              ]
            }),
            makeIndexUnit({
              id: 'u-down',
              spaceKey: reportDown.spaceKey,
              sources: [
                {
                  sourceType: 'task',
                  sourceId: 's-2',
                  generation: '1',
                  slices: [{ sliceKind: 'body', sliceId: 'sl-2', contentHash: 'h2', text: inputText }]
                }
              ]
            })
          ]

          const { logs } = yield* collectLogs(
            Effect.gen(function* () {
              const lane = yield* Effect.forkScoped(
                superviseEmbeddingLane({
                  runnerReplicaId: 'rep-1',
                  state,
                  idleRecheck: Duration.seconds(60),
                  control: {
                    claimEmbedding: () =>
                      Effect.sync(() => {
                        const next = queue.shift()

                        return next === undefined ? {} : { workUnit: next }
                      }),
                    completeEmbedding: input =>
                      Effect.andThen(
                        Queue.offer(completions, input),
                        Effect.succeed({ settled: true, status: 'failed' as const })
                      )
                  }
                })
              )

              const c1 = yield* Queue.take(completions)
              expect(c1.unitId).toBe('u-401')
              expect(c1.error?.code).toBe('unavailable')
              expect(c1.error?.reason).not.toContain(secretKey)
              expect(c1.error?.reason).not.toContain(inputText)

              const c2 = yield* Queue.take(completions)
              expect(c2.unitId).toBe('u-down')
              expect(c2.error?.code).toBe('unavailable')
              expect(c2.error?.reason).not.toContain(inputText)

              // Both spaces are excluded from future claims immediately.
              const now = yield* Clock.currentTimeMillis
              expect(state.availableSpaceKeys(now)).toEqual([])

              // Building a heartbeat payload must NOT mark unavailable entries reported before the heartbeat succeeds.
              const unconfirmedReports = state.overlayReports(initialReports)
              const h401 = unconfirmedReports.find(item => item.spaceKey === report401.spaceKey)
              const hDown = unconfirmedReports.find(item => item.spaceKey === reportDown.spaceKey)
              expect(h401?.status).toBe('unavailable')
              expect(h401?.reason).toContain('Unauthorized')
              expect(h401?.reason).not.toContain(secretKey)
              expect(h401?.reason).not.toContain(inputText)
              expect(hDown?.status).toBe('unavailable')
              expect(hDown?.reason).toContain('ECONNREFUSED')
              expect(hDown?.reason).not.toContain(inputText)

              // Without confirmReported, a healthy probe does NOT clear the unreported failure.
              const stillUnavailable = state.updateFromDetection([
                { entry: entry401, report: report401 },
                { entry: entryDown, report: reportDown }
              ])

              expect(stillUnavailable.every(item => item.status === 'unavailable')).toBe(true)
              expect(state.availableSpaceKeys(now)).toEqual([])

              // Confirming delivery marks both reported; a subsequent healthy probe then restores service.
              state.confirmReported(unconfirmedReports)

              const recovered = state.updateFromDetection([
                { entry: entry401, report: report401 },
                { entry: entryDown, report: reportDown }
              ])

              expect(recovered.every(item => item.status === 'available')).toBe(true)
              expect(state.availableSpaceKeys(now)).toEqual([report401.spaceKey, reportDown.spaceKey])

              yield* Fiber.interrupt(lane)
            })
          )

          expect(logs).not.toContain(secretKey)
          expect(logs).not.toContain(inputText)
        })
      )
  )
})
