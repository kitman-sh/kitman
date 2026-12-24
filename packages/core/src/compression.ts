import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Exit from 'effect/Exit'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Ref from 'effect/Ref'
import * as Schema from 'effect/Schema'
import * as Stream from 'effect/Stream'
import {
  brotliCompress,
  brotliDecompress,
  constants,
  gunzip,
  gzip,
  zstdCompress as nodeZstdCompress,
  zstdDecompress as nodeZstdDecompress
} from 'node:zlib'
import { getProcessTelemetry, Telemetry, type TraceContext } from './observability'

/**
 * Kitman's one way to compress bytes. zstd is what Kitman writes; gzip is read for what was stored before and for
 * formats such as npm tarballs. HTTP also supports Brotli.
 */

export const CompressionFormats = ['zstd', 'gzip', 'brotli'] as const

export type CompressionFormat = (typeof CompressionFormats)[number]

export const CompressionOperations = ['compress', 'decompress'] as const

export type CompressionOperation = (typeof CompressionOperations)[number]

const describeCause = (cause: unknown): string => {
  if (cause instanceof Error) return cause.message

  if (Predicate.isString(cause)) return cause

  if (Predicate.isObject(cause) && 'message' in cause && Predicate.isString(cause.message)) return cause.message

  try {
    return String(cause)
  } catch {
    return Object.prototype.toString.call(cause)
  }
}

export class CompressionError extends Schema.TaggedError<CompressionError>()('CompressionError', {
  operation: Schema.Literals(CompressionOperations),
  /** unknown: the bytes start with neither format's magic. */
  format: Schema.Literals([...CompressionFormats, 'unknown']),
  cause: Schema.Defect()
}) {
  override get message() {
    return `Could not ${this.operation} ${this.format}: ${describeCause(this.cause)}`
  }
}

export type CompressionCall = {
  readonly operation: CompressionOperation
  readonly format: CompressionFormat
  readonly bytesIn: number
  readonly bytesOut: number
}

export type CompressionLevel = { readonly level?: number }

type Bytes = Uint8Array<ArrayBuffer>

export type Codec = {
  readonly compress: (data: Uint8Array, options?: CompressionLevel) => Effect.Effect<Bytes, CompressionError>
  readonly decompress: (data: Uint8Array) => Effect.Effect<Bytes, CompressionError>
}

/** Random access to a stored file, for reading part of a framed one without fetching all of it. */
export type FramedSource<E> = {
  readonly size: number
  readonly read: (offset: number, length: number) => Effect.Effect<Uint8Array, E>
}

/** One independent zstd frame of a framed file: where its compressed bytes are, and which bytes it holds. */
export type Frame = {
  readonly compressedOffset: number
  readonly compressedSize: number
  readonly offset: number
  readonly size: number
}

/** A framed file's frames in order; `size` is the length of all its bytes once decompressed. */
export type FrameIndex = { readonly frames: readonly Frame[]; readonly size: number }

export type FramedOptions = { readonly frameBytes?: number; readonly level?: number }

export type ZstdCodec = Codec & {
  /**
   * Compresses a stream as independent frames of `frameBytes` each (the last may be shorter), followed by their index
   * in Zstandard's seekable format: a skippable frame every zstd decoder passes over.
   */
  readonly compressFramed: (
    options?: FramedOptions
  ) => <E, R>(stream: Stream.Stream<Uint8Array, E, R>) => Stream.Stream<Uint8Array, E | CompressionError, R>
  /** Decompresses a stream of zstd frames, one frame at a time, skipping skippable frames such as a framed index. */
  readonly decompressStream: <E, R>(
    stream: Stream.Stream<Uint8Array, E, R>
  ) => Stream.Stream<Uint8Array, E | CompressionError, R>
  /** A framed file's index, read from its end. */
  readonly frameIndex: <E>(source: FramedSource<E>) => Effect.Effect<FrameIndex, E | CompressionError>
  /** `length` bytes from `offset` of a framed file's content, reading and decompressing only the frames that hold them. */
  readonly readFramed: <E>(
    source: FramedSource<E>,
    index: FrameIndex,
    offset: number,
    length: number
  ) => Effect.Effect<Uint8Array, E | CompressionError>
}

