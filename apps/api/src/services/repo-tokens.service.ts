import { SecretKeyring } from '@kitman/application'
import {
  createId,
  type RepoTokenList,
  type RepoTokenPurpose,
  RepoTokenPurposes,
  type RepoTokenSummary
} from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { repoBindings, repoTokens } from '@kitman/db'
import { readableTeam, TeamReader } from '@kitman/db/team-reader'
import { and, eq } from 'drizzle-orm'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import * as Redacted from 'effect/Redacted'
import type { ActorContext } from '../auth/actor-context'
import { checkEnteredToken } from '../forge-gateway/gitlab-tokens'
import { forgeProvider } from '../forge-gateway/provider'
import { BadRequestError, ForbiddenError, NotFoundError } from '../http-error'
import { Db } from '../infra/db'
import { recordAuditEvent } from './audit.service'
import { ForgeConnectionService, forgeConnectionSettings } from './forge-connection.service'
import { forgeFetch } from './forge-http'
import { bindingForgeConnection } from './repo-binding.service'
import { forgetUnusedRepoTokens, mayTransfer } from './repo-token-retention'

type RepoBindingRow = typeof repoBindings.$inferSelect

type RepositoryRef = {
  readonly actor: ActorContext
  readonly workspaceId: string
  readonly repoBindingId: string
}

type RepoTokenRef = RepositoryRef & { readonly purpose: RepoTokenPurpose }

interface RepoTokensValue {
  /** The repository's entered tokens, never their values. Like the rest, it takes a person who may bind it. */
  readonly list: (ref: RepositoryRef) => Effect.Effect<RepoTokenList, Error>
  /**
   * Keeps a token for the repository and purpose, in place of the one before, once GitLab said that it has not ended,
   * reaches no other project and holds what the purpose needs. Audited.
   */
  readonly set: (
    input: RepoTokenRef & { readonly token: Redacted.Redacted<string> }
  ) => Effect.Effect<RepoTokenSummary, Error>
  readonly remove: (ref: RepoTokenRef) => Effect.Effect<void, Error>
  /** Forgets the tokens a removed repository kept to have its checkpoint refs deleted, once none is left. */
  readonly forgetUnused: Effect.Effect<void, Error>
  /**
   * The token entered for the repository and purpose, or only when it ended. For Kitman's own use: no route returns it.
   * GitLab is asked about an agent's each time, and one that may do more than an agent may fails: it may have been
   * entered before Kitman refused those.
   */
  readonly entered: (
    binding: RepoBindingRow,
    purpose: RepoTokenPurpose
  ) => Effect.Effect<
    { readonly token: Redacted.Redacted<string> } | { readonly token: undefined; readonly endedAt: Date } | undefined,
    Error
  >
}

export class RepoTokens extends Context.Service<RepoTokens, RepoTokensValue>()('RepoTokens') {}

type Row = typeof repoTokens.$inferSelect

/** What a ciphertext is bound to, so a token moved to another repository or purpose does not decrypt. */
const repoTokenContext = (row: Pick<Row, 'workspaceId' | 'repoBindingId' | 'purpose'>) =>
  `repo-token/${row.workspaceId}/${row.repoBindingId}/${row.purpose}`

const summary = (row: Row): RepoTokenSummary => ({
  purpose: row.purpose,
  enteredByUserId: row.enteredByUserId,
  enteredAt: row.enteredAt.toISOString(),
  ...(row.endsAt === null ? undefined : { endsAt: row.endsAt.toISOString() })
})

const ofRepository = (repoBindingId: string, purpose: RepoTokenPurpose) =>
  and(eq(repoTokens.repoBindingId, repoBindingId), eq(repoTokens.purpose, purpose))

