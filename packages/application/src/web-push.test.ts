import * as Effect from 'effect/Effect'
import { describe, expect, it } from '@effect/vitest'
import { decodeJsonStringSync } from '@kitman/core/json'
import { toDate } from '@kitman/core/time'
import { base64Url, encryptPush, generateVapidKeys, vapidAuthorization } from './web-push'

describe('encryptPush', () => {
  // RFC 8291 section 5.
  it.effect('encrypts the RFC example to the bytes the RFC gives', () =>
    Effect.gen(function* () {
      const body = yield* encryptPush({
        plaintext: new TextEncoder().encode('When I grow up, I want to be a watermelon'),
        p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
        salt: base64Url.decode('DGv6ra1nlYgDCS1FRnbzlw'),
        sender: {
          publicKey: 'BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
          privateKey: 'yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'
        }
      })

      expect(base64Url.encode(body)).toBe(
        'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN'
      )
    })
  )
})

describe('vapidAuthorization', () => {
  it.effect('signs a token for the push service origin that verifies with the public key', () =>
    Effect.gen(function* () {
      const keys = yield* generateVapidKeys
      const now = toDate('2026-11-07T12:00:00Z')

      const header = yield* vapidAuthorization({
        endpoint: 'https://push.example.com/send/abc',
        keys,
        subject: 'mailto:ops@example.com',
        now
      })

      const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(header) ?? []

      expect(key).toBe(keys.publicKey)
      const [head = '', claims = '', signature = ''] = (token ?? '').split('.')

      expect(decodeJsonStringSync(new TextDecoder().decode(base64Url.decode(claims)))).toEqual({
        aud: 'https://push.example.com',
        exp: now.getTime() / 1000 + 12 * 60 * 60,
        sub: 'mailto:ops@example.com'
      })

      const verifier = yield* Effect.promise(() =>
        crypto.subtle.importKey(
          'raw',
          base64Url.decode(keys.publicKey),
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['verify']
        )
      )

      const verified = yield* Effect.promise(() =>
        crypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          verifier,
          base64Url.decode(signature),
          new TextEncoder().encode(`${head}.${claims}`)
        )
      )

      expect(verified).toBe(true)
    })
  )
})
