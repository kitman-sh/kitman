import { createId, type ForgeAccessPurpose, repoTokenSetCommand } from '@kitman/core'
import { isJsonObject, isString } from '@kitman/core/runtime-type'
import { currentDate, toDate } from '@kitman/core/time'
import { forgeTokens, integrations, repoBindings, workUnits } from '@kitman/db'
import { Notifications } from '@kitman/tasks/application'
import { and, asc, eq, gt, isNotNull, isNull, lt, or, sql } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import * as Result from 'effect/Result'
import { gitlabProjectTokens, tokenExpiry, tokenExpiryMargin } from '../forge-gateway/gitlab-tokens'
import { forgeProvider } from '../forge-gateway/provider'
import { HttpError, InternalError } from '../http-error'
import { Db } from '../infra/db'
import { CredentialEncryptionService } from './credential-encryption.service'
import { ForgeConnectionService, forgeConnectionSettings } from './forge-connection.service'
import { forgeFetch } from './forge-http'
import { RepoTokens } from './repo-tokens.service'
import { refusalRecord, wasRefused } from './runner-access'
import { tellOfRunnerTokens } from './runner-token-notice'

type ConnectionRow = typeof integrations.$inferSelect

type RepoBindingRow = typeof repoBindings.$inferSelect

/** Whose transfers a token is for: a Work Unit's under its lease, or a Runner's own, which belong to none. */
export type ForgeTokenRequest = { readonly runnerId: string } & (
  | { readonly workUnit: { readonly id: string; readonly leaseId: string }; readonly purpose: ForgeAccessPurpose }
  | { readonly workUnit?: undefined; readonly purpose?: ForgeAccessPurpose | undefined }
)

interface ForgeTokensValue {
  /**
   * The token a Runner's git transfers of the binding's repository use. For GitLab: the one a person entered for that
   * project and purpose, else one a GitLab of 19.2 or newer makes, else the request fails, naming the command that
   * enters one. An older GitLab's own connection token goes to a Runner only in the 30 days after its people were told.
   */
  readonly forRunner: (
    connection: ConnectionRow,
    binding: RepoBindingRow,
    request: ForgeTokenRequest
  ) => Effect.Effect<string, Error>
  /**
   * Reads which GitLab connections make their Runners tokens, where Kitman knows of none yet, and tells the people of
   * one already in use that makes none which repositories need them, once. One that gives no answer is asked again later.
   */
  readonly announceDue: Effect.Effect<{ readonly settled: number; readonly failed: number }, Error>
  /**
   * Revokes the tokens whose Work Unit settled or lost the lease they were made under, and a Runner's own once they
   * are old; those of `workUnitId` alone when given. One the forge does not agree to revoke is tried again later.
   */
  readonly revokeEnded: (
    workUnitId?: string
  ) => Effect.Effect<{ readonly revoked: number; readonly failed: number }, Error>
}

export class ForgeTokens extends Context.Service<ForgeTokens, ForgeTokensValue>()('ForgeTokens') {}

const minuteMs = 60_000

/** How long a Runner's own token is given out, and when it is revoked: a transfer that got it last has the time between. */
const ownTokenMs = { sharedFor: 60 * minuteMs, revokedAfter: 120 * minuteMs }

const revokeRetryMs = minuteMs

const revokeBatch = 100

/** A self-managed GitLab ends a token by its own time zone, so by a day after its expiry it has ended anywhere. */
const expiredEverywhereMs = 24 * 60 * minuteMs

/** A Runner that names no purpose cannot use a token entered for one. */
const enterInstead = (binding: RepoBindingRow, purpose: ForgeAccessPurpose | undefined) => {
  const command = (of: ForgeAccessPurpose) => repoTokenSetCommand(`${binding.owner}/${binding.name}`, of)

  return purpose === undefined
    ? `Update this Runner, then enter a token for each purpose: ${command('fetch')}, and ${command('push')}`
    : `Enter one: ${command(purpose)}`
}

