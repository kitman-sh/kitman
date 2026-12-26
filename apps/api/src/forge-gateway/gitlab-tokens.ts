import type { ForgeAccessPurpose, RepoTokenPurpose } from '@kitman/core'
import { parseDate, toDate } from '@kitman/core/time'
import * as Effect from 'effect/Effect'
import * as Schema from 'effect/Schema'
import { ForgeApiError, ForgeNetworkError, type ForgeProvider } from 'forges'
import { BadRequestError, HttpError } from '../http-error'
import { tokenRequestFailure } from './errors'

/** The first GitLab whose fine-grained tokens reach git transfers. */
const firstVersion = { major: 19, minor: 2 }

const permissions = { fetch: 'download_code', push: 'push_code' } as const satisfies Record<ForgeAccessPurpose, string>

/** What a token a person enters must hold, for each purpose. */
const enteredTokenNeeds = {
  fetch: { permissions: [permissions.fetch], scope: 'read_repository' },
  push: { permissions: [permissions.push], scope: 'write_repository' },
  // Older GitLab limits no token to what an agent may do.
  agent: {
    permissions: ['read_project', permissions.fetch, 'read_merge_request', 'create_work_item'],
    scope: undefined
  }
} as const satisfies Record<RepoTokenPurpose, { permissions: readonly string[]; scope: string | undefined }>

/** The one permission on its person's account a token needs, for GitLab to tell it what it may do. */
const readsItself = 'read_personal_access_token'

/** Each permission as GitLab's token page names it. */
const permissionLabels = {
  download_code: 'Code: Download',
  push_code: 'Code: Push',
  read_project: 'Project: Read',
  read_merge_request: 'Merge Request: Read',
  create_work_item: 'Work Item: Create'
} as const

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

/** What GitLab says of a token, to the token itself or to its user. */
const TokenDetails = Schema.Struct({
  id: Schema.Finite,
  revoked: Schema.Boolean,
  active: Schema.Boolean,
  scopes: Schema.Array(Schema.String),
  user_id: Schema.Finite,
  expires_at: Schema.NullOr(Schema.String),
  granular_scopes: Schema.optionalKey(
    Schema.NullOr(
      Schema.Array(
        Schema.Struct({
          access: Schema.String,
          project_id: Schema.optionalKey(Schema.NullOr(Schema.Finite)),
          permissions: Schema.Array(Schema.String)
        })
      )
    )
  )
})

const TokenUser = Schema.Struct({ username: Schema.String, bot: Schema.optionalKey(Schema.Boolean) })

type ProjectRef = { readonly owner: string; readonly name: string }