export type CompressionService = {
  readonly zstd: ZstdCodec
  readonly brotli: Codec
  readonly gzip: Codec
  /** Decodes zstd or gzip, told apart by their magic bytes. */
  readonly decompress: (data: Uint8Array) => Effect.Effect<Bytes, CompressionError>
}

const zstdMagic = [0x28, 0xb5, 0x2f, 0xfd] as const

const gzipMagic = [0x1f, 0x8b] as const

const startsWith = (data: Uint8Array, magic: readonly number[]) =>
  data.length >= magic.length && magic.every((byte, index) => data[index] === byte)

export const sniffCompression = (data: Uint8Array): CompressionFormat | undefined =>
  startsWith(data, zstdMagic) ? 'zstd' : startsWith(data, gzipMagic) ? 'gzip' : undefined

type Observe = (call: CompressionCall) => Effect.Effect<void>

const parentTraceContext = Effect.map(
  Effect.option(Effect.currentParentSpan),
  Option.match({
    onNone: (): TraceContext | null => null,
    onSome: span => ({ traceId: span.traceId, spanId: span.spanId, traceFlags: span.sampled ? '01' : '00' })
  })
)

/** Runs one codec call under a Telemetry span, recording its bytes, duration and ratio as Telemetry metrics. */
const measured =
  (operation: CompressionOperation, format: CompressionFormat, telemetry: Telemetry, observe: Observe) =>
  (run: (data: Uint8Array) => Effect.Effect<Bytes, CompressionError>) =>
  (data: Uint8Array) =>
    Effect.gen(function* () {
      const labels = { format, operation }

      const span = telemetry.startSpan(`compression.${format}.${operation}`, {
        parent: yield* parentTraceContext,
        attributes: {
          'compression.format': format,
          'compression.operation': operation,
          'compression.bytes_in': data.length
        }
      })

      const started = telemetry.now()

      const output = yield* run(data).pipe(
        Effect.onExit(exit =>
          Effect.sync(() => {
            if (Exit.isSuccess(exit)) span.setAttribute('compression.bytes_out', exit.value.length)
            else span.recordException(Cause.squash(exit.cause))

            span.end()
          })
        )
      )

      const [plain, packed] = operation === 'compress' ? [data.length, output.length] : [output.length, data.length]
      telemetry.counter('compression_bytes_in_total', labels, data.length)
      telemetry.counter('compression_bytes_out_total', labels, output.length)
      telemetry.histogram('compression_duration_seconds', (telemetry.now() - started) / 1_000, labels)

      if (packed > 0) telemetry.histogram('compression_ratio', plain / packed, labels)

      yield* observe({ operation, format, bytesIn: data.length, bytesOut: output.length })

      return output
    })

/** The same bytes over a plain ArrayBuffer, which every Web API accepts; copied only when they sit in a shared one. */
const bytesOf = (buffer: Uint8Array): Uint8Array<ArrayBuffer> =>
  buffer.buffer instanceof ArrayBuffer
    ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength)
    : new Uint8Array(buffer)

const failure = (operation: CompressionOperation, format: CompressionFormat | 'unknown') => (cause: unknown) =>
  new CompressionError({ operation, format, cause })

type ZlibOptions = { level?: number; params?: Record<number, number> }

const zlibCall =
  (
    call: (data: Uint8Array, options: ZlibOptions, done: (error: Error | null, result: Uint8Array) => void) => void,
    operation: CompressionOperation,
    format: CompressionFormat,
    options: ZlibOptions = {}
  ) =>
  (data: Uint8Array) =>
    Effect.callback<Bytes, CompressionError>(resume => {
      try {
        call(data, options, (error, result) =>
          resume(error === null ? Effect.succeed(bytesOf(result)) : Effect.fail(failure(operation, format)(error)))
        )
      } catch (error) {
        resume(Effect.fail(failure(operation, format)(error)))
      }
    })

const hasBunZstd = () =>
  'Bun' in globalThis &&
  Predicate.isObject(globalThis.Bun) &&
  Predicate.isFunction(globalThis.Bun.zstdCompress) &&
  Predicate.isFunction(globalThis.Bun.zstdDecompress)

