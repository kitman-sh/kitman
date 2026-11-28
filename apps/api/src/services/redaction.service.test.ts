import { encodeUnknownJsonStringSync } from '@kitman/core/json'
import * as Cause from 'effect/Cause'
import { describe, expect, it } from '@effect/vitest'
import * as Effect from 'effect/Effect'
import { redactionFindings } from '@kitman/db'
import { redactDurableSurface } from '@kitman/core'
import { recordRedactionScan, waiveRedactionFinding } from './redaction.service'

const actor = { actorType: 'human' as const, actorId: 'user-1', userId: 'user-1' }

describe('RedactionService', () => {
  it.effect('persists only normalized finding evidence and never the source preview', () =>
    Effect.gen(function* () {
      const inserted: unknown[] = []

      // SAFETY: test double; only the members this test exercises are provided.
      const database = {
        insert: <TableType>(table: TableType) => {
          expect(table).toBe(redactionFindings)

          return {
            values: <ValuesType>(values: ValuesType) => {
              inserted.push(values)

              return Effect.undefined
            }
          }
        }
      } as never

      const secret = 'Bearer source-secret-value'
      const scan = redactDurableSurface({ authorization: secret }).scan
      const finding = scan.findings[0]

      if (finding === undefined) throw new Error('Expected redaction finding')
      const unsafeScan = { ...scan, findings: [{ ...finding, preview: secret }] }

      yield* recordRedactionScan(database, {
        workspaceId: 'workspace-1',
        surfaceKind: 'api',
        surfaceId: 'surface-1',
        scan: unsafeScan
      })

      expect(encodeUnknownJsonStringSync(inserted)).not.toContain(secret)
      // One insert writes every finding.
      expect(inserted).toMatchObject([[{ findingJson: { preview: '[REDACTED]' } }]])
    })
  )

  it.effect('rejects secret-bearing waiver reasons before database access', () =>
    Effect.gen(function* () {
      // SAFETY: test double; only the members this test exercises are provided.
      const database = {
        select: () => {
          throw new Error('database access should not occur')
        },
        insert: () => {
          throw new Error('database access should not occur')
        }
      } as never

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              waiveRedactionFinding(database, {
                actor,
                workspaceId: 'workspace-1',
                workspaceRole: 'owner',
                findingId: 'finding-1',
                reason: 'Bearer secret-token must be retained'
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('scanner rejected') })
    })
  )

  it.effect('fails closed before database access when waiver authority is insufficient', () =>
    Effect.gen(function* () {
      // SAFETY: test double; only the members this test exercises are provided.
      const database = {
        select: () => {
          throw new Error('database access should not occur')
        },
        insert: () => {
          throw new Error('database access should not occur')
        }
      } as never

      expect(
        Cause.squash(
          yield* Effect.flip(
            Effect.sandbox(
              waiveRedactionFinding(database, {
                actor,
                workspaceId: 'workspace-1',
                workspaceRole: 'member',
                findingId: 'finding-1',
                reason: 'temporary compatibility exception'
              })
            )
          )
        )
      ).toMatchObject({ message: expect.stringContaining('workspace owner or admin') })
    })
  )
})
