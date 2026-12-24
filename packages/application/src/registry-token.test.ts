import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientError from 'effect/http/HttpClientError'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'
import { requestPushToken } from './registry-token'

const login = (host: string) => ({ host, username: 'deployer', credential: Redacted.make('gldt-credential') })

/** A registry that answers every request with `challenge`, recording what it was sent. */
const challenging = (challenge: string | undefined) => {
  const requests: { readonly url: string; readonly authorization: string | undefined }[] = []

  const client = HttpClient.make((request, url) =>
    Effect.sync(() => {
      requests.push({ url: url.href, authorization: request.headers.authorization })

      return HttpClientResponse.fromWeb(
        request,
        new Response(null, {
          status: 401,
          ...(challenge === undefined ? undefined : { headers: { 'www-authenticate': challenge } })
        })
      )
    })
  )

  return { client, requests }
}

describe('requestPushToken', () => {
  it.effect.each([
    ['a token endpoint over plain HTTP', 'Bearer realm="http://auth.example.com/token",service="registry"'],
    ['a login with no token endpoint', 'Basic realm="https://registry.example.com/",service="registry"'],
    ['no login at all', undefined]
  ])('sends the credential nowhere when the registry names %s', ([, challenge]) =>
    Effect.gen(function* () {
      const registry = challenging(challenge)
      const refused = yield* Effect.flip(requestPushToken(registry.client, login('registry.example.com'), 'acme/app'))

      expect(refused).toMatchObject({
        code: 'registry_refused',
        message:
          'registry.example.com answered 401 and names no HTTPS token endpoint, so it cannot issue a short-lived token'
      })
      expect(registry.requests).toEqual([{ url: 'https://registry.example.com/v2/', authorization: undefined }])
    })
  )

  it.effect("asks Docker Hub at its API's host", () =>
    Effect.gen(function* () {
      const registry = challenging('Bearer realm="https://auth.docker.io/token",service="registry.docker.io"')
      const refused = yield* Effect.flip(requestPushToken(registry.client, login('docker.io'), 'acme/app'))

      expect(refused.message).toBe('docker.io answered 401 when deployer asked to push to acme/app')
      expect(registry.requests.map(request => request.url)).toEqual([
        'https://registry-1.docker.io/v2/',
        'https://auth.docker.io/token?service=registry.docker.io&scope=repository%3Aacme%2Fapp%3Apull%2Cpush'
      ])
    })
  )

  it.effect.each([
    { named: 'the registry', refusedHost: 'registry.example.com' },
    { named: 'its token endpoint', refusedHost: 'auth.internal' }
  ])('says that $named may not be called, without the address it resolves to', ({ refusedHost }) =>
    Effect.gen(function* () {
      const registry = challenging('Bearer realm="https://auth.internal/token",service="registry"')

      const client = HttpClient.make((request, url) =>
        url.hostname === refusedHost
          ? Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.InvalidUrlError({
                  request,
                  description: `${url.hostname} resolves to a non-public address (10.0.0.7)`
                })
              })
            )
          : registry.client.execute(request)
      )

      const refused = yield* Effect.flip(requestPushToken(client, login('registry.example.com'), 'acme/app'))

      expect(refused).toMatchObject({
        code: 'registry_unreachable',
        message: `Kitman could not reach ${refusedHost}: it calls a registry only over HTTPS, at a public address or a private host an operator allows`
      })
    })
  )
})
