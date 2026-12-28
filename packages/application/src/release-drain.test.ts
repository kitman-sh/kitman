import { PgClient } from '@effect/sql-pg'
import { describe, expect, it } from '@effect/vitest'
import { toDate } from '@kitman/core/time'
import { changeRequests } from '@kitman/db'
import { getColumns } from 'drizzle-orm'
import * as Effect from 'effect/Effect'
import * as Layer from 'effect/Layer'
import { KitmanDb, KitmanDbLive } from './db'
import { drainedReleaseIn } from './release-drain'

const now = toDate(Date.UTC(2026, 11, 27, 22))

const repository = { id: 'repo-1', workspaceId: 'workspace-1', teamId: 'team-1', branch: 'main' }

const merged = new Map([
  ['id', 'landed'],
  ['workspaceId', repository.workspaceId],
  ['teamId', repository.teamId],
  ['repoBindingId', repository.id],
  ['sourceBranch', 'landed'],
  ['targetBranch', repository.branch],
  ['mergeRevision', 'a'.repeat(40)]
])

/** What a query on Runs may name and still find a Build on an open ChangeRequest as it finds a Conductor. */
const sharedWithConductor = new Set([
  'runs',
  'workspace_id',
  'status',
  'role',
  'repo_binding_id',
  'input_json',
  'granted_capabilities',
  'change_requests',
  'id',
  'target_branch',
  'repoBindingId',
  'changeRequestId',
  'pending',
  'running',
  'blocked',
  'release',
  'merge_change_request',
  repository.id,
  repository.workspaceId,
  repository.branch
])

const namesIn = (query: string, params: readonly unknown[]) => [
  ...[...query.matchAll(/["'](\w+)["']/gu)].map(([, name = '']) => name),
  ...params.map(param => String(param).replace(/^\{(.*)\}$/u, '$1'))
]

/** The rows of a database where one merge waits, its longest wait not over, and one Build works on another ChangeRequest. */
const rowsOf = (query: string, params: readonly unknown[]): readonly (readonly unknown[])[] => {
  switch (/ from "(\w+)"/u.exec(query)?.[1]) {
    case 'release_drain_merges':
      return [
        ['2026-12-27 23:00:00', ...Object.keys(getColumns(changeRequests)).map(column => merged.get(column) ?? null)]
      ]
    case 'repo_bindings':
      return [[repository.id, repository.workspaceId, repository.teamId, repository.branch]]
    case 'team_delivery_settings':
      return [['drain']]
    case 'runs':
      return query.startsWith('select distinct') && namesIn(query, params).every(name => sharedWithConductor.has(name))
        ? [[false]]
        : []
    default:
      return []
  }
}

const database = KitmanDbLive.pipe(
  Layer.provide(
    Layer.succeed(PgClient.PgClient)(
      // SAFETY: Drizzle reads through nothing else of the client outside a transaction.
      {
        unsafe: (query: string, params: readonly unknown[] = []) => {
          const rows = Effect.sync(() => rowsOf(query, params))

          return { values: rows, raw: rows }
        }
      } as never
    )
  )
)

describe('Releases under the drain trigger', () => {
  it.effect('come due while a Build works on an open ChangeRequest it has not begun to land', () =>
    Effect.gen(function* () {
      const due = yield* drainedReleaseIn(yield* KitmanDb, repository.id, now)

      expect(due?.payload.data).toMatchObject({ drain: true, changeRequestIds: [merged.get('id')] })
    }).pipe(Effect.provide(database))
  )
})
