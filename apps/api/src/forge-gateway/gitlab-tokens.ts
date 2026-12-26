import type { ForgeAccessPurpose } from '@kitman/core'
import { toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { ForgeApiError, ForgeNetworkError, type ForgeProvider } from 'forges'
import { BadRequestError, HttpError } from '../http-error'
import { tokenRequestFailure } from './errors'

/** The first GitLab whose fine-grained tokens reach git transfers. */
const firstVersion = { major: 19, minor: 2 }

const permissions = { fetch: 'download_code', push: 'push_code' } as const satisfies Record<ForgeAccessPurpose, string>

const dayMs = 86_400_000

/** A token this close to its end is not used for another transfer. */
export const tokenExpiryMargin = 5 * 60 * 1_000

const Version = Schema.Struct({ version: Schema.String })

const Project = Schema.Struct({ id: Schema.Finite })

const TokenState = Schema.Struct({ active: Schema.Boolean })

const MadeToken = Schema.Struct({
  id: Schema.Finite,
  token: Schema.String.check(Schema.isMinLength(1)),
  granular_scopes: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          project_id: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
          permissions: Schema.Array(Schema.String)
        })
      )
    )
  )
})

export interface ProjectTokenInput {
  readonly name: string
  readonly repository: { readonly owner: string; readonly name: string }
  readonly purposes: readonly ForgeAccessPurpose[]
  readonly expiresOn: string
}

/**
 * `gone` is revoked, expired or deleted. `refused` means GitLab would not say, as after a reconnect as another account:
 * the token may still work.
 */
export type ProjectTokenState = 'active' | 'gone' | 'refused'

/** GitLab ends a token at midnight UTC of a day it names, tomorrow at the soonest. */
export const tokenExpiry = (now: Date) => {
  const expiresAt = toDate((Math.floor((now.getTime() + tokenExpiryMargin) / dayMs) + 1) * dayMs)

  return { expiresOn: expiresAt.toISOString().slice(0, 10), expiresAt }
}

/** The fine-grained tokens `provider`'s account makes, each for one project. */
export const gitlabProjectTokens = (provider: ForgeProvider) => {
  const send = <A>(request: string, call: () => Promise<A>) =>
    Effect.tryPromise({
      try: call,
      catch: cause => {
        if (cause instanceof ForgeApiError) return tokenRequestFailure(request, cause.status)

        return cause instanceof ForgeNetworkError && cause.cause instanceof HttpError
          ? cause.cause
          : new HttpError(503, 'forge_unavailable', `${request} got no answer`)
      }
    })

  const read = <A>(schema: Schema.Decoder<A>, request: string, call: () => Promise<{ readonly data: unknown }>) =>
    Effect.flatMap(send(request, call), response =>
      Schema.decodeUnknownEffect(schema)(response.data).pipe(
        Effect.mapError(() => new HttpError(503, 'forge_unavailable', `${request} got an answer Kitman cannot read`))
      )
    )

  const revoke = (id: string) =>
    Effect.asVoid(
      send('GitLab token revocation', () =>
        provider
          .request<unknown>('DELETE', `/personal_access_tokens/${encodeURIComponent(id)}`)
          .catch((cause: unknown) =>
            cause instanceof ForgeApiError && cause.status === 404 ? undefined : Promise.reject(cause)
          )
      )
    )

  return {
    /** Whether this GitLab makes fine-grained tokens for git transfers, by the version it says it is. */
    supported: Effect.gen(function* () {
      const { version } = yield* read(Version, 'GitLab version request', () =>
        provider.request<unknown>('GET', '/version')
      )

      const [, major, minor] = /^(\d+)\.(\d+)/u.exec(version) ?? []

      if (major === undefined || minor === undefined)
        return yield* new HttpError(503, 'forge_unavailable', 'GitLab named no version Kitman can read')

      return (
        Number(major) > firstVersion.major ||
        (Number(major) === firstVersion.major && Number(minor) >= firstVersion.minor)
      )
    }),
    make: ({ name, repository, purposes, expiresOn }: ProjectTokenInput) =>
      Effect.gen(function* () {
        const path = encodeURIComponent(`${repository.owner}/${repository.name}`)

        const project = yield* read(Project, 'GitLab project request', () =>
          provider.request<unknown>('GET', `/projects/${path}`)
        )

        const asked = purposes.map(purpose => permissions[purpose])

        const made = yield* read(MadeToken, 'GitLab token request', () =>
          provider.request<unknown>('POST', '/user/personal_access_tokens', {
            body: {
              name,
              expires_at: expiresOn,
              granular_scopes: [{ access: 'selected_memberships', permissions: asked, project_ids: [project.id] }]
            }
          })
        )

        const id = String(made.id)
        const [scope, ...others] = made.granular_scopes ?? []

        const asAsked =
          others.length === 0 &&
          scope?.project_id === project.id &&
          scope.permissions.length === asked.length &&
          asked.every(permission => scope.permissions.includes(permission))

        if (!asAsked) {
          yield* Effect.ignore(revoke(id))

          return yield* new BadRequestError('GitLab made a token with other access than Kitman asked for')
        }

        return { id, token: made.token }
      }),
    /** What GitLab says of the token; fails when GitLab cannot answer. */
    state: (id: string) =>
      read(TokenState, 'GitLab token check', () =>
        provider
          .request<unknown>('GET', `/personal_access_tokens/${encodeURIComponent(id)}`)
          .catch((cause: unknown) =>
            cause instanceof ForgeApiError && cause.status === 404 ? { data: { active: false } } : Promise.reject(cause)
          )
      ).pipe(
        Effect.map(({ active }): ProjectTokenState => (active ? 'active' : 'gone')),
        Effect.catchIf(
          error => error instanceof BadRequestError,
          () => Effect.succeed<ProjectTokenState>('refused')
        )
      ),
    /** Revokes the token, or finds that GitLab no longer has it. */
    revoke
  }
}