const zstdCompress = (options: CompressionLevel) => (data: Uint8Array) =>
  hasBunZstd()
    ? Effect.tryPromise({
        try: () => Bun.zstdCompress(data, options.level === undefined ? {} : { level: options.level }),
        catch: failure('compress', 'zstd')
      }).pipe(Effect.map(bytesOf))
    : Effect.callback<Bytes, CompressionError>(resume => {
        try {
          const params =
            options.level === undefined ? {} : { params: { [constants.ZSTD_c_compressionLevel]: options.level } }

          nodeZstdCompress(data, params, (error, result) =>
            resume(error === null ? Effect.succeed(bytesOf(result)) : Effect.fail(failure('compress', 'zstd')(error)))
          )
        } catch (error) {
          resume(Effect.fail(failure('compress', 'zstd')(error)))
        }
      })

const zstdDecompress = (data: Uint8Array) =>
  hasBunZstd()
    ? Effect.tryPromise({ try: () => Bun.zstdDecompress(data), catch: failure('decompress', 'zstd') }).pipe(
        Effect.map(bytesOf)
      )
    : Effect.callback<Bytes, CompressionError>(resume => {
        try {
          nodeZstdDecompress(data, (error, result) =>
            resume(error === null ? Effect.succeed(bytesOf(result)) : Effect.fail(failure('decompress', 'zstd')(error)))
          )
        } catch (error) {
          resume(Effect.fail(failure('decompress', 'zstd')(error)))
        }
      })

/** Bytes that arrive in pieces; taking from the front moves a cursor, so draining is linear. */
class Pending {
  private buffer = new Uint8Array(0)
  private start = 0
  private end = 0

  get length() {
    return this.end - this.start
  }

  append(chunk: Uint8Array) {
    if (this.end + chunk.length > this.buffer.length) {
      const length = this.length
      const needed = length + chunk.length

      if (needed <= this.buffer.length / 2) this.buffer.copyWithin(0, this.start, this.end)
      else {
        const grown = new Uint8Array(Math.max(needed, this.buffer.length * 2))
        grown.set(this.buffer.subarray(this.start, this.end))
        this.buffer = grown
      }

      this.start = 0
      this.end = length
    }

    this.buffer.set(chunk, this.end)
    this.end += chunk.length
  }

  get bytes() {
    return this.buffer.subarray(this.start, this.end)
  }

  take(count: number) {
    const taken = this.buffer.slice(this.start, this.start + count)
    this.drop(count)

    return taken
  }

  drop(count: number) {
    this.start = Math.min(this.end, this.start + count)

    if (this.start === this.end) {
      this.start = 0
      this.end = 0
    }
  }
}

const readU32 = (bytes: Uint8Array, at: number) =>
  ((bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8) | ((bytes[at + 2] ?? 0) << 16) | ((bytes[at + 3] ?? 0) << 24)) >>> 0

const writeU32 = (bytes: Uint8Array, at: number, value: number) => {
  bytes[at] = value & 0xff
  bytes[at + 1] = (value >>> 8) & 0xff
  bytes[at + 2] = (value >>> 16) & 0xff
  bytes[at + 3] = (value >>> 24) & 0xff
}

const zstdFrameMagic = 0xfd2fb528

const isSkippableMagic = (magic: number) => (magic & 0xfffffff0) >>> 0 === 0x184d2a50

/** Zstandard's seekable format: its seek table is a skippable frame ending in this footer. */
const seekTableMagic = 0x184d2a5e

const seekableMagic = 0x8f92eab1

const seekFooterBytes = 9

const skippableHeaderBytes = 8

const maxFrameBytes = 0x7fffffff

/** Magic, frame header descriptor, one window or content-size byte and one block header: the shortest zstd frame. */
const minZstdFrameBytes = 9

const defaultFrameBytes = 1024 * 1024

