import { randomBase64Url, sha256Hasher } from '@kitman/core/crypto'
import { decodeJsonStringOption, encodeJsonStringSync } from '@kitman/core/json'
import * as RuntimeType from '@kitman/core/runtime-type'
import { toDate, wallClockMillis } from '@kitman/core/time'
import { AwsClient } from 'aws4fetch'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import type * as FileSystem from 'effect/FileSystem'
import * as HttpBody from 'effect/http/HttpBody'
import type * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import type * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Option from 'effect/Option'
import type * as Path from 'effect/Path'
import * as Stream from 'effect/Stream'
import { ApplicationError } from './errors'

export type PresignedUrl = {
  readonly url: string
  readonly expiresAt: Date
  readonly headers?: Record<string, string>
}

export type PresignedPart = PresignedUrl & { readonly partNumber: number }

export type UploadedPart = { readonly partNumber: number; readonly etag: string }

/** An object's SHA-256 and size, and its first bytes for checking its type. */
export type ObjectDigest = { readonly sha256: string; readonly byteSize: number; readonly head: Uint8Array }

type LocalBody = Blob | ReadableStream<Uint8Array>

export type LocalObject = {
  readonly body: ReadableStream<Uint8Array>
  readonly contentType: string
  readonly contentDisposition: string
  /** Set when the asked Range fits the object: the bytes `body` holds, of `total`. */
  readonly range?: { readonly start: number; readonly end: number; readonly total: number }
}

export interface ObjectStorageValue {
  readonly provider: 's3' | 'local'
  readonly bucket: string
  /** Where presigned URLs point, which a Runner's sandbox must reach; unset when storage is not configured. */
  readonly publicOrigin?: string
  /** With `sha256` (hex), storage refuses any other bytes, so a reused URL cannot overwrite what it uploaded. */
  readonly presignPut: (
    key: string,
    input: {
      readonly contentType: string
      readonly byteSize: number
      readonly sha256?: string
      readonly expiresIn: number
    }
  ) => Effect.Effect<PresignedUrl, Error>
  readonly createMultipart: (key: string, input: { readonly contentType: string }) => Effect.Effect<string, Error>
  readonly presignParts: (
    key: string,
    input: { readonly uploadId: string; readonly partNumbers: readonly number[]; readonly expiresIn: number }
  ) => Effect.Effect<readonly PresignedPart[], Error>
  readonly completeMultipart: (
    key: string,
    input: { readonly uploadId: string; readonly parts: readonly UploadedPart[] }
  ) => Effect.Effect<void, Error>
  readonly abortMultipart: (key: string, input: { readonly uploadId: string }) => Effect.Effect<void, Error>
  /** A GET that downloads as an attachment, whatever the bytes are. */
  readonly presignGet: (
    key: string,
    input: { readonly contentType: string; readonly filename?: string; readonly expiresIn: number }
  ) => Effect.Effect<PresignedUrl, Error>
  /** Streams the object; a missing object has no digest. */
  readonly digest: (key: string) => Effect.Effect<ObjectDigest | undefined, Error>
  readonly put: (key: string, bytes: Uint8Array, contentType: string) => Effect.Effect<void, Error>
  readonly read: (key: string) => Effect.Effect<Uint8Array, Error>
  /** Up to `length` bytes from `start`; fewer past the object's end. */
  readonly readRange: (
    key: string,
    range: { readonly start: number; readonly length: number }
  ) => Effect.Effect<Uint8Array, Error>
  readonly delete: (key: string) => Effect.Effect<void, Error>
  readonly deletePrefix: (prefix: string) => Effect.Effect<void, Error>
  /** The local driver's upload and download endpoints, which its presigned URLs name. */
  readonly local?: {
    readonly put: (input: {
      readonly token: string
      readonly contentType: string
      readonly body: LocalBody
    }) => Effect.Effect<{ readonly etag: string }, Error>
    /** `range` is an HTTP Range header; one that doesn't fit the object reads all of it. */
    readonly get: (input: { readonly token: string; readonly range?: string }) => Effect.Effect<LocalObject, Error>
  }
}

export class ObjectStorage extends Context.Service<ObjectStorage, ObjectStorageValue>()('ObjectStorage') {}

const notConfigured = () =>
  Effect.fail(new ApplicationError('asset_storage_not_configured', 'Asset storage is not configured'))

