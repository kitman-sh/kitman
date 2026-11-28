import { digestSha256, hmacSha256, hmacSha256Bytes } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as HttpClient from 'effect/http/HttpClient'
import type * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import * as Match from 'effect/Match'
import * as Predicate from 'effect/Predicate'

export const fakeS3Credentials = { accessKeyId: 'fake-access-key', secretAccessKey: 'fake-secret-key' } as const

export type FakeS3Request = { readonly method: string; readonly host: string; readonly path: string }

type StoredObject = { readonly body: Uint8Array; readonly contentType: string }

const rfc3986 = (value: string) =>
  encodeURIComponent(value).replace(/[!'()*]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)

const bodyBytes = (body: HttpClientRequest.HttpClientRequest['body']) =>
  Match.value(body).pipe(
    Match.tag('Uint8Array', ({ body: bytes }) => bytes),
    Match.tag('Empty', () => new Uint8Array()),
    Match.orElse(({ _tag }) => {
      throw new Error(`The fake S3 endpoint reads no ${_tag} bodies`)
    })
  )

/** What the transport sends beside the request's own headers. */
const sentHeaders = (request: HttpClientRequest.HttpClientRequest, url: URL, body: Uint8Array) => ({
  host: url.host,
  ...(Predicate.isTagged(request.body, 'Empty') ? undefined : { 'content-length': String(body.byteLength) }),
  ...(Predicate.isTagged(request.body, 'Uint8Array') ? { 'content-type': request.body.contentType } : undefined),
  ...request.headers
})

/** Checks a request's AWS Signature Version 4, from its query string or its Authorization header. */
function signatureIsValid(method: string, url: URL, headers: Readonly<Record<string, string>>) {
  const query = url.searchParams
  const fromHeader = headers.authorization?.match(/Credential=([^,]+), SignedHeaders=([^,]+), Signature=([0-9a-f]+)/)

  const credential = fromHeader?.[1] ?? query.get('X-Amz-Credential')
  const signedHeaders = fromHeader?.[2] ?? query.get('X-Amz-SignedHeaders')
  const signature = fromHeader?.[3] ?? query.get('X-Amz-Signature')
  const datetime = fromHeader ? headers['x-amz-date'] : query.get('X-Amz-Date')

  if (!credential || !signedHeaders || !signature || !datetime) return false
  const [accessKeyId, date, region, service] = credential.split('/')

  if (accessKeyId !== fakeS3Credentials.accessKeyId || !date || !region || !service) return false

  const canonicalQuery = [...query]
    .flatMap(([key, value]) => (key === 'X-Amz-Signature' ? [] : [[rfc3986(key), rfc3986(value)] as const]))
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')

  const canonicalHeaders = signedHeaders
    .split(';')
    .map(name => `${name}:${(headers[name] ?? '').trim()}\n`)
    .join('')

  const canonicalRequest = [
    method,
    url.pathname,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    fromHeader ? headers['x-amz-content-sha256'] : 'UNSIGNED-PAYLOAD'
  ].join('\n')

  const stringToSign = [
    'AWS4-HMAC-SHA256',
    datetime,
    `${date}/${region}/${service}/aws4_request`,
    digestSha256(canonicalRequest, 'hex')
  ].join('\n')

  const key = [date, region, service, 'aws4_request'].reduce<string | Uint8Array>(
    (secret, part) => hmacSha256Bytes(secret, part),
    `AWS4${fakeS3Credentials.secretAccessKey}`
  )

  return hmacSha256(key, stringToSign, 'hex') === signature
}

const checksumMatches = (headers: Readonly<Record<string, string>>, body: Uint8Array) =>
  headers['x-amz-checksum-sha256'] === undefined || headers['x-amz-checksum-sha256'] === digestSha256(body, 'base64')

const xmlUnescape = (value: string) =>
  value.replaceAll('&quot;', '"').replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')

const concat = (parts: readonly Uint8Array[]) => {
  const joined = new Uint8Array(parts.reduce((size, part) => size + part.byteLength, 0))
  let offset = 0

  for (const part of parts) {
    joined.set(part, offset)
    offset += part.byteLength
  }

  return joined
}

const reply = (status: number, body?: string | Uint8Array<ArrayBuffer>, headers?: Record<string, string>) =>
  new Response(status === 204 ? null : (body ?? null), { status, ...(headers === undefined ? undefined : { headers }) })

/**
 * An S3 endpoint for one bucket, in process, at two hosts: Kitman's internal one and the public one presigned URLs
 * name. It refuses any request whose SigV4 signature doesn't verify with `fakeS3Credentials`, and records every
 * request's host and path.
 */
export function makeFakeS3(bucket: string) {
  const objects = new Map<string, StoredObject>()
  const uploads = new Map<string, { readonly key: string; readonly parts: Map<number, Uint8Array> }>()
  const requests: FakeS3Request[] = []
  let uploadCount = 0

  const answer = (request: HttpClientRequest.HttpClientRequest, url: URL): Response => {
    const body = bodyBytes(request.body)
    const headers = sentHeaders(request, url, body)
    requests.push({ method: request.method, host: url.host, path: url.pathname })

    if (!signatureIsValid(request.method, url, headers))
      return reply(403, '<Error><Code>SignatureDoesNotMatch</Code></Error>')

    const [, bucketName, ...keyParts] = url.pathname.split('/')

    if (bucketName !== bucket) return reply(404, '<Error><Code>NoSuchBucket</Code></Error>')

    const key = keyParts.map(decodeURIComponent).join('/')
    const query = url.searchParams
    const uploadId = query.get('uploadId')

    if (request.method === 'GET' && key === '' && query.get('list-type') === '2') {
      // Two keys a page, so a prefix with more keys than that lists in rounds.
      const page = [...objects.keys()].filter(stored => stored.startsWith(query.get('prefix') ?? '')).slice(0, 2)

      return reply(
        200,
        `<ListBucketResult>${page.map(stored => `<Contents><Key>${stored}</Key></Contents>`).join('')}</ListBucketResult>`
      )
    }

    if (request.method === 'POST' && query.has('uploads')) {
      const id = `upload-${++uploadCount}`
      uploads.set(id, { key, parts: new Map() })

      return reply(200, `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`)
    }

    if (uploadId !== null) {
      const upload = uploads.get(uploadId)

      if (upload === undefined || upload.key !== key) return reply(404, '<Error><Code>NoSuchUpload</Code></Error>')

      switch (request.method) {
        case 'PUT': {
          const partNumber = Number(query.get('partNumber'))
          upload.parts.set(partNumber, body)

          return reply(200, undefined, { etag: `"etag-${partNumber}"` })
        }

        case 'POST': {
          const parts = [
            ...new TextDecoder().decode(body).matchAll(/<PartNumber>(\d+)<\/PartNumber><ETag>([^<]*)<\/ETag>/g)
          ].map(([, partNumber, etag]) => ({ partNumber: Number(partNumber), etag: xmlUnescape(etag ?? '') }))

          const joined = parts.map(part =>
            part.etag === `"etag-${part.partNumber}"` ? upload.parts.get(part.partNumber) : undefined
          )

          // S3 reports a failed completion in a 200's body.
          if (joined.some(part => part === undefined)) return reply(200, '<Error><Code>InvalidPart</Code></Error>')
          objects.set(key, {
            body: concat(joined.flatMap(part => (part === undefined ? [] : [part]))),
            contentType: 'application/octet-stream'
          })
          uploads.delete(uploadId)

          return reply(200, '<CompleteMultipartUploadResult></CompleteMultipartUploadResult>')
        }

        case 'DELETE':
          uploads.delete(uploadId)

          return reply(204)
      }
    }

    const stored = objects.get(key)

    switch (request.method) {
      case 'PUT':
        if (!checksumMatches(headers, body)) return reply(400, '<Error><Code>BadDigest</Code></Error>')
        objects.set(key, { body, contentType: headers['content-type'] ?? 'application/octet-stream' })

        return reply(200, undefined, { etag: '"object"' })
      case 'GET': {
        if (stored === undefined) return reply(404, '<Error><Code>NoSuchKey</Code></Error>')
        const range = /^bytes=(\d+)-(\d+)$/u.exec(request.headers['range'] ?? '')

        if (range === null) return reply(200, stored.body.slice(), { 'content-type': stored.contentType })

        const start = Number(range[1])

        return start >= stored.body.byteLength
          ? reply(416, '<Error><Code>InvalidRange</Code></Error>')
          : reply(206, stored.body.slice(start, Number(range[2]) + 1), { 'content-type': stored.contentType })
      }

      case 'DELETE':
        objects.delete(key)

        return reply(204)
      default:
        return reply(405)
    }
  }

  return {
    objects,
    requests,
    client: HttpClient.make((request, url) =>
      Effect.sync(() => HttpClientResponse.fromWeb(request, answer(request, url)))
    ),
    internalEndpoint: 'http://rustfs:9000',
    publicEndpoint: 'https://s3.kitman.test',
    internalHost: 'rustfs:9000',
    publicHost: 's3.kitman.test'
  }
}
