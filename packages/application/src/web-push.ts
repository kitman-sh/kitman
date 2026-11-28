import { encodeJsonStringSync } from '@kitman/core/json'
import * as Data from 'effect/Data'
import * as Effect from 'effect/Effect'

/**
 * Web Push from Kitman itself: VAPID (RFC 8292) to identify the sender and aes128gcm (RFC 8291) to encrypt the
 * message for one browser, with WebCrypto and no push service in between.
 */

const subtle = globalThis.crypto.subtle

const text = new TextEncoder()

type Bytes = Uint8Array<ArrayBuffer>

export const base64Url = {
  encode: (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url'),
  decode: (value: string): Bytes => new Uint8Array(Buffer.from(value, 'base64url'))
}

const concat = (...parts: readonly Uint8Array[]): Bytes => {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0))
  let offset = 0

  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }

  return out
}

/** For Kitman's own keys and values, where a WebCrypto failure is a defect. */
const crypto = <A>(operation: () => Promise<A>) => Effect.orDie(Effect.tryPromise(operation))

/** The browser's `p256dh` or `auth` is not a key Web Push can encrypt to. */
export class InvalidPushKeys extends Data.TaggedError('InvalidPushKeys')<{ readonly reason: string }> {}

/** A P-256 key pair as Web Push carries it: the uncompressed public point and the private scalar, base64url. */
export type VapidKeys = { readonly publicKey: string; readonly privateKey: string }

const jwkOf = (publicKey: Bytes, privateKey?: Bytes) => ({
  kty: 'EC',
  crv: 'P-256',
  x: base64Url.encode(publicKey.subarray(1, 33)),
  y: base64Url.encode(publicKey.subarray(33, 65)),
  ...(privateKey === undefined ? undefined : { d: base64Url.encode(privateKey) })
})

export const generateVapidKeys = Effect.gen(function* () {
  const pair = yield* crypto(() => subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']))

  const publicKey = new Uint8Array(yield* crypto(() => subtle.exportKey('raw', pair.publicKey)))
  const { d } = yield* crypto(() => subtle.exportKey('jwk', pair.privateKey))

  return { publicKey: base64Url.encode(publicKey), privateKey: d ?? '' } satisfies VapidKeys
})

/** The `Authorization` header that tells the push service which server sends to `endpoint`. */
export const vapidAuthorization = (input: {
  readonly endpoint: string
  readonly keys: VapidKeys
  /** A `mailto:` or `https:` contact for the push service. */
  readonly subject: string
  readonly now: Date
}) =>
  Effect.gen(function* () {
    const publicKey = base64Url.decode(input.keys.publicKey)

    const signing = yield* crypto(() =>
      subtle.importKey(
        'jwk',
        jwkOf(publicKey, base64Url.decode(input.keys.privateKey)),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['sign']
      )
    )

    const segment = (json: string) => base64Url.encode(text.encode(json))

    const unsigned = `${segment(encodeJsonStringSync({ typ: 'JWT', alg: 'ES256' }))}.${segment(
      encodeJsonStringSync({
        aud: new URL(input.endpoint).origin,
        // Push services refuse a token valid for more than a day.
        exp: Math.floor(input.now.getTime() / 1000) + 12 * 60 * 60,
        sub: input.subject
      })
    )}`

    const signature = yield* crypto(() =>
      subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signing, text.encode(unsigned))
    )

    return `vapid t=${unsigned}.${base64Url.encode(new Uint8Array(signature))}, k=${input.keys.publicKey}`
  })

const hkdf = (salt: Bytes, secret: Bytes, info: Bytes, bytes: number) =>
  Effect.gen(function* () {
    const key = yield* crypto(() => subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']))

    return new Uint8Array(
      yield* crypto(() => subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt, info }, key, bytes * 8))
    )
  })

const ecdh = { name: 'ECDH', namedCurve: 'P-256' } as const

const receiverPublicKey = (p256dh: Bytes) =>
  p256dh.length === 65 && p256dh[0] === 4
    ? Effect.tryPromise({
        try: () => subtle.importKey('raw', p256dh, ecdh, false, []),
        catch: () => new InvalidPushKeys({ reason: 'p256dh is not a P-256 point' })
      })
    : Effect.fail(new InvalidPushKeys({ reason: 'p256dh is not an uncompressed P-256 point' }))

/** The sender's one-off ECDH key pair: random, or `fixed` when a test needs the RFC's. */
const senderKeys = (fixed: VapidKeys | undefined) =>
  fixed === undefined
    ? crypto(() => subtle.generateKey(ecdh, true, ['deriveBits']))
    : Effect.all({
        publicKey: crypto(() => subtle.importKey('raw', base64Url.decode(fixed.publicKey), ecdh, true, [])),
        privateKey: crypto(() =>
          subtle.importKey(
            'jwk',
            jwkOf(base64Url.decode(fixed.publicKey), base64Url.decode(fixed.privateKey)),
            ecdh,
            false,
            ['deriveBits']
          )
        )
      })

const recordSize = 4096

/** The request body for one browser: `plaintext` encrypted to its `p256dh` key and `auth` secret. */
export const encryptPush = (input: {
  readonly plaintext: Bytes
  readonly p256dh: string
  readonly auth: string
  /** Fixed only by tests; each message otherwise gets its own. */
  readonly salt?: Bytes
  readonly sender?: VapidKeys
}) =>
  Effect.gen(function* () {
    const receiver = base64Url.decode(input.p256dh)
    const authSecret = base64Url.decode(input.auth)

    if (authSecret.length !== 16) return yield* new InvalidPushKeys({ reason: 'auth is not 16 bytes' })
    const receiverKey = yield* receiverPublicKey(receiver)
    const salt = input.salt ?? globalThis.crypto.getRandomValues(new Uint8Array(16))
    const sender = yield* senderKeys(input.sender)
    const senderPublic = new Uint8Array(yield* crypto(() => subtle.exportKey('raw', sender.publicKey)))

    const shared = new Uint8Array(
      yield* crypto(() => subtle.deriveBits({ name: 'ECDH', public: receiverKey }, sender.privateKey, 256))
    )

    const ikm = yield* hkdf(authSecret, shared, concat(text.encode('WebPush: info\0'), receiver, senderPublic), 32)

    const contentKey = yield* hkdf(salt, ikm, text.encode('Content-Encoding: aes128gcm\0'), 16)
    const nonce = yield* hkdf(salt, ikm, text.encode('Content-Encoding: nonce\0'), 12)
    const aes = yield* crypto(() => subtle.importKey('raw', contentKey, 'AES-GCM', false, ['encrypt']))

    const ciphertext = new Uint8Array(
      yield* crypto(() =>
        // A single record, ended by the last-record delimiter.
        subtle.encrypt({ name: 'AES-GCM', iv: nonce }, aes, concat(input.plaintext, new Uint8Array([2])))
      )
    )

    const header = new Uint8Array(21)
    new DataView(header.buffer).setUint32(16, recordSize)
    header.set(salt, 0)
    header[20] = senderPublic.length

    return concat(header, senderPublic, ciphertext)
  })