/** A seek table for frames of these compressed and decompressed sizes, without checksums. */
const seekTable = (sizes: readonly (readonly [compressed: number, decompressed: number])[]) => {
  const entries = sizes.length * 8
  const table = new Uint8Array(skippableHeaderBytes + entries + seekFooterBytes)
  writeU32(table, 0, seekTableMagic)
  writeU32(table, 4, entries + seekFooterBytes)

  sizes.forEach(([compressed, decompressed], index) => {
    writeU32(table, skippableHeaderBytes + index * 8, compressed)
    writeU32(table, skippableHeaderBytes + index * 8 + 4, decompressed)
  })

  writeU32(table, skippableHeaderBytes + entries, sizes.length)
  table[skippableHeaderBytes + entries + 4] = 0
  writeU32(table, skippableHeaderBytes + entries + 5, seekableMagic)

  return table
}

const dictionaryIdBytes = [0, 1, 2, 4] as const

/** Magic, descriptor, window, dictionary id and content size, as the frame header descriptor sizes them. */
const frameHeaderBytes = (descriptor: number) => {
  const singleSegment = ((descriptor >> 5) & 1) === 1
  const sizeFlag = descriptor >> 6
  const contentSizeBytes = sizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << sizeFlag

  return 5 + (singleSegment ? 0 : 1) + (dictionaryIdBytes[descriptor & 3] ?? 0) + contentSizeBytes
}

/**
 * The length of the zstd frame at the start of `bytes`, walking its block headers; `incomplete` when it runs past them,
 * `corrupt` when it is not a zstd frame.
 */
const frameLength = (bytes: Uint8Array): number | 'incomplete' | 'corrupt' => {
  if (bytes.length < skippableHeaderBytes) return 'incomplete'

  if (readU32(bytes, 0) !== zstdFrameMagic) return 'corrupt'
  const descriptor = bytes[4] ?? 0
  let position = frameHeaderBytes(descriptor)

  for (;;) {
    if (position + 3 > bytes.length) return 'incomplete'
    const header = (bytes[position] ?? 0) | ((bytes[position + 1] ?? 0) << 8) | ((bytes[position + 2] ?? 0) << 16)
    const type = (header >> 1) & 3

    if (type === 3) return 'corrupt'

    position += 3 + (type === 1 ? 1 : header >>> 3)

    if ((header & 1) === 1) break
  }

  position += ((descriptor >> 2) & 1) === 1 ? 4 : 0

  return position > bytes.length ? 'incomplete' : position
}

const corruptFrame = failure('decompress', 'zstd')

/** What zstdFrames passes on when the stream ends inside a skippable frame. */
const truncatedSkippable = new Uint8Array(0)

/**
 * Cuts a byte stream at its zstd frame boundaries, passing over skippable frames as their bytes arrive; what is left at
 * its end is passed on as is.
 */
const zstdFrames = <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
  stream.pipe(
    Stream.mapAccumEffect(
      () => ({ pending: new Pending(), skipping: 0 }),
      (state, chunk: Uint8Array) =>
        Effect.gen(function* () {
          state.pending.append(chunk)
          const frames: Uint8Array[] = []

          for (;;) {
            const skipped = Math.min(state.skipping, state.pending.length)
            state.pending.drop(skipped)
            state.skipping -= skipped

            if (state.skipping > 0) break
            const bytes = state.pending.bytes

            if (bytes.length >= skippableHeaderBytes && isSkippableMagic(readU32(bytes, 0))) {
              state.skipping = skippableHeaderBytes + readU32(bytes, 4)
              continue
            }

            const length = frameLength(bytes)

            if (length === 'incomplete') break

            if (length === 'corrupt') return yield* corruptFrame('the bytes are not a zstd frame')
            frames.push(state.pending.take(length))
          }

          return [state, frames] as const
        }),
      {
        onHalt: ({ pending, skipping }) =>
          skipping > 0 ? [truncatedSkippable] : pending.length === 0 ? [] : [pending.take(pending.length)]
      }
    )
  )

/** Cuts a byte stream into pieces of `frameBytes`; at least one, so even empty content is a zstd frame. */
const rawFrames =
  (frameBytes: number) =>
  <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
    stream.pipe(
      Stream.mapAccum(
        () => ({ pending: new Pending(), cut: 0 }),
        (state, chunk: Uint8Array) => {
          state.pending.append(chunk)
          const pieces: Uint8Array[] = []

          while (state.pending.length >= frameBytes) pieces.push(state.pending.take(frameBytes))

          state.cut += pieces.length

          return [state, pieces] as const
        },
        {
          onHalt: state =>
            state.pending.length > 0 || state.cut === 0 ? [state.pending.take(state.pending.length)] : []
        }
      )
    )

