import { encodeJsonStringSync } from '@kitman/core/json'
import { TestFailure } from '@kitman/core/test-failure'
import type {
  TaskAsset,
  TaskAssetCompleteResponse,
  TaskAssetDeleteResponse,
  TaskAssetDownloadUrlResponse,
  TaskAssetUploadResponse
} from '@kitman/core'
import { StorageQuotaExceeded } from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { describe, expect, it } from '@effect/vitest'
import { createApp } from '../app'
import type { ActorContext } from '../auth/actor-context'
import type { AppConfigValue } from '../infra/config'
import { AssetStorageService } from '../services/asset-storage.service'
import {
  TaskAssetService,
  type TaskAssetDeleteOptions,
  type TaskAssetListOptions
} from '../services/task-asset.service'

const testConfig: AppConfigValue = {
  // SAFETY: test double; only the members this test exercises are provided.
  postgresUrl: '<redacted>' as never,
  // SAFETY: test double; only the members this test exercises are provided.
  betterAuthSecret: '<redacted>' as never,
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

type SessionUser = { readonly user: { id: string }; readonly session: { activeOrganizationId: string } }

type TestActorAuth = {
  readonly getSession: () => Promise<SessionUser | null>
  readonly getAgentSession: () => Promise<null>
}

const defaultAuth: TestActorAuth = {
  getSession: () => Promise.resolve({ user: { id: 'user_1' }, session: { activeOrganizationId: 'ws_1' } }),
  getAgentSession: () => Promise.resolve(null)
}

const asset: TaskAsset = {
  id: 'asset-1',
  workspaceId: 'ws_1',
  taskId: 'task-1',
  filename: 'report.txt',
  contentType: 'text/plain',
  byteSize: 11,
  checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9',
  status: 'available',
  createdByActorType: 'human',
  createdByActorId: 'user_1',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z'
}

function createTestApp<R>(context: Context.Context<R>) {
  return createTestAppWithAuth(context)
}

function createTestAppWithAuth<R>(context: Context.Context<R>, auth: Partial<TestActorAuth> = {}) {
  return createApp({
    context,
    config: testConfig,
    // SAFETY: test double; only the members this test exercises are provided.
    auth: {
      handler: () => new Response('auth'),
      api: {
        getSession: auth.getSession ?? defaultAuth.getSession,
        getAgentSession: auth.getAgentSession ?? defaultAuth.getAgentSession
      }
    } as never
  })
}

function expectNoStorageInternals<ValueType>(value: ValueType) {
  const serialized = JSON.stringify(value)

  expect(serialized).not.toContain('bucket')
  expect(serialized).not.toContain('objectKey')
  expect(serialized).not.toContain('endpoint')
}

function streamingBody(
  chunks: string[],
  options: { readonly highWaterMark?: number; readonly onChunk?: () => void } = {}
) {
  const encoder = new TextEncoder()
  let index = 0

  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        const chunk = chunks[index++]

        if (chunk === undefined) {
          controller.close()

          return
        }

        options.onChunk?.()
        controller.enqueue(encoder.encode(chunk))
      }
    },
    { highWaterMark: options.highWaterMark ?? 1 }
  )
}

