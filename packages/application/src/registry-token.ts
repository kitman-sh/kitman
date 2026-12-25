import { currentDate, toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as Option from 'effect/Option'
import * as Predicate from 'effect/Predicate'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import type * as HttpClient from 'effect/http/HttpClient'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import { ApplicationError } from './errors'

export type RegistryLogin = {
  readonly host: string
  readonly username: string
  readonly credential: Redacted.Redacted<string>
}

export type RegistryPushToken = {
  readonly host: string
  readonly repository: string
  readonly token: Redacted.Redacted<string>
  readonly expiresAt: Date
}

/** Docker Hub's image references name one host and its API answers on another. */
const apiHost = (host: string) => (host === 'docker.io' ? 'registry-1.docker.io' : host)

const neededActions = ['pull', 'push']

const TokenAnswer = Schema.Struct({
  token: Schema.optionalKey(Schema.String),
  access_token: Schema.optionalKey(Schema.String),
  expires_in: Schema.optionalKey(Schema.Finite)
})

const TokenClaims = Schema.fromJsonString(
  Schema.Struct({
    access: Schema.NullOr(
      Schema.Array(Schema.Struct({ type: Schema.String, name: Schema.String, actions: Schema.Array(Schema.String) }))
    ),
    exp: Schema.optionalKey(Schema.Finite)
  })
)

const claimsOf = (token: string) =>
  Schema.decodeOption(TokenClaims)(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))

const refused = (message: string) => new ApplicationError('registry_refused', message)

const send = (http: HttpClient.HttpClient, host: string, request: HttpClientRequest.HttpClientRequest) =>
  http.execute(request).pipe(
    Effect.mapError(error => {
      // The refusal's description names the private IP address, which a Team member must not see.
      const why = Predicate.isTagged(error.reason, 'InvalidUrlError')
        ? ': it calls a registry only over HTTPS, at a public address or a private host an operator allows'
        : ''

      return new ApplicationError('registry_unreachable', `Kitman could not reach ${host}${why}`)
    })
  )

/** The token endpoint a registry's `www-authenticate` names, over HTTPS alone, with the service it asks for. */
const tokenEndpoint = (challenge: string | undefined) => {
  if (challenge === undefined || !/^bearer\s/i.test(challenge)) return undefined
  const parameters = new Map([...challenge.matchAll(/([a-z]+)="([^"]*)"/gi)].map(([, key, value]) => [key, value]))
  const endpoint = URL.parse(parameters.get('realm') ?? '')

  if (endpoint?.protocol !== 'https:') return undefined
  const service = parameters.get('service')

  if (service !== undefined) endpoint.searchParams.set('service', service)

  return endpoint
}

/**
 * Logs in at the registry's token endpoint for a short-lived token that pushes to `repository` alone. The token protocol
 * answers 200 whatever the login may do, so what the token grants is read from its claims. A token without them, such as
 * GitHub's, which wraps the credential itself, is refused.
 */
export const requestPushToken = (
  http: HttpClient.HttpClient,
  { host, username, credential }: RegistryLogin,
  repository: string
) =>
  Effect.gen(function* () {
    const challenged = yield* send(http, host, HttpClientRequest.get(`https://${apiHost(host)}/v2/`))
    const endpoint = tokenEndpoint(challenged.headers['www-authenticate'])

    if (endpoint === undefined)
      return yield* refused(
        `${host} answered ${challenged.status} and names no HTTPS token endpoint, so it cannot issue a short-lived token`
      )

    endpoint.searchParams.set('scope', `repository:${repository}:${neededActions.join(',')}`)

    const answer = yield* send(
      http,
      endpoint.hostname,
      HttpClientRequest.get(endpoint).pipe(HttpClientRequest.basicAuth(username, credential))
    )

    if (answer.status < 200 || answer.status >= 300)
      return yield* refused(`${host} answered ${answer.status} when ${username} asked to push to ${repository}`)

    const issued = Option.getOrUndefined(
      yield* answer.json.pipe(Effect.flatMap(Schema.decodeUnknownEffect(TokenAnswer)), Effect.option)
    )

    const token = issued?.token ?? issued?.access_token
    const claims = token === undefined ? undefined : Option.getOrUndefined(claimsOf(token))

    if (token === undefined || claims === undefined)
      return yield* refused(
        `${host} answered ${answer.status} without a token that says what it allows, so Kitman cannot hold it to one repository`
      )

    const access = claims.access ?? []
    const isAsked = (entry: (typeof access)[number]) => entry.type === 'repository' && entry.name === repository
    const granted = new Set(access.filter(isAsked).flatMap(entry => entry.actions))

    if (!neededActions.every(action => granted.has(action)))
      return yield* refused(
        `${host} answered ${answer.status}, but grants ${username} ${granted.size === 0 ? 'nothing' : `only ${[...granted].join(', ')}`} in ${repository}; a push needs pull and push`
      )

    if (!access.every(isAsked))
      return yield* refused(`${host} answered ${answer.status} with a token for more than ${repository}`)

    // The token protocol's default lifetime is 60 seconds.
    const expiresAt =
      claims.exp === undefined
        ? (yield* currentDate).getTime() + (issued?.expires_in ?? 60) * 1_000
        : claims.exp * 1_000

    return { host, repository, token: Redacted.make(token), expiresAt: toDate(expiresAt) } satisfies RegistryPushToken
  })
