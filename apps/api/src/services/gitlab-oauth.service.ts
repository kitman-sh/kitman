import {
  type ForgeConnection,
  type GitlabConnectComplete,
  type GitlabConnectStart,
  GitlabTokenScopes
} from '@kitman/core'
import { webAddress } from '@kitman/core/web-address'
import * as Clock from 'effect/Clock'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, HttpError, toApiError } from '../http-error'
import { AppConfig } from '../infra/config'
import { ForgeConnectionService, gitlabOAuthTokens } from './forge-connection.service'
import { forgeJson } from './forge-http'
import { connectState } from './connect-state'
import { requireWorkspaceOwnerOrAdminForActor, WorkspaceAccessService } from './workspace-access.service'

export interface GitlabOAuthServiceValue {
  readonly start: (actor: ActorContext, workspaceId: string) => Effect.Effect<GitlabConnectStart, Error>
  readonly complete: (actor: ActorContext, input: GitlabConnectComplete) => Effect.Effect<ForgeConnection, Error>
}

export class GitlabOAuthService extends Context.Service<GitlabOAuthService, GitlabOAuthServiceValue>()(
  'GitlabOAuthService'
) {}

const GitlabUser = Schema.Struct({ id: Schema.Finite, username: Schema.String })

function personOf(actor: ActorContext) {
  return actor.actorType === 'human'
    ? Effect.succeed(actor.userId)
    : Effect.fail(new ForbiddenError('Only a person can connect GitLab'))
}

export const GitlabOAuthServiceLive = Layer.effect(
  GitlabOAuthService,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const access = yield* WorkspaceAccessService
    const connections = yield* ForgeConnectionService
    const state = connectState(Redacted.value(config.betterAuthSecret), 'gitlab')
    const redirectUri = webAddress(config.webAppUrl ?? config.betterAuthUrl, '/connect/gitlab')

    const client = Effect.suspend(() =>
      config.gitlabClientId === undefined ||
      config.gitlabClientSecret === undefined ||
      config.gitlabBaseUrl !== undefined
        ? Effect.fail(
            new HttpError(
              404,
              'gitlab_oauth_not_configured',
              'This deployment has no GitLab.com application to connect with'
            )
          )
        : Effect.succeed({ id: config.gitlabClientId, secret: Redacted.value(config.gitlabClientSecret) })
    )

    const start: GitlabOAuthServiceValue['start'] = (actor, workspaceId) =>
      Effect.gen(function* () {
        const { id } = yield* client
        const userId = yield* personOf(actor)
        yield* requireWorkspaceOwnerOrAdminForActor(access, actor, workspaceId)

        const url = new URL('https://gitlab.com/oauth/authorize')
        url.searchParams.set('client_id', id)
        url.searchParams.set('redirect_uri', redirectUri)
        url.searchParams.set('response_type', 'code')
        url.searchParams.set('scope', GitlabTokenScopes.join(' '))
        url.searchParams.set('state', yield* state.issue(workspaceId, userId))

        return { url: url.toString() }
      })

    const complete: GitlabOAuthServiceValue['complete'] = (actor, input) =>
      Effect.gen(function* () {
        const { id, secret } = yield* client
        const workspaceId = yield* state.read(input.state, yield* personOf(actor))
        yield* requireWorkspaceOwnerOrAdminForActor(access, actor, workspaceId)

        const tokens = yield* forgeJson<HttpError>(
          HttpClientRequest.post('https://gitlab.com/oauth/token', { headers: { accept: 'application/json' } }).pipe(
            HttpClientRequest.bodyUrlParams({
              client_id: id,
              client_secret: secret,
              code: input.code,
              grant_type: 'authorization_code',
              redirect_uri: redirectUri
            })
          ),
          () => new HttpError(400, 'gitlab_code_invalid', 'GitLab did not accept the authorization; connect again')
        ).pipe(Effect.flatMap(body => Effect.flatMap(Clock.currentTimeMillis, now => gitlabOAuthTokens(body, now))))

        const user = yield* forgeJson(
          HttpClientRequest.get('https://gitlab.com/api/v4/user', {
            headers: { authorization: `Bearer ${tokens.accessToken}` }
          }),
          status => `GitLab user lookup failed with status ${status}`
        ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(GitlabUser)), Effect.mapError(toApiError))

        const created = yield* connections.connect(workspaceId, {
          provider: 'gitlab',
          host: 'gitlab.com',
          authKind: 'gitlab_oauth',
          ...tokens,
          scopes: GitlabTokenScopes,
          externalAccountId: `${user.id}`,
          externalAccountLogin: user.username
        })

        return yield* connections.test(workspaceId, created.id)
      })

    return GitlabOAuthService.of({ start, complete })
  })
)