const invalidIndex = (reason: string) => corruptFrame(`the framed index ${reason}`)

const readFrameIndex = <E>(source: FramedSource<E>) =>
  Effect.gen(function* () {
    if (source.size < skippableHeaderBytes + seekFooterBytes) return yield* invalidIndex('is missing')
    const footer = yield* source.read(source.size - seekFooterBytes, seekFooterBytes)

    if (footer.length !== seekFooterBytes) return yield* invalidIndex('was read short')

    if (readU32(footer, 5) !== seekableMagic) return yield* invalidIndex('is missing')

    if (((footer[4] ?? 0) & 0x7c) !== 0) return yield* invalidIndex('sets reserved bits')
    const count = readU32(footer, 0)
    const entryBytes = ((footer[4] ?? 0) & 0x80) === 0 ? 8 : 12
    const tableBytes = skippableHeaderBytes + count * entryBytes + seekFooterBytes

    if (tableBytes + count * minZstdFrameBytes > source.size)
      return yield* invalidIndex('names more frames than the file holds')
    const table = yield* source.read(source.size - tableBytes, tableBytes - seekFooterBytes)

    if (table.length !== tableBytes - seekFooterBytes) return yield* invalidIndex('was read short')

    if (readU32(table, 0) !== seekTableMagic || readU32(table, 4) !== tableBytes - skippableHeaderBytes)
      return yield* invalidIndex('has no skippable frame header')
    const frames: Frame[] = []
    let compressedOffset = 0
    let offset = 0

    for (let index = 0; index < count; index++) {
      const compressedSize = readU32(table, skippableHeaderBytes + index * entryBytes)
      const size = readU32(table, skippableHeaderBytes + index * entryBytes + 4)

      if (compressedSize < minZstdFrameBytes) return yield* invalidIndex('names a frame shorter than any zstd frame')
      frames.push({ compressedOffset, compressedSize, offset, size })
      compressedOffset += compressedSize
      offset += size
    }

    if (compressedOffset !== source.size - tableBytes) return yield* invalidIndex('does not match the file')

    return { frames, size: offset } satisfies FrameIndex
  })

/** The index of the first frame that ends after `offset`. */
const frameAt = (frames: readonly Frame[], offset: number) => {
  let low = 0
  let high = frames.length

  while (low < high) {
    const middle = (low + high) >>> 1
    const frame = frames[middle]

    if (frame !== undefined && frame.offset + frame.size <= offset) low = middle + 1
    else high = middle
  }

  return low
}

const concatenated = (parts: readonly Uint8Array[]) => {
  const joined = new Uint8Array(parts.reduce((total, part) => total + part.length, 0))
  let at = 0

  for (const part of parts) {
    joined.set(part, at)
    at += part.length
  }

  return joined
}

/** The Telemetry service name Compression records under unless it is given a Telemetry. */
export const CompressionTelemetryService = 'kitman-compression'

