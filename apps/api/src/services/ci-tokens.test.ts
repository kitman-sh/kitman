import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { exportJWK, generateKeyPair, SignJWT } from 'jose'
import { withFakeFetch } from '../test/fake-fetch'
import { ciTokens, issuerKeys } from './ci-tokens'

const issuer = 'https://gitlab.example'

describe('issuerKeys', () => {
  it.effect('loads an issuer’s JWKS from its own origin through the guarded client', () =>
    Effect.gen(function* () {
      const { publicKey, privateKey } = yield* Effect.promise(() => generateKeyPair('RS256'))
      const jwk = { ...(yield* Effect.promise(() => exportJWK(publicKey))), kid: 'key-1', alg: 'RS256' }

      const fetcher = withFakeFetch(url =>
        url.endsWith('/.well-known/openid-configuration')
          ? Response.json({ jwks_uri: `${issuer}/oauth/discovery/keys` })
          : Response.json({ keys: [jwk] })
      )

      const token = yield* Effect.promise(() =>
        new SignJWT({})
          .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
          .setIssuer(issuer)
          .setAudience('https://kitman.example')
          .setExpirationTime('5 minutes')
          .sign(privateKey)
      )

      const verified = yield* ciTokens({
        audience: 'https://kitman.example',
        keys: discovered => issuerKeys(discovered).pipe(fetcher.provide)
      }).verify(token, issuer)

      expect(verified.iss).toBe(issuer)
      expect(fetcher.calls.map(call => call.url)).toEqual([
        `${issuer}/.well-known/openid-configuration`,
        `${issuer}/oauth/discovery/keys`
      ])
    })
  )

  it.effect('refuses a JWKS on another origin', () =>
    Effect.gen(function* () {
      const fetcher = withFakeFetch(() => Response.json({ jwks_uri: 'https://keys.attacker.example/jwks' }))
      const refused = yield* Effect.flip(issuerKeys(issuer).pipe(fetcher.provide))

      expect(refused.message).toContain('own origin')
    })
  )
})