export const ForgeTokensLive = Layer.effect(
  ForgeTokens,
  Effect.gen(function* () {
    const db = yield* Db
    const encryption = yield* CredentialEncryptionService
    const connections = yield* ForgeConnectionService
    const repoTokens = yield* RepoTokens
    const notifications = yield* Notifications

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
      q: Pick<typeof db, 'select'>,
      connection: ConnectionRow,
      binding: RepoBindingRow,
      request: ForgeTokenRequest
    ) =>
      Effect.gen(function* () {
        const now = (yield* currentDate).getTime()

        const [row] = yield* q
          .select({ encrypted: forgeTokens.encryptedTokenJson })
          .from(forgeTokens)
          .where(
            and(
              eq(forgeTokens.connectionId, connection.id),
              eq(forgeTokens.runnerId, request.runnerId),
              eq(forgeTokens.repoBindingId, binding.id),
              eq(forgeTokens.purpose, request.purpose ?? 'any'),
              gt(forgeTokens.expiresAt, toDate(now + tokenExpiryMargin)),
              isNull(forgeTokens.revokeTriedAt),
              request.workUnit === undefined
                ? and(isNull(forgeTokens.workUnitId), gt(forgeTokens.createdAt, toDate(now - ownTokenMs.sharedFor)))
                : and(
                    eq(forgeTokens.workUnitId, request.workUnit.id),
                    eq(forgeTokens.leaseId, request.workUnit.leaseId)
                  )
            )
          )
          .limit(1)

        return row === undefined ? undefined : yield* opened(row.encrypted)
      })

    const made = (connection: ConnectionRow, binding: RepoBindingRow, request: ForgeTokenRequest) =>
      Effect.gen(function* () {
        const tokens = yield* gitlabTokens(connection)
        const purpose = request.purpose ?? 'any'
        const holder = request.workUnit === undefined ? `runner-${request.runnerId}` : request.workUnit.id

        // The lock makes a concurrent transfer wait and then share the token this one made.
        const outcome = yield* db.transaction(tx =>
          Effect.gen(function* () {
            const lock = ['forge-token', holder, request.workUnit?.leaseId, binding.id, purpose].join(':')
            yield* tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`)
            const shared = yield* kept(tx, connection, binding, request)

            if (shared !== undefined) return Result.succeed(shared)
            const now = yield* currentDate
            const { expiresOn, expiresAt } = tokenExpiry(now)

            const answered = yield* Effect.result(
              tokens.make({
                name: `kitman-${purpose}-${holder}`,
                repository: binding,
                purposes: purpose === 'any' ? ['fetch', 'push'] : [purpose],
                expiresOn
              })
            )

            if (Result.isFailure(answered)) return Result.fail(answered.failure)
            const token = answered.success

            yield* Effect.gen(function* () {
              yield* tx.insert(forgeTokens).values({
                id: createId(),
                workspaceId: connection.workspaceId,
                connectionId: connection.id,
                repoBindingId: binding.id,
                runnerId: request.runnerId,
                ...(request.workUnit === undefined
                  ? undefined
                  : { workUnitId: request.workUnit.id, leaseId: request.workUnit.leaseId }),
                purpose,
                externalId: token.id,
                encryptedTokenJson: yield* encryption.encryptJson({ token: token.token }),
                expiresAt,
                createdAt: now
              })
            }).pipe(Effect.onError(() => Effect.ignore(tokens.revoke(token.id))))

            return Result.succeed(token.token)
          })
        )

        if (Result.isSuccess(outcome)) {
          if (wasRefused(binding, request.purpose)) yield* recordRefusal(binding, request.purpose, null)

          return outcome.success
        }

        const refusal = outcome.failure

        if (refusal.status >= 500) return yield* refusal
        yield* recordRefusal(binding, request.purpose, yield* currentDate)

        return yield* new HttpError(
          refusal.status,
          refusal.code,
          `${refusal.message}. ${enterInstead(binding, request.purpose)}`
        )
      })

    const recordRefusal = (binding: RepoBindingRow, purpose: ForgeAccessPurpose | undefined, at: Date | null) =>
      db.update(repoBindings).set(refusalRecord(purpose, at)).where(eq(repoBindings.id, binding.id))

    const makesTokens = (connection: ConnectionRow) =>
      Effect.gen(function* () {
        const { host } = forgeConnectionSettings(connection)
        const supported = supportedHosts.has(host) || (yield* (yield* gitlabTokens(connection)).supported)

        if (supported) supportedHosts.add(host)

        if (connection.makesRunnerTokens !== supported || (supported && connection.runnerTokenNoticeDue))
          yield* db
            .update(integrations)
            .set({ makesRunnerTokens: supported, ...(supported ? { runnerTokenNoticeDue: false } : undefined) })
            .where(eq(integrations.id, connection.id))

        return supported
      })

    /** Until when Runners may get the connection's own token, for a GitLab that makes none; its people are told first. */
    const graceEndsAt = (connection: ConnectionRow) =>
      connection.runnerTokenNoticeDue
        ? tellOfRunnerTokens(db, connection.id).pipe(Effect.provideService(Notifications, notifications))
        : Effect.succeed(connection.runnerTokenGraceEndsAt)

    const forGitlabRunner = (connection: ConnectionRow, binding: RepoBindingRow, request: ForgeTokenRequest) =>
      Effect.gen(function* () {
        const entered = request.purpose === undefined ? undefined : yield* repoTokens.entered(binding, request.purpose)

        if (entered?.token !== undefined) return Redacted.value(entered.token)
        const shared = yield* kept(db, connection, binding, request)

        if (shared !== undefined) return shared

        if (yield* makesTokens(connection)) return yield* made(connection, binding, request)
        const until = yield* graceEndsAt(connection)

        if (until !== null && until > (yield* currentDate)) return (yield* connections.access(connection)).token
        const repository = `${binding.owner}/${binding.name}`

        return yield* new HttpError(
          400,
          'forge_token_missing',
          `${
            entered === undefined
              ? `${repository} has no token for a Runner${request.purpose === undefined ? '' : ` to ${request.purpose}`}`
              : `The token of ${repository} for ${request.purpose} ended at ${entered.endedAt.toISOString()}`
          }, and Kitman cannot make one at ${binding.host}. ${enterInstead(binding, request.purpose)}`
        )
      })

    const ended = (now: number) =>
      or(
        and(
          isNotNull(forgeTokens.workUnitId),
          sql`not exists (
            select 1 from ${workUnits}
            where ${workUnits.id} = ${forgeTokens.workUnitId}
              and ${workUnits.status} = 'active'
              and ${workUnits.leaseId} = ${forgeTokens.leaseId}
          )`
        ),
        and(isNull(forgeTokens.workUnitId), lt(forgeTokens.createdAt, toDate(now - ownTokenMs.revokedAfter)))
      )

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

        if (agreed || token.expiresAt.getTime() + expiredEverywhereMs < now.getTime()) {
          yield* db.delete(forgeTokens).where(eq(forgeTokens.id, token.id))

          return true
        }

        yield* db.update(forgeTokens).set({ revokeTriedAt: now }).where(eq(forgeTokens.id, token.id))

        return false
      })

    return ForgeTokens.of({
      forRunner: (connection, binding, request) =>
        Effect.gen(function* () {
          if (connection.provider === 'gitlab') return yield* forGitlabRunner(connection, binding, request)

          const { token } = yield* connections.access(
            connection,
            request.purpose === undefined
              ? undefined
              : { owner: binding.owner, name: binding.name, contents: request.purpose === 'push' ? 'write' : 'read' }
          )

          return token
        }),
      announceDue: Effect.gen(function* () {
        const due = yield* db
          .select()
          .from(integrations)
          .where(
            and(
              eq(integrations.provider, 'gitlab'),
              eq(integrations.status, 'connected'),
              // An older GitLab is asked again each time, since it may have been updated.
              or(
                isNull(integrations.makesRunnerTokens),
                eq(integrations.makesRunnerTokens, false),
                eq(integrations.runnerTokenNoticeDue, true)
              )
            )
          )

        const results = yield* Effect.forEach(
          due,
          connection =>
            Effect.gen(function* () {
              if (!(yield* makesTokens(connection))) yield* graceEndsAt(connection)

              return true
            }).pipe(
              Effect.catch(error =>
                Effect.as(Effect.logWarning('forge_token_notice_failed', connection.id, error.message), false)
              )
            ),
          { concurrency: 4 }
        )

        const settled = results.filter(Boolean).length

        return { settled, failed: results.length - settled }
      }),
      revokeEnded: workUnitId =>
        Effect.gen(function* () {
          const now = (yield* currentDate).getTime()

          const rows = yield* db
            .select({ token: forgeTokens, connection: integrations })
            .from(forgeTokens)
            .innerJoin(integrations, eq(integrations.id, forgeTokens.connectionId))
            .where(
              and(
                workUnitId === undefined ? undefined : eq(forgeTokens.workUnitId, workUnitId),
                ended(now),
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