export const makeCompression = ({
  telemetry = getProcessTelemetry(CompressionTelemetryService),
  observe = () => Effect.void
}: { readonly telemetry?: Telemetry; readonly observe?: Observe } = {}): CompressionService => {
  const zstd = {
    compress: (data: Uint8Array, options: CompressionLevel = {}) =>
      measured('compress', 'zstd', telemetry, observe)(zstdCompress(options))(data),
    decompress: measured('decompress', 'zstd', telemetry, observe)(zstdDecompress)
  }

  const measuredZlib = (
    call: Parameters<typeof zlibCall>[0],
    operation: CompressionOperation,
    format: CompressionFormat,
    options?: ZlibOptions
  ) => measured(operation, format, telemetry, observe)(zlibCall(call, operation, format, options))

  const gzipCodec: Codec = {
    compress: (data, options) => measuredZlib(gzip, 'compress', 'gzip', options)(data),
    decompress: measuredZlib(gunzip, 'decompress', 'gzip')
  }

  const readFramed = <E>(source: FramedSource<E>, index: FrameIndex, offset: number, length: number) =>
    Effect.gen(function* () {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0)
        return yield* corruptFrame(`cannot read ${length} bytes at ${offset}`)
      const end = Math.min(index.size, offset + length)
      const parts: Uint8Array[] = []

      if (offset >= end) return new Uint8Array()

      for (const frame of index.frames.slice(frameAt(index.frames, offset))) {
        if (frame.offset >= end) break
        const compressed = yield* source.read(frame.compressedOffset, frame.compressedSize)

        if (compressed.length !== frame.compressedSize)
          return yield* corruptFrame(`a frame read ${compressed.length} of its ${frame.compressedSize} bytes`)
        const content = yield* zstd.decompress(compressed)

        if (content.length !== frame.size)
          return yield* corruptFrame(`a frame held ${content.length} bytes, not the ${frame.size} its index names`)

        parts.push(content.subarray(Math.max(0, offset - frame.offset), Math.min(frame.size, end - frame.offset)))
      }

      return concatenated(parts)
    })

  const compressFramed =
    ({ frameBytes = defaultFrameBytes, level }: FramedOptions = {}) =>
    <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
      Stream.suspend(() => {
        const sizes: (readonly [number, number])[] = []
        const options = level === undefined ? {} : { level }

        if (!Number.isInteger(frameBytes) || frameBytes < 1 || frameBytes > maxFrameBytes)
          return Stream.fail(failure('compress', 'zstd')(`a frame of ${frameBytes} bytes is not allowed`))

        return stream.pipe(
          rawFrames(frameBytes),
          Stream.mapEffect(raw =>
            Effect.tap(zstd.compress(raw, options), frame => Effect.sync(() => sizes.push([frame.length, raw.length])))
          ),
          Stream.concat(Stream.suspend(() => Stream.make(seekTable(sizes))))
        )
      })

  return {
    zstd: {
      ...zstd,
      compressFramed,
      decompressStream: stream =>
        stream.pipe(
          zstdFrames,
          Stream.mapEffect(frame =>
            frame === truncatedSkippable
              ? corruptFrame('the stream ends inside a skippable frame')
              : zstd.decompress(frame)
          )
        ),
      frameIndex: readFrameIndex,
      readFramed
    },
    gzip: gzipCodec,
    brotli: {
      compress: (data, { level } = {}) => {
        const options = level === undefined ? {} : { params: { [constants.BROTLI_PARAM_QUALITY]: level } }

        return measuredZlib(brotliCompress, 'compress', 'brotli', options)(data)
      },
      decompress: measuredZlib(brotliDecompress, 'decompress', 'brotli')
    },
    decompress: data => {
      const format = sniffCompression(data)

      return format === 'zstd'
        ? zstd.decompress(data)
        : format === 'gzip'
          ? gzipCodec.decompress(data)
          : Effect.fail(failure('decompress', 'unknown')('the bytes start with neither zstd nor gzip magic'))
    }
  }
}

export class CompressionCalls extends Context.Service<
  CompressionCalls,
  { readonly calls: Effect.Effect<readonly CompressionCall[]>; readonly clear: Effect.Effect<void> }
>()('@kitman/core/compression/CompressionCalls') {}

export class Compression extends Context.Service<Compression, CompressionService>()(
  '@kitman/core/compression/Compression'
) {
  /** Zstd, gzip and Brotli, recording a span and metrics for each call through the process Telemetry. */
  static readonly layer = Layer.sync(Compression, () => Compression.of(makeCompression()))

  /** The live codecs with their spans and metrics in a Telemetry of their own, recording each call in {@link CompressionCalls}. */
  static readonly layerTest = Layer.effectContext(
    Effect.gen(function* () {
      const calls = yield* Ref.make<readonly CompressionCall[]>([])

      return Context.make(
        Compression,
        Compression.of(
          makeCompression({
            telemetry: new Telemetry({ serviceName: 'test-service' }),
            observe: call => Ref.update(calls, recorded => [...recorded, call])
          })
        )
      ).pipe(Context.add(CompressionCalls, CompressionCalls.of({ calls: Ref.get(calls), clear: Ref.set(calls, []) })))
    })
  )
}
