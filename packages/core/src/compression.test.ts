import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Stream from 'effect/Stream'
import {
  Compression,
  CompressionCalls,
  CompressionError,
  makeCompression,
  sniffCompression,
  type FramedSource
} from './compression'
import { processTelemetryPrometheus, Telemetry } from './observability'

const text = (value: string) => new TextEncoder().encode(value)

const read = (bytes: Uint8Array) => new TextDecoder().decode(bytes)

/** Bytes that compress like a log: lines that repeat with a counter. */
const logLike = (bytes: number) => {
  const lines: string[] = []
  let length = 0

  for (let line = 0; length < bytes; line++) {
    const next = `2026-12-18T10:00:00Z info step=${line % 17} line ${line} of the check output\n`
    lines.push(next)
    length += next.length
  }

  return text(lines.join('')).subarray(0, bytes)
}

const failedWith = <A, E>(exit: Exit.Exit<A, E>) =>
  Exit.isFailure(exit) ? exit.cause.reasons.map(reason => (reason._tag === 'Fail' ? reason.error : reason._tag)) : []

const collected = (stream: Stream.Stream<Uint8Array, CompressionError>) =>
  Effect.map(Stream.runCollect(stream), parts => {
    const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
    let at = 0

    for (const part of parts) {
      joined.set(part, at)
      at += part.length
    }

    return joined
  })

/** A stored file read by range, keeping each range it was asked for. */
const sourceOf = (bytes: Uint8Array) => {
  const reads: (readonly [offset: number, length: number])[] = []

  const source: FramedSource<never> = {
    size: bytes.length,
    read: (offset, length) =>
      Effect.sync(() => {
        reads.push([offset, length])

        return bytes.slice(offset, offset + length)
      })
  }

  return { source, reads }
}

