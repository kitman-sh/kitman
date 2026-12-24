import * as BunServices from '@effect/platform-bun/BunServices'
import { describe, expect, it } from '@effect/vitest'
import { digestSha256 } from '@kitman/core/crypto'
import * as Effect from 'effect/Effect'
import * as Fiber from 'effect/Fiber'
import * as FileSystem from 'effect/FileSystem'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Path from 'effect/Path'
import * as TestClock from 'effect/testing/TestClock'
import { fakeS3Credentials, makeFakeS3 } from './fake-s3.test-support'
import { attachment, makeLocalObjectStorage, makeS3ObjectStorage } from './object-storage'

const helloWorldSha256 = 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9'

const s3Storage = (fake: ReturnType<typeof makeFakeS3>) =>
  makeS3ObjectStorage({
    bucket: 'kitman-assets',
    ...fakeS3Credentials,
    publicEndpoint: fake.publicEndpoint,
    internalEndpoint: fake.internalEndpoint,
    http: fake.client
  })

/** What a Runner or a browser sends to a presigned URL. */
const send = (
  fake: ReturnType<typeof makeFakeS3>,
  url: string,
  method: 'PUT' | 'GET',
  body?: string,
  headers?: Record<string, string>
) =>
  Effect.gen(function* () {
    const request = HttpClientRequest.make(method)(url, headers === undefined ? undefined : { headers })

    const response = yield* fake.client.execute(
      body === undefined ? request : HttpClientRequest.bodyText(request, body, headers?.['content-type'])
    )

    return { status: response.status, etag: response.headers.etag, text: yield* response.text }
  })

describe('S3 object storage', () => {
  it.effect('joins a 3-part multipart upload PUT to its presigned part URLs', () =>
    Effect.gen(function* () {
      const fake = makeFakeS3('kitman-assets')
      const storage = s3Storage(fake)
      const key = 'workspaces/a/runs/r/files/video'

      const uploadId = yield* storage.createMultipart(key, { contentType: 'video/webm' })
      const urls = yield* storage.presignParts(key, { uploadId, partNumbers: [1, 2, 3], expiresIn: 900 })
      const parts = []

      for (const [index, part] of urls.entries()) {
        const sent = yield* send(fake, part.url, 'PUT', ['aaa', 'bbb', 'ccc'][index])
        expect(sent.status).toBe(200)
        parts.push({ partNumber: part.partNumber, etag: sent.etag ?? '' })
      }

      yield* storage.completeMultipart(key, { uploadId, parts })

      expect(new TextDecoder().decode(fake.objects.get(key)?.body)).toBe('aaabbbccc')
    })
  )

  it.effect(
    'binds a presigned PUT to its declared SHA-256, so the URL cannot overwrite the object with other bytes',
    () =>
      Effect.gen(function* () {
        const fake = makeFakeS3('kitman-assets')
        const storage = s3Storage(fake)
        const key = 'workspaces/a/runs/r/files/note'

        const put = yield* storage.presignPut(key, {
          contentType: 'text/plain',
          byteSize: 5,
          sha256: digestSha256('hello', 'hex'),
          expiresIn: 900
        })

        const { 'x-amz-checksum-sha256': _, ...unchecked } = put.headers ?? {}

        expect((yield* send(fake, put.url, 'PUT', 'hello', put.headers)).status).toBe(200)
        expect((yield* send(fake, put.url, 'PUT', 'pwned', put.headers)).status).toBe(400)
        expect((yield* send(fake, put.url, 'PUT', 'pwned', unchecked)).status).toBe(403)
        expect(new TextDecoder().decode(fake.objects.get(key)?.body)).toBe('hello')
      })
  )

  it.effect('presigns a GET as an attachment with the given response content type', () =>
    Effect.gen(function* () {
      const fake = makeFakeS3('kitman-assets')
      const storage = s3Storage(fake)
      yield* storage.put('workspaces/a/clip', new TextEncoder().encode('frames'), 'video/webm')

      const get = yield* storage.presignGet('workspaces/a/clip', {
        contentType: 'video/webm',
        filename: 'clip.webm',
        expiresIn: 900
      })

      const query = new URL(get.url).searchParams

      expect(query.get('response-content-disposition')).toBe(
        `attachment; filename="clip.webm"; filename*=UTF-8''clip.webm`
      )
      expect(query.get('response-content-type')).toBe('video/webm')
      expect(yield* send(fake, get.url, 'GET')).toMatchObject({ status: 200, text: 'frames' })
    })
  )

  it.effect('hashes over the internal endpoint and presigns every URL for the public one', () =>
    Effect.gen(function* () {
      const fake = makeFakeS3('kitman-assets')
      const storage = s3Storage(fake)
      const key = 'workspaces/a/report'

      const put = yield* storage.presignPut(key, { contentType: 'text/plain', byteSize: 11, expiresIn: 900 })
      expect(yield* send(fake, put.url, 'PUT', 'hello world', put.headers)).toMatchObject({
        status: 200
      })
      const uploadId = yield* storage.createMultipart('workspaces/a/big', { contentType: 'text/plain' })
      const [part] = yield* storage.presignParts('workspaces/a/big', { uploadId, partNumbers: [1], expiresIn: 900 })
      const get = yield* storage.presignGet(key, { contentType: 'text/plain', expiresIn: 900 })
      fake.requests.length = 0

      expect(yield* storage.digest(key)).toEqual({
        sha256: helloWorldSha256,
        byteSize: 11,
        head: new TextEncoder().encode('hello world')
      })
      expect(fake.requests).toEqual([
        { method: 'GET', host: fake.internalHost, path: '/kitman-assets/workspaces/a/report' }
      ])
      expect([put.url, part?.url, get.url].map(url => new URL(url ?? '').host)).toEqual([
        fake.publicHost,
        fake.publicHost,
        fake.publicHost
      ])
    })
  )

  it.effect('deletes every key under a prefix and none that only share its characters', () =>
    Effect.gen(function* () {
      const fake = makeFakeS3('kitman-assets')
      const storage = s3Storage(fake)
      const bytes = new TextEncoder().encode('x')

      for (const key of [
        'workspaces/a/1',
        'workspaces/a/runs/2',
        'workspaces/a/runs/3',
        'workspaces/ab/x',
        'workspaces/b/x'
      ])
        yield* storage.put(key, bytes, 'text/plain')

      yield* storage.deletePrefix('workspaces/a/')

      expect([...fake.objects.keys()].sort()).toEqual(['workspaces/ab/x', 'workspaces/b/x'])
    })
  )

  it.effect('reads a range of an object, and nothing from past its end', () =>
    Effect.gen(function* () {
      const storage = s3Storage(makeFakeS3('kitman-assets'))
      const key = 'workspaces/a/runs/r/files/log'

      const read = (start: number, length: number) =>
        Effect.map(storage.readRange(key, { start, length }), bytes => new TextDecoder().decode(bytes))

      yield* storage.put(key, new TextEncoder().encode('hello world'), 'text/plain')

      expect(yield* read(6, 5)).toBe('world')
      expect(yield* read(6, 50)).toBe('world')
      expect(yield* read(20, 5)).toBe('')
    })
  )

  it.effect('answers a missing object with no digest', () =>
    Effect.gen(function* () {
      expect(yield* s3Storage(makeFakeS3('kitman-assets')).digest('workspaces/a/missing')).toBeUndefined()
    })
  )

  it.effect('fails a call the object store never answers, instead of waiting for it', () =>
    Effect.gen(function* () {
      const storage = makeS3ObjectStorage({
        bucket: 'kitman-assets',
        ...fakeS3Credentials,
        publicEndpoint: 'http://s3.example',
        http: HttpClient.make(() => Effect.never)
      })

      const reading = yield* Effect.forkChild(Effect.flip(storage.digest('a')))
      const deleting = yield* Effect.forkChild(Effect.flip(storage.delete('a')))

      yield* TestClock.adjust('30 seconds')

      for (const error of [yield* Fiber.join(reading), yield* Fiber.join(deleting)])
        expect(error).toMatchObject({ code: 'asset_storage_unavailable' })
    })
  )
})

