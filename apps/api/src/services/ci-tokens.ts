import { DeployBindingStore, type DeployBindingCandidate, type KitActor } from '@kitman/application'
import * as RuntimeType from '@kitman/core/runtime-type'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as HttpClientRequest from 'effect/http/HttpClientRequest'
import * as Layer from 'effect/Layer'
import * as Match from 'effect/Match'
import { createRemoteJWKSet, customFetch, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose'
import { BadRequestError, ForbiddenError, HttpError } from '../http-error'
import { AppConfig } from '../infra/config'
import { forgeJson, guardedFetch } from './forge-http'
import { canManageWorkspace, WorkspaceAccessService } from './workspace-access.service'

const githubActionsIssuer = 'https://token.actions.githubusercontent.com'

/** Where a repository's CI job tokens come from: its GitLab instance, or GitHub Actions. */
export const ciIssuer = (repository: Pick<DeployBindingCandidate, 'provider' | 'host'>) =>
  Match.value(repository.provider).pipe(
    Match.when('github', () => githubActionsIssuer),
    Match.when('gitlab', () => `https://${repository.host}`),
    Match.orElse(() => undefined)
  )

export interface CiTokensValue {
  /** A CI job's OIDC ID token from `issuer`, checked for signature, Kitman's audience and expiry. */
  readonly verify: (token: string, issuer: string) => Effect.Effect<JWTPayload, HttpError>
}

export class CiTokens extends Context.Service<CiTokens, CiTokensValue>()('CiTokens') {}

const refused = () => new HttpError(401, 'unauthorized', 'The CI token is not valid for Kitman')

/** Verifies against each issuer's keys, as `keys` hands them out. */
export const ciTokens = (input: {
  readonly audience: string
  readonly keys: (issuer: string) => Effect.Effect<JWTVerifyGetKey, HttpError>
}): CiTokensValue => ({
  verify: (token, issuer) =>
    Effect.flatMap(input.keys(issuer), keys =>
      Effect.tryPromise({
        try: () => jwtVerify(token, keys, { issuer, audience: input.audience }),
        catch: refused
      })
    ).pipe(Effect.map(verified => verified.payload))
})

/** An issuer's keys, from the JWKS its OIDC discovery names on its own origin, fetched through the guarded client. */
export const issuerKeys = (issuer: string) =>
  Effect.gen(function* () {
    const discovery = yield* forgeJson(
      HttpClientRequest.get(`${issuer}/.well-known/openid-configuration`),
      status => `OIDC discovery for ${issuer} answered ${status}`
    )

    const jwksUri = RuntimeType.isJsonObject(discovery) ? discovery.jwks_uri : undefined

    if (!RuntimeType.isString(jwksUri)) return yield* new BadRequestError(`${issuer} names no JWKS`)

    const jwks = new URL(jwksUri, issuer)

    if (jwks.origin !== new URL(issuer).origin)
      return yield* new BadRequestError(`${issuer} names a JWKS off its own origin`)

    return createRemoteJWKSet(jwks, { [customFetch]: guardedFetch(yield* Effect.context()) })
  }).pipe(Effect.mapError(error => (error instanceof HttpError ? error : refused())))

/** Kitman's API URL is the audience; each issuer's keys come from its OIDC discovery once, then jose's cache. */
export const CiTokensLive = Layer.effect(CiTokens)(
  Effect.gen(function* () {
    const config = yield* AppConfig
    const keys = new Map<string, JWTVerifyGetKey>()

    return CiTokens.of(
      ciTokens({
        audience: config.betterAuthUrl.replace(/\/+$/, ''),
        keys: issuer =>
          Effect.suspend(() => {
            const cached = keys.get(issuer)

            return cached === undefined
              ? Effect.tap(issuerKeys(issuer), found => Effect.sync(() => keys.set(issuer, found)))
              : Effect.succeed(cached)
          })
      })
    )
  })
)

const claim = (claims: JWTPayload, name: string) => {
  const value = claims[name]

  return RuntimeType.isString(value) ? value : undefined
}

const repositoryOf = (claims: JWTPayload, binding: DeployBindingCandidate) =>
  claim(claims, binding.provider === 'github' ? 'repository' : 'project_path')

const branchOf = (claims: JWTPayload, binding: DeployBindingCandidate) => {
  const ref = claim(claims, 'ref')

  if (binding.provider === 'github') return ref?.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined

  return claim(claims, 'ref_type') === 'branch' ? ref : undefined
}

/**
 * The Deploy Binding a pipeline's token authenticates for a Kit, or for any of the Workspace's Kits when none
 * is named. A plan or upload takes any branch of the bound repository; a deploy takes only the bound branch. The
 * binding acts for its maker while they are a Workspace owner or admin.
 */
export const authenticatePipeline = (input: {
  readonly token: string
  readonly workspaceId: string
  readonly kitName?: string
  readonly teamId?: string | undefined
  readonly deploy: boolean
}) =>
  Effect.gen(function* () {
    const tokens = yield* CiTokens

    const candidates = (yield* (yield* DeployBindingStore).candidates({
      workspaceId: input.workspaceId,
      ...(input.kitName === undefined ? undefined : { kitName: input.kitName })
    })).filter(binding => input.teamId === undefined || binding.teamId === input.teamId)

    const verified = new Map<string, JWTPayload | undefined>()
    const fromRepository: DeployBindingCandidate[] = []
    let otherBranch: DeployBindingCandidate | undefined

    for (const binding of candidates) {
      const issuer = ciIssuer(binding)

      if (issuer === undefined) continue

      if (!verified.has(issuer))
        verified.set(issuer, yield* tokens.verify(input.token, issuer).pipe(Effect.orElseSucceed(() => undefined)))

      const claims = verified.get(issuer)

      if (claims === undefined || repositoryOf(claims, binding)?.toLowerCase() !== binding.repository.toLowerCase())
        continue

      if (!input.deploy || branchOf(claims, binding) === binding.branch) fromRepository.push(binding)
      else otherBranch = binding
    }

    const layers = new Set(fromRepository.map(binding => binding.teamId ?? 'workspace'))

    if (input.kitName !== undefined && layers.size > 1)
      return yield* new BadRequestError(`${input.kitName} is bound in several layers; name the Team`)

    const [binding] = fromRepository

    if (binding === undefined)
      return yield* otherBranch === undefined
        ? new HttpError(401, 'unauthorized', 'The CI token is from no repository bound to deploy here')
        : new ForbiddenError(
            `${otherBranch.kitName} deploys from CI only from branch ${otherBranch.branch} of ${otherBranch.repository}`
          )

    const maker = { actorType: 'human' as const, actorId: binding.createdByUserId, userId: binding.createdByUserId }

    const access = yield* (yield* WorkspaceAccessService)
      .requireWorkspaceMember(maker, input.workspaceId)
      .pipe(Effect.orElseSucceed(() => undefined))

    if (access === undefined || !canManageWorkspace(access))
      return yield* new ForbiddenError(
        'The Deploy Binding was made by someone no longer a Workspace owner or admin; an owner or admin binds it again'
      )

    const actor: KitActor = {
      ...maker,
      ...(access.workspaceRole === undefined ? undefined : { workspaceRole: access.workspaceRole }),
      deployBindingId: binding.id
    }

    return { actor, teamId: binding.teamId }
  })
