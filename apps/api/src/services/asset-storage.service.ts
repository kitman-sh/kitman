import {
  ApplicationError,
  defaultRunFileLimits,
  makeLocalObjectStorage,
  makeS3ObjectStorage,
  makeWorkspaceStorage,
  ObjectStorage,
  runFileStoreLayer,
  unconfiguredObjectStorage,
  WorkspaceStorage,
  type LocalObject,
  type ObjectDigest,
  type ObjectStorageValue
} from '@kitman/application'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpClient from 'effect/http/HttpClient'
import * as Layer from 'effect/Layer'
import * as Path from 'effect/Path'
import * as Redacted from 'effect/Redacted'
import { AppConfig } from '../infra/config'

export type AssetStorageUrl = {
  readonly method: 'PUT' | 'GET'
  readonly url: string
  readonly expiresAt: Date
  readonly headers?: Record<string, string>
}

type LocalAssetBody = Blob | ReadableStream<Uint8Array>

/** Task assets' limits over Kitman's object storage. */
export interface AssetStorageServiceValue {
  readonly provider: 's3' | 'local'
  readonly bucket: string
  readonly maxBytes: number
  readonly presignSeconds: number
  readonly createUploadUrl: (input: {
    readonly objectKey: string
    readonly contentType: string
    readonly byteSize: number
  }) => Effect.Effect<AssetStorageUrl, Error>
  readonly createDownloadUrl: (input: {
    readonly objectKey: string
    readonly filename: string
    readonly contentType: string
  }) => Effect.Effect<AssetStorageUrl, Error>
  readonly digest: (input: { readonly objectKey: string }) => Effect.Effect<ObjectDigest | undefined, Error>
  readonly deleteObject: (input: { readonly objectKey: string }) => Effect.Effect<void, Error>
  readonly putLocalObject: (input: {
    readonly token: string
    readonly contentType: string
    readonly body: LocalAssetBody
  }) => Effect.Effect<{ readonly etag: string }, Error>
  readonly getLocalObject: (input: {
    readonly token: string
    readonly range?: string
  }) => Effect.Effect<LocalObject, Error>
}

export class AssetStorageService extends Context.Service<AssetStorageService, AssetStorageServiceValue>()(
  'AssetStorageService'
) {}

function isLocalBaseUrl(value: string) {
  return URL.canParse(value) && ['localhost', '127.0.0.1', '[::1]', '::1'].includes(new URL(value).hostname)
}

/** The configured bucket; without one, the configured directory, or one of its own when the API runs on localhost. */
export const ObjectStorageLive = Layer.effect(
  ObjectStorage,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const s3 = config.assetS3

    if (s3 !== undefined)
      return makeS3ObjectStorage({
        bucket: s3.bucket,
        accessKeyId: Redacted.value(s3.accessKeyId),
        secretAccessKey: Redacted.value(s3.secretAccessKey),
        publicEndpoint: s3.endpoint,
        ...(s3.internalEndpoint === undefined ? undefined : { internalEndpoint: s3.internalEndpoint }),
        http: yield* HttpClient.HttpClient
      })

    if (config.assetLocalDir === undefined && !isLocalBaseUrl(config.betterAuthUrl)) return unconfiguredObjectStorage

    return makeLocalObjectStorage(yield* FileSystem.FileSystem, yield* Path.Path, {
      baseUrl: config.betterAuthUrl,
      rootDir: config.assetLocalDir ?? '.kitman/assets',
      maxBytes: config.assetMaxBytes ?? 104857600
    })
  })
).pipe(Layer.provide(FetchHttpClient.layer))

export const WorkspaceStorageLive = Layer.effect(
  WorkspaceStorage,
  Effect.map(AppConfig, config => makeWorkspaceStorage(config.storageQuotaBytes ?? null))
)

export const RunFileStoreAppLive = Layer.unwrap(
  Effect.map(AppConfig, config =>
    runFileStoreLayer({
      maxFileBytes: config.runFileMaxBytes ?? defaultRunFileLimits.maxFileBytes,
      maxFilesPerRun: config.runFileMaxPerRun ?? defaultRunFileLimits.maxFilesPerRun,
      ...(config.runFileSearch === undefined ? undefined : { search: config.runFileSearch }),
      ...(config.runFileTestFailures === undefined ? undefined : { testFailures: config.runFileTestFailures })
    })
  )
)

export function makeAssetStorageService(input: {
  readonly objects: ObjectStorageValue
  readonly maxBytes: number
  readonly presignSeconds: number
}): AssetStorageServiceValue {
  const { objects, presignSeconds } = input
  const local = objects.local

  const requireLocal =
    local === undefined
      ? Effect.fail(new ApplicationError('asset_storage_not_configured', 'Local asset storage is not configured'))
      : Effect.succeed(local)

  return {
    provider: objects.provider,
    bucket: objects.bucket,
    maxBytes: input.maxBytes,
    presignSeconds,
    createUploadUrl: ({ objectKey, contentType, byteSize }) =>
      Effect.map(objects.presignPut(objectKey, { contentType, byteSize, expiresIn: presignSeconds }), url => ({
        method: 'PUT' as const,
        ...url
      })),
    createDownloadUrl: ({ objectKey, filename, contentType }) =>
      Effect.map(objects.presignGet(objectKey, { contentType, filename, expiresIn: presignSeconds }), url => ({
        method: 'GET' as const,
        ...url
      })),
    digest: ({ objectKey }) => objects.digest(objectKey),
    deleteObject: ({ objectKey }) => objects.delete(objectKey),
    putLocalObject: upload => Effect.flatMap(requireLocal, store => store.put(upload)),
    getLocalObject: download => Effect.flatMap(requireLocal, store => store.get(download))
  }
}

export const AssetStorageServiceLive = Layer.effect(
  AssetStorageService,
  Effect.gen(function* () {
    const config = yield* AppConfig

    return AssetStorageService.of(
      makeAssetStorageService({
        objects: yield* ObjectStorage,
        maxBytes: config.assetMaxBytes ?? 104857600,
        presignSeconds: config.assetPresignSeconds ?? 900
      })
    )
  })
)