describe('Compression', () => {
  describe('telemetry', () => {
    const recorded = () => {
      const telemetry = new Telemetry({ serviceName: 'test-service' })

      return { telemetry, layer: Layer.succeed(Compression, Compression.of(makeCompression({ telemetry }))) }
    }

    it.effect('records a span under the caller and bytes, duration and ratio metrics for each call', () => {
      const { telemetry, layer } = recorded()

      return Effect.gen(function* () {
        const compression = yield* Compression
        const content = logLike(64 * 1024)
        const parent = yield* Effect.currentSpan
        const packed = yield* compression.zstd.compress(content)
        const { spans, metrics } = telemetry.snapshot()
        const labels = { service: 'test-service', format: 'zstd', operation: 'compress' }

        expect(spans).toEqual([
          expect.objectContaining({
            name: 'compression.zstd.compress',
            parentSpanId: parent.spanId,
            traceId: parent.traceId,
            status: 'ok',
            attributes: {
              'compression.format': 'zstd',
              'compression.operation': 'compress',
              'compression.bytes_in': content.length,
              'compression.bytes_out': packed.length
            }
          })
        ])
        expect(metrics.series).toEqual(
          expect.arrayContaining([
            { name: 'compression_bytes_in_total', type: 'counter', labels, value: content.length },
            { name: 'compression_bytes_out_total', type: 'counter', labels, value: packed.length },
            expect.objectContaining({ name: 'compression_duration_seconds', labels, count: 1 }),
            expect.objectContaining({
              name: 'compression_ratio',
              labels,
              count: 1,
              sum: content.length / packed.length
            })
          ])
        )
      }).pipe(Effect.withSpan('caller'), Effect.provide(layer))
    })

    it.effect('ends a failed call’s span as an error', () => {
      const { telemetry, layer } = recorded()

      return Effect.gen(function* () {
        yield* Effect.exit((yield* Compression).zstd.decompress(text('not zstd')))

        expect(telemetry.snapshot().spans).toEqual([
          expect.objectContaining({
            name: 'compression.zstd.decompress',
            status: 'error',
            attributes: expect.objectContaining({ 'error.type': 'CompressionError' })
          })
        ])
      }).pipe(Effect.provide(layer))
    })

    it.effect('the live Layer records into the process metrics /v1/metrics renders', () =>
      Effect.gen(function* () {
        yield* (yield* Compression).gzip.compress(text('exported'))

        expect(processTelemetryPrometheus()).toContain(
          'compression_bytes_in_total{service="kitman-compression",format="gzip",operation="compress"} 8'
        )
      }).pipe(Effect.provide(Compression.layer))
    )
  })

  describe('zstd', () => {
    it.effect('round-trips text and writes zstd magic', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const packed = yield* compression.zstd.compress(text('{"turn":1}\n'))

        expect([...packed.subarray(0, 4)]).toEqual([0x28, 0xb5, 0x2f, 0xfd])
        expect(read(yield* compression.zstd.decompress(packed))).toBe('{"turn":1}\n')
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('round-trips empty input', () =>
      Effect.gen(function* () {
        const compression = yield* Compression

        expect(yield* compression.zstd.decompress(yield* compression.zstd.compress(new Uint8Array()))).toHaveLength(0)
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('round-trips 50 MB', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const content = logLike(50 * 1024 * 1024)
        const packed = yield* compression.zstd.compress(content)

        expect(packed.length).toBeLessThan(content.length / 10)
        expect(Buffer.compare(yield* compression.zstd.decompress(packed), content)).toBe(0)
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('fails corrupt input with a CompressionError, not a defect', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const packed = yield* compression.zstd.compress(logLike(64 * 1024))
        const truncated = packed.subarray(0, packed.length - 10)
        const garbled = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4, 5])

        for (const corrupt of [truncated, garbled, text('not zstd')]) {
          const exit = yield* Effect.exit(compression.zstd.decompress(corrupt))
          const [error] = failedWith(exit)

          expect(error).toBeInstanceOf(CompressionError)
          expect(error).toMatchObject({ operation: 'decompress', format: 'zstd' })
        }
      }).pipe(Effect.provide(Compression.layer))
    )

    it('formats CompressionError.message without throwing on a null-prototype cause', () => {
      const cause: unknown = Object.create(null)
      const error = new CompressionError({ operation: 'compress', format: 'zstd', cause })

      expect(error.message).toBe('Could not compress zstd: [object Object]')
    })
  })

  it.effect('round-trips bytes through brotli and records both calls', () =>
    Effect.gen(function* () {
      const { brotli } = yield* Compression
      const content = new Uint8Array([0, 1, 128, 255])
      const packed = yield* brotli.compress(content, { level: 4 })

      expect(yield* brotli.decompress(packed)).toEqual(content)
      expect(yield* (yield* CompressionCalls).calls).toMatchObject([
        { format: 'brotli', operation: 'compress' },
        { format: 'brotli', operation: 'decompress' }
      ])
    }).pipe(Effect.provide(Compression.layerTest))
  )

  describe('gzip', () => {
    it.effect('fails an option zlib throws on with a CompressionError, not a defect', () =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit((yield* Compression).gzip.compress(text('content'), { level: 999 }))

        expect(failedWith(exit)).toEqual([expect.objectContaining({ _tag: 'CompressionError', format: 'gzip' })])
      }).pipe(Effect.provide(Compression.layer))
    )
  })

  describe('decompress', () => {
    it.effect('reads zstd and gzip by their magic bytes', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const zstd = yield* compression.zstd.compress(text('zstd content'))
        const gzip = yield* compression.gzip.compress(text('gzip content'))

        expect(sniffCompression(zstd)).toBe('zstd')
        expect(sniffCompression(gzip)).toBe('gzip')
        expect(read(yield* compression.decompress(zstd))).toBe('zstd content')
        expect(read(yield* compression.decompress(gzip))).toBe('gzip content')
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('reads every member of a gzip written a member at a time', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const first = yield* compression.gzip.compress(text('first slice, '))
        const second = yield* compression.gzip.compress(text('second slice'))

        expect(read(yield* compression.decompress(new Uint8Array([...first, ...second])))).toBe(
          'first slice, second slice'
        )
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('refuses bytes in neither format', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const [error] = failedWith(yield* Effect.exit(compression.decompress(text('{"plain":"json"}'))))

        expect(error).toMatchObject({ _tag: 'CompressionError', format: 'unknown' })
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('fails corrupt gzip with a CompressionError', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const [error] = failedWith(yield* Effect.exit(compression.decompress(new Uint8Array([0x1f, 0x8b, 8, 0, 1]))))

        expect(error).toMatchObject({ _tag: 'CompressionError', format: 'gzip', operation: 'decompress' })
      }).pipe(Effect.provide(Compression.layer))
    )
  })

  describe('framed zstd', () => {
    const frameBytes = 64 * 1024

    const framed = (content: Uint8Array, chunk = 10_000) =>
      Effect.gen(function* () {
        const compression = yield* Compression

        const chunks = Array.from({ length: Math.ceil(content.length / chunk) }, (_, index) =>
          content.subarray(index * chunk, (index + 1) * chunk)
        )

        return yield* collected(Stream.fromIterable(chunks).pipe(compression.zstd.compressFramed({ frameBytes })))
      })

    it.effect('writes independent frames of the set size and an index of them', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const content = logLike(5 * frameBytes + 123)
        const file = yield* framed(content)
        const index = yield* compression.zstd.frameIndex(sourceOf(file).source)

        expect(index.size).toBe(content.length)
        expect(index.frames.map(frame => frame.size)).toEqual([...Array(5).fill(frameBytes), 123])
        expect(Buffer.compare(yield* compression.zstd.decompress(file), content)).toBe(0)
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('reads an offset by decompressing only the frame that holds it', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const content = logLike(6 * frameBytes)
        const file = yield* framed(content)
        const { source, reads } = sourceOf(file)
        const index = yield* compression.zstd.frameIndex(source)
        const third = index.frames[3]
        const calls = yield* CompressionCalls

        if (third === undefined) return expect.unreachable()

        yield* calls.clear
        reads.length = 0

        const offset = 3 * frameBytes + 1000
        const slice = yield* compression.zstd.readFramed(source, index, offset, 200)

        expect(read(slice)).toBe(read(content.subarray(offset, offset + 200)))
        expect(reads).toEqual([[third.compressedOffset, third.compressedSize]])
        expect(yield* calls.calls).toEqual([
          { operation: 'decompress', format: 'zstd', bytesIn: third.compressedSize, bytesOut: frameBytes }
        ])
      }).pipe(Effect.provide(Compression.layerTest))
    )

    it.effect('reads a range across frames, and stops at the end of the content', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const content = logLike(3 * frameBytes + 50)
        const file = yield* framed(content)
        const { source } = sourceOf(file)
        const index = yield* compression.zstd.frameIndex(source)

        const across = yield* compression.zstd.readFramed(source, index, frameBytes - 10, frameBytes + 20)
        const past = yield* compression.zstd.readFramed(source, index, 3 * frameBytes + 40, 1000)

        expect(read(across)).toBe(read(content.subarray(frameBytes - 10, 2 * frameBytes + 10)))
        expect(read(past)).toBe(read(content.subarray(3 * frameBytes + 40)))
        expect(yield* compression.zstd.readFramed(source, index, content.length + 5, 10)).toHaveLength(0)
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('streams the content back out frame by frame, however the bytes arrive', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const content = logLike(4 * frameBytes + 7)
        const file = yield* framed(content)

        const pieces = Array.from({ length: Math.ceil(file.length / 333) }, (_, index) =>
          file.subarray(index * 333, (index + 1) * 333)
        )

        const out = yield* collected(compression.zstd.decompressStream(Stream.fromIterable(pieces)))

        expect(Buffer.compare(out, content)).toBe(0)
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('frames empty content as one empty frame', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const file = yield* framed(new Uint8Array())
        const index = yield* compression.zstd.frameIndex(sourceOf(file).source)

        expect(index).toMatchObject({ size: 0, frames: [{ size: 0 }] })
        expect(yield* compression.zstd.decompress(file)).toHaveLength(0)
        expect(yield* collected(compression.zstd.decompressStream(Stream.make(file)))).toHaveLength(0)
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('fails a truncated or unindexed file with a CompressionError', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const file = yield* framed(logLike(2 * frameBytes))
        const plain = yield* compression.zstd.compress(logLike(1000))

        const streamed = yield* Effect.exit(
          collected(compression.zstd.decompressStream(Stream.make(file.subarray(0, 100))))
        )

        const unindexed = yield* Effect.exit(compression.zstd.frameIndex(sourceOf(plain).source))

        const garbage = yield* Effect.exit(collected(compression.zstd.decompressStream(Stream.make(text('garbage!!')))))

        expect([failedWith(streamed), failedWith(unindexed), failedWith(garbage)]).toEqual(
          Array(3).fill([expect.any(CompressionError)])
        )
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('reads nothing for an empty range, and refuses a negative one', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const file = yield* framed(logLike(2 * frameBytes))
        const { source, reads } = sourceOf(file)
        const index = yield* compression.zstd.frameIndex(source)
        reads.length = 0

        expect(yield* compression.zstd.readFramed(source, index, frameBytes + 10, 0)).toHaveLength(0)
        expect(reads).toEqual([])

        for (const [offset, length] of [
          [-1, 10],
          [10, -1]
        ] as const)
          expect(failedWith(yield* Effect.exit(compression.zstd.readFramed(source, index, offset, length)))).toEqual([
            expect.any(CompressionError)
          ])
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('fails a short read or a frame that does not hold what its index names', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const file = yield* framed(logLike(2 * frameBytes))
        const { source } = sourceOf(file)
        const index = yield* compression.zstd.frameIndex(source)

        const short: FramedSource<never> = {
          size: source.size,
          read: (offset, length) => source.read(offset, length - 1)
        }

        const misnamed = { ...index, frames: index.frames.map(frame => ({ ...frame, size: frame.size + 1 })) }

        const results = [
          failedWith(yield* Effect.exit(compression.zstd.frameIndex(short))),
          failedWith(yield* Effect.exit(compression.zstd.readFramed(short, index, 0, 10))),
          failedWith(yield* Effect.exit(compression.zstd.readFramed(source, misnamed, 0, 10)))
        ]

        expect(results).toEqual(Array(3).fill([expect.any(CompressionError)]))
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('fails an index naming an empty compressed frame', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const file = yield* framed(logLike(frameBytes))
        const tableEntry = file.length - 9 - 8
        const zeroed = file.slice()
        zeroed.set([0, 0, 0, 0], tableEntry)

        expect(failedWith(yield* Effect.exit(compression.zstd.frameIndex(sourceOf(zeroed).source)))).toEqual([
          expect.any(CompressionError)
        ])
      }).pipe(Effect.provide(Compression.layer))
    )

    it.effect('frames one large chunk and fails a stream that ends inside its index', () =>
      Effect.gen(function* () {
        const compression = yield* Compression
        const content = logLike(64 * frameBytes)
        const file = yield* framed(content, content.length)
        const index = yield* compression.zstd.frameIndex(sourceOf(file).source)
        const cut = yield* Effect.exit(collected(compression.zstd.decompressStream(Stream.make(file.subarray(0, -4)))))

        expect(index.frames).toHaveLength(64)
        expect(Buffer.compare(yield* collected(compression.zstd.decompressStream(Stream.make(file))), content)).toBe(0)
        expect(failedWith(cut)).toEqual([expect.any(CompressionError)])
      }).pipe(Effect.provide(Compression.layer))
    )
  })
})