/** Storage for a deployment that has none: every call fails. */
export const unconfiguredObjectStorage: ObjectStorageValue = {
  provider: 's3',
  bucket: '',
  presignPut: notConfigured,
  createMultipart: notConfigured,
  presignParts: notConfigured,
  completeMultipart: notConfigured,
  abortMultipart: notConfigured,
  presignGet: notConfigured,
  digest: notConfigured,
  put: notConfigured,
  read: notConfigured,
  readRange: notConfigured,
  delete: notConfigured,
  deletePrefix: notConfigured
}

const headBytes = 512

const digestOf = <E>(bytes: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const hash = sha256Hasher()
    const head = new Uint8Array(headBytes)
    let headSize = 0
    let byteSize = 0

    return Stream.runForEach(bytes, chunk =>
      Effect.sync(() => {
        hash.update(chunk)
        const taken = chunk.subarray(0, headBytes - headSize)
        head.set(taken, headSize)
        headSize += taken.byteLength
        byteSize += chunk.byteLength
      })
    ).pipe(Effect.map(() => ({ sha256: hash.digest('hex'), byteSize, head: head.slice(0, headSize) })))
  })

const isUnsafeFilenameChar = (code: number) =>
  code <= 0x1f || code === 0x7f || code === 0x22 || code === 0x5c || code === 0x3b

const sanitizeFilename = (filename: string) => {
  let out = ''

  for (const ch of filename) {
    if (ch.length === 1 && isUnsafeFilenameChar(ch.charCodeAt(0))) continue
    out += ch
  }

  return out
}

const asciiFallback = (cleaned: string) => {
  let out = ''

  for (const ch of cleaned) {
    const code = ch.charCodeAt(0)

    out += ch.length === 1 && code >= 0x20 && code <= 0x7e ? ch : '_'
  }

  return out || 'download'
}

const encodeRfc5987 = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)