export const RepoTokensLive = Layer.effect(
  RepoTokens,
  Effect.gen(function* () {
    const db = yield* Db
    const keyring = yield* SecretKeyring
    const connections = yield* ForgeConnectionService

    /** The repository, and the person who asks. Whoever is a member of the Workspace may bind a repository. */
    const permitted = ({ actor, workspaceId, repoBindingId }: RepositoryRef) =>
      Effect.gen(function* () {
        if (actor.actorType !== 'human')
          return yield* new ForbiddenError("Only a person, never an agent, may manage a repository's tokens")

        const [binding] = yield* db
          .select()
          .from(repoBindings)
          .where(
            and(
              eq(repoBindings.id, repoBindingId),
              eq(repoBindings.workspaceId, workspaceId),
              readableTeam(repoBindings.teamId, yield* TeamReader),
              mayTransfer(db)
            )
          )

        if (binding === undefined) return yield* new NotFoundError('Repository not found')

        return { binding, userId: actor.userId }
      })

    const audited = (
      tx: Parameters<typeof recordAuditEvent>[0],
      { actor, purpose }: RepoTokenRef,
      binding: RepoBindingRow,
      action: 'repo_token_set' | 'repo_token_removed'
    ) =>
      recordAuditEvent(tx, {
        actor,
        workspaceId: binding.workspaceId,
        action,
        entityType: 'repo_binding',
        entityId: binding.id,
        metadata: { repository: `${binding.owner}/${binding.name}`, purpose }
      })

    /** When `token` ends, and the connection GitLab was asked through, unless GitLab says it does not fit `purpose`. */
    const checked = (binding: RepoBindingRow, purpose: RepoTokenPurpose, token: Redacted.Redacted<string>, now: Date) =>
      Effect.gen(function* () {
        const connection = yield* bindingForgeConnection(db, binding)

        if (connection === undefined)
          return yield* new BadRequestError(`Connect GitLab at ${binding.host} before entering a token`)

        const { host, tls } = forgeConnectionSettings(connection)
        const fetch = yield* forgeFetch('gitlab', tls)
        const reaching = (value: string) => forgeProvider({ forge: 'gitlab', host, token: value }, fetch)

        const { expiresAt } = yield* checkEnteredToken(
          {
            connection: reaching((yield* connections.access(connection)).token),
            entered: reaching(Redacted.value(token))
          },
          { repository: binding, purpose, now }
        )

        return { connection, expiresAt }
      })

    return RepoTokens.of({
      list: ref =>
        Effect.gen(function* () {
          const { binding } = yield* permitted(ref)
          const rows = yield* db.select().from(repoTokens).where(eq(repoTokens.repoBindingId, binding.id))

          return {
            items: RepoTokenPurposes.flatMap(purpose => rows.filter(row => row.purpose === purpose)).map(summary)
          }
        }),
      set: input =>
        Effect.gen(function* () {
          const { binding, userId } = yield* permitted(input)

          if (binding.provider !== 'gitlab') return yield* new BadRequestError('Only a GitLab repository takes a token')

          const now = yield* currentDate
          const { connection, expiresAt } = yield* checked(binding, input.purpose, input.token, now)

          const owned = { workspaceId: binding.workspaceId, repoBindingId: binding.id, purpose: input.purpose }

          const entered = {
            ...(yield* keyring.seal(input.token, repoTokenContext(owned))),
            connectionId: connection.id,
            enteredByUserId: userId,
            enteredAt: now,
            endsAt: expiresAt ?? null
          }

          return yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [row] = yield* tx
                .insert(repoTokens)
                .values({ id: createId(), ...owned, ...entered })
                .onConflictDoUpdate({ target: [repoTokens.repoBindingId, repoTokens.purpose], set: entered })
                .returning()

              if (row === undefined) return yield* Effect.die(new Error('Repository token write did not return a row'))

              yield* audited(tx, input, binding, 'repo_token_set')

              return summary(row)
            })
          )
        }),
      remove: ref =>
        Effect.gen(function* () {
          const { binding } = yield* permitted(ref)

          yield* db.transaction(tx =>
            Effect.gen(function* () {
              const [removed] = yield* tx
                .delete(repoTokens)
                .where(ofRepository(binding.id, ref.purpose))
                .returning({ id: repoTokens.id })

              if (removed === undefined)
                return yield* new NotFoundError(`${binding.owner}/${binding.name} has no token for ${ref.purpose}`)

              yield* audited(tx, ref, binding, 'repo_token_removed')
            })
          )
        }),
      forgetUnused: forgetUnusedRepoTokens(db),
      entered: (binding, purpose) =>
        Effect.gen(function* () {
          const [row] = yield* db.select().from(repoTokens).where(ofRepository(binding.id, purpose))

          if (row === undefined) return undefined

          const now = yield* currentDate

          if (row.endsAt !== null && row.endsAt <= now) return { token: undefined, endedAt: row.endsAt }
          const token = yield* keyring.open(row, repoTokenContext(row))

          if (purpose === 'agent') yield* checked(binding, purpose, token, now)

          return { token }
        })
    })
  })
)