describe('Task asset routes', () => {
  // Over a real server: `app.handle` never shows a body Elysia has read first.
  it.live('takes a file of any type at its address, from a CLI or a Runner that sends no login with it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const uploads: string[] = []

        const context = Context.empty().pipe(
          Context.add(
            AssetStorageService,
            AssetStorageService.of({
              provider: 'local',
              bucket: 'local',
              maxBytes: 1000,
              presignSeconds: 900,
              createUploadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
              createDownloadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
              digest: () => Effect.fail(new TestFailure({ message: 'not used' })),
              deleteObject: () => Effect.fail(new TestFailure({ message: 'not used' })),
              putLocalObject: ({ body, contentType }) =>
                Effect.promise(() => new Response(body).text()).pipe(
                  Effect.map(text => {
                    uploads.push(`${contentType} ${text}`)

                    return { etag: '"etag"' }
                  })
                ),
              getLocalObject: () => Effect.fail(new TestFailure({ message: 'not used' }))
            })
          )
        )

        const app = yield* createTestAppWithAuth(context, {
          getSession: () => Promise.resolve(null),
          getAgentSession: () => Promise.resolve(null)
        })

        const server = yield* Effect.acquireRelease(
          Effect.sync(() => app.listen({ port: 0, hostname: '127.0.0.1' })),
          server => Effect.promise(() => Promise.resolve(server.stop(true)))
        )

        const files = [
          ['text/plain', 'hello'],
          ['application/json', '{"a":1}'],
          ['application/x-www-form-urlencoded', 'a=1'],
          ['application/octet-stream', 'bytes']
        ] as const

        for (const [contentType, body] of files) {
          const response = yield* HttpClient.execute(
            HttpClientRequest.put(new URL('/v1/_local-assets/upload-token', server.server?.url)).pipe(
              HttpClientRequest.bodyText(body, contentType)
            )
          )

          expect(response.status).toBe(204)
        }

        expect(uploads).toEqual(files.map(file => file.join(' ')))
      })
    ).pipe(Effect.provide(FetchHttpClient.layer))
  )

  it.effect('does not pull an invalid local upload body before token validation', () =>
    Effect.gen(function* () {
      let pulls = 0
      let validationCalls = 0

      const context = Context.empty().pipe(
        Context.add(
          AssetStorageService,
          AssetStorageService.of({
            provider: 'local',
            bucket: 'local',
            maxBytes: 100,
            presignSeconds: 900,
            createUploadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            createDownloadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            digest: () => Effect.fail(new TestFailure({ message: 'not used' })),
            deleteObject: () => Effect.fail(new TestFailure({ message: 'not used' })),
            putLocalObject: () => {
              validationCalls += 1

              return Effect.fail(new TestFailure({ message: 'Local asset URL is invalid' }))
            },
            getLocalObject: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      // SAFETY: test double; only the members this test exercises are provided.
      const request = new Request('http://localhost/v1/_local-assets/invalid-token', {
        method: 'PUT',
        headers: { 'content-type': 'text/plain' },
        body: streamingBody(['hello'], { highWaterMark: 0, onChunk: () => (pulls += 1) }),
        duplex: 'half'
      } as RequestInit)

      const response = yield* Effect.promise(() => app.handle(request))

      expect(response.status).toBe(500)
      expect(validationCalls).toBe(1)
      expect(pulls).toBe(0)
      expect(request.bodyUsed).toBe(false)
    })
  )

  it.effect('answers a ranged local download with 206 and the range it holds', () =>
    Effect.gen(function* () {
      const asked: (string | undefined)[] = []

      const context = Context.empty().pipe(
        Context.add(
          AssetStorageService,
          AssetStorageService.of({
            provider: 'local',
            bucket: 'local',
            maxBytes: 100,
            presignSeconds: 900,
            createUploadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            createDownloadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            digest: () => Effect.fail(new TestFailure({ message: 'not used' })),
            deleteObject: () => Effect.fail(new TestFailure({ message: 'not used' })),
            putLocalObject: () => Effect.fail(new TestFailure({ message: 'not used' })),
            getLocalObject: ({ range }) => {
              asked.push(range)

              return Effect.succeed({
                body: new Response('world').body ?? new ReadableStream(),
                contentType: 'text/plain',
                contentDisposition: 'attachment',
                range: { start: 6, end: 10, total: 11 }
              })
            }
          })
        )
      )

      const app = yield* createTestApp(context)

      const response = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/_local-assets/download-token', { headers: { range: 'bytes=6-10' } })
        )
      )

      expect(asked).toEqual(['bytes=6-10'])
      expect(response.status).toBe(206)
      expect(response.headers.get('content-range')).toBe('bytes 6-10/11')
      expect(yield* Effect.promise(() => response.text())).toBe('world')
    })
  )

  it.effect('rejects a declared oversized local upload without pulling its body', () =>
    Effect.gen(function* () {
      let pulls = 0
      let putCalls = 0

      const context = Context.empty().pipe(
        Context.add(
          AssetStorageService,
          AssetStorageService.of({
            provider: 'local',
            bucket: 'local',
            maxBytes: 5,
            presignSeconds: 900,
            createUploadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            createDownloadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            digest: () => Effect.fail(new TestFailure({ message: 'not used' })),
            deleteObject: () => Effect.fail(new TestFailure({ message: 'not used' })),
            putLocalObject: () => {
              putCalls += 1

              return Effect.succeed({ etag: '"part"' })
            },
            getLocalObject: () => Effect.fail(new TestFailure({ message: 'not used' }))
          })
        )
      )

      const app = yield* createTestApp(context)

      // SAFETY: test double; only the members this test exercises are provided.
      const request = new Request('http://localhost/v1/_local-assets/upload-token', {
        method: 'PUT',
        headers: { 'content-type': 'text/plain', 'content-length': '6' },
        body: streamingBody(['hello!'], { highWaterMark: 0, onChunk: () => (pulls += 1) }),
        duplex: 'half'
      } as RequestInit)

      const response = yield* Effect.promise(() => app.handle(request))

      expect(response.status).toBe(413)
      expect(pulls).toBe(0)
      expect(putCalls).toBe(0)
      expect(request.bodyUsed).toBe(false)
    })
  )

  it.effect('local presigned asset routes store and return bytes with actor auth', () =>
    Effect.gen(function* () {
      const uploads: Array<{ readonly token: string; readonly contentType: string; readonly text: string }> = []

      const context = Context.empty().pipe(
        Context.add(
          AssetStorageService,
          AssetStorageService.of({
            provider: 'local',
            bucket: 'local',
            maxBytes: 100,
            presignSeconds: 900,
            createUploadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            createDownloadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
            digest: () => Effect.fail(new TestFailure({ message: 'not used' })),
            deleteObject: () => Effect.fail(new TestFailure({ message: 'not used' })),
            putLocalObject: ({ token, contentType, body }) =>
              Effect.promise(() => new Response(body).text()).pipe(
                Effect.map(text => {
                  uploads.push({ token, contentType, text })

                  return { etag: '"part"' }
                })
              ),
            getLocalObject: ({ token }) =>
              Effect.sync(() => ({
                body: new Blob([`download:${token}`], { type: 'text/plain' }).stream(),
                contentType: 'text/plain',
                contentDisposition: 'attachment; filename="report.txt"'
              }))
          })
        )
      )

      const app = yield* createTestApp(context)

      const uploadResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/_local-assets/upload-token', {
            method: 'PUT',
            headers: { 'content-type': 'text/plain' },
            body: 'hello world'
          })
        )
      )

      const downloadResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/_local-assets/download-token'))
      )

      expect(uploadResponse.status).toBe(204)
      expect(uploads).toEqual([{ token: 'upload-token', contentType: 'text/plain', text: 'hello world' }])
      expect(downloadResponse.status).toBe(200)
      expect(downloadResponse.headers.get('content-type')).toContain('text/plain')
      expect(downloadResponse.headers.get('content-disposition')).toBe('attachment; filename="report.txt"')
      yield* Effect.promise(() => expect(downloadResponse.text()).resolves.toBe('download:download-token'))
    })
  )

  it.effect('create, list, complete, download-url, and delete delegate to TaskAssetService', () =>
    Effect.gen(function* () {
      const calls: Array<{
        readonly method: string
        readonly actor: ActorContext
        readonly id: string
        readonly input?: unknown
        readonly options?: TaskAssetListOptions | TaskAssetDeleteOptions
      }> = []

      const uploadResponse: TaskAssetUploadResponse = {
        asset: { ...asset, status: 'pending' },
        upload: {
          method: 'PUT',
          url: 'https://upload.example/presigned',
          expiresAt: '2026-01-01T00:15:00.000Z',
          headers: { 'content-type': 'text/plain' }
        }
      }

      const completeResponse: TaskAssetCompleteResponse = { asset }

      const downloadResponse: TaskAssetDownloadUrlResponse = {
        download: { method: 'GET', url: 'https://download.example/presigned', expiresAt: '2026-01-01T00:15:00.000Z' }
      }

      const deleteResponse: TaskAssetDeleteResponse = { deleted: true }

      const context = Context.empty().pipe(
        Context.add(
          TaskAssetService,
          TaskAssetService.of({
            createUpload: (actor, taskId, input) =>
              Effect.sync(() => {
                calls.push({ method: 'createUpload', actor, id: taskId, input })

                return uploadResponse
              }),
            list: (actor, taskId, options) =>
              Effect.sync(() => {
                calls.push({
                  method: 'list',
                  actor,
                  id: taskId,
                  ...(options === undefined ? undefined : { options })
                })

                return { items: [asset] }
              }),
            complete: (actor, assetId) =>
              Effect.sync(() => {
                calls.push({ method: 'complete', actor, id: assetId })

                return completeResponse
              }),
            getDownloadUrl: (actor, assetId) =>
              Effect.sync(() => {
                calls.push({ method: 'getDownloadUrl', actor, id: assetId })

                return downloadResponse
              }),
            delete: (actor, assetId, options) =>
              Effect.sync(() => {
                calls.push({
                  method: 'delete',
                  actor,
                  id: assetId,
                  ...(options === undefined ? undefined : { options })
                })

                return deleteResponse
              })
          })
        )
      )

      const app = yield* createTestApp(context)

      const createResponse = yield* Effect.promise(() =>
        app.handle(
          new Request('http://localhost/v1/tasks/task-1/assets', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: encodeJsonStringSync({
              filename: 'report.txt',
              contentType: 'text/plain',
              byteSize: 11,
              checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
            })
          })
        )
      )

      const listResponse = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/tasks/task-1/assets?limit=25'))
      )

      const completeResponseHttp = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/task-assets/asset-1/complete', { method: 'POST' }))
      )

      const downloadResponseHttp = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/task-assets/asset-1/download-url', { method: 'POST' }))
      )

      const deleteResponseHttp = yield* Effect.promise(() =>
        app.handle(new Request('http://localhost/v1/task-assets/asset-1', { method: 'DELETE' }))
      )

      expect([
        createResponse.status,
        listResponse.status,
        completeResponseHttp.status,
        downloadResponseHttp.status,
        deleteResponseHttp.status
      ]).toEqual([200, 200, 200, 200, 200])
      const createJson = yield* Effect.promise(() => createResponse.json())
      const listJson = yield* Effect.promise(() => listResponse.json())
      const completeJson = yield* Effect.promise(() => completeResponseHttp.json())
      const downloadJson = yield* Effect.promise(() => downloadResponseHttp.json())
      const deleteJson = yield* Effect.promise(() => deleteResponseHttp.json())

      expect(calls.map(call => `${call.method}:${call.id}`)).toEqual([
        'createUpload:task-1',
        'list:task-1',
        'complete:asset-1',
        'getDownloadUrl:asset-1',
        'delete:asset-1'
      ])
      expect(calls[0]?.input).toEqual({
        filename: 'report.txt',
        contentType: 'text/plain',
        byteSize: 11,
        checksumSha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
      })
      expect(calls[1]?.options).toEqual({ limit: 25 })
      expect(createJson).toEqual(uploadResponse)
      expect(listJson).toEqual({ items: [asset] })
      expect(completeJson).toEqual(completeResponse)
      expect(downloadJson).toEqual(downloadResponse)
      expect(deleteJson).toEqual(deleteResponse)
      expectNoStorageInternals(createJson)
      expectNoStorageInternals(listJson)
      expectNoStorageInternals(completeJson)
    })
  )

  it.effect(
    'answers an upload request over the quota with 413 and its numbers, naming no Workspace, key or digest',
    () =>
      Effect.gen(function* () {
        const refusal = new StorageQuotaExceeded({
          quotaBytes: 10_737_418_240,
          usedBytes: 10_737_418_000,
          requestedBytes: 4096
        })

        const context = Context.empty().pipe(
          Context.add(
            TaskAssetService,
            TaskAssetService.of({
              createUpload: () => Effect.fail(refusal),
              list: () => Effect.fail(new TestFailure({ message: 'not used' })),
              complete: () => Effect.fail(new TestFailure({ message: 'not used' })),
              getDownloadUrl: () => Effect.fail(new TestFailure({ message: 'not used' })),
              delete: () => Effect.fail(new TestFailure({ message: 'not used' }))
            })
          )
        )

        const app = yield* createTestApp(context)

        const response = yield* Effect.promise(() =>
          app.handle(
            new Request('http://localhost/v1/tasks/task-1/assets', {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: encodeJsonStringSync({
                filename: 'report.txt',
                contentType: 'text/plain',
                byteSize: 4096,
                checksumSha256: asset.checksumSha256
              })
            })
          )
        )

        const body = yield* Effect.promise(() => response.clone().text())

        expect(response.status).toBe(413)
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          error: {
            code: 'storage_quota_exceeded',
            message: expect.stringContaining('quota'),
            details: { quotaBytes: 10_737_418_240, usedBytes: 10_737_418_000, requestedBytes: 4096 }
          }
        })
        expect(body).not.toContain('ws_')
        expect(body).not.toContain('workspaces/')
        expect(body).not.toContain(asset.checksumSha256)
        expectNoStorageInternals(body)
      })
  )
})
