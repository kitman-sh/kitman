import { decodeJsonString, encodeJsonStringSync } from '@kitman/core/json'
import type { JsonValue } from '@kitman/core/runtime-type'
import * as RuntimeType from '@kitman/core/runtime-type'
import { ApplicationError, toApplicationError } from './errors'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'

export interface EncryptedCredentialPayload {
  readonly version: 1
  readonly algorithm: 'AES-256-GCM'
  readonly iv: string
  readonly ciphertext: string
}

interface CredentialEncryptionKeyValue {
  readonly value?: Redacted.Redacted<string>
}

export interface CredentialEncryptionServiceValue {
  readonly encryptJson: <ValueType>(value: ValueType) => Effect.Effect<EncryptedCredentialPayload, ApplicationError>
  readonly decryptJson: (payload: EncryptedCredentialPayload) => Effect.Effect<JsonValue, ApplicationError>
}

export class CredentialEncryptionKey extends Context.Service<CredentialEncryptionKey, CredentialEncryptionKeyValue>()(
  'CredentialEncryptionKey'
) {}

export class CredentialEncryptionService extends Context.Service<
  CredentialEncryptionService,
  CredentialEncryptionServiceValue
>()('CredentialEncryptionService') {}

const encryptionFailure = toApplicationError('CREDENTIAL_ENCRYPTION_FAILED')

const subtle = <A>(operation: () => Promise<A>) => Effect.tryPromise({ try: operation, catch: encryptionFailure })

/** AES-256-GCM key derived from the configured secret (SHA-256 of the secret text). */
function aesKey(key: CredentialEncryptionKeyValue) {
  if (!key.value)
    return Effect.fail(
      new ApplicationError(
        'CREDENTIAL_ENCRYPTION_FAILED',
        'KITMAN_CREDENTIAL_ENCRYPTION_KEY is required for credential operations'
      )
    )

  const secret = new TextEncoder().encode(Redacted.value(key.value))

  return subtle(() => crypto.subtle.digest('SHA-256', secret)).pipe(
    Effect.flatMap(digest =>
      subtle(() => crypto.subtle.importKey('raw', digest, 'AES-GCM', false, ['encrypt', 'decrypt']))
    )
  )
}

// The stored ciphertext is the GCM ciphertext followed by its 16-byte tag, which is WebCrypto's AES-GCM output format.
const encryptJsonValue = Effect.fnUntraced(function* <ValueType>(key: CredentialEncryptionKeyValue, value: ValueType) {
  const aes = yield* aesKey(key)
  const plaintext = yield* Effect.try({ try: () => RuntimeType.toJsonValue(value), catch: encryptionFailure })
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const data = new TextEncoder().encode(encodeJsonStringSync(plaintext))
  const ciphertext = yield* subtle(() => crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, data))

  return {
    version: 1,
    algorithm: 'AES-256-GCM',
    iv: Buffer.from(iv).toString('base64url'),
    ciphertext: Buffer.from(ciphertext).toString('base64url')
  } satisfies EncryptedCredentialPayload
})

const decryptJsonValue = Effect.fnUntraced(function* (
  key: CredentialEncryptionKeyValue,
  payload: EncryptedCredentialPayload
) {
  if (payload.version !== 1 || payload.algorithm !== 'AES-256-GCM')
    return yield* new ApplicationError('CREDENTIAL_ENCRYPTION_FAILED', 'Unsupported encrypted credential payload')

  const ciphertext = Buffer.from(payload.ciphertext, 'base64url')

  if (ciphertext.length <= 16)
    return yield* new ApplicationError('CREDENTIAL_ENCRYPTION_FAILED', 'Invalid encrypted credential payload')

  const aes = yield* aesKey(key)
  const iv = Buffer.from(payload.iv, 'base64url')
  const plaintext = yield* subtle(() => crypto.subtle.decrypt({ name: 'AES-GCM', iv }, aes, ciphertext))

  return yield* decodeJsonString(new TextDecoder().decode(plaintext)).pipe(Effect.mapError(encryptionFailure))
})

export const CredentialEncryptionServiceLive = Layer.effect(
  CredentialEncryptionService,
  Effect.gen(function* () {
    const key = yield* CredentialEncryptionKey

    return CredentialEncryptionService.of({
      encryptJson: value => encryptJsonValue(key, value),
      decryptJson: payload => decryptJsonValue(key, payload)
    })
  })
)
