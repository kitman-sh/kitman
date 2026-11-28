import type {
  ChangeRequestProviderWebhookReceipt,
  ForgeConnection,
  GithubConnectComplete,
  GithubConnectStart
} from '@kitman/core'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as Option from 'effect/Option'
import * as Redacted from 'effect/Redacted'
import * as Schema from 'effect/Schema'
import type { ActorContext } from '../auth/actor-context'
import { ForbiddenError, HttpError, toApiError } from '../http-error'
import { AppConfig } from '../infra/config'
import { ChangeRequestProviderService, type ChangeRequestProviderWebhookInput } from './change-request-provider.service'
import { verifyDelivery } from '../forge-gateway/webhooks'
import { ForgeConnectionService } from './forge-connection.service'
import { forgeJson } from './forge-http'
import { connectState } from './connect-state'
import { requireWorkspaceOwnerOrAdminForActor, WorkspaceAccessService } from './workspace-access.service'

export type GithubAppDelivery = Pick<
  ChangeRequestProviderWebhookInput,
  'headers' | 'bodyBytes' | 'bodyText' | 'payload'
>

export interface GithubAppServiceValue {
  readonly start: (actor: ActorContext, workspaceId: string) => Effect.Effect<GithubConnectStart, Error>
  readonly complete: (actor: ActorContext, input: GithubConnectComplete) => Effect.Effect<ForgeConnection, Error>
  readonly receive: (delivery: GithubAppDelivery) => Effect.Effect<ChangeRequestProviderWebhookReceipt, Error>
}

export class GithubAppService extends Context.Service<GithubAppService, GithubAppServiceValue>()('GithubAppService') {}

const UserToken = Schema.Struct({ access_token: Schema.String })

const UserInstallations = Schema.Struct({
  installations: Schema.Array(
    Schema.Struct({
      id: Schema.Finite,
      account: Schema.NullOr(Schema.Struct({ id: Schema.Finite, login: Schema.String }))
    })
  )
})

const InstallationEvent = Schema.Struct({
  action: Schema.optionalKey(Schema.String),
  installation: Schema.Struct({ id: Schema.Finite })
})

function personOf(actor: ActorContext) {
  return actor.actorType === 'human'
    ? Effect.succeed(actor.userId)
    : Effect.fail(new ForbiddenError('Only a person can connect GitHub'))
}

