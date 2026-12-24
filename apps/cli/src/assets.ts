import { sha256Hasher } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as FileSystem from 'effect/FileSystem'
import * as FetchHttpClient from 'effect/http/FetchHttpClient'
import * as HttpBody from 'effect/http/HttpBody'
import * as HttpClient from 'effect/http/HttpClient'
import type * as HttpClientError from 'effect/http/HttpClientError'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Stream from 'effect/Stream'
import { CliError } from './errors'

/** Sends `request` through the fetch in context; a failure to send fails with `failure` of its cause. */
export function send(request: HttpClientRequest.HttpClientRequest, failure: (cause: unknown) => CliError) {
  return HttpClient.execute(request).pipe(
    Effect.mapError((error: HttpClientError.HttpClientError) => failure(error.cause ?? error)),
    Effect.provide(FetchHttpClient.layer)
  )
}

/** Uploads bytes to a presigned PUT URL. */
export function putPresignedAsset(
  upload: { readonly method: 'PUT'; readonly url: string; readonly headers?: Readonly<Record<string, string>> },
  bytes: Uint8Array
) {
  return Effect.gen(function* () {
    // Blob needs an ArrayBuffer-backed view; the bytes may sit in a shared buffer. Setting a body replaces the request's
    // content type with the body's, and storage refuses a PUT without the content type the URL was signed with.
    const body = HttpBody.raw(new Blob([new Uint8Array(bytes)]), { contentType: signedContentType(upload.headers) })

    const response = yield* send(
      HttpClientRequest.put(upload.url, {
        body,
        ...(upload.headers === undefined ? undefined : { headers: upload.headers })
      }),
      cause => new CliError({ message: `Asset upload failed: ${String(cause)}` })
    )

    if (response.status < 200 || response.status >= 300) {
      const refusal = storageRefusal(yield* Effect.orElseSucceed(response.text, () => ''))

      return yield* new CliError({
        message: `Asset upload failed with ${response.status}${refusal === undefined ? '' : `: ${refusal}`}`
      })
    }
  })
}

const signedContentType = (headers: Readonly<Record<string, string>> | undefined) =>
  Object.entries(headers ?? {}).find(([name]) => name.toLowerCase() === 'content-type')?.[1]

/** The code and message of an S3-style XML error body, which name what storage refused. */
function storageRefusal(body: string) {
  const field = (name: string) => new RegExp(`<${name}>([^<]*)</${name}>`, 'u').exec(body)?.[1]?.trim()
  const words = [field('Code'), field('Message')].filter(word => word !== undefined && word !== '')

  return words.length === 0 ? undefined : words.join(': ')
}

/** A maker-chosen file name cut to its last path segment, so a download without `--out` stays where it was asked. */
export const localFileName = (name: string, fallback: string) => {
  const last = name.split(/[\\/]/u).at(-1) ?? ''

  return last === '' || last === '.' || last === '..' ? fallback : last
}

/** Streams a presigned GET to `path`, keeping it only when its SHA-256 is `sha256`. */
export function downloadVerified(url: string, path: string, sha256: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const failed = (cause: unknown) => new CliError({ message: `Download failed: ${String(cause)}` })
    const response = yield* send(HttpClientRequest.get(url), failed)

    if (response.status < 200 || response.status >= 300)
      return yield* new CliError({ message: `Download failed with ${response.status}` })

    const partial = `${path}.partial`
    const hash = sha256Hasher()

    yield* response.stream.pipe(
      Stream.tap(chunk => Effect.sync(() => hash.update(chunk))),
      Stream.mapError(error => failed(error.message)),
      Stream.run(fs.sink(partial)),
      Effect.onError(() => Effect.ignore(fs.remove(partial)))
    )

    const actual = hash.digest('hex')

    if (actual !== sha256) {
      yield* fs.remove(partial)

      return yield* new CliError({
        message: `The download's SHA-256 is ${actual}, not the ${sha256} Kitman recorded; nothing was kept`
      })
    }

    yield* fs.rename(partial, path)
  })
}
