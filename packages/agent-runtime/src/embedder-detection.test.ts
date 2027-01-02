import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { EmbedderProbeString, embedderSpaceKey } from '@kitman/core'
import { decodeJsonStringSync, encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Path from 'effect/Path'
import * as Schema from 'effect/Schema'
import { detectEmbedders, parseEmbedderEndpoint, parseEmbeddersConfig, probeEmbedder } from './embedder-detection'

const StubRequest = Schema.Struct({ model: Schema.String, input: Schema.String })

const startStubEmbeddingsServer = (
  handler: (body: { readonly model: string; readonly input: string } | undefined, req: Request) => Response
) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const server = Bun.serve({
        hostname: '127.0.0.1',
        port: 0,
        fetch(req) {
          return req.text().then(text => {
            const parsed =
              text.length > 0 ? Schema.decodeUnknownOption(StubRequest)(decodeJsonStringSync(text)) : undefined

            return handler(parsed?._tag === 'Some' ? parsed.value : undefined, req)
          })
        }
      })

      return { server, url: `http://127.0.0.1:${server.port}` }
    }),
    ({ server }) => Effect.sync(() => void server.stop(true))
  )

describe('embedder-detection', () => {
  it.live(
    'loads an embedders file against a stub /v1/embeddings server, rejects invalid entries by field name, and reports the rest without leaking keys',
    () =>
      Effect.gen(function* () {
        const receivedInputs: ({ readonly model: string; readonly input: string } | undefined)[] = []
        const receivedAuth: (string | null)[] = []
        const secretKey = 'sk-test-embedder-secret-value-999'

        const stub = yield* startStubEmbeddingsServer((body, req) => {
          receivedInputs.push(body)
          receivedAuth.push(req.headers.get('authorization'))

          if (body?.model === 'too-wide')
            return Response.json({ data: [{ embedding: Array.from({ length: 4001 }, () => 0.1) }] })

          return Response.json({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] })
        })

        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-embedders-' })
        const file = path.join(dir, 'embedders.json')

        yield* fs.writeFileString(
          file,
          encodeJsonStringSync([
            {
              label: 'local-good',
              endpoint: stub.url,
              model: 'nomic-embed-text',
              revision: 'sha256:abc123',
              maxInputs: 128,
              apiKeyEnv: 'STUB_EMBEDDER_KEY'
            },
            {
              label: 'missing-revision',
              endpoint: stub.url,
              model: 'nomic-embed-text',
              maxInputs: 64
            },
            {
              label: 'missing-max-inputs',
              endpoint: stub.url,
              model: 'nomic-embed-text',
              revision: 'sha256:def456'
            },
            {
              label: 'creds-in-url',
              endpoint: 'http://user:pass@127.0.0.1:9999',
              model: 'nomic-embed-text',
              revision: 'sha256:ghi789',
              maxInputs: 64
            },
            {
              label: 'user-only-creds-in-url',
              endpoint: 'http://user@127.0.0.1:9999',
              model: 'nomic-embed-text',
              revision: 'sha256:jkl012',
              maxInputs: 64
            },
            {
              label: 'too-many-dims',
              endpoint: stub.url,
              model: 'too-wide',
              revision: 'v1',
              maxInputs: 16
            }
          ])
        )

        const result = yield* detectEmbedders({
          file,
          readEnv: name => Effect.succeed(name === 'STUB_EMBEDDER_KEY' ? secretKey : undefined)
        })

        expect(result.configured).toBe(true)
        expect(result.errors).toHaveLength(4)
        expect(result.errors[0]).toContain('missing-revision')
        expect(result.errors[0]).toContain('revision')
        expect(result.errors[1]).toContain('missing-max-inputs')
        expect(result.errors[1]).toContain('maxInputs')
        expect(result.errors[2]).toContain('creds-in-url')
        expect(result.errors[2]).toContain('credentials')
        expect(result.errors[3]).toContain('user-only-creds-in-url')
        expect(result.errors[3]).toContain('credentials')

        expect(result.reports).toEqual([
          {
            spaceKey: embedderSpaceKey({ model: 'nomic-embed-text', revision: 'sha256:abc123', dimensions: 4 }),
            model: 'nomic-embed-text',
            revision: 'sha256:abc123',
            dimensions: 4,
            maxInputs: 128,
            route: { kind: 'runner_host', host: '127.0.0.1' },
            status: 'available'
          },
          {
            spaceKey: embedderSpaceKey({ model: 'too-wide', revision: 'v1', dimensions: 4001 }),
            model: 'too-wide',
            revision: 'v1',
            dimensions: 4001,
            maxInputs: 16,
            route: { kind: 'runner_host', host: '127.0.0.1' },
            status: 'unavailable',
            reason: 'Dimensions 4001 exceed the HNSW halfvec limit of 4000'
          }
        ])

        expect(receivedInputs[0]).toEqual({ model: 'nomic-embed-text', input: EmbedderProbeString })
        expect(receivedAuth[0]).toBe(`Bearer ${secretKey}`)
        expect(encodeJsonStringSync(result)).not.toContain(secretKey)
      }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it('extracts a bare network host with no path, port, query, or key', () => {
    const parsed = parseEmbedderEndpoint('https://API.OpenAI.com:8443/v1/embeddings?foo=bar#baz', '"openai"')

    expect(parsed).toEqual({
      embeddingsUrl: 'https://api.openai.com:8443/v1/embeddings',
      route: { kind: 'network', host: 'api.openai.com' }
    })
  })

  it.live('marks probe failures unavailable and redacts the API key from the reason', () =>
    Effect.gen(function* () {
      const secretKey = 'sk-super-secret-do-not-leak'

      const result = parseEmbeddersConfig([
        {
          label: 'remote',
          endpoint: 'https://embed.example.com',
          model: 'embed-v1',
          revision: '2026-01-01',
          maxInputs: 32,
          apiKeyEnv: 'REMOTE_KEY'
        }
      ])

      expect(result.errors).toEqual([])
      const [entry] = result.entries

      expect(entry).toBeDefined()

      if (entry === undefined) return

      const report = yield* probeEmbedder(entry, {
        readEnv: () => Effect.succeed(secretKey),
        fetch: () =>
          Promise.reject(
            new Error(
              `failed with ${secretKey} reading "/home/alice/secret.json" at https://embed.example.com/v1/embeddings`
            )
          )
      })

      expect(report.status).toBe('unavailable')
      expect(report.dimensions).toBe(0)
      expect(report.route).toEqual({ kind: 'network', host: 'embed.example.com' })
      expect(report.reason).toBeDefined()
      expect(report.reason).not.toContain(secretKey)
      expect(report.reason).not.toContain('/home/alice/secret.json')
      expect(report.reason).toContain('[path]')
    })
  )

  it.live('returns configured: false when KITMAN_RUNNER_EMBEDDERS_FILE is unset', () =>
    detectEmbedders({ readEnv: () => Effect.undefined }).pipe(
      Effect.tap(result => {
        expect(result).toEqual({ configured: false, reports: [], errors: [] })

        return Effect.void
      }),
      Effect.scoped,
      Effect.provide(BunServices.layer)
    )
  )
})