export const GithubAppServiceLive = Layer.effect(
  GithubAppService,
  Effect.gen(function* () {
    const config = yield* AppConfig
    const access = yield* WorkspaceAccessService
    const connections = yield* ForgeConnectionService
    const provider = yield* ChangeRequestProviderService

    const app = Effect.suspend(() =>
      config.githubApp === undefined
        ? Effect.fail(
            new HttpError(404, 'github_app_not_configured', 'This deployment has no GitHub App to connect with')
          )
        : Effect.succeed(config.githubApp)
    )

    const state = connectState(Redacted.value(config.betterAuthSecret), 'github')

    const userToken = (code: string) =>
      Effect.gen(function* () {
        const { clientId, clientSecret } = yield* app

        const body = yield* forgeJson(
          HttpClientRequest.post('https://github.com/login/oauth/access_token', {
            headers: { accept: 'application/json' }
          }).pipe(
            HttpClientRequest.bodyUrlParams({ client_id: clientId, client_secret: Redacted.value(clientSecret), code })
          ),
          status => `GitHub refused the authorization code with status ${status}`
        )

        const token = Schema.decodeUnknownOption(UserToken)(body)

        if (Option.isNone(token))
          return yield* new HttpError(
            400,
            'github_code_invalid',
            'GitHub did not accept the authorization code; connect again'
          )

        return token.value.access_token
      })

    const visibleInstallation = (token: string, installationId: string) =>
      Effect.gen(function* () {
        // ponytail: only the person's first 100 installations; paginate if someone reaches that.
        const body = yield* forgeJson(
          HttpClientRequest.get('https://api.github.com/user/installations?per_page=100', {
            headers: {
              accept: 'application/vnd.github+json',
              authorization: `Bearer ${token}`,
              'x-github-api-version': '2022-11-28'
            }
          }),
          status => `GitHub installation lookup failed with status ${status}`
        )

        const listed = yield* Schema.decodeUnknownEffect(UserInstallations)(body).pipe(Effect.mapError(toApiError))
        const installation = listed.installations.find(candidate => `${candidate.id}` === installationId)

        if (installation === undefined)
          return yield* new HttpError(
            403,
            'github_installation_not_visible',
            'You cannot see this GitHub App installation on GitHub'
          )

        return installation
      })

    const start: GithubAppServiceValue['start'] = (actor, workspaceId) =>
      Effect.gen(function* () {
        const { slug } = yield* app
        const userId = yield* personOf(actor)
        yield* requireWorkspaceOwnerOrAdminForActor(access, actor, workspaceId)

        const url = new URL(`https://github.com/apps/${encodeURIComponent(slug)}/installations/new`)
        url.searchParams.set('state', yield* state.issue(workspaceId, userId))

        return { url: url.toString() }
      })

    const complete: GithubAppServiceValue['complete'] = (actor, input) =>
      Effect.gen(function* () {
        const configured = yield* app
        const userId = yield* personOf(actor)

        if (input.state === undefined)
          return yield* new HttpError(400, 'github_state_missing', 'Connect GitHub from Kitman, not from GitHub')

        const workspaceId = yield* state.read(input.state, userId)
        yield* requireWorkspaceOwnerOrAdminForActor(access, actor, workspaceId)
        const existing = yield* connections.findGithubInstallation(input.installationId)

        if (existing !== undefined && existing.workspaceId !== workspaceId)
          return yield* new HttpError(
            409,
            'github_installation_taken',
            'This GitHub App installation is connected to another Workspace'
          )

        if (existing?.status === 'connected') return existing

        if (input.code === undefined)
          return yield* new HttpError(400, 'github_code_invalid', 'GitHub sent no authorization code; connect again')

        const installation = yield* visibleInstallation(yield* userToken(input.code), input.installationId)

        const created = yield* connections.connect(workspaceId, {
          provider: 'github',
          host: 'github.com',
          authKind: 'github_app',
          appId: configured.appId,
          installationId: input.installationId,
          privateKey: Redacted.value(configured.privateKey),
          webhookSecret: Redacted.value(configured.webhookSecret),
          ...(installation.account === null
            ? undefined
            : { externalAccountId: `${installation.account.id}`, externalAccountLogin: installation.account.login }),
          webhookActive: true
        })

        return yield* connections.test(workspaceId, created.id)
      })

    const receive: GithubAppServiceValue['receive'] = delivery =>
      Effect.gen(function* () {
        const { webhookSecret } = yield* app

        yield* verifyDelivery('github', delivery.headers, delivery.bodyBytes, {
          kind: 'shared',
          value: Redacted.value(webhookSecret)
        })

        const ignored: ChangeRequestProviderWebhookReceipt = {
          provider: 'github',
          eventName: delivery.headers.eventName ?? 'github',
          ...(delivery.headers.deliveryId === undefined ? undefined : { deliveryId: delivery.headers.deliveryId }),
          changeRequestCount: 0,
          admittedLoopDispatchCount: 0
        }

        const event = Schema.decodeUnknownOption(InstallationEvent)(delivery.payload)

        if (Option.isNone(event)) return ignored
        const connection = yield* connections.findGithubInstallation(`${event.value.installation.id}`)

        if (connection === undefined) return ignored

        if (delivery.headers.eventName === 'installation' && event.value.action === 'deleted') {
          yield* connections.degrade(
            connection.id,
            'The Kitman GitHub App was uninstalled on GitHub; connect GitHub again.'
          )

          return ignored
        }

        if (connection.status !== 'connected') return ignored

        return yield* provider.receiveWebhook({
          ...delivery,
          workspaceId: connection.workspaceId,
          connectionId: connection.id,
          provider: 'github',
          host: 'github.com'
        })
      })

    return GithubAppService.of({ start, complete, receive })
  })
)
