import * as BunServices from '@effect/platform-bun/BunServices'
import * as Cause from 'effect/Cause'
import * as ConfigProvider from 'effect/ConfigProvider'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as Layer from 'effect/Layer'
import { describe, expect, it } from '@effect/vitest'
import { AppConfigLive } from '../infra/config'
import { AssetStorageService, AssetStorageServiceLive, ObjectStorageLive } from './asset-storage.service'

const baseConfig = {
  POSTGRES_URL: 'postgres://kitman:kitman@localhost:5432/kitman',
  BETTER_AUTH_SECRET: 'x'.repeat(32),
  BETTER_AUTH_URL: 'http://localhost:3000'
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

const loadStorage = (config: Record<string, string>) =>
  AssetStorageService.pipe(
    Effect.provide(
      AssetStorageServiceLive.pipe(
        Layer.provide(ObjectStorageLive),
        Layer.provide(AppConfigLive),
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(config)))
      )
    )
  )

const tempRoot = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'kitman-assets-' }))

const tokenOf = (url: string) => url.split('/').at(-1) ?? ''

describe('AssetStorageServiceLive', () => {
  it.effect('uses local filesystem storage for localhost config when S3-compatible config is missing', () =>
    Effect.gen(function* () {
      const storage = yield* loadStorage(baseConfig)

      const upload = yield* storage.createUploadUrl({ objectKey: 'asset.txt', contentType: 'text/plain', byteSize: 11 })

      expect(upload.method).toBe('PUT')
      expect(upload.url).toContain('/v1/_local-assets/')
      expect(upload.headers).toEqual({ 'content-type': 'text/plain' })
      expect(storage.provider).toBe('local')
      expect(storage.bucket).toBe('local')
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('keeps non-local missing S3 configuration as an explicit storage error', () =>
    Effect.gen(function* () {
      const storage = yield* loadStorage({ ...baseConfig, BETTER_AUTH_URL: 'https://kitman.example' })

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(storage.createUploadUrl({ objectKey: 'asset.txt', contentType: 'text/plain', byteSize: 11 }))
          )
        )
      ).toMatchObject({ message: expect.stringContaining('Asset storage is not configured') })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('keeps files in the configured directory of a server without S3', () =>
    Effect.gen(function* () {
      const root = yield* tempRoot

      const storage = yield* loadStorage({
        ...baseConfig,
        BETTER_AUTH_URL: 'https://kitman.example',
        KITMAN_ASSET_LOCAL_DIR: root
      })

      const upload = yield* storage.createUploadUrl({ objectKey: 'asset.txt', contentType: 'text/plain', byteSize: 11 })

      expect(upload.url).toContain('https://kitman.example/v1/_local-assets/')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('stores, verifies, downloads, and deletes local filesystem objects through signed local URLs', () =>
    Effect.gen(function* () {
      const root = yield* tempRoot
      const storage = yield* loadStorage({ ...baseConfig, KITMAN_ASSET_LOCAL_DIR: root, KITMAN_ASSET_MAX_BYTES: '11' })
      const objectKey = 'workspaces/ws/assets/report.txt'
      const upload = yield* storage.createUploadUrl({ objectKey, contentType: 'text/plain', byteSize: 11 })

      yield* storage.putLocalObject({
        token: tokenOf(upload.url),
        contentType: 'text/plain',
        body: streamingBody(['hello ', 'world'])
      })

      expect(yield* storage.digest({ objectKey })).toMatchObject({
        byteSize: 11,
        sha256: 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'
      })

      const download = yield* storage.createDownloadUrl({
        objectKey,
        filename: 'report.txt',
        contentType: 'text/plain'
      })

      const localDownload = yield* storage.getLocalObject({ token: tokenOf(download.url) })

      expect(localDownload.contentType).toBe('text/plain')
      expect(localDownload.contentDisposition).toBe('attachment; filename="report.txt"; filename*=UTF-8\'\'report.txt')
      expect(yield* Effect.promise(() => new Response(localDownload.body).text())).toBe('hello world')

      yield* storage.deleteObject({ objectKey })
      expect(yield* storage.digest({ objectKey })).toBeUndefined()
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('refuses a local upload with an unknown URL or another content type as forbidden, like S3', () =>
    Effect.gen(function* () {
      const storage = yield* loadStorage({ ...baseConfig, KITMAN_ASSET_LOCAL_DIR: yield* tempRoot })
      const upload = yield* storage.createUploadUrl({ objectKey: 'asset.txt', contentType: 'text/plain', byteSize: 11 })

      const put = (token: string, contentType: string) =>
        Effect.flip(storage.putLocalObject({ token, contentType, body: streamingBody(['hi']) }))

      expect(yield* put('unknown', 'text/plain')).toMatchObject({ code: 'forbidden' })
      expect(yield* put(tokenOf(upload.url), 'image/png')).toMatchObject({ code: 'forbidden' })
    }).pipe(Effect.provide(BunServices.layer))
  )

  it.effect('rejects a chunked local upload overflow and removes temporary files', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const root = yield* tempRoot
      const storage = yield* loadStorage({ ...baseConfig, KITMAN_ASSET_LOCAL_DIR: root, KITMAN_ASSET_MAX_BYTES: '5' })
      const objectKey = 'workspaces/ws/assets/report.txt'
      const upload = yield* storage.createUploadUrl({ objectKey, contentType: 'text/plain', byteSize: 11 })
      let chunksRead = 0

      const failure = yield* Effect.flip(
        storage.putLocalObject({
          token: tokenOf(upload.url),
          contentType: 'text/plain',
          body: streamingBody(['hello', '!'], { onChunk: () => (chunksRead += 1) })
        })
      )

      expect(failure).toMatchObject({ code: 'payload_too_large' })
      expect(chunksRead).toBe(2)
      expect(yield* storage.digest({ objectKey })).toBeUndefined()
      expect(yield* fs.readDirectory(`${root}/workspaces/ws/assets`)).toEqual([])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})
