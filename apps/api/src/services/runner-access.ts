import type { ForgeTransferPurpose, RunnerAccess } from '@kitman/core'
import { currentDate } from '@kitman/core/time'
import { integrations, repoBindings, repoTokens } from '@kitman/db'
import { and, asc, eq, gt, inArray, isNull, or } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import type { DbValue } from '../infra/db'
import { reachesHost } from './forge-connection.service'
import { mayTransfer } from './repo-token-retention'

type RepoBindingRow = typeof repoBindings.$inferSelect

type Reader = Pick<DbValue, 'select'>

const transferPurposes = ['fetch', 'push'] as const satisfies readonly ForgeTransferPurpose[]

/** Where a repository keeps when its GitLab refused to make a token of each purpose. */
const refusedAtColumns = {
  fetch: 'runnerFetchTokenRefusedAt',
  push: 'runnerPushTokenRefusedAt'
} as const satisfies Record<ForgeTransferPurpose, keyof RepoBindingRow>

/** A repository's record that its GitLab refused, or with null made, a token for the purpose, or for both without one. */
export const refusalRecord = (purpose: ForgeTransferPurpose | undefined, at: Date | null) => ({
  ...(purpose === 'push' ? undefined : { runnerFetchTokenRefusedAt: at }),
  ...(purpose === 'fetch' ? undefined : { runnerPushTokenRefusedAt: at })
})

/** Whether the repository's GitLab last refused to make a token for the purpose, or for either without one. */
export const wasRefused = (binding: RepoBindingRow, purpose?: ForgeTransferPurpose) =>
  (purpose === undefined ? transferPurposes : [purpose]).some(of => binding[refusedAtColumns[of]] !== null)

/** The repositories of a Workspace at a GitLab host that Runners may still transfer, by id. */
export const repositoriesAt = (db: Reader, workspaceId: string, connection: typeof integrations.$inferSelect) =>
  Effect.map(
    db
      .select({ id: repoBindings.id, host: repoBindings.host })
      .from(repoBindings)
      .where(and(eq(repoBindings.workspaceId, workspaceId), eq(repoBindings.provider, 'gitlab'), mayTransfer(db))),
    rows => rows.flatMap(row => (reachesHost(connection, row.host) ? [row.id] : []))
  )

/** The purposes, by repository, whose transfers still lack an entered token that has not ended. */
export const purposesWithoutToken = (db: Reader, repoBindingIds: readonly string[]) =>
  Effect.gen(function* () {
    const rows = yield* db
      .select({ repoBindingId: repoTokens.repoBindingId, purpose: repoTokens.purpose })
      .from(repoTokens)
      .where(
        and(
          inArray(repoTokens.repoBindingId, [...repoBindingIds]),
          or(isNull(repoTokens.endsAt), gt(repoTokens.endsAt, yield* currentDate))
        )
      )

    return new Map(
      repoBindingIds.map(id => [
        id,
        transferPurposes.filter(purpose => !rows.some(row => row.repoBindingId === id && row.purpose === purpose))
      ])
    )
  })

const stateOf = (
  connection: typeof integrations.$inferSelect,
  binding: RepoBindingRow,
  withoutToken: readonly ForgeTransferPurpose[],
  now: Date
): RunnerAccess | undefined => {
  if (withoutToken.length === 0) return { state: 'entered' }

  if (connection.makesRunnerTokens === null) return undefined

  if (connection.makesRunnerTokens) {
    const refused = withoutToken.filter(purpose => wasRefused(binding, purpose))

    return refused.length > 0 ? { state: 'missing', purposes: refused } : { state: 'made' }
  }

  const endsAt = connection.runnerTokenGraceEndsAt

  return endsAt !== null && endsAt > now
    ? { state: 'connection', endsAt: endsAt.toISOString() }
    : { state: 'missing', purposes: withoutToken }
}

/** What a Runner's transfers of each active GitLab repository of one Workspace use, by its id, from what Kitman last read. */
export const runnerAccessOf = (db: Reader, workspaceId: string, bindings: readonly RepoBindingRow[]) =>
  Effect.gen(function* () {
    const asked = bindings.filter(binding => binding.provider === 'gitlab' && binding.status === 'active')

    if (asked.length === 0) return new Map<string, RunnerAccess>()

    // A repository takes the first that reaches its host.
    const connections = yield* db
      .select()
      .from(integrations)
      .where(
        and(
          eq(integrations.workspaceId, workspaceId),
          eq(integrations.provider, 'gitlab'),
          eq(integrations.status, 'connected')
        )
      )
      .orderBy(asc(integrations.createdAt), asc(integrations.id))

    const withoutToken = yield* purposesWithoutToken(
      db,
      asked.map(binding => binding.id)
    )

    const now = yield* currentDate

    return new Map(
      asked.flatMap(binding => {
        const connection = connections.find(row => reachesHost(row, binding.host))

        if (connection === undefined) return []
        const access = stateOf(connection, binding, withoutToken.get(binding.id) ?? [], now)

        return access === undefined ? [] : [[binding.id, access] as const]
      })
    )
  })
