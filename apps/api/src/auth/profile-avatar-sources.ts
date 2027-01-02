import { ImageUrl } from '@kitman/core'
import { jsonSchema } from '@kitman/core/schema'
import { defineRequestState, hasRequestState } from '@better-auth/core/context'
import { APIError, createAuthEndpoint, sensitiveSessionMiddleware, sessionMiddleware } from 'better-auth/api'
import { setSessionCookie } from 'better-auth/cookies'
import * as Schema from 'effect/Schema'

export const AvatarSourceProvider = Schema.Literals(['github', 'gitlab'])

export type AvatarSourceProvider = (typeof AvatarSourceProvider)['Type']

export const ProfileAvatarSource = Schema.Struct({ provider: AvatarSourceProvider, avatarUrl: ImageUrl })

export type ProfileAvatarSource = typeof ProfileAvatarSource.Type

export const ProfileAvatarSources = Schema.Array(ProfileAvatarSource)

export const SetProfileAvatarFromSourceBody = Schema.Struct({
  provider: AvatarSourceProvider,
  avatarUrl: Schema.optionalKey(ImageUrl)
})

type ProviderAvatar = { readonly accountId: string; readonly avatarUrl: string | null }

type StoredAccount = {
  readonly providerId: string
  readonly avatarUrl?: string | null | undefined
  readonly updatedAt: Date
}

const isImageUrl = Schema.is(ImageUrl)

const providerAvatars = defineRequestState(() => new Map<string, ProviderAvatar>())

/** A `mapProfileToUser`: account hooks never see the profile, so its avatar waits in request state for them. */
export const recordProviderAvatar =
  (provider: AvatarSourceProvider) =>
  (profile: { readonly id: number | string; readonly avatar_url?: string | null }) =>
    hasRequestState().then(inRequest =>
      inRequest
        ? providerAvatars.get().then(avatars => {
            avatars.set(provider, {
              accountId: String(profile.id),
              avatarUrl: profile.avatar_url != null && isImageUrl(profile.avatar_url) ? profile.avatar_url : null
            })

            return {}
          })
        : {}
    )

const recordedAvatar = (providerId: string | undefined) =>
  providerId === undefined
    ? Promise.resolve(undefined)
    : hasRequestState().then(inRequest =>
        inRequest ? providerAvatars.get().then(avatars => avatars.get(providerId)) : undefined
      )

export const accountCreateAvatar = (account: { readonly providerId?: string; readonly accountId?: string }) =>
  recordedAvatar(account.providerId).then(recorded =>
    recorded !== undefined && recorded.accountId === account.accountId ? { avatarUrl: recorded.avatarUrl } : undefined
  )

/**
 * The avatar an account update stores. An update carries no account id; one request exchanges one provider's code, so
 * the provider names the account. A refreshed token records no avatar and leaves it as it is.
 */
export const accountUpdateAvatar = (account: { readonly providerId?: string }) =>
  recordedAvatar(account.providerId).then(recorded =>
    recorded === undefined ? undefined : { avatarUrl: recorded.avatarUrl }
  )

/** One source for each account with an avatar, by provider and then most recently updated first. */
export function avatarSources(accounts: readonly StoredAccount[]): ProfileAvatarSource[] {
  const newestFirst = accounts.toSorted((left, right) => right.updatedAt.getTime() - left.updatedAt.getTime())

  return AvatarSourceProvider.literals.flatMap(provider =>
    newestFirst.flatMap(({ providerId, avatarUrl }) =>
      providerId === provider && avatarUrl != null && isImageUrl(avatarUrl) ? [{ provider, avatarUrl }] : []
    )
  )
}

const jsonContent = (schema: Schema.Top) => ({ 'application/json': { schema: jsonSchema(schema) } })

export const profileAvatarSources = () =>
  ({
    id: 'profile-avatar-sources',
    schema: {
      account: {
        fields: {
          avatarUrl: { type: 'string', required: false, input: false }
        }
      }
    },
    endpoints: {
      profileAvatarSources: createAuthEndpoint(
        '/profile/avatar-sources',
        {
          method: 'GET',
          use: [sessionMiddleware],
          metadata: {
            openapi: {
              operationId: 'profileAvatarSources',
              description: "The avatars of the person's linked GitHub and GitLab accounts",
              responses: {
                '200': {
                  description: 'One source per linked account with an avatar',
                  content: jsonContent(ProfileAvatarSources)
                }
              }
            }
          }
        },
        ctx =>
          ctx.context.internalAdapter
            .findAccounts(ctx.context.session.user.id)
            .then(accounts => ctx.json(avatarSources(accounts)))
      ),
      setProfileAvatarFromSource: createAuthEndpoint(
        '/profile/avatar-from-source',
        {
          method: 'POST',
          // It renews the session cookie, so a cached session revoked since must not pass.
          use: [sensitiveSessionMiddleware],
          body: Schema.toStandardSchemaV1(SetProfileAvatarFromSourceBody),
          metadata: {
            openapi: {
              operationId: 'setProfileAvatarFromSource',
              description:
                "Sets the profile avatar to a linked account's: the named one, else the provider's most recently updated",
              requestBody: { required: true, content: jsonContent(SetProfileAvatarFromSourceBody) },
              responses: {
                '200': { description: 'The source the avatar was set from', content: jsonContent(ProfileAvatarSource) }
              }
            }
          }
        },
        ctx => {
          const { provider, avatarUrl } = ctx.body
          const { session, user } = ctx.context.session

          return ctx.context.internalAdapter.findAccounts(user.id).then(accounts => {
            const source = avatarSources(accounts).find(
              candidate =>
                candidate.provider === provider && (avatarUrl === undefined || candidate.avatarUrl === avatarUrl)
            )

            if (source === undefined)
              throw APIError.fromStatus('NOT_FOUND', {
                message: `No linked ${provider} account has ${avatarUrl === undefined ? 'an' : 'that'} avatar`
              })

            return ctx.context.internalAdapter
              .updateUser(user.id, { image: source.avatarUrl })
              .then(updated =>
                setSessionCookie(ctx, { session, user: updated ?? { ...user, image: source.avatarUrl } })
              )
              .then(() => ctx.json(source))
          })
        }
      )
    }
  }) as const
