import { encodeJsonStringSync } from '@kitman/core/json'
import * as Effect from 'effect/Effect'
import type * as Schema from 'effect/Schema'
import * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientResponse from 'effect/http/HttpClientResponse'

export type FakeRegistryRequest = {
  readonly url: string
  readonly scopes: readonly string[]
  readonly authorization: string | undefined
}

type Access = { readonly type: string; readonly name: string; readonly actions: readonly string[] }

/** How the token endpoint answers a login that asks for `scopes`. */
type Login = (scopes: readonly string[]) => Response

const segment = (value: Schema.Json) => Buffer.from(encodeJsonStringSync(value)).toString('base64url')

/** An unsigned JWT of the shape a registry's token endpoint issues. */
export const registryToken = (claims: { readonly access?: readonly Access[]; readonly exp?: number }) =>
  `${segment({ alg: 'ES256', typ: 'JWT' })}.${segment(claims)}.c2lnbmF0dXJl`

const requested = (scope: string, granted: readonly string[]): Access => {
  const [type = '', name = '', actions = ''] = scope.split(':')

  return { type, name, actions: actions.split(',').filter(action => granted.includes(action)) }
}

/** A login that may do `actions` in any repository, and gets a token for those of them it asks for. */
export const grants =
  (...actions: readonly string[]): Login =>
  scopes =>
    Response.json({
      token: registryToken({ access: scopes.map(scope => requested(scope, actions)) }),
      expires_in: 300
    })

/**
 * A container registry at `host` whose token endpoint is on another host, as GitLab's is. `logins` maps
 * `username:password` to its answers; any other login gets 401. As the token protocol has it, one that may do less than
 * it asks still gets 200.
 */
export const fakeRegistry = (host: string, logins: Readonly<Record<string, Login>>) => {
  const realm = `https://auth.${host}/jwt/auth`
  const requests: FakeRegistryRequest[] = []

  const answer = (url: URL, authorization: string | undefined) => {
    if (url.href === `https://${host}/v2/`)
      return new Response(null, {
        status: 401,
        headers: { 'www-authenticate': `Bearer realm="${realm}",service="container_registry"` }
      })

    if (url.origin + url.pathname !== realm) return new Response(null, { status: 404 })
    const login = logins[atob(authorization?.replace('Basic ', '') ?? '')]

    return login?.(url.searchParams.getAll('scope')) ?? new Response(null, { status: 401 })
  }

  return {
    realm,
    /** Every request it got, in order. */
    requests,
    /** Those that reached its token endpoint. */
    tokenRequests: () => requests.filter(request => request.url.startsWith(realm)),
    client: HttpClient.make((request, url) =>
      Effect.sync(() => {
        const authorization = request.headers.authorization
        requests.push({ url: url.href, scopes: url.searchParams.getAll('scope'), authorization })

        return HttpClientResponse.fromWeb(request, answer(url, authorization))
      })
    )
  }
}