export interface ProjectTokenInput {
  readonly name: string
  readonly repository: ProjectRef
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

/** GitLab's REST API through `provider`, with each answer read as what Kitman needs of it. */
const gitlabRequests = (provider: ForgeProvider) => {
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

  return {
    send,
    read,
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
    project: ({ owner, name }: ProjectRef) =>
      read(Project, 'GitLab project request', () =>
        provider.request<unknown>('GET', `/projects/${encodeURIComponent(`${owner}/${name}`)}`)
      )
  }
}

/** The fine-grained tokens `provider`'s account makes, each for one project. */
export const gitlabProjectTokens = (provider: ForgeProvider) => {
  const { send, read, supported, project: projectOf } = gitlabRequests(provider)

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
    supported,
    make: ({ name, repository, purposes, expiresOn }: ProjectTokenInput) =>
      Effect.gen(function* () {
        const project = yield* projectOf(repository)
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

const tokenEnded = () => new BadRequestError('GitLab does not take this token: it has ended or was revoked')

/** What GitLab says of the token `entered` calls with, when it may ask. */
const readItself = (entered: ForgeProvider) =>
  Effect.tryPromise({
    try: () => entered.request<unknown>('GET', '/personal_access_tokens/self'),
    catch: cause => {
      if (!(cause instanceof ForgeApiError))
        return cause instanceof ForgeNetworkError && cause.cause instanceof HttpError
          ? cause.cause
          : new HttpError(503, 'forge_unavailable', 'GitLab token check got no answer')

      if (cause.status === 401) return tokenEnded()

      if (cause.status === 403)
        return new BadRequestError(
          'GitLab does not let this token say what it may do. Give it the user permission Personal Access Token: Read too, so Kitman can check it'
        )

      if (cause.status === 400) return new BadRequestError('This is not a personal or project access token')

      return tokenRequestFailure('GitLab token check', cause.status)
    }
  }).pipe(
    Effect.flatMap(({ data }) =>
      Schema.decodeUnknownEffect(TokenDetails)(data).pipe(
        Effect.mapError(
          () => new HttpError(503, 'forge_unavailable', 'GitLab token check got an answer Kitman cannot read')
        )
      )
    )
  )

/** GitLab names a project access token's user for its project, and gives no person a `bot` account. */
const botProject = ({ username, bot }: (typeof TokenUser)['Type']) =>
  bot === true ? /^project_(\d+)_bot/u.exec(username)?.[1] : undefined

/**
 * Asks GitLab what a token a person entered may do, and answers with when it ends. Refuses one that has ended, that
 * reaches another project than `repository`, or that lacks a permission `purpose` needs.
 */
export const checkEnteredToken = (
  { connection, entered }: { readonly connection: ForgeProvider; readonly entered: ForgeProvider },
  {
    repository,
    purpose,
    now
  }: { readonly repository: ProjectRef; readonly purpose: RepoTokenPurpose; readonly now: Date }
) =>
  Effect.gen(function* () {
    const { read, supported, project: projectOf } = gitlabRequests(connection)
    const fullName = `${repository.owner}/${repository.name}`
    const needs = enteredTokenNeeds[purpose]
    const makesFineGrained = yield* supported

    if (!makesFineGrained && needs.scope === undefined)
      return yield* new BadRequestError('A token for an agent needs GitLab 19.2 or newer')

    const project = yield* projectOf(repository)
    const token = yield* readItself(entered)
    const expiresAt = token.expires_at === null ? undefined : parseDate(token.expires_at)

    if (token.expires_at !== null && expiresAt === undefined)
      return yield* new HttpError(503, 'forge_unavailable', 'GitLab named no end of the token Kitman can read')

    if (token.revoked || !token.active || (expiresAt !== undefined && expiresAt <= now)) return yield* tokenEnded()

    if (!makesFineGrained) {
      const user = yield* read(TokenUser, 'GitLab token user request', () =>
        connection.request<unknown>('GET', `/users/${token.user_id}`)
      )

      if (botProject(user) !== String(project.id))
        return yield* new BadRequestError(
          `This is not a project access token of ${fullName}, so it reaches other projects than that one`
        )

      if (needs.scope !== undefined && !token.scopes.includes(needs.scope))
        return yield* new BadRequestError(`This token lacks ${needs.scope}. A token to ${purpose} needs that scope`)

      return { expiresAt }
    }

    if (!token.scopes.includes('granular'))
      return yield* new BadRequestError(
        'Enter a fine-grained personal access token: GitLab 19.2 and newer limit those to one project and permission'
      )

    // From 19.2 GitLab tells a token's user what the token may do, and only from 19.5 the token itself.
    const { granular_scopes: scopes } =
      token.granular_scopes === undefined
        ? yield* read(TokenDetails, 'GitLab token details request', () =>
            connection.request<unknown>('GET', `/personal_access_tokens/${token.id}`)
          ).pipe(
            Effect.mapError(error =>
              error.status >= 500
                ? error
                : new BadRequestError(
                    "This GitLab does not say what the token may do. Make it as the connection's own GitLab user, or update GitLab to 19.5 or newer"
                  )
            )
          )
        : token

    const onAccount = (scopes ?? [])
      .flatMap(scope => (scope.access === 'user' ? scope.permissions : []))
      .filter(permission => permission !== readsItself)

    // Some of these make further tokens, which reach whatever the person does.
    if (onAccount.length > 0)
      return yield* new BadRequestError(
        `This token also reaches its person's own account (${onAccount.join(', ')}). Make one whose only user permission is Personal Access Token: Read`
      )

    const reached = (scopes ?? []).filter(scope => scope.access !== 'user')

    if (reached.some(scope => scope.project_id !== project.id))
      return yield* new BadRequestError(`This token reaches other projects than ${fullName}`)

    const held = new Set(reached.flatMap(scope => scope.permissions))
    const missing = needs.permissions.filter(permission => !held.has(permission))

    if (missing.length > 0)
      return yield* new BadRequestError(
        `This token lacks ${missing.map(permission => permissionLabels[permission]).join(', ')}. A token for ${purpose} needs it on ${fullName}`
      )

    return { expiresAt }
  })