describe('local object storage', () => {
  const localStorage = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const rootDir = yield* fs.makeTempDirectoryScoped({ prefix: 'kitman-objects-' })

    return makeLocalObjectStorage(fs, yield* Path.Path, {
      baseUrl: 'http://localhost:3000',
      rootDir,
      maxBytes: 1024
    })
  })

  const tokenOf = (url: string) => url.split('/').at(-1) ?? ''

  it.effect('completes a 2-part multipart upload through dev upload tokens and streams its digest', () =>
    Effect.gen(function* () {
      const storage = yield* localStorage
      const local = storage.local
      const key = 'workspaces/a/runs/r/files/log'

      if (local === undefined) return expect.fail('The local driver has no upload endpoint')

      const uploadId = yield* storage.createMultipart(key, { contentType: 'text/plain' })
      const urls = yield* storage.presignParts(key, { uploadId, partNumbers: [1, 2], expiresIn: 900 })
      const parts = []

      for (const [index, part] of urls.entries()) {
        expect(part.url).toContain('/v1/_local-assets/')

        const { etag } = yield* local.put({
          token: tokenOf(part.url),
          contentType: 'application/octet-stream',
          body: new Blob([['hello ', 'world'][index] ?? ''])
        })

        parts.push({ partNumber: part.partNumber, etag })
      }

      yield* storage.completeMultipart(key, { uploadId, parts })

      expect(yield* storage.digest(key)).toMatchObject({ sha256: helloWorldSha256, byteSize: 11 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('refuses other bytes through any upload token presigned with the object’s SHA-256', () =>
    Effect.gen(function* () {
      const storage = yield* localStorage
      const local = storage.local
      const key = 'workspaces/a/runs/r/files/note'

      if (local === undefined) return expect.fail('The local driver has no upload endpoint')

      const presign = () =>
        storage.presignPut(key, {
          contentType: 'text/plain',
          byteSize: 5,
          sha256: digestSha256('hello', 'hex'),
          expiresIn: 900
        })

      const [first, retried] = [yield* presign(), yield* presign()]

      const upload = (url: string, text: string) =>
        local.put({ token: tokenOf(url), contentType: 'text/plain', body: new Blob([text]) })

      yield* upload(first.url, 'hello')

      expect(yield* Effect.flip(upload(retried.url, 'pwned'))).toMatchObject({ code: 'forbidden' })
      expect(new TextDecoder().decode(yield* storage.read(key))).toBe('hello')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads only the asked range of a local object, and the whole object for a range past its end', () =>
    Effect.gen(function* () {
      const storage = yield* localStorage
      const local = storage.local
      const key = 'workspaces/a/runs/r/files/log'

      if (local === undefined) return expect.fail('The local driver has no download endpoint')
      yield* storage.put(key, new TextEncoder().encode('hello world'), 'text/plain')

      const read = (range: string) =>
        Effect.flatMap(storage.presignGet(key, { contentType: 'text/plain', expiresIn: 900 }), get =>
          Effect.flatMap(local.get({ token: tokenOf(get.url), range }), object =>
            Effect.map(
              Effect.promise(() => new Response(object.body).text()),
              text => ({ text, range: object.range })
            )
          )
        )

      expect(yield* read('bytes=6-10')).toEqual({ text: 'world', range: { start: 6, end: 10, total: 11 } })
      expect(yield* read('bytes=6-')).toEqual({ text: 'world', range: { start: 6, end: 10, total: 11 } })
      expect(yield* read('bytes=20-30')).toEqual({ text: 'hello world', range: undefined })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('reads a range of a local object without a download token', () =>
    Effect.gen(function* () {
      const storage = yield* localStorage
      const key = 'workspaces/a/runs/r/files/log'

      const read = (start: number, length: number) =>
        Effect.map(storage.readRange(key, { start, length }), bytes => new TextDecoder().decode(bytes))

      yield* storage.put(key, new TextEncoder().encode('hello world'), 'text/plain')

      expect(yield* read(6, 5)).toBe('world')
      expect(yield* read(0, 5)).toBe('hello')
      expect(yield* read(6, 50)).toBe('world')
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('serves every Range request on one local GET URL until it expires, as a video player makes them', () =>
    Effect.gen(function* () {
      const storage = yield* localStorage
      const local = storage.local
      const key = 'workspaces/a/runs/r/files/walkthrough'

      if (local === undefined) return expect.fail('The local driver has no download endpoint')
      yield* storage.put(key, new TextEncoder().encode('hello world'), 'video/webm')

      const get = yield* storage.presignGet(key, { contentType: 'video/webm', expiresIn: 900 })

      const read = (range: string) =>
        Effect.flatMap(local.get({ token: tokenOf(get.url), range }), object =>
          Effect.promise(() => new Response(object.body).text())
        )

      expect([yield* read('bytes=0-4'), yield* read('bytes=6-10'), yield* read('bytes=0-')]).toEqual([
        'hello',
        'world',
        'hello world'
      ])
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )

  it.effect('deletes every key under a prefix and none that only share its characters', () =>
    Effect.gen(function* () {
      const storage = yield* localStorage
      const bytes = new TextEncoder().encode('x')

      for (const key of ['workspaces/a/1', 'workspaces/a/runs/2', 'workspaces/ab/x', 'workspaces/b/x'])
        yield* storage.put(key, bytes, 'text/plain')

      yield* storage.deletePrefix('workspaces/a/')

      expect(yield* storage.digest('workspaces/a/runs/2')).toBeUndefined()
      expect(yield* storage.digest('workspaces/ab/x')).toMatchObject({ byteSize: 1 })
      expect(yield* storage.digest('workspaces/b/x')).toMatchObject({ byteSize: 1 })
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer))
  )
})

describe('Content-Disposition attachment', () => {
  it('strips control characters, quotes, backslashes, and semicolons and adds RFC 5987 UTF-8 encoding', () => {
    expect(attachment(undefined)).toBe('attachment')
    expect(attachment('report.txt')).toBe(`attachment; filename="report.txt"; filename*=UTF-8''report.txt`)
    expect(attachment('evil"\r\nX-Injected: 1;a\\b\u0000\u007f.txt')).toBe(
      `attachment; filename="evilX-Injected: 1ab.txt"; filename*=UTF-8''evilX-Injected%3A%201ab.txt`
    )
    expect(attachment('résumé (1).pdf')).toBe(
      `attachment; filename="r_sum_ (1).pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%281%29.pdf`
    )
    expect(attachment('"\r\n;')).toBe(`attachment; filename="download"; filename*=UTF-8''download`)
  })

  it('makes a header value a response can carry for a name past Latin-1', () => {
    const value = attachment('テスト結果 🧪.log')

    expect(new Headers({ 'content-disposition': value }).get('content-disposition')).toBe(value)
  })
})
