import * as Schema from 'effect/Schema'
import * as RuntimeType from './runtime-type'
import { Id } from './common'
import type { ActorType } from './common'
import type { LoopStatus } from './loop'

export const LoopVersionStatuses = ['draft', 'published', 'deprecated', 'disabled', 'archived'] as const

export type LoopVersionStatus = (typeof LoopVersionStatuses)[number]

export interface LoopIdentity {
  readonly id: string
  readonly workspaceId: string
  readonly teamId?: string
  readonly slug: string
  readonly name: string
  readonly description?: string
  readonly status: LoopStatus
  readonly createdByActorType: ActorType
  readonly createdByActorId: string
  readonly delegatedByUserId?: string
  readonly createdAt: string
  readonly updatedAt: string
}

/** A portable selector. Admission always resolves this to an immutable version pin. */
export const LoopReferenceSchema = Schema.Union([
  Schema.Struct({ loopId: Id, alias: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)) }),
  Schema.Struct({ loopId: Id, versionId: Id }),
  Schema.Struct({ loopId: Id, version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)) }),
  Schema.Struct({
    loopId: Id,
    digest: Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))
    )
  }),
  Schema.Struct({
    slug: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    alias: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120))
  }),
  Schema.Struct({
    slug: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
  }),
  Schema.Struct({
    slug: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)),
    digest: Schema.String.check(
      Schema.isMinLength(64),
      Schema.isMaxLength(64),
      Schema.isPattern(new RegExp('^[a-f0-9]{64}$', 'u'))
    )
  })
])

export type LoopReference = (typeof LoopReferenceSchema)['Type']

/** A Loop reference resolved to its exact published version. */
export interface LoopResolution {
  readonly loop: LoopIdentity
  readonly version: { readonly id: string; readonly version: number; readonly definitionDigest: string }
}

/**
 * RFC 8785-compatible for the JSON value subset used by Loop definitions.
 * Object keys are sorted lexicographically and arrays preserve semantic order.
 */
export function canonicalJson<ValueType>(value: ValueType): string {
  return canonicalJsonValue(value)
}

function canonicalJsonValue<ValueType>(value: ValueType, propertyName?: string): string {
  if (value === null) return 'null'

  if (RuntimeType.isString(value))
    return JSON.stringify(
      propertyName !== undefined && /(?:digest|sha256)$/i.test(propertyName) ? value.toLowerCase() : value
    )

  if (RuntimeType.isBoolean(value)) return value ? 'true' : 'false'

  if (RuntimeType.isNumber(value)) {
    if (!Number.isFinite(value)) throw new TypeError('Canonical JSON cannot contain non-finite numbers')

    return JSON.stringify(value)
  }

  if (RuntimeType.isUndefined(value)) throw new TypeError('Canonical JSON cannot contain undefined values')

  if (RuntimeType.isBigInt(value) || RuntimeType.isFunction(value) || RuntimeType.isSymbol(value))
    throw new TypeError(`Canonical JSON cannot contain ${RuntimeType.kindOf(value)}`)

  if (Array.isArray(value)) return `[${value.map(item => canonicalJsonValue(item)).join(',')}]`

  if (RuntimeType.isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map(
        key => `${JSON.stringify(key)}:${canonicalJsonValue(Object.getOwnPropertyDescriptor(value, key)?.value, key)}`
      )
      .join(',')}}`

  throw new TypeError('Canonical JSON value is not supported')
}

/** SHA-256 over canonical JSON without introducing a Node-only dependency in @kitman/core. */
export function canonicalSha256<ValueType>(value: ValueType): string {
  const bytes = new TextEncoder().encode(canonicalJson(value))
  const bitLength = bytes.length * 8
  const paddedLength = (((bytes.length + 9 + 63) >> 6) << 6) >>> 0
  const padded = new Uint8Array(paddedLength)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(padded.length - 4, bitLength >>> 0)
  view.setUint32(padded.length - 8, Math.floor(bitLength / 0x100000000))

  const hash = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
  ])

  const roundConstants = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
    0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
    0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
    0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
    0xc67178f2
  ]

  const words = new Uint32Array(64)

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let index = 0; index < 16; index++) words[index] = view.getUint32(offset + index * 4)

    for (let index = 16; index < 64; index++) {
      const value = wordAt(words, index - 15)
      const s0 = rotateRight(value, 7) ^ rotateRight(value, 18) ^ (value >>> 3)
      const previous = wordAt(words, index - 2)
      const s1 = rotateRight(previous, 17) ^ rotateRight(previous, 19) ^ (previous >>> 10)
      words[index] = (wordAt(words, index - 16) + s0 + wordAt(words, index - 7) + s1) >>> 0
    }

    let a = wordAt(hash, 0)
    let b = wordAt(hash, 1)
    let c = wordAt(hash, 2)
    let d = wordAt(hash, 3)
    let e = wordAt(hash, 4)
    let f = wordAt(hash, 5)
    let g = wordAt(hash, 6)
    let h = wordAt(hash, 7)

    for (let index = 0; index < 64; index++) {
      const sum1 = rotateRight(e, 6) ^ rotateRight(e, 11) ^ rotateRight(e, 25)
      const choose = (e & f) ^ (~e & g)
      const t1 = (h + sum1 + choose + wordAt(roundConstants, index) + wordAt(words, index)) >>> 0
      const sum0 = rotateRight(a, 2) ^ rotateRight(a, 13) ^ rotateRight(a, 22)
      const majority = (a & b) ^ (a & c) ^ (b & c)
      const t2 = (sum0 + majority) >>> 0
      h = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }

    hash[0] = (wordAt(hash, 0) + a) >>> 0
    hash[1] = (wordAt(hash, 1) + b) >>> 0
    hash[2] = (wordAt(hash, 2) + c) >>> 0
    hash[3] = (wordAt(hash, 3) + d) >>> 0
    hash[4] = (wordAt(hash, 4) + e) >>> 0
    hash[5] = (wordAt(hash, 5) + f) >>> 0
    hash[6] = (wordAt(hash, 6) + g) >>> 0
    hash[7] = (wordAt(hash, 7) + h) >>> 0
  }

  return [...hash].map((_, index) => wordAt(hash, index).toString(16).padStart(8, '0')).join('')
}

function wordAt(values: ArrayLike<number>, index: number): number {
  const value = values[index]

  if (value === undefined) throw new Error(`Missing SHA-256 word at index ${index}`)

  return value
}

function rotateRight(value: number, amount: number): number {
  return (value >>> amount) | (value << (32 - amount))
}