export const attachment = (filename: string | undefined) => {
  if (filename === undefined) return 'attachment'
  const cleaned = sanitizeFilename(filename)
  const fallback = asciiFallback(cleaned)

  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeRfc5987(cleaned || 'download')}`
}

const expiresAt = (expiresIn: number) => toDate(wallClockMillis() + expiresIn * 1000)

const requirePrefix = (prefix: string) =>
  prefix.endsWith('/') && prefix.length > 1
    ? Effect.void
    : Effect.fail(new ApplicationError('invalid_object_prefix', 'An object prefix must end with "/"'))

/** How long the object store has to answer each call, or each read of a stream. */
const storageTimeout = '30 seconds'

const storageUnavailable = () =>
  new ApplicationError('asset_storage_unavailable', `Asset storage did not answer in ${storageTimeout}`)

const storageFailed = (cause: unknown) =>
  cause instanceof ApplicationError
    ? cause
    : new ApplicationError('asset_storage_failed', cause instanceof Error ? cause.message : String(cause))

const xmlEscape = (value: string) =>
  value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

const xmlUnescape = (value: string) =>
  value
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')

/**
 * An S3-compatible bucket. Kitman calls it on `internalEndpoint` (the public one when unset); presigned URLs always
 * name `publicEndpoint`, since Runners and browsers use them.
 */
export function makeS3ObjectStorage(input: {
  readonly bucket: string
  readonly accessKeyId: string
  readonly secretAccessKey: string
  readonly publicEndpoint: string
  readonly internalEndpoint?: string
  readonly http: HttpClient.HttpClient
}): ObjectStorageValue {
  // RustFS accepts region `auto`, which Bun's S3 client signed with before.
  const client = new AwsClient({
    accessKeyId: input.accessKeyId,
    secretAccessKey: input.secretAccessKey,
    service: 's3',
    region: 'auto'
  })

  const objectUrl = (endpoint: string, key: string, query: Record<string, string> = {}) => {
    const path = key === '' ? '' : `/${key.split('/').map(encodeURIComponent).join('/')}`
    const url = new URL(`${endpoint.replace(/\/$/, '')}/${encodeURIComponent(input.bucket)}${path}`)

    for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value)

    return url
  }

  const sign = (url: URL, init: Parameters<AwsClient['sign']>[1]) =>
    Effect.tryPromise({ try: () => client.sign(url, init), catch: storageFailed })

  const presign = (
    method: 'PUT' | 'GET',
    key: string,
    options: {
      readonly expiresIn: number
      readonly query?: Record<string, string>
      readonly signedHeaders?: Record<string, string>
    }
  ) =>
    Effect.map(
      sign(objectUrl(input.publicEndpoint, key, { ...options.query, 'X-Amz-Expires': String(options.expiresIn) }), {
        method,
        ...(options.signedHeaders === undefined ? undefined : { headers: options.signedHeaders }),
        aws: { signQuery: true, allHeaders: true }
      }),
      // URLSearchParams writes a space as `+`; SigV4 encodes it as `%20`.
      signed => ({ url: signed.url.replaceAll('+', '%20'), expiresAt: expiresAt(options.expiresIn) })
    )

  const timedOut = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.timeoutOrElse(effect, { duration: storageTimeout, orElse: () => Effect.fail(storageUnavailable()) })

  const call = (
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    key: string,
    options: {
      readonly query?: Record<string, string>
      readonly headers?: Record<string, string>
      readonly contentType?: string
      readonly body?: Uint8Array
      readonly allow?: readonly number[]
    } = {}
  ) =>
    Effect.gen(function* () {
      const signed = yield* sign(objectUrl(input.internalEndpoint ?? input.publicEndpoint, key, options.query), {
        method,
        ...(options.headers === undefined ? undefined : { headers: options.headers })
      })

      const response = yield* input.http
        .execute(
          HttpClientRequest.make(method)(signed.url, {
            headers: Object.fromEntries(signed.headers),
            ...(options.body === undefined
              ? undefined
              : { body: HttpBody.uint8Array(options.body, options.contentType) })
          })
        )
        .pipe(Effect.mapError(storageFailed))

      if (response.status >= 300 && !(options.allow ?? []).includes(response.status))
        return yield* new ApplicationError(
          'asset_storage_failed',
          `Asset storage answered ${method} with ${response.status}`
        )

      return response
    }).pipe(timedOut)

  const text = (response: HttpClientResponse.HttpClientResponse) =>
    timedOut(Effect.mapError(response.text, storageFailed))

  const deleteKey = (key: string) => Effect.asVoid(call('DELETE', key, { allow: [404] }))

  return {
    provider: 's3',
    publicOrigin: new URL(input.publicEndpoint).origin,
    bucket: input.bucket,
    presignPut: (key, { contentType, byteSize, sha256, expiresIn }) => {
      const headers = {
        'content-type': contentType,
        ...(sha256 === undefined
          ? undefined
          : { 'x-amz-checksum-sha256': Buffer.from(sha256, 'hex').toString('base64') })
      }

      return Effect.map(
        presign('PUT', key, { expiresIn, signedHeaders: { ...headers, 'content-length': String(byteSize) } }),
        url => ({ ...url, headers })
      )
    },
    createMultipart: (key, { contentType }) =>
      Effect.gen(function* () {
        const response = yield* call('POST', key, {
          query: { uploads: '' },
          contentType,
          body: new Uint8Array()
        })

        const uploadId = (yield* text(response)).match(/<UploadId>([^<]+)<\/UploadId>/)?.[1]

        if (uploadId === undefined)
          return yield* new ApplicationError('asset_storage_failed', 'Asset storage started no multipart upload')

        return xmlUnescape(uploadId)
      }),
    presignParts: (key, { uploadId, partNumbers, expiresIn }) =>
      Effect.forEach(partNumbers, partNumber =>
        Effect.map(presign('PUT', key, { expiresIn, query: { partNumber: String(partNumber), uploadId } }), url => ({
          ...url,
          partNumber
        }))
      ),
    completeMultipart: (key, { uploadId, parts }) =>
      Effect.gen(function* () {
        const body = `<CompleteMultipartUpload>${[...parts]
          .sort((a, b) => a.partNumber - b.partNumber)
          .map(part => `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${xmlEscape(part.etag)}</ETag></Part>`)
          .join('')}</CompleteMultipartUpload>`

        const response = yield* call('POST', key, {
          query: { uploadId },
          contentType: 'application/xml',
          body: new TextEncoder().encode(body)
        })

        // S3 can answer 200 and report the failure in the body.
        if ((yield* text(response)).includes('<Error>'))
          return yield* new ApplicationError(
            'asset_storage_failed',
            'Asset storage did not complete the multipart upload'
          )
      }),
    abortMultipart: (key, { uploadId }) => Effect.asVoid(call('DELETE', key, { query: { uploadId }, allow: [404] })),
    presignGet: (key, { contentType, filename, expiresIn }) =>
      presign('GET', key, {
        expiresIn,
        query: { 'response-content-type': contentType, 'response-content-disposition': attachment(filename) }
      }),
    digest: key =>
      Effect.gen(function* () {
        const response = yield* call('GET', key, { allow: [404] })

        if (response.status === 404) return undefined

        return yield* digestOf(
          response.stream.pipe(
            Stream.mapError(storageFailed),
            Stream.timeoutOrElse({ duration: storageTimeout, orElse: () => Stream.fail(storageUnavailable()) })
          )
        )
      }),
    put: (key, bytes, contentType) => Effect.asVoid(call('PUT', key, { body: bytes, contentType })),
    read: key =>
      Effect.flatMap(call('GET', key), response =>
        Effect.map(timedOut(Effect.mapError(response.arrayBuffer, storageFailed)), buffer => new Uint8Array(buffer))
      ),
    readRange: (key, { start, length }) =>
      length <= 0
        ? Effect.succeed(new Uint8Array())
        : Effect.flatMap(
            call('GET', key, { headers: { range: `bytes=${start}-${start + length - 1}` }, allow: [416] }),
            response =>
              response.status === 416
                ? Effect.succeed(new Uint8Array())
                : Effect.map(timedOut(Effect.mapError(response.arrayBuffer, storageFailed)), buffer =>
                    // A store that ignores Range answers the whole object.
                    response.status === 206
                      ? new Uint8Array(buffer)
                      : new Uint8Array(buffer).slice(start, start + length)
                  )
          ),
    delete: deleteKey,
    // Lists from the start each round, since every key listed is deleted before the next.
    deletePrefix: prefix =>
      Effect.gen(function* () {
        yield* requirePrefix(prefix)

        while (true) {
          const listed = yield* text(yield* call('GET', '', { query: { 'list-type': '2', prefix } }))
          const keys = [...listed.matchAll(/<Key>([^<]*)<\/Key>/g)].map(([, key]) => xmlUnescape(key ?? ''))

          if (keys.length === 0) return
          yield* Effect.forEach(keys, deleteKey, { concurrency: 8, discard: true })
        }
      })
  }
}

type LocalToken = {
  readonly method: 'PUT' | 'GET'
  readonly key: string
  readonly expiresAt: number
  readonly contentType?: string
  readonly byteSize?: number
  readonly sha256?: string | undefined
  readonly contentDisposition?: string
  readonly part?: { readonly uploadId: string; readonly partNumber: number }
}

type LocalUpload = { readonly key: string; readonly contentType: string; readonly etags: Map<number, string> }

const maxLocalTokens = 2048

/**
 * An object store in a local directory, for development or one server, reachable through short-lived tokens. They live in
 * this process, so a deployment that runs several needs a bucket.
 */
export function makeLocalObjectStorage(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  input: { readonly baseUrl: string; readonly rootDir: string; readonly maxBytes: number }
): ObjectStorageValue {
  const baseUrl = input.baseUrl.replace(/\/$/, '')
  const tokens = new Map<string, LocalToken>()
  const uploads = new Map<string, LocalUpload>()

  const objectPath = (key: string) => {
    const segments = key.split('/').filter(Boolean)

    return segments.length === 0 || segments.some(segment => segment === '..' || segment.includes('\\'))
      ? Effect.fail(new ApplicationError('invalid_object_key', 'Invalid local object key'))
      : Effect.succeed(path.join(input.rootDir, ...segments))
  }

  const metadataPath = (file: string) => `${file}.metadata.json`
  const partKey = (key: string, uploadId: string, partNumber: number) => `${key}.${uploadId}.part-${partNumber}`

  const readContentType = (file: string) =>
    fs.readFileString(metadataPath(file)).pipe(
      Effect.map(text => {
        const parsed = Option.getOrUndefined(decodeJsonStringOption(text))
        const contentType = RuntimeType.isJsonObject(parsed) ? parsed.contentType : undefined

        return RuntimeType.isString(contentType) && contentType.trim() ? contentType : undefined
      }),
      Effect.orElseSucceed(() => undefined)
    )

  const removeObject = (file: string) =>
    Effect.all([fs.remove(file, { force: true }), fs.remove(metadataPath(file), { force: true })], { discard: true })

  const createToken = (value: Omit<LocalToken, 'expiresAt'>, expiresIn: number): PresignedUrl => {
    const now = wallClockMillis()

    for (const [token, stored] of tokens) if (stored.expiresAt <= now) tokens.delete(token)

    for (const oldest of tokens.keys()) {
      if (tokens.size < maxLocalTokens) break
      tokens.delete(oldest)
    }

    const token = randomBase64Url(24)
    tokens.set(token, { ...value, expiresAt: now + expiresIn * 1000 })

    return { url: `${baseUrl}/v1/_local-assets/${token}`, expiresAt: toDate(now + expiresIn * 1000) }
  }

  const takeToken = (token: string, method: 'PUT' | 'GET') =>
    Effect.suspend(() => {
      const stored = tokens.get(token)

      if (stored === undefined || stored.method !== method)
        return Effect.fail(new ApplicationError('forbidden', 'Local asset URL is invalid'))

      if (wallClockMillis() > stored.expiresAt) {
        tokens.delete(token)

        return Effect.fail(new ApplicationError('forbidden', 'Local asset URL has expired'))
      }

      return Effect.succeed(stored)
    })

  const requireUpload = (key: string, uploadId: string) => {
    const upload = uploads.get(uploadId)

    return upload === undefined || upload.key !== key
      ? Effect.fail(new ApplicationError('asset_storage_failed', 'No such multipart upload'))
      : Effect.succeed(upload)
  }

  const write = (
    key: string,
    contentType: string,
    bytes: Stream.Stream<Uint8Array, Error>,
    limit: number,
    sha256?: string
  ) =>
    Effect.gen(function* () {
      const file = yield* objectPath(key)
      const temporaryFile = `${file}.${randomBase64Url(16)}.tmp`
      const hash = sha256Hasher()
      let byteCount = 0

      yield* fs.makeDirectory(path.dirname(file), { recursive: true })

      const upload = Effect.gen(function* () {
        yield* bytes.pipe(
          Stream.tap(chunk => {
            byteCount += chunk.byteLength
            hash.update(chunk)

            return byteCount > limit
              ? Effect.fail(new ApplicationError('payload_too_large', `Asset byteSize exceeds maximum of ${limit}`))
              : Effect.void
          }),
          Stream.run(fs.sink(temporaryFile, { flag: 'wx' }))
        )

        if (sha256 !== undefined && hash.digest('hex') !== sha256)
          return yield* new ApplicationError('forbidden', 'Local asset bytes do not match the presigned SHA-256')
        yield* fs.writeFileString(metadataPath(temporaryFile), encodeJsonStringSync({ contentType }))
        yield* fs.rename(temporaryFile, file)
        yield* fs
          .rename(metadataPath(temporaryFile), metadataPath(file))
          .pipe(Effect.onError(() => Effect.ignore(removeObject(file))))
      })

      yield* upload.pipe(Effect.onError(() => Effect.ignore(removeObject(temporaryFile))))
    })

  const removePart = (key: string, uploadId: string, partNumber: number) =>
    Effect.flatMap(objectPath(partKey(key, uploadId, partNumber)), removeObject)

  return {
    provider: 'local',
    publicOrigin: new URL(baseUrl).origin,
    bucket: 'local',
    presignPut: (key, { contentType, byteSize, sha256, expiresIn }) =>
      Effect.succeed({
        ...createToken({ method: 'PUT', key, contentType, byteSize, sha256 }, expiresIn),
        headers: { 'content-type': contentType }
      }),
    createMultipart: (key, { contentType }) =>
      Effect.sync(() => {
        const uploadId = randomBase64Url(16)
        uploads.set(uploadId, { key, contentType, etags: new Map() })

        return uploadId
      }),
    presignParts: (key, { uploadId, partNumbers, expiresIn }) =>
      Effect.map(requireUpload(key, uploadId), () =>
        partNumbers.map(partNumber => ({
          ...createToken(
            { method: 'PUT', key: partKey(key, uploadId, partNumber), part: { uploadId, partNumber } },
            expiresIn
          ),
          partNumber
        }))
      ),
    completeMultipart: (key, { uploadId, parts }) =>
      Effect.gen(function* () {
        const upload = yield* requireUpload(key, uploadId)
        const ordered = [...parts].sort((a, b) => a.partNumber - b.partNumber)

        if (ordered.some(part => upload.etags.get(part.partNumber) !== part.etag))
          return yield* new ApplicationError('asset_storage_failed', 'A multipart upload part does not match its ETag')
        const files = yield* Effect.forEach(ordered, part => objectPath(partKey(key, uploadId, part.partNumber)))

        yield* write(
          key,
          upload.contentType,
          Stream.flatMap(Stream.fromIterable(files), file => fs.stream(file)),
          Number.MAX_SAFE_INTEGER
        )
        yield* Effect.forEach(ordered, part => removePart(key, uploadId, part.partNumber), { discard: true })
        uploads.delete(uploadId)
      }),
    abortMultipart: (key, { uploadId }) =>
      Effect.suspend(() => {
        const upload = uploads.get(uploadId)

        if (upload === undefined || upload.key !== key) return Effect.void
        uploads.delete(uploadId)

        return Effect.forEach([...upload.etags.keys()], partNumber => removePart(key, uploadId, partNumber), {
          discard: true
        })
      }),
    presignGet: (key, { contentType, filename, expiresIn }) =>
      Effect.succeed(
        createToken({ method: 'GET', key, contentType, contentDisposition: attachment(filename) }, expiresIn)
      ),
    digest: key =>
      Effect.gen(function* () {
        const file = yield* objectPath(key)

        return (yield* fs.exists(file)) ? yield* digestOf(fs.stream(file)) : undefined
      }),
    put: (key, bytes, contentType) => write(key, contentType, Stream.make(bytes), Number.MAX_SAFE_INTEGER),
    read: key => Effect.flatMap(objectPath(key), fs.readFile),
    readRange: (key, { start, length }) =>
      Effect.flatMap(objectPath(key), file =>
        length <= 0
          ? Effect.succeed(new Uint8Array())
          : Stream.mkUint8Array(fs.stream(file, { offset: start, bytesToRead: length }))
      ),
    delete: key => Effect.flatMap(objectPath(key), removeObject),
    deletePrefix: prefix =>
      Effect.gen(function* () {
        yield* requirePrefix(prefix)
        const directory = yield* objectPath(prefix)

        if (yield* fs.exists(directory)) yield* fs.remove(directory, { recursive: true })
      }),
    local: {
      put: ({ token, contentType, body }) =>
        Effect.gen(function* () {
          const stored = yield* takeToken(token, 'PUT')

          if (stored.contentType !== undefined && stored.contentType !== contentType)
            return yield* new ApplicationError('forbidden', 'Local asset content type does not match presigned URL')
          const upload = stored.part === undefined ? undefined : uploads.get(stored.part.uploadId)

          if (stored.part !== undefined && upload === undefined)
            return yield* new ApplicationError('forbidden', 'Local asset URL is invalid')

          yield* write(
            stored.key,
            contentType,
            Stream.fromReadableStream({
              evaluate: () => (body instanceof Blob ? body.stream() : body),
              onError: storageFailed
            }),
            Math.min(input.maxBytes, stored.byteSize ?? input.maxBytes),
            stored.sha256
          )
          tokens.delete(token)
          const etag = `"${randomBase64Url(16)}"`

          if (stored.part !== undefined) upload?.etags.set(stored.part.partNumber, etag)

          return { etag }
        }),
      get: ({ token, range }) =>
        Effect.gen(function* () {
          const stored = yield* takeToken(token, 'GET')
          const file = yield* objectPath(stored.key)
          const contentType = stored.contentType ?? (yield* readContentType(file)) ?? 'application/octet-stream'
          const total = Number((yield* fs.stat(file)).size)
          const asked = /^bytes=(\d+)-(\d*)$/u.exec(range ?? '')
          const start = Number(asked?.[1])
          const end = Math.min(asked?.[2] ? Number(asked[2]) : total - 1, total - 1)

          const fits = asked !== null && start <= end

          return {
            body: Stream.toReadableStream(
              fs.stream(file, fits ? { offset: start, bytesToRead: end - start + 1 } : undefined)
            ),
            contentType,
            contentDisposition: stored.contentDisposition ?? 'attachment',
            ...(fits ? { range: { start, end, total } } : undefined)
          }
        })
    }
  }
}
