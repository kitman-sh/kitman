import * as Config from 'effect/Config'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import { ApplicationError } from './errors'

/** A Secret's value encrypted under a data key of its own, and that data key wrapped by the keyring key `keyId`. */
export type SealedSecret = {
  readonly ciphertext: string
  readonly wrappedKey: string
  readonly keyId: string
}

export interface SecretKeyringValue {
  /** Encrypts a value for `context`, the Secret it belongs to; it opens only for the same context. */
  readonly seal: (value: Redacted.Redacted<string>, context: string) => Effect.Effect<SealedSecret, ApplicationError>
  readonly open: (sealed: SealedSecret, context: string) => Effect.Effect<Redacted.Redacted<string>, ApplicationError>
  /** The id of the first key, which wraps every new data key. */
  readonly wrappingKeyId: Effect.Effect<string, ApplicationError>
  /** Wraps the data key under the first key; none when it already is. */
  readonly rewrap: (sealed: SealedSecret) => Effect.Effect<Option.Option<SealedSecret>, ApplicationError>
}

/** Envelope encryption for Secrets, with master keys from a keyring whose first key wraps and every key unwraps. */
export class SecretKeyring extends Context.Service<SecretKeyring, SecretKeyringValue>()('SecretKeyring') {}

type MasterKey = { readonly id: string; readonly key: CryptoKey }

const ivBytes = 12

const keyringInvalid = (message: string) => new ApplicationError('secret_keyring_invalid', message)

const undecryptable = () => new ApplicationError('secret_undecryptable', 'The Secret does not decrypt')

const aesKey = (raw: Uint8Array<ArrayBuffer>, usages: ('encrypt' | 'decrypt')[]) =>
  Effect.tryPromise({
    try: () => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, usages),
    catch: () => keyringInvalid('A keyring key is not an AES-256 key')
  })

/** Parses `id:base64key,id:base64key`, the first key first. */
const parseKeyring = (keyring: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const entries = Redacted.value(keyring)
      .split(',')
      .map(entry => entry.trim())
      .filter(entry => entry !== '')

    if (entries.length === 0) return yield* keyringInvalid('KITMAN_SECRET_KEYRING holds no key')

    const keys = yield* Effect.forEach(entries, entry =>
      Effect.gen(function* () {
        const separator = entry.indexOf(':')
        const id = entry.slice(0, separator)
        const raw = new Uint8Array(Buffer.from(entry.slice(separator + 1), 'base64'))

        if (separator <= 0 || raw.length !== 32)
          return yield* keyringInvalid('Each KITMAN_SECRET_KEYRING entry is an id, a colon and a base64 32-byte key')

        return { id, key: yield* aesKey(raw, ['encrypt', 'decrypt']) }
      })
    )

    if (new Set(keys.map(key => key.id)).size !== keys.length)
      return yield* keyringInvalid('KITMAN_SECRET_KEYRING names a key id twice')

    const [first] = keys

    if (first === undefined) return yield* keyringInvalid('KITMAN_SECRET_KEYRING holds no key')

    return { first, keys }
  })

const encrypt = (key: CryptoKey, plaintext: Uint8Array<ArrayBuffer>, context: string) =>
  Effect.gen(function* () {
    const iv = crypto.getRandomValues(new Uint8Array(ivBytes))

    const ciphertext = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.encrypt(
          { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(context) },
          key,
          plaintext
        ),
      catch: () => new ApplicationError('secret_unencryptable', 'The Secret does not encrypt')
    })

    return Buffer.concat([iv, new Uint8Array(ciphertext)]).toString('base64url')
  })

const decrypt = (key: CryptoKey, sealed: string, context: string) =>
  Effect.gen(function* () {
    const bytes = new Uint8Array(Buffer.from(sealed, 'base64url'))

    const plaintext = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: bytes.slice(0, ivBytes), additionalData: new TextEncoder().encode(context) },
          key,
          bytes.slice(ivBytes)
        ),
      catch: undecryptable
    })

    return new Uint8Array(plaintext)
  })

const masterKey = (keys: readonly MasterKey[], keyId: string) => {
  const found = keys.find(key => key.id === keyId)

  return found === undefined
    ? Effect.fail(new ApplicationError('secret_key_missing', `The keyring holds no key "${keyId}"`))
    : Effect.succeed(found)
}

const unwrap = (keys: readonly MasterKey[], sealed: SealedSecret) =>
  Effect.flatMap(masterKey(keys, sealed.keyId), master => decrypt(master.key, sealed.wrappedKey, sealed.keyId))

const make = (
  keyring: Effect.Effect<{ readonly first: MasterKey; readonly keys: readonly MasterKey[] }, ApplicationError>
) =>
  SecretKeyring.of({
    wrappingKeyId: Effect.map(keyring, ({ first }) => first.id),
    seal: (value, context) =>
      Effect.gen(function* () {
        const { first } = yield* keyring
        const dataKey = crypto.getRandomValues(new Uint8Array(32))

        const ciphertext = yield* encrypt(
          yield* aesKey(dataKey, ['encrypt']),
          new TextEncoder().encode(Redacted.value(value)),
          context
        )

        return { ciphertext, wrappedKey: yield* encrypt(first.key, dataKey, first.id), keyId: first.id }
      }),
    open: (sealed, context) =>
      Effect.gen(function* () {
        const { keys } = yield* keyring
        const dataKey = yield* aesKey(yield* unwrap(keys, sealed), ['decrypt']).pipe(Effect.mapError(undecryptable))

        return Redacted.make(new TextDecoder().decode(yield* decrypt(dataKey, sealed.ciphertext, context)))
      }),
    rewrap: sealed =>
      Effect.gen(function* () {
        const { first, keys } = yield* keyring

        if (sealed.keyId === first.id) return Option.none()

        const wrappedKey = yield* encrypt(first.key, yield* unwrap(keys, sealed), first.id)

        return Option.some({ ...sealed, wrappedKey, keyId: first.id })
      })
  })

/** A keyring from its configured text; a malformed one fails each operation. */
export const secretKeyringFrom = (keyring: Redacted.Redacted<string>) =>
  Layer.effect(SecretKeyring, Effect.map(Effect.cached(parseKeyring(keyring)), make))

/** The keyring in `KITMAN_SECRET_KEYRING`; without it, Secrets cannot be set or read. */
export const SecretKeyringLive = Layer.unwrap(
  Effect.map(Config.Redacted('KITMAN_SECRET_KEYRING').pipe(Config.withDefault(Redacted.make(''))), secretKeyringFrom)
)
