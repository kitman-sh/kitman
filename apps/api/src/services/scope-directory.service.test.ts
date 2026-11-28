import { decodeJsonStringSync } from '@kitman/core/json'
import { InternalError } from '../http-error'
import * as Cause from 'effect/Cause'
import { members, teams } from '@kitman/db'
import * as Context from 'effect/Context'
import * as Effect from 'effect/Effect'
import * as Redacted from 'effect/Redacted'
import { describe, expect, it } from '@effect/vitest'
import { Db } from '../infra/db'
import { AppConfig } from '../infra/config'
import { encodeScopeDirectoryCursor, scopeDirectoryAuthorizationDigest } from './scope-directory-cursor'
import { ScopeDirectoryService, ScopeDirectoryServiceLive } from './scope-directory.service'

const actor = {
  actorType: 'human',
  actorId: 'user-1',
  userId: 'user-1',
  credentialType: 'human_session'
} as const

describe('ScopeDirectoryService', () => {
  it.effect('reads a bounded team selector page without touching task aggregates', () =>
    Effect.gen(function* () {
      const teamRows = Array.from({ length: 1_001 }, (_, index) => ({
        id: `team-${String(index + 1).padStart(4, '0')}`,
        workspaceId: 'workspace-1',
        teamId: 'team-1',
        name: `Team ${index + 1}`
      }))

      const reads: Array<{ readonly table: unknown; readonly limit: number }> = []
      let selectedTable: unknown

      const chain = {
        from<TableType>(table: TableType) {
          selectedTable = table

          return chain
        },
        innerJoin() {
          return chain
        },
        where() {
          return chain
        },
        orderBy() {
          return chain
        },
        limit(limit: number) {
          reads.push({ table: selectedTable, limit })

          if (selectedTable === members) return Effect.succeed([{ id: 'membership-1', role: 'admin' }])

          if (selectedTable === teams) return Effect.succeed(teamRows.slice(0, limit))
          throw new InternalError({ message: 'Unexpected selector table' })
        }
      }

      const db = { select: () => chain }

      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        // SAFETY: test double; only the members this test exercises are provided.
        Effect.provide(Context.make(Db, db as never)),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const page = yield* service.listTeams(actor, 'workspace-1', { limit: 50, includeIds: [] })

      expect(reads).toEqual([
        { table: members, limit: 1 },
        { table: teams, limit: 51 }
      ])
      expect(page.items).toHaveLength(50)
      expect(page.pageInfo).toMatchObject({ hasNextPage: true })

      if (page.pageInfo.hasNextPage && page.pageInfo.endCursor?.includes('team-0050'))
        throw new InternalError({ message: 'The cursor must point past the final returned team' })
    })
  )

  it.effect('does not let delegated credentials enumerate their delegating human workspaces', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select: () => {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.listWorkspaces({
                actorType: 'delegated_agent',
                actorId: 'agent-1',
                delegatedByUserId: 'user-1',
                toolName: 'tool',
                workspaceId: 'workspace-2',
                credentialType: 'agent_auth'
              })
            )
          )
        )
      ).toMatchObject({ status: 403 })
    })
  )

  it.effect('rejects malformed team includeIds before querying', () =>
    Effect.gen(function* () {
      // SAFETY: deliberately malformed include ids; the service must reject the non-string entry.
      const malformedIncludeIds = decodeJsonStringSync('["team-1",123]') as readonly string[]

      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select: () => {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(service.listTeams(actor, 'workspace-1', { includeIds: malformedIncludeIds }))
          )
        )
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects overly long team includeIds before querying', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.listTeams(actor, 'workspace-1', {
                includeIds: ['x'.repeat(129)]
              })
            )
          )
        )
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects malformed workspace includeIds before querying', () =>
    Effect.gen(function* () {
      // SAFETY: deliberately malformed include ids; the service must reject the non-string entry.
      const malformedIncludeIds = decodeJsonStringSync('["workspace-1",123]') as readonly string[]

      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select: () => {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.listWorkspaces(actor, { includeIds: malformedIncludeIds })))
        )
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects overly long workspace includeIds before querying', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              service.listWorkspaces(actor, {
                includeIds: ['y'.repeat(129)]
              })
            )
          )
        )
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects an invalid workspace cursor before reading workspace membership', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select: () => {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.listWorkspaces(actor, { limit: 50, cursor: 'invalid-cursor' })))
        )
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects a malformed team cursor before resolving workspace membership', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select: () => {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', 'test-secret')

      const mismatchCursor = encodeScopeDirectoryCursor(
        {
          directory: 'teams',
          workspaceId: 'workspace-2',
          authorizationDigest,
          limit: 50,
          lastId: 'team-0050'
        },
        'test-secret'
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(service.listTeams(actor, 'workspace-1', { limit: 50, cursor: mismatchCursor }))
          )
        )
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects team cursor when the resolved workspace role does not match cursor role', () =>
    Effect.gen(function* () {
      const reads: Array<{ readonly table: unknown; readonly limit: number }> = []
      let selectedTable: unknown

      const chain = {
        from<TableType>(table: TableType) {
          selectedTable = table

          return chain
        },
        where() {
          return chain
        },
        innerJoin() {
          return chain
        },
        orderBy() {
          return chain
        },
        limit(limit: number) {
          reads.push({ table: selectedTable, limit })

          if (selectedTable === members) return Effect.succeed([{ id: 'membership-1', role: 'member' }])

          if (selectedTable === teams) return Effect.succeed([])
          throw new Error('unexpected selector table')
        }
      }

      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        // SAFETY: test double; only the members this test exercises are provided.
        Effect.provide(Context.make(Db, { select: () => chain } as never)),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', 'test-secret')

      const staleCursor = encodeScopeDirectoryCursor(
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          memberId: 'membership-1',
          role: 'admin',
          limit: 50,
          lastId: 'team-0050'
        },
        'test-secret'
      )

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(service.listTeams(actor, 'workspace-1', { limit: 50, cursor: staleCursor }))
          )
        )
      ).toMatchObject({ status: 400 })
      expect(reads).toEqual([{ table: members, limit: 1 }])
    })
  )

  it.effect('rejects team cursor when the cursor lacks role binding', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select: () => ({
              from() {
                return {
                  where() {
                    return {
                      limit() {
                        return Effect.succeed([{ id: 'membership-1', role: 'admin' }])
                      }
                    }
                  }
                }
              }
            })
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', 'test-secret')

      const cursor = encodeScopeDirectoryCursor(
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          limit: 50,
          lastId: 'team-0050'
        },
        'test-secret'
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.listTeams(actor, 'workspace-1', { limit: 50, cursor }))))
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects team cursor when the cursor member binding does not match current membership', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select: () => ({
              from() {
                return {
                  where() {
                    return {
                      limit() {
                        return Effect.succeed([{ id: 'membership-1', role: 'admin' }])
                      }
                    }
                  }
                }
              }
            })
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', 'test-secret')

      const cursor = encodeScopeDirectoryCursor(
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          memberId: 'membership-2',
          role: 'admin',
          limit: 50,
          lastId: 'team-0050'
        },
        'test-secret'
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.listTeams(actor, 'workspace-1', { limit: 50, cursor }))))
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects malformed non-string cursors before reading membership', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(
          // SAFETY: test double; only the members this test exercises are provided.
          yield* Effect.flip(Effect.sandbox(service.listTeams(actor, 'workspace-1', { cursor: 123 as never })))
        )
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects a team cursor when its auth binding does not match the caller', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const authorizationDigest = scopeDirectoryAuthorizationDigest('human:other-user', 'test-secret')

      const cursor = encodeScopeDirectoryCursor(
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          memberId: 'membership-1',
          role: 'admin',
          limit: 50,
          lastId: 'team-0050'
        },
        'test-secret'
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.listTeams(actor, 'workspace-1', { limit: 50, cursor }))))
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects a team cursor when pagination binding version changes', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', 'test-secret')

      const cursor = encodeScopeDirectoryCursor(
        {
          directory: 'teams',
          workspaceId: 'workspace-1',
          authorizationDigest,
          memberId: 'membership-1',
          role: 'admin',
          limit: 50,
          lastId: 'team-0050'
        },
        'test-secret'
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.listTeams(actor, 'workspace-1', { limit: 25, cursor }))))
      ).toMatchObject({ status: 400 })
    })
  )

  it.effect('rejects malformed non-string workspace cursor before reading workspace memberships', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        // SAFETY: test double; only the members this test exercises are provided.
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.listWorkspaces(actor, { cursor: 123 as never }))))
      ).toMatchObject({
        status: 400
      })
    })
  )

  it.effect('rejects a workspace cursor when auth binding does not match caller', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const authorizationDigest = scopeDirectoryAuthorizationDigest('human:other-user', 'test-secret')

      const cursor = encodeScopeDirectoryCursor(
        {
          directory: 'workspaces',
          authorizationDigest,
          limit: 50,
          lastId: 'workspace-0050'
        },
        'test-secret'
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.listWorkspaces(actor, { limit: 50, cursor }))))
      ).toMatchObject({
        status: 400
      })
    })
  )

  it.effect('rejects a workspace cursor when pagination binding changes', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      const authorizationDigest = scopeDirectoryAuthorizationDigest('human:user-1', 'test-secret')

      const cursor = encodeScopeDirectoryCursor(
        {
          directory: 'workspaces',
          authorizationDigest,
          limit: 50,
          lastId: 'workspace-0050'
        },
        'test-secret'
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.listWorkspaces(actor, { limit: 25, cursor }))))
      ).toMatchObject({
        status: 400
      })
    })
  )

  it.effect('rejects a workspace cursor exceeding cursor maximum before reading memberships', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(yield* Effect.flip(Effect.sandbox(service.listWorkspaces(actor, { cursor: 'x'.repeat(513) }))))
      ).toMatchObject({
        status: 400
      })
    })
  )

  it.effect('rejects a team cursor exceeding cursor maximum before reading workspace membership', () =>
    Effect.gen(function* () {
      const service = yield* ScopeDirectoryService.pipe(
        Effect.provide(ScopeDirectoryServiceLive),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(Db, {
            select() {
              throw new Error('database must not be read')
            }
          } as never)
        ),
        Effect.provide(
          // SAFETY: test double; only the members this test exercises are provided.
          Context.make(AppConfig, {
            betterAuthSecret: Redacted.make('test-secret')
          } as never)
        )
      )

      expect(
        Cause.squash(
          yield* Effect.flip(Effect.sandbox(service.listTeams(actor, 'workspace-1', { cursor: 'x'.repeat(513) })))
        )
      ).toMatchObject({ status: 400 })
    })
  )
})
