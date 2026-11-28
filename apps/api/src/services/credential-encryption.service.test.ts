import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Cause from 'effect/Cause'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import { describe, expect, it } from '@effect/vitest'
import { AppConfig, type AppConfigValue } from '../infra/config'
import { CredentialEncryptionService, CredentialEncryptionServiceLive } from './credential-encryption.service'

const baseConfig: AppConfigValue = {
  postgresUrl: Redacted.make('postgres://kitman:kitman@localhost:5432/kitman'),
  betterAuthSecret: Redacted.make('x'.repeat(32)),
  betterAuthUrl: 'http://localhost:3000',
  cliOauthClientId: 'kitman-cli',
  corsOrigins: [],
  port: 3000
}

function createService(config: AppConfigValue) {
  return Effect.runPromise(
    CredentialEncryptionService.pipe(
      Effect.provide(CredentialEncryptionServiceLive),
      Effect.provide(Context.empty().pipe(Context.add(AppConfig, config)))
    )
  )
}

describe('CredentialEncryptionService', () => {
  it.effect('encrypts credential JSON without plaintext values and decrypts it', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({
          ...baseConfig,
          credentialEncryptionKey: Redacted.make('test encryption key with enough entropy')
        })
      )

      const encrypted = yield* service.encryptJson({
        apiKey: 'provider-key-secret',
        token: 'provider-token-secret'
      })

      expect(encrypted).toMatchObject({
        version: 1,
        algorithm: 'AES-256-GCM'
      })
      expect(encodeUnknownJsonStringSync(encrypted)).not.toContain('provider-key-secret')
      expect(encodeUnknownJsonStringSync(encrypted)).not.toContain('provider-token-secret')
      expect(yield* service.decryptJson(encrypted)).toEqual({
        apiKey: 'provider-key-secret',
        token: 'provider-token-secret'
      })
    })
  )

  it.effect('decrypts payloads written by the previous node:crypto implementation', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() =>
        createService({ ...baseConfig, credentialEncryptionKey: Redacted.make('compat-test-secret') })
      )

      expect(
        yield* service.decryptJson({
          version: 1,
          algorithm: 'AES-256-GCM',
          iv: 'AAECAwQFBgcICQoL',
          ciphertext: 'h_oyoX9e6aFq0_ssbn-haqQpVF7CFovbs0i3R6gA_BuETKnWOTZjQe8Bj1SGqBuv3XlrFieGenZhsKs'
        })
      ).toEqual({ token: 'legacy-secret', scopes: ['repo'] })
    })
  )

  it.effect('fails clearly when KITMAN_CREDENTIAL_ENCRYPTION_KEY is missing', () =>
    Effect.gen(function* () {
      const service = yield* Effect.promise(() => createService(baseConfig))

      expect(Cause.squash(yield* Effect.flip(Effect.sandbox(service.encryptJson({ token: 'secret' }))))).toMatchObject({
        message: expect.stringContaining('KITMAN_CREDENTIAL_ENCRYPTION_KEY is required')
      })
    })
  )
})
