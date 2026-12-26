import { createId, type ForgeAccessPurpose } from '@kitman/core'
import { isJsonObject, isString } from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import { forgeTokens, integrations, type repoBindings, runners } from '@kitman/db'
import { and, asc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { gitlabProjectTokens, tokenExpiry, tokenExpiryMargin } from '../forge-gateway/gitlab-tokens'
import { forgeProvider } from '../forge-gateway/provider'
import { HttpError, InternalError } from '../http-error'
import { Db } from '../infra/db'
import { CredentialEncryptionService } from './credential-encryption.service'
import { ForgeConnectionService, forgeConnectionSettings } from './forge-connection.service'
import { forgeFetch } from './forge-http'

type ConnectionRow = typeof integrations.$inferSelect

type RepoBindingRow = typeof repoBindings.$inferSelect

/** Whose transfers a token is for, and what they do; without a `purpose`, for a Runner that does not say. */
export type ForgeTokenRequest = { readonly runnerId: string; readonly purpose?: ForgeAccessPurpose | undefined }

interface ForgeTokensValue {
  /**
   * The token a Runner's git transfers of the binding's repository use. A GitLab of 19.2 or newer makes one for that
   * project and purpose, or the request fails: the connection's own token never goes to a Runner there. GitLab emails
   * its user about each token made and each revoked, always, so a Runner's transfers share one until it expires, at
   * the next midnight UTC.
   */
  readonly forRunner: (
    connection: ConnectionRow,
    binding: RepoBindingRow,
    request: ForgeTokenRequest
  ) => Effect.Effect<string, Error>
  /**
   * Revokes the tokens of Runners that were removed, and forgets those that expired. One the forge does not agree to
   * revoke is tried again later.
   */
  readonly revokeEnded: Effect.Effect<{ readonly revoked: number; readonly failed: number }, Error>
}

export class ForgeTokens extends Context.Service<ForgeTokens, ForgeTokensValue>()('ForgeTokens') {}

const minuteMs = 60_000

const revokeRetryMs = minuteMs

const revokeBatch = 100

/** A self-managed GitLab ends a token by its own time zone, so by a day after its expiry it has ended anywhere. */
const expiredEverywhereMs = 24 * 60 * minuteMs

export const ForgeTokensLive = Layer.effect(
  ForgeTokens,
  Effect.gen(function* () {
    const db = yield* Db
    const encryption = yield* CredentialEncryptionService
    const connections = yield* ForgeConnectionService

    /** GitLab hosts found to make tokens: none goes back to an older version, and an older one may be upgraded. */
    const supportedHosts = new Set<string>()

    const gitlabTokens = (connection: ConnectionRow) =>
      Effect.gen(function* () {
        const { host, tls } = forgeConnectionSettings(connection)
        const { token } = yield* connections.access(connection)

        return gitlabProjectTokens(forgeProvider({ forge: 'gitlab', host, token }, yield* forgeFetch('gitlab', tls)))
      })

    const opened = ({ version, algorithm, ...sealed }: (typeof forgeTokens.$inferSelect)['encryptedTokenJson']) =>
      Effect.gen(function* () {
        const value =
          version === 1 && algorithm === 'AES-256-GCM'
            ? yield* encryption.decryptJson({ version, algorithm, iv: sealed.iv, ciphertext: sealed.ciphertext })
            : undefined

        if (!isJsonObject(value) || !isString(value.token))
          return yield* new InternalError({ message: 'A stored forge token is invalid' })

        return value.token
      })

    const kept = (
      q: Pick<typeof db, 'select' | 'update' | 'delete'>,
      connection: ConnectionRow,
      binding: RepoBindingRow,
      request: ForgeTokenRequest
    ) =>
      Effect.gen(function* () {
        const now = (yield* currentDate).getTime()

        const [row] = yield* q
          .select({
            id: forgeTokens.id,
            externalId: forgeTokens.externalId,
            encrypted: forgeTokens.encryptedTokenJson
          })
          .from(forgeTokens)
          .where(
            and(
              eq(forgeTokens.connectionId, connection.id),
              eq(forgeTokens.runnerId, request.runnerId),
              eq(forgeTokens.repoBindingId, binding.id),
              eq(forgeTokens.purpose, request.purpose ?? 'any'),
              gt(forgeTokens.expiresAt, toDate(now + tokenExpiryMargin)),
              isNull(forgeTokens.revokeTriedAt),
              // Tokens Kitman once made for single Work Units have one; they expire unused.
              isNull(forgeTokens.workUnitId)
            )
          )
          .limit(1)

        if (row === undefined) return undefined

        // Someone may have revoked it at GitLab; while GitLab cannot answer, it is given out unchecked.
        const state = yield* Effect.flatMap(gitlabTokens(connection), tokens => tokens.state(row.externalId)).pipe(
          Effect.catchIf(
            error => error instanceof HttpError && error.status >= 500,
            error => Effect.as(Effect.logWarning('forge_token_check_failed', row.id, error.message), 'active' as const)
          )
        )

        if (state === 'active') return yield* opened(row.encrypted)

        // A refused token may still work, so its row stays for the sweep to revoke with its Runner.
        yield* state === 'gone'
          ? q.delete(forgeTokens).where(eq(forgeTokens.id, row.id))
          : q
              .update(forgeTokens)
              .set({ revokeTriedAt: toDate(now) })
              .where(eq(forgeTokens.id, row.id))

        return undefined
      })

    const made = (connection: ConnectionRow, binding: RepoBindingRow, request: ForgeTokenRequest) =>
      Effect.gen(function* () {
        const tokens = yield* gitlabTokens(connection)
        const purpose = request.purpose ?? 'any'

        // The lock makes a concurrent transfer wait and then share the token this one made.
        return yield* db.transaction(tx =>
          Effect.gen(function* () {
            const lock = ['forge-token', request.runnerId, connection.id, binding.id, purpose].join(':')
            yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`)
            const shared = yield* kept(tx, connection, binding, request)

            if (shared !== undefined) return shared
            const now = yield* currentDate
            const { expiresOn, expiresAt } = tokenExpiry(now)

            const token = yield* tokens.make({
              name: `kitman-${purpose}-runner-${request.runnerId}`,
              repository: binding,
              purposes: purpose === 'any' ? ['fetch', 'push'] : [purpose],
              expiresOn
            })

            yield* Effect.gen(function* () {
              yield* tx.insert(forgeTokens).values({
                id: createId(),
                workspaceId: connection.workspaceId,
                connectionId: connection.id,
                repoBindingId: binding.id,
                runnerId: request.runnerId,
                purpose,
                externalId: token.id,
                encryptedTokenJson: yield* encryption.encryptJson({ token: token.token }),
                expiresAt,
                createdAt: now
              })
            }).pipe(Effect.onError(() => Effect.ignore(tokens.revoke(token.id))))

            return token.token
          })
        )
      })

    const makesTokens = (connection: ConnectionRow) =>
      Effect.gen(function* () {
        const { host } = forgeConnectionSettings(connection)

        if (supportedHosts.has(host)) return true
        const supported = yield* (yield* gitlabTokens(connection)).supported

        if (supported) supportedHosts.add(host)

        return supported
      })

    const runnerRemoved = sql`not exists (
      select 1 from ${runners} where ${runners.id} = ${forgeTokens.runnerId} and ${runners.status} = 'active'
    )`

    /** Whether the token is gone from its forge, and so from Kitman's records. */
    const revoked = (token: typeof forgeTokens.$inferSelect, connection: ConnectionRow) =>
      Effect.gen(function* () {
        const now = yield* currentDate

        const agreed = yield* Effect.flatMap(gitlabTokens(connection), tokens => tokens.revoke(token.externalId)).pipe(
          Effect.as(true),
          Effect.catch(error =>
            Effect.as(Effect.logWarning('forge_token_revocation_failed', token.id, error.message), false)
          )
        )

        if (agreed) {
          yield* db.delete(forgeTokens).where(eq(forgeTokens.id, token.id))

          return true
        }

        yield* db.update(forgeTokens).set({ revokeTriedAt: now }).where(eq(forgeTokens.id, token.id))

        return false
      })

    return ForgeTokens.of({
      forRunner: (connection, binding, request) =>
        Effect.gen(function* () {
          if (connection.provider === 'gitlab') {
            const shared = yield* kept(db, connection, binding, request)

            if (shared !== undefined) return shared

            if (yield* makesTokens(connection)) return yield* made(connection, binding, request)
          }

          const { token } = yield* connections.access(
            connection,
            request.purpose === undefined
              ? undefined
              : { owner: binding.owner, name: binding.name, contents: request.purpose === 'push' ? 'write' : 'read' }
          )

          return token
        }),
      revokeEnded: Effect.gen(function* () {
        const now = (yield* currentDate).getTime()

        yield* db.delete(forgeTokens).where(lt(forgeTokens.expiresAt, toDate(now - expiredEverywhereMs)))

        const rows = yield* db
          .select({ token: forgeTokens, connection: integrations })
          .from(forgeTokens)
          .innerJoin(integrations, eq(integrations.id, forgeTokens.connectionId))
          .where(
            and(
              runnerRemoved,
              or(isNull(forgeTokens.revokeTriedAt), lt(forgeTokens.revokeTriedAt, toDate(now - revokeRetryMs)))
            )
          )
          // One a forge keeps refusing goes behind the ones not yet tried.
          .orderBy(sql`${forgeTokens.revokeTriedAt} asc nulls first`, asc(forgeTokens.createdAt))
          .limit(revokeBatch)

        const results = yield* Effect.forEach(rows, ({ token, connection }) => revoked(token, connection), {
          concurrency: 4
        })

        const count = results.filter(Boolean).length

        return { revoked: count, failed: results.length - count }
      })
    })
  })
)
