import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import type { ApplicationError } from './errors'
import { SecretKeyring, secretKeyringFrom, type SealedSecret } from './secret-keyring'

const key = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64')

const old = `old:${key()}`

const next = `next:${key()}`

const using =
  (keyring: string) =>
  <A, E>(effect: Effect.Effect<A, E, SecretKeyring>) =>
    Effect.provide(effect, secretKeyringFrom(Redacted.make(keyring)))

const context = 'workspace-1//GRAFANA_TOKEN'

const seal = (keyring: string, value = 'token-1') =>
  using(keyring)(SecretKeyring.use(ring => ring.seal(Redacted.make(value), context)))

const open = (keyring: string, sealed: SealedSecret, opened = context) =>
  using(keyring)(SecretKeyring.use(ring => Effect.map(ring.open(sealed, opened), Redacted.value)))

const rewrap = (keyring: string, sealed: SealedSecret) => using(keyring)(SecretKeyring.use(ring => ring.rewrap(sealed)))

const tamper = (text: string) => {
  const bytes = Buffer.from(text, 'base64url')

  bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1

  return bytes.toString('base64url')
}

const refusal = <A>(effect: Effect.Effect<A, ApplicationError>) => Effect.map(Effect.flip(effect), error => error.code)

describe('SecretKeyring', () => {
  it.effect('opens what it sealed, under the first key, without keeping the value in the ciphertext', () =>
    Effect.gen(function* () {
      const sealed = yield* seal(`${next},${old}`)

      expect(sealed.keyId).toBe('next')
      expect(sealed.ciphertext).not.toContain('token-1')
      expect(Buffer.from(sealed.ciphertext, 'base64url').toString()).not.toContain('token-1')
      expect(yield* open(`${next},${old}`, sealed)).toBe('token-1')
    })
  )

  it.effect('opens a value sealed under an older key after a new key is put first', () =>
    Effect.gen(function* () {
      const sealed = yield* seal(old)

      expect(yield* open(`${next},${old}`, sealed)).toBe('token-1')
    })
  )

  it.effect('re-wraps a data key under the first key, so the old key can be removed', () =>
    Effect.gen(function* () {
      const sealed = yield* seal(old)
      const rewrapped = Option.getOrThrow(yield* rewrap(`${next},${old}`, sealed))

      expect(rewrapped.keyId).toBe('next')
      expect(rewrapped.ciphertext).toBe(sealed.ciphertext)
      expect(yield* open(next, rewrapped)).toBe('token-1')
      expect(yield* rewrap(next, rewrapped)).toEqual(Option.none())
    })
  )

  it.effect('refuses a tampered ciphertext, a tampered wrapped key, another Secret and a key it does not hold', () =>
    Effect.gen(function* () {
      const sealed = yield* seal(old)

      expect(yield* refusal(open(old, { ...sealed, ciphertext: tamper(sealed.ciphertext) }))).toBe(
        'secret_undecryptable'
      )
      expect(yield* refusal(open(old, { ...sealed, wrappedKey: tamper(sealed.wrappedKey) }))).toBe(
        'secret_undecryptable'
      )
      expect(yield* refusal(open(old, sealed, 'workspace-1//OTHER'))).toBe('secret_undecryptable')
      expect(yield* refusal(open(next, sealed))).toBe('secret_key_missing')
    })
  )

  it.effect('refuses a keyring that is missing or malformed', () =>
    Effect.gen(function* () {
      expect(yield* refusal(seal(''))).toBe('secret_keyring_invalid')
      expect(yield* refusal(seal('only-an-id'))).toBe('secret_keyring_invalid')
      expect(yield* refusal(seal(`short:${Buffer.from('short').toString('base64')}`))).toBe('secret_keyring_invalid')
      expect(yield* refusal(seal(`${old},${old}`))).toBe('secret_keyring_invalid')
    })
  )
})
